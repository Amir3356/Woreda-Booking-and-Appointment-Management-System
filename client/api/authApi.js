import { http, session, rememberCsrfToken } from "./httpClient";

// Module 1: /auth
// The server keeps the access token (JWT) in an HTTP-only cookie: responses carry the user
// profile and a CSRF token, never the token itself.
const signedIn = (res) => {
  rememberCsrfToken(res.data?.csrfToken);
  return res;
};

export const authApi = {
  /** Email + password sign-up. Resolves to { pendingVerification, email, resendAvailableInSeconds }: no session yet. */
  register: (payload) => http.post("/auth/register", payload),
  /** The 6-digit code from the email; signs the citizen in. */
  async verifyEmail({ email, code }) {
    return signedIn(await http.post("/auth/verify-email", { email, code }));
  },
  resendCode: (email) => http.post("/auth/resend-code", { email }),
  /** Email + password sign-in (every role). Rejects with code EMAIL_NOT_VERIFIED for an unverified citizen. */
  async login({ email, password }) {
    return signedIn(await http.post("/auth/login", { email, password }));
  },
  /** Staff invitation link: whose account it is (404 when invalid, expired or used). */
  invitation: (token) => http.get("/auth/invitation", { token }),
  /** The invited staff member chooses a password; signs them in. */
  async acceptInvitation({ token, password }) {
    return signedIn(await http.post("/auth/accept-invitation", { token, password }));
  },
  /** Forgot password: emails a reset link if an account uses this email (same answer either way). */
  forgotPassword: (email) => http.post("/auth/forgot-password", { email }),
  /** Reset link: whose account it is (404 when invalid, expired or used). */
  resetPasswordInfo: (token) => http.get("/auth/reset-password", { token }),
  /** Sets the new password from the link; signs in and ends every other session. */
  async resetPassword({ token, password }) {
    return signedIn(await http.post("/auth/reset-password", { token, password }));
  },
  /** The signed-in user (401 when the session is missing or expired). */
  me: () => http.get("/auth/me"),
  csrf: () => http.get("/auth/csrf"),
  async logout() {
    try {
      return await http.post("/auth/logout");
    } finally {
      session.clear();
    }
  },
};
