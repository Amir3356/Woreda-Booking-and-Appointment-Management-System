import { useCallback, useEffect, useState } from "react";
import { useRouter, usePathname } from "@/hooks";
import Link from "@/components/ui/Link";
import { useStore } from "@/context";
import { authApi } from "@/api";
import { isValidEmail, normalizeEmail, passwordProblem } from "@/services";
import {
  User,
  Mail,
  Lock,
  Eye,
  EyeOff,
  ArrowRight,
  ShieldCheck,
  AlertCircle,
  ArrowLeft,
  KeyRound,
  Info,
} from "lucide-react";

// Server role code (or its label) -> client role, and the portal each role lands on.
const ROLE_CODES = {
  ADMIN: "ADMIN",
  Admin: "ADMIN",
  OFFICER: "OFFICER",
  "Department Officer": "OFFICER",
  CITIZEN: "CITIZEN",
};
const PORTAL_PATHS = {
  ADMIN: "/admin",
  OFFICER: "/officer/appointments", // the department's own desk: appointments of that department only
  CITIZEN: "/citizen/book",
};

/** A server message ("invalid email or password") as a sentence. */
function sentence(text, fallback) {
  const t = String(text || "").replace(/^(conflict|unauthorized|forbidden):\s*/i, "").trim();
  if (!t) return fallback;
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? "" : "."}`;
}

/**
 * What went wrong with an emailed code, for the citizen. The server answers:
 *   401 "the code is incorrect (N attempts left)"            - wrong code
 *   401 "the code is incorrect or has expired, request ..."  - expired, used or never sent
 *   429 "too many incorrect codes, request a new code"       - code withdrawn after 5 tries
 */
function describeCodeError(err) {
  if (err instanceof TypeError) return { text: "Cannot reach the server. Check your connection and try again." };
  const msg = String(err?.message || "");
  // The network's request budget (rate limit), not this code: the server says how long to wait.
  if (err?.code === "TOO_MANY_REQUESTS") return { text: sentence(msg, "Too many attempts. Please wait a moment.") };
  if (err?.status === 429) {
    return {
      text: "Too many incorrect attempts. This code no longer works — tap “Resend code” to get a new one.",
      expired: true,
    };
  }
  const left = /\((\d+) attempts? left\)/i.exec(msg);
  if (left) {
    const n = Number(left[1]);
    return {
      text: `Incorrect code. Please check the email and try again — ${n} ${n === 1 ? "attempt" : "attempts"} left.`,
    };
  }
  if (err?.status === 401 && /expired/i.test(msg)) {
    return { text: "This code has expired or was already used. Tap “Resend code” to get a new one.", expired: true };
  }
  if (err?.status === 422) return { text: "The code must be exactly 6 digits (numbers only)." };
  return { text: describeAuthError(err, "Verification failed. Please try again.") };
}

/** User-facing text for a failed auth request. */
function describeAuthError(err, fallback) {
  if (err instanceof TypeError) return "Cannot reach the server. Check your connection and try again.";
  if (err?.status === 422 && err.details?.length) return err.details.map((d) => d.issue).join(" ");
  if (err?.status === 503) return sentence(err.message, "The service is temporarily unavailable. Please try again shortly.");
  if ([401, 403, 409, 429].includes(err?.status)) return sentence(err.message, fallback);
  return fallback;
}

export default function AuthPage() {
  const router = useRouter();
  const { setCurrentUser } = useStore();

  // The URL decides the form: /signup shows Sign Up, /login (and anything else) shows Sign In.
  const pathname = usePathname();
  const mode = pathname === "/signup" ? "signup" : "signin";

  // "form" (sign in / sign up) or "verify" (enter the code emailed after sign-up).
  const [step, setStep] = useState("form");

  // Sign In Form State: every role signs in with email and password
  const [signInEmail, setSignInEmail] = useState("");
  const [signInPassword, setSignInPassword] = useState("");
  const [showSignInPassword, setShowSignInPassword] = useState(false);

  // Sign Up Form State (Citizen only)
  const [signUpFullName, setSignUpFullName] = useState("");
  const [signUpEmail, setSignUpEmail] = useState("");
  const [signUpPassword, setSignUpPassword] = useState("");
  const [signUpConfirmPassword, setSignUpConfirmPassword] = useState("");
  const [showSignUpConfirm, setShowSignUpConfirm] = useState(false);
  const [showSignUpPassword, setShowSignUpPassword] = useState(false);

  // Email verification step
  const [verifyEmail, setVerifyEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeInvalid, setCodeInvalid] = useState(false);
  const [resendIn, setResendIn] = useState(0);


  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);

  // Count down until another code may be requested.
  useEffect(() => {
    if (resendIn <= 0) return undefined;
    const t = setTimeout(() => setResendIn((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  /** Stores the signed-in profile (the token itself is an HTTP-only cookie) and opens the portal. */
  const finishSignIn = useCallback(
    (data, { isNewCitizen = false } = {}) => {
      const u = data?.user;
      if (!u?.id || !u?.role) throw new Error("unexpected sign-in response");
      const role = ROLE_CODES[u.role] || "CITIZEN";
      const departmentName =
        role === "OFFICER" ? u.departmentName || "Department" : role === "ADMIN" ? "Woreda Central Administration" : null;
      setCurrentUser({ ...u, role, departmentName });
      if (isNewCitizen) {
        useStore.getState().addRegisteredCitizen?.({
          id: u.id,
          fullName: u.fullName,
          email: u.email,
          nationalId: u.nationalId,
          status: "VERIFIED",
        });
      }
      router.push(PORTAL_PATHS[role]);
    },
    [router, setCurrentUser]
  );

  /** Shows the code step for email (a code has just been sent, or the user can ask for one). */
  const openVerification = (email, waitSeconds, message) => {
    setVerifyEmail(email);
    setCode("");
    setCodeInvalid(false);
    setResendIn(Math.max(0, Number(waitSeconds) || 0));
    setError("");
    setNotice(message);
    setStep("verify");
  };

  // Handle Sign In (email + password, every role)
  const handleSignIn = async (e) => {
    e.preventDefault();
    setError("");
    setNotice("");

    const email = normalizeEmail(signInEmail);
    if (!isValidEmail(email)) {
      setError("Please enter a valid email address.");
      return;
    }
    if (!signInPassword) {
      setError("Please enter your password.");
      return;
    }

    // The server checks the password and returns the role and department, which decide the
    // portal; access is enforced by the server's token, never by data kept in the browser.
    setLoading(true);
    try {
      const { data } = await authApi.login({ email, password: signInPassword });
      finishSignIn(data);
    } catch (err) {
      setLoading(false);
      if (err?.code === "EMAIL_NOT_VERIFIED") {
        openVerification(email, 60, `Your email address is not verified yet. We sent a 6-digit code to ${email}.`);
      } else if (err?.status === 401 && /deactivated/i.test(err.message || "")) {
        setError("This account is currently deactivated. Please contact administration.");
      } else if (err?.status === 401 && /department/i.test(err.message || "")) {
        setError("Your staff account is not assigned to a department. Please contact administration.");
      } else if (err?.status === 422) {
        setError("Invalid email or password.");
      } else {
        setError(describeAuthError(err, "Sign-in failed. Please try again."));
      }
    }
  };

  // Handle Sign Up (public self-registration for citizens only). The account waits for the
  // 6-digit code emailed to the citizen; entering it verifies the email and signs them in.
  const handleSignUp = async (e) => {
    e.preventDefault();
    setError("");
    setNotice("");

    const fullNameClean = signUpFullName.trim();
    const email = normalizeEmail(signUpEmail);

    if (fullNameClean.length < 3) {
      setError("Please enter your full legal name (at least 3 characters).");
      return;
    }
    if (!isValidEmail(email)) {
      setError("Please enter a valid email address, e.g. almaz@example.com.");
      return;
    }
    const weak = passwordProblem(signUpPassword);
    if (weak) {
      setError(weak);
      return;
    }
    if (signUpConfirmPassword !== signUpPassword) {
      setError("The passwords do not match. Please type the same password in both fields.");
      return;
    }

    setLoading(true);
    try {
      const { data } = await authApi.register({ fullName: fullNameClean, email, password: signUpPassword });
      setLoading(false);
      openVerification(data?.email || email, data?.resendAvailableInSeconds, `We sent a 6-digit code to ${data?.email || email}. Enter it below to finish creating your account.`);
    } catch (err) {
      setLoading(false);
      setError(describeAuthError(err, "Could not create your account. Please try again later."));
    }
  };

  // Handle the emailed code
  const handleVerify = async (e) => {
    e.preventDefault();
    setError("");
    setNotice("");
    const clean = code.replace(/\D/g, "");
    if (clean.length === 0) {
      setCodeInvalid(true);
      setError("Please enter the 6-digit verification code we sent to your email.");
      return;
    }
    if (clean.length !== 6) {
      setCodeInvalid(true);
      setError(`The code has 6 digits — you entered ${clean.length}. Please check the email and enter the full code.`);
      return;
    }
    setLoading(true);
    try {
      const { data } = await authApi.verifyEmail({ email: verifyEmail, code: clean });
      finishSignIn(data, { isNewCitizen: true });
    } catch (err) {
      setLoading(false);
      if (err?.status === 409) {
        setStep("form");
        router.replace("/login");
        setSignInEmail(verifyEmail);
        setNotice("This email is already verified. Please sign in with your password.");
        return;
      }
      const { text, expired } = describeCodeError(err);
      setCodeInvalid(true);
      if (expired) {
        setCode("");
        setResendIn(0); // a new code can be requested straight away
      }
      setError(text);
    }
  };

  const handleResend = async () => {
    if (resendIn > 0 || loading) return;
    setError("");
    try {
      const { data } = await authApi.resendCode(verifyEmail);
      setResendIn(Number(data?.resendAvailableInSeconds) || 60);
      setCode("");
      setCodeInvalid(false);
      setNotice(`A new code was sent to ${verifyEmail}. Earlier codes no longer work.`);
    } catch (err) {
      const wait = /wait (\d+) seconds/i.exec(err?.message || "");
      const retryAfter = Number(err?.details?.find?.((d) => d.field === "retryAfter")?.issue);
      if (wait) setResendIn(Number(wait[1]));
      else if (retryAfter > 0) setResendIn(retryAfter);
      setError(describeAuthError(err, "Could not send a new code. Please try again."));
    }
  };

  const isSignIn = mode === "signin";
  const isVerify = step === "verify";
  const switchMode = (next) => {
    router.replace(next === "signup" ? "/signup" : "/login");
    setStep("form");
    setError("");
    setNotice("");
  };

  /** Password field with a show/hide toggle. */
  const passwordField = (id, value, setValue, shown, setShown, autoComplete, label = "Password", placeholder = null) => (
    <div className="auth-field">
      <label htmlFor={id} className="auth-label">{label}</label>
      <div className="auth-input-wrapper">
        <Lock className="auth-input-icon" aria-hidden="true" />
        <input
          id={id}
          type={shown ? "text" : "password"}
          required
          autoComplete={autoComplete}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={placeholder ?? "Enter your password"}
          className="auth-input auth-input--with-toggle"
        />
        <button
          type="button"
          onClick={() => setShown(!shown)}
          className="auth-password-toggle"
          aria-label={shown ? "Hide password" : "Show password"}
          title={shown ? "Hide password" : "Show password"}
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
        {/* Form panel */}
        <section className={`auth-form-panel${isSignIn || isVerify ? "" : " is-signup"}`}>
          <div className="auth-form-inner">
            <header className="auth-form-header">
              <h2 className="auth-form-title">
                {isVerify ? "Verify Your Email" : isSignIn ? "Welcome Back" : "Create Your Account"}
              </h2>
              <p className="auth-form-subtitle">
                {isVerify
                  ? "One last step to protect your account"
                  : isSignIn
                    ? "Sign in to access your WoredaCare portal"
                    : "Register as a citizen to book Woreda services online"}
              </p>
            </header>

            {notice && !error && (
              <div className="auth-alert auth-alert--info" role="status">
                <Info aria-hidden="true" />
                <span>{notice}</span>
              </div>
            )}

            {error && (
              <div className="auth-alert auth-alert--error" role="alert">
                <AlertCircle aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            {/* ===================== VERIFY EMAIL (code) ===================== */}
            {isVerify && (
              <form onSubmit={handleVerify} className="auth-form" noValidate>
                <div className="auth-field">
                  <label htmlFor="verify-code" className="auth-label">Verification Code</label>
                  <div className="auth-input-wrapper">
                    <KeyRound className="auth-input-icon" aria-hidden="true" />
                    <input
                      id="verify-code"
                      type="text"
                      required
                      autoFocus
                      autoComplete="one-time-code"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      value={code}
                      onChange={(e) => {
                        setCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                        // Typing again clears the previous error.
                        if (codeInvalid) {
                          setCodeInvalid(false);
                          setError("");
                        }
                      }}
                      placeholder="6-digit code"
                      className={`auth-input auth-input--code${codeInvalid ? " auth-input--invalid" : ""}`}
                      aria-invalid={codeInvalid || undefined}
                      aria-describedby="verify-help"
                    />
                  </div>
                  <p id="verify-help" className="auth-help">
                    The code expires in 10 minutes and works once. Check your spam folder if it has not arrived.
                  </p>
                </div>

                <button type="submit" disabled={loading} className="auth-submit">
                  <span>{loading ? "Verifying…" : "Verify & Continue"}</span>
                  {!loading && <ArrowRight aria-hidden="true" />}
                </button>

                <p className="auth-switch">
                  Didn&apos;t get it?
                  <button type="button" onClick={handleResend} disabled={resendIn > 0 || loading} className="auth-switch-btn">
                    {resendIn > 0 ? `Resend code in ${resendIn}s` : "Resend code"}
                  </button>
                </p>
                <p className="auth-switch">
                  <button type="button" onClick={() => switchMode(isSignIn ? "signin" : "signup")} className="auth-switch-btn auth-switch-btn--plain">
                    Use a different email
                  </button>
                </p>
              </form>
            )}

            {/* ===================== SIGN IN FORM ===================== */}
            {!isVerify && isSignIn && (
              <form onSubmit={handleSignIn} className="auth-form" noValidate>
                <div className="auth-field">
                  <label htmlFor="signin-email" className="auth-label">Email Address</label>
                  <div className="auth-input-wrapper">
                    <Mail className="auth-input-icon" aria-hidden="true" />
                    <input
                      id="signin-email"
                      type="email"
                      required
                      autoComplete="email"
                      inputMode="email"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={signInEmail}
                      onChange={(e) => setSignInEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="auth-input"
                    />
                  </div>
                </div>

                {passwordField("signin-password", signInPassword, setSignInPassword, showSignInPassword, setShowSignInPassword, "current-password")}
                <p className="auth-forgot">
                  <Link href={signInEmail.trim() ? `/forgot-password?email=${encodeURIComponent(signInEmail.trim())}` : "/forgot-password"} className="auth-forgot-link">
                    Forgot password?
                  </Link>
                </p>

                <button type="submit" disabled={loading} className="auth-submit">
                  <span>{loading ? "Logging In…" : "Login"}</span>
                  {!loading && <ArrowRight aria-hidden="true" />}
                </button>

                <p className="auth-switch">
                  Don&apos;t have an account?
                  <button type="button" onClick={() => switchMode("signup")} className="auth-switch-btn">
                    Sign up
                  </button>
                </p>
              </form>
            )}

            {/* ===================== SIGN UP FORM ===================== */}
            {!isVerify && !isSignIn && (
              <form onSubmit={handleSignUp} className="auth-form" noValidate>
                <div className="auth-field-row">
                <div className="auth-field">
                  <label htmlFor="signup-name" className="auth-label">Full Legal Name</label>
                  <div className="auth-input-wrapper">
                    <User className="auth-input-icon" aria-hidden="true" />
                    <input
                      id="signup-name"
                      type="text"
                      required
                      autoComplete="name"
                      value={signUpFullName}
                      onChange={(e) => setSignUpFullName(e.target.value)}
                      placeholder="e.g. Almaz Hailu"
                      className="auth-input"
                    />
                  </div>
                </div>

                <div className="auth-field">
                  <label htmlFor="signup-email" className="auth-label">Email Address</label>
                  <div className="auth-input-wrapper">
                    <Mail className="auth-input-icon" aria-hidden="true" />
                    <input
                      id="signup-email"
                      type="email"
                      required
                      autoComplete="email"
                      inputMode="email"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={signUpEmail}
                      onChange={(e) => setSignUpEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="auth-input"
                    />
                  </div>
                </div>
                </div>

                <div className="auth-field-row">
                  {passwordField("signup-password", signUpPassword, setSignUpPassword, showSignUpPassword, setShowSignUpPassword, "new-password", "Password", "8+ characters")}
                  {passwordField("signup-confirm-password", signUpConfirmPassword, setSignUpConfirmPassword, showSignUpConfirm, setShowSignUpConfirm, "new-password", "Confirm Password", "Type again")}
                </div>

                <button type="submit" disabled={loading} className="auth-submit">
                  <span>{loading ? "Creating Account…" : "Create Account"}</span>
                  {!loading && <ArrowRight aria-hidden="true" />}
                </button>

                <p className="auth-switch">
                  Already have an account?
                  <button type="button" onClick={() => switchMode("signin")} className="auth-switch-btn">
                    Login
                  </button>
                </p>
              </form>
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
