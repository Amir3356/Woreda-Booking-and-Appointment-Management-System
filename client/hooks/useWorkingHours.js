import { useEffect, useState } from "react";
import { scheduleApi } from "@/api";
import { subscribe } from "@/api/realtime";

// The Woreda's working hours for the public pages (footers, Contact), read from what the
// administrator set in Schedule Management (Working Days, Opening / Closing Time, Lunch Break).
// GET /schedules/active is public. Changes arrive over the WebSocket ("catalog.changed"), so an
// edit in Schedule Management shows on open pages at once. One request is shared by every
// component on the page.

const DAY_ORDER = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_NAMES = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday", Sun: "Sunday" };
const MAX_GROUPS = 3; // departments listed when their hours differ

/** ["Mon","Tue","Wed","Thu","Fri"] -> "Monday – Friday"; ["Mon","Wed"] -> "Mon, Wed". */
export function formatDays(days) {
  const idx = [...new Set(days || [])].map((d) => DAY_ORDER.indexOf(d)).filter((i) => i >= 0).sort((a, b) => a - b);
  if (!idx.length) return "";
  if (idx.length === 1) return DAY_NAMES[DAY_ORDER[idx[0]]];
  const contiguous = idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
  if (contiguous) return `${DAY_NAMES[DAY_ORDER[idx[0]]]} – ${DAY_NAMES[DAY_ORDER[idx[idx.length - 1]]]}`;
  return idx.map((i) => DAY_ORDER[i]).join(", ");
}

/** "13:30" -> "01:30 PM". */
export function clock12(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ""));
  if (!m) return "";
  const h = Number(m[1]);
  return `${String(h % 12 || 12).padStart(2, "0")}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

/**
 * A schedule -> { days, span: "08:30 AM – 05:30 PM" (opening to closing), ranges: the open periods
 * around lunch ["08:30 AM – 12:30 PM", ...], lunch: "12:30 PM – 01:30 PM" | null }.
 */
function describe(s) {
  const open = clock12(s.openingTime);
  const close = clock12(s.closingTime);
  const hasLunch = s.lunchStart && s.lunchEnd && s.lunchStart > s.openingTime && s.lunchEnd < s.closingTime;
  return {
    days: formatDays(s.workingDays),
    span: `${open} – ${close}`,
    ranges: hasLunch
      ? [`${open} – ${clock12(s.lunchStart)}`, `${clock12(s.lunchEnd)} – ${close}`]
      : [`${open} – ${close}`],
    lunch: hasLunch ? `${clock12(s.lunchStart)} – ${clock12(s.lunchEnd)}` : null,
  };
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * Which hours the public sees: the Woreda-wide schedule (all departments) in effect today, or the
 * next one to start; without one, each department's own schedule (hours that are the same are
 * shown once). Service-specific schedules are left to the booking page.
 * Returns [{ label: null | "Department name", days, ranges, lunch }].
 */
/**
 * Department-wide and Woreda-wide schedules that have not ended: those in effect today (the most
 * recently started first), then those starting soonest.
 */
function rank(schedules) {
  const now = today();
  const day = (v) => String(v || "").slice(0, 10);
  const usable = (schedules || []).filter(
    (s) => s.openingTime && s.closingTime && (s.workingDays || []).length && !s.serviceId &&
      (!s.effectiveEndDate || day(s.effectiveEndDate) >= now),
  );
  const current = usable.filter((s) => day(s.effectiveStartDate) <= now)
    .sort((a, b) => day(b.effectiveStartDate).localeCompare(day(a.effectiveStartDate)));
  const upcoming = usable.filter((s) => day(s.effectiveStartDate) > now)
    .sort((a, b) => day(a.effectiveStartDate).localeCompare(day(b.effectiveStartDate)));
  return [...current, ...upcoming];
}

/** One department's hours: its own schedule, else the Woreda-wide one; null when neither exists. */
export function hoursForDepartment(schedules, departmentId) {
  const ranked = rank(schedules);
  const s = ranked.find((x) => x.departmentId === departmentId) || ranked.find((x) => !x.departmentId);
  return s ? describe(s) : null;
}

export function summarize(schedules) {
  const ranked = rank(schedules);
  const woredaWide = ranked.find((s) => !s.departmentId);
  if (woredaWide) return [{ label: null, ...describe(woredaWide) }];

  const perDepartment = new Map();
  for (const s of ranked) if (!perDepartment.has(s.departmentId)) perDepartment.set(s.departmentId, s);
  const groups = new Map(); // same hours -> one line
  for (const s of perDepartment.values()) {
    const d = describe(s);
    const key = `${d.days}|${d.ranges.join(",")}`;
    if (groups.has(key)) groups.get(key).departments.push(s.department);
    else groups.set(key, { ...d, departments: [s.department] });
  }
  const list = [...groups.values()];
  if (list.length === 1) return [{ label: null, ...list[0] }];
  return list.slice(0, MAX_GROUPS).map((g) => ({ ...g, label: g.departments.join(", ") }));
}

// Shared by every component on the page: one request, refreshed on schedule changes.
let cache = null; // { status: "loading" | "ready" | "error", hours, schedules }
let inflight = null;
const listeners = new Set();
let unsubscribe = null;

function load() {
  if (inflight) return inflight;
  inflight = scheduleApi
    .active()
    .then(({ data }) => {
      cache = { status: "ready", hours: summarize(data), schedules: data || [] };
    })
    .catch(() => {
      cache = { status: cache?.status === "ready" ? "ready" : "error", hours: cache?.hours || [], schedules: cache?.schedules || [] };
    })
    .finally(() => {
      inflight = null;
      listeners.forEach((fn) => fn(cache));
    });
  return inflight;
}

/**
 * { status: "loading" | "ready" | "error", hours: [{ label, days, ranges, lunch }], schedules }
 * (schedules: the raw list, for hoursForDepartment).
 */
export function useWorkingHours() {
  const [state, setState] = useState(cache || { status: "loading", hours: [], schedules: [] });
  useEffect(() => {
    listeners.add(setState);
    const firstOnPage = !unsubscribe; // nobody was listening: the cached hours may be old
    if (!unsubscribe) {
      const offCatalog = subscribe("catalog.changed", () => load());
      const offReconnect = subscribe("reconnected", () => load());
      unsubscribe = () => {
        offCatalog();
        offReconnect();
      };
    }
    if (cache) setState(cache);
    if (!cache || firstOnPage) load();
    return () => {
      listeners.delete(setState);
      if (!listeners.size && unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };
  }, []);
  return state;
}
