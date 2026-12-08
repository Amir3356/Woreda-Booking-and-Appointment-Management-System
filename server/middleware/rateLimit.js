// Per-IP rate limiting (token bucket, in memory). Excess requests get 429 TOO_MANY_REQUESTS with a
// Retry-After header; every response carries RateLimit-Limit / RateLimit-Remaining / RateLimit-Reset
// (seconds until the bucket is full again) so clients can slow down before they are refused.
//
// Layers (app.js):
//   - the whole API: 5 requests/second per IP, bursts of 50;
//   - each public authentication route: its own, much stricter budget (AUTH_RATE_LIMITS below), so
//     e.g. requesting codes cannot use up the sign-in budget and the routes that send email are the
//     strictest.
// On top of these per-IP limits the auth service limits per account: 5 failed sign-ins lock that
// email for 15 minutes, a verification code allows 5 guesses, and codes can be sent once a minute
// and 5 times an hour.
//
// The buckets live in this process. With several server instances each keeps its own count; use a
// shared store (e.g. Redis) then. Behind a reverse proxy set TRUST_PROXY (config/index.js) so req.ip
// is the citizen's address, not the proxy's.
import { fail } from "../utils/response.js";

/** "45 seconds", "1 minute", "12 minutes". */
function waitText(seconds) {
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/**
 * ratePerSecond: refill rate; burst: bucket size (the most requests at once).
 * message: what a refused client is told (the wait time is appended).
 * now: clock, replaceable in tests.
 */
export function rateLimit({
  ratePerSecond,
  burst,
  message = "Too many requests. Please slow down.",
  now = () => Date.now(),
}) {
  const buckets = new Map(); // ip -> { tokens, at }
  // Forget idle clients so the map does not grow without bound.
  const idleMs = Math.max(10 * 60 * 1000, (burst / ratePerSecond) * 1000);
  const sweep = setInterval(() => {
    const cutoff = now() - idleMs;
    for (const [ip, b] of buckets) if (b.at < cutoff) buckets.delete(ip);
  }, 60 * 1000);
  sweep.unref();

  const middleware = (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || "";
    const t = now();
    const b = buckets.get(ip) ?? { tokens: burst, at: t };
    b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 1000) * ratePerSecond);
    b.at = t;
    buckets.set(ip, b);

    const allowed = b.tokens >= 1;
    if (allowed) b.tokens -= 1;
    res.setHeader("RateLimit-Limit", String(burst));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, Math.floor(b.tokens))));
    res.setHeader("RateLimit-Reset", String(Math.ceil((burst - b.tokens) / ratePerSecond)));
    if (allowed) return next();

    const retryAfter = Math.max(1, Math.ceil((1 - b.tokens) / ratePerSecond));
    res.setHeader("Retry-After", String(retryAfter));
    return fail(res, req, 429, "TOO_MANY_REQUESTS", `${message} Please try again in ${waitText(retryAfter)}.`, [
      { field: "retryAfter", issue: String(retryAfter) },
    ]);
  };
  middleware.reset = () => buckets.clear(); // for tests
  return middleware;
}

/** A budget of `max` requests per `windowSeconds`, refilled evenly over the window. */
export const perWindow = (max, windowSeconds, message) =>
  ({ ratePerSecond: max / windowSeconds, burst: max, message });

/**
 * Per-IP budgets of the public authentication routes (path under /api/v1).
 * Generous enough for a family or an internet café sharing one address, far too small for guessing.
 */
export const AUTH_RATE_LIMITS = {
  "/auth/login": perWindow(10, 60, "Too many login attempts from this network."),
  "/auth/register": perWindow(10, 15 * 60, "Too many sign-ups from this network."),
  "/auth/verify-email": perWindow(10, 60, "Too many verification attempts from this network."),
  "/auth/resend-code": perWindow(5, 15 * 60, "Too many code requests from this network."),
  "/auth/google": perWindow(10, 60, "Too many sign-in attempts from this network."),
  "/auth/logout": perWindow(30, 60, "Too many requests."),
  "/auth/invitation": perWindow(20, 60, "Too many requests from this network."),
  "/auth/accept-invitation": perWindow(10, 60, "Too many attempts from this network."),
  // Sends email: as strict as code re-sends.
  "/auth/forgot-password": perWindow(5, 15 * 60, "Too many password reset requests from this network."),
  "/auth/reset-password": perWindow(20, 60, "Too many attempts from this network."),
};
