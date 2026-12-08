// Table "email_jobs": the background email queue (services/emailQueue.service.js).
import { one, query, rows } from "../config/database.js";

/** Adds a message to send; expiresInSeconds: drop it instead of sending it late (null = never). */
export async function enqueue({ id, kind, message, expiresInSeconds = null }) {
  await query(
    `INSERT INTO email_jobs (id, kind, recipient, message, expires_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(secs => $5::int) END)`,
    [id, kind, message.to, JSON.stringify(message), expiresInSeconds],
  );
}

/**
 * Takes up to `limit` jobs that are due (or were left "sending" by a stopped worker) and marks them
 * "sending" for leaseSeconds. SKIP LOCKED lets several server instances share the queue.
 */
export async function claim(limit, leaseSeconds) {
  return rows(
    `UPDATE email_jobs j SET status = 'sending', attempts = j.attempts + 1,
            locked_until = now() + make_interval(secs => $2)
     WHERE j.id IN (
       SELECT id FROM email_jobs
       WHERE (status = 'queued' AND run_at <= now()) OR (status = 'sending' AND locked_until < now())
       ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING j.id, j.kind, j.recipient, j.message, j.attempts,
               (j.expires_at IS NOT NULL AND j.expires_at <= now()) AS expired`,
    [limit, leaseSeconds],
  );
}

/** Finished (sent, failed or expired): the message body is not kept. */
export async function finish(id, status, error = null) {
  await query(
    `UPDATE email_jobs SET status = $2, last_error = $3, message = NULL, locked_until = NULL, finished_at = now()
     WHERE id = $1`,
    [id, status, error],
  );
}

/** Try again after delaySeconds. */
export async function retryLater(id, delaySeconds, error) {
  await query(
    `UPDATE email_jobs SET status = 'queued', last_error = $3, locked_until = NULL,
            run_at = now() + make_interval(secs => $2)
     WHERE id = $1`,
    [id, delaySeconds, error],
  );
}

/** Removes finished jobs older than `days`. */
export async function purgeFinished(days) {
  await query("DELETE FROM email_jobs WHERE finished_at < now() - make_interval(days => $1)", [days]);
}

export async function findById(id) {
  return one("SELECT id, kind, recipient, message, status, attempts, last_error, run_at, expires_at FROM email_jobs WHERE id = $1", [id]);
}
