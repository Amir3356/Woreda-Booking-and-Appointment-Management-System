// One-time codes sent by email ("email_otps"). Only an HMAC of each code is stored.
import { one, query } from "../config/database.js";

/** Stores a new code and retires every earlier open code of the same user and purpose. */
export async function create({ userId, purpose, codeHash, ttlSeconds }) {
  await query(
    "UPDATE email_otps SET consumed_at = now() WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL",
    [userId, purpose],
  );
  await query(
    `INSERT INTO email_otps (user_id, purpose, code_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [userId, purpose, codeHash, ttlSeconds],
  );
}

/** {secondsSinceLast, sentLastHour}: for the resend cooldown and hourly limit. */
export async function sendStats(userId, purpose) {
  const row = await one(
    `SELECT EXTRACT(EPOCH FROM (now() - MAX(created_at)))::int AS seconds_since_last,
            COUNT(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS sent_last_hour
     FROM email_otps WHERE user_id = $1 AND purpose = $2`,
    [userId, purpose],
  );
  return { secondsSinceLast: row?.seconds_since_last ?? null, sentLastHour: row?.sent_last_hour ?? 0 };
}

/** The newest code that is neither used nor expired, or null. */
export async function findOpen(userId, purpose) {
  const row = await one(
    `SELECT id, code_hash, attempts FROM email_otps
     WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
     ORDER BY created_at DESC LIMIT 1`,
    [userId, purpose],
  );
  return row ? { id: row.id, codeHash: row.code_hash, attempts: row.attempts } : null;
}

/** Counts one wrong guess; returns the new count. */
export async function addAttempt(id) {
  const row = await one("UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts", [id]);
  return row?.attempts ?? 0;
}

/**
 * Marks a code as used, only if it is still open. Returns false when another request used it first,
 * so the same code can never be redeemed twice.
 */
export async function consume(id) {
  const { rowCount } = await query(
    "UPDATE email_otps SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL AND expires_at > now()",
    [id],
  );
  return rowCount > 0;
}

/** Retires a code without using it (e.g. after too many wrong guesses). */
export async function retire(id) {
  await query("UPDATE email_otps SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL", [id]);
}
