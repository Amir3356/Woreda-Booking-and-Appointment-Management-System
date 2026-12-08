import test from "node:test";
import assert from "node:assert/strict";
import { staffListQuery, updateStaffSchema } from "../validations/user.validation.js";
import { cursorMeta } from "../utils/pagination.js";

test("Staff Validations - staffListQuery defaults to cursor 0 and pageSize 4", () => {
  const result = staffListQuery.safeParse({});

  assert.equal(result.success, true);
  assert.equal(result.data.search, "");
  assert.equal(result.data.cursor, 0);
  assert.equal(result.data.pageSize, 4);
});

test("Staff Validations - staffListQuery accepts custom cursor, pageSize, and search", () => {
  const result = staffListQuery.safeParse({
    search: "+2519",
    cursor: "4",
    pageSize: "4",
  });

  assert.equal(result.success, true);
  assert.equal(result.data.search, "+2519");
  assert.equal(result.data.cursor, 4);
  assert.equal(result.data.pageSize, 4);
});

test("Staff Validations - updateStaffSchema allows blank password to keep existing password", () => {
  const result = updateStaffSchema.safeParse({
    fullName: "Bekele Tadesse",
    email: "Bekele.Tadesse@Woreda.gov.et",
    password: "",
    role: "Department Officer",
    departmentId: "dept-123",
  });

  assert.equal(result.success, true);
  assert.equal(result.data.password, "");
  assert.equal(result.data.email, "bekele.tadesse@woreda.gov.et", "email is lower-cased");
  assert.equal(result.data.role, "OFFICER");
  assert.equal(result.data.departmentId, "dept-123");
});

test("Cursor Pagination - cursorMeta computes prev/next cursors accurately for 4 per page", () => {
  assert.deepEqual(cursorMeta(0, 4, 9), {
    current: 0,
    pageSize: 4,
    totalCount: 9,
    hasPrev: false,
    hasNext: true,
    nextCursor: 4,
    prevCursor: null,
  });

  assert.deepEqual(cursorMeta(4, 4, 9), {
    current: 4,
    pageSize: 4,
    totalCount: 9,
    hasPrev: true,
    hasNext: true,
    nextCursor: 8,
    prevCursor: 0,
  });

  assert.deepEqual(cursorMeta(8, 4, 9), {
    current: 8,
    pageSize: 4,
    totalCount: 9,
    hasPrev: true,
    hasNext: false,
    nextCursor: null,
    prevCursor: 4,
  });
});


test("Staff Validations - a staff account needs a valid email address (no phone number)", async () => {
  const { provisionSchema } = await import("../validations/user.validation.js");
  const base = { fullName: "Abebe Kebede", password: "abc", role: "Admin" };
  assert.equal(provisionSchema.safeParse({ ...base, phone: "+251911223344" }).success, false, "phone alone is not enough");
  assert.equal(provisionSchema.safeParse({ ...base, email: "not-an-email" }).success, false);
  assert.equal(provisionSchema.safeParse({ ...base, email: "abebe@woreda.gov.et" }).success, true);
});
