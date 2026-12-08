// /api/v1/auth request bodies.
import { z } from "zod";
import { email, requiredText } from "./common.js";

const PASSWORD = "Password must be at least 8 characters and include a digit or symbol.";

// Citizens register with their email address and a password; a code is then emailed to them.
export const registerSchema = z.object({
  fullName: requiredText("Full name is required (min 3 characters).", 3),
  email,
  // At least 8 characters and one digit, punctuation mark or symbol.
  password: z.string({ error: PASSWORD }).min(8, { error: PASSWORD }).max(128, { error: PASSWORD })
    .regex(/[\p{Nd}\p{P}\p{S}]/u, { error: PASSWORD }),
});

// Every role signs in with email address and password.
export const loginSchema = z.object({
  email,
  password: z.string({ error: "Password is required." }).min(1, { error: "Password is required." }).max(128),
});

const CODE = "Enter the 6-digit code from the email.";

export const verifyEmailSchema = z.object({
  email,
  code: z.string({ error: CODE }).trim().regex(/^\d{6}$/, { error: CODE }),
});

export const resendCodeSchema = z.object({ email });

// One-time links (/accept-invite?token=..., /reset-password?token=...): 43 base64url characters.
const linkToken = (error) => z.string({ error }).trim().regex(/^[A-Za-z0-9_-]{20,200}$/, { error });
const inviteToken = linkToken("Invitation link is incomplete.");
const resetToken = linkToken("Password reset link is incomplete.");

export const invitationQuery = z.object({ token: inviteToken });

// The staff member chooses their first password (same rule as citizen passwords).
export const acceptInvitationSchema = z.object({
  token: inviteToken,
  password: z.string({ error: PASSWORD }).min(8, { error: PASSWORD }).max(128, { error: PASSWORD })
    .regex(/[\p{Nd}\p{P}\p{S}]/u, { error: PASSWORD }),
});

// Forgot password.
export const forgotPasswordSchema = z.object({ email });
export const resetPasswordQuery = z.object({ token: resetToken });
export const resetPasswordSchema = acceptInvitationSchema.extend({ token: resetToken });

// The ID token ("credential") from the Google Identity Services button.
export const googleSchema = z.object({
  credential: z.string({ error: "Google credential is required." }).min(20, { error: "Google credential is required." }).max(4096),
});
