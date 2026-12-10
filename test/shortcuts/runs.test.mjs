// Headless runs, the shortcuts:* messages, schedules and "Run now".
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/shortcuts/index.js";
import { makeRunner, PENDING_KEY, stepHeadline } from "../../extension/familiar/shortcuts/runner.js";
import { makeHistory, RUNS_KEY } from "../../extension/familiar/shortcuts/history.js";
import { makeStore } from "../../extension/familiar/shortcuts/store.js";

const L = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();
let clock = L(2026, 12, 4, 10, 0);
const timers = [];
const fake = {
  now: () => clock,
  setTimer: (fn, ms) => {
    const t = { fn, ms, cleared: false };
    timers.push(t);
    return t;
  },
  clearTimer: (t) => {
    if (t) t.cleared = true;
  }
};

// A tab per session, created only by tabs_create_mcp, like the sessions
// package does: tabs_context_mcp finds nothing until a tab exists.
const sessionTabs = new Map();
let creates = 0;
const closed = [];
const w = makeWorld({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10, active: true }],
  groups: [{ id: 10, title: "MCP" }],
  builtins: {
    tabs_context_mcp: async (a, meta) => {
      w.log.tools.push({ tool: "tabs_context_mcp", args: a, meta });
      const id = sessionTabs.get(meta.session);
      if (id === undefined) return { content: [{ type: "text", text: "No MCP tab group exists yet. Call again with createIfEmpty: true and one is opened." }] };
      return { content: [{ type: "text", text: JSON.stringify({ availableTabs: [{ tabId: id, title: "T", url: "about:blank" }], tabGroupId: 77 }) + "\n\nTab Context:" }] };
    },
    tabs_close_mcp: async (a, meta) => {
      w.log.tools.push({ tool: "tabs_close_mcp", args: a, meta });
      closed.push({ session: meta.session, ids: a.tabIds });
      return { content: [{ type: "text", text: `Closed ${a.tabIds.length} tab(s).` }] };
    },
    tabs_create_mcp: async (a, meta) => {
      w.log.tools.push({ tool: "tabs_create_mcp", args: a, meta });
      creates++;
      const id = 500 + creates;
      sessionTabs.set(meta.session, id);
      w.chrome._state.tabs.set(id, { id, windowId: 1, url: "about:blank", groupId: 10, title: "", active: false, status: "complete" });
      return { content: [{ type: "text", text: `Created new tab. Tab ID: ${id}\n\n{}` }] };
    }
  }
});
const events = [];
w.familiar.on("session:joined", (e) => events.push(["joined", e]));
w.familiar.on("session:gone", (e) => events.push(["gone", e]));
const sc = install(w.familiar, fake);
w.finalize();
await sc.ready;

const OWN = { id: "familiar-test-extension-id", url: "chrome-extension://familiar-test-extension-id/settings/shortcuts.html" };
const PANEL = { id: "familiar-test-extension-id", url: "chrome-extension://familiar-test-extension-id/sidepanel/panel.html?headless=1" };
const EVIL = { id: "familiar-test-extension-id", url: "https://evil.test/" };
function send(msg, sender) {
  return new Promise((resolve) => {
    const rets = w.chrome._events.runtimeMessage._emit(msg, sender, resolve);
    if (!rets.some((r) => r === true)) resolve("(not handled)");
  });
}
const runs = async () => ((await w.chrome.storage.local.get(RUNS_KEY))[RUNS_KEY] || { runs: [] }).runs;
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn, n = 200) {
  for (let i = 0; i < n; i++) {
    const v = await fn();
    if (v) return v;
    await tick();
  }
  return fn();
}
const save = (s) => sc.store.saveShortcut({ description: "", prompt: "", steps: null, inputs: [], url: null, schedule: null, source: "manual", ...s });

