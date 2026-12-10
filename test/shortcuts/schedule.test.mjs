// nextRun (pure, local time) and the alarm plan.
import { ok, section, done } from "../_harness.mjs";
import { nextRun, validateSchedule, planAlarms, alarmName, idFromAlarm, describeSchedule } from "../../extension/familiar/shortcuts/schedule.js";

const L = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();
const fmt = (t) => (t === null ? "null" : new Date(t).toString().slice(0, 24));
const same = (got, want, label) => ok(got === want, `${label} (got ${fmt(got)}, want ${fmt(want)})`);

section("daily");
same(nextRun({ kind: "daily", time: "09:00", enabled: true }, L(2026, 3, 10, 8, 0)), L(2026, 3, 10, 9, 0), "later today");
same(nextRun({ kind: "daily", time: "09:00", enabled: true }, L(2026, 3, 10, 10, 0)), L(2026, 3, 11, 9, 0), "a past time today runs tomorrow");
same(nextRun({ kind: "daily", time: "09:00", enabled: true }, L(2026, 3, 10, 9, 0)), L(2026, 3, 11, 9, 0), "exactly now is not 'next'");
same(nextRun({ kind: "daily", time: "00:00", enabled: true }, L(2026, 3, 10, 23, 59, 30)), L(2026, 3, 11, 0, 0), "midnight just before it");
same(nextRun({ kind: "daily", time: "00:00", enabled: true }, L(2026, 3, 11, 0, 0, 0)), L(2026, 3, 12, 0, 0), "midnight at midnight runs the next day");
same(nextRun({ kind: "daily", time: "23:30", enabled: true }, L(2026, 12, 31, 23, 45)), L(2027, 1, 1, 23, 30), "year wrap");
same(nextRun({ kind: "daily", time: "09:00", enabled: false }, L(2026, 3, 10, 8, 0)), null, "disabled is null");

section("weekly");
// 2026-12-04 is a Friday (5).
ok(new Date(2026, 11, 4).getDay() === 5, "fixture: 2026-12-04 is a Friday");
same(nextRun({ kind: "weekly", weekday: 1, time: "07:15", enabled: true }, L(2026, 12, 4, 12, 0)), L(2026, 12, 7, 7, 15), "Friday to next Monday");
same(nextRun({ kind: "weekly", weekday: 5, time: "07:15", enabled: true }, L(2026, 12, 4, 12, 0)), L(2026, 12, 11, 7, 15), "same weekday, time passed: one week on");
same(nextRun({ kind: "weekly", weekday: 5, time: "13:00", enabled: true }, L(2026, 12, 4, 12, 0)), L(2026, 12, 4, 13, 0), "same weekday, later today");
same(nextRun({ kind: "weekly", weekday: 0, time: "10:00", enabled: true }, L(2026, 12, 27, 11, 0)), L(2027, 1, 3, 10, 0), "week wrap across the new year");

section("monthly");
same(nextRun({ kind: "monthly", day: 31, time: "08:00", enabled: true }, L(2026, 4, 2, 0, 0)), L(2026, 4, 30, 8, 0), "day 31 in April runs on the 30th");
same(nextRun({ kind: "monthly", day: 31, time: "08:00", enabled: true }, L(2026, 2, 1, 0, 0)), L(2026, 2, 28, 8, 0), "day 31 in February 2026 runs on the 28th");
same(nextRun({ kind: "monthly", day: 30, time: "08:00", enabled: true }, L(2028, 2, 1, 0, 0)), L(2028, 2, 29, 8, 0), "day 30 in February of a leap year runs on the 29th");
same(nextRun({ kind: "monthly", day: 15, time: "08:00", enabled: true }, L(2026, 12, 20, 0, 0)), L(2027, 1, 15, 8, 0), "past this month: next month, across the year");
same(nextRun({ kind: "monthly", day: 31, time: "08:00", enabled: true }, L(2026, 1, 31, 9, 0)), L(2026, 2, 28, 8, 0), "after Jan 31 the next is Feb 28");

