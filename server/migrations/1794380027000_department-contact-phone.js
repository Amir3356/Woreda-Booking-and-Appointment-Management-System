// Switch departments back from contact_email to contact_phone so administrators enter a phone number.

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns("departments", { contact_phone: { type: "text", notNull: true, default: "" } });
  pgm.dropColumns("departments", ["contact_email"]);
};

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.addColumns("departments", { contact_email: { type: "text", notNull: true, default: "" } });
  pgm.dropColumns("departments", ["contact_phone"]);
};
