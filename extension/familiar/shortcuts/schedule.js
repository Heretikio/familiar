// Schedules: when a shortcut runs on its own.
//
// schedule = null or
//   { kind: "once" | "daily" | "weekly" | "monthly" | "yearly",
//     time: "HH:MM", weekday: 0-6, day: 1-31, month: 1-12,
//     date: "YYYY-MM-DD", enabled: boolean }
// in the browser's local time. One chrome.alarms alarm per enabled schedule,
// named familiar-shortcut:<id>. Chrome only fires alarms while it runs, so a run
// that falls in a time the browser was closed is skipped, never made up.
//
// Pure functions first (nextRun, validateSchedule, planAlarms), tested
// directly; reconcileAlarms() applies a plan to chrome.alarms.

export const ALARM_PREFIX = "familiar-shortcut:";
export const KINDS = ["once", "daily", "weekly", "monthly", "yearly"];
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const isInt = (v) => Number.isInteger(v);

export function alarmName(id) {
  return ALARM_PREFIX + id;
}

export function idFromAlarm(name) {
  return typeof name === "string" && name.startsWith(ALARM_PREFIX) ? name.slice(ALARM_PREFIX.length) : null;
}

function parseTime(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || ""));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return { h, min };
}

function parseDate(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ""));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo - 1)) return null;
  return { y, mo: mo - 1, d };
}

/** Days in a month (month is 0-11). */
export function daysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate();
}

/** Pure. A list of problems; empty means the schedule is usable. */
export function validateSchedule(s) {
  if (s === null || s === undefined) return [];
  if (typeof s !== "object" || Array.isArray(s)) return ["must be an object or null."];
  const problems = [];
  if (!KINDS.includes(s.kind)) problems.push(`kind must be one of ${KINDS.join(", ")}.`);
  if (!parseTime(s.time)) problems.push('time must be "HH:MM" (24-hour).');
  if (typeof s.enabled !== "boolean") problems.push("enabled must be true or false.");
  if (s.kind === "weekly" && !(isInt(s.weekday) && s.weekday >= 0 && s.weekday <= 6)) problems.push("weekday must be 0 (Sunday) to 6 (Saturday).");
  if ((s.kind === "monthly" || s.kind === "yearly") && !(isInt(s.day) && s.day >= 1 && s.day <= 31)) problems.push("day must be 1 to 31.");
  if (s.kind === "yearly" && !(isInt(s.month) && s.month >= 1 && s.month <= 12)) problems.push("month must be 1 to 12.");
  if (s.kind === "once" && !parseDate(s.date)) problems.push('date must be a real date "YYYY-MM-DD".');
  return problems;
}

// A local date at h:min with the day clamped to the month's last day, so
// "the 31st" runs on the 30th in April and on the 28th or 29th in February.
function at(year, month, day, t) {
  const y = year + Math.floor(month / 12);
  const m = ((month % 12) + 12) % 12;
  const d = Math.min(day, daysInMonth(y, m));
  return new Date(y, m, d, t.h, t.min, 0, 0).getTime();
}

/**
 * Pure. The next time (epoch ms, strictly after `now`) the schedule runs, or
 * null when it never runs again (disabled, invalid, or a once in the past).
 */
export function nextRun(schedule, now = Date.now()) {
  if (!schedule || schedule.enabled === false) return null;
  if (validateSchedule({ enabled: true, ...schedule }).length) return null;
  const t = parseTime(schedule.time);
  const n = new Date(now);
  const Y = n.getFullYear();
  const M = n.getMonth();
  const D = n.getDate();
  switch (schedule.kind) {
    case "once": {
      const d = parseDate(schedule.date);
      const when = new Date(d.y, d.mo, d.d, t.h, t.min, 0, 0).getTime();
      return when > now ? when : null;
    }
    case "daily": {
      for (let k = 0; k <= 2; k++) {
        const when = new Date(Y, M, D + k, t.h, t.min, 0, 0).getTime();
        if (when > now) return when;
      }
      return null;
    }
    case "weekly": {
      const ahead = (schedule.weekday - n.getDay() + 7) % 7;
      for (const k of [ahead, ahead + 7]) {
        const when = new Date(Y, M, D + k, t.h, t.min, 0, 0).getTime();
        if (when > now) return when;
      }
      return null;
    }
    case "monthly": {
      for (let k = 0; k <= 2; k++) {
        const when = at(Y, M + k, schedule.day, t);
        if (when > now) return when;
      }
      return null;
    }
    case "yearly": {
      for (let k = 0; k <= 2; k++) {
        const when = at(Y + k, schedule.month - 1, schedule.day, t);
        if (when > now) return when;
      }
      return null;
    }
    default:
      return null;
  }
}

/** A short human description, for the settings page. */
export function describeSchedule(s) {
  if (!s) return "No schedule";
  const off = s.enabled ? "" : " (off)";
  switch (s.kind) {
    case "once":
      return `Once on ${s.date} at ${s.time}${off}`;
    case "daily":
      return `Every day at ${s.time}${off}`;
    case "weekly":
      return `Every ${WEEKDAYS[s.weekday] || "?"} at ${s.time}${off}`;
    case "monthly":
      return `Every month on day ${s.day} at ${s.time}${off}`;
    case "yearly":
      return `Every year on ${s.month}/${s.day} at ${s.time}${off}`;
    default:
      return "Invalid schedule";
  }
}

/**
 * Pure. Compare the alarms that exist with the shortcuts in the store.
 * Returns { create: [{ name, when }], clear: [name] }. Alarm names without
 * our prefix (the worker's keepalive, other packages) are never touched.
 */
export function planAlarms(shortcuts, existing, now = Date.now()) {
  const want = new Map();
  for (const sc of shortcuts || []) {
    if (!sc || !sc.schedule || !sc.schedule.enabled) continue;
    const when = nextRun(sc.schedule, now);
    if (when !== null) want.set(alarmName(sc.id), when);
  }
  const have = new Map();
  for (const a of existing || []) {
    if (a && idFromAlarm(a.name) !== null) have.set(a.name, a.scheduledTime);
  }
  const create = [];
  const clear = [];
  for (const [name, when] of want) {
    if (have.get(name) !== when) create.push({ name, when });
  }
  for (const name of have.keys()) {
    if (!want.has(name)) clear.push(name);
  }
  return { create, clear };
}

/** Apply planAlarms to chrome.alarms. Returns the plan it applied. */
export async function reconcileAlarms(alarmsApi, shortcuts, now = Date.now()) {
  let existing = [];
  try {
    existing = (await alarmsApi.getAll()) || [];
  } catch {}
  const plan = planAlarms(shortcuts, existing, now);
  for (const name of plan.clear) {
    try {
      await alarmsApi.clear(name);
    } catch {}
  }
  for (const { name, when } of plan.create) {
    try {
      await alarmsApi.create(name, { when });
    } catch {}
  }
  return plan;
}