section("yearly and leap day");
same(nextRun({ kind: "yearly", month: 2, day: 29, time: "12:00", enabled: true }, L(2027, 1, 1)), L(2027, 2, 28, 12, 0), "Feb 29 in a common year runs on Feb 28");
same(nextRun({ kind: "yearly", month: 2, day: 29, time: "12:00", enabled: true }, L(2028, 1, 1)), L(2028, 2, 29, 12, 0), "Feb 29 in a leap year runs on Feb 29");
same(nextRun({ kind: "yearly", month: 12, day: 4, time: "06:00", enabled: true }, L(2026, 12, 4, 7, 0)), L(2027, 12, 4, 6, 0), "this year's passed: next year");

section("once");
same(nextRun({ kind: "once", date: "2026-12-24", time: "18:00", enabled: true }, L(2026, 12, 4)), L(2026, 12, 24, 18, 0), "a future once");
same(nextRun({ kind: "once", date: "2026-12-01", time: "18:00", enabled: true }, L(2026, 12, 4)), null, "a once in the past is null");
same(nextRun({ kind: "once", date: "2026-02-30", time: "18:00", enabled: true }, L(2026, 1, 1)), null, "an impossible date is null");

section("validateSchedule");
ok(validateSchedule(null).length === 0, "null is fine");
ok(validateSchedule({ kind: "hourly", time: "09:00", enabled: true }).length > 0, "unknown kind");
ok(validateSchedule({ kind: "weekly", time: "09:00", enabled: true }).some((p) => /weekday/.test(p)), "weekly needs a weekday");
ok(validateSchedule({ kind: "yearly", day: 3, time: "09:00", enabled: true }).some((p) => /month/.test(p)), "yearly needs a month");
ok(validateSchedule({ kind: "daily", time: "9am", enabled: true }).some((p) => /HH:MM/.test(p)), "time format");
ok(validateSchedule({ kind: "daily", time: "09:00", enabled: "yes" }).some((p) => /enabled/.test(p)), "enabled must be a boolean");
ok(/Every Monday at 07:15/.test(describeSchedule({ kind: "weekly", weekday: 1, time: "07:15", enabled: true })), "describeSchedule");

section("planAlarms");
const now = L(2026, 12, 4, 12, 0);
const scs = [
  { id: "sc_aaaaaaaa", schedule: { kind: "daily", time: "09:00", enabled: true } },
  { id: "sc_bbbbbbbb", schedule: { kind: "daily", time: "09:00", enabled: false } },
  { id: "sc_cccccccc", schedule: null },
  { id: "sc_dddddddd", schedule: { kind: "once", date: "2026-01-01", time: "09:00", enabled: true } }
];
const plan = planAlarms(scs, [{ name: "keepalive", scheduledTime: 1 }, { name: alarmName("sc_bbbbbbbb"), scheduledTime: 5 }, { name: "other-package", scheduledTime: 1 }], now);
ok(plan.create.length === 1 && plan.create[0].name === "familiar-shortcut:sc_aaaaaaaa" && plan.create[0].when === L(2026, 12, 5, 9, 0), "an enabled daily gets an alarm for tomorrow");
ok(plan.clear.length === 1 && plan.clear[0] === "familiar-shortcut:sc_bbbbbbbb", "a disabled one's alarm is cleared");
ok(!plan.clear.includes("keepalive") && !plan.clear.includes("other-package"), "foreign alarms are never touched");
const plan2 = planAlarms(scs, [{ name: "familiar-shortcut:sc_aaaaaaaa", scheduledTime: L(2026, 12, 5, 9, 0) }], now);
ok(plan2.create.length === 0 && plan2.clear.length === 0, "an alarm already right is left alone");
ok(idFromAlarm("familiar-shortcut:sc_x") === "sc_x" && idFromAlarm("keepalive") === null, "idFromAlarm");

done();
