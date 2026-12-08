// Forgot password: one-time reset links (only a SHA-256 hash of the token is stored) and
// users.sessions_valid_after, which ends every session issued before a password reset.

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.createTable("password_resets", {
    id: { type: "text", primaryKey: true },
    user_id: { type: "text", notNull: true, references: "users", onDelete: "CASCADE" },
    token_hash: { type: "text", notNull: true, unique: true },
    expires_at: { type: "timestamptz", notNull: true },
    used_at: { type: "timestamptz" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });
  pgm.createIndex("password_resets", ["user_id", "created_at"]);
  pgm.addColumns("users", { sessions_valid_after: { type: "timestamptz" } });
};

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropColumns("users", ["sessions_valid_after"]);
  pgm.dropTable("password_resets");
};
