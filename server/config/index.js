// Runtime configuration from environment variables, with local-development defaults.
// dotenv loads server/.env (when present) into process.env first; variables already set in the
// environment win over the file.
import fs from "node:fs";
import dotenv from "dotenv";

dotenv.config({ path: new URL("../.env", import.meta.url), quiet: true });

/**
 * The Google OAuth client ID is a public identifier (it is also shipped in the web app), so it lives
 * in client/.env as VITE_GOOGLE_CLIENT_ID instead of server/.env. The server needs the same value to
 * check that a Google ID token was issued for this app. GOOGLE_CLIENT_ID in the environment overrides it.
 */
function readClientGoogleClientId() {
  try {
    const parsed = dotenv.parse(fs.readFileSync(new URL("../../client/.env", import.meta.url)));
    return parsed.VITE_GOOGLE_CLIENT_ID || "";
  } catch {
    return "";
  }
}

const env = (key, fallback = "") => (process.env[key] === undefined || process.env[key] === "" ? fallback : process.env[key]);

// "Today" for bookings and the desk queue is the woreda's calendar day.
process.env.TZ = env("TZ", "Africa/Addis_Ababa");

export const config = {
  isProduction: env("NODE_ENV", "development") === "production",
  port: Number(env("PORT", "8080")),
  jwtSecret: env("JWT_SECRET", "dev-secret-change-me"),
  // Access-token lifetime: a number of seconds or a jsonwebtoken duration ("15m", "12h", "7d").
  jwtExpiresIn: env("JWT_EXPIRES_IN", "7d"),
  // Address of the web client; links in emails (staff invitations) point here.
  appUrl: env("APP_URL", "http://localhost:3000"),
  // Outgoing email (OTP codes) over SMTP. With Gmail use an App Password, never the account password.
  smtp: {
    host: env("SMTP_HOST", ""),
    port: Number(env("SMTP_PORT", "587")),
    user: env("SMTP_USER", ""),
    password: env("SMTP_PASSWORD", "").replace(/\s+/g, ""), // Google shows App Passwords in groups of 4
    fromEmail: env("SMTP_FROM_EMAIL", env("SMTP_USER", "")),
    fromName: env("SMTP_FROM_NAME", "WoredaCare"),
  },
  googleClientId: env("GOOGLE_CLIENT_ID", readClientGoogleClientId()),
  cookieSecret: env("COOKIE_SECRET", env("JWT_SECRET", "dev-secret-change-me")),
  db: {
    host: env("DB_HOST", "localhost"),
    port: Number(env("DB_PORT", "5432")),
    user: env("DB_USER", "postgres"),
    password: env("DB_PASSWORD", ""),
    database: env("DB_NAME", "woreda"),
    max: Number(env("DB_POOL_SIZE", "10")),
  },
  // Initial administrator created by `npm run seed` (seeds/). Change the password after the first sign-in.
  seedAdmin: {
    fullName: env("SEED_ADMIN_NAME", "Amir Siraj"),
    email: env("SEED_ADMIN_EMAIL", "amirsiraj1995@gmail.com"),
    password: env("SEED_ADMIN_PASSWORD", "AEHJSS36"),
  },
  // Per-IP request limits (middleware/rateLimit.js); "false" turns them off (e.g. for load tests).
  rateLimitEnabled: env("RATE_LIMIT_ENABLED", "true") !== "false",
  // Behind a reverse proxy (nginx, a load balancer) the limits must count the citizen's address, not
  // the proxy's: set TRUST_PROXY to the number of proxies in front (usually 1) or "loopback".
  // Empty (default) = no proxy: X-Forwarded-For is ignored, so clients cannot fake their address.
  trustProxy: env("TRUST_PROXY", ""),
  logLevel: env("LOG_LEVEL", "info"),
};
