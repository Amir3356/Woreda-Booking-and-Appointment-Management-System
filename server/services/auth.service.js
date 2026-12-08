// Registration, sign-in, email verification, Google sign-in, profile lookup and logout.
//
// Citizens identify themselves by email address:
//   - Email + password: the account is created unverified and a 6-digit code is emailed (SMTP).
//     Entering the code verifies the email and signs the citizen in. Later sign-ins need only the
//     password; a code is asked again only while the email is still unverified.
//   - Continue with Google: Google has verified the email, so no code is asked. An unknown email gets
//     a new citizen account; a known one is signed in (and linked to the Google account).
// Every method ends in the same access JWT (utils/token.js), so authorization is identical.
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import {
  ConflictError, EmailNotVerifiedError, ForbiddenError, NotFoundError, ServiceUnavailableError,
  TooManyAttemptsError, UnauthorizedError, isDuplicateKey,
} from "../utils/errors.js";
import { newId } from "../utils/id.js";
import { issueToken, toSeconds } from "../utils/token.js";
import { verifyGoogleIdToken } from "../utils/google.js";
import { isPendingInvite } from "./invitation.service.js";
import { toJSON } from "../models/user.model.js";
import * as users from "../repositories/user.repository.js";
import * as sessions from "../repositories/session.repository.js";
import * as otps from "../repositories/otp.repository.js";
import * as resets from "../repositories/passwordReset.repository.js";
import { hashLinkToken, newLinkToken } from "../utils/linkToken.js";

const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCKOUT_WINDOW_SECONDS = 15 * 60;
const BCRYPT_COST = 10;

const OTP_PURPOSE = "verify_email";
const OTP_TTL_SECONDS = 10 * 60; // a code is valid for 10 minutes
const OTP_RESEND_COOLDOWN_SECONDS = 60; // at most one code per minute
const OTP_MAX_SENDS_PER_HOUR = 5;
const OTP_MAX_ATTEMPTS = 5; // wrong guesses before the code is withdrawn

const INVALID_CODE = "the code is incorrect or has expired, request a new code";

const RESET_TTL_MINUTES = 60; // a reset link works for an hour
const RESET_COOLDOWN_SECONDS = 60; // at most one reset email a minute per account
const RESET_MAX_PER_HOUR = 5;
const INVALID_RESET_LINK = "This password reset link is invalid, has expired or was already used. Request a new one.";

