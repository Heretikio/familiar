// JavaScript dialogs (alert, confirm, prompt, leave-page) and handle_dialog.
//
// While a page shows one of these dialogs its renderer is blocked: every CDP
// command to the tab waits, and a tool call hangs until the worker's 20 s CDP
// timeout, with an error that does not say why. So:
//   - track Page.javascriptDialogOpening / Closed per tab (the Page domain is
//     enabled before a tool with a tabId runs, once the tab passed the group
//     check: enabling attaches the debugger);
//   - a tool called on a tab with an open dialog fails at once with
//     Error [dialog_open] and the dialog's text;
//   - a dialog that opens WHILE a call runs ends that call within ~300 ms;
//   - js_dialogs = accept / dismiss answers it automatically and says so;
//   - handle_dialog answers it.

import { quoted, tabIdOf, LIMITS, notInGroup } from "./util.js";

/** Tools that still run while a dialog is open: they do not touch the page. */
export function dialogExempt(name) {
  return (
    name === "handle_dialog" ||
    name.startsWith("tabs_") ||
    name === "get_config" ||
    name === "set_config" ||
    name === "debug" ||
    name === "debug_timings"
  );
}

const TYPES = new Set(["alert", "confirm", "prompt", "beforeunload"]);
const GRACE_MS = 300;
const ENABLE_WAIT_MS = 2000;

function describe(state) {
  return `JavaScript ${state.type} dialog`;
}

/**
 * The reply for a dialog Firefox already answered (fireshim.js marks it
 * firefoxAnswered: the page-side wrapper cannot wait for Familiar, so the page
 * got Cancel, or a prompt its default text, before anyone decided). Says what
 * the page really got, and whether that is what was asked for.
 */
export function firefoxAnswerText(st, tabId, accept, promptText) {
  const fa = st.firefoxAnswered || {};
  const said = `It said ${quoted(st.message, LIMITS.dialog)}.`;
  if (st.type === "alert") {
    return `Firefox already closed the ${describe(st)} on tab ${tabId}; an alert has only OK, so the page went on as usual. ${said}`;
  }
  const got = fa.got === "default" ? `OK with its default text ${quoted(fa.text || "", LIMITS.dialog)}` : fa.got === "ok" ? "OK" : "Cancel";
  let asked;
  if (!accept) asked = "Cancel";
  else if (st.type === "prompt") asked = `OK with the answer ${quoted(promptText || "", LIMITS.dialog)}`;
  else asked = "OK";
  const same =
    (!accept && fa.got === "cancel") ||
    (accept && fa.got === "ok") ||
    (accept && st.type === "prompt" && fa.got === "default" && String(promptText || "") === String(fa.text || ""));
  if (same) return `Firefox already answered the ${describe(st)} on tab ${tabId} with ${got}, which is what was asked. ${said}`;
  return (
    `Firefox already answered the ${describe(st)} on tab ${tabId} with ${got}; the page did not get ${asked}. ` +
    `On Firefox the page gets its answer before Familiar sees the dialog, so it cannot be answered differently. ${said}`
  );
}

function callLabel(name, args) {
  return args && typeof args.action === "string" ? `${name} ${args.action}` : name;
}

/**
 * deps (optional, for tests): sleep(ms).
 * Returns { state } so other agent files can read dialog state directly.
 */
