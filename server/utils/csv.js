// Appointment report CSV (RFC 4180 quoting, no I/O).

function csvField(field) {
  const needsQuotes = field !== "" && (field === "\\." || /[",\r\n]/.test(field) || /^\s/u.test(field));
  return needsQuotes ? `"${field.replaceAll('"', '""')}"` : field;
}

const CSV_HEADER = ["Reference", "Citizen", "Email", "Department", "Service", "Date", "Time Slot", "Status"];

export function appointmentsCsv(list) {
  const rows = [CSV_HEADER, ...list.map((a) => [
    a.referenceNumber, a.citizenName, a.citizenEmail, a.departmentName, a.serviceName, a.date, a.timeSlot, a.status,
  ])];
  return rows.map((r) => r.map((f) => csvField(String(f ?? ""))).join(",") + "\n").join("");
}
