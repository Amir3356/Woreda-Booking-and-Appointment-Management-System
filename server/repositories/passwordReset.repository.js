// Table "password_resets": one-time links to choose a new password.
import { one, query } from "../config/database.js";

/** Stores a new reset link; earlier unused links of the account stop working. */
export async function create({ id, userId, tokenHash, ttlSeconds }) {
  await query("UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [userId]);
  await query(
    `INSERT INTO password_resets (id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [id, userId, tokenHash, ttlSeconds],
  );
}

/** {secondsSinceLast, sentLastHour} for the account's reset emails (for the sending limits). */
export async function sendStats(userId) {
  const row = await one(
    `SELECT EXTRACT(EPOCH FROM now() - MAX(created_at))::int AS since,
            COUNT(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS last_hour
     FROM password_resets WHERE user_id = $1`,
    [userId],
  );
  return { secondsSinceLast: row?.since ?? null, sentLastHour: row?.last_hour ?? 0 };
}

/** The unused, unexpired link with this token hash: {id, userId} or null. */
export async function findOpen(tokenHash) {
  const row = await one(
    "SELECT id, user_id FROM password_resets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()",
    [tokenHash],
  );
  return row ? { id: row.id, userId: row.user_id } : null;
}

/** Marks the link used; true only for the one request that did so (single use). */
export async function consume(id) {
  const { rowCount } = await query(
    "UPDATE password_resets SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now()",
    [id],
  );
  return rowCount === 1;
}