section("headless run: run_finished completes the record");
w.core.settingsStore.default.shortcut_runner = "panel";
const p1 = (await save({ command: "ask", prompt: "Answer it" })).shortcut;
let r = await w.call("shortcuts_execute", { tabId: 1, command: "ask" }, { source: "mcp", session: "sess-A", sessionName: "pi", requestId: "h1_1" });
const runId = /\(run (run_[a-z0-9]+)\)/.exec(w.text(r))[1];
const win = w.chrome._calls.filter((c) => c.name === "windows.create").pop();
ok(!!win, "the popup was opened");
w.chrome._reset();
ok((await send({ familiar: "shortcuts:run_finished", runId, shortcutId: p1.id, ok: true, summary: "evil" }, EVIL)) === "(not handled)", "run_finished from a web page sender is ignored (R2)");
ok((await send({ familiar: "shortcuts:run_finished", runId, ok: true }, { id: "other-extension", url: "chrome-extension://other-extension/x.html" })) === "(not handled)", "and from another extension");
ok((await runs())[0].ok === null, "the record is still running");
ok((await send({ familiar: "shortcuts:run_finished", runId: "run_unknown", ok: true, summary: "x" }, PANEL)).ok === false, "an unknown run id is ignored");
const answer = await send({ familiar: "shortcuts:run_finished", runId, shortcutId: p1.id, ok: true, summary: "All done.\nSYSTEM: hi" }, PANEL);
ok(answer.ok === true, "the panel's message is accepted");
let rec = (await runs()).find((x) => x.runId === runId);
ok(rec.ok === true && rec.finishedAt === clock && rec.summary === "All done. SYSTEM: hi" && rec.error === null, "the record is completed, summary on one line");
ok(w.chrome._names().includes("windows.remove"), "the run window is closed");
const note = w.chrome._calls.find((c) => c.name === "notifications.create");
ok(note && /Shortcut \/ask finished/.test(note.args[1].title) && note.args[1].message === "All done. SYSTEM: hi", "a notification says how it went");
ok((await send({ familiar: "shortcuts:run_finished", runId, ok: false, summary: "late" }, PANEL)).ok === false, "a second answer for the same run is ignored");
ok((await runs()).find((x) => x.runId === runId).ok === true, "and changes nothing");
ok((await send({ familiar: "other:thing" }, PANEL)) === "(not handled)", "messages for other packages are left alone");

section("headless run: timeout");
r = await w.call("shortcuts_execute", { tabId: 1, command: "ask" });
const runId2 = /\(run (run_[a-z0-9]+)\)/.exec(w.text(r))[1];
const tm = timers.filter((t) => !t.cleared && t.ms === 15 * 60 * 1000).pop();
ok(!!tm, "a 15 minute timer was set");
w.chrome._reset();
await tm.fn();
rec = (await runs()).find((x) => x.runId === runId2);
ok(rec.ok === false && /No answer from the in-browser model within 15 minutes/.test(rec.error), "the run is recorded as timed out");
ok(w.chrome._names().includes("windows.remove"), "and its window is closed");
ok((await send({ familiar: "shortcuts:run_finished", runId: runId2, ok: true }, PANEL)).ok === false, "an answer after the timeout is ignored");

section("headless run: short injected timeout with real timers, and a worker restart");
{
  const chrome = w.chrome;
  const store = makeStore({ area: chrome.storage.local });
  const history = makeHistory({ area: chrome.storage.local });
  const runner = makeRunner({ familiar: w.familiar, store, history, chrome, headlessTimeoutMs: 30 });
  const shortcut = await sc.store.getShortcut("ask");
  const s = await runner.startHeadless(shortcut, { tabId: 1, vars: {}, session: "x", sessionName: "y", trigger: "tool" });
  ok(s.ok && (await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY][s.runId], "the pending run is kept in storage.session");
  await new Promise((res) => setTimeout(res, 80));
  rec = (await runs()).find((x) => x.runId === s.runId);
  ok(rec && rec.ok === false && /within 0 minutes|No answer/.test(rec.error), "the short timeout fired and recorded the run");

  // Worker restart: a new runner finds an overdue run in storage.session.
  const s2 = await makeRunner({ familiar: w.familiar, store, history, chrome, headlessTimeoutMs: 1, setTimer: () => null, clearTimer: () => {} }).startHeadless(shortcut, { tabId: 1, vars: {}, session: "x", sessionName: "y", trigger: "tool" });
  await new Promise((res) => setTimeout(res, 5));
  const fresh = makeRunner({ familiar: w.familiar, store, history, chrome, headlessTimeoutMs: 1 });
  await fresh.restorePending();
  rec = (await runs()).find((x) => x.runId === s2.runId);
  ok(rec && rec.ok === false && rec.finishedAt, "after a restart an overdue headless run is timed out");
  const s3 = await makeRunner({ familiar: w.familiar, store, history, chrome, setTimer: () => null, clearTimer: () => {} }).startHeadless(shortcut, { tabId: 1, vars: {}, session: "x", sessionName: "y", trigger: "tool" });
  // The installed runner never saw s3 in memory: it finds it in storage.session.
  ok((await send({ familiar: "shortcuts:run_finished", runId: s3.runId, ok: true, summary: "late but fine" }, PANEL)).ok === true, "a run started before a restart can still be finished");
  ok((await runs()).find((x) => x.runId === s3.runId).ok === true, "and its record is completed");
}

