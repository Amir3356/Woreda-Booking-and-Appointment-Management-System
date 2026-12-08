// Data access for "users" (citizen profiles and staff accounts).
import { one, query, rows } from "../config/database.js";
import { fromRow } from "../models/user.model.js";
import { containsPattern } from "../utils/pagination.js";

const WOREDA_EXPR = `COALESCE((SELECT btrim(seg) FROM unnest(string_to_array(COALESCE(u.address, ''), ',')) AS seg WHERE btrim(seg) ~* '^woreda' LIMIT 1), 'Woreda 03')`;
const KEBELE_EXPR = `COALESCE((SELECT btrim(seg) FROM unnest(string_to_array(COALESCE(u.address, ''), ',')) AS seg WHERE btrim(seg) ~* '^kebele' LIMIT 1), 'Kebele 03')`;
const LOCATION_EXPR = `COALESCE(NULLIF(array_to_string(ARRAY(SELECT btrim(seg) FROM unnest(string_to_array(COALESCE(u.address, ''), ',')) AS seg WHERE btrim(seg) <> '' AND btrim(seg) !~* '^(kebele|woreda|house)'), ', '), ''), 'Addis Ababa')`;

const SELECT_WITH_DEPARTMENT = `
  SELECT u.*, d.name AS department_name
  FROM users u LEFT JOIN departments d ON d.id = u.department_id`;

/** Active, activated (password set) officers of a department, with their email, for notifications. */
export async function findActiveOfficers(departmentId) {
  const list = await rows(
    `${SELECT_WITH_DEPARTMENT}
     WHERE u.role = 'OFFICER' AND u.department_id = $1 AND u.is_active
       AND u.password_hash IS NOT NULL AND COALESCE(u.email, '') <> ''
     ORDER BY u.created_at`,
    [departmentId],
  );
  return list.map(fromRow);
}

/** Emails compare case-insensitively. */
export async function existsByEmail(email) {
  return Boolean(await one("SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)", [email]));
}

export async function existsByNationalId(nationalId) {
  return Boolean(await one("SELECT 1 FROM users WHERE national_id = $1", [nationalId]));
}

export async function exists(id) {
  return Boolean(await one("SELECT 1 FROM users WHERE id = $1", [id]));
}

/**
 * Inserts a user and returns it. passwordHash is null for a Google-only account; emailVerified is
 * false for a citizen who still has to enter the emailed code.
 */
