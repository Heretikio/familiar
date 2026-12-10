// javascript_tool with top-level await, a result cap and error positions.
//
// Same contract as the built-in (action "javascript_exec", text, tabId) with
// these changes: replMode lets the code use top-level await, a huge result is
// cut to js_result_max_chars instead of flooding a small model's context, a
// thrown error says on which line and column it happened (and is flagged
// isError), and a promise left as the last expression is awaited.
//
// Each run has a scope of its own (scopedSource): the code goes inside a
// block, so its top-level const, let and class are gone when it ends and the
// next call may declare the same names ("Identifier 'x' has already been
// declared" no more). A block keeps the value of the final expression and
// top-level await. What a script means to keep for a later call goes on
// window on purpose (window.myData = ...); var and function declarations
// land there too, as in any script.
//
// Waiting: 20 s by default, timeout_s per call up to 120 s. When the wait runs
// out the result says plainly that the script was not stopped and may still be
// changing the page. Only a page still busy running code at that moment is
// stopped (Runtime.terminateExecution, Chromium only), and never when a
// JavaScript dialog opened during the call (see stopIfBusy). A script that
// goes on is followed in the background (the same debugger call, for up to
// RUN_FOLLOW_MS) and its value kept for its tab under a run id, which
// run_id reads later; familiar.store.set keeps values across page loads
// (script-store.js).
//
// Pages whose Content Security Policy forbids eval: Chromium is not affected
// (Runtime.evaluate is the debugger's, not the page's eval). On Firefox the
// shim runs the code as a user script when that permission is granted, and
// otherwise reports csp_blocks_eval (see fireshim.js).
//
// Known loss: the built-in recorded its own preMs/evalMs row for debug_timings;
// this replacement does not (it cannot reach the worker's private timing ring).

import { configReady, notInGroup, tabIdOf, withinMs } from "./util.js";
import { createScriptStore, isRunId, newRunId, newToken, RUN_FOLLOW_MS, storePrelude, usesStore } from "./script-store.js";

/**
 * The code to evaluate for a script, inside a block of its own (see the note
 * at the top), after the one-line prelude when there is one (familiar.store,
 * script-store.js). The code starts on the first line, so line numbers stay
 * true; columns on that line are `shift` too far right (formatException takes
 * that off). The closing brace goes on a line of its own, after a line
 * comment the code may end with.
 */
export function scopedSource(code, prelude = "") {
  if (!prelude) return { source: `{${code}\n}`, shift: 1 };
  // The prelude's declarations get a block of their own around the code's,
  // so the code may still declare any name, familiar included.
  const prefix = `{${prelude}{`;
  return { source: `${prefix}${code}\n}}`, shift: prefix.length };
}

