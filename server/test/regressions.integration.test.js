// Integration regressions against a real PostgreSQL database and the full Express app.
//
// Uses its own throwaway database (TEST_DB_NAME, default "woreda_regression_test"), which is dropped
// and rebuilt from the migrations on every run, so it never touches the development database.
// Skipped when PostgreSQL is not reachable with the connection settings from server/.env.
//
// Covers:
//   1. An officer with assigned services can open the citizen directory (query used a missing column).
//   2. A citizen's queue position works for afternoon slots such as "15:00 PM" (bad ::time cast).
//   3. Appointment slips are only readable by the owner, in-scope staff and the admin.
//   4. Email sign-up: the emailed code (captured by a stub mailer) verifies the account once.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DB_NAME = process.env.TEST_DB_NAME || "woreda_regression_test";
const ADMIN = { email: "regression-admin@test.local", password: "Regression#2026" };

// Must be set before config/ is imported (dotenv never overrides variables already set).
Object.assign(process.env, {
  DB_NAME,
  RATE_LIMIT_ENABLED: "false",
  LOG_LEVEL: "silent",
  SEED_ADMIN_NAME: "Regression Admin",
  SEED_ADMIN_EMAIL: ADMIN.email,
  SEED_ADMIN_PASSWORD: ADMIN.password,
});

const { config } = await import("../config/index.js");
const pg = (await import("pg")).default;

async function postgresReachable() {
  const c = new pg.Client({ ...config.db, database: "postgres", connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => {});
  }
}

const skip = (await postgresReachable()) ? false : "PostgreSQL not reachable";

let server;
let realtime;
let closeDatabase;
let base;
const ctx = {};

/** Calls the API; token: sent as a Bearer token. The result's token is the one set in the HTTP-only cookie. */
async function api(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith("woreda_token="));
  const issued = cookie ? decodeURIComponent(cookie.slice("woreda_token=".length).split(";")[0]) : null;
  return { status: res.status, json: await res.json().catch(() => null), token: issued || null };
}

// Stub mailer: keeps the last code emailed to each address instead of sending it.
const sentCodes = new Map();
const stubMail = {
  configured: true,
  send: async () => {},
  sendVerificationCode: async ({ to, code }) => { sentCodes.set(to, code); },
  sendStaffInvitation: async ({ to, link }) => { sentInvites.set(to, link); },
  sendPasswordReset: async ({ to, link }) => { sentResets.set(to, link); },
  sendAppointmentDecision: async (m) => { sentDecisions.push(m); },
  sendAppointmentCancelled: async (m) => { sentCancellations.push(m); },
  sendQueuePositionUpdate: async (m) => { sentPositions.push(m); },
  sendServiceCompleted: async (m) => { sentCompletions.push(m); },
};
const sentPositions = []; // "your queue position has been updated" emails
const sentCompletions = []; // "service completed" emails to department officers
const sentCancellations = []; // cancellation emails to department officers
const sentDecisions = []; // approve / reject emails to citizens
const sentResets = new Map(); // email -> password reset link
const sentInvites = new Map(); // staff email -> invitation link

/** Registers a citizen with email + password and verifies the emailed code; returns the session token. */
async function registerCitizen(fullName, email, password = "Citizen#123") {
  const reg = await api("POST", "/auth/register", { body: { fullName, email, password } });
  assert.equal(reg.status, 201, `register ${email}: ${JSON.stringify(reg.json)}`);
  assert.equal(reg.token, null, "no session before the email is verified");
  const verified = await api("POST", "/auth/verify-email", { body: { email, code: sentCodes.get(email) } });
  assert.equal(verified.status, 200, `verify ${email}: ${JSON.stringify(verified.json)}`);
  assert.ok(verified.token, "session cookie after verification");
  assert.equal(verified.json.data.token, undefined, "token is not in the response body");
  return verified.token;
}

function futureDate(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

before(async () => {
  if (skip) return;
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/migrate.js", import.meta.url)), "fresh", "--seed"], {
    env: process.env,
    stdio: "ignore",
  });
  const { createApp } = await import("../app.js");
  ({ closeDatabase } = await import("../config/database.js"));
  const built = createApp({ mailService: stubMail });
  realtime = built.realtimeService;
  server = built.app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;

  const login = await api("POST", "/auth/login", { body: { email: ADMIN.email, password: ADMIN.password } });
  assert.equal(login.status, 200, "admin login");
  ctx.admin = login.token;

  const dept = await api("POST", "/departments", {
    token: ctx.admin,
    body: { name: "Regression Registry", code: "RGR", buildingRoom: "Block R, Room 1", contactEmail: "registry@woreda.gov.et" },
  });
  ctx.departmentId = dept.json.data.id;
  const svc = await api("POST", "/services", {
    token: ctx.admin,
    body: { departmentId: ctx.departmentId, name: "Regression Certificate", code: "RGC", requiredDocuments: ["Kebele ID"] },
  });
  ctx.serviceId = svc.json.data.id;
  const sched = await api("POST", "/schedules", {
    token: ctx.admin,
    body: {
      departmentId: ctx.departmentId,
      workingDays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
      openingTime: "08:00",
      closingTime: "17:00",
      dailyCapacity: 20,
      effectiveStartDate: futureDate(0),
    },
  });
  assert.equal(sched.status, 201, `schedule: ${JSON.stringify(sched.json)}`);

  // Provisioned the way the admin UI does it: an officer with explicitly assigned services.
  await api("POST", "/admin/users/provision", {
    token: ctx.admin,
    body: {
      fullName: "Regression Officer", email: "regression-officer@test.local", password: "Officer#123",
      role: "Department Officer", departmentId: ctx.departmentId, serviceIds: [ctx.serviceId],
    },
  });
  ctx.officer = (await api("POST", "/auth/login", { body: { email: "regression-officer@test.local", password: "Officer#123" } })).token;

  ctx.citizen = await registerCitizen("Regression Citizen", "regression-citizen@test.local");
  ctx.otherCitizen = await registerCitizen("Other Citizen", "other-citizen@test.local");

  // An afternoon slot: stored as "15:00 PM" (24-hour clock with a suffix).
  const booked = await api("POST", "/appointments", {
    token: ctx.citizen,
    body: { serviceId: ctx.serviceId, date: futureDate(3), timeSlot: "15:00 PM" },
  });
  assert.equal(booked.status, 201, `booking: ${JSON.stringify(booked.json)}`);
  ctx.appointmentId = booked.json.data.id;
});

after(async () => {
  if (skip) return;
  realtime?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
  await closeDatabase?.();
  const c = new pg.Client({ ...config.db, database: "postgres" });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS "${DB_NAME.replaceAll('"', '""')}" WITH (FORCE)`);
  await c.end();
});

test("officer with assigned services can list the citizen directory", { skip }, async () => {
  const res = await api("GET", "/admin/users/citizens", { token: ctx.officer });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  // The citizen booked in the officer's service, so they are in the officer's scoped directory.
  assert.ok(JSON.stringify(res.json.data).includes("Regression Citizen"));
});

