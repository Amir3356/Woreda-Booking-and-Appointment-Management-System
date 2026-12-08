import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import Link from "@/components/ui/Link";
import { authApi } from "@/api";
import { Mail, ArrowRight, ArrowLeft, AlertCircle, CheckCircle2, ShieldCheck } from "lucide-react";

// Forgot password (/forgot-password): the user enters their email and, if an account uses it, the
// server emails a one-time link to /reset-password. The answer is the same whether or not an account
// exists, so this page cannot be used to find out who has an account.

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ForgotPasswordPage() {
  const [params] = useSearchParams();
  const [email, setEmail] = useState(params.get("email") || "");
  const [sentTo, setSentTo] = useState("");
  const [expiresInMinutes, setExpiresInMinutes] = useState(60);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    const value = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(value)) {
      setError("Please enter a valid email address, for example name@example.com.");
      return;
    }
    setSending(true);
    try {
      const { data } = await authApi.forgotPassword(value);
      setExpiresInMinutes(data?.expiresInMinutes || 60);
      setSentTo(value);
    } catch (err) {
      if (err?.status === 429) {
        setError(err.message || "Too many requests. Please wait a while and try again.");
      } else if (err?.status === 422 && err.details?.length) {
        setError(err.details.map((d) => d.issue).join(" "));
      } else if (err instanceof TypeError) {
        setError("Cannot reach the server. Check your connection and try again.");
      } else {
        setError(err?.message || "Could not send the reset link. Please try again.");
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="auth-page">
      <Link href="/login" className="auth-back-home">
        <ArrowLeft aria-hidden="true" />
        Back to login
      </Link>
      <div className="auth-card">
        <section className="auth-form-panel">
          <div className="auth-form-inner">
            {sentTo ? (
              <>
                <header className="auth-form-header">
                  <h2 className="auth-form-title">Check Your Email</h2>
                  <p className="auth-form-subtitle">
                    If an account uses <strong>{sentTo}</strong>, we have sent it a link to reset the password.
                  </p>
                </header>
                <div className="auth-alert auth-alert--info" role="status">
                  <CheckCircle2 aria-hidden="true" />
                  <span>
                    Open the email and tap <strong>Reset my password</strong>. The link works once and expires in {expiresInMinutes} minutes.
                    Nothing arrived after a few minutes? Check your spam folder or send the link again.
                  </span>
                </div>
                <Link href="/login" className="auth-submit" style={{ textDecoration: "none" }}>
                  <span>Back to Login</span>
                  <ArrowRight aria-hidden="true" />
                </Link>
                <p className="auth-switch">
                  Wrong email or nothing came?
                  <button type="button" onClick={() => setSentTo("")} className="auth-switch-btn">
                    Try again
                  </button>
                </p>
              </>
            ) : (
              <>
                <header className="auth-form-header">
                  <h2 className="auth-form-title">Forgot Your Password?</h2>
                  <p className="auth-form-subtitle">Enter the email address of your account and we will send you a link to choose a new password.</p>
                </header>

                {error && (
                  <div className="auth-alert auth-alert--error" role="alert">
                    <AlertCircle aria-hidden="true" />
                    <span>{error}</span>
                  </div>
                )}

                <form onSubmit={handleSubmit} className="auth-form" noValidate>
                  <div className="auth-field">
                    <label htmlFor="forgot-email" className="auth-label">Email Address</label>
                    <div className="auth-input-wrapper">
                      <Mail className="auth-input-icon" aria-hidden="true" />
                      <input
                        id="forgot-email"
                        type="email"
                        required
                        autoFocus
                        autoComplete="email"
                        inputMode="email"
                        value={email}
                        onChange={(e) => {
                          setEmail(e.target.value);
                          if (error) setError("");
                        }}
                        placeholder="name@example.com"
                        className={`auth-input${error ? " auth-input--invalid" : ""}`}
                      />
                    </div>
                  </div>

                  <button type="submit" disabled={sending} className="auth-submit">
                    <span>{sending ? "Sending…" : "Send Reset Link"}</span>
                    {!sending && <ArrowRight aria-hidden="true" />}
                  </button>

                  <p className="auth-switch">
                    Remembered it?
                    <Link href="/login" className="auth-switch-btn">Login</Link>
                  </p>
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
