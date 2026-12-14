// Appointment use cases: booking with schedule and capacity checks, tracking, history, registry,
// review, reschedule, cancel and slip. Every change is audited and announced to open pages.
import { subject } from "@casl/ability";
import { lockKey, transaction } from "../config/database.js";
import {
  ConflictError, DailyCapacityError, DepartmentCapacityError, ForbiddenError, NotFoundError, SlotFullError, UnauthorizedError, invalid, isDuplicateKey,
} from "../utils/errors.js";
import { newId } from "../utils/id.js";
import { nowMinutes, today } from "../utils/date.js";
import { pagination } from "../utils/pagination.js";
import { scheduleIssue, slotMinutes } from "../utils/slots.js";
import { referenceNumber, stageIndex } from "../models/appointment.model.js";
import { createQueuePositionService, longDate } from "./queuePosition.service.js";
import * as appointments from "../repositories/appointment.repository.js";
import * as publicServices from "../repositories/publicService.repository.js";
import * as users from "../repositories/user.repository.js";
import * as departments from "../repositories/department.repository.js";
import * as settings from "../repositories/settings.repository.js";
import { closedIssue, effectiveDay } from "./dayRules.js";

const SLIP_INSTRUCTIONS = Object.freeze([
  "Arrive 15 minutes before your time slot.",
  "Bring all original required documents.",
  "Present this slip at the reception desk for check-in.",
]);

