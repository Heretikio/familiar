// Change summary: after an action, say what it changed.
//
// A small model that clicked a link otherwise has to spend a screenshot or a
// read_page just to learn the URL moved, a new tab opened or a dialog
// appeared. With action_feedback=changes (the default) the action's own
// result carries one line when something changed, and nothing otherwise.
//
// Every page-controlled string (title, URL, dialog text) goes through oneLine
// and is printed in double quotes (review rule R4): this line sits outside any
// untrusted-content wrapper.

import { configReady, quoted, tabIdOf, LIMITS, appendText } from "./util.js";

const COMPUTER_ACTION = /click|type|key|drag|scroll/;

/** Does this call get a change summary? */
export function observed(name, args) {
  if (name === "form_input" || name === "navigate" || name === "javascript_tool") return true;
  if (name === "computer") return typeof (args && args.action) === "string" && COMPUTER_ACTION.test(args.action);
  return false;
}

/**
 * The summary text, or "" for nothing. before/after: { url, title } (after
 * may be null when the tab closed); newTabs: [{ id, url }]; dialog: the
 * dialog that opened during the call, or null.
 */
export function summarize(mode, before, after, newTabs = [], dialog = null) {
  if (mode === "off" || !before) return "";
  const parts = [];
  if (!after) parts.push("the tab was closed");
  else {
    if ((before.url || "") !== (after.url || "")) parts.push(`URL ${quoted(before.url, LIMITS.url)} -> ${quoted(after.url, LIMITS.url)}`);
    if ((before.title || "") !== (after.title || "")) parts.push(`title ${quoted(before.title, LIMITS.title)} -> ${quoted(after.title, LIMITS.title)}`);
  }
  for (const t of newTabs) parts.push(`new tab opened: tabId ${t.id} (${quoted(t.url || t.pendingUrl || "about:blank", LIMITS.url)})`);
  if (dialog) parts.push(`a JavaScript ${dialog.type} dialog opened: ${quoted(dialog.message, LIMITS.dialog)}`);
  if (parts.length) return `Page changed: ${parts.join("; ")}`;
  if (mode === "always" && after) return `Page: ${quoted(after.title || "Untitled", LIMITS.title)} (${quoted(after.url, LIMITS.url)})`;
  return "";
}

export function installObserve(familiar) {
  // Tabs opened by another tab, newest last. Kept short: only tabs opened
  // during a running call matter.
  const created = [];
  let seq = 0;
  try {
    chrome.tabs.onCreated.addListener((tab) => {
      if (!tab || typeof tab.openerTabId !== "number") return;
      created.push({ seq: ++seq, id: tab.id, opener: tab.openerTabId, url: tab.url || tab.pendingUrl || "" });
      if (created.length > 50) created.splice(0, created.length - 50);
    });
  } catch {}

  const snapshot = async (tabId) => {
    try {
      const t = await chrome.tabs.get(tabId);
      // pendingUrl: a click on a link has started a navigation that has not
      // committed yet. That is the change the caller wants to hear about.
      return { url: t.pendingUrl || t.url || "", title: t.title || "" };
    } catch {
      return null;
    }
  };

  familiar.wrapTools({
    id: "agent-observe",
    order: 200,
    wrap: (name, next) => {
      if (familiar.isComposite(name)) return next;
      return async (args, meta) => {
        if (!observed(name, args) || (meta && meta.parent === "browser_batch")) return next(args, meta);
        const tabId = tabIdOf(args);
        await configReady(familiar);
        let mode = "off";
        try {
          mode = familiar.config(tabId === null ? undefined : tabId).action_feedback;
        } catch {}
        if (tabId === null || mode === "off") return next(args, meta);
        // R1: chrome.tabs on args.tabId only for a tab in the MCP group.
        if (!(await familiar.core.isInGroup(tabId))) return next(args, meta);

        const before = await snapshot(tabId);
        const seqBefore = seq;
        const dialogState = familiar.getOverride("dialogState");
        const dialogBefore = dialogState ? dialogState(tabId) : null;

        const result = await next(args, meta);
        if (familiar.isErrorResult(result)) return result;

        const after = await snapshot(tabId);
        const newTabs = created.filter((c) => c.seq > seqBefore && c.opener === tabId).map((c) => ({ id: c.id, url: c.url }));
        // Show the URL the new tab has by now, when it is known.
        for (const t of newTabs) {
          const s = await snapshot(t.id);
          if (s && s.url) t.url = s.url;
        }
        const dialogAfter = dialogState ? dialogState(tabId) : null;
        const dialog = dialogAfter && !dialogBefore ? dialogAfter : null;
        return appendText(result, summarize(mode, before, after, newTabs, dialog));
      };
    }
  });
}
