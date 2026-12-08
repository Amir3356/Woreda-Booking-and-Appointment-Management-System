// Queue positions: the single place that numbers a department's queue for a day.
//
// Every appointment in the queue (APPROVED, CHECKED_IN, IN_PROGRESS) has a place #1..#n in its
// department's queue for its date, with no gaps and no duplicates (a unique index backs this up).
// Order: appointment time, then approval time, then booking time. Approving adds an appointment;
// cancelling, completing, a no-show or moving it to another day removes it, and the day is renumbered.
//
// Callers run renumber() inside the same transaction as the status change, after lockDays() (taken
// before the status change, so two changes to the same day wait for each other instead of
// deadlocking). The changed places are returned and, once committed, notify() emails each citizen
// whose place actually changed (through the background email queue), once per change.
import { lockKey } from "../config/database.js";
import { QUEUE_STATUSES } from "../models/appointment.model.js";
import { toJSON as userJSON } from "../models/user.model.js";
import { slotMinutes } from "../utils/slots.js";
import * as appointments from "../repositories/appointment.repository.js";
import * as users from "../repositories/user.repository.js";

const IN_QUEUE = new Set(QUEUE_STATUSES);

/** Minutes since midnight of "09:00 AM" / "15:00 PM" / "9:00" (late and unknown times last). */
function minutesOf(slot) {
  const exact = slotMinutes(slot);
  if (exact !== null) return exact;
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(String(slot ?? "").trim());
  if (!m) return 24 * 60;
  let h = Number(m[1]);
  const suffix = (m[3] || "").toUpperCase();
  if (suffix === "PM" && h < 12) h += 12;
  if (suffix === "AM" && h === 12) h = 0;
  return h * 60 + Number(m[2]);
}

const time = (v) => (v ? new Date(v).getTime() : Number.MAX_SAFE_INTEGER);

/** The queue order: appointment time, approval time, booking time, id. */
export function queueOrder(a, b) {
  return (
    minutesOf(a.timeSlot) - minutesOf(b.timeSlot) ||
    time(a.approvedAt) - time(b.approvedAt) ||
    time(a.createdAt) - time(b.createdAt) ||
    String(a.id).localeCompare(String(b.id))
  );
}

/** "2026-12-15" -> "Tuesday, 15 December 2026". */
export function longDate(ymd) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  if (!y || !m || !d) return String(ymd);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", {
    weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  });
}

const STATUS_LABEL = { APPROVED: "Approved", CHECKED_IN: "Checked in", IN_PROGRESS: "At the counter" };

/**
 * mail: services/mail.service.js (queued delivery); logger; appUrl: the web app, for dashboard links.
 */
export function createQueuePositionService({ mail = null, logger = null, appUrl = "http://localhost:3000" } = {}) {
  const appBase = String(appUrl).replace(/\/+$/, "");

  /** Officers to tell about a department's appointment: those handling its service, else all of them. */
  async function departmentRecipients(a) {
    const officers = (await users.findActiveOfficers(a.departmentId)).map(userJSON);
    const handling = officers.filter((o) => (o.serviceIds || []).includes(a.serviceId));
    return handling.length ? handling : officers;
  }

  /** Runs an email task after the response; failures are logged, never thrown. */
  function background(task, what, context) {
    return Promise.resolve()
      .then(task)
      .catch((err) => logger?.error({ err: err.message, ...context }, `${what} email failed`));
  }

  return {
    departmentRecipients,

    /**
     * Locks the queues of the given days [{departmentId, date}] until the transaction ends. Take it
     * before changing an appointment's status; several days are locked in a fixed order.
     */
    async lockDays(client, days) {
      const keys = [...new Set(days.filter((d) => d?.departmentId && d?.date).map((d) => `queue-positions:${d.departmentId}|${d.date}`))].sort();
      for (const key of keys) await lockKey(client, key);
    },

    /**
     * Renumbers a department's day 1..n and stores the places that changed. Returns those changes:
     * [{appointment, previous, current}] (current null = left the queue).
     */
    async renumber(client, departmentId, date) {
      const day = await appointments.findQueueDay(departmentId, date, client);
      const queued = day.filter((a) => IN_QUEUE.has(a.status)).sort(queueOrder);
      const place = new Map(queued.map((a, i) => [a.id, i + 1]));
      const changes = day
        .map((a) => ({ appointment: a, previous: a.queuePosition ?? null, current: place.get(a.id) ?? null }))
        .filter((c) => c.previous !== c.current);
      await appointments.setQueuePositions(changes.map((c) => ({ id: c.appointment.id, position: c.current })), client);
      return changes.map((c) => ({ ...c, appointment: { ...c.appointment, queuePosition: c.current } }));
    },

    /**
     * Emails every citizen whose place moved (still in the queue, had a place before, place differs).
     * exceptIds: appointments told otherwise (e.g. the one just approved gets the approval email).
     * Returns how many citizens are emailed.
     */
    notify(changes, { exceptIds = [] } = {}) {
      const skip = new Set(exceptIds);
      const moved = changes.filter(
        (c) => c.previous != null && c.current != null && c.previous !== c.current &&
          IN_QUEUE.has(c.appointment.status) && !skip.has(c.appointment.id),
      );
      if (!mail?.sendQueuePositionUpdate) return 0;
      for (const { appointment: a, previous, current } of moved) {
        background(async () => {
          const to = a.citizenEmail || (await users.findById(a.citizenId))?.email;
          if (!to) return;
          await mail.sendQueuePositionUpdate({
            to,
            fullName: a.citizenName,
            referenceNumber: a.referenceNumber,
            departmentName: a.departmentName,
            serviceName: a.serviceName,
            date: longDate(a.date),
            timeSlot: a.timeSlot,
            previousPosition: previous,
            newPosition: current,
            status: STATUS_LABEL[a.status] || a.status,
            dashboardLink: `${appBase}/citizen/queue`,
          });
        }, "queue position", { appointmentId: a.id });
      }
      return moved.length;
    },

    /** Tells the department's officers that a citizen's service was completed. */
    notifyServiceCompleted(a, { completedBy, remainingInQueue }) {
      if (!mail?.sendServiceCompleted) return;
      background(async () => {
        const recipients = await departmentRecipients(a);
        await Promise.all(recipients.map((o) => mail.sendServiceCompleted({
          to: o.email,
          fullName: o.fullName,
          citizenName: a.citizenName,
          referenceNumber: a.referenceNumber,
          serviceName: a.serviceName,
          departmentName: a.departmentName,
          date: longDate(a.date),
          timeSlot: a.timeSlot,
          completedBy,
          remainingInQueue,
          dashboardLink: `${appBase}/officer/appointments`,
        })));
      }, "service completed", { appointmentId: a.id });
    },
  };
}