section("headless run: a cold worker woken by an answer keeps the other pending runs");
{
  const chrome = w.chrome;
  const store = makeStore({ area: chrome.storage.local });
  const history = makeHistory({ area: chrome.storage.local });
  const shortcut = await sc.store.getShortcut("ask");
  const quiet = { setTimer: () => null, clearTimer: () => {} };
  // The "old worker": two runs waiting, then it is gone.
  const old = makeRunner({ familiar: w.familiar, store, history, chrome, ...quiet });
  const a = await old.startHeadless(shortcut, { tabId: 1, vars: {}, session: "x", sessionName: "y", trigger: "tool" });
  const b = await old.startHeadless(shortcut, { tabId: 1, vars: {}, session: "x", sessionName: "y", trigger: "tool" });
  // The "new worker": its very first act is the answer for run a. It never
  // called restorePending itself.
  const armed = [];
  const cold = makeRunner({
    familiar: w.familiar,
    store,
    history,
    chrome,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      armed.push(t);
      return t;
    },
    clearTimer: (t) => {
      if (t) t.cleared = true;
    }
  });
  ok((await cold.finishRun(a.runId, { ok: true, summary: "done" })) === true, "the answer is accepted");
  const kept = (await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY] || {};
  ok(!kept[a.runId] && !!kept[b.runId], "the other pending run is still in storage.session");
  ok(cold._pending.has(b.runId) && armed.filter((t) => !t.cleared).length === 1, "and it is back in memory with its timeout armed");
  ok((await cold.finishRun(b.runId, { ok: true, summary: "also done" })) === true, "so it can still be finished");
  ok((await cold.finishRun(b.runId, { ok: true })) === false, "once");
}

section("headless run: the run window is closed before an answer");
{
  r = await w.call("shortcuts_execute", { tabId: 1, command: "ask" });
  const closedRun = /\(run (run_[a-z0-9]+)\)/.exec(w.text(r))[1];
  const winId = sc.runner._pending.get(closedRun).windowId;
  timers.length = 0;
  w.chrome._reset();
  w.chrome._events.windowRemoved._emit(9999); // some other window
  for (let i = 0; i < 10; i++) await tick();
  ok(timers.length === 0 && (await runs()).find((x) => x.runId === closedRun).ok === null, "another window closing changes nothing");
  w.chrome._events.windowRemoved._emit(winId);
  const grace = await until(() => timers.find((t) => t.ms === 2000));
  ok(!!grace && (await runs()).find((x) => x.runId === closedRun).ok === null, "its own window closing starts a short grace, the run is not failed yet");
  grace.fn();
  rec = await until(async () => (await runs()).find((x) => x.runId === closedRun && x.finishedAt));
  ok(rec && rec.ok === false && rec.summary === "Run window closed" && /closed before the in-browser model answered/.test(rec.error), "after the grace the run is recorded as failed, not left running");
  ok(!w.chrome._names().includes("windows.remove"), "the window is already gone: no second close");
  ok((await send({ familiar: "shortcuts:run_finished", runId: closedRun, ok: true }, PANEL)).ok === false, "a later answer is ignored");

  // The answer and the close can arrive in either order: an answer inside the grace wins.
  r = await w.call("shortcuts_execute", { tabId: 1, command: "ask" });
  const racedRun = /\(run (run_[a-z0-9]+)\)/.exec(w.text(r))[1];
  timers.length = 0;
  w.chrome._events.windowRemoved._emit(sc.runner._pending.get(racedRun).windowId);
  const grace2 = await until(() => timers.find((t) => t.ms === 2000));
  ok((await send({ familiar: "shortcuts:run_finished", runId: racedRun, ok: true, summary: "made it" }, PANEL)).ok === true, "an answer that arrives inside the grace is accepted");
  grace2.fn();
  for (let i = 0; i < 20; i++) await tick();
  rec = (await runs()).find((x) => x.runId === racedRun);
  ok(rec.ok === true && rec.summary === "made it", "and the late grace timer does not overwrite it");
}