export function installDialogs(familiar, deps = {}) {
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const state = new Map(); // tabId -> { type, message, defaultPrompt, url, at }
  const notes = new Map(); // tabId -> [line], added to the next result on that tab
  const waiters = new Map(); // tabId -> Set<fn(state)>, calls running on that tab
  const lastOpened = new Map(); // tabId -> when the latest dialog opened (ms)

  const addNote = (tabId, line) => {
    if (!notes.has(tabId)) notes.set(tabId, []);
    notes.get(tabId).push(line);
  };
  const takeNotes = (tabId) => {
    const n = notes.get(tabId);
    notes.delete(tabId);
    return n && n.length ? n.join("\n") : "";
  };

  async function autoAnswer(tabId, st, mode) {
    const accept = mode === "accept";
    const params = { accept };
    if (accept && st.type === "prompt") params.promptText = st.defaultPrompt || "";
    if (st.firefoxAnswered) {
      // Nothing left to answer: say what the page got, against the setting.
      state.delete(tabId);
      addNote(tabId, `${firefoxAnswerText(st, tabId, accept, params.promptText)} (setting js_dialogs=${mode})`);
      return;
    }
    try {
      await familiar.core.cdp(tabId, "Page.handleJavaScriptDialog", params);
      state.delete(tabId);
      addNote(
        tabId,
        `A ${describe(st)} was answered automatically (${accept ? "accepted" : "dismissed"}, setting js_dialogs=${mode}): ${quoted(st.message, LIMITS.dialog)}`
      );
    } catch {
      // Could not answer it. If it is still open, leave the state so tools
      // report dialog_open, and end the calls stuck behind it. If it closed in
      // the meantime (a person answered it first), there is nothing to report.
      if (state.get(tabId) !== st) return;
      for (const fn of Array.from(waiters.get(tabId) || [])) fn(st);
    }
  }

  try {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      const tabId = source && source.tabId;
      if (typeof tabId !== "number") return;
      if (method === "Page.javascriptDialogOpening") {
        const p = params || {};
        const st = {
          type: TYPES.has(p.type) ? p.type : "alert",
          message: String(p.message ?? ""),
          defaultPrompt: String(p.defaultPrompt ?? ""),
          url: String(p.url ?? ""),
          at: Date.now()
        };
        if (p.firefoxAnswered && typeof p.firefoxAnswered === "object") {
          st.firefoxAnswered = { got: String(p.firefoxAnswered.got || "cancel"), text: p.firefoxAnswered.text == null ? null : String(p.firefoxAnswered.text) };
        }
        state.set(tabId, st);
        lastOpened.set(tabId, st.at);
        let mode = "manual";
        try {
          mode = familiar.config(tabId).js_dialogs;
        } catch {}
        if (mode === "accept" || mode === "dismiss") {
          autoAnswer(tabId, st, mode);
          return;
        }
        for (const fn of Array.from(waiters.get(tabId) || [])) fn(st);
      } else if (method === "Page.javascriptDialogClosed") {
        state.delete(tabId);
      }
    });
    chrome.debugger.onDetach.addListener((source) => {
      if (source && typeof source.tabId === "number") state.delete(source.tabId);
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      state.delete(tabId);
      notes.delete(tabId);
      lastOpened.delete(tabId);
    });
  } catch {}

  const dialogState = (tabId) => {
    const st = state.get(Number(tabId));
    return st ? { type: st.type, message: st.message, defaultPrompt: st.defaultPrompt, url: st.url } : null;
  };
  familiar.setOverride("dialogState", dialogState);
  // Whether a dialog is open on the tab, or opened at or after `since` (ms),
  // answered or not. javascript_tool never stops a script at its deadline
  // after one (javascript.js, stopIfBusy).
  const dialogSeenSince = (tabId, since) => {
    const id = Number(tabId);
    if (state.has(id)) return true;
    const at = lastOpened.get(id);
    return typeof at === "number" && at >= Number(since);
  };
  familiar.setOverride("dialogSeenSince", dialogSeenSince);

  // Enable the Page domain once per attached tab, so dialog events arrive.
  // The caller has done the group check (R1): enabling attaches the debugger.
  async function watchTab(tabId) {
    const core = familiar.core;
    const st = core.attachedTabs && core.attachedTabs.get(tabId);
    if (st && st.enabledDomains && st.enabledDomains.has("Page")) return;
    // Bounded: if the renderer is already blocked the enable may not answer,
    // and this wrapper must never be the thing that hangs a call. A failed or
    // slow enable is simply tried again on the next call.
    const enable = (async () => {
      await core.ensureAttached(tabId);
      await core.ensureDomain(tabId, "Page");
    })();
    enable.catch(() => {});
    let timer = null;
    try {
      await Promise.race([enable, new Promise((resolve) => (timer = setTimeout(resolve, ENABLE_WAIT_MS)))]);
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }

  function dialogOpenError(tabId, st, running) {
    const what = running
      ? `A ${describe(st)} opened on tab ${tabId} while ${running} was running: ${quoted(st.message, LIMITS.dialog)}. The page is blocked until it is answered.`
      : `A ${describe(st)} is open on tab ${tabId}: ${quoted(st.message, LIMITS.dialog)}. The page is blocked until it is answered.`;
    const hint =
      st.type === "beforeunload"
        ? `Call handle_dialog with tabId ${tabId} and accept true to leave the page, or accept false to stay.`
        : `Call handle_dialog with tabId ${tabId} and accept true or false${st.type === "prompt" ? " (and prompt_text for the answer)" : ""}, then continue.`;
    const r = familiar.error("dialog_open", what, hint);
    if (running) r.content[0].text += "\nThe action was sent before the dialog appeared; check its effect after answering.";
    return r;
  }

  familiar.wrapTools({
    id: "agent-dialogs",
    order: 200,
    wrap: (name, next) => {
      if (familiar.isComposite(name) || dialogExempt(name)) return next;
      return async (args, meta) => {
        const tabId = tabIdOf(args);
        if (tabId === null) return next(args, meta);
        // R1, before anything else: for a tab outside the MCP group this
        // wrapper neither attaches the debugger nor repeats a dialog text it
        // remembers from when the tab was in the group. The tool's own check
        // gives the answer.
        if (!(await familiar.core.isInGroup(tabId))) return next(args, meta);

        const open = state.get(tabId);
        // navigate with force: true is the advised way past a leave-page
        // prompt: it answers the prompt itself (sessions/navigate.js).
        if (open && open.type === "beforeunload" && name === "navigate" && args && args.force === true) return next(args, meta);
        if (open) return dialogOpenError(tabId, open, null);

        await watchTab(tabId);
        // The Page.enable reply can carry a dialog that was already open.
        const openNow = state.get(tabId);
        if (openNow) return dialogOpenError(tabId, openNow, null);

        let onOpen = null;
        const opened = new Promise((resolve) => {
          onOpen = resolve;
        });
        if (!waiters.has(tabId)) waiters.set(tabId, new Set());
        waiters.get(tabId).add(onOpen);

        const run = Promise.resolve().then(() => next(args, meta));
        run.catch(() => {});
        let result;
        try {
          const first = await Promise.race([run.then((r) => ({ r })), opened.then((st) => ({ st }))]);
          if ("r" in first) result = first.r;
          else {
            // Give the call a moment: a click that opened an alert may still
            // answer by itself. If not, it is stuck behind the dialog.
            const grace = await Promise.race([run.then((r) => ({ r })), sleep(GRACE_MS).then(() => null)]);
            result = grace ? grace.r : dialogOpenError(tabId, first.st, callLabel(name, args));
          }
        } finally {
          const set = waiters.get(tabId);
          if (set) {
            set.delete(onOpen);
            if (!set.size) waiters.delete(tabId);
          }
        }
        const extra = takeNotes(tabId);
        if (extra && result && Array.isArray(result.content)) {
          result = { ...result, content: [...result.content, { type: "text", text: extra }] };
        }
        return result;
      };
    }
  });

  familiar.defineTool(
    "handle_dialog",
    async (args = {}) => {
      const tabId = tabIdOf(args);
      if (tabId === null) return familiar.error("invalid_args", "handle_dialog needs tabId (a number).", "Pass tabId and accept.");
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);
      let accept = args.accept;
      if (accept === "true") accept = true;
      if (accept === "false") accept = false;
      if (typeof accept !== "boolean") {
        return familiar.error("invalid_args", "handle_dialog needs accept: true (OK, leave page) or false (Cancel, stay).", "Pass accept as true or false.");
      }
      const st = state.get(tabId);
      const core = familiar.core;
      if (!st && !(core.attachedTabs && core.attachedTabs.has(tabId))) {
        return familiar.text(`No JavaScript dialog is open on tab ${tabId}.`);
      }
      const params = { accept };
      if (accept && typeof args.prompt_text === "string") params.promptText = args.prompt_text;
      else if (accept && st && st.type === "prompt") params.promptText = st.defaultPrompt || "";
      if (st && st.firefoxAnswered) {
        state.delete(tabId);
        return familiar.text(firefoxAnswerText(st, tabId, accept, params.promptText));
      }
      try {
        await core.cdp(tabId, "Page.handleJavaScriptDialog", params);
      } catch (e) {
        state.delete(tabId);
        return familiar.text(`No JavaScript dialog is open on tab ${tabId}.`);
      }
      state.delete(tabId);
      if (!st) return familiar.text(`Answered the JavaScript dialog on tab ${tabId} (${accept ? "accepted" : "dismissed"}).`);
      const how = accept ? (st.type === "beforeunload" ? "accepted (leaving the page)" : "accepted") : st.type === "beforeunload" ? "dismissed (staying on the page)" : "dismissed";
      const typed = accept && st.type === "prompt" ? ` with the answer ${quoted(params.promptText, LIMITS.dialog)}` : "";
      return familiar.text(`Answered the ${describe(st)} on tab ${tabId}: ${how}${typed}. It said ${quoted(st.message, LIMITS.dialog)}.`);
    },
    "agent"
  );

  return { state, dialogState, dialogSeenSince };
}

