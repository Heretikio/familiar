// Running shortcuts.
//
// Three ways a shortcut is carried out:
//   steps   a fixed list of tool calls, run here in the worker through
//           familiar.call (so every wrapper, permission check and tab check
//           applies to each step). No model at all.
//   caller  a prompt handed back to the agent that called shortcuts_execute.
//   panel   a prompt run by the in-browser model in a small headless popup
//           (sidepanel/panel.html?...&headless=1), which answers with a
//           shortcuts:run_finished message.
//
// Schedules and the settings page's "Run now" go through runDetached(): they
// find a tab for their own session (reusing it on the next run), then run the
// shortcut like a tool call would.

import { closeWindow } from "../close-tabs.js";
import { oneLine, newRunId, SUMMARY_MAX, NOTIFY_FAILED_KEY } from "./history.js";

export const HARD_STOP_MS = 170000;
export const HEADLESS_TIMEOUT_MS = 15 * 60 * 1000;
export const PENDING_KEY = "familiar_shortcut_pending_v1";
// A run window that closes may have sent its answer a moment earlier on
// another channel: wait this long for it before recording "window closed".
export const CLOSE_GRACE_MS = 2000;

// Tools that do not act on one tab: a step for them never gets the call's
// tabId filled in (for set_config that would quietly make a per-tab setting).
export const TABLESS_TOOLS = new Set([
  "tabs_context_mcp",
  "tabs_create_mcp",
  "switch_browser",
  "list_connected_browsers",
  "select_browser",
  "get_config",
  "set_config",
  "debug",
  "update_plan",
  "shortcuts_list",
  "shortcuts_save",
  "shortcuts_delete",
  "debug_timings"
]);

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * Pure. Replace {{name}} placeholders in every string inside `value` (a parsed
 * step input), value by value: the text is never spliced into JSON. A string
 * that is exactly "{{tabId}}" becomes the number itself, because tools take
 * tabId as a number. Unknown placeholders are left as written.
 */
export function substitute(value, vars, tabId) {
  if (typeof value === "string") {
    if (/^\{\{\s*tabId\s*\}\}$/.test(value) && tabId !== undefined && tabId !== null) return tabId;
    return value.replace(PLACEHOLDER, (all, name) => {
      if (name === "tabId") return tabId === undefined || tabId === null ? all : String(tabId);
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : all;
    });
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars, tabId));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // A parsed step input can carry an own "__proto__" key; assigning it
      // would swap the prototype of the arguments a tool receives.
      if (k === "__proto__") continue;
      out[k] = substitute(v, vars, tabId);
    }
    return out;
  }
  return value;
}

/**
 * Pure. Values for the shortcut's declared inputs: what the caller gave, else
 * the default. Returns { ok: true, values } or { ok: false, missing: [input] }.
 * Values the caller gave for undeclared names are passed on too.
 */
export function resolveInputs(shortcut, given) {
  const values = {};
  const g = given && typeof given === "object" ? given : {};
  for (const [k, v] of Object.entries(g)) if (v !== undefined && v !== null) values[k] = String(v);
  const missing = [];
  for (const inp of shortcut.inputs || []) {
    if (Object.prototype.hasOwnProperty.call(values, inp.name)) continue;
    if (inp.default !== null && inp.default !== undefined) values[inp.name] = String(inp.default);
    else missing.push(inp);
  }
  return missing.length ? { ok: false, missing, values } : { ok: true, values };
}

/** The steps to run: a navigate to the start URL first when one is set. */
export function plannedSteps(shortcut) {
  const steps = Array.isArray(shortcut.steps) ? shortcut.steps.slice() : [];
  if (shortcut.url) steps.unshift({ name: "navigate", input: { url: shortcut.url } });
  return steps;
}

/**
 * Check every step before running any, so a bad step never leaves the page
 * half done. Returns null or { index, message }.
 */
export function checkSteps(familiar, steps) {
  for (let i = 0; i < steps.length; i++) {
    const name = steps[i] && steps[i].name;
    if (typeof name !== "string" || !name) return { index: i, message: `Step ${i + 1} has no tool name.` };
    if (familiar.isComposite(name) || name === "shortcuts_execute" || name === "browser_batch") {
      return { index: i, message: `Step ${i + 1} names ${name}, which runs other tools. A shortcut step must be a single tool.` };
    }
    if (!familiar.hasTool(name)) return { index: i, message: `Step ${i + 1} names ${name}, which is not a tool this extension has.` };
  }
  return null;
}