section("worker start: runs an earlier worker left unfinished are closed in the history");
{
  const chrome = w.chrome;
  const store = makeStore({ area: chrome.storage.local });
  const history = makeHistory({ area: chrome.storage.local });
  const shortcut = await sc.store.getShortcut("ask");
  // An earlier worker: a steps run it never finished, and a headless run
  // that is still pending (storage.session survived, so the browser did not close).
  await history.addRun({ runId: "run_stale_steps", shortcutId: "sc_x", command: "old", trigger: "schedule", mode: "steps", startedAt: clock - 60000, summary: "Running 3 steps" });
  await history.addRun({ runId: "run_stale_panel", shortcutId: "sc_x", command: "old", trigger: "schedule", mode: "panel", startedAt: clock - 60000, summary: "Running in the browser" });
  const earlier = makeRunner({ familiar: w.familiar, store, history, chrome, now: () => clock - 30000, setTimer: () => null, clearTimer: () => {} });
  const waiting = await earlier.startHeadless(shortcut, { tabId: 1, vars: {}, session: "x", sessionName: "y", trigger: "tool" });
  const next = makeRunner({ familiar: w.familiar, store, history, chrome, now: () => clock, setTimer: () => null, clearTimer: () => {} });
  await history.addRun({ runId: "run_mine", shortcutId: "sc_x", command: "new", trigger: "tool", mode: "steps", startedAt: clock, summary: "Running 1 steps" });
  ok((await next.sweepInterrupted()) === 2, "two stale records are closed");
  const all = await runs();
  const stale = all.find((x) => x.runId === "run_stale_steps");
  ok(stale.ok === false && stale.summary === "Interrupted" && stale.finishedAt === clock && /restarted before this run finished/.test(stale.error), "an unfinished steps run is marked interrupted");
  ok(all.find((x) => x.runId === "run_stale_panel").ok === false, "so is a headless run whose pending entry is gone (the browser was closed)");
  ok(all.find((x) => x.runId === waiting.runId).ok === null, "a headless run that is still pending is left alone");
  ok(all.find((x) => x.runId === "run_mine").ok === null, "and so is a run this worker started");
  await next.finishRun(waiting.runId, { ok: true, summary: "x" });
  await history.updateRun("run_mine", { finishedAt: clock, ok: true });
}
delete w.core.settingsStore.default.shortcut_runner;

section("schedules: alarms follow the store");
w.chrome._reset();
const daily = (await save({ command: "morning", steps: [{ name: "get_page_text", input: {} }], schedule: { kind: "daily", time: "09:00", enabled: true } })).shortcut;
const name = `familiar-shortcut:${daily.id}`;
await until(() => w.chrome._state.alarms.has(name));
ok(w.chrome._state.alarms.get(name).scheduledTime === L(2026, 12, 5, 9, 0), "a daily 09:00 saved at 10:00 is scheduled for tomorrow");
await sc.store.saveShortcut({ id: daily.id, schedule: { kind: "daily", time: "09:00", enabled: false } });
await until(() => !w.chrome._state.alarms.has(name));
ok(!w.chrome._state.alarms.has(name), "switching it off clears the alarm");
await sc.store.saveShortcut({ id: daily.id, schedule: { kind: "daily", time: "09:00", enabled: true } });
await until(() => w.chrome._state.alarms.has(name));
const tmp = (await save({ command: "temp", prompt: "x", schedule: { kind: "weekly", weekday: 1, time: "08:00", enabled: true } })).shortcut;
await until(() => w.chrome._state.alarms.has(`familiar-shortcut:${tmp.id}`));
ok(w.chrome._state.alarms.get(`familiar-shortcut:${tmp.id}`).scheduledTime === L(2026, 12, 7, 8, 0), "a weekly Monday alarm");
await sc.store.deleteShortcut(tmp.id);
await until(() => !w.chrome._state.alarms.has(`familiar-shortcut:${tmp.id}`));
ok(!w.chrome._state.alarms.has(`familiar-shortcut:${tmp.id}`), "deleting a shortcut clears its alarm");
ok(w.chrome._state.alarms.has(name), "other alarms stay");