test("citizen queue position works for an afternoon slot (\"15:00 PM\")", { skip }, async () => {
  const approve = await api("PATCH", `/appointments/${ctx.appointmentId}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));
  const checkIn = await api("POST", "/queue/verify-checkin", { token: ctx.officer, body: { appointmentId: ctx.appointmentId } });
  assert.equal(checkIn.status, 200, JSON.stringify(checkIn.json));

  const mine = await api("GET", "/queue/me", { token: ctx.citizen });
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  const board = await api("GET", "/queue", { token: ctx.officer });
  assert.equal(board.status, 200, JSON.stringify(board.json));
});

test("appointment slip is only readable by its owner, in-scope staff and the admin", { skip }, async () => {
  const path = `/appointments/${ctx.appointmentId}/slip`;
  assert.equal((await api("GET", path, { token: ctx.citizen })).status, 200, "owner");
  assert.equal((await api("GET", path, { token: ctx.officer })).status, 200, "officer of the department");
  assert.equal((await api("GET", path, { token: ctx.admin })).status, 200, "admin");

  const other = await api("GET", path, { token: ctx.otherCitizen });
  assert.equal(other.status, 403, "another citizen");
  assert.ok(!JSON.stringify(other.json).includes("regression-citizen@test.local"), "no email address leaked");

  const anonymous = await api("GET", path);
  assert.equal(anonymous.status, 401, "anonymous");
  assert.ok(!JSON.stringify(anonymous.json).includes("regression-citizen@test.local"), "no email address leaked");
});

test("audit log records citizen requests/cancellations and officer decisions exactly once", { skip }, async () => {
  const date = futureDate(4);
  const book = async (timeSlot, token = ctx.citizen) => {
    const r = await api("POST", "/appointments", { token, body: { serviceId: ctx.serviceId, date, timeSlot } });
    assert.equal(r.status, 201, `booking ${timeSlot}: ${JSON.stringify(r.json)}`);
    return r.json.data;
  };
  const entriesFor = async (appointmentId) => {
    const r = await api("GET", "/audit-logs?pageSize=100", { token: ctx.admin });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.data.filter((e) => e.appointmentId === appointmentId);
  };

  // Citizen requests an appointment: one BOOKED entry, by the citizen, awaiting a decision, with an exact timestamp.
  const before = Date.now();
  const requested = await book("09:00 AM");
  const [booked] = await entriesFor(requested.id);
  assert.equal(booked.action, "BOOKED");
  assert.equal(booked.actorRole, "CITIZEN");
  assert.equal(booked.actorName, "Regression Citizen");
  assert.equal(booked.toStatus, "PENDING");
  assert.equal(booked.before, null, "a new request has no before snapshot");
  assert.deepEqual(booked.after, { status: "PENDING", date, timeSlot: "09:00 AM" });
  const at = new Date(booked.at).getTime();
  assert.ok(at >= before - 5000 && at <= Date.now() + 5000, `timestamp ${booked.at}`);

  // Citizen cancels their own pending request.
  assert.equal((await api("POST", `/appointments/${requested.id}/cancel`, { token: ctx.citizen })).status, 200);
  const cancelled = (await entriesFor(requested.id)).find((e) => e.action === "CANCELLED");
  assert.ok(cancelled, "cancellation recorded");
  assert.equal(cancelled.actorRole, "CITIZEN");
  assert.equal(cancelled.fromStatus, "PENDING");
  assert.equal(cancelled.before.status, "PENDING");
  assert.equal(cancelled.after.status, "CANCELLED");

  // Officer rejects with a reason.
  const toReject = await book("09:30 AM");
  await api("PATCH", `/appointments/${toReject.id}/status`, { token: ctx.officer, body: { status: "REJECTED", rejectionReason: "Missing ID" } });
  const rejected = (await entriesFor(toReject.id)).find((e) => e.action === "REJECTED");
  assert.equal(rejected?.actorRole, "OFFICER");
  assert.equal(rejected?.reason, "Missing ID");

  // Officer approves, checks in and completes; the desk page finalizes twice (token id, then appointment id).
  const toComplete = await book("10:00 AM");
  await api("PATCH", `/appointments/${toComplete.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  await api("POST", "/queue/verify-checkin", { token: ctx.officer, body: { appointmentId: toComplete.id } });
  const board = await api("GET", "/queue", { token: ctx.officer });
  const token = (board.json.data.waitingList || [])
    .find((t) => t.appointmentDate === date && t.timeSlot === "10:00 AM")?.id;
  assert.ok(token, `queue token on the board: ${JSON.stringify(board.json.data).slice(0, 300)}`);
  for (const id of [token, toComplete.id, toComplete.id].filter(Boolean)) {
    assert.equal((await api("PATCH", `/queue/${id}/status`, { token: ctx.officer, body: { status: "COMPLETED" } })).status, 200);
  }
  const completeEntries = (await entriesFor(toComplete.id)).filter((e) => e.action === "COMPLETED");
  assert.equal(completeEntries.length, 1, "Complete Service recorded exactly once");
  assert.equal(completeEntries[0].actorRole, "OFFICER");
  assert.equal(completeEntries[0].fromStatus, "CHECKED_IN");
  const actions = (await entriesFor(toComplete.id)).map((e) => e.action).sort();
  assert.deepEqual(actions, ["APPROVED", "BOOKED", "COMPLETED"]);

  // No-show is recorded too (it used to be rejected by the database).
  const noShow = await book("10:30 AM");
  await api("PATCH", `/appointments/${noShow.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  assert.equal((await api("PATCH", `/queue/${noShow.id}/status`, { token: ctx.officer, body: { status: "NO_SHOW" } })).status, 200);
  assert.ok((await entriesFor(noShow.id)).some((e) => e.action === "NO_SHOW"), "no-show recorded");

  // The action filter accepts every recorded action.
  for (const action of ["BOOKED", "CANCELLED", "APPROVED", "REJECTED", "COMPLETED", "NO_SHOW"]) {
    const r = await api("GET", `/audit-logs?action=${action}&pageSize=100`, { token: ctx.admin });
    assert.ok(r.json.data.length > 0 && r.json.data.every((e) => e.action === action), `filter ${action}`);
  }
});

test("a department officer must be assigned at least one service of their own department", { skip }, async () => {
  const other = await api("POST", "/departments", {
    token: ctx.admin,
    body: { name: "Other Office", code: "OTH", buildingRoom: "Block O", contactEmail: "other-office@woreda.gov.et" },
  });
  const otherService = await api("POST", "/services", {
    token: ctx.admin,
    body: { departmentId: other.json.data.id, name: "Other Service", code: "OTS" },
  });
  const officer = (extra) => ({
    fullName: "Scoped Officer", password: "Officer#123", role: "Department Officer", departmentId: ctx.departmentId, ...extra,
  });
  const provision = (body) => api("POST", "/admin/users/provision", { token: ctx.admin, body });
  const fieldOf = (r) => r.json?.error?.details?.map((d) => d.field);

  const none = await provision(officer({ email: "none@test.local" }));
  assert.equal(none.status, 422, JSON.stringify(none.json));
  assert.deepEqual(fieldOf(none), ["serviceIds"]);

  const empty = await provision(officer({ email: "empty@test.local", serviceIds: [] }));
  assert.equal(empty.status, 422);

  const foreign = await provision(officer({ email: "foreign@test.local", serviceIds: [otherService.json.data.id] }));
  assert.equal(foreign.status, 422);
  assert.match(JSON.stringify(foreign.json), /does not belong to the officer's department/);

  const unknown = await provision(officer({ email: "unknown@test.local", serviceIds: ["srv-does-not-exist"] }));
  assert.equal(unknown.status, 422);

  const ok = await provision(officer({ email: "scoped@test.local", serviceIds: [ctx.serviceId] }));
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const officerId = ok.json.data?.id ?? ok.json.data;

  // An administrator needs no services.
  const admin = await provision({ fullName: "Second Admin", email: "admin2@test.local", password: "Admin#1234", role: "Admin" });
  assert.equal(admin.status, 201, JSON.stringify(admin.json));

  // Update: clearing all services is refused; leaving the list out keeps the current assignment.
  const cleared = await api("PUT", `/admin/users/${officerId}`, {
    token: ctx.admin, body: officer({ email: "scoped@test.local", serviceIds: [] }),
  });
  assert.equal(cleared.status, 422, JSON.stringify(cleared.json));
  const kept = await api("PUT", `/admin/users/${officerId}`, {
    token: ctx.admin, body: officer({ fullName: "Scoped Officer Renamed", email: "scoped@test.local" }),
  });
  assert.equal(kept.status, 200, JSON.stringify(kept.json));
  assert.deepEqual(kept.json.data.serviceIds, [ctx.serviceId]);
});

test("a reschedule's audit entry snapshots the old and the new slot", { skip }, async () => {
  const from = futureDate(5), to = futureDate(6);
  const booked = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date: from, timeSlot: "11:00 AM" } });
  const id = booked.json.data.id;
  await api("PATCH", `/appointments/${id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  const moved = await api("POST", `/appointments/${id}/reschedule`, {
    token: ctx.officer, body: { newDate: to, newTimeSlot: "11:30 AM", reason: "Officer on leave" },
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));

  const log = await api("GET", "/audit-logs?action=RESCHEDULED&pageSize=100", { token: ctx.admin });
  const entry = log.json.data.find((e) => e.appointmentId === id);
  assert.deepEqual(entry.before, { status: "APPROVED", date: from, timeSlot: "11:00 AM" });
  assert.deepEqual(entry.after, { status: "APPROVED", date: to, timeSlot: "11:30 AM" });
  assert.equal(entry.reason, "Officer on leave");
});

test("a calendar exception date range blocks booking on every date in it, and only those", { skip }, async () => {
  const [start, middle, end, after] = [10, 11, 12, 13].map(futureDate);
  const created = await api("POST", "/schedules/exceptions", {
    token: ctx.admin,
    body: { type: "PUBLIC_HOLIDAY", title: "Regression Holiday", startDate: start, endDate: end, scope: "ALL" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));

  for (const date of [start, middle, end]) {
    const r = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date, timeSlot: "09:00 AM" } });
    assert.equal(r.status, 422, `${date}: ${JSON.stringify(r.json)}`);
    const issue = r.json.error.details.find((d) => d.field === "date");
    assert.match(issue?.issue ?? "", /No appointments can be booked on that date: Regression Holiday/);
    const slots = await api("GET", `/schedules/availability?serviceId=${ctx.serviceId}&date=${date}`);
    assert.equal(slots.json.data.closedReason, "PUBLIC_HOLIDAY", `availability ${date}`);
  }

  // The public exception list the booking page reads includes it.
  const active = await api("GET", "/schedules/active-exceptions");
  assert.ok(active.json.data.some((e) => e.title === "Regression Holiday" && e.startDate === start && e.endDate === end));

  const open = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date: after, timeSlot: "09:00 AM" } });
  assert.equal(open.status, 201, `day after the range: ${JSON.stringify(open.json)}`);
});

