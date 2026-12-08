/**
 * Frontend helpers for authentication forms. Pure functions only — no state, no API calls, no DOM.
 *
 * Credentials are checked and access tokens (JWT) are issued only by the server
 * (POST /auth/login, /auth/verify-email, /auth/reset-password, /auth/accept-invitation); the token is kept in an HTTP-only
 * cookie that page scripts cannot read.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Validates basic email address format (the server validates it again).
 * @param {string} email
 * @returns {boolean}
 */
export function isValidEmail(email) {
  if (!email) return false;
  const value = String(email).trim();
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

/** Trimmed, lower-case email address, as the server stores it. */
export function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

/**
 * Password rule shared with the server: 8 to 128 characters with at least one digit or symbol.
 * @returns {string} an error message, or "" when the password is acceptable
 */
export function passwordProblem(password) {
  const value = String(password || "");
  if (value.length < 8) return "Password must be at least 8 characters.";
  if (value.length > 128) return "Password must be at most 128 characters.";
  if (!/[\p{Nd}\p{P}\p{S}]/u.test(value)) return "Password must include a number or a symbol.";
  return "";
}