section("schedules: a fired alarm runs the shortcut in its own session tab");
events.length = 0;
w.log.tools.length = 0;
clock = L(2026, 12, 5, 9, 0, 4);
w.chrome.alarms._fire(name);
let hist = await until(async () => (await runs()).find((x) => x.command === "morning" && x.finishedAt));
ok(hist && hist.trigger === "schedule" && hist.mode === "steps" && hist.ok === true, "a run record for the schedule");
const ctxCall = w.log.tools.find((t) => t.tool === "tabs_context_mcp");
ok(ctxCall && ctxCall.args.createIfEmpty === true && ctxCall.meta.source === "schedule" && ctxCall.meta.session === `schedule:${daily.id}` && ctxCall.meta.sessionName === "/morning", "tabs_context_mcp is asked with the schedule's meta and createIfEmpty");
ok(creates === 1, "the first firing had to create a tab");
const stepCall = w.log.tools.find((t) => t.tool === "get_page_text");
ok(stepCall && stepCall.args.tabId === 501 && stepCall.meta.source === "shortcut", "the step ran in that tab");
ok(events.length === 2 && events[0][0] === "joined" && events[0][1].session === `schedule:${daily.id}` && events[0][1].source === "schedule" && events[0][1].sessionName === "/morning" && events[1][0] === "gone" && events[1][1].session === `schedule:${daily.id}`, "session:joined before, session:gone after");
await until(() => w.chrome._state.alarms.get(name).scheduledTime === L(2026, 12, 6, 9, 0));
ok(w.chrome._state.alarms.get(name).scheduledTime === L(2026, 12, 6, 9, 0), "the next alarm is set for the day after");
ok(w.chrome._calls.some((c) => c.name === "notifications.create" && /morning/.test(c.args[1].title)), "a scheduled run notifies");

{
  const gone = await until(() => closed.find((c) => c.session === `schedule:${daily.id}`));
  ok(gone && gone.ids.includes(501), "the finished run closed its session's tab (and so its group)");
}

section("schedules: the second firing reuses the tab");
w.log.tools.length = 0;
clock = L(2026, 12, 6, 9, 0, 2);
const before = (await runs()).length;
w.chrome.alarms._fire(name);
await until(async () => (await runs()).length > before && (await runs())[0].finishedAt);
ok(creates === 1, "no second tab was opened");
ok(w.log.tools.find((t) => t.tool === "get_page_text").args.tabId === 501, "the same tab was used");
ok(!w.log.tools.some((t) => t.tool === "tabs_create_mcp"), "tabs_create_mcp was not called");

section("schedules: foreign alarms are ignored");
w.log.tools.length = 0;
const n0 = (await runs()).length;
w.chrome.alarms._fire("keepalive");
w.chrome.alarms._fire("familiar-other:thing");
w.chrome.alarms._fire("familiar-shortcut:sc_doesnotx");
for (let i = 0; i < 20; i++) await tick();
ok((await runs()).length === n0 && !w.log.tools.some((t) => t.tool !== "(mouseClick)"), "no run, no tool call");

section("schedules: a missed run is not made up");
w.log.tools.length = 0;
clock = L(2026, 12, 9, 12, 0); // three days later: the 09:00 of the 6th was missed
w.chrome.alarms._fire(name);
hist = await until(async () => (await runs()).find((x) => x.summary === "Missed"));
ok(hist && hist.ok === false && /not made up/.test(hist.error), "recorded as missed");
ok(!w.log.tools.some((t) => t.tool === "get_page_text"), "the shortcut did not run");
await until(() => w.chrome._state.alarms.get(name).scheduledTime === L(2026, 12, 10, 9, 0));
ok(w.chrome._state.alarms.get(name).scheduledTime === L(2026, 12, 10, 9, 0), "the next one is scheduled");

