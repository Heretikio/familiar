// browser_batch: a list of tool calls sent and answered as one request.
//
// A small local model pays a full round trip (prompt processing included) for
// every tool call, so "navigate, click, type, press Return, screenshot" as five
// calls is five times the wait. The batch runs them in order inside the
// extension, through familiar.call, so every other package's wrapper (sessions,
// permissions, media) still applies to each item exactly as if it had been
// called on its own.
//
// The one promise this file must keep: never report an action as run when it
// was not. Every way a batch can end early says which action it stopped at and
// that the rest were NOT run, and every result ends with a status per action
// (ok, error, refused, skipped, unknown). continueOnError: true runs the
// remaining actions after one fails; the default stops at the first failure.
// Under continueOnError, typing and keys that followed a refused click on the
// same tab are skipped (see refusedBeforeSending).

import { allText, configReady, oneLine, LIMITS } from "./util.js";

/** Tools the native host answers itself: they never reach the extension. */
export const HOST_TOOLS = ["list_connected_browsers", "select_browser", "switch_browser"];

/** No item may run past this point, whatever the time budget says. */
export const HARD_STOP_MS = 170000;

const COORD_KEYS = ["coordinate", "start_coordinate", "region"];

/** Parse "[1,2]" or "1, 2" into [1, 2]; anything else is returned unchanged. */
export function parseCoordinate(v) {
  if (typeof v !== "string") return v;
  const s = v.trim();
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  const parts = s.replace(/^[[(]|[\])]$/g, "").split(/[\s,]+/).filter(Boolean);
  if (parts.length >= 2 && parts.every((p) => /^-?\d+(\.\d+)?$/.test(p))) return parts.map(Number);
  return v;
}

/**
 * Turn whatever a weak model wrote for one item into { name, input } or
 * { error }. Accepted: { name, input }, { name, arguments }, { name, args },
 * input given as a JSON string, the parameters written flat next to name, a
 * whole item given as a JSON string, "tool" instead of "name".
 */
