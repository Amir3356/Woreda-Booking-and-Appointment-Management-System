// Citizen profile, staff accounts and system settings.
import { z } from "zod";
import { email, optionalBoolean, optionalEmail, optionalInt, optionalText, queryInt, queryText, requiredText } from "./common.js";

// The email address is the sign-in identity and cannot be changed from the profile form.
export const profileSchema = z.object({
  fullName: requiredText("Full name is required (min 3 characters).", 3),
  nationalId: optionalText,
  address: optionalText,
});

const ROLE = 'Role must be "Department Officer" or "Admin".';

export const provisionSchema = z
  .object({
    fullName: requiredText("Full name is required (min 3 characters).", 3),
    // Staff sign in with this email address.
    email,
    // Optional: without one the staff member is emailed an invitation link to choose their password.
    password: z.string().nullish().transform((v) => (v ? v.trim() : "")),
    // The admin form sends the label; the role code is accepted too.
    role: z
      .enum(["Department Officer", "Central Administrator", "Admin", "OFFICER", "ADMIN"], { error: ROLE })
      .transform((r) => (r === "Department Officer" || r === "OFFICER" ? "OFFICER" : "ADMIN")),
    departmentId: z.string().trim().nullish().transform((v) => (v ? v : null)),
    serviceIds: z.array(z.string()).optional(),
  })
  .refine((s) => s.role !== "OFFICER" || s.departmentId !== null, {
    error: "Officers must be assigned to a department.",
    path: ["departmentId"],
  });

export const updateStaffSchema = z
  .object({
    fullName: requiredText("Full name is required (min 3 characters).", 3),
    // Staff sign in with this email address.
    email,
    password: z.string().nullish().transform((v) => (v ? v.trim() : "")),
    role: z
      .enum(["Department Officer", "Central Administrator", "Admin", "OFFICER", "ADMIN"], { error: ROLE })
      .transform((r) => (r === "Department Officer" || r === "OFFICER" ? "OFFICER" : "ADMIN")),
    departmentId: z.string().trim().nullish().transform((v) => (v ? v : null)),
    serviceIds: z.array(z.string()).optional(),
  })
  .refine((s) => s.role !== "OFFICER" || s.departmentId !== null, {
    error: "Officers must be assigned to a department.",
    path: ["departmentId"],
  });

export const staffListQuery = z.object({
  search: queryText,
  role: queryText,
  departmentId: queryText,
  cursor: queryInt(0, 0, Number.MAX_SAFE_INTEGER),
  pageSize: queryInt(4, 1, 100),
});

export const citizenListQuery = z.object({
  search: queryText,
  woreda: queryText,
  kebele: queryText,
  location: queryText,
  cursor: queryInt(0, 0, Number.MAX_SAFE_INTEGER),
  pageSize: queryInt(5, 1, 100),
});

export const settingsSchema = z.object({
  woredaName: requiredText("Woreda name is required."),
  cityRegion: optionalText,
  hotline: optionalText,
  receptionEmail: optionalEmail.transform((v) => v ?? ""),
  smsGatewayActive: optionalBoolean,
  autoApproveBookings: optionalBoolean,
  advanceBookingDays: optionalInt(0),
  cancellationCutoffHours: optionalInt(0),
  // 0 or less falls back to the default of 3.
  maxParallelSlots: optionalInt(0).transform((v) => (v <= 0 ? 3 : v)),
});
