// Runtime configuration from environment variables, with local-development defaults.
// dotenv loads server/.env (when present) into process.env first; variables already set in the
// environment win over the file.
import dotenv from "dotenv";

dotenv.config({ path: new URL("../.env", import.meta.url), quiet: true });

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
    // No built-in values: credentials never live in the source code. Set them in server/.env.
    fullName: env("SEED_ADMIN_NAME", ""),
    email: env("SEED_ADMIN_EMAIL", ""),
    password: env("SEED_ADMIN_PASSWORD", ""),
  },
  // Per-IP request limits (middleware/rateLimit.js); "false" turns them off (e.g. for load tests).
  rateLimitEnabled: env("RATE_LIMIT_ENABLED", "true") !== "false",
  // Behind a reverse proxy (nginx, a load balancer) the limits must count the citizen's address, not
  // the proxy's: set TRUST_PROXY to the number of proxies in front (usually 1) or "loopback".
  // Empty (default) = no proxy: X-Forwarded-For is ignored, so clients cannot fake their address.
  trustProxy: env("TRUST_PROXY", ""),
  logLevel: env("LOG_LEVEL", "info"),
  // Google AI Studio (Gemini) API key for the landing page Hero assistant.
  geminiApiKey: env("GEMINI_API_KEY", ""),
  geminiModel: env("GEMINI_MODEL", "gemini-3.5-flash-lite"),
};

// Anyone who knows the JWT secret can sign a session for any account (the administrator's
// included), so production refuses to start without a long, private one. The sample value from
// .env.example is public.
const SAMPLE_SECRET = "dev-secret-change-me";
if (config.isProduction && (config.jwtSecret === SAMPLE_SECRET || config.jwtSecret.length < 32)) {
  throw new Error(
    "JWT_SECRET must be a private random value of at least 32 characters in production " +
      '(e.g. node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))").',
  );
}
