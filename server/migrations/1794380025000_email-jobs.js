// Background email: every outgoing email is a row here, sent by the worker in services/emailQueue.service.js.
// Requests only add the row (fast); the worker sends at once, retries failures with a growing delay,
// survives restarts, and never sends a message after it stops being useful (expires_at, e.g. a
// verification code). The message body is cleared once the job is finished.

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.createTable("email_jobs", {
    id: { type: "text", primaryKey: true },
    kind: { type: "text", notNull: true },
    recipient: { type: "text", notNull: true },
    message: { type: "jsonb" }, // {to, subject, text, html}; null once sent, failed or expired
    status: { type: "text", notNull: true, default: "queued" }, // queued | sending | sent | failed | expired
    attempts: { type: "integer", notNull: true, default: 0 },
    run_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    locked_until: { type: "timestamptz" },
    expires_at: { type: "timestamptz" },
    last_error: { type: "text" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    finished_at: { type: "timestamptz" },
  });
  pgm.addConstraint("email_jobs", "email_jobs_status_check", {
    check: "status IN ('queued', 'sending', 'sent', 'failed', 'expired')",
  });
  pgm.createIndex("email_jobs", ["status", "run_at"]);
};

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropTable("email_jobs");
};
