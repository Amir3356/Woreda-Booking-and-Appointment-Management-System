// Office contacts by email instead of phone: departments.contact_phone -> contact_email and
// system_settings.reception_phone -> reception_email. Phone numbers cannot be turned into emails,
// so existing departments start with an empty contact email for the administrator to fill in.

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns("departments", { contact_email: { type: "text", notNull: true, default: "" } });
  pgm.dropColumns("departments", ["contact_phone"]);
  pgm.addColumns("system_settings", {
    reception_email: { type: "text", notNull: true, default: "reception@woreda.gov.et" },
  });
  pgm.dropColumns("system_settings", ["reception_phone"]);
};

/**
 * @param pgm {import("node-pg-migrate").MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.addColumns("departments", { contact_phone: { type: "text", notNull: true, default: "" } });
  pgm.dropColumns("departments", ["contact_email"]);
  pgm.addColumns("system_settings", { reception_phone: { type: "text", notNull: true, default: "+251 11 551 0000" } });
  pgm.dropColumns("system_settings", ["reception_email"]);
};