test("/queue/me: a no-show has no queue position", { skip }, async () => {
  const booked = await api("POST", "/appointments", { token: ctx.otherCitizen, body: { serviceId: ctx.serviceId, date: futureDate(14), timeSlot: "14:00 PM" } });
  const id = booked.json.data.id;
  await api("PATCH", `/appointments/${id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  await api("POST", "/queue/verify-checkin", { token: ctx.officer, body: { appointmentId: id } });
  assert.equal((await api("PATCH", `/queue/${id}/status`, { token: ctx.officer, body: { status: "NO_SHOW" } })).status, 200);

  const mine = await api("GET", "/queue/me", { token: ctx.otherCitizen });
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  const entry = mine.json.data.queue.find((q) => q.appointmentId === id);
  assert.equal(entry.status, "NO_SHOW");
  assert.equal(entry.position, null);
  assert.equal(entry.citizensAhead, 0);
  assert.equal(entry.estimatedWaitMinutes, 0);
});

test("audit log: keyset cursor pages of 5, stable while new entries arrive", { skip }, async () => {
  const get = async (q) => {
    const r = await api("GET", `/audit-logs?${q}`, { token: ctx.admin });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const key = (e) => `${e.at}|${e.id}`;

  // Walk every page forwards.
  const first = await get("");
  assert.equal(first.meta.cursor.pageSize, 5, "default page size is 5");
  assert.equal(first.meta.cursor.current, 0);
  assert.equal(first.meta.cursor.hasPrev, false);
  assert.ok(first.meta.cursor.totalCount > 10, "enough entries to page through");
  const pages = [first];
  for (let p = first; p.meta.cursor.nextCursor; ) {
    p = await get(`cursor=${p.meta.cursor.nextCursor}`);
    pages.push(p);
  }
  const all = pages.flatMap((p) => p.data);
  assert.ok(pages.every((p) => p.data.length <= 5), "at most 5 per page");
  assert.equal(all.length, first.meta.cursor.totalCount, "every entry exactly once");
  assert.equal(new Set(all.map((e) => e.id)).size, all.length, "no entry repeated");
  for (let i = 1; i < all.length; i++) assert.ok(new Date(all[i - 1].at) >= new Date(all[i].at), "newest first");
  pages.forEach((p, i) => assert.equal(p.meta.cursor.current, i * 5, `page ${i + 1} starts after ${i * 5} entries`));
  assert.equal(pages.at(-1).meta.cursor.hasNext, false);

  // Previous from page 3 gives page 2 back.
  const prev = await get(`cursor=${pages[2].meta.cursor.prevCursor}`);
  assert.deepEqual(prev.data.map(key), pages[1].data.map(key));
  assert.equal(prev.meta.cursor.current, 5);

  // New entries arrive: page 2 (by its cursor) still shows the same entries.
  const page2Cursor = pages[0].meta.cursor.nextCursor;
  await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date: futureDate(20), timeSlot: "09:00 AM" } });
  const page2Again = await get(`cursor=${page2Cursor}`);
  assert.deepEqual(page2Again.data.map(key), pages[1].data.map(key), "page 2 unchanged after a new entry");
  assert.equal(page2Again.meta.cursor.current, 6, "one newer entry now comes before it");
  assert.equal(page2Again.meta.cursor.totalCount, first.meta.cursor.totalCount + 1);

  // Previous from that shifted page 2 ends on the real first page (the new entry on top), not on a
  // page that leaves the newest entry hidden above it.
  const back = await get(`cursor=${page2Again.meta.cursor.prevCursor}`);
  assert.equal(back.meta.cursor.current, 0);
  assert.equal(back.meta.cursor.hasPrev, false);
  assert.equal(back.data.length, 5);
  assert.equal(back.data[0].action, "BOOKED", "the newest entry is on top");

  // Filters apply across pages.
  const booked = await get("action=BOOKED&pageSize=5");
  assert.ok(booked.data.every((e) => e.action === "BOOKED"));
  if (booked.meta.cursor.nextCursor) {
    const next = await get(`action=BOOKED&cursor=${booked.meta.cursor.nextCursor}`);
    assert.ok(next.data.every((e) => e.action === "BOOKED"));
  }

  // A tampered cursor is refused.
  const bad = await api("GET", "/audit-logs?cursor=not-a-cursor", { token: ctx.admin });
  assert.equal(bad.status, 422);
});

test("/queue/me: people ahead / behind count other bookings on the same date by time", { skip }, async () => {
  const date = futureDate(25);
  const third = await registerCitizen("Third Citizen", "third-citizen@test.local");
  const book = async (token, timeSlot) => {
    const r = await api("POST", "/appointments", { token, body: { serviceId: ctx.serviceId, date, timeSlot } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.data;
  };
  const mine = await book(ctx.citizen, "10:00 AM");
  await api("PATCH", `/appointments/${mine.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  await api("POST", "/queue/verify-checkin", { token: ctx.officer, body: { appointmentId: mine.id } });
  const entry = async () => (await api("GET", "/queue/me", { token: ctx.citizen })).json.data.queue.find((q) => q.appointmentId === mine.id);

  let e = await entry();
  assert.deepEqual([e.citizensAhead, e.citizensBehind, e.position], [0, 0, 1], "alone on that date");

  const approve = (a) => api("PATCH", `/appointments/${a.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  const earlier = await book(ctx.otherCitizen, "09:00 AM"); // earlier, still pending: not counted yet
  e = await entry();
  assert.deepEqual([e.citizensAhead, e.citizensBehind, e.position], [0, 0, 1], "a pending request is not counted");
  await approve(earlier);                                   // approved: now counts ahead
  e = await entry();
  assert.deepEqual([e.citizensAhead, e.citizensBehind, e.position], [1, 0, 2]);

  await approve(await book(third, "11:00 AM"));            // later, approved: counts behind
  const cancelledLater = await book(third, "12:00 PM");    // later, approved, then cancelled: no longer counts
  await approve(cancelledLater);
  await api("POST", `/appointments/${cancelledLater.id}/cancel`, { token: third });
  e = await entry();
  assert.deepEqual([e.citizensAhead, e.citizensBehind, e.position], [1, 1, 2]);
  assert.equal(e.estimatedWaitMinutes, 1 * 15);

  await approve(await book(third, "09:30 AM"));            // another earlier approved booking
  e = await entry();
  assert.deepEqual([e.citizensAhead, e.citizensBehind, e.position], [2, 1, 3]);

  // An earlier booking on another date does not count.
  const other = await api("POST", "/appointments", { token: third, body: { serviceId: ctx.serviceId, date: futureDate(26), timeSlot: "08:00 AM" } });
  assert.equal(other.status, 201, JSON.stringify(other.json));
  e = await entry();
  assert.deepEqual([e.citizensAhead, e.citizensBehind], [2, 1]);
});

test("/queue/me: appointments on later days are listed too (pending, then approved)", { skip }, async () => {
  const date = futureDate(30);
  const booked = await api("POST", "/appointments", { token: ctx.otherCitizen, body: { serviceId: ctx.serviceId, date, timeSlot: "02:00 PM" } });
  assert.equal(booked.status, 201, JSON.stringify(booked.json));
  const id = booked.json.data.id;
  const find = async () => (await api("GET", "/queue/me", { token: ctx.otherCitizen })).json.data.notCheckedIn.find((a) => a.appointmentId === id);

  let e = await find();
  assert.ok(e, "a pending appointment on a later day is listed");
  assert.equal(e.status, "PENDING");
  assert.equal(e.appointmentDate, date);

  await api("PATCH", `/appointments/${id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  e = await find();
  assert.equal(e.status, "APPROVED", "after approval it is still listed, as approved");
  assert.deepEqual([e.position, e.citizensAhead, e.citizensBehind], [1, 0, 0]);

  // Someone books earlier that same day: counted once the department approves it.
  const early = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date, timeSlot: "09:00 AM" } });
  e = await find();
  assert.deepEqual([e.position, e.citizensAhead], [1, 0], "pending: not counted");
  await api("PATCH", `/appointments/${early.json.data.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  e = await find();
  assert.deepEqual([e.position, e.citizensAhead], [2, 1]);
});

test("a citizen can cancel an approved appointment, up to the cancellation cutoff", { skip }, async () => {
  const settingsNow = (await api("GET", "/admin/settings", { token: ctx.admin })).json.data;
  const setCutoff = async (hours) => {
    const r = await api("PUT", "/admin/settings", { token: ctx.admin, body: { ...settingsNow, cancellationCutoffHours: hours } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const bookApproved = async (date, timeSlot) => {
    const r = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date, timeSlot } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    await api("PATCH", `/appointments/${r.json.data.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
    return r.json.data;
  };

  try {
    // Cutoff 4 h; the appointment is days away: allowed.
    await setCutoff(4);
    const far = await bookApproved(futureDate(40), "10:00 AM");
    const ok = await api("POST", `/appointments/${far.id}/cancel`, { token: ctx.citizen });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const log = await api("GET", "/audit-logs?action=CANCELLED&pageSize=100", { token: ctx.admin });
    const entry = log.json.data.find((e) => e.appointmentId === far.id);
    assert.equal(entry?.actorRole, "CITIZEN");
    assert.equal(entry?.before?.status, "APPROVED");
    // The freed time can be booked again.
    const rebook = await api("POST", "/appointments", { token: ctx.otherCitizen, body: { serviceId: ctx.serviceId, date: futureDate(40), timeSlot: "10:00 AM" } });
    assert.equal(rebook.status, 201, JSON.stringify(rebook.json));

    // Cutoff larger than the time left: refused with the reason.
    await setCutoff(24 * 60);
    const near = await bookApproved(futureDate(41), "10:00 AM");
    const refused = await api("POST", `/appointments/${near.id}/cancel`, { token: ctx.citizen });
    assert.equal(refused.status, 409);
    assert.match(refused.json.message, /up to 1440 hours before its time/);
    // Staff can still cancel it.
    assert.equal((await api("POST", `/appointments/${near.id}/cancel`, { token: ctx.officer })).status, 200);

    // Checked in at the desk: no longer cancellable by the citizen.
    await setCutoff(0);
    const desk = await bookApproved(futureDate(42), "10:00 AM");
    await api("POST", "/queue/verify-checkin", { token: ctx.officer, body: { appointmentId: desk.id } });
    const late = await api("POST", `/appointments/${desk.id}/cancel`, { token: ctx.citizen });
    assert.equal(late.status, 409);
    assert.match(late.json.message, /can no longer be cancelled/);
  } finally {
    await setCutoff(settingsNow.cancellationCutoffHours ?? 4);
  }
});

test("email sign-up: OTP is required, single use, limited, and later sign-ins need only the password", { skip }, async () => {
  const email = "otp-citizen@test.local";
  const reg = await api("POST", "/auth/register", { body: { fullName: "Otp Citizen", email: "  OTP-Citizen@Test.local ", password: "Citizen#123" } });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  assert.equal(reg.json.data.email, email, "email is trimmed and lower-cased");
  assert.equal(reg.json.data.pendingVerification, true);
  const code = sentCodes.get(email);
  assert.match(code, /^\d{6}$/);

  // Unverified: the password alone does not open a session.
  const early = await api("POST", "/auth/login", { body: { email, password: "Citizen#123" } });
  assert.equal(early.status, 403);
  assert.equal(early.json.error.code, "EMAIL_NOT_VERIFIED");
  assert.equal(early.token, null);

  // Resend is limited to one code a minute.
  const resend = await api("POST", "/auth/resend-code", { body: { email } });
  assert.equal(resend.status, 429, JSON.stringify(resend.json));

  // Wrong codes count; the right one still works within the limit.
  const wrong = code === "000000" ? "111111" : "000000";
  const bad = await api("POST", "/auth/verify-email", { body: { email, code: wrong } });
  assert.equal(bad.status, 401);
  assert.match(bad.json.message, /attempts left/);

  const ok = await api("POST", "/auth/verify-email", { body: { email, code } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(ok.token);
  assert.equal(ok.json.data.user.emailVerified, true);

  // The code cannot be used again.
  const reuse = await api("POST", "/auth/verify-email", { body: { email, code } });
  assert.equal(reuse.status, 409, JSON.stringify(reuse.json));

  // From now on the password is enough, and the email cannot be registered again.
  const login = await api("POST", "/auth/login", { body: { email: "OTP-citizen@test.local", password: "Citizen#123" } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  assert.ok(login.token);
  const again = await api("POST", "/auth/register", { body: { fullName: "Otp Citizen", email, password: "Citizen#123" } });
  assert.equal(again.status, 409);

  // A booking carries the account's email address.
  const booked = await api("POST", "/appointments", { token: login.token, body: { serviceId: ctx.serviceId, date: futureDate(21), timeSlot: "10:00 AM" } });
  assert.equal(booked.status, 201, JSON.stringify(booked.json));
  assert.equal(booked.json.data.citizenEmail, email);
});

test("five wrong codes withdraw the code", { skip }, async () => {
  const email = "locked-otp@test.local";
  await api("POST", "/auth/register", { body: { fullName: "Locked Otp", email, password: "Citizen#123" } });
  const code = sentCodes.get(email);
  const wrong = code === "000000" ? "111111" : "000000";
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await api("POST", "/auth/verify-email", { body: { email, code: wrong } })).status);
  assert.deepEqual(statuses, [401, 401, 401, 401, 429]);
  const late = await api("POST", "/auth/verify-email", { body: { email, code } });
  assert.equal(late.status, 401, "the right code no longer works once withdrawn");
});

test("staff invitation: admin creates staff without a password, the emailed link sets it once and signs in", { skip }, async () => {
  const email = "invited-officer@test.local";
  const created = await api("POST", "/admin/users/provision", {
    token: ctx.admin,
    body: { fullName: "Invited Officer", email, role: "Department Officer", departmentId: ctx.departmentId, serviceIds: [ctx.serviceId] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.invitation.sentTo, email);
  assert.match(created.json.message, /invitation link was sent/);

  const link = sentInvites.get(email);
  assert.match(link, /\/accept-invite\?token=[A-Za-z0-9_-]{43}$/);
  const token = new URL(link).searchParams.get("token");

  // Not usable before the password is chosen; the staff list shows the invitation as pending.
  const early = await api("POST", "/auth/login", { body: { email, password: "anything-1" } });
  assert.equal(early.status, 401);
  assert.match(early.json.message, /not activated yet/);
  const list = await api("GET", `/admin/users?search=${encodeURIComponent(email)}`, { token: ctx.admin });
  assert.equal(list.json.data.find((u) => u.email === email)?.invitationPending, true);

  // The link shows whose account it is.
  const info = await api("GET", `/auth/invitation?token=${token}`);
  assert.equal(info.status, 200, JSON.stringify(info.json));
  assert.equal(info.json.data.email, email);
  assert.equal(info.json.data.role, "OFFICER");
  assert.equal(info.json.data.departmentName, "Regression Registry");

  // Weak password refused; a good one activates the account and signs in (cookie, OFFICER).
  const weak = await api("POST", "/auth/accept-invitation", { body: { token, password: "short" } });
  assert.equal(weak.status, 422);
  const accepted = await api("POST", "/auth/accept-invitation", { body: { token, password: "Officer#456" } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.ok(accepted.token, "session cookie");
  assert.equal(accepted.json.data.user.role, "OFFICER");
  assert.equal(accepted.json.data.token, undefined, "no token in the body");
  const me = await api("GET", "/auth/me", { token: accepted.token });
  assert.equal(me.json.data.email, email);

  // Single use; and now the password works for normal login.
  const again = await api("POST", "/auth/accept-invitation", { body: { token, password: "Another#789" } });
  assert.equal(again.status, 404);
  assert.equal((await api("GET", `/auth/invitation?token=${token}`)).status, 404);
  const login = await api("POST", "/auth/login", { body: { email, password: "Officer#456" } });
  assert.equal(login.status, 200);
  const resend = await api("POST", `/admin/users/${created.json.data.id}/invitation`, { token: ctx.admin });
  assert.equal(resend.status, 409, "an activated account gets no new invitation");
});

test("staff invitation: resending withdraws the earlier link", { skip }, async () => {
  const email = "resend-officer@test.local";
  const created = await api("POST", "/admin/users/provision", {
    token: ctx.admin,
    body: { fullName: "Resend Officer", email, role: "Department Officer", departmentId: ctx.departmentId, serviceIds: [ctx.serviceId] },
  });
  const first = new URL(sentInvites.get(email)).searchParams.get("token");
  const resend = await api("POST", `/admin/users/${created.json.data.id}/invitation`, { token: ctx.admin });
  assert.equal(resend.status, 200, JSON.stringify(resend.json));
  const second = new URL(sentInvites.get(email)).searchParams.get("token");
  assert.notEqual(first, second);
  assert.equal((await api("GET", `/auth/invitation?token=${first}`)).status, 404, "old link withdrawn");
  assert.equal((await api("GET", `/auth/invitation?token=${second}`)).status, 200);
  assert.equal((await api("POST", `/admin/users/${created.json.data.id}/invitation`, { token: ctx.officer })).status, 403, "only the admin");
});

test("forgot password: generic answer, single-use link, other sessions end, new password works", { skip }, async () => {
  const email = "forgetful-citizen@test.local";
  const oldSession = await registerCitizen("Forgetful Citizen", email, "Citizen#123");
  await new Promise((r) => setTimeout(r, 1100)); // sessions are cut off by the second

  // Same answer for an unknown email, and nothing is sent.
  const unknown = await api("POST", "/auth/forgot-password", { body: { email: "nobody@test.local" } });
  const known = await api("POST", "/auth/forgot-password", { body: { email: " Forgetful-Citizen@test.local" } });
  assert.equal(unknown.status, 200, JSON.stringify(unknown.json));
  assert.equal(known.status, 200, JSON.stringify(known.json));
  assert.equal(unknown.json.message, known.json.message);
  assert.equal(sentResets.has("nobody@test.local"), false);

  const link = sentResets.get(email);
  assert.match(link, /\/reset-password\?token=[A-Za-z0-9_-]{43}$/);
  const token = new URL(link).searchParams.get("token");

  // A second request within the minute sends nothing new (same answer).
  sentResets.delete(email);
  assert.equal((await api("POST", "/auth/forgot-password", { body: { email } })).status, 200);
  assert.equal(sentResets.has(email), false);

  const info = await api("GET", `/auth/reset-password?token=${token}`);
  assert.equal(info.status, 200, JSON.stringify(info.json));
  assert.equal(info.json.data.fullName, "Forgetful Citizen");
  assert.equal((await api("GET", `/auth/reset-password?token=${"x".repeat(43)}`)).status, 404);

  const weak = await api("POST", "/auth/reset-password", { body: { token, password: "short" } });
  assert.equal(weak.status, 422);
  const reset = await api("POST", "/auth/reset-password", { body: { token, password: "Renewed#456" } });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));
  assert.ok(reset.token, "signed in");
  assert.equal(reset.json.data.user.email, email);

  // The new session works, the old one is ended, the link is used up, only the new password works.
  assert.equal((await api("GET", "/auth/me", { token: reset.token })).status, 200);
  assert.equal((await api("GET", "/auth/me", { token: oldSession })).status, 401);
  assert.equal((await api("POST", "/auth/reset-password", { body: { token, password: "Another#789" } })).status, 404);
  assert.equal((await api("POST", "/auth/login", { body: { email, password: "Citizen#123" } })).status, 401);
  assert.equal((await api("POST", "/auth/login", { body: { email, password: "Renewed#456" } })).status, 200);
});

test("forgot password: invited staff without a password get no reset link", { skip }, async () => {
  const email = "pending-reset@test.local";
  await api("POST", "/admin/users/provision", {
    token: ctx.admin,
    body: { fullName: "Pending Reset", email, role: "Department Officer", departmentId: ctx.departmentId, serviceIds: [ctx.serviceId] },
  });
  const r = await api("POST", "/auth/forgot-password", { body: { email } });
  assert.equal(r.status, 200);
  assert.equal(sentResets.has(email), false);
});

test("forgot password: an active department officer can reset and lands back as OFFICER", { skip }, async () => {
  const email = "regression-officer@test.local";
  assert.equal((await api("POST", "/auth/forgot-password", { body: { email } })).status, 200);
  const token = new URL(sentResets.get(email)).searchParams.get("token");
  const reset = await api("POST", "/auth/reset-password", { body: { token, password: "Officer#789" } });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));
  assert.equal(reset.json.data.user.role, "OFFICER");
  assert.equal(reset.json.data.user.departmentId, ctx.departmentId);
  const login = await api("POST", "/auth/login", { body: { email, password: "Officer#789" } });
  assert.equal(login.status, 200);
  ctx.officer = login.token; // the old officer session ended with the reset
});

test("approve / reject: the citizen is emailed the decision with the details", { skip }, async () => {
  const waitFor = async (pred) => { for (let i = 0; i < 50 && !pred(); i++) await new Promise((r) => setTimeout(r, 20)); return pred(); };
  const book = async (days, slot) => {
    const r = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date: futureDate(days), timeSlot: slot } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.data;
  };
  const a = await book(5, "09:00 AM");
  const approved = await api("PATCH", `/appointments/${a.id}/status`, { token: ctx.officer, body: { status: "APPROVED", officerNotes: "Bring the original Kebele ID." } });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.match(approved.json.message, /notified by email/);
  assert.ok(await waitFor(() => sentDecisions.some((m) => m.referenceNumber === a.referenceNumber)), "approval email sent");
  const yes = sentDecisions.find((m) => m.referenceNumber === a.referenceNumber);
  assert.equal(yes.to, "regression-citizen@test.local");
  assert.equal(yes.approved, true);
  assert.equal(yes.serviceName, "Regression Certificate");
  assert.equal(yes.location, "Block R, Room 1");
  assert.equal(yes.officerNotes, "Bring the original Kebele ID.");
  assert.match(yes.trackLink, new RegExp(`/track\\?ref=${a.referenceNumber}$`));

  const b = await book(6, "09:30 AM");
  const rejected = await api("PATCH", `/appointments/${b.id}/status`, { token: ctx.officer, body: { status: "REJECTED", rejectionReason: "Required documents are missing." } });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
  assert.ok(await waitFor(() => sentDecisions.some((m) => m.referenceNumber === b.referenceNumber)), "rejection email sent");
  const no = sentDecisions.find((m) => m.referenceNumber === b.referenceNumber);
  assert.equal(no.approved, false);
  assert.equal(no.rejectionReason, "Required documents are missing.");
});

test("a citizen's cancellation is emailed to the department's officers for that service", { skip }, async () => {
  const waitFor = async (pred) => { for (let i = 0; i < 50 && !pred(); i++) await new Promise((r) => setTimeout(r, 20)); return pred(); };
  const r = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date: futureDate(8), timeSlot: "11:00 AM" } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const a = r.json.data;
  const cancelled = await api("POST", `/appointments/${a.id}/cancel`, { token: ctx.citizen });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  assert.ok(await waitFor(() => sentCancellations.some((m) => m.referenceNumber === a.referenceNumber)), "officers emailed");
  const mails = sentCancellations.filter((m) => m.referenceNumber === a.referenceNumber);
  const to = mails.map((m) => m.to);
  assert.ok(to.includes("regression-officer@test.local"), `officer emailed: ${to}`);
  assert.equal(new Set(to).size, to.length, "one email per officer");
  assert.ok(!to.includes("pending-reset@test.local"), "officers who never activated get nothing");
  assert.equal(mails[0].cancelledBy, "citizen");
  assert.equal(mails[0].citizenName, "Regression Citizen");
  assert.equal(mails[0].previousStatus, "PENDING");

  // An officer's own cancellation is not emailed back to the department.
  const b = await api("POST", "/appointments", { token: ctx.citizen, body: { serviceId: ctx.serviceId, date: futureDate(9), timeSlot: "11:00 AM" } });
  assert.equal((await api("POST", `/appointments/${b.json.data.id}/cancel`, { token: ctx.officer })).status, 200);
  await new Promise((res) => setTimeout(res, 200));
  assert.ok(!sentCancellations.some((m) => m.referenceNumber === b.json.data.referenceNumber));
});

test("background email queue: sends, retries a failure later, gives up on permanent refusals, drops expired messages", { skip }, async () => {
  const { createEmailQueue } = await import("../services/emailQueue.service.js");
  const jobs = await import("../repositories/emailJob.repository.js");
  const { query } = await import("../config/database.js");
  const quiet = { info() {}, warn() {}, error() {} };
  const delivered = [];
  let failNext = null;
  const queue = createEmailQueue({
    logger: quiet,
    pollMs: 0,
    send: async (m) => {
      if (failNext) { const e = failNext; failNext = null; throw e; }
      delivered.push(m);
    },
  });
  const msg = (to) => ({ to, subject: "Test", text: "Hello", html: "<p>Hello</p>" });

  // Sent at once; the stored body is cleared afterwards.
  const ok = await queue.enqueue(msg("ok@test.local"), { kind: "test" });
  await queue.runOnce();
  assert.deepEqual(delivered.map((m) => m.to), ["ok@test.local"]);
  const sent = await jobs.findById(ok);
  assert.equal(sent.status, "sent");
  assert.equal(sent.message, null);

  // A temporary failure (mail server down) is retried later, then delivered.
  failNext = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  const flaky = await queue.enqueue(msg("flaky@test.local"), { kind: "test" });
  await queue.runOnce();
  let job = await jobs.findById(flaky);
  assert.equal(job.status, "queued");
  assert.equal(job.attempts, 1);
  assert.match(job.last_error, /connection refused/);
  assert.ok(new Date(job.run_at) > new Date(), "retry is scheduled for later");
  await query("UPDATE email_jobs SET run_at = now() WHERE id = $1", [flaky]); // pretend the delay passed
  await queue.runOnce();
  assert.equal((await jobs.findById(flaky)).status, "sent");
  assert.ok(delivered.some((m) => m.to === "flaky@test.local"));

  // A permanent refusal (no such mailbox) is not retried.
  failNext = Object.assign(new Error("550 No such user"), { responseCode: 550 });
  const bad = await queue.enqueue(msg("nobody@test.local"), { kind: "test" });
  await queue.runOnce();
  job = await jobs.findById(bad);
  assert.equal(job.status, "failed");
  assert.equal(job.message, null);

  // A message that expired before it could go out (e.g. a verification code) is never sent.
  const late = await queue.enqueue(msg("late@test.local"), { kind: "test", expiresInSeconds: 60 });
  await query("UPDATE email_jobs SET expires_at = now() - interval '1 second' WHERE id = $1", [late]);
  await queue.runOnce();
  assert.equal((await jobs.findById(late)).status, "expired");
  assert.ok(!delivered.some((m) => m.to === "late@test.local"));
  await queue.stop();
});

test("mail service with a queue: send* methods only queue the message, with the link's expiry", { skip }, async () => {
  const { createMailService } = await import("../services/mail.service.js");
  const queued = [];
  const mail = createMailService({
    smtp: {}, isProduction: false, logger: { info() {}, warn() {}, error() {} },
    queue: { enqueue: async (message, opts) => { queued.push({ message, opts }); } },
  });
  await mail.sendPasswordReset({ to: "a@test.local", fullName: "A", link: "http://x/reset-password?token=t", expiresInMinutes: 60 });
  await mail.sendVerificationCode({ to: "b@test.local", fullName: "B", code: "123456", expiresInMinutes: 10 });
  assert.deepEqual(queued.map((q) => q.opts), [
    { kind: "password-reset", expiresInSeconds: 3600 },
    { kind: "verification-code", expiresInSeconds: 600 },
  ]);
  assert.match(queued[0].message.html, /Reset my password/);
});

// ---- Queue positions (services/queuePosition.service.js) ---------------------------------------
const settle = () => new Promise((r) => setTimeout(r, 150)); // background emails are queued after the response

async function queuePositionsOf(ids) {
  const { query } = await import("../config/database.js");
  const { rows: list } = await query("SELECT id, queue_position FROM appointments WHERE id = ANY($1)", [ids]);
  return Object.fromEntries(list.map((r) => [r.id, r.queue_position]));
}

test("queue positions: approve numbers the queue, a cancellation and a completed service move the others up, each moved citizen is emailed once", { skip }, async () => {
  const date = futureDate(60);
  sentPositions.length = 0; // earlier tests move other days' queues
  const people = [];
  for (const [i, name, slot] of [[1, "Citizen A", "09:00 AM"], [2, "Citizen B", "09:30 AM"], [3, "Citizen C", "10:00 AM"], [4, "Citizen D", "10:30 AM"]]) {
    const email = `queue-${i}@test.local`;
    const token = await registerCitizen(name, email);
    const booked = await api("POST", "/appointments", { token, body: { serviceId: ctx.serviceId, date, timeSlot: slot } });
    assert.equal(booked.status, 201, JSON.stringify(booked.json));
    people.push({ name, email, token, id: booked.json.data.id, ref: booked.json.data.referenceNumber });
  }
  const [A, B, C, D] = people;
  const ids = people.map((p) => p.id);
  assert.deepEqual(Object.values(await queuePositionsOf(ids)), [null, null, null, null], "pending: no place yet");

  // Approve in order: #1..#4, each told their place in the approval email.
  for (const p of people) {
    const r = await api("PATCH", `/appointments/${p.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  await settle();
  let pos = await queuePositionsOf(ids);
  assert.deepEqual([pos[A.id], pos[B.id], pos[C.id], pos[D.id]], [1, 2, 3, 4]);
  assert.equal(sentDecisions.find((m) => m.referenceNumber === D.ref)?.queuePosition, 4, "approval email carries the place");
  assert.deepEqual(sentPositions.filter((m) => people.some((p) => p.ref === m.referenceNumber)), [], "approving later times moves nobody");

  // The citizen sees the place on their dashboard.
  const mine = await api("GET", "/queue/me", { token: C.token });
  const cRow = mine.json.data.notCheckedIn.find((x) => x.appointmentId === C.id);
  assert.equal(cRow.position, 3);
  assert.equal(cRow.citizensAhead, 2);
  assert.equal(cRow.totalInQueue, 4);

  // B cancels: A #1, C #2, D #3. C and D are emailed (A is not); the department is told.
  const cancelled = await api("POST", `/appointments/${B.id}/cancel`, { token: B.token });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  assert.equal(cancelled.json.data.queueUpdated, 2);
  await settle();
  pos = await queuePositionsOf(ids);
  assert.deepEqual([pos[A.id], pos[B.id], pos[C.id], pos[D.id]], [1, null, 2, 3]);
  assert.deepEqual(
    sentPositions.map((m) => [m.referenceNumber, m.previousPosition, m.newPosition]).sort(),
    [[C.ref, 3, 2], [D.ref, 4, 3]].sort(),
  );
  assert.equal(sentPositions.find((m) => m.referenceNumber === C.ref).to, C.email);
  assert.equal(sentPositions.find((m) => m.referenceNumber === C.ref).status, "Approved");
  assert.ok(sentCancellations.some((m) => m.referenceNumber === B.ref), "department told of the cancellation");

  // The department head completes A's service: C #1, D #2, both emailed; the department is told.
  sentPositions.length = 0;
  const done = await api("PATCH", `/queue/${A.id}/status`, { token: ctx.officer, body: { status: "COMPLETED" } });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(done.json.data.queueUpdated, 2);
  assert.equal(done.json.data.remainingInQueue, 2);
  assert.match(done.json.message, /Service completed\. 2 citizens moved up/);
  await settle();
  pos = await queuePositionsOf(ids);
  assert.deepEqual([pos[A.id], pos[C.id], pos[D.id]], [null, 1, 2]);
  assert.deepEqual(
    sentPositions.map((m) => [m.referenceNumber, m.previousPosition, m.newPosition]).sort(),
    [[C.ref, 2, 1], [D.ref, 3, 2]].sort(),
  );
  const completion = sentCompletions.find((m) => m.referenceNumber === A.ref);
  assert.ok(completion, "department told the service was completed");
  assert.equal(completion.remainingInQueue, 2);

  // Completing again changes nothing and emails nobody (no duplicates).
  sentPositions.length = 0;
  const again = await api("PATCH", `/queue/${A.id}/status`, { token: ctx.officer, body: { status: "COMPLETED" } });
  assert.equal(again.status, 200);
  await settle();
  assert.equal(sentPositions.length, 0);
});

test("queue positions: an earlier time approved later goes before the later ones; simultaneous approvals never share a place", { skip }, async () => {
  const date = futureDate(61);
  const slots = ["11:00 AM", "11:30 AM", "13:00 PM", "13:30 PM", "14:00 PM", "08:30 AM"];
  const people = [];
  for (const [i, slot] of slots.entries()) {
    const email = `queue-par-${i}@test.local`;
    const token = await registerCitizen(`Parallel ${i}`, email);
    const booked = await api("POST", "/appointments", { token, body: { serviceId: ctx.serviceId, date, timeSlot: slot } });
    assert.equal(booked.status, 201, JSON.stringify(booked.json));
    people.push({ id: booked.json.data.id, ref: booked.json.data.referenceNumber, slot });
  }
  const early = people.pop(); // 08:30, approved last

  // Five approvals at the same moment: places 1..5, no duplicates, in time order.
  const results = await Promise.all(people.map((p) => api("PATCH", `/appointments/${p.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } })));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  let pos = await queuePositionsOf(people.map((p) => p.id));
  assert.deepEqual(people.map((p) => pos[p.id]), [1, 2, 3, 4, 5]);

  // The 08:30 appointment is approved now: it takes #1 and everyone else moves down one, and is told.
  sentPositions.length = 0;
  const r = await api("PATCH", `/appointments/${early.id}/status`, { token: ctx.officer, body: { status: "APPROVED" } });
  assert.equal(r.status, 200);
  await settle();
  pos = await queuePositionsOf([early.id, ...people.map((p) => p.id)]);
  assert.equal(pos[early.id], 1);
  assert.deepEqual(people.map((p) => pos[p.id]), [2, 3, 4, 5, 6]);
  assert.equal(sentPositions.length, 5);
  assert.ok(!sentPositions.some((m) => m.referenceNumber === early.ref), "the approved citizen gets the approval email instead");
  assert.equal(sentDecisions.find((m) => m.referenceNumber === early.ref)?.queuePosition, 1);
});

