// /api/v1/auth: read request, invoke service, manage the HTTP-only JWT cookie & CSRF token, send envelope.
//
// The access token travels only in the HTTP-only "woreda_token" cookie: page scripts cannot read it,
// so it is not exposed to XSS, and it is not repeated in response bodies. The cookie lives exactly
// as long as the token (JWT_EXPIRES_IN).
import { ok } from "../utils/response.js";
import { AUTH_COOKIE_NAME } from "../middleware/jwt.js";
import { setCsrfCookie, clearCsrfCookie, generateCsrfToken, CSRF_COOKIE_NAME } from "../middleware/csrf.js";
import { config } from "../config/index.js";

const cookieOptions = (maxAgeSeconds) => ({
  httpOnly: true, // JavaScript cannot access this cookie, preventing XSS-based token theft
  secure: config.isProduction, // Only send over HTTPS in production
  sameSite: "lax", // Not sent on cross-site sub-requests (CSRF mitigation, with the CSRF token)
  path: "/",
  maxAge: maxAgeSeconds * 1000,
});

/** Sets the session cookie and a fresh CSRF token; returns the body for the client (no token). */
function startSession(res, { token, expiresIn, user }) {
  res.cookie(AUTH_COOKIE_NAME, token, cookieOptions(expiresIn));
  const csrfToken = setCsrfCookie(res, generateCsrfToken(), config.isProduction);
  return { user, expiresIn, csrfToken };
}

export function createAuthController(authService) {
  return {
    /** Email + password sign-up: the account waits for the emailed code (no session yet). */
    async register(req, res) {
      const result = await authService.register(req.body);
      ok(res, 201, "Account created. Enter the verification code sent to your email.", result);
    },

    async verifyEmail(req, res) {
      const result = await authService.verifyEmail(req.body);
      ok(res, 200, "Email verified. You are signed in.", startSession(res, result));
    },

    async resendCode(req, res) {
      const result = await authService.resendCode(req.body);
      ok(res, 200, "If the email belongs to an account waiting for verification, a new code was sent.", result);
    },

    async login(req, res) {
      const result = await authService.login(req.body);
      ok(res, 200, "Authentication successful.", startSession(res, result));
    },

    async google(req, res) {
      const result = await authService.google(req.body);
      ok(res, result.created ? 201 : 200, result.created ? "Account created with Google." : "Signed in with Google.",
        { ...startSession(res, result), created: result.created });
    },

    /** Staff invitation link: whose account it is (shown on the "choose your password" page). */
    async invitation(req, res) {
      ok(res, 200, "Invitation is valid.", await authService.invitation(req.validatedQuery.token));
    },

    /** The staff member chooses their password; the account is activated and signed in. */
    async acceptInvitation(req, res) {
      const result = await authService.acceptInvitation(req.body);
      ok(res, 200, "Your password is set. Welcome to WoredaCare.", startSession(res, result));
    },

    async forgotPassword(req, res) {
      const result = await authService.requestPasswordReset(req.body);
      ok(res, 200, "If an account uses this email, a password reset link has been sent to it.", result);
    },

    async resetPasswordInfo(req, res) {
      ok(res, 200, "Reset link is valid.", await authService.passwordResetInfo(req.validatedQuery.token));
    },

    async resetPassword(req, res) {
      const result = await authService.resetPassword(req.body);
      ok(res, 200, "Your password has been changed. You are signed in.", startSession(res, result));
    },

    /** The signed-in profile; also renews the token so an active user stays signed in. */
    async me(req, res) {
      const user = await authService.me(req.caller.userId);
      const { token, expiresIn } = authService.refresh(user);
      res.cookie(AUTH_COOKIE_NAME, token, cookieOptions(expiresIn));
      ok(res, 200, "Profile retrieved successfully.", user);
    },

    async csrf(req, res) {
      const existingToken = req.cookies?.[CSRF_COOKIE_NAME];
      const token = existingToken || setCsrfCookie(res, generateCsrfToken(), config.isProduction);
      ok(res, 200, "CSRF token initialized successfully.", { csrfToken: token });
    },

    async logout(req, res) {
      await authService.logout(req.caller);
      res.clearCookie(AUTH_COOKIE_NAME, { httpOnly: true, secure: config.isProduction, sameSite: "lax", path: "/" });
      clearCsrfCookie(res, config.isProduction);
      ok(res, 200, "Logged out successfully.", null);
    },
  };
}
