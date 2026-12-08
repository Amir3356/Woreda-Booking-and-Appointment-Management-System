// Access JWTs: HS256 with name, role, dept (omitted when empty), srvs, iss, sub, iat, exp and a 16-hex jti.
// The same token is issued for every sign-in method (email + password, email OTP, password reset, staff invitation), so all of
// them go through the same authorization (middleware/jwt.js → CASL abilities).
import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";

const ISSUER = "woreda-auth-service";
const DEFAULT_EXPIRES_IN = "7d";

const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

/** "7d" / "12h" / "30m" / "45s" / 3600 / "3600" -> seconds. Anything else falls back to 7 days. */
export function toSeconds(expiresIn = DEFAULT_EXPIRES_IN) {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) return Math.floor(expiresIn);
  const m = /^\s*(\d+)\s*([smhdw]?)\s*$/i.exec(String(expiresIn));
  if (!m || Number(m[1]) <= 0) return 7 * 86400;
  return Number(m[1]) * (UNIT_SECONDS[(m[2] || "s").toLowerCase()]);
}

/** Signs an access token for user. options.expiresIn: seconds or "7d"-style duration. */
export function issueToken(secret, user, { expiresIn = DEFAULT_EXPIRES_IN, now = Date.now() } = {}) {
  const iat = Math.floor(now / 1000);
  const claims = { name: user.fullName, role: user.role };
  if (user.departmentId) claims.dept = user.departmentId;
  if (user.serviceIds && Array.isArray(user.serviceIds) && user.serviceIds.length > 0) {
    claims.srvs = user.serviceIds.join(",");
  }
  Object.assign(claims, {
    iss: ISSUER, sub: user.id, iat, exp: iat + toSeconds(expiresIn), jti: randomBytes(8).toString("hex"),
  });
  return jwt.sign(claims, secret, { algorithm: "HS256" });
}

/** The verified claims, or null when the token is invalid, malformed, from another issuer or expired. */
export function verifyToken(secret, raw) {
  try {
    const c = jwt.verify(raw, secret, { algorithms: ["HS256"], issuer: ISSUER });
    if (typeof c !== "object" || c === null || typeof c.exp !== "number") return null;
    for (const k of ["sub", "jti", "name", "role", "dept", "srvs"]) {
      if (c[k] !== undefined && typeof c[k] !== "string") return null;
    }
    return c;
  } catch {
    return null;
  }
}