test("track: anyone can look a booking up by reference (name shortened); email lookup only finds your own", { skip }, async () => {
  const booked = await api("POST", "/appointments", { token: ctx.otherCitizen, body: { serviceId: ctx.serviceId, date: futureDate(70), timeSlot: "09:00 AM" } });
  assert.equal(booked.status, 201, JSON.stringify(booked.json));
  const ref = booked.json.data.referenceNumber;

  const anon = await api("GET", `/appointments/track?ref=${ref.toLowerCase()}`);
  assert.equal(anon.status, 200, JSON.stringify(anon.json));
  assert.equal(anon.json.data.citizenName, "Other C.");
  assert.equal(anon.json.data.owner, false);
  assert.equal(anon.json.data.citizenEmail, undefined);
  assert.equal(anon.json.data.status, "PENDING");

  const owner = await api("GET", `/appointments/track?ref=${ref}`, { token: ctx.otherCitizen });
  assert.equal(owner.json.data.citizenName, "Other Citizen");
  assert.equal(owner.json.data.owner, true);

  // Someone else's email finds nothing, signed out or as another citizen; your own email works.
  assert.equal((await api("GET", "/appointments/track?ref=other-citizen@test.local")).status, 404);
  assert.equal((await api("GET", "/appointments/track?ref=other-citizen@test.local", { token: ctx.citizen })).status, 404);
  const mine = await api("GET", "/appointments/track?ref=other-citizen@test.local", { token: ctx.otherCitizen });
  assert.equal(mine.status, 200);
  assert.equal((await api("GET", "/appointments/track?ref=WRD-00000000-0000")).status, 404);
});

