// Table "staff_invitations": one-time links for staff to choose their first password.
import { one, query } from "../config/database.js";

/** Stores a new invitation; earlier unused invitations of the account stop working. */
export async function create({ id, userId, tokenHash, ttlSeconds }) {
  await query("DELETE FROM staff_invitations WHERE user_id = $1 AND used_at IS NULL", [userId]);
  await query(
    `INSERT INTO staff_invitations (id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [id, userId, tokenHash, ttlSeconds],
  );
}

/** The unused, unexpired invitation with this token hash: {id, userId, expiresAt} or null. */
export async function findOpen(tokenHash) {
  const row = await one(
    `SELECT id, user_id, expires_at FROM staff_invitations
     WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
    [tokenHash],
  );
  return row ? { id: row.id, userId: row.user_id, expiresAt: row.expires_at } : null;
}

/** Marks the invitation used; true only for the one request that did so (single use). */
export async function consume(id) {
  const { rowCount } = await query(
    "UPDATE staff_invitations SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now()",
    [id],
  );
  return rowCount === 1;
}
