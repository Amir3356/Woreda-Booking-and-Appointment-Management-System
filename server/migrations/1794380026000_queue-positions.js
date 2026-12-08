// Queue positions: every approved appointment still in the queue (APPROVED, CHECKED_IN, IN_PROGRESS)
// has a place #1, #2, ... in its department's queue for its date, by appointment time and then by
// approval time. services/queuePosition.service.js renumbers a day whenever an appointment joins or
// leaves it; the unique index makes a duplicate place impossible.

const ACTIVE = "('APPROVED', 'CHECKED_IN', 'IN_PROGRESS')";
// "09:00 AM", "01:30 PM" or "15:00 PM" -> minutes since midnight (as utils/slots.js slotMinutes).
const SLOT_MINUTES = `(
  (CASE
     WHEN upper(time_slot) LIKE '%PM' AND split_part(time_slot, ':', 1)::int < 12 THEN split_part(time_slot, ':', 1)::int + 12
     WHEN upper(time_slot) LIKE '%AM' AND split_part(time_slot, ':', 1)::int = 12 THEN 0
     ELSE split_part(time_slot, ':', 1)::int
   END) * 60 + COALESCE(substring(time_slot from ':(\\d{2})')::int, 0))`;

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns("appointments", {
    queue_position: { type: "integer" },
    approved_at: { type: "timestamptz" },
  });
  pgm.addConstraint("appointments", "appointments_queue_position_check", { check: "queue_position IS NULL OR queue_position > 0" });
  pgm.sql(`UPDATE appointments SET approved_at = updated_at WHERE status IN ${ACTIVE}`);
  pgm.sql(`
    UPDATE appointments a SET queue_position = ranked.position
    FROM (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY department_id, date ORDER BY ${SLOT_MINUTES}, approved_at NULLS LAST, created_at, id) AS position
      FROM appointments WHERE status IN ${ACTIVE}
    ) ranked
    WHERE a.id = ranked.id`);
  pgm.createIndex("appointments", ["department_id", "date", "queue_position"], {
    name: "appointments_queue_position_unique",
    unique: true,
    where: "queue_position IS NOT NULL",
  });
};

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropIndex("appointments", ["department_id", "date", "queue_position"], { name: "appointments_queue_position_unique" });
  pgm.dropConstraint("appointments", "appointments_queue_position_check");
  pgm.dropColumns("appointments", ["queue_position", "approved_at"]);
};