test("sessions end at once when the admin deactivates or deletes the account", { skip }, async () => {
  const email = "short-lived-officer@test.local";
  const created = await api("POST", "/admin/users/provision", {
    token: ctx.admin,
    body: { fullName: "Short Lived", email, password: "Officer#123", role: "Department Officer", departmentId: ctx.departmentId, serviceIds: [ctx.serviceId] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.data.id;
  const session = (await api("POST", "/auth/login", { body: { email, password: "Officer#123" } })).token;
  assert.equal((await api("GET", "/auth/me", { token: session })).status, 200);

  // Deactivated: the existing session stops working (no waiting for the token to expire).
  const off = await api("PATCH", `/admin/users/${id}/status`, { token: ctx.admin });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.equal((await api("GET", "/auth/me", { token: session })).status, 401);
  assert.equal((await api("GET", "/appointments", { token: session })).status, 401);

  // Re-activated: a new sign-in works; then deleted: that session ends too.
  assert.equal((await api("PATCH", `/admin/users/${id}/status`, { token: ctx.admin })).status, 200);
  const again = (await api("POST", "/auth/login", { body: { email, password: "Officer#123" } })).token;
  assert.equal((await api("GET", "/auth/me", { token: again })).status, 200);
  assert.equal((await api("DELETE", `/admin/users/${id}`, { token: ctx.admin })).status, 200);
  assert.equal((await api("GET", "/auth/me", { token: again })).status, 401);
});