export async function create(u) {
  const row = await one(
    `INSERT INTO users (id, full_name, email, password_hash, national_id, role, department_id, counter_number, address, is_active,
       email_verified, auth_provider, google_sub)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [u.id, u.fullName, u.email, u.passwordHash ?? null, u.nationalId, u.role, u.departmentId ?? null,
      u.counterNumber ?? null, u.address ?? null, u.isActive ?? true,
      u.emailVerified ?? false, u.authProvider ?? "password", u.googleSub ?? null],
  );
  return fromRow(row);
}

/** Lookup by Google account id (includes passwordHash). */
export async function findByGoogleSub(sub) {
  return fromRow(await one(`${SELECT_WITH_DEPARTMENT} WHERE u.google_sub = $1`, [sub]));
}

/**
 * New password after a reset link: also verifies the email (the link reached it) and ends every
 * session issued before now (sessions_valid_after, checked by middleware/jwt.js).
 */
export async function resetPassword(id, passwordHash) {
  await query(
    `UPDATE users SET password_hash = $2, email_verified = true,
       sessions_valid_after = date_trunc('second', now()), updated_at = now()
     WHERE id = $1`,
    [id, passwordHash],
  );
}

/** First password of an invited staff account (only while it has none); returns true when set. */
export async function activateInvitedStaff(id, passwordHash) {
  const { rowCount } = await query(
    `UPDATE users SET password_hash = $2, email_verified = true, updated_at = now()
     WHERE id = $1 AND password_hash IS NULL AND role <> 'CITIZEN'`,
    [id, passwordHash],
  );
  return rowCount === 1;
}

/** Marks the email address of an account as verified (OTP entered, or confirmed by Google). */
export async function markEmailVerified(id) {
  await query("UPDATE users SET email_verified = true, updated_at = now() WHERE id = $1", [id]);
}

/** Links a Google account to an existing account; signing in with Google proves the email too. */
export async function linkGoogle(id, sub) {
  await query("UPDATE users SET google_sub = $2, email_verified = true, updated_at = now() WHERE id = $1", [id, sub]);
}

/** A citizen who registered but never verified signs up again: new name and password, same account. */
export async function updateUnverifiedCitizen(id, { fullName, passwordHash }) {
  await query(
    `UPDATE users SET full_name = $2, password_hash = $3, updated_at = now()
     WHERE id = $1 AND role = 'CITIZEN' AND email_verified = false`,
    [id, fullName, passwordHash],
  );
}

/** Case-insensitive email lookup with departmentName (includes passwordHash). */
export async function findByEmail(email) {
  return fromRow(await one(`${SELECT_WITH_DEPARTMENT} WHERE LOWER(u.email) = LOWER($1)`, [email]));
}

export async function findById(id) {
  return fromRow(await one(`${SELECT_WITH_DEPARTMENT} WHERE u.id = $1`, [id]));
}

export async function findCitizen(id) {
  return fromRow(await one("SELECT * FROM users WHERE id = $1 AND role = 'CITIZEN'", [id]));
}

/** Returns false when no citizen has this id. */
export async function updateCitizen(id, f) {
  // The email address is the sign-in identity, so the profile form cannot change it.
  const { rowCount } = await query(
    `UPDATE users SET full_name = $2, national_id = $3, address = $4, updated_at = now()
     WHERE id = $1 AND role = 'CITIZEN'`,
    [id, f.fullName, f.nationalId, f.address],
  );
  return rowCount > 0;
}

/** Citizen accounts matching search + woreda/kebele/location filters: {total, totalRegistered, addresses, items} for one page, newest first. */
export async function findCitizenPage({
  search = "",
  woreda = "",
  kebele = "",
  location = "",
  offset = 0,
  limit = 5,
  departmentId = null,
  serviceIds = null,
}) {
  const params = [];
  const where = ["u.role = 'CITIZEN'"];

  const hasDept = Boolean(departmentId);
  const hasSrvs = Array.isArray(serviceIds) && serviceIds.length > 0;

  if (hasDept || hasSrvs) {
    if (hasDept && hasSrvs) {
      params.push(departmentId);
      const pDept = `$${params.length}`;
      params.push(serviceIds);
      const pSrvs = `$${params.length}`;
      where.push(`EXISTS (
        SELECT 1 FROM appointments a
        WHERE (a.citizen_id = u.id OR (a.citizen_email IS NOT NULL AND LOWER(a.citizen_email) = LOWER(u.email)))
          AND a.department_id = ${pDept}
          AND a.service_id = ANY(${pSrvs})
      )`);
    } else if (hasDept) {
      params.push(departmentId);
      const pDept = `$${params.length}`;
      where.push(`EXISTS (
        SELECT 1 FROM appointments a
        WHERE (a.citizen_id = u.id OR (a.citizen_email IS NOT NULL AND LOWER(a.citizen_email) = LOWER(u.email)))
          AND a.department_id = ${pDept}
      )`);
    } else if (hasSrvs) {
      params.push(serviceIds);
      const pSrvs = `$${params.length}`;
      where.push(`EXISTS (
        SELECT 1 FROM appointments a
        WHERE (a.citizen_id = u.id OR (a.citizen_email IS NOT NULL AND LOWER(a.citizen_email) = LOWER(u.email)))
          AND a.service_id = ANY(${pSrvs})
      )`);
    }
  }

  if (search !== "") {
    params.push(containsPattern(search));
    const p = `$${params.length}`;
    where.push(`(u.full_name ILIKE ${p} OR COALESCE(u.email, '') ILIKE ${p} OR COALESCE(u.address, '') ILIKE ${p})`);
  }
  if (woreda !== "" && woreda.toUpperCase() !== "ALL") {
    params.push(woreda);
    where.push(`LOWER(${WOREDA_EXPR}) = LOWER($${params.length})`);
  }
  if (kebele !== "" && kebele.toUpperCase() !== "ALL") {
    params.push(kebele);
    where.push(`LOWER(${KEBELE_EXPR}) = LOWER($${params.length})`);
  }
  if (location !== "" && location.toUpperCase() !== "ALL") {
    params.push(location);
    where.push(`LOWER(${LOCATION_EXPR}) = LOWER($${params.length})`);
  }
  const whereSql = where.join(" AND ");
  const [{ total }] = await rows(`SELECT COUNT(*)::int AS total FROM users u WHERE ${whereSql}`, params);

  let totalRegistered;
  if (hasDept || hasSrvs) {
    if (search === "" && (!woreda || woreda.toUpperCase() === "ALL") && (!kebele || kebele.toUpperCase() === "ALL") && (!location || location.toUpperCase() === "ALL")) {
      totalRegistered = total;
    } else {
      const scopeParams = [];
      const scopeWhere = ["u.role = 'CITIZEN'"];
      if (hasDept && hasSrvs) {
        scopeParams.push(departmentId);
        const pDept = `$${scopeParams.length}`;
        scopeParams.push(serviceIds);
        const pSrvs = `$${scopeParams.length}`;
        scopeWhere.push(`EXISTS (
          SELECT 1 FROM appointments a
          WHERE (a.citizen_id = u.id OR (a.citizen_email IS NOT NULL AND LOWER(a.citizen_email) = LOWER(u.email)))
            AND a.department_id = ${pDept}
            AND a.service_id = ANY(${pSrvs})
        )`);
      } else if (hasDept) {
        scopeParams.push(departmentId);
        const pDept = `$${scopeParams.length}`;
        scopeWhere.push(`EXISTS (
          SELECT 1 FROM appointments a
          WHERE (a.citizen_id = u.id OR (a.citizen_email IS NOT NULL AND LOWER(a.citizen_email) = LOWER(u.email)))
            AND a.department_id = ${pDept}
        )`);
      } else if (hasSrvs) {
        scopeParams.push(serviceIds);
        const pSrvs = `$${scopeParams.length}`;
        scopeWhere.push(`EXISTS (
          SELECT 1 FROM appointments a
          WHERE (a.citizen_id = u.id OR (a.citizen_email IS NOT NULL AND LOWER(a.citizen_email) = LOWER(u.email)))
            AND a.service_id = ANY(${pSrvs})
        )`);
      }
      const [{ total: scopedTotal }] = await rows(`SELECT COUNT(*)::int AS total FROM users u WHERE ${scopeWhere.join(" AND ")}`, scopeParams);
      totalRegistered = scopedTotal;
    }
  } else {
    const [{ total_registered }] = await rows("SELECT COUNT(*)::int AS total_registered FROM users WHERE role = 'CITIZEN'");
    totalRegistered = total_registered;
  }

  const addressRows = await rows("SELECT DISTINCT address FROM users WHERE role = 'CITIZEN'");
  const items = await rows(
    `SELECT u.id, u.full_name, u.email, u.email_verified, u.auth_provider, u.national_id, u.address, u.is_active, u.created_at, u.updated_at
     FROM users u WHERE ${whereSql} ORDER BY u.created_at DESC, u.id DESC
     OFFSET $${params.length + 1} LIMIT $${params.length + 2}`,
    [...params, offset, limit],
  );
  return {
    total,
    totalRegistered,
    addresses: addressRows.map((r) => r.address),
    items: items.map(fromRow),
  };
}

/** Staff (non-citizen) accounts matching search/role/department (ILIKE): {total, items} for one page, newest first. */
export async function findStaffPage(opts, maybeOffset, maybeLimit) {
  let search = "";
  let role = "";
  let departmentId = "";
  let offset = 0;
  let limit = 4;

  if (typeof opts === "object" && opts !== null) {
    search = opts.search || "";
    role = opts.role || "";
    departmentId = opts.departmentId || "";
    offset = opts.offset ?? 0;
    limit = opts.limit ?? 4;
  } else {
    search = opts || "";
    offset = maybeOffset ?? 0;
    limit = maybeLimit ?? 4;
  }

  const params = [];
  let where = "u.role = 'OFFICER' AND u.role <> 'ADMIN' AND u.id <> 'usr-admin'";

  if (role && role !== "ALL") {
    if (role === "OFFICER" || role === "Department Officer") {
      where = "u.role = 'OFFICER'";
    } else if (role === "ADMIN" || role === "Admin" || role === "Central Administrator") {
      where = "u.role = 'ADMIN' AND u.id <> 'usr-admin'";
    } else {
      params.push(role);
      where += ` AND (d.name = $${params.length} OR u.department_id = $${params.length})`;
    }
  }

  if (departmentId && departmentId !== "ALL") {
    params.push(departmentId);
    where += ` AND u.department_id = $${params.length}`;
  }

  if (search && search.trim() !== "") {
    params.push(containsPattern(search.trim()));
    const pIdx = params.length;
    where += ` AND (u.full_name ILIKE $${pIdx} OR COALESCE(u.email, '') ILIKE $${pIdx} OR COALESCE(d.name, '') ILIKE $${pIdx})`;
  }

  const [{ total }] = await rows(
    `SELECT COUNT(*)::int AS total FROM users u LEFT JOIN departments d ON d.id = u.department_id WHERE ${where}`,
    params,
  );
  const items = await rows(
    `${SELECT_WITH_DEPARTMENT} WHERE ${where} ORDER BY u.created_at DESC, u.id DESC
     OFFSET $${params.length + 1} LIMIT $${params.length + 2}`,
    [...params, offset, limit],
  );
  return { total, items: items.map(fromRow) };
}

/** Updates a staff (non-citizen) account; updates passwordHash only when provided. Returns false when not found. */
export async function updateStaff(id, f) {
  const fields = [
    "full_name = $2",
    "email = $3",
    "role = $4",
    "department_id = $5",
    "updated_at = now()",
  ];
  const params = [id, f.fullName, f.email, f.role, f.departmentId ?? null];
  if (f.passwordHash) {
    params.push(f.passwordHash);
    fields.push(`password_hash = $${params.length}`);
  }
  if (f.address !== undefined) {
    params.push(f.address);
    fields.push(`address = $${params.length}`);
  }
  const { rowCount } = await query(
    `UPDATE users SET ${fields.join(", ")} WHERE id = $1 AND role <> 'CITIZEN'`,
    params,
  );
  return rowCount > 0;
}

/** Flips is_active of a staff account; returns the new value, or null when not found. */
export async function toggleStaffActive(id) {
  const row = await one(
    "UPDATE users SET is_active = NOT is_active, updated_at = now() WHERE id = $1 AND role <> 'CITIZEN' RETURNING is_active",
    [id],
  );
  return row ? row.is_active : null;
}

/** Returns false when no staff account has this id. */
export async function removeStaff(id) {
  const { rowCount } = await query("DELETE FROM users WHERE id = $1 AND role <> 'CITIZEN'", [id]);
  return rowCount > 0;
}

/** The officer's desk counter number (null when unset or unknown). */
export async function findCounterNumber(id, client) {
  const row = await one("SELECT counter_number FROM users WHERE id = $1", [id], client);
  return row?.counter_number ?? null;
}