/** Cap a string, with a note that says how much was cut. */
export function capResult(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n... (truncated: showing ${max} of ${text.length} characters. Return less, or raise js_result_max_chars.)`;
}

/**
 * Where an exception happened, 0-based { line, column }, or null. The top
 * stack frame is the most precise: when replMode code throws, the exception
 * arrives through a rejected promise and the plain lineNumber can point at
 * the start of the script instead of the failing line. The "<anonymous>:L:C"
 * position in the stack text is next, then lineNumber itself.
 */
export function exceptionPosition(d, shift = 0) {
  const pos = rawPosition(d);
  // The first line carries the scope prefix (scopedSource).
  if (pos && pos.inCode && pos.line === 0 && pos.column !== null && shift) pos.column = Math.max(0, pos.column - shift);
  return pos ? { line: pos.line, column: pos.column } : null;
}

function rawPosition(d) {
  const frames = d && d.stackTrace && Array.isArray(d.stackTrace.callFrames) ? d.stackTrace.callFrames : [];
  // Prefer a frame in the evaluated code itself (it has no url) over one
  // inside a page script it called.
  const usable = frames.filter((f) => f && Number.isInteger(f.lineNumber));
  const top = usable.find((f) => !f.url) || usable[0];
  if (top) return { line: top.lineNumber, column: Number.isInteger(top.columnNumber) ? top.columnNumber : null, inCode: !top.url };
  const ex = (d && d.exception) || {};
  const m = typeof ex.description === "string" ? ex.description.match(/\n\s+at [^\n]*?<anonymous>:(\d+):(\d+)/) : null;
  if (m) return { line: Number(m[1]) - 1, column: Number(m[2]) - 1, inCode: true };
  if (d && Number.isInteger(d.lineNumber)) return { line: d.lineNumber, column: Number.isInteger(d.columnNumber) ? d.columnNumber : null, inCode: true };
  return null;
}

/** The error text for a CDP exceptionDetails, with 1-based line and column. */
export function formatException(details, shift = 0) {
  const d = details || {};
  const ex = d.exception || {};
  let msg = (typeof ex.description === "string" && ex.description) || (ex.value !== undefined ? String(ex.value) : "") || d.text || "Uncaught exception";
  // A thrown Error's description is its stack; the first line is the message.
  msg = String(msg).split("\n")[0];
  // A plain Error reads "Error: message"; one "Error:" in front is enough.
  if (/^Error: /.test(msg)) msg = msg.slice("Error: ".length);
  const pos = exceptionPosition(d, shift);
  const where = pos ? ` (line ${pos.line + 1}${pos.column !== null ? `, column ${pos.column + 1}` : ""})` : "";
  return `Error: ${msg}${where}`;
}

const OBJECT_GROUP = "familiar-javascript-tool";

// How long javascript_tool waits for a script, in seconds: the default, and
// the most timeout_s may ask for. The MCP server's own limit for the tool
// (host/tools/agent.js) leaves room for a permission prompt on top.
export const SCRIPT_WAIT_DEFAULT_S = 20;
export const SCRIPT_WAIT_MAX_S = 120;
// Extra time the debugger call gets beyond the script's budget: room to find
// out whether the page is still busy, stop it, and get the browser's answer
// before Familiar gives up waiting.
export const STOP_GRACE_MS = 2000;
// How long a trivial evaluation may take before the page counts as busy.
export const BUSY_PROBE_MS = 700;

/**
 * The wait budget in ms from timeout_s: the default when absent, null when
 * it is not a number of seconds from 1 to SCRIPT_WAIT_MAX_S.
 */
export function scriptWaitMs(timeoutS) {
  if (timeoutS === undefined || timeoutS === null || timeoutS === "") return SCRIPT_WAIT_DEFAULT_S * 1000;
  const n = typeof timeoutS === "string" && timeoutS.trim() !== "" ? Number(timeoutS) : timeoutS;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 1 || n > SCRIPT_WAIT_MAX_S) return null;
  return Math.round(n * 1000);
}

const isLimitError = (e) => /timed out after \d+ ?ms/.test(String((e && e.message) || e));

/**
 * At the deadline, with the evaluation still unanswered: stop the page if it
 * is busy running code, and say what was done.
 *
 * Why not Runtime.evaluate's own `timeout`: the browser arms that stop when
 * the time passes and only cancels it when the script's synchronous part
 * returns. A script whose synchronous part opened alert, confirm or prompt
 * (a click whose handler asks "Delete?") is still inside that part while the
 * dialog waits for an answer, so an answer given after the deadline let the
 * pending stop kill the page's own code right after the dialog returned, with
 * nothing reporting it. So the stop is decided here, at the deadline:
 *   - a dialog opened during the call (open now, or answered since): never;
 *   - the page answers a trivial evaluation within BUSY_PROBE_MS: it is free,
 *     the script is waiting (an await, a timer, a fetch), nothing to stop;
 *   - otherwise the page is busy: Runtime.terminateExecution, which the
 *     browser delivers even to a busy page. It ends whatever is running at
 *     that moment (normally the script itself).
 * Returns "dialog", "free", "settled" (the script answered meanwhile),
 * "unknown" (the probe failed for another reason), "unsupported" (the
 * browser refused the stop, as Firefox does) or "requested".
 */
export async function stopIfBusy(cdp, tabId, dialogSeen, evaluating, probeMs = BUSY_PROBE_MS) {
  if (dialogSeen()) return "dialog";
  const settled = evaluating.then(
    () => "settled",
    () => "settled"
  );
  const probe = Promise.resolve()
    .then(() => cdp(tabId, "Runtime.evaluate", { expression: "0", returnByValue: true }, { limitMs: probeMs }))
    .then(
      () => "free",
      (e) => (isLimitError(e) ? "busy" : "unknown")
    );
  const found = await Promise.race([probe, settled]);
  if (found !== "busy") return found;
  // A dialog that opened while the probe waited blocks the page too.
  if (dialogSeen()) return "dialog";
  try {
    await cdp(tabId, "Runtime.terminateExecution", {}, { limitMs: 1000 });
    return "requested";
  } catch {
    return "unsupported";
  }
}

/**
 * Evaluate code and settle on a plain value. replMode only awaits its own
 * top-level await; when the last expression is itself a promise (a bare
 * `new Promise(...)` or an async IIFE) it comes back as an object, so that
 * promise is awaited here. Any other object is read back by value.
 * Returns the Runtime.evaluate-shaped reply: { result } or { exceptionDetails }.
 *
 * waitMs bounds the wait. When it runs out and the page is still busy
 * running code, the browser is asked to stop it (stopIfBusy); a script that is
 * waiting (after an await) cannot be stopped from outside and keeps running.
 * opts.dialogSeen() says whether a JavaScript dialog opened on the tab since
 * the call began (dialogs.js); opts.probeMs is for tests.
 *
 * opts.followMs: instead of waiting out the debugger call's own limit, a
 * script that is still running (not stopped) at the deadline makes this
 * throw at once an error with familiarStillRunning: true, whose `later`
 * promise settles like this function would once the script ends (or fails
 * after followMs in all). opts.objectGroup names the debugger's handles for
 * this run, so a later call cannot release them while it is followed.
 */
export async function evaluateSettled(cdp, tabId, code, waitMs = SCRIPT_WAIT_DEFAULT_S * 1000, opts = {}) {
  const started = Date.now();
  const dialogSeen = typeof opts.dialogSeen === "function" ? () => !!opts.dialogSeen(started) : () => false;
  const follow = Number(opts.followMs) > waitMs ? Number(opts.followMs) : 0;
  const objectGroup = typeof opts.objectGroup === "string" && opts.objectGroup ? opts.objectGroup : OBJECT_GROUP;
  const evaluating = Promise.resolve().then(() =>
    cdp(
      tabId,
      "Runtime.evaluate",
      {
        expression: code,
        returnByValue: false,
        awaitPromise: true,
        replMode: true,
        // The evaluation itself is not held to the page's CSP (the protocol's
        // default, stated so it stays so). eval or new Function inside the
        // script can still be refused by the page.
        allowUnsafeEvalBlockedByCSP: true,
        // No `timeout` here on purpose: see stopIfBusy.
        objectGroup
      },
      follow ? { limitMs: follow, follow: true } : { limitMs: waitMs + STOP_GRACE_MS }
    )
  );
  evaluating.catch(() => {});
  // The whole run: the evaluation, then its promise or its value.
  const settledRun = evaluating.then((first) => settleValue(cdp, tabId, first, follow ? Math.max(1000, follow - (Date.now() - started)) : Math.max(1000, waitMs - (Date.now() - started)), objectGroup, follow));
  settledRun.catch(() => {});

  let timer = null;
  const deadline = new Promise((resolve) => (timer = setTimeout(() => resolve("deadline"), waitMs)));
  const raced = await Promise.race([(follow ? settledRun : evaluating).then(() => "done", () => "done"), deadline]);
  clearTimeout(timer);
  let stop = null;
  if (raced === "deadline") stop = await stopIfBusy(cdp, tabId, dialogSeen, evaluating, opts.probeMs);
  if (follow && raced === "deadline" && stop !== "requested") {
    // Waiting, behind a dialog, or the stop refused: it goes on in the page.
    // A script that ended while the probe ran still gets its answer.
    let timer2;
    const done = await Promise.race([settledRun.then(() => true, () => true), new Promise((resolve) => (timer2 = setTimeout(() => resolve(false), 100)))]);
    clearTimeout(timer2);
    if (!done) {
      const err = new Error(`still running after ${waitMs} ms`);
      err.familiarStillRunning = true;
      err.later = settledRun;
      err.stop = stop;
      throw err;
    }
  }
  let first;
  try {
    first = follow && stop === "requested" ? await withinGrace(evaluating) : await evaluating;
  } catch (e) {
    if (stop === "requested" && e && typeof e === "object") e.familiarStopRequested = true;
    throw e;
  }
  // A stopped script can come back as an exception with no message of its own.
  if (stop === "requested" && first && first.exceptionDetails) {
    const err = new Error("Execution was terminated");
    err.familiarStopRequested = true;
    throw err;
  }
  return follow ? settledRun : settleValue(cdp, tabId, first, Math.max(1000, waitMs - (Date.now() - started)), objectGroup, 0);
}

/** evaluating, or a failure after STOP_GRACE_MS (a stop the browser does not confirm). */
function withinGrace(evaluating) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`stop not confirmed within ${STOP_GRACE_MS} ms`)), STOP_GRACE_MS);
  });
  return Promise.race([evaluating, late]).finally(() => clearTimeout(timer));
}

/** The plain value of a first Runtime.evaluate reply (see evaluateSettled). */
async function settleValue(cdp, tabId, first, limitMs, objectGroup, follow) {
  const res = first && first.result;
  try {
    if (!first || first.exceptionDetails || !res || !res.objectId) return first;
    if (res.subtype === "promise" || res.className === "Promise") {
      return await cdp(tabId, "Runtime.awaitPromise", { promiseObjectId: res.objectId, returnByValue: true }, follow ? { limitMs, follow: true } : { limitMs });
    }
    let byValue = null;
    try {
      byValue = await cdp(tabId, "Runtime.callFunctionOn", {
        objectId: res.objectId,
        functionDeclaration: "function () { return this; }",
        returnByValue: true
      });
    } catch {}
    // An object that cannot be serialised (a cycle, a DOM node) still has a description.
    if (!byValue || byValue.exceptionDetails || !byValue.result) return { result: { type: res.type, description: res.description } };
    return byValue;
  } finally {
    Promise.resolve()
      .then(() => cdp(tabId, "Runtime.releaseObjectGroup", { objectGroup }))
      .catch(() => {});
  }
}

// --- Showing a value -----------------------------------------------------
// A script's value comes back once, readably, under a line in Familiar's own
// words (presentValue's lead, outside the untrusted-content markers) that says
// what it is: "a string of 5120 characters, shown as is", "an array of 83
// items". The value itself stays inside the markers: a script runs in the
// page, so whatever it returns may come from the page.
//   - A string is shown as it is, without the quotes and backslashes JSON
//     would add; a string that holds JSON (what JSON.stringify returned) is
//     laid out like the value it holds, so it is not JSON inside JSON.
//   - An array or object is JSON, one item (or key) per line when it is
//     long, the same one level further in for a long item.
//   - Numbers, booleans, null and undefined are shown bare, with no line.
// Long values are cut at whole items (see cutWhole).

const LAYOUT_MIN = 100;

/** JSON for a value, laid out one item per line when long (two levels at most). */
export function layoutJson(value, depth = 0) {
  const compact = JSON.stringify(value === undefined ? null : value);
  if (compact === undefined) return "null";
  if (depth >= 2 || compact.length <= LAYOUT_MIN || value === null || typeof value !== "object") return compact;
  const pad = " ".repeat(depth + 1);
  const isArray = Array.isArray(value);
  const entries = isArray ? value.map((v) => [null, v]) : Object.entries(value);
  if (!entries.length) return compact;
  const lines = entries.map(([k, v]) => `${pad}${isArray ? "" : `${JSON.stringify(k)}: `}${layoutJson(v, depth + 1)}`);
  return `${isArray ? "[" : "{"}\n${lines.join(",\n")}\n${" ".repeat(depth)}${isArray ? "]" : "}"}`;
}

/** "an array of 83 items", "an object with 3 keys". */
function shapeOf(value) {
  if (Array.isArray(value)) return `an array of ${value.length} item${value.length === 1 ? "" : "s"}`;
  const n = Object.keys(value).length;
  return `an object with ${n} key${n === 1 ? "" : "s"}`;
}

/** A string that holds a JSON array or object, parsed; else undefined. */
function jsonInString(str) {
  const t = str.trim();
  if (!/^[[{]/.test(t) || !/[\]}]$/.test(t)) return undefined;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How to show a value: { lead, body }. lead is Familiar's own line about it
 * ("" for a bare number, boolean, null or undefined), body the value, at most
 * max characters. what names the value in the lead ("Script result").
 */
export function presentValue(val, max, what = "Script result") {
  if (!val || val.type === "undefined") return { lead: "", body: "undefined" };
  if (val.value === undefined) {
    // No copy as JSON (a DOM node, a function, a cycle): the browser's description.
    const body = capResult(String(val.description || val.type), max);
    return { lead: `${what}: not plain data (it could not be copied as JSON); the browser describes it as:`, body };
  }
  const v = val.value;
  if (typeof v === "string") {
    const held = v.length > LAYOUT_MIN ? jsonInString(v) : undefined;
    if (held !== undefined) {
      return {
        lead: `${what}: a string of ${v.length} characters holding JSON (${shapeOf(held)}), shown once as that JSON:`,
        body: shownJson(held, max)
      };
    }
    return { lead: `${what}: a string of ${v.length} character${v.length === 1 ? "" : "s"}, shown as is (no quotes added):`, body: capResult(v, max) };
  }
  if (v === null || typeof v !== "object") return { lead: "", body: capResult(formatValue(val), max) };
  return { lead: `${what}: ${shapeOf(v)}, as JSON:`, body: shownJson(v, max) };
}

/** The result for a value: the lead in Familiar's own words, then the value. */
function valueResult(familiar, val, max, what, after = "") {
  const { lead, body } = presentValue(val, max, what);
  const content = [];
  if (lead && typeof familiar.ownText === "function") content.push(familiar.ownText(lead));
  else if (lead) content.push({ type: "text", text: lead });
  content.push({ type: "text", text: body + after });
  return { content };
}

/**
 * An array or object as laid-out JSON, at most max characters. Cut at whole
 * items (or keys), never inside one, so the part shown is valid JSON; when
 * the first item that does not fit is itself a long array or object
 * ({ total, rows: [...] }), it is cut at its own items. The note names what
 * is shown and how to get the rest. A value no whole item of which fits is
 * cut as text.
 */
export function shownJson(value, max) {
  const text = layoutJson(value);
  if (text.length <= max || value === null || typeof value !== "object") return capResult(text, max);
  // Room for the note at the end.
  const cut = cutWhole(value, Math.max(0, max - 500), true, 0);
  if (!cut || cut.k === 0) return capResult(text, max);
  const what = cut.isArray ? "items" : "keys";
  let note = `${what} 1 to ${cut.k} of ${cut.n} are shown in full`;
  let rest = cut.isArray ? `value.slice(${cut.k})` : `Object.fromEntries(Object.entries(value).slice(${cut.k}))`;
  if (cut.inner) {
    const innerWhat = cut.inner.isArray ? "items" : "keys";
    const at = cut.isArray ? `item ${cut.k + 1}` : `key ${JSON.stringify(cut.innerKey)}`;
    note += `, and ${at} is cut too: its ${innerWhat} 1 to ${cut.inner.k} of ${cut.inner.n} are shown`;
    rest = cut.isArray ? `value[${cut.k}] and value.slice(${cut.k + 1})` : `value[${JSON.stringify(cut.innerKey)}].slice(${cut.inner.k}) and the keys after it`;
  }
  const left = cut.n - cut.k - (cut.inner ? 1 : 0);
  if (left > 0) note += `; the other ${left} ${what} are not`;
  return (
    `${cut.body}\n... (cut to fit js_result_max_chars, ${max} characters: ${note}. The whole value is ${text.length} characters as shown. ` +
    `Get the rest in another call, for example by ending with ${rest}, or raise js_result_max_chars.)`
  );
}

/** The text for a value (as presentValue shows it, without the lead), at most max characters. */
export function shownValue(val, max) {
  return presentValue(val, max).body;
}

/**
 * An array or object laid out (layoutJson), with as many whole items (or
 * keys) as fit in budget. When `deeper`, the first one that does not fit is
 * itself cut at whole items if it is an array or object and room is left.
 * Returns { body, k, n, isArray, inner?, innerKey? } or null for anything else.
 */
function cutWhole(value, budget, deeper, depth) {
  if (!value || typeof value !== "object") return null;
  const isArray = Array.isArray(value);
  const entries = isArray ? value.map((v, i) => [i, v]) : Object.entries(value);
  const n = entries.length;
  const pad = " ".repeat(depth + 1);
  const head = (k) => `${pad}${isArray ? "" : `${JSON.stringify(k)}: `}`;
  const open = isArray ? "[" : "{";
  const close = `${" ".repeat(depth)}${isArray ? "]" : "}"}`;
  const parts = [];
  let used = open.length + close.length + 2;
  let stopAt = n;
  for (let i = 0; i < n; i++) {
    const [k, v] = entries[i];
    const one = head(k) + layoutJson(v, depth + 1);
    const add = one.length + 2;
    if (used + add > budget) {
      stopAt = i;
      break;
    }
    parts.push(one);
    used += add;
  }
  const out = { k: parts.length, n, isArray };
  if (stopAt < n && deeper) {
    const [k, v] = entries[stopAt];
    const room = budget - used - head(k).length - 2;
    const inner = room > 100 ? cutWhole(v, room, false, depth + 1) : null;
    if (inner && inner.k > 0) {
      parts.push(head(k) + inner.body);
      out.inner = inner;
      out.innerKey = k;
    }
  }
  out.body = `${open}\n${parts.join(",\n")}\n${close}`;
  return out;
}

/** The text for a Runtime.evaluate result, as the built-in printed it. */
export function formatValue(val) {
  if (!val || val.type === "undefined") return "undefined";
  if (val.value !== undefined) {
    const s = JSON.stringify(val.value);
    return s === undefined ? String(val.value) : s;
  }
  return val.description || String(val.type);
}

const STILL_RUNNING_FORWARD =
  "Give a slow script more time with timeout_s (up to " +
  SCRIPT_WAIT_MAX_S +
  " s), or split the work into smaller batches. To keep partial results, have the script save its progress with familiar.store.set(key, value) (kept across page loads; read it with read_store: true) or in a page variable (for example window.__progress) and read it with another javascript_tool call; " +
  "a loop that checks a flag (for example window.__stop) can be ended early by setting it from another call. Pages in a hidden or background tab run timers slowly, which makes waits take far longer.";

/**
 * The result for a script Familiar could not run or stopped waiting for.
 * waitMs is the budget the call had (the timeout the caller asked for).
 */
export function scriptFailure(familiar, e, waitMs = SCRIPT_WAIT_DEFAULT_S * 1000) {
  const msg = e && e.message ? e.message : String(e);
  const secs = Math.round(waitMs / 1000);
  // The page was still busy running the script at the deadline, and Familiar
  // had the browser stop it (stopIfBusy).
  const stopped = /Execution was terminated|execution terminated/i.test(msg);
  if (stopped || (e && e.familiarStopRequested === true)) {
    const how = stopped
      ? "so Familiar had the browser stop it part way."
      : "so Familiar asked the browser to stop it; the browser did not confirm in time, so it may have stopped part way or may still be running.";
    return familiar.error(
      "script_stopped",
      `The page was still busy running the script after ${secs} s (timed out after ${waitMs} ms), ${how} ` +
        "Whatever it changed before that stays changed; timers or requests it had already started may still finish.",
      "Check the page's current state before running anything again. Then make the script do less per call, or let it pause (await) between steps, or pass a longer timeout_s."
    );
  }
  const timeout = /^CDP (Runtime\.awaitPromise|Runtime\.evaluate) timed out after (\d+) ms/.exec(msg);
  if (timeout) {
    const what =
      timeout[1] === "Runtime.awaitPromise"
        ? `The script's promise did not settle within ${secs} s`
        : `The script did not finish (or its promise did not settle) within ${secs} s`;
    return familiar.error(
      "script_timeout",
      `${what} (timed out after ${waitMs} ms), so Familiar stopped waiting. The script itself was NOT stopped: it may still be running in the page and changing it ` +
        "(sending requests, editing or deleting things), and its result will not be reported. Check the page's current state before running anything again, and do not simply rerun the same script.",
      STILL_RUNNING_FORWARD
    );
  }
  return familiar.error("script_not_run", `Familiar could not run the script: ${msg}`, "Check that the tab is still open and loaded (tabs_context_mcp), then try again.");
}