function displayQueueDate(iso) {
  if (!iso) return "";
  const [y, m, d] = String(iso).split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return Number.isNaN(dt.getTime())
    ? iso
    : dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

function displayQueueTime(label) {
  const m = /^(\d{1,2}):(\d{2})/.exec(label || "");
  if (!m) return label || "";
  let h = Number(m[1]);
  if (/PM$/i.test(label) && h < 12) h += 12;
  if (/AM$/i.test(label) && h === 12) h = 0;
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}

/**
 * Inside a transaction: the schedule must be open on date/timeSlot, and the day and the time slot
 * must have a free place. The advisory lock serializes bookings of the same service and day, so a
 * slot is never overbooked. excludeId: the appointment being moved (its own place does not count).
 * fields: the request field names for the 422 ("date"/"timeSlot" or "newDate"/"newTimeSlot").
 */
async function reservePlace(client, { serviceId, departmentId, date, timeSlot, excludeId = null }, fields) {
  // Lock order is always service-day, then department-day, so concurrent bookings cannot deadlock.
  await lockKey(client, `slot:${serviceId}|${date}`);
  if (departmentId) await lockKey(client, `dept:${departmentId}|${date}`);
  // Admin > Schedule Management: calendar exceptions, then the working hours.
  const day = await effectiveDay({ serviceId, departmentId, date }, client);
  if (!day.open) invalid(fields.date, closedIssue(day, date));
  const schedule = day.schedule;
  const issue = scheduleIssue(schedule, date, timeSlot);
  if (issue) invalid(fields[issue.field], issue.issue);
  // Today, a time that has already started can no longer be booked.
  if (date === today() && slotMinutes(timeSlot) <= nowMinutes()) {
    invalid(fields.timeSlot, "That time has already passed today. Choose a later time or another date.");
  }
  const taken = await appointments.countTaken({ serviceId, date, timeSlot, excludeId }, client);
  if (taken.day >= schedule.dailyCapacity) throw new DailyCapacityError(schedule.dailyCapacity, date);
  if (day.departmentCapacity) {
    const departmentTaken = await appointments.countDepartmentDay({ departmentId, date, excludeId }, client);
    if (departmentTaken >= day.departmentCapacity) throw new DepartmentCapacityError(day.departmentCapacity, date);
  }
  if (taken.slot >= 1) throw new SlotFullError();
}

/** Inserts with a fresh reference number; a collision (1 in 9000 per day) is retried. */
async function insertWithReference(client, fields) {
  for (let attempt = 1; ; attempt++) {
    const id = newId("apt");
    await client.query("SAVEPOINT new_appointment");
    try {
      await appointments.create({ id, referenceNumber: referenceNumber(today()), ...fields }, client);
      return id;
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT new_appointment");
      if (!isDuplicateKey(err) || attempt >= 5) throw err;
    }
  }
}

/** Minutes from now (woreda clock) until an appointment on date ("YYYY-MM-DD") at timeSlot starts; negative once started. */
function minutesUntil(date, timeSlot) {
  const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today()}T00:00:00Z`)) / 86400000);
  return days * 24 * 60 + (slotMinutes(timeSlot) ?? 0) - nowMinutes();
}

/** audit: { record(caller, action, appointment, opts) }, events: { publish(type, id, data) } */
/**
 * mail: the mail service (services/mail.service.js); without it no decision emails are sent.
 * appUrl: the web app's address, for the "track your appointment" link in those emails.
 * queue: services/queuePosition.service.js, which numbers each department's queue for a day.
 */
export function createAppointmentService({
  events, audit, mail = null, logger = null, appUrl = "http://localhost:3000", queue = createQueuePositionService({ mail, logger, appUrl }),
}) {
  const appBase = String(appUrl).replace(/\/+$/, "");

  /**
   * A citizen (or the administrator) cancelled: emails the department's officers who handle the
   * service (all the department's officers when none is assigned to it), so the slot can be reused.
   * Runs after the response, like notifyDecision.
   */
  function notifyCancellation(a, { cancelledBy, previousStatus }) {
    if (!mail?.sendAppointmentCancelled) return Promise.resolve();
    return (async () => {
      const recipients = await queue.departmentRecipients(a);
      if (!recipients.length) return;
      const details = {
        citizenName: a.citizenName,
        citizenEmail: a.citizenEmail || "",
        referenceNumber: a.referenceNumber,
        serviceName: a.serviceName,
        departmentName: a.departmentName,
        date: longDate(a.date),
        timeSlot: a.timeSlot,
        previousStatus,
        cancelledBy,
        dashboardLink: `${appBase}/officer/appointments`,
      };
      // One email per officer: staff addresses are not shown to each other.
      const results = await Promise.allSettled(
        recipients.map((o) => mail.sendAppointmentCancelled({ to: o.email, fullName: o.fullName, ...details })),
      );
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed) logger?.error({ appointmentId: a.id, failed }, "cancellation email failed for some officers");
    })().catch((err) => {
      logger?.error({ err: err.message, appointmentId: a.id }, "cancellation email failed");
    });
  }

  /**
   * Emails the citizen the department's decision (approved or rejected). Runs after the response:
   * a slow or failing mail server never blocks or undoes the decision; failures are logged.
   */
  function notifyDecision(a) {
    if (!mail?.sendAppointmentDecision) return Promise.resolve();
    return (async () => {
      const to = a.citizenEmail || (await users.findById(a.citizenId))?.email;
      if (!to) return;
      const department = await departments.findById(a.departmentId).catch(() => null);
      await mail.sendAppointmentDecision({
        to,
        fullName: a.citizenName,
        approved: a.status === "APPROVED",
        serviceName: a.serviceName,
        departmentName: a.departmentName,
        location: department?.buildingRoom || "",
        date: displayQueueDate(a.date),
        timeSlot: displayQueueTime(a.timeSlot),
        queuePosition: a.queuePosition,
        officerNotes: a.officerNotes,
        rejectionReason: a.rejectionReason,
      });
    })().catch((err) => {
      logger?.error({ err: err.message, appointmentId: a.id }, "appointment decision email failed");
    });
  }

  async function getOfficerAssignedServices(caller) {
    if (caller.role !== "OFFICER") return null;
    let serviceIds = caller.serviceIds;
    if (serviceIds === undefined || serviceIds === null) {
      const u = await users.findById(caller.userId);
      if (u?.address) {
        try {
          const parsed = JSON.parse(u.address);
          if (Array.isArray(parsed?.serviceIds)) serviceIds = parsed.serviceIds;
          else if (Array.isArray(parsed)) serviceIds = parsed;
        } catch {}
      }
    }
    return Array.isArray(serviceIds) ? serviceIds : null;
  }

  /** Fetches an appointment and enforces ownership (citizen) / department & assigned service (officer) scoping. */
  async function load(caller, id) {
    const a = await appointments.findById(id);
    if (!a) throw new NotFoundError();
    if (caller.role === "OFFICER") {
      if (a.departmentId !== caller.departmentId) {
        throw new ForbiddenError("Cannot access appointments belonging to other departments.");
      }
      const assigned = await getOfficerAssignedServices(caller);
      if (assigned !== null && (!assigned.includes(a.serviceId) && !assigned.includes(a.serviceName))) {
        throw new ForbiddenError("Cannot access appointments for unassigned public services.");
      }
    }
    if (caller?.ability) {
      if (!caller.ability.can("read", subject("Appointment", a))) throw new ForbiddenError();
    } else {
      if (caller.role === "CITIZEN" && a.citizenId !== caller.userId) throw new ForbiddenError();
    }
    return a;
  }

  const service = {
    /** POST /appointments: a signed-in caller books for themselves. req: validated body. */
    async book(caller, req) {
      if (!caller.authenticated) throw new UnauthorizedError("sign in to book an appointment");

      const cs = await publicServices.findWithDepartment(req.serviceId);
      // Appointments belong to a department: a service still waiting for one cannot be booked.
      if (cs && !cs.departmentId) invalid("serviceId", "This service is not assigned to a department yet, so it cannot be booked.");
      if (!cs || !cs.active || !cs.departmentActive) throw new NotFoundError();
      const account = await users.findById(caller.userId);
      if (!account) throw new UnauthorizedError("user account not found");
      // A citizen books under the full name and email address of their account (entered at sign-up).
      const isCitizen = account.role === "CITIZEN";
      const citizenName = (isCitizen ? account.fullName : req.citizenName ?? account.fullName)?.trim();
      const citizenEmail = isCitizen ? account.email : req.citizenEmail ?? account.email;
      if (!citizenName) invalid("citizenName", "Your account has no full name. Update your profile, then book again.");
      if (!citizenEmail) invalid("citizenEmail", "Your account has no email address. Contact the woreda office to add one, then book again.");

      const id = await transaction(async (client) => {
        await reservePlace(client, { serviceId: req.serviceId, departmentId: cs.departmentId, date: req.date, timeSlot: req.timeSlot },
          { date: "date", timeSlot: "timeSlot" });
        return insertWithReference(client, {
          citizenId: caller.userId, citizenName, citizenEmail,
          departmentId: cs.departmentId, serviceId: req.serviceId,
          date: req.date, timeSlot: req.timeSlot, status: "PENDING", citizenNotes: req.citizenNotes,
        });
      });
      const a = await appointments.findById(id);
      await audit.record(caller, "BOOKED", a);
      events.publish("appointment.booked", a.id, a);
      return a;
    },

    /** GET /appointments/track?ref=: latest appointment by reference number or citizen email. */
    /**
     * GET /appointments/track?ref=: public status lookup by reference number (the link in the
     * approval emails). An email address finds only the signed-in citizen's own latest appointment,
     * so nobody can look up other people by their email. Someone who is not the owner sees the
     * name shortened ("Chaltu G.") and no contact details.
     */
    async track(caller, ref) {
      const term = String(ref).trim();
      let a = null;
      if (term.includes("@")) {
        const own = caller?.authenticated && caller.role === "CITIZEN" ? await users.findById(caller.userId) : null;
        if (own && own.email.toLowerCase() === term.toLowerCase()) a = await appointments.findLatestByCitizen(own.id);
      } else {
        a = await appointments.findByReference(term);
      }
      if (!a) throw new NotFoundError("No appointment was found for this reference number.");
      const isOwner = caller?.authenticated && caller.userId === a.citizenId;
      const [first = "", ...rest] = String(a.citizenName).trim().split(/\s+/);
      return {
        referenceNumber: a.referenceNumber,
        citizenName: isOwner ? a.citizenName : `${first}${rest.length ? ` ${rest[rest.length - 1][0]}.` : ""}`,
        serviceName: a.serviceName, departmentName: a.departmentName, date: a.date, timeSlot: a.timeSlot,
        status: a.status, tokenNumber: a.tokenNumber, currentStageIndex: stageIndex(a.status),
        queuePosition: a.queuePosition, officerNotes: a.officerNotes,
        rejectionReason: a.status === "REJECTED" ? a.rejectionReason : null,
        createdAt: a.createdAt,
        owner: Boolean(isOwner),
      };
    },

    /** GET /appointments/my: the caller's history for a client tab. */
    mine(caller, { tab, search }) {
      const filter = { citizenId: caller.userId, search };
      switch (tab) {
        case "UPCOMING":
          filter.fromDate = today();
          filter.statuses = ["PENDING", "APPROVED", "CHECKED_IN", "IN_PROGRESS"];
          break;
        case "COMPLETED":
          filter.statuses = ["COMPLETED"];
          break;
        case "CANCELLED":
          filter.statuses = ["CANCELLED", "REJECTED", "NO_SHOW"];
          break;
      }
      return appointments.findByCitizen(filter);
    },

    /** A page of the registry; officers only see their own department and assigned services. f: validated registry query. */
    async list(caller, f) {
      const assigned = await getOfficerAssignedServices(caller);
      const filter = {
        departmentId: caller.role === "OFFICER" ? caller.departmentId : f.departmentId,
        serviceId: f.serviceId,
        serviceIds: caller.role === "OFFICER" && assigned !== null ? assigned : undefined,
        status: f.status,
        search: f.search,
      };
      switch (f.timeframe) {
        case "TODAY":
          filter.date = today();
          break;
        case "UPCOMING":
          filter.afterDate = today();
          break;
      }
      return appointments.findPage(filter, { page: f.page, limit: f.limit });
    },

    /** GET /appointments: one page plus pagination meta. */
    async listPage(caller, f) {
      const { items, total } = await service.list(caller, f);
      return { items, pagination: pagination(total, f.page, f.limit) };
    },

    /** PATCH /appointments/:id/status: approve or reject a PENDING appointment. */
    async review(caller, id, u) {
      const prev = await load(caller, id);
      if (caller?.ability && !caller.ability.can("review", subject("Appointment", prev))) {
        throw new ForbiddenError();
      }
      // Approving gives the appointment its place; the day is renumbered in the same transaction.
      const changes = await transaction(async (client) => {
        await queue.lockDays(client, [prev]);
        const updated = await appointments.review(id, {
          status: u.status, officerNotes: u.officerNotes, rejectionReason: u.rejectionReason, officerId: caller.userId,
        }, client);
        if (!updated) throw new ConflictError("appointment is not pending review");
        return u.status === "APPROVED" ? queue.renumber(client, prev.departmentId, prev.date) : [];
      });
      const a = await appointments.findById(id);
      await audit.record(caller, u.status, a, {
        fromStatus: "PENDING",
        reason: u.status === "REJECTED" ? u.rejectionReason : u.officerNotes,
      });
      events.publish(`appointment.${u.status.toLowerCase()}`, id, a);
      notifyDecision(a); // not awaited: the officer gets the answer at once
      // An earlier appointment time approved later moves the citizens after it down one place.
      const moved = queue.notify(changes, { exceptIds: [id] });
      if (moved) events.publish("appointment.queue_updated", id, { departmentId: a.departmentId, date: a.date });
      return { ...a, queueUpdated: moved };
    },

    /** POST /appointments/:id/reschedule: moves to a new slot (schedule- and capacity-checked) and resets to APPROVED. */
    async reschedule(caller, id, req) {
      const prev = await load(caller, id);
      if (caller?.ability && !caller.ability.can("reschedule", subject("Appointment", prev))) {
        throw new ForbiddenError();
      }

      const changes = await transaction(async (client) => {
        await queue.lockDays(client, [prev, { departmentId: prev.departmentId, date: req.newDate }]);
        const current = await appointments.findByIdForUpdate(id, client);
        if (!current || current.status !== prev.status || current.date !== prev.date || current.timeSlot !== prev.timeSlot) {
          throw new ConflictError("appointment changed while rescheduling; please retry");
        }
        await reservePlace(client,
          { serviceId: prev.serviceId, departmentId: prev.departmentId, date: req.newDate, timeSlot: req.newTimeSlot, excludeId: id },
          { date: "newDate", timeSlot: "newTimeSlot" });
        await appointments.reschedule(id, req.newDate, req.newTimeSlot, client);
        // Leaves the old day's queue (renumbered) and takes its place on the new day.
        const left = await queue.renumber(client, prev.departmentId, prev.date);
        const joined = req.newDate === prev.date ? [] : await queue.renumber(client, prev.departmentId, req.newDate);
        return [...left, ...joined];
      });

      const a = await appointments.findById(id);
      await audit.record(caller, "RESCHEDULED", a, { fromStatus: prev.status, before: prev, reason: req.reason });
      events.publish("appointment.rescheduled", id, { previousDate: prev.date, previousTimeSlot: prev.timeSlot, reason: req.reason, appointment: a });
      queue.notify(changes, { exceptIds: [id] });
      return a;
    },

    /**
     * POST /appointments/:id/cancel. A citizen may cancel their own appointment while it is PENDING,
     * or once APPROVED up to the administrator's cancellation cutoff (Settings: hours before the
     * appointment time; 0 = until the time itself). Once checked in at the desk it can no longer be
     * cancelled. Officers and the administrator can cancel PENDING or APPROVED appointments at any
     * time. A cancelled appointment no longer holds a place.
     */
    async cancel(caller, id) {
      const prev = await load(caller, id);
      if (caller?.ability && !caller.ability.can("cancel", subject("Appointment", prev))) {
        throw new ForbiddenError();
      }
      const isCitizen = caller.role === "CITIZEN";
      if (isCitizen && prev.status === "APPROVED") {
        const { cancellationCutoffHours } = await settings.findOrCreate();
        const cutoffHours = Math.max(0, Number(cancellationCutoffHours) || 0);
        if (minutesUntil(prev.date, prev.timeSlot) < cutoffHours * 60) {
          throw new ConflictError(
            cutoffHours > 0
              ? `an approved appointment can be cancelled up to ${cutoffHours} hour${cutoffHours === 1 ? "" : "s"} before its time; please contact the office`
              : "the appointment time has already passed",
          );
        }
      }
      // The status check happens in the same UPDATE, so a check-in at the same moment wins. The
      // cancelled appointment leaves the queue and the day is renumbered in the same transaction.
      const changes = await transaction(async (client) => {
        await queue.lockDays(client, [prev]);
        if (!(await appointments.cancel(id, ["PENDING", "APPROVED"], client))) {
          throw new ConflictError(
            isCitizen
              ? "this appointment can no longer be cancelled (it has been checked in, completed or decided)"
              : "only pending or approved appointments can be cancelled",
          );
        }
        return queue.renumber(client, prev.departmentId, prev.date);
      });
      const cancelled = await appointments.findById(id);
      await audit.record(caller, "CANCELLED", cancelled, { fromStatus: prev.status });
      events.publish("appointment.cancelled", id, null);
      // The department learns of cancellations it did not make itself (not awaited).
      if (caller.role !== "OFFICER") {
        notifyCancellation(cancelled, { cancelledBy: isCitizen ? "citizen" : "administrator", previousStatus: prev.status });
      }
      // Everyone after it moves up one place: each of them is emailed their new place.
      const moved = queue.notify(changes, { exceptIds: [id] });
      if (moved) events.publish("appointment.queue_updated", id, { departmentId: prev.departmentId, date: prev.date });
      return { id, status: "CANCELLED", queueUpdated: moved };
    },

    /**
     * GET /appointments/:id/slip: printable slip with the department's room and the required documents.
     * Only the citizen who owns the appointment, an officer in its department/services, or the admin may read it.
     */
    async slip(caller, id) {
      if (!caller?.authenticated) throw new UnauthorizedError("sign in to view an appointment slip");
      const a = await load(caller, id);
      const cs = await publicServices.findWithDepartment(a.serviceId);
      return {
        appointment: a,
        buildingRoom: cs?.buildingRoom ?? "",
        requiredDocuments: cs?.requiredDocuments?.length ? cs.requiredDocuments : null,
        instructions: [...SLIP_INSTRUCTIONS],
        barcode: a.referenceNumber,
      };
    },
  };
  return service;
}