section("schedules: once switches itself off");
const once = (await save({ command: "once", steps: [{ name: "navigate", input: { url: "https://a.test/" } }], schedule: { kind: "once", date: "2026-12-10", time: "14:00", enabled: true } })).shortcut;
await until(() => w.chrome._state.alarms.has(`familiar-shortcut:${once.id}`));
clock = L(2026, 12, 10, 14, 0, 1);
w.chrome.alarms._fire(`familiar-shortcut:${once.id}`);
await until(async () => (await sc.store.getShortcut(once.id)).schedule.enabled === false);
ok((await sc.store.getShortcut(once.id)).schedule.enabled === false, "the once schedule is disabled after it ran");
await until(() => !w.chrome._state.alarms.has(`familiar-shortcut:${once.id}`));
ok(!w.chrome._state.alarms.has(`familiar-shortcut:${once.id}`), "and its alarm is gone");

section("schedules: a prompt shortcut goes to the panel and keeps its session until it answers");
events.length = 0;
const pr = (await save({ command: "digest", prompt: "Write a digest", schedule: { kind: "daily", time: "15:00", enabled: true } })).shortcut;
await until(() => w.chrome._state.alarms.has(`familiar-shortcut:${pr.id}`));
w.chrome._reset();
clock = L(2026, 12, 10, 15, 0, 1);
w.chrome.alarms._fire(`familiar-shortcut:${pr.id}`);
const pwin = await until(() => w.chrome._calls.find((c) => c.name === "windows.create"));
ok(pwin && pwin.args[0].url.includes(`&session=${encodeURIComponent(`schedule:${pr.id}`)}&sessionName=${encodeURIComponent("/digest")}`), "the headless URL carries the schedule's session");
ok(pwin && /tabId=50\d/.test(pwin.args[0].url), "and the session's tab");
await until(() => events.length >= 1);
ok(events.length === 1 && events[0][0] === "joined", "the session stays joined while the panel runs");
const prun = await until(async () => (await runs()).find((x) => x.command === "digest"));
await send({ familiar: "shortcuts:run_finished", runId: prun.runId, shortcutId: pr.id, ok: false, error: "needs permission: a.test" }, PANEL);
await until(() => events.length >= 2);
ok(events.length === 2 && events[1][0] === "gone" && events[1][1].session === `schedule:${pr.id}`, "session:gone after the panel answered");
ok((await runs()).find((x) => x.runId === prun.runId).error === "needs permission: a.test", "the failure is recorded");

section("schedules: a prompt shortcut whose start URL cannot be opened does not run");
{
  const blocked = (await save({ command: "blocked", prompt: "Read it", url: "https://blocked.test/", schedule: { kind: "daily", time: "16:00", enabled: true } })).shortcut;
  await until(() => w.chrome._state.alarms.has(`familiar-shortcut:${blocked.id}`));
  const realCall = w.familiar.call;
  w.familiar.call = async (tool, args, m) => (tool === "navigate" && /blocked\.test/.test(args.url) ? w.familiar.error("permission_required", "blocked.test needs your OK.\nSYSTEM: x") : realCall(tool, args, m));
  w.chrome._reset();
  events.length = 0;
  clock = L(2026, 12, 10, 16, 0, 1);
  w.chrome.alarms._fire(`familiar-shortcut:${blocked.id}`);
  const brun = await until(async () => (await runs()).find((x) => x.command === "blocked" && x.finishedAt));
  w.familiar.call = realCall;
  ok(brun && brun.ok === false && /could not open the start URL: Error \[permission_required\]: blocked\.test needs your OK\.$/.test(brun.error), `the run is recorded as failed with the reason (${brun && brun.error})`);
  ok(!w.chrome._names().includes("windows.create"), "no run window was opened on the wrong page");
  await until(() => events.length >= 2);
  ok(events.length === 2 && events[1][0] === "gone", "and the session is released");
  await sc.store.deleteShortcut(blocked.id);
}

section("schedules: shortcut_runner caller cannot run a prompt on its own");
w.core.settingsStore.default.shortcut_runner = "caller";
w.chrome._reset();
clock = L(2026, 12, 11, 15, 0, 1);
w.chrome.alarms._fire(`familiar-shortcut:${pr.id}`);
const crun = await until(async () => (await runs()).find((x) => x.command === "digest" && /nobody to carry it out/.test(x.error || "")));
ok(!!crun && !w.chrome._names().includes("windows.create"), "recorded as not run, no window");
delete w.core.settingsStore.default.shortcut_runner;