/**
 * On Firefox without the user script route, a page that forbids eval runs
 * nothing. gap (from fireshim.js) says why the route is not in use:
 * "no_execute" (the permission is granted, but this Firefox has no
 * userScripts.execute) or anything else (the permission is not granted).
 */
export function cspBlocked(familiar, gap) {
  if (gap === "no_execute") {
    return familiar.error(
      "csp_blocks_eval",
      "This page's Content Security Policy forbids eval. Familiar may run user scripts, but this Firefox has no userScripts.execute (it came in Firefox 153), so the script went through eval and the page refused it. Nothing ran.",
      "Do not ask the user to allow user scripts again: it is already allowed, and only a newer Firefox fixes this. Until then read the page with read_page, find or get_page_text, and act with computer and form_input."
    );
  }
  return familiar.error(
    "csp_blocks_eval",
    "This page's Content Security Policy forbids eval, and on Firefox Familiar runs scripts through eval unless it may run user scripts. Nothing ran.",
    "Ask the user to allow it once: Familiar settings > Page reading > Scripts on strict pages (or about:addons > Familiar > Permissions). Then call again. Until then read the page with read_page, find or get_page_text, and act with computer and form_input."
  );
}

/** Whether an exception text is the page's CSP refusing code built from strings. */
export function isCspEvalError(text) {
  const t = String(text || "");
  return /EvalError/.test(t) && /(Content Security Policy|\bCSP\b|unsafe-eval|TrustedScript|code generation from strings)/i.test(t);
}