export function createAuthService({
  jwtSecret, jwtExpiresIn = "7d", googleClientId = "", appUrl = "http://localhost:3000", mail, invitations, logger, events,
}) {
  const appBase = String(appUrl).replace(/\/+$/, "");
  const tokenSeconds = toSeconds(jwtExpiresIn);
  const session = (user) => ({ token: issueToken(jwtSecret, user, { expiresIn: tokenSeconds }), expiresIn: tokenSeconds, user });

  /** HMAC of the code bound to the account, so a stolen table reveals no usable codes. */
  const hashCode = (userId, code) => createHmac("sha256", jwtSecret).update(`${OTP_PURPOSE}:${userId}:${code}`).digest("hex");

  const sameHash = (a, b) => {
    const x = Buffer.from(a, "hex");
    const y = Buffer.from(b, "hex");
    return x.length === y.length && timingSafeEqual(x, y);
  };

  /**
   * Emails a new code to user, enforcing the resend cooldown and hourly limit.
   * With strict = false a limit only skips sending (used where a code is a side effect, e.g. sign-in).
   * Returns the seconds until another code may be requested.
   */
  async function sendCode(user, { strict = true } = {}) {
    const { secondsSinceLast, sentLastHour } = await otps.sendStats(user.id, OTP_PURPOSE);
    if (secondsSinceLast !== null && secondsSinceLast < OTP_RESEND_COOLDOWN_SECONDS) {
      const wait = OTP_RESEND_COOLDOWN_SECONDS - secondsSinceLast;
      if (strict) throw new TooManyAttemptsError(`please wait ${wait} seconds before requesting another code`);
      return wait;
    }
    if (sentLastHour >= OTP_MAX_SENDS_PER_HOUR) {
      if (strict) throw new TooManyAttemptsError("too many codes requested, try again in an hour");
      return OTP_RESEND_COOLDOWN_SECONDS;
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await otps.create({ userId: user.id, purpose: OTP_PURPOSE, codeHash: hashCode(user.id, code), ttlSeconds: OTP_TTL_SECONDS });
    await mail.sendVerificationCode({ to: user.email, fullName: user.fullName, code, expiresInMinutes: OTP_TTL_SECONDS / 60 });
    return OTP_RESEND_COOLDOWN_SECONDS;
  }

  const pending = (email, resendAvailableInSeconds) => ({
    pendingVerification: true,
    email,
    codeExpiresInSeconds: OTP_TTL_SECONDS,
    resendAvailableInSeconds,
  });

  /** Common checks before a session is issued for an existing account. */
  function assertCanSignIn(user) {
    if (!user.isActive) throw new UnauthorizedError("account is deactivated");
    // A department officer works only on their own department's appointments; without one
    // (e.g. the department was deleted) the account cannot be scoped, so it may not sign in.
    if (user.role === "OFFICER" && !user.departmentId) {
      throw new UnauthorizedError("staff account is not assigned to a department");
    }
  }

  return {
    /**
     * Email + password sign-up for a CITIZEN. Creates the account unverified and emails a code;
     * no session yet. Signing up again with an email that was never verified replaces the name and
     * password and sends a fresh code. f: validated body (validations/auth.validation.js).
     */
    async register(f) {
      const passwordHash = await bcrypt.hash(f.password, BCRYPT_COST);
      const existing = await users.findByEmail(f.email);
      let user;
      if (existing) {
        if (existing.role !== "CITIZEN" || existing.emailVerified) {
          throw new ConflictError(existing.authProvider === "google"
            ? "this email is already registered, continue with Google to sign in"
            : "this email is already registered, sign in instead");
        }
        await users.updateUnverifiedCitizen(existing.id, { fullName: f.fullName, passwordHash });
        user = { ...existing, fullName: f.fullName };
      } else {
        const id = newId("usr");
        try {
          user = await users.create({
            id, fullName: f.fullName, email: f.email, passwordHash,
            // national_id is required and unique: store an internal placeholder from the account id.
            nationalId: `ET-CIT-${id.slice(4)}`, role: "CITIZEN", departmentId: null, counterNumber: null,
            address: null, isActive: true, emailVerified: false, authProvider: "password",
          });
        } catch (err) {
          throw isDuplicateKey(err) ? new ConflictError("this email is already registered, sign in instead") : err;
        }
      }
      const resendIn = await sendCode(user, { strict: false });
      return pending(user.email, resendIn);
    },

    /** Checks the emailed code; on success the email is verified and the citizen is signed in. */
    async verifyEmail({ email, code }) {
      const user = await users.findByEmail(email);
      if (!user || user.role !== "CITIZEN") throw new UnauthorizedError(INVALID_CODE);
      if (user.emailVerified) throw new ConflictError("this email is already verified, sign in instead");

      const otp = await otps.findOpen(user.id, OTP_PURPOSE);
      if (!otp) throw new UnauthorizedError(INVALID_CODE);
      if (otp.attempts >= OTP_MAX_ATTEMPTS) {
        await otps.retire(otp.id);
        throw new TooManyAttemptsError("too many incorrect codes, request a new code");
      }
      if (!sameHash(otp.codeHash, hashCode(user.id, code))) {
        const attempts = await otps.addAttempt(otp.id);
        if (attempts >= OTP_MAX_ATTEMPTS) {
          await otps.retire(otp.id);
          throw new TooManyAttemptsError("too many incorrect codes, request a new code");
        }
        throw new UnauthorizedError(`the code is incorrect (${OTP_MAX_ATTEMPTS - attempts} attempts left)`);
      }
      // Single use: only one request can consume the code.
      if (!(await otps.consume(otp.id))) throw new UnauthorizedError(INVALID_CODE);

      await users.markEmailVerified(user.id);
      assertCanSignIn(user);
      const userData = toJSON({ ...user, emailVerified: true });
      events?.publish("citizen.registered", user.id, userData);
      return session(userData);
    },

    /**
     * Sends another code. The answer is the same whether or not the email belongs to an unverified
     * account, so it cannot be used to find out which emails are registered.
     */
    async resendCode({ email }) {
      const user = await users.findByEmail(email);
      if (!user || user.role !== "CITIZEN" || user.emailVerified) return pending(email, OTP_RESEND_COOLDOWN_SECONDS);
      const resendIn = await sendCode(user, { strict: true });
      return pending(user.email, resendIn);
    },

    /**
     * Email + password sign-in for every role. Locks that email for 15 minutes after 5 failures.
     * A citizen whose email is still unverified gets a new code and a 403 EMAIL_NOT_VERIFIED.
     */
    async login({ email, password }) {
      if ((await sessions.loginFailures(email)) >= MAX_LOGIN_FAILURES) {
        throw new TooManyAttemptsError(`too many failed sign-in attempts, try again in ${LOGIN_LOCKOUT_WINDOW_SECONDS / 60} minutes`);
      }
      const user = await users.findByEmail(email);
      if (user && !user.passwordHash && user.authProvider === "google") {
        throw new UnauthorizedError("this account uses Google sign-in, continue with Google");
      }
      if (isPendingInvite(user)) {
        throw new UnauthorizedError("your account is not activated yet: open the invitation link in your email to set your password");
      }
      const valid = user?.passwordHash && (await bcrypt.compare(password, user.passwordHash));
      if (!valid) {
        await sessions.recordLoginFailure(email, LOGIN_LOCKOUT_WINDOW_SECONDS)
          .catch((err) => logger.warn({ err: err.message }, "record login failure"));
        throw new UnauthorizedError("invalid email or password");
      }
      assertCanSignIn(user);
      await sessions.clearLoginFailures(email).catch((err) => logger.warn({ err: err.message }, "clear login failures"));
      if (user.role === "CITIZEN" && !user.emailVerified) {
        await sendCode(user, { strict: false });
        throw new EmailNotVerifiedError(user.email);
      }
      return session(toJSON(user));
    },

    /**
     * Continue with Google (citizens). credential: the ID token from Google Identity Services.
     * Returns the session plus created: true when a new account was made.
     */
    async google({ credential }) {
      if (!googleClientId) throw new ServiceUnavailableError("Google sign-in is not configured");
      let claims;
      try {
        claims = await verifyGoogleIdToken(credential, googleClientId);
      } catch (err) {
        logger.warn({ err: err.message }, "Google ID token rejected");
        throw new UnauthorizedError("Google sign-in failed, please try again");
      }
      const email = String(claims.email || "").trim().toLowerCase();
      if (!email || claims.email_verified !== true) {
        throw new UnauthorizedError("your Google account has no verified email address");
      }

      let user = (await users.findByGoogleSub(claims.sub)) ?? (await users.findByEmail(email));
      if (user) {
        if (user.role !== "CITIZEN") throw new ForbiddenError("Staff accounts sign in with their email and password.");
        if (user.googleSub && user.googleSub !== claims.sub) {
          throw new ConflictError("this email is linked to a different Google account");
        }
        assertCanSignIn(user);
        if (!user.googleSub) await users.linkGoogle(user.id, claims.sub);
        return { ...session(toJSON({ ...user, emailVerified: true })), created: false };
      }

      const id = newId("usr");
      const name = String(claims.name || "").trim();
      try {
        user = await users.create({
          id, fullName: name.length >= 3 ? name : email.split("@")[0], email, passwordHash: null,
          nationalId: `ET-CIT-${id.slice(4)}`, role: "CITIZEN", departmentId: null, counterNumber: null,
          address: null, isActive: true, emailVerified: true, authProvider: "google", googleSub: claims.sub,
        });
      } catch (err) {
        // Two sign-ins at once: the other request created the account.
        if (!isDuplicateKey(err)) throw err;
        user = await users.findByEmail(email);
        if (!user) throw err;
        return { ...session(toJSON(user)), created: false };
      }
      const userData = toJSON(user);
      events?.publish("citizen.registered", user.id, userData);
      return { ...session(userData), created: true };
    },

    /** Who a staff invitation link is for (no secrets): name, email, role and department. */
    async invitation(token) {
      const { invite, user } = await invitations.lookup(token);
      return {
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        departmentName: user.departmentName || null,
        expiresAt: invite.expiresAt,
      };
    },

    /**
     * The invited staff member chooses a password: the link is used up, the password stored (bcrypt),
     * the email counts as verified (the link reached it) and a session is issued.
     */
    async acceptInvitation({ token, password }) {
      const { invite, user } = await invitations.lookup(token);
      assertCanSignIn(user);
      const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
      await invitations.consume(invite);
      await users.activateInvitedStaff(user.id, passwordHash);
      await sessions.clearLoginFailures(user.email).catch(() => {});
      const fresh = await users.findById(user.id);
      events?.publish("staff.updated", user.id, { id: user.id, invitationPending: false });
      return session(toJSON(fresh));
    },

    /**
     * Forgot password: emails a one-time reset link to the account with this email. The answer is
     * the same whether or not such an account exists (no account discovery); limits are per account
     * (1 a minute, 5 an hour) and silently skip sending. Invited staff who never set a password use
     * their invitation instead.
     */
    async requestPasswordReset({ email }) {
      const answer = { email, expiresInMinutes: RESET_TTL_MINUTES };
      const user = await users.findByEmail(email);
      if (!user || !user.isActive || isPendingInvite(user)) return answer;
      const { secondsSinceLast, sentLastHour } = await resets.sendStats(user.id);
      if ((secondsSinceLast !== null && secondsSinceLast < RESET_COOLDOWN_SECONDS) || sentLastHour >= RESET_MAX_PER_HOUR) {
        logger.warn({ userId: user.id }, "password reset email skipped (limit)");
        return answer;
      }
      const token = newLinkToken();
      await resets.create({ id: newId("pwr"), userId: user.id, tokenHash: hashLinkToken(token), ttlSeconds: RESET_TTL_MINUTES * 60 });
      try {
        await mail.sendPasswordReset({
          to: user.email,
          fullName: user.fullName,
          link: `${appBase}/reset-password?token=${encodeURIComponent(token)}`,
          expiresInMinutes: RESET_TTL_MINUTES,
        });
      } catch (err) {
        // Same answer either way; the failure is logged for the administrator.
        logger.error({ err: err.message, userId: user.id }, "password reset email failed");
      }
      return answer;
    },

    /** Checks a reset link before the form is shown: {fullName}. */
    async passwordResetInfo(token) {
      const reset = await resets.findOpen(hashLinkToken(token));
      const user = reset && (await users.findById(reset.userId));
      if (!user || !user.isActive) throw new NotFoundError(INVALID_RESET_LINK);
      return { fullName: user.fullName };
    },

    /**
     * Sets the new password from a reset link (single use). Every other session of the account ends,
     * the login lockout is cleared, and the user is signed in here.
     */
    async resetPassword({ token, password }) {
      const reset = await resets.findOpen(hashLinkToken(token));
      const user = reset && (await users.findById(reset.userId));
      if (!user || !user.isActive) throw new NotFoundError(INVALID_RESET_LINK);
      assertCanSignIn(user);
      const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
      if (!(await resets.consume(reset.id))) throw new NotFoundError(INVALID_RESET_LINK);
      await users.resetPassword(user.id, passwordHash);
      await sessions.clearLoginFailures(user.email).catch(() => {});
      return session(toJSON(await users.findById(user.id)));
    },

    /** The profile of the signed-in user. */
    async me(userId) {
      const user = await users.findById(userId);
      if (!user) throw new NotFoundError();
      return toJSON(user);
    },

    /** A fresh access token for an account (sliding sign-in while the citizen keeps using the app). */
    refresh(user) {
      return session(user);
    },

    /** Revokes the token until it would have expired anyway; middleware/jwt.js then treats it as no token. */
    async logout(caller) {
      if (caller.tokenId) await sessions.revokeToken(caller.tokenId, tokenSeconds);
    },

    /** Used by middleware/jwt.js on every request carrying a token (sign-out, or older than a password reset). */
    isRevoked(jti, claims = {}) {
      return sessions.isRevoked(jti, claims.sub ?? null, claims.iat ?? null);
    },
  };
}
