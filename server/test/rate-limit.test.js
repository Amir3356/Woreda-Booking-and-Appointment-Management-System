import test from "node:test";
import assert from "node:assert/strict";
import { rateLimit, perWindow, AUTH_RATE_LIMITS } from "../middleware/rateLimit.js";

/** Runs the middleware once for ip; returns {allowed, status, headers, body}. */
function hit(mw, ip = "10.0.0.1") {
  const headers = {};
  let status = 200;
  let body = null;
  let allowed = false;
  const req = { ip, get: () => "" };
  const res = {
    setHeader: (k, v) => (headers[k.toLowerCase()] = v),
    status(code) { status = code; return this; },
    json(b) { body = b; return this; },
  };
  mw(req, res, () => (allowed = true));
  return { allowed, status, headers, body };
}

test("rateLimit allows the burst, then refuses with 429, Retry-After and a wait message", () => {
  let clock = 1_000_000;
  const mw = rateLimit({ ...perWindow(3, 60, "Too many login attempts."), now: () => clock });
  const first = hit(mw);
  assert.equal(first.allowed, true);
  assert.equal(first.headers["ratelimit-limit"], "3");
  assert.equal(first.headers["ratelimit-remaining"], "2");
  assert.equal(hit(mw).allowed, true);
  assert.equal(hit(mw).allowed, true);

  const refused = hit(mw);
  assert.equal(refused.allowed, false);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error.code, "TOO_MANY_REQUESTS");
  assert.equal(refused.headers["retry-after"], "20"); // one request per 20 s
  assert.equal(refused.headers["ratelimit-remaining"], "0");
  assert.match(refused.body.message, /^Too many login attempts\. Please try again in 20 seconds\.$/);

  clock += 20_000; // one request refilled
  assert.equal(hit(mw).allowed, true);
  assert.equal(hit(mw).allowed, false);
});

test("rateLimit counts each IP separately", () => {
  const mw = rateLimit({ ...perWindow(1, 60), now: () => 0 });
  assert.equal(hit(mw, "10.0.0.1").allowed, true);
  assert.equal(hit(mw, "10.0.0.1").allowed, false);
  assert.equal(hit(mw, "10.0.0.2").allowed, true, "another address has its own budget");
});

test("rateLimit states long waits in minutes", () => {
  const mw = rateLimit({ ...perWindow(5, 15 * 60, "Too many code requests."), now: () => 0 });
  for (let i = 0; i < 5; i += 1) hit(mw);
  const refused = hit(mw);
  assert.equal(refused.headers["retry-after"], "180");
  assert.match(refused.body.message, /try again in 3 minutes\.$/);
});

test("every public auth route that sends email or checks secrets has its own strict budget", () => {
  for (const path of ["/auth/login", "/auth/register", "/auth/verify-email", "/auth/resend-code"]) {
    const l = AUTH_RATE_LIMITS[path];
    assert.ok(l, `${path} is limited`);
    assert.ok(l.burst <= 10 && l.ratePerSecond * 60 <= 10, `${path} allows at most 10 per minute`);
  }
  assert.ok(AUTH_RATE_LIMITS["/auth/resend-code"].burst <= 5, "code re-sends (emails) are the strictest");
});