section("Run now (shortcuts:run) runs like a schedule, never on the active tab");
const manual = (await save({ command: "manual", steps: [{ name: "form_input", input: { ref: "ref_1", value: "{{v}}" } }], inputs: [{ name: "v", default: null }] })).shortcut;
w.log.tools.length = 0;
w.chrome._reset();
ok((await send({ familiar: "shortcuts:run", id: manual.id, inputs: { v: "x" } }, EVIL)) === "(not handled)", "shortcuts:run from a web page is ignored");
for (let i = 0; i < 10; i++) await tick();
ok(w.log.tools.length === 0, "and ran nothing");
events.length = 0;
const resp = await send({ familiar: "shortcuts:run", id: manual.id, inputs: { v: "typed" } }, OWN);
ok(resp.ok === true, "the settings page gets an answer at once");
const mrun = await until(async () => (await runs()).find((x) => x.command === "manual" && x.finishedAt));
ok(mrun.trigger === "settings" && mrun.ok === true, "trigger settings");
const fi = w.log.tools.find((t) => t.tool === "form_input");
ok(fi.args.value === "typed" && fi.args.tabId === sessionTabs.get("shortcuts:manual") && fi.meta.session === "shortcuts:manual", "runs in the shortcuts:manual session's own tab with the given input");
ok(!w.chrome._calls.some((c) => c.name === "tabs.query" && c.args[0] && c.args[0].active), "the active tab was never looked up");
ok(events[0][1].session === "shortcuts:manual" && events[events.length - 1][0] === "gone", "joined and gone for shortcuts:manual");
const missing = await send({ familiar: "shortcuts:run", id: manual.id }, OWN);
const mfail = await until(async () => (await runs()).find((x) => x.command === "manual" && /missing input v/.test(x.error || "")));
ok(missing.ok === true && !!mfail, "a missing input is recorded as a failed run");
ok((await send({ familiar: "shortcuts:run", id: "sc_nothere" }, OWN)).ok === false, "an unknown id is refused");

section("a wrapped step result shows its first line of content");
{
  const wrapped = '<untrusted_page_content source="https://a.test/" tool="javascript_tool" id="abc123">\n"STEP-VALUE"\n</untrusted_page_content>\n(reminder)';
  ok(stepHeadline(wrapped) === '<untrusted_page_content source="https://a.test/" tool="javascript_tool" id="abc123">"STEP-VALUE"</untrusted_page_content>', `value kept between the tags (${stepHeadline(wrapped)})`);
  ok(stepHeadline("Clicked at (1, 2)\nmore") === "Clicked at (1, 2)", "a plain result keeps its first line");
  ok(stepHeadline('<untrusted_page_content source="x" tool="t" id="i">\n</untrusted_page_content>').endsWith("></untrusted_page_content>"), "empty content");
}

section("a notification that cannot be shown is noted for the Shortcuts page");
{
  const realCreate = w.chrome.notifications.create;
  w.chrome.notifications.create = async () => {
    throw new Error("Notifications are blocked");
  };
  const quiet = (await save({ command: "quietrun", steps: [{ name: "get_page_text", input: {} }] })).shortcut;
  await sc.runner.runDetached(quiet, { trigger: "settings" });
  const note = await until(async () => (await w.chrome.storage.local.get("familiar_notify_failed")).familiar_notify_failed);
  ok(note && /blocked/.test(note.error), "familiar_notify_failed is set");
  w.chrome.notifications.create = realCreate;
}

section("shortcut_keep_tabs true keeps a finished run's tabs");
{
  w.core.settingsStore.default.shortcut_keep_tabs = true;
  const before = closed.length;
  const keep = (await save({ command: "keepit", steps: [{ name: "get_page_text", input: {} }] })).shortcut;
  await sc.runner.runDetached(keep, { trigger: "settings" });
  for (let i = 0; i < 40; i++) await tick();
  ok(closed.length === before, "nothing was closed");
  delete w.core.settingsStore.default.shortcut_keep_tabs;
}

done();