function restDidNotRun(from, n, verb = "did") {
  if (from > n) return "";
  if (from === n) return ` Step ${n} ${verb === "did" ? "did NOT run" : "was NOT run"}.`;
  return ` Steps ${from} to ${n} ${verb === "did" ? "did NOT run" : "were NOT run"}.`;
}

function firstLine(text) {
  return String(text || "").split("\n", 1)[0];
}

const WRAP_OPEN = /^<untrusted_page_content [^>]*>$/;
const WRAP_CLOSE = "</untrusted_page_content>";

/**
 * The line a run report shows for a step. Page output (javascript_tool, the
 * readers) arrives inside an untrusted-content wrapper whose first line is
 * only the opening tag; then the first line of the content is shown too,
 * still between the tags, so the report says what the step returned.
 */
export function stepHeadline(text) {
  const lines = String(text || "").split("\n");
  if (!WRAP_OPEN.test(lines[0]) || lines.length < 2) return lines[0];
  const inner = lines[1] === WRAP_CLOSE ? "" : lines[1];
  return `${lines[0]}${inner.length > 160 ? inner.slice(0, 157) + "..." : inner}${WRAP_CLOSE}`;
}

/**
 * Run steps in order. deps: { familiar, now, setTimer, clearTimer }.
 * Returns { content, isError, ran, n, ok, summary }.
 */
export async function runSteps({
  familiar,
  steps,
  tabId,
  vars = {},
  meta = {},
  budgetMs = 100000,
  hardStopMs = HARD_STOP_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (h) => clearTimeout(h)
}) {
  const n = steps.length;
  const lines = [];
  let lastImages = [];
  let cancelled = false;
  const unsubscribe =
    meta && meta.requestId
      ? familiar.on("tool:cancel", (ev) => {
          if (ev && ev.requestId === meta.requestId) cancelled = true;
        })
      : () => {};
  const start = now();
  const deadline = start + hardStopMs;
  let closing = "";
  let ok = true;
  let ran = 0;
  const TIMEOUT = Symbol("timeout");

  try {
    for (let i = 0; i < n; i++) {
      if (cancelled) {
        closing = `Cancelled by the client after ${i} of ${n} steps.${restDidNotRun(i + 1, n)}`;
        ok = false;
        break;
      }
      if (i > 0 && now() - start >= budgetMs) {
        closing = `Stopped: the step time budget of ${Math.round(budgetMs / 1000)} s was used up after ${i} of ${n} steps.${restDidNotRun(i + 1, n)}`;
        ok = false;
        break;
      }
      const step = steps[i];
      let input = substitute(step.input && typeof step.input === "object" ? step.input : {}, vars, tabId);
      if (
        input.tabId === undefined &&
        input.tabIds === undefined &&
        tabId !== undefined &&
        tabId !== null &&
        !TABLESS_TOOLS.has(step.name)
      ) {
        input = { ...input, tabId };
      }
      const left = deadline - now();
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimer(() => resolve(TIMEOUT), Math.max(0, left));
      });
      const result = await Promise.race([
        familiar.call(step.name, input, { ...meta, source: "shortcut", parent: "shortcuts_execute" }),
        timeout
      ]);
      clearTimer(timer);
      if (result === TIMEOUT) {
        lines.push(`[${i + 1}/${n}] ${step.name}: (no answer)`);
        closing =
          `Stopped: step ${i + 1} of ${n} is still running after ${Math.round(hardStopMs / 1000)} s, its result is unknown. ` +
          `Check the page before repeating it.${restDidNotRun(i + 2, n, "were")}`;
        ok = false;
        ran = i + 1;
        lastImages = [];
        break;
      }
      ran = i + 1;
      const head = oneLine(stepHeadline(familiar.firstText(result)), 320);
      lines.push(`[${i + 1}/${n}] ${step.name}: "${head}"`);
      lastImages = (result.content || []).filter((c) => c && c.type === "image");
      if (familiar.isErrorResult(result)) {
        const hint = String(familiar.firstText(result) || "")
          .split("\n")
          .find((l) => /^Next step:/.test(l));
        if (hint) lines.push(`      ${oneLine(hint, 300)}`);
        closing = `Stopped after ${i + 1} of ${n} steps: step ${i + 1} (${step.name}) failed.${restDidNotRun(i + 2, n)}`;
        ok = false;
        break;
      }
    }
  } finally {
    unsubscribe();
  }
  if (ok) closing = n === 1 ? "Done: the 1 step ran." : `Done: all ${n} steps ran.`;
  lines.push(closing);
  const content = [{ type: "text", text: lines.join("\n") }, ...lastImages];
  return { content, isError: !ok || undefined, ran, n, ok, summary: closing };
}

