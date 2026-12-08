// /api/v1/auth: sign-up, email verification, sign-in (password or Google) are public;
// me and logout need a signed-in user.
import { Router } from "express";
import { verifyJwtToken } from "../middleware/jwt.js";
import { checkAbility } from "../middleware/casl.js";
import { Actions, Subjects } from "../security/abilities.js";
import { validate } from "../middleware/validate.js";
import {
  acceptInvitationSchema, forgotPasswordSchema, googleSchema, resetPasswordQuery, resetPasswordSchema, invitationQuery, loginSchema, registerSchema, resendCodeSchema, verifyEmailSchema,
} from "../validations/auth.validation.js";

/** Public sign-in endpoints: rate limited more strictly and exempt from the CSRF header check (app.js, middleware/csrf.js). */
export const PUBLIC_AUTH_PATHS = [
  "/auth/login", "/auth/register", "/auth/verify-email", "/auth/resend-code", "/auth/google", "/auth/logout",
  "/auth/invitation", "/auth/accept-invitation",
  "/auth/forgot-password", "/auth/reset-password",
];

export function createAuthRoutes(c) {
  const router = Router();
  router.get("/csrf", c.csrf);
  router.post("/register", validate({ body: registerSchema }), c.register);
  router.post("/verify-email", validate({ body: verifyEmailSchema }), c.verifyEmail);
  router.post("/resend-code", validate({ body: resendCodeSchema }), c.resendCode);
  router.post("/login", validate({ body: loginSchema }), c.login);
  router.post("/google", validate({ body: googleSchema }), c.google);
  // Staff invitation link: who it is for, then choosing the password (signs the staff member in).
  router.get("/invitation", validate({ query: invitationQuery }), c.invitation);
  router.post("/accept-invitation", validate({ body: acceptInvitationSchema }), c.acceptInvitation);
  // Forgot password: request a link by email, check it, choose the new password (signs in).
  router.post("/forgot-password", validate({ body: forgotPasswordSchema }), c.forgotPassword);
  router.get("/reset-password", validate({ query: resetPasswordQuery }), c.resetPasswordInfo);
  router.post("/reset-password", validate({ body: resetPasswordSchema }), c.resetPassword);
  router.get("/me", verifyJwtToken, checkAbility(Actions.READ, Subjects.AUTH), c.me);
  router.post("/logout", c.logout);
  return router;
}