const CSP_EVAL_NOTE =
  "Note: this page's Content Security Policy refuses code built from strings (eval, new Function, setTimeout or setInterval with a string). The script ran up to that point; write it without them.";

/**
 * The result when the wait ran out and the script goes on in the page:
 * Familiar keeps following it, and its value will be kept under runId.
 */
export function stillRunningFailure(familiar, waitMs, runId, stop) {
  const secs = Math.round(waitMs / 1000);
  if (stop === "unsupported") {
    // The page was busy running code (it did not answer the probe) and the
    // browser refused Runtime.terminateExecution: Chrome does so for an
    // extension ("not allowed for untrusted clients"), Firefox has no such
    // call. A loop without end then holds the tab for good: every tool on it
    // times out, and a navigate does not get through either.
    return familiar.error(
      "script_timeout",
      `The script did not finish (or its promise did not settle) within ${secs} s (timed out after ${waitMs} ms), and the page is still busy running code: it did not answer a trivial check. ` +
        "The browser does not let Familiar stop a running script, so it was NOT stopped. Until it ends, every tool on this tab waits and times out, and navigate does not get through. " +
        `If it ends, its value (or its error) is kept for this tab as run ${runId}.`,
      `A loop that never ends (while (true) without an await, or a very long one) holds the tab: close it with tabs_close_mcp and open a new one with tabs_create_mcp. Otherwise check later with javascript_tool run_id: "${runId}". ` +
        "Do not run another script on this tab meanwhile. Next time, make long work pause (await) between steps, or split it into smaller calls."
    );
  }
  const why = stop === "dialog" ? " A JavaScript dialog opened during the call, so the script was not stopped." : "";
  return familiar.error(
    "script_timeout",
    `The script did not finish (or its promise did not settle) within ${secs} s (timed out after ${waitMs} ms), so Familiar stopped waiting.${why} The script itself was NOT stopped: it is still running in the page and may still be changing it ` +
      `(sending requests, editing or deleting things). Familiar keeps following it for up to ${Math.round(RUN_FOLLOW_MS / 60000)} minutes, and when it ends its value (or its error) is kept for this tab as run ${runId}. ` +
      "Do not simply rerun the same script.",
    `Still running: check again with javascript_tool run_id: "${runId}" (and timeout_s to wait for it up to ${SCRIPT_WAIT_MAX_S} s). ` +
      "A page load or redirect ends the script and loses its value: to keep partial results across one, have the script save them as it goes with familiar.store.set(key, value) and read them with javascript_tool read_store: true. " +
      "Pages in a hidden or background tab run timers slowly, which makes waits take far longer."
  );
}

