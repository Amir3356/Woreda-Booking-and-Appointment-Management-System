// Citizens register and sign in with their email address (password + emailed OTP, or Google)
// instead of their phone number.
//   users:        email_verified, auth_provider ('password' | 'google'), google_sub; a Google-only
//                 account has no password (password_hash NULL).
//   email_otps:   one-time codes sent by email (stored as HMAC hashes, single use, expiring).
//   appointments: citizen_email (the booking's contact address); citizen_phone is no longer required.
/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns("users", {
    email_verified: { type: "boolean", notNull: true, default: false },
    auth_provider: { type: "text", notNull: true, default: "password", check: "auth_provider IN ('password', 'google')" },
    // Google's stable account id ("sub" claim); one WoredaCare account per Google account.
    google_sub: { type: "text" },
  });
  pgm.sql("CREATE UNIQUE INDEX users_google_sub_key ON users (google_sub) WHERE google_sub IS NOT NULL");
  pgm.alterColumn("users", "password_hash", { notNull: false });
  // Accounts that already exist with an email address keep working without a new verification.
  pgm.sql("UPDATE users SET email_verified = true WHERE email IS NOT NULL AND email <> ''");

  pgm.createTable("email_otps", {
    id: "id",
    user_id: { type: "text", notNull: true, references: "users", onDelete: "CASCADE" },
    purpose: { type: "text", notNull: true, check: "purpose IN ('verify_email')" },
    code_hash: { type: "text", notNull: true },
    attempts: { type: "integer", notNull: true, default: 0 },
    expires_at: { type: "timestamptz", notNull: true },
    consumed_at: { type: "timestamptz" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });
  pgm.createIndex("email_otps", ["user_id", "purpose", "created_at"]);

  pgm.addColumn("appointments", { citizen_email: { type: "text" } });
  pgm.sql(`UPDATE appointments a SET citizen_email = u.email FROM users u WHERE u.id = a.citizen_id AND u.email IS NOT NULL`);
  pgm.alterColumn("appointments", "citizen_phone", { notNull: false, default: "" });
  pgm.sql("CREATE INDEX appointments_citizen_email_lower_idx ON appointments (LOWER(citizen_email))");
};

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql("DROP INDEX appointments_citizen_email_lower_idx");
  pgm.sql("UPDATE appointments SET citizen_phone = '' WHERE citizen_phone IS NULL");
  pgm.alterColumn("appointments", "citizen_phone", { notNull: true, default: null });
  pgm.dropColumn("appointments", "citizen_email");
  pgm.dropTable("email_otps");
  // Google-only accounts get an unusable hash so the column can be required again.
  pgm.sql("UPDATE users SET password_hash = '!' WHERE password_hash IS NULL");
  pgm.alterColumn("users", "password_hash", { notNull: true });
  pgm.sql("DROP INDEX users_google_sub_key");
  pgm.dropColumns("users", ["email_verified", "auth_provider", "google_sub"]);
};