export function normalizeItem(raw) {
  let item = raw;
  if (typeof item === "string") {
    try {
      item = JSON.parse(item);
    } catch {
      return { error: "is not an object like {name, input}" };
    }
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return { error: "is not an object like {name, input}" };
  let name = typeof item.name === "string" ? item.name.trim() : typeof item.tool === "string" ? item.tool.trim() : "";
  // No name but an action key: a computer action written flat, such as
  // {"action": "left_click", "coordinate": [x, y], "tabId": 1} (what small
  // models often send), or {"action": "computer", "input": {...}}.
  if (!name && typeof item.action === "string" && item.action.trim()) name = "computer";
  if (!name) return { error: 'has no tool name and no action (write it as {"name": "<tool>", "input": {...}})' };

  let input;
  if (item.input !== undefined) input = item.input;
  else if (item.arguments !== undefined) input = item.arguments;
  else if (item.args !== undefined) input = item.args;
  else {
    input = {};
    for (const [k, v] of Object.entries(item)) if (k !== "name" && k !== "tool") input[k] = v;
  }
  if (typeof input === "string") {
    const s = input.trim();
    if (!s) input = {};
    else {
      try {
        input = JSON.parse(s);
      } catch {
        return { name, error: "has an input that is a string but not valid JSON" };
      }
    }
  }
  if (input === null) input = {};
  if (typeof input !== "object" || Array.isArray(input)) return { name, error: "has an input that is not an object" };

  input = { ...input };
  if (typeof input.tabId === "string" && /^\s*\d+\s*$/.test(input.tabId)) input.tabId = Number(input.tabId);
  for (const k of COORD_KEYS) if (typeof input[k] === "string") input[k] = parseCoordinate(input[k]);
  return { name, input };
}

/** Label for an item in the output: "computer left_click", "navigate". */
function label(name, input) {
  return input && typeof input.action === "string" && input.action ? `${name} ${input.action}` : name;
}

/** "continueOnError": true, also written "true" or as continue_on_error. */
export function wantsContinue(args) {
  const v = args ? (args.continueOnError !== undefined ? args.continueOnError : args.continue_on_error) : undefined;
  return v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");
}

// --- Refused actions and the input that depended on them ---
// A click on a ref that nothing can take (not_clickable), one still off
// screen or a stale ref is refused before anything is sent; so is type or
// insert_text when nothing that takes text has focus. Under continueOnError
// the batch goes on, but the typing and keys that follow on the same tab
// were aimed at what that click would have focused: sent anyway, they would
// go to whatever has the focus now (an earlier field, the search box). They
// are skipped, until the next click or navigate on that tab.
const REFUSED_FIRST_LINE = [/^Error \[(not_clickable|off_screen|stale_ref)\]: /, /^Error: nothing was entered: /];
const POINTER_CLICKS = new Set(["left_click", "right_click", "double_click", "triple_click", "left_click_drag"]);
const KEY_INPUT = new Set(["type", "insert_text", "key"]);

/** True when an error result says nothing was sent to the page. */
export function refusedBeforeSending(result) {
  const first = allText(result).split("\n").find((l) => l.trim()) || "";
  return REFUSED_FIRST_LINE.some((re) => re.test(first));
}

/** The tab an item acts on, or null. */
function itemTab(input) {
  return input && typeof input.tabId === "number" ? input.tabId : null;
}

/** First line of an error result, for the status list. */
function errorLine(result) {
  const first = allText(result).split("\n").find((l) => l.trim()) || "failed";
  return oneLine(first, 160);
}

/**
 * The status list every batch result ends with: one line per action, in
 * order, so the caller sees exactly what ran. statuses[i] is
 * { label, status: "ok" | "error" | "skipped" | "unknown", message? }.
 */
export function formatStatuses(statuses) {
  const lines = statuses.map((s, i) => {
    const head = `${i + 1}. ${s.label}: `;
    if (s.status === "ok") return head + "ok";
    if (s.status === "error") return head + `${s.refused ? "refused, nothing sent" : "error"}: ${s.message || "failed"}`;
    if (s.status === "unknown") return head + "unknown (still running when the batch stopped)";
    return head + (s.message ? `skipped (not run: ${s.message})` : "skipped (not run)");
  });
  return `Status per action:\n${lines.join("\n")}`;
}

/**
 * Run a batch. deps (all optional, for tests): now() in ms, setTimer(fn, ms)
 * and clearTimer(handle).
 */
export async function runBatch(familiar, args, meta = {}, deps = {}) {
  const now = deps.now || (() => Date.now());
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((h) => clearTimeout(h));
  await configReady(familiar);
  const cfg = familiar.config(undefined, meta);
  const maxActions = cfg.batch_max_actions;
  const maxImages = cfg.batch_max_images;
  const budgetMs = cfg.batch_time_budget_s * 1000;

  let actions = args && args.actions;
  if (typeof actions === "string") {
    try {
      actions = JSON.parse(actions);
    } catch {}
  }
  if (!Array.isArray(actions) || actions.length === 0) {
    return familiar.error("invalid_args", "browser_batch needs a non-empty list in actions.", 'Pass actions: [{"name": "navigate", "input": {"url": "...", "tabId": 1}}, ...].');
  }
  const n = actions.length;
  const keepGoing = wantsContinue(args);
  if (n > maxActions) {
    return familiar.error(
      "batch_too_long",
      `browser_batch got ${n} actions; the limit is ${maxActions} (setting batch_max_actions). Nothing was run.`,
      `Split the work into batches of at most ${maxActions} actions.`
    );
  }

  // Validate every item before running any of them: a typo in action 7 must
  // not surface after actions 1 to 6 already changed the page.
  const items = [];
  for (let i = 0; i < n; i++) {
    const it = normalizeItem(actions[i]);
    const no = i + 1;
    if (it.error) {
      // A malformed item fails where it stands (see the run loop), not the
      // whole batch: the items before it run.
      items.push(it);
      continue;
    }
    if (it.name === "browser_batch" || familiar.isComposite(it.name)) {
      return familiar.error(
        "batch_nested",
        `Action ${no} of ${n} is ${it.name}, which runs other tools and cannot be used inside browser_batch. Nothing was run.`,
        `Call ${it.name} on its own, or put its steps directly into this batch.`
      );
    }
    if (HOST_TOOLS.includes(it.name)) {
      return familiar.error(
        "unknown_tool",
        `Action ${no} of ${n} is ${it.name}, which the MCP server answers itself, so it cannot run inside browser_batch. Nothing was run.`,
        `Call it on its own, not inside a batch (a separate ${it.name} call).`
      );
    }
    if (!familiar.hasTool(it.name)) {
      return familiar.error("unknown_tool", `Action ${no} of ${n} names an unknown tool: ${it.name}. Nothing was run.`, "Check the tool name against your tool list.");
    }
    items.push(it);
  }

  let cancelled = false;
  const off = familiar.on("tool:cancel", (payload) => {
    if (payload && meta && meta.requestId && payload.requestId === meta.requestId) cancelled = true;
  });

  const start = now();
  const out = []; // content blocks, images still in place
  let lastTab = null;
  let stop = null; // { text, isError }
  let ran = 0;
  // Tab id -> the action number whose click (or text) was refused there; the
  // typing and keys that follow on that tab are skipped (see above).
  const heldInput = new Map();
  // One entry per action; anything never reached stays "skipped".
  const statuses = items.map((it) => ({ label: it.name ? label(it.name, it.input) : "(unnamed)", status: "skipped" }));
  const stopAtError = (no) =>
    no < n
      ? `Batch stopped at action ${no} of ${n} (error above). Actions ${no + 1} to ${n} were NOT run.`
      : `Batch stopped at action ${no} of ${n} (error above). It was the last action.`;

  try {
    for (let i = 0; i < n; i++) {
      const no = i + 1;
      if (cancelled) {
        stop = { text: `Batch cancelled by the client after ${ran} of ${n} actions. The rest were NOT run.`, isError: true };
        break;
      }
      const elapsed = now() - start;
      if (elapsed > budgetMs) {
        stop = {
          text: `Batch stopped after ${ran} of ${n} actions: time budget (${budgetMs / 1000}s) used up. The rest were NOT run.`,
          isError: true
        };
        break;
      }
      if (items[i].error) {
        const it = items[i];
        out.push({ type: "text", text: `[${no}/${n}] Error [invalid_args]: action ${no}${it.name ? ` (${it.name})` : ""} ${it.error}. Each action is {"name": "<tool>", "input": {...}}.` });
        statuses[i] = { label: statuses[i].label, status: "error", message: `Error [invalid_args]: ${it.error}` };
        ran = no;
        if (keepGoing) continue;
        stop = { text: stopAtError(no), isError: true };
        break;
      }
      const { name, input } = items[i];
      const tab = itemTab(input);
      const action = name === "computer" && input && typeof input.action === "string" ? input.action : "";
      if (tab !== null && heldInput.has(tab)) {
        if (KEY_INPUT.has(action)) {
          const at = heldInput.get(tab);
          const why = `action ${at} was refused, so this ${action} would go to whatever has the focus on tab ${tab}`;
          out.push({ type: "text", text: `[${no}/${n}] ${label(name, input)}: skipped: ${why}. Click the right field first.` });
          statuses[i] = { label: statuses[i].label, status: "skipped", message: why };
          ran = no;
          continue;
        }
        if (POINTER_CLICKS.has(action) || name === "navigate") heldInput.delete(tab);
      }

      // Race the item against the hard stop, so the batch answers before the
      // MCP server's own 180 s limit turns everything into "result unknown".
      const left = Math.max(0, HARD_STOP_MS - elapsed);
      let timer = null;
      const timedOut = new Promise((resolve) => {
        timer = setTimer(() => resolve(null), left);
      });
      const call = familiar.call(name, input, { ...meta, parent: "browser_batch" });
      const result = await Promise.race([call, timedOut]);
      clearTimer(timer);

      if (result === null) {
        out.push({
          type: "text",
          text: `[${no}/${n}] ${label(name, input)}: no answer yet.`
        });
        stop = {
          text:
            `Batch stopped: action ${no} of ${n} is still running after ${HARD_STOP_MS / 1000} s, its result is unknown. ` +
            `Check the page before repeating it. Actions ${no + 1} to ${n} were NOT run.`,
          isError: true
        };
        if (no === n) stop.text = stop.text.replace(` Actions ${no + 1} to ${n} were NOT run.`, "");
        statuses[i].status = "unknown";
        break;
      }

      ran = no;
      out.push({ type: "text", text: `[${no}/${n}] ${label(name, input)}: ${allText(result)}`, _action: no });
      for (const block of result.content || []) {
        if (block && block.type === "image") out.push({ ...block, _action: no });
      }
      if (familiar.isErrorResult(result)) {
        const refused = refusedBeforeSending(result);
        statuses[i] = { label: statuses[i].label, status: "error", message: errorLine(result), ...(refused ? { refused: true } : {}) };
        if (keepGoing && refused && tab !== null && (POINTER_CLICKS.has(action) || action === "type" || action === "insert_text")) heldInput.set(tab, no);
        if (keepGoing) continue;
        stop = { text: stopAtError(no), isError: true };
        break;
      }
      statuses[i].status = "ok";
      // Only a tab an action really ran on: a refused item (another
      // session's tab) must not decide the "Now on" line.
      if (typeof input.tabId === "number") lastTab = input.tabId;
    }
  } finally {
    off();
  }

  const content = keepLastImages(out, maxImages);
  content.push({ type: "text", text: formatStatuses(statuses) });
  const failed = statuses.filter((s) => s.status === "error").length;
  const held = statuses.filter((s) => s.status === "skipped" && s.message).length;
  let closing;
  if (stop) closing = stop.text;
  else if (failed === 0) closing = `Batch finished: ${n} of ${n} actions ran.`;
  else {
    // continueOnError: every action ran, some failed. The call itself did
    // what was asked, so it is an error only when nothing succeeded.
    const okCount = n - failed - held;
    closing = held
      ? `Batch finished: ${n - held} of ${n} actions ran, ${okCount} ok and ${failed} failed; ${held} skipped after a refused action (continueOnError). See the status list above.`
      : `Batch finished: ${n} of ${n} actions ran, ${okCount} ok and ${failed} failed (continueOnError). See the status list above.`;
    if (okCount === 0) stop = { text: closing, isError: true };
  }
  content.push({ type: "text", text: closing });

  if (cfg.batch_final_state === "summary" && lastTab !== null) {
    const line = await finalState(familiar, lastTab, meta);
    if (line) content.push({ type: "text", text: line });
  }

  const result = { content };
  if (stop && stop.isError) result.isError = true;
  return result;
}

/**
 * Keep the last `max` images and replace each earlier one with a one-line
 * note. Screenshots are the bulk of a batch's size, and a small model's
 * context fills up fast; the latest picture is the one that matters.
 */
export function keepLastImages(blocks, max) {
  const imageIdx = [];
  blocks.forEach((b, i) => {
    if (b.type === "image") imageIdx.push(i);
  });
  const drop = new Set(imageIdx.slice(0, Math.max(0, imageIdx.length - Math.max(0, max))));
  return blocks.map((b, i) => {
    const { _action, ...clean } = b;
    if (drop.has(i)) return { type: "text", text: `[screenshot from action ${_action} omitted to save context]` };
    return clean;
  });
}

async function finalState(familiar, tabId, meta) {
  try {
    if (!(await familiar.core.isInGroup(tabId))) return null;
    // isInGroup is true for a tab in ANY managed group: the title and URL are
    // shown only when the tab is the caller's own (the sessions module says).
    const visible = familiar.getOverride("tabVisibleTo");
    if (typeof visible === "function" && !(await visible(tabId, meta))) return null;
    const tab = await chrome.tabs.get(tabId);
    return `Now on: "${oneLine(tab.title || "Untitled", LIMITS.title)}" ("${oneLine(tab.url || "", LIMITS.url)}")`;
  } catch {
    return null;
  }
}

export function installBatch(familiar, deps = {}) {
  familiar.markComposite("browser_batch");
  familiar.defineTool("browser_batch", (args, meta) => runBatch(familiar, args, meta, deps), "agent");
}