/** Why a followed run ended without a value, in words. */
export function lostReason(e) {
  const msg = String((e && e.message) || e || "");
  if (/context was destroyed|Cannot find context|navigated|target closed|No tab with|not attached|detached|Inspected target|frame.*(removed|detached)|disconnected|message manager/i.test(msg)) {
    return "the page navigated, reloaded or closed (or the debugger was detached) before the script finished, so its value went with the page";
  }
  if (/timed out after/i.test(msg)) return `Familiar stopped following it after ${Math.round(RUN_FOLLOW_MS / 60000)} minutes`;
  if (/Execution was terminated/i.test(msg)) return "the browser stopped the script";
  return `Familiar lost track of it (${msg.slice(0, 200)})`;
}

const RUN_HINT = "Values a script saved with familiar.store.set are kept apart from runs: read them with read_store: true.";

/** "95 s" or "4 min". */
function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
}

export function installJavascript(familiar, deps = {}) {
  const chromeApi = deps.chrome || globalThis.chrome;
  const area = (chromeApi && chromeApi.storage && chromeApi.storage.session) || memoryArea();
  const store = createScriptStore(area, deps.storeDeps || {});
  // Runs this worker is following: "tab:runId" -> the promise of their value.
  const following = new Map();

  // Writes from scripts (familiar.store), forwarded by the content script.
  try {
    chromeApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== "familiarScriptStore") return false;
      const tabId = sender && sender.tab && sender.tab.id;
      if (!sender || sender.id !== chromeApi.runtime.id || !Number.isInteger(tabId)) return false;
      store.write(tabId, msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    });
    chromeApi.tabs.onRemoved.addListener((tabId) => {
      for (const k of following.keys()) if (k.startsWith(`${tabId}:`)) following.delete(k);
      store.forgetTab(tabId).catch(() => {});
    });
  } catch {}

  const badTimeout = () =>
    familiar.error(
      "invalid_args",
      `timeout_s must be a number of seconds from 1 to ${SCRIPT_WAIT_MAX_S}.`,
      `Leave it out for the default ${SCRIPT_WAIT_DEFAULT_S} s, or pass for example 60.`
    );

  async function readRun(tabId, runId, args, max) {
    if (!isRunId(runId)) return familiar.error("invalid_args", "run_id is the id a script_timeout result gave, such as js-k3x9q2m7ab.", "Copy it from that result.");
    const key = `${tabId}:${runId}`;
    if (args.timeout_s !== undefined && args.timeout_s !== null && args.timeout_s !== "" && following.has(key)) {
      const waitMs = scriptWaitMs(args.timeout_s);
      if (waitMs === null) return badTimeout();
      let timer;
      await Promise.race([following.get(key).then(() => {}, () => {}), new Promise((r) => (timer = setTimeout(r, waitMs)))]);
      clearTimeout(timer);
      // Let the record of a run that just ended be written.
      await new Promise((r) => setTimeout(r, 0));
    }
    const rec = await store.run(tabId, runId);
    if (!rec) {
      return familiar.error(
        "unknown_run",
        `No script run ${runId} is kept for tab ${tabId}. Run ids belong to the tab they ran in; a run is kept ${Math.round(store.limits.maxAgeMs / 3600000)} hours after it ends, and none survive closing the tab or quitting the browser.`,
        RUN_HINT
      );
    }
    const now = Date.now();
    if (rec.state === "running") {
      if (!following.has(key)) {
        return familiar.error(
          "run_lost",
          `Script run ${runId} on tab ${tabId} started ${ago(now - rec.started)} ago, and Familiar is no longer following it (its background worker restarted), so its value cannot be reported. It may have finished, or still be running in the page.`,
          `Check the page's current state. ${RUN_HINT}`
        );
      }
      return familiar.error(
        "script_running",
        `Script run ${runId} on tab ${tabId} is still running (started ${ago(now - rec.started)} ago). Nothing is wrong yet: its value is kept here when it ends.`,
        `Check again later with run_id: "${runId}", adding timeout_s (up to ${SCRIPT_WAIT_MAX_S}) to wait for it in the same call.`
      );
    }
    if (rec.state === "lost") {
      return familiar.error("run_lost", `Script run ${runId} on tab ${tabId} ended without a value: ${rec.why}.`, `Check the page's current state before running anything again. ${RUN_HINT}`);
    }
    if (rec.state === "error") {
      // What the script threw: page text, wrapped by the output layer.
      return { ...familiar.text(capResult(rec.error, max)), isError: true };
    }
    let value = { type: "undefined" };
    try {
      value = JSON.parse(rec.json);
    } catch {}
    const after = rec.cut ? `\n... (cut: the value was ${rec.cut} characters as JSON; only the first ${store.limits.resultChars} were kept)` : "";
    const took = Number.isFinite(rec.ended - rec.started) ? `, ended ${ago(rec.ended - rec.started)} after it started` : "";
    return valueResult(familiar, value, rec.cut ? Math.max(0, max - 200) : max, `Result of script run ${runId}${took}`, after);
  }

  async function readStore(tabId, args, max) {
    const values = await store.values(tabId);
    const keys = Object.keys(values).sort();
    const want = typeof args.store_key === "string" && args.store_key !== "" ? args.store_key : null;
    if (want !== null) {
      if (!Object.prototype.hasOwnProperty.call(values, want)) {
        return familiar.error(
          "no_such_key",
          `Nothing is stored under that key for tab ${tabId}. ${keys.length ? `It has ${keys.length} key(s); read_store: true without store_key lists them.` : "Its store is empty."}`,
          "Scripts save values with familiar.store.set(key, value)."
        );
      }
      let saved;
      try {
        saved = { type: "object", value: JSON.parse(values[want].json) };
      } catch {
        saved = { type: "string", value: values[want].json };
      }
      return valueResult(familiar, saved, max, "Saved value for that key");
    }
    if (!keys.length) {
      return familiar.error(
        "store_empty",
        `Nothing is stored for tab ${tabId}. A script saves values that outlive a page load with familiar.store.set(key, value) (await it to be sure it was kept).`,
        `Values are kept until the tab closes or ${Math.round(store.limits.maxAgeMs / 3600000)} hours after they were written.`
      );
    }
    const all = {};
    for (const k of keys) {
      try {
        all[k] = JSON.parse(values[k].json);
      } catch {
        all[k] = values[k].json;
      }
    }
    return valueResult(familiar, { type: "object", value: all }, max, `Saved values for tab ${tabId} (familiar.store)`);
  }

  familiar.defineTool(
    "javascript_tool",
    async (args = {}, meta) => {
      const tabId = tabIdOf(args);
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);
      await configReady(familiar);
      const max = familiar.config(tabId, meta).js_result_max_chars;
      const code = typeof args.text === "string" ? args.text : "";
      const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
      const wantsStore = args.read_store === true || args.read_store === "true" || (typeof args.store_key === "string" && args.store_key !== "");
      if (code.trim() && (runId || wantsStore)) {
        return familiar.error("invalid_args", "Pass either text (a script to run) or run_id / read_store (to read what is kept), not both.", "Make two calls.");
      }
      if (runId) return readRun(tabId, runId, args, max);
      if (wantsStore) return readStore(tabId, args, max);
      if (!code.trim()) return familiar.error("invalid_args", "javascript_tool needs the code in text.", 'Pass text, for example "document.title".');
      const waitMs = scriptWaitMs(args.timeout_s);
      if (waitMs === null) return badTimeout();
      const id = newRunId();
      try {
        await familiar.core.ensureAttached(tabId);
        // A dialog that opened during the call keeps the script from being
        // stopped at the deadline (see stopIfBusy).
        const dialogSeen = (since) => {
          const seen = familiar.getOverride("dialogSeenSince");
          return typeof seen === "function" && seen(tabId, since) === true;
        };
        // familiar.store in the script: a token for this tab, the content
        // script ready to pass the writes on.
        let prelude = "";
        if (usesStore(code)) {
          const token = newToken();
          await store.addToken(tabId, token);
          try {
            await withinMs(familiar.core.sendContentMessage(tabId, { type: "familiarStoreReady" }), 1500);
          } catch {}
          prelude = storePrelude(token, store.limits);
        }
        const scoped = scopedSource(code, prelude);
        const started = Date.now();
        let result;
        try {
          result = await evaluateSettled((...a) => familiar.core.cdp(...a), tabId, scoped.source, waitMs, {
            dialogSeen,
            followMs: RUN_FOLLOW_MS,
            objectGroup: `${OBJECT_GROUP}-${id}`
          });
        } catch (e) {
          if (!e || e.familiarStillRunning !== true) throw e;
          await store.startRun(tabId, id, started);
          const key = `${tabId}:${id}`;
          const ended = e.later.then(
            (res) => store.endRun(tabId, id, outcomeOf(res, scoped.shift)),
            (err) => store.endRun(tabId, id, { lost: lostReason(err) })
          );
          following.set(key, ended);
          ended.finally(() => following.delete(key)).catch(() => {});
          return stillRunningFailure(familiar, waitMs, id, e.stop);
        }
        if (result && result.exceptionDetails) {
          // Familiar's own finding (the Firefox shim), never page text.
          if (result.exceptionDetails.familiarCspBlocked === true) return cspBlocked(familiar, result.exceptionDetails.familiarUserScripts);
          return { ...familiar.text(capResult(exceptionText(result.exceptionDetails, scoped.shift), max)), isError: true };
        }
        return valueResult(familiar, result && result.result, max);
      } catch (e) {
        // Everything here is Familiar's own failure (a CDP call that failed
        // or timed out), never text from the page: a structured error, which
        // the output wrapper leaves unwrapped.
        return scriptFailure(familiar, e, waitMs);
      }
    },
    "agent"
  );
  return { store, following };
}

/** A thrown exception as shown, with the CSP note when it applies. */
function exceptionText(details, shift) {
  let shown = formatException(details, shift);
  if (isCspEvalError(shown)) shown += `\n${CSP_EVAL_NOTE}`;
  return shown;
}

/** What to keep for a followed run that ended with this Runtime.evaluate reply. */
function outcomeOf(res, shift) {
  if (res && res.exceptionDetails) {
    if (res.exceptionDetails.familiarCspBlocked === true) return { lost: "the page refused to run it (its security policy forbids eval)" };
    return { error: exceptionText(res.exceptionDetails, shift) };
  }
  return { result: res && res.result ? res.result : { type: "undefined" } };
}

/** A storage area kept in memory, where storage.session is missing. */
function memoryArea() {
  const data = {};
  return {
    async get(k) {
      return k in data ? { [k]: JSON.parse(JSON.stringify(data[k])) } : {};
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) data[k] = JSON.parse(JSON.stringify(v));
    }
  };
}
