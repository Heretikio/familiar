// wait_for: wait for a condition instead of a fixed sleep.
//
// "computer wait 3" either waits too long or not long enough. wait_for polls
// every 250 ms until some text appears, some text goes away or the URL
// contains a string, and answers as soon as it holds (at most 30 s).
//
// wait_for_selector does the same for a CSS selector: until an element
// matching it (and holding some text, if asked) is on the page and visible,
// or until none is left (gone). It answers with the first match's ref and
// click point, so the next step can act on it at once.

import { notInGroup, oneLine, tabIdOf, LIMITS } from "./util.js";

export const POLL_MS = 250;
export const MAX_TIMEOUT_S = 30;

function describeConditions({ text, text_gone, url_contains }) {
  const parts = [];
  // The caller's own words, but they come back in an error line: keep them short and on one line.
  if (text) parts.push(`text "${oneLine(text, LIMITS.element)}" visible`);
  if (text_gone) parts.push(`text "${oneLine(text_gone, LIMITS.element)}" gone`);
  if (url_contains) parts.push(`URL containing "${oneLine(url_contains, LIMITS.url)}"`);
  return parts.join(" and ");
}

/** The success line of wait_for_selector. */
export function selectorMetText(selector, state, ms, gone) {
  const sel = `"${oneLine(selector, LIMITS.element)}"`;
  if (gone) return `No visible element matches ${sel} any more (after ${ms} ms).`;
  const n = state.count;
  let line = `Found ${n} visible element${n === 1 ? "" : "s"} matching ${sel} after ${ms} ms.`;
  const f = state.first;
  if (f) {
    const name = f.label ? ` "${oneLine(f.label, LIMITS.element)}"` : "";
    line += ` First: ${f.role || f.tag}${name} [${f.ref}] at (${f.x}, ${f.y})${f.offViewport ? " [OFF-VIEWPORT]" : ""}.`;
  }
  return line;
}

/** deps (optional, for tests): now() and sleep(ms). */
export function installWait(familiar, deps = {}) {
  const now = deps.now || (() => Date.now());
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  familiar.defineTool(
    "wait_for",
    async (args = {}) => {
      const tabId = tabIdOf(args);
      const str = (v) => (typeof v === "string" && v.trim() ? v : null);
      const cond = { text: str(args.text), text_gone: str(args.text_gone), url_contains: str(args.url_contains) };
      if (!cond.text && !cond.text_gone && !cond.url_contains) {
        return familiar.error("invalid_args", "wait_for needs at least one of text, text_gone or url_contains.", 'For example {"tabId": 1, "text": "Order confirmed"}.');
      }
      if (tabId === null) return familiar.error("invalid_args", "wait_for needs tabId (a number).", "Pass the tabId from tabs_context_mcp.");
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);

      let timeoutS = Number(args.timeout_s);
      if (!Number.isFinite(timeoutS) || timeoutS <= 0) timeoutS = 10;
      timeoutS = Math.min(timeoutS, MAX_TIMEOUT_S);

      const hasText = async (t) => {
        try {
          const resp = await familiar.core.sendContentMessage(tabId, { type: "familiarHasText", text: t });
          return resp && resp.result ? !!resp.result.found : null;
        } catch {
          return null; // page between documents: not known yet, poll again
        }
      };

      const check = async () => {
        if (cond.url_contains) {
          let url = "";
          try {
            const tab = await chrome.tabs.get(tabId);
            url = tab.url || "";
          } catch {
            return false;
          }
          if (!url.includes(cond.url_contains)) return false;
        }
        if (cond.text && (await hasText(cond.text)) !== true) return false;
        if (cond.text_gone && (await hasText(cond.text_gone)) !== false) return false;
        return true;
      };

      const start = now();
      for (;;) {
        if (await check()) return familiar.text(`Condition met after ${Math.max(0, Math.round(now() - start))} ms.`);
        if (now() - start + POLL_MS > timeoutS * 1000) break;
        await sleep(POLL_MS);
      }
      return familiar.error(
        "timeout",
        `${describeConditions(cond)} not met after ${timeoutS} s.`,
        `Take a screenshot or read the page to see where it is, then wait again (timeout_s up to ${MAX_TIMEOUT_S}) or change course.`
      );
    },
    "agent"
  );

  familiar.defineTool(
    "wait_for_selector",
    async (args = {}) => {
      const tabId = tabIdOf(args);
      const selector = typeof args.selector === "string" ? args.selector.trim() : "";
      if (!selector) return familiar.error("invalid_args", "wait_for_selector needs selector, a CSS selector.", 'For example {"tabId": 1, "selector": "div[role=dialog] button[type=submit]"}.');
      if (tabId === null) return familiar.error("invalid_args", "wait_for_selector needs tabId (a number).", "Pass the tabId from tabs_context_mcp.");
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);

      const text = typeof args.text === "string" && args.text.trim() ? args.text : "";
      const visible = args.visible !== false && args.visible !== "false";
      const gone = args.gone === true || args.gone === "true";
      let timeoutS = Number(args.timeout_s);
      if (!Number.isFinite(timeoutS) || timeoutS <= 0) timeoutS = 10;
      timeoutS = Math.min(timeoutS, MAX_TIMEOUT_S);

      const probe = async () => {
        try {
          const resp = await familiar.core.sendContentMessage(tabId, { type: "familiarSelectorState", selector, text, visible });
          return resp && resp.result ? resp.result : null;
        } catch {
          return null; // page between documents: not known yet, poll again
        }
      };

      const start = now();
      let last = null;
      for (;;) {
        const state = await probe();
        if (state && state.error) {
          return familiar.error("invalid_args", `wait_for_selector: ${oneLine(state.error, 200)}.`, "Pass a CSS selector as document.querySelector takes it, such as \"#post-title\" or \"form button[type=submit]\".");
        }
        if (state) {
          last = state;
          const met = gone ? state.count === 0 : state.count > 0;
          if (met) return familiar.text(selectorMetText(selector, state, Math.max(0, Math.round(now() - start)), gone));
        }
        if (now() - start + POLL_MS > timeoutS * 1000) break;
        await sleep(POLL_MS);
      }
      const sel = `"${oneLine(selector, LIMITS.element)}"`;
      const withText = text ? ` holding the text "${oneLine(text, LIMITS.element)}"` : "";
      let detail;
      // Not one probe was answered: nothing is known about the matches.
      if (!last) {
        return familiar.error(
          "timeout",
          `The page in tab ${tabId} did not answer the check for ${sel}${withText} in ${timeoutS} s, so whether anything matches is not known.`,
          "It may be a page Familiar cannot read (a browser page, a PDF viewer), or one that kept navigating. Take a screenshot or call read_page to see where it is, then wait again or change course."
        );
      }
      if (gone) detail = `${last.count} visible element${last.count === 1 ? "" : "s"} still match${last.count === 1 ? "es" : ""} ${sel}${withText} after ${timeoutS} s.`;
      else if (last.matched > 0 && visible) detail = `${last.matched} element${last.matched === 1 ? "" : "s"} match ${sel}${withText}, but none is visible after ${timeoutS} s (hidden, no size, or fully transparent).`;
      else detail = `No element matches ${sel}${withText} after ${timeoutS} s.`;
      return familiar.error(
        "timeout",
        detail,
        `Take a screenshot or call find to see where the page is, then wait again (timeout_s up to ${MAX_TIMEOUT_S}), pass visible: false to accept hidden matches, or change course.`
      );
    },
    "agent"
  );
}
