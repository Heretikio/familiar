// Screenshots name the dialogs open on the page.
//
// A dialog can be in the DOM, in front of the page and taking its clicks,
// while the screenshot does not show it: it is still fading in (its opacity
// starts at 0 and the page's animation frames are paused in a tab the browser
// is not drawing), or the capture came from an older frame. read_page and find
// see it; the image alone misleads. So after computer screenshot (any scale)
// the content script lists open dialogs (an open <dialog>, a dialog role,
// aria-modal, an open popover) and the result names each with its ref,
// position and size, whether it is modal, and why it may not be visible.
//
// A hidden page gets a note that the image may be an older frame. On
// Chromium an agent tab in the person's window (the default session window)
// is always hidden and the capture is usually current, so there the note is
// added only with a symptom: a dialog drawn transparent or faint, or still
// animating.

import { isFirefox } from "../agent-window.js";
import { appendText, quoted, tabIdOf, withinMs, LIMITS } from "./util.js";

/** Is a listed dialog likely missing from the image? */
const looksUndrawn = (d) => (Number.isFinite(d.opacity) && d.opacity < 0.6) || !!d.animating;

/**
 * One line per dialog, the reasons it may be missing from the image, and what to do.
 * opts.chromium: the hidden-page note needs a symptom (see above).
 */
export function dialogsNote(state, opts = {}) {
  if (!state || typeof state !== "object") return "";
  const lines = [];
  const list = Array.isArray(state.dialogs) ? state.dialogs : [];
  if (list.length) {
    lines.push("Open on the page (read from the DOM, whether or not the image shows it):");
    for (const d of list) {
      const [x, y, w, h] = Array.isArray(d.rect) ? d.rect : [0, 0, 0, 0];
      const bits = [`${d.kind || "dialog"}${d.label ? " " + quoted(d.label, LIMITS.element) : ""} [${d.ref}] at (${x}, ${y}), ${w}x${h}`];
      if (d.modal) bits.push("modal");
      if (Number.isFinite(d.opacity) && d.opacity < 0.05) bits.push("drawn fully transparent (opacity " + d.opacity + "), so the image cannot show it yet");
      else if (Number.isFinite(d.opacity) && d.opacity < 0.6) bits.push(`drawn faint (opacity ${d.opacity})`);
      if (d.animating) bits.push("still animating");
      if (d.onScreen === false) bits.push("outside the viewport");
      lines.push(`- ${bits.join(", ")}`);
    }
    if (state.more > 0) lines.push(`- and ${state.more} more`);
    lines.push("Its controls are reachable with find, or read_page with ref_id set to its ref. If the image does not show it, wait a moment and take the screenshot again before clicking by coordinates.");
  }
  if (state.visibility === "hidden" && (!opts.chromium || list.some(looksUndrawn))) {
    lines.push(
      "Note: the page reports itself hidden (document.visibilityState is hidden: its tab is not showing, or its window is minimized or covered), " +
        "so this image may be an older frame and the page's animations are paused. set_tab_focus shows the tab."
    );
  }
  return lines.join("\n");
}

export function installScreenDialogs(familiar) {
  familiar.wrapTools({
    id: "agent-screen-dialogs",
    // Just outside the background-tab wrapper (160), so the tab is showing
    // and captured before the page is asked; inside the change summary.
    order: 170,
    filter: (name) => name === "computer",
    wrap: (name, next) => async (args, meta) => {
      const result = await next(args, meta);
      if (!args || args.action !== "screenshot" || familiar.isErrorResult(result)) return result;
      const tabId = tabIdOf(args);
      if (tabId === null || !(await familiar.core.isInGroup(tabId))) return result;
      const reply = await withinMs(familiar.core.sendContentMessage(tabId, { type: "familiarOpenDialogs", limit: 5 }), 1500);
      return appendText(result, dialogsNote(reply && reply.result, { chromium: !isFirefox(chrome) }));
    }
  });
}
