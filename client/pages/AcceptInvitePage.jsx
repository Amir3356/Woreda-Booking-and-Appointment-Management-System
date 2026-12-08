import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useRouter } from "@/hooks";
import Link from "@/components/ui/Link";
import { useStore } from "@/context";
import { authApi } from "@/api";
import { passwordProblem } from "@/services";
import { Lock, Eye, EyeOff, ArrowRight, ArrowLeft, AlertCircle, ShieldCheck } from "lucide-react";

// The page behind the link in a staff invitation email (/accept-invite?token=...).
// The administrator created the account in Admin > Account Provision without a password; here the
// staff member chooses one. The server checks the link (single use, 72 hours), stores the password
// and signs them in, and they continue to their dashboard.

const PORTAL_PATHS = { ADMIN: "/admin", OFFICER: "/officer/appointments", CITIZEN: "/citizen/book" };

export default function AcceptInvitePage() {
  const [params] = useSearchParams();
  const token = (params.get("token") || "").trim();
  const router = useRouter();
  const { setCurrentUser } = useStore();

  const [invite, setInvite] = useState(null);
  const [state, setState] = useState(token ? "loading" : "invalid"); // loading | ready | invalid
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [shown, setShown] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    authApi
      .invitation(token)
      .then(({ data }) => {
        if (cancelled) return;
        setInvite(data);
        setState("ready");
      })
      .catch((err) => {
        if (cancelled) return;
        setState("invalid");
        if (err instanceof TypeError) setError("Cannot reach the server. Check your connection and reload this page.");
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    const weak = passwordProblem(password);
    if (weak) {
      setError(weak);
      return;
    }
    if (confirm !== password) {
      setError("The passwords do not match. Please type the same password in both fields.");
      return;
    }
    setSaving(true);
    try {
      const { data } = await authApi.acceptInvitation({ token, password });
      const u = data?.user;
      const departmentName = u?.role === "OFFICER" ? u.departmentName || invite?.departmentName || "Department" : u?.role === "ADMIN" ? "Woreda Central Administration" : null;
      setCurrentUser({ ...u, departmentName });
      router.push(PORTAL_PATHS[u?.role] || "/");
    } catch (err) {
      setSaving(false);
      if (err?.status === 404) {
        setState("invalid");
      } else if (err?.status === 422 && err.details?.length) {
        setError(err.details.map((d) => d.issue).join(" "));
      } else if (err?.status === 429) {
        setError(err.message || "Too many attempts. Please wait a moment and try again.");
      } else if (err instanceof TypeError) {
        setError("Cannot reach the server. Check your connection and try again.");
      } else {
        setError(err?.message || "Could not set your password. Please try again.");
      }
    }
  };

  const passwordInput = (id, label, value, setValue, placeholder, autoFocus = false) => (
    <div className="auth-field">
      <label htmlFor={id} className="auth-label">{label}</label>
      <div className="auth-input-wrapper">
        <Lock className="auth-input-icon" aria-hidden="true" />
        <input
          id={id}
          type={shown ? "text" : "password"}
          required
          autoFocus={autoFocus}
          autoComplete="new-password"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError("");
          }}
          placeholder={placeholder}
          className="auth-input auth-input--with-toggle"
        />
        <button
          type="button"
          onClick={() => setShown(!shown)}
          className="auth-password-toggle"
          aria-label={shown ? "Hide passwords" : "Show passwords"}
          title={shown ? "Hide passwords" : "Show passwords"}
        >
          {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </button>
      </div>
    </div>
  );

  return (
    <div className="auth-page">
      <Link href="/" className="auth-back-home">
        <ArrowLeft aria-hidden="true" />
        Back to home
      </Link>
      <div className="auth-card">
        <section className="auth-form-panel">
          <div className="auth-form-inner">
            {state === "loading" && (
              <header className="auth-form-header" aria-busy="true">
                <h2 className="auth-form-title">Checking your invitation…</h2>
                <p className="auth-form-subtitle">One moment please.</p>
              </header>
            )}

            {state === "invalid" && (
              <>
                <header className="auth-form-header">
                  <h2 className="auth-form-title">Invitation Link Not Valid</h2>
                  <p className="auth-form-subtitle">We could not open your staff account with this link.</p>
                </header>
                <div className="auth-alert auth-alert--error" role="alert">
                  <AlertCircle aria-hidden="true" />
                  <span>
                    {error ||
                      "This link is invalid, has expired (links work for 72 hours) or was already used. Ask your Woreda administrator to send you a new invitation. If you already set your password, just log in."}
                  </span>
                </div>
                <Link href="/login" className="auth-submit" style={{ textDecoration: "none" }}>
                  <span>Go to Login</span>
                  <ArrowRight aria-hidden="true" />
                </Link>
              </>
            )}

            {state === "ready" && invite && (
              <>
                <header className="auth-form-header">
                  <h2 className="auth-form-title">Set Your Password</h2>
                  <p className="auth-form-subtitle">Welcome to WoredaCare, {invite.fullName}. Choose a password to activate your staff account.</p>
                </header>

                {error && (
                  <div className="auth-alert auth-alert--error" role="alert">
                    <AlertCircle aria-hidden="true" />
                    <span>{error}</span>
                  </div>
                )}

                <form onSubmit={handleSubmit} className="auth-form" noValidate>
                  {/* Lets password managers save the new password under the right email. */}
                  <input type="email" name="username" autoComplete="username" value={invite.email} readOnly hidden />
                  {passwordInput("invite-password", "Password", password, setPassword, "8+ characters, 1 number or symbol", true)}
                  {passwordInput("invite-confirm", "Confirm Password", confirm, setConfirm, "Type the password again")}

                  <button type="submit" disabled={saving} className="auth-submit">
                    <span>{saving ? "Activating…" : "Activate & Go to Dashboard"}</span>
                    {!saving && <ArrowRight aria-hidden="true" />}
                  </button>
                </form>
              </>
            )}

            <p className="auth-footnote">
              <ShieldCheck aria-hidden="true" />
              Role-Based Access Control (RBAC) Protected
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
