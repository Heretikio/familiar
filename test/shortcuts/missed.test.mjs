// A scheduled run whose time came while the browser was closed: at the next
// worker start it runs if it is at most 5 minutes late, and is recorded as
// Missed otherwise. Only then is the next alarm planned. Also when the alarm
// itself is gone (an unpacked reload drops alarms): the remembered plan says
// when the run was due.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install, PLAN_KEY } from "../../extension/familiar/shortcuts/index.js";
import { RUNS_KEY } from "../../extension/familiar/shortcuts/history.js";
import { STORE_KEY } from "../../extension/familiar/shortcuts/store.js";

const L = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();
const tick = () => new Promise((r) => setImmediate(r));

/**
 * One browser start. local: what chrome.storage.local held at the end of the
 * last one; alarms: the alarms that survived ([] after an unpacked reload).
 */
async function start({ local = {}, alarms = [], at }) {
  let clock = at;
  const tools = [];
  const w = makeWorld({
    tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10, active: true }],
    groups: [{ id: 10, title: "MCP" }],
    local,
    builtins: {
      tabs_context_mcp: async () => ({ content: [{ type: "text", text: JSON.stringify({ availableTabs: [{ tabId: 1, title: "T", url: "about:blank" }], tabGroupId: 10 }) + "\n\nTab Context:" }] }),
      get_page_text: async (a) => {
        tools.push(a);
        return { content: [{ type: "text", text: "page" }] };
      }
    }
  });
  for (const a of alarms) w.chrome._state.alarms.set(a.name, { ...a });
  const sc = install(w.familiar, { now: () => clock, setTimer: () => ({}), clearTimer: () => {} });
  w.finalize();
  await sc.ready;
  for (let i = 0; i < 20; i++) await tick();
  const stored = await w.chrome.storage.local.get(null);
  const runs = ((stored[RUNS_KEY] || {}).runs || []).filter((r) => r.trigger === "schedule");
  return { w, sc, tools, runs, stored, alarm: (id) => w.chrome._state.alarms.get(`familiar-shortcut:${id}`) };
}

// First start: a daily 09:00 steps shortcut saved at 08:00 on the 5th.
const first = await start({ at: L(2026, 12, 5, 8, 0) });
const saved = (await first.sc.store.saveShortcut({ command: "morning", description: "", prompt: "", steps: [{ name: "get_page_text", input: {} }], inputs: [], url: null, schedule: { kind: "daily", time: "09:00", enabled: true }, source: "manual" })).shortcut;
for (let i = 0; i < 50 && !first.w.chrome._state.alarms.size; i++) await tick();
await first.sc.reconcile();
const id = saved.id;
const due = L(2026, 12, 5, 9, 0);
const leftover = await first.w.chrome.storage.local.get(null);
ok(first.alarm(id) && first.alarm(id).scheduledTime === due, "the alarm is set for 09:00");
ok(leftover[PLAN_KEY] && leftover[PLAN_KEY][id] === due, "the plan remembers 09:00");
const keptAlarms = Array.from(first.w.chrome._state.alarms.values());

section("closed over the planned time, back 6 minutes late: recorded as Missed");
{
  const s = await start({ local: structuredClone(leftover), alarms: keptAlarms, at: due + 6 * 60000 });
  ok(s.runs.length === 1 && s.runs[0].summary === "Missed" && s.runs[0].ok === false, `one Missed entry (${JSON.stringify(s.runs.map((r) => r.summary))})`);
  ok(s.tools.length === 0, "the shortcut did not run");
  ok(s.alarm(id) && s.alarm(id).scheduledTime === L(2026, 12, 6, 9, 0), "then the next alarm is planned for tomorrow");
  ok(s.stored[PLAN_KEY][id] === L(2026, 12, 6, 9, 0), "and remembered");
}

section("back 1 minute late (inside the 5 minute grace): it runs");
{
  const s = await start({ local: structuredClone(leftover), alarms: keptAlarms, at: due + 60000 });
  ok(s.tools.length === 1, "the steps ran once");
  ok(s.runs.length === 1 && s.runs[0].ok === true && s.runs[0].summary !== "Missed", `one run record, not Missed (${JSON.stringify(s.runs.map((r) => r.summary))})`);
  ok(s.alarm(id) && s.alarm(id).scheduledTime === L(2026, 12, 6, 9, 0), "next alarm tomorrow");
  // The browser fires the overdue alarm at start too: it must not run twice.
  s.w.chrome._events.alarm._emit({ name: `familiar-shortcut:${id}`, scheduledTime: due });
  for (let i = 0; i < 30; i++) await tick();
  ok(s.tools.length === 1, "the browser's own late firing of the same alarm does not run it again");
}

section("unpacked reload: the alarm is gone, the plan still knows");
{
  const late = await start({ local: structuredClone(leftover), alarms: [], at: due + 6 * 60000 });
  ok(late.runs.length === 1 && late.runs[0].summary === "Missed", "6 minutes late with no alarm: Missed from the remembered plan");
  ok(late.alarm(id) && late.alarm(id).scheduledTime === L(2026, 12, 6, 9, 0), "and the alarm is set again for tomorrow");
  const soon = await start({ local: structuredClone(leftover), alarms: [], at: due + 2 * 60000 });
  ok(soon.tools.length === 1 && soon.runs.length === 1 && soon.runs[0].ok === true, "2 minutes late with no alarm: it runs");
}

section("nothing due: nothing recorded");
{
  const s = await start({ local: structuredClone(leftover), alarms: keptAlarms, at: due - 60000 });
  ok(s.runs.length === 0 && s.tools.length === 0, "no run and no Missed entry before the time");
  ok(s.alarm(id).scheduledTime === due, "the alarm stays at 09:00");
}

section("a switched-off schedule is never caught up");
{
  const off = structuredClone(leftover);
  const st = off[STORE_KEY];
  const list = st.shortcuts || st;
  for (const x of Array.isArray(list) ? list : Object.values(list)) if (x && x.id === id) x.schedule.enabled = false;
  const s = await start({ local: off, alarms: keptAlarms, at: due + 6 * 60000 });
  ok(s.runs.length === 0 && s.tools.length === 0, "no Missed entry for a schedule that is off");
}

done();
