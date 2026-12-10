// Human checks: say so when a page is a captcha or bot check.
//
// navigate used to report "Navigated to .../checkpoint/continue" as if the
// page asked for had loaded. After navigate, get_page_text and read_page, the
// content script looks for the signs of a "prove you are human" page
// (familiarHumanCheck in content.js: the address, the title, phrases on a
// short page, visible reCAPTCHA / hCaptcha / Turnstile frames) and, when it
// finds one, the result gets a note with the ref of the checkbox, frame or
// button a person would use. Nothing here clicks it.
//
// Wrapper order 750: outside the untrusted-content markers (700), because the
// note is Familiar's own words (fixed phrases, a ref and coordinates, no page
// text), and inside the permission gate (800), so it runs only for a call
// that was allowed.

import { appendText, tabIdOf } from "./util.js";

export const HUMAN_CHECK_TOOLS = new Set(["navigate", "get_page_text", "read_page"]);
const ASK_MS = 1500;

/** The note for a verdict from the content script, or "" when there is none. */
export function humanCheckNote(found) {
  if (!found || (found.kind !== "page" && found.kind !== "widget")) return "";
  const reasons = Array.isArray(found.reasons) && found.reasons.length ? ` (signs: ${found.reasons.map((r) => String(r).slice(0, 60)).join(", ")})` : "";
  const c = found.control;
  let where = "";
  if (c && typeof c.ref === "string" && /^ref_\d+$/.test(c.ref)) {
    const at = Array.isArray(c.coordinates) && c.coordinates.length === 2 && c.coordinates.every(Number.isFinite) ? ` at (${c.coordinates[0]}, ${c.coordinates[1]})` : "";
    const off = c.offViewport ? " (off screen: scroll_to it first)" : "";
    if (c.role === "frame") where = ` The check sits in a frame, ${c.ref}${at}${off}; its checkbox is inside the frame, usually near the left edge.`;
    else if (c.role === "checkbox") where = ` The checkbox is ${c.ref}${at}${off}.`;
    else where = ` The button to go on is probably ${c.ref}${at}${off}.`;
  } else if (found.kind === "page") {
    where = " find could not name a checkbox or button for it; take a screenshot to see it.";
  }
  if (found.kind === "widget") {
    return `Note: this page contains a human check (a captcha)${reasons}.${where} A form on it may need it done before it can be sent. Familiar does not click it for you.`;
  }
  return (
    `Note: this page looks like a human check (a captcha or bot check), not the page that was asked for${reasons}.${where} ` +
    "Familiar does not click it for you. If the user wants you to go on, click it yourself (computer left_click with the ref) and read the page again; a puzzle or image challenge needs the user."
  );
}

/** The tab a result is about: args.tabId, or the one navigate picked itself. */
function tabOf(name, args, result) {
  const id = tabIdOf(args);
  if (id !== null) return id;
  if (name !== "navigate") return null;
  const text = (result && result.content && result.content[0] && result.content[0].text) || "";
  const m = /\bTab ID: (\d+)\b/.exec(text);
  return m ? Number(m[1]) : null;
}

export function installHumanCheck(familiar, deps = {}) {
  const askMs = deps.askMs || ASK_MS;
  async function ask(tabId) {
    const core = familiar.core;
    if (!core || typeof core.sendContentMessage !== "function") return null;
    let timer = null;
    try {
      const answer = await Promise.race([
        Promise.resolve(core.sendContentMessage(tabId, { type: "familiarHumanCheck" })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), askMs);
        })
      ]);
      return answer && answer.result ? answer.result : null;
    } catch {
      // A browser page, a stale content script, a tab that went away: no note.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  familiar.wrapTools({
    id: "agent-human-check",
    order: 750,
    filter: (name) => HUMAN_CHECK_TOOLS.has(name),
    wrap: (name, next) => async (args, meta) => {
      const result = await next(args, meta);
      if (familiar.isErrorResult(result)) return result;
      const tabId = tabOf(name, args, result);
      if (tabId === null) return result;
      try {
        if (!(await familiar.core.isInGroup(tabId))) return result;
      } catch {
        return result;
      }
      return appendText(result, humanCheckNote(await ask(tabId)));
    }
  });
}
