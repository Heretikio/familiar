// Input and captures on a background tab.
//
// A tab that is not the selected tab of its window is hidden: the browser
// slows its timers, pauses its animation frames and may show an old frame in
// a capture, and a rich text editor in it often ignores keys. So before a
// computer action that sends input or captures the page, the tab is made the
// selected tab of its own window when that hides none of the person's tabs
// (agent-window.js bringTabForward; the window is never raised). Where the
// person's own tab is showing, the tab is left alone. On Firefox the result
// then says so, with the fix: its input is replayed in the page and a hidden
// tab really does lag. Chromium attaches with focus emulation, so input to a
// background tab arrives and the page believes it has the focus; there the
// note would come with every action of the default session window and push
// the agent to switch the tab the person is looking at, so it is left out
// (a screenshot of a hidden page that shows a symptom still gets a note,
// from screen-dialogs.js). After type, insert_text and key, a page whose
// window does not have the keyboard focus gets a note too.
//
// Text actions check what they did (background.js: type and insert_text read
// the field back and refuse when nothing takes text). Their errors keep these
// notes, since a hidden tab or a window without the keyboard focus is a likely
// cause and the note names the fix; a text the field verifiably holds drops
// the "if it had no effect" advice, which no longer applies.

import { bringTabForward, isFirefox } from "../agent-window.js";
import { appendText, tabIdOf, withinMs } from "./util.js";

export const FORWARD_ACTIONS = new Set([
  "left_click",
  "right_click",
  "double_click",
  "triple_click",
  "hover",
  "scroll",
  "left_click_drag",
  "type",
  "insert_text",
  "key",
  "scroll_to",
  "screenshot",
  "zoom"
]);
const CAPTURES = new Set(["screenshot", "zoom"]);
const KEYBOARD = new Set(["type", "insert_text", "key"]);
const TEXT = new Set(["type", "insert_text"]);

/**
 * True when a type or insert_text result says the field holds the text as
 * sent ("Typed ..." or "Inserted ..." with no caveat). An unverified or
 * reworded landing, or keys sent to a widget that holds no text, is not.
 */
export function textLanded(firstLine) {
  const t = String(firstLine || "");
  return /^(Typed|Inserted) /.test(t) && !/not verified|holds no text|Note: /.test(t);
}

/**
 * The note for where the tab was, or "" when nothing needs saying.
 * opts.firefox: the tab is in Firefox, where a background tab left behind
 * the person's tab gets a note (Chromium: no note, see above).
 */
export function forwardNote(tabId, action, where, opts = {}) {
  const notes = [];
  if (where.state === "selected") {
    notes.push(`(Tab ${tabId} was in the background; Familiar made it the selected tab of its window first, without raising the window.)`);
  } else if (where.state === "left" && opts.firefox) {
    if (CAPTURES.has(action)) {
      notes.push(
        `Note: tab ${tabId} is in the background of a window where another tab, not one of this agent group, is showing, so Familiar left it there. ` +
          "A background tab may be captured from an old frame, and its animations wait, so a dialog that fades in can be missing from this image. " +
          `Call set_tab_focus for tab ${tabId} to show it, then take the screenshot again.`
      );
    } else {
      notes.push(
        `Note: tab ${tabId} is in the background of a window where another tab, not one of this agent group, is showing, so Familiar left it there. ` +
          `Clicks usually still arrive. If this action had no effect, call set_tab_focus for tab ${tabId} (with focus_window: true when typing into a rich editor) and repeat it.`
      );
    }
  }
  if (where.minimized) {
    notes.push(`Note: the window of tab ${tabId} is minimized, so the page is not drawn and runs slowly. set_tab_focus with focus_window: true restores it.`);
  }
  return notes.join("\n");
}

/** The first text block of a result. */
function firstText(result) {
  const block = result && Array.isArray(result.content) ? result.content.find((c) => c && c.type === "text") : null;
  return block ? block.text : "";
}

/** The note after type, insert_text or key when the page did not have the keyboard focus. */
export function focusNote(tabId, state) {
  if (!state || state.hasFocus !== false) return "";
  return (
    `Note: the page in tab ${tabId} did not have the keyboard focus (document.hasFocus() is false: its window is not the focused window). ` +
    "Plain text fields still take the keys; rich text editors often ignore them. If the text is not there, call set_tab_focus with focus_window: true and repeat."
  );
}

/** deps (optional, for tests): sleep(ms). */
export function installTabFront(familiar, deps = {}) {
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  const focusState = async (tabId) => {
    const reply = await withinMs(familiar.core.sendContentMessage(tabId, { type: "familiarFocusState" }), 1500);
    return reply && reply.result ? reply.result : null;
  };

  familiar.wrapTools({
    id: "agent-tab-front",
    // Inside the gates, the dialog check and the change summary (so the
    // summary stays the last line), outside the media capture (100), so a
    // scaled screenshot is taken of the tab once it is showing.
    order: 160,
    filter: (name) => name === "computer",
    wrap: (name, next) => async (args, meta) => {
      const action = args && args.action;
      const tabId = tabIdOf(args);
      if (!FORWARD_ACTIONS.has(action) || tabId === null) return next(args, meta);
      if (!(await familiar.core.isInGroup(tabId))) return next(args, meta);

      let where = { state: "unknown" };
      try {
        where = await bringTabForward(chrome, tabId);
      } catch {}
      // A tab that was just selected draws its first frame before the capture
      // or the input arrives.
      if (where.state === "selected") await sleep(CAPTURES.has(action) ? 150 : 50);

      const result = await next(args, meta);
      const failed = familiar.isErrorResult(result);
      // A refused click or a failed capture is not about the tab's place;
      // a text that did not go in may well be.
      if (failed && !TEXT.has(action)) return result;
      const landed = TEXT.has(action) && !failed && textLanded(firstText(result));
      const place = landed && where.state === "left" ? { ...where, state: "shown" } : where;
      let out = appendText(result, forwardNote(tabId, action, place, { firefox: isFirefox(chrome) }));
      if (KEYBOARD.has(action) && !landed) out = appendText(out, focusNote(tabId, await focusState(tabId)));
      return out;
    }
  });
}