/** Read the first tab id from a tabs_context_mcp result's JSON line. */
export function tabFromContext(text) {
  try {
    const data = JSON.parse(firstLine(text));
    const t = data && Array.isArray(data.availableTabs) ? data.availableTabs[0] : null;
    return t && Number.isInteger(t.tabId) ? t.tabId : null;
  } catch {
    return null;
  }
}

export function tabFromCreate(text) {
  const m = /Tab ID: (\d+)/.exec(String(text || ""));
  return m ? Number(m[1]) : null;
}

/** The exact headless panel URL (relative to the extension root). */
export function headlessPath({ shortcutId, runId, tabId, inputs, session, sessionName }) {
  const e = encodeURIComponent;
  return (
    `sidepanel/panel.html?run=${e(shortcutId)}&runId=${e(runId)}&tabId=${e(String(tabId))}` +
    `&headless=1&inputs=${e(JSON.stringify(inputs || {}))}` +
    `&session=${e(session || "")}&sessionName=${e(sessionName || "")}`
  );
}

/**
 * The stateful part: headless runs waiting for their answer, sessions of
 * detached runs, notifications. deps:
 *   familiar, store, history, chrome, now, random, setTimer, clearTimer,
 *   headlessTimeoutMs, hardStopMs
 */
export function makeRunner(deps) {
  const { familiar, store, history } = deps;
  const now = deps.now || (() => Date.now());
  const random = deps.random || Math.random;
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((h) => clearTimeout(h));
  const headlessTimeoutMs = deps.headlessTimeoutMs || HEADLESS_TIMEOUT_MS;
  const closeGraceMs = deps.closeGraceMs ?? CLOSE_GRACE_MS;
  const chromeApi = () => deps.chrome || globalThis.chrome;
  // Runs recorded before this moment belong to an earlier worker (or an
  // earlier browser session); see sweepInterrupted().
  const bootAt = now();

  const pending = new Map(); // runId -> { shortcutId, command, windowId, deadline, session, endsSession, trigger, timer }
  const sessionUse = new Map(); // session -> number of detached runs using it

  const settings = () => familiar.config();
  // An alarm can wake a cold worker before its stored settings are read back;
  // wait for them so a changed shortcut_runner or budget is honoured.
  async function hydrated() {
    try {
      const core = familiar.core;
      if (core && core.configHydrated) await core.configHydrated;
    } catch {}
  }

  async function persistPending() {
    const area = chromeApi() && chromeApi().storage && chromeApi().storage.session;
    if (!area) return;
    const out = {};
    for (const [runId, p] of pending) {
      const { timer, ...rest } = p;
      out[runId] = rest;
    }
    try {
      await area.set({ [PENDING_KEY]: out });
    } catch {}
  }

  async function storedPending() {
    const area = chromeApi() && chromeApi().storage && chromeApi().storage.session;
    if (!area) return {};
    try {
      const got = await area.get(PENDING_KEY);
      return (got && got[PENDING_KEY]) || {};
    } catch {
      return {};
    }
  }

  function joinSession(session, sessionName) {
    sessionUse.set(session, (sessionUse.get(session) || 0) + 1);
    familiar.emit("session:joined", { session, sessionName, source: "schedule" });
  }
  function leaveSession(session) {
    const left = (sessionUse.get(session) || 1) - 1;
    if (left > 0) sessionUse.set(session, left);
    else {
      sessionUse.delete(session);
      // The last run of this session is over: its tabs (and so its group) go,
      // unless shortcut_keep_tabs. The result is in the run history.
      closeRunTabs(session)
        .catch(() => {})
        .then(() => familiar.emit("session:gone", { session }));
    }
  }

  /** Close the tabs of a finished detached run's session (its own group only). */
  async function closeRunTabs(session) {
    await hydrated();
    if (settings().shortcut_keep_tabs === true) return;
    if (sessionUse.has(session)) return; // another run started meanwhile
    const meta = { source: "schedule", session, sessionName: null, clientId: null, requestId: null, parent: null };
    const ctx = await familiar.call("tabs_context_mcp", {}, meta);
    if (familiar.isErrorResult(ctx)) return;
    let ids = [];
    try {
      const data = JSON.parse(String(familiar.firstText(ctx)).split("\n", 1)[0]);
      ids = (data.availableTabs || []).map((t) => t.tabId).filter((id) => Number.isInteger(id));
    } catch {
      return;
    }
    if (ids.length && !sessionUse.has(session)) await familiar.call("tabs_close_mcp", { tabIds: ids }, meta);
  }

  async function notify(title, message) {
    const c = chromeApi();
    if (!c || !c.notifications || typeof c.notifications.create !== "function") return;
    // A message or alarm can wake a cold worker: read the stored setting, not
    // the default, before deciding to notify.
    await hydrated();
    if (settings().shortcut_notify !== true) return;
    try {
      await c.notifications.create(`familiar-shortcut-${now().toString(36)}-${Math.floor(random() * 1e6)}`, {
        type: "basic",
        iconUrl: c.runtime.getURL("icons/icon128.png"),
        title: oneLine(title, 80),
        message: oneLine(message, 200) || " "
      });
    } catch (e) {
      // The Shortcuts page tells the person results show there only.
      try {
        await c.storage.local.set({ [NOTIFY_FAILED_KEY]: { at: now(), error: oneLine((e && e.message) || String(e), 200) } });
      } catch {}
    }
  }

  /** Run a steps shortcut and record it. */
  async function runStepsShortcut(sc, { tabId, vars, meta, trigger }) {
    await hydrated();
    const steps = plannedSteps(sc);
    const bad = checkSteps(familiar, steps);
    const runId = newRunId(now(), random);
    const startedAt = now();
    if (bad) {
      await history.addRun({ runId, shortcutId: sc.id, command: sc.command, trigger, mode: "steps", startedAt, finishedAt: now(), ok: false, summary: "Refused before any step ran", error: bad.message });
      return familiar.error("invalid_args", `${bad.message} Nothing ran.`, "Fix the shortcut's steps in the extension settings (Shortcuts).");
    }
    await history.addRun({ runId, shortcutId: sc.id, command: sc.command, trigger, mode: "steps", startedAt, summary: `Running ${steps.length} steps` });
    const budget = Number(settings().shortcut_step_budget_s) || 100;
    const r = await runSteps({
      familiar,
      steps,
      tabId,
      vars,
      meta,
      budgetMs: budget * 1000,
      hardStopMs: deps.hardStopMs || HARD_STOP_MS,
      now,
      setTimer,
      clearTimer
    });
    await history.updateRun(runId, { finishedAt: now(), ok: r.ok, summary: r.summary, error: r.ok ? null : r.summary });
    if (trigger !== "tool") await notify(`Shortcut /${sc.command} ${r.ok ? "finished" : "stopped"}`, r.summary);
    return { content: r.content, ...(r.ok ? {} : { isError: true }), runId };
  }

  /**
   * Open the headless panel for a prompt shortcut. Returns { ok, runId } at
   * once; the run completes when shortcuts:run_finished arrives or times out.
   */
  async function startHeadless(sc, { tabId, vars, session, sessionName, trigger, endsSession = false }) {
    const c = chromeApi();
    // persistPending() writes the whole in-memory map: load what an earlier
    // worker left first, so it is not dropped from storage.
    await restorePending();
    const runId = newRunId(now(), random);
    const path = headlessPath({ shortcutId: sc.id, runId, tabId, inputs: vars, session, sessionName });
    await history.addRun({ runId, shortcutId: sc.id, command: sc.command, trigger, mode: "panel", startedAt: now(), summary: "Running in the browser" });
    const entry = { shortcutId: sc.id, command: sc.command, windowId: null, deadline: now() + headlessTimeoutMs, session, endsSession, trigger, timer: null };
    // Pending before the window opens, so even a very fast answer is accepted.
    pending.set(runId, entry);
    try {
      const win = await c.windows.create({ type: "popup", focused: false, width: 420, height: 640, url: c.runtime.getURL(path) });
      entry.windowId = win && Number.isInteger(win.id) ? win.id : null;
    } catch (e) {
      pending.delete(runId);
      await history.updateRun(runId, { finishedAt: now(), ok: false, summary: "Could not open the run window", error: e && e.message ? e.message : String(e) });
      // The caller still owns the session here (runDetached releases it).
      return { ok: false, runId, error: `Could not open the run window: ${e && e.message ? e.message : e}` };
    }
    if (pending.has(runId)) {
      entry.timer = setTimer(() => timeoutRun(runId), headlessTimeoutMs);
      await persistPending();
    }
    return { ok: true, runId };
  }

  function timedOut() {
    return {
      ok: false,
      summary: "Timed out",
      error: `No answer from the in-browser model within ${Math.round(headlessTimeoutMs / 60000)} minutes; the run window was closed.`
    };
  }

  function timeoutRun(runId) {
    return finishRun(runId, timedOut());
  }

  /**
   * Complete a pending headless run. Returns false for a run id that is not
   * pending (unknown, or already finished): such a message changes nothing.
   */
  async function finishRun(runId, result) {
    // The message that completes a run may be what woke the worker: wait
    // until the pending runs are back in memory before looking one up.
    await restorePending();
    return finishNow(runId, result);
  }

  async function finishNow(runId, { ok, summary, error }) {
    let entry = pending.get(runId);
    if (!entry) {
      const stored = await storedPending();
      if (!stored[runId]) return false;
      entry = stored[runId];
    }
    if (entry.done) return false;
    entry.done = true;
    if (entry.timer) clearTimer(entry.timer);
    pending.delete(runId);
    await persistPending();
    const okBool = ok === true;
    await history.updateRun(runId, {
      finishedAt: now(),
      ok: okBool,
      summary: oneLine(summary || (okBool ? "Finished" : "Failed"), SUMMARY_MAX),
      error: okBool ? null : oneLine(error || summary || "failed", 300)
    });
    const c = chromeApi();
    if (entry.windowId !== null && entry.windowId !== undefined && c && c.windows) {
      try {
        await closeWindow(c, entry.windowId);
      } catch {}
    }
    await notify(`Shortcut /${entry.command} ${okBool ? "finished" : "failed"}`, okBool ? summary || "Finished" : error || summary || "Failed");
    if (entry.endsSession) leaveSession(entry.session);
    return true;
  }

  /**
   * After a worker restart: time out what is overdue, re-arm the rest. Runs
   * once per worker; later calls wait for that one pass.
   */
  let restored = null;
  function restorePending() {
    if (!restored) {
      restored = (async () => {
        const stored = await storedPending();
        const overdue = [];
        for (const [runId, p] of Object.entries(stored)) {
          if (pending.has(runId) || !p) continue;
          const entry = { ...p, timer: null };
          pending.set(runId, entry);
          const left = (p.deadline || 0) - now();
          if (left <= 0) overdue.push(runId);
          else entry.timer = setTimer(() => timeoutRun(runId), left);
        }
        for (const runId of overdue) await finishNow(runId, timedOut());
      })().catch(() => {});
    }
    return restored;
  }

  /**
   * The run window of a pending run was closed (by the owner, or because the
   * panel page crashed). Without this the run would stay "running" and keep
   * its session for the full 15 minutes. The answer may still be on its way,
   * so it gets a short grace first.
   */
  async function windowClosed(windowId) {
    await restorePending();
    for (const [runId, entry] of pending) {
      if (entry.windowId !== windowId || entry.done) continue;
      entry.windowId = null; // already gone: nothing to close later
      setTimer(() => {
        finishRun(runId, {
          ok: false,
          summary: "Run window closed",
          error: "the run window was closed before the in-browser model answered; the result is unknown"
        }).catch(() => {});
      }, closeGraceMs);
    }
  }

  /**
   * At worker start: a run recorded as still going by an earlier worker, and
   * not a pending headless run, can never finish (a steps run dies with its
   * worker; storage.session, where pending runs live, is emptied when the
   * browser closes). Say so in the history instead of "running" forever.
   */
  async function sweepInterrupted() {
    await restorePending();
    let swept = 0;
    for (const r of await history.listRuns()) {
      if (r.finishedAt !== null && r.finishedAt !== undefined) continue;
      if (pending.has(r.runId)) continue;
      if (!(Number(r.startedAt) < bootAt)) continue; // started by this worker
      await history.updateRun(r.runId, {
        finishedAt: now(),
        ok: false,
        summary: "Interrupted",
        error: "the browser or the extension restarted before this run finished; its result is unknown"
      });
      swept++;
    }
    return swept;
  }

  /** Find this session's tab: reuse the first one, create one only if needed. */
  async function sessionTab(meta) {
    const ctx = await familiar.call("tabs_context_mcp", { createIfEmpty: true }, meta);
    if (!familiar.isErrorResult(ctx)) {
      const id = tabFromContext(familiar.firstText(ctx));
      if (id !== null) return id;
    }
    const created = await familiar.call("tabs_create_mcp", {}, meta);
    return familiar.isErrorResult(created) ? null : tabFromCreate(familiar.firstText(created));
  }

  async function recordFailure(sc, trigger, mode, message) {
    const t = now();
    await history.addRun({ runId: newRunId(t, random), shortcutId: sc.id, command: sc.command, trigger, mode, startedAt: t, finishedAt: t, ok: false, summary: "Did not run", error: message });
    await notify(`Shortcut /${sc.command} did not run`, message);
  }

  /**
   * A run with no calling agent: a schedule firing, or "Run now" on the
   * settings page. Uses its own session ("schedule:<id>" or
   * "shortcuts:manual") and that session's tab, never the active tab.
   */
  async function runDetached(sc, { trigger, inputs = {} }) {
    const session = trigger === "schedule" ? `schedule:${sc.id}` : "shortcuts:manual";
    const sessionName = `/${sc.command}`;
    const meta = { source: "schedule", session, sessionName, clientId: null, requestId: null, parent: null };
    joinSession(session, sessionName);
    let handedOff = false;
    try {
      await hydrated();
      const resolved = resolveInputs(sc, inputs);
      if (!resolved.ok) {
        await recordFailure(sc, trigger, sc.steps ? "steps" : "panel", `missing input ${resolved.missing.map((m) => m.name).join(", ")} (no default)`);
        return { ok: false };
      }
      const hasSteps = Array.isArray(sc.steps) && sc.steps.length > 0;
      if (!hasSteps) {
        const runner = settings().shortcut_runner;
        if (runner === "caller") {
          await recordFailure(sc, trigger, "caller", "shortcut_runner is 'caller', so a prompt shortcut that runs on its own has nobody to carry it out. Set shortcut_runner to auto or panel.");
          return { ok: false };
        }
      }
      const tabId = await sessionTab(meta);
      if (tabId === null) {
        await recordFailure(sc, trigger, hasSteps ? "steps" : "panel", "could not find or open a tab for the run");
        return { ok: false };
      }
      const vars = resolved.values;
      if (hasSteps || sc.url) {
        if (hasSteps) {
          const r = await runStepsShortcut(sc, { tabId, vars, meta, trigger });
          return { ok: !r.isError, runId: r.runId, tabId };
        }
        // A prompt shortcut with a start URL: open it in the run's tab first.
        // If that fails the model would work on whatever page the tab shows.
        const nav = await familiar.call("navigate", { url: sc.url, tabId }, { ...meta, source: "shortcut", parent: "shortcuts_execute" });
        if (familiar.isErrorResult(nav)) {
          await recordFailure(sc, trigger, "panel", `could not open the start URL: ${firstLine(familiar.firstText(nav))}`);
          return { ok: false, tabId };
        }
      }
      const started = await startHeadless(sc, { tabId, vars, session, sessionName, trigger, endsSession: true });
      handedOff = started.ok;
      return { ok: started.ok, runId: started.runId, tabId };
    } catch (e) {
      await recordFailure(sc, trigger, "steps", e && e.message ? e.message : String(e));
      return { ok: false };
    } finally {
      if (!handedOff) leaveSession(session);
    }
  }

  return {
    hydrated,
    runStepsShortcut,
    startHeadless,
    finishRun,
    timeoutRun,
    restorePending,
    windowClosed,
    sweepInterrupted,
    runDetached,
    sessionTab,
    isPending: async (runId) => pending.has(runId) || !!(await storedPending())[runId],
    _pending: pending
  };
}
