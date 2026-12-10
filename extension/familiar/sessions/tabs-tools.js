// tabs_context_mcp, tabs_create_mcp and tabs_close_mcp, per session.
//
// Same schemas and nearly the same texts as the built-ins: other packages parse
// the first JSON line of tabs_context_mcp and the "Tab ID: <n>" of
// tabs_create_mcp. What changes is whose tabs they see: only the calling
// session's. Focus is left alone throughout: these tools never bring a window
// to the front, and never select a tab in a window the person uses. (On
// Firefox a new tab is the selected tab of its group's own window, see
// selectNewTab in agent-window.js.)

import { oneLine } from "./url.js";
import { closeTabs } from "../close-tabs.js";
import { selectNewTab } from "../agent-window.js";

/**
 * Open a tab in the background next to an existing group's tabs (same window
 * when the group has any) and add it to that group. Returns the new tab id.
 */
async function openBackgroundTabIn(mgr, groupId) {
  const [sibling] = await mgr.groupTabs(groupId);
  // about:blank, not the browser's new-tab page: a chrome:// page cannot be
  // scripted or debugged, so javascript_tool and the log readers would fail
  // on the fresh tab until something navigated it.
  const props = { active: false, url: "about:blank" };
  if (sibling && sibling.windowId !== undefined) {
    props.windowId = sibling.windowId;
    if (await selectNewTab(globalThis.chrome, sibling.windowId)) props.active = true;
  }
  const { id } = await globalThis.chrome.tabs.create(props);
  await globalThis.chrome.tabs.group({ groupId, tabIds: [id] });
  return id;
}

/** The built-in tab context text, with page-controlled strings made safe. */
export function formatContext(tabs, groupId, { sessionLine = "" } = {}) {
  const entries = [];
  for (const tab of tabs) {
    entries.push({ tabId: tab.id, title: oneLine(tab.title || "Untitled", 120), url: oneLine(tab.url || "", 200) });
  }
  const lines = ["Tab Context:", "- Available tabs:"];
  entries.forEach(({ tabId, title, url }) => lines.push(`  \u2022 tabId ${tabId}: "${title}" (${url})`));
  if (sessionLine) lines.push(sessionLine);
  const head = JSON.stringify({ availableTabs: entries, tabGroupId: groupId });
  return `${head}\n\n${lines.join("\n")}\n`;
}

function tabIdsFrom(args) {
  const raw = Array.isArray(args && args.tabIds) ? args.tabIds : args && args.tabId !== undefined && args.tabId !== null ? [args.tabId] : [];
  return raw.map((v) => (typeof v === "string" ? Number(v) : v)).filter((v) => Number.isInteger(v));
}

export function installTabTools(familiar, mgr) {
  const chrome = () => globalThis.chrome;

  function sessionLine(r) {
    if (r.session === "__shared__") return "- Session: shared";
    const bypass = r.bypass ? " (DANGEROUS BYPASS MODE: this session's group is titled BYPASS)" : "";
    return `- Session: "${oneLine(r.name || r.session, 60)}"${bypass}`;
  }

  familiar.defineTool(
    "tabs_context_mcp",
    async (args, meta) => {
      const r = mgr.recordFor(meta);
      const { groupId } = await mgr.ensureGroup(r, { create: args && args.createIfEmpty === true });
      if (groupId === null) {
        return familiar.text("No MCP tab group exists for this session yet. Call again with createIfEmpty: true to get one.");
      }
      const tabs = await mgr.sessionTabs(r);
      await mgr.syncCore(r);
      return familiar.text(formatContext(tabs, r.groupId, { sessionLine: sessionLine(r) }));
    },
    "sessions"
  );

  familiar.defineTool(
    "tabs_create_mcp",
    async (args, meta) => {
      const r = mgr.recordFor(meta);
      const made = await mgr.ensureGroup(r, { create: true });
      let tabId = made.newTabId;
      if (tabId === null || tabId === undefined) tabId = await openBackgroundTabIn(mgr, made.groupId);
      const tabs = await mgr.sessionTabs(r);
      await mgr.syncCore(r);
      return familiar.text(`Created new tab. Tab ID: ${tabId}\n\n` + formatContext(tabs, r.groupId, { sessionLine: sessionLine(r) }));
    },
    "sessions"
  );

  familiar.defineTool(
    "tabs_close_mcp",
    async (args, meta) => {
      const requested = tabIdsFrom(args);
      if (requested.length === 0) {
        return familiar.text("No tab to close: pass `tabId: <number>` or `tabIds: [<number>, ...]`.");
      }
      const r = mgr.recordFor(meta);
      const mine = new Set((await mgr.sessionTabs(r)).map((t) => t.id));
      const close = [];
      const skipped = [];
      const others = [];
      // Dangerous bypass mode: any tab that exists, except Familiar's own pages.
      const bypass = typeof familiar.isBypass === "function" && familiar.isBypass(meta);
      for (const id of requested) {
        if (mine.has(id)) {
          close.push(id);
          continue;
        }
        if (bypass) {
          const info = await mgr.tabInfo(id);
          const url = info.tab ? info.tab.url || info.tab.pendingUrl || "" : "";
          if (info.tab && !url.startsWith(chrome().runtime.getURL(""))) {
            close.push(id);
            continue;
          }
        }
        skipped.push(id);
        // Name the other session only when it is live; otherwise it is just "not yours".
        const info = await mgr.tabInfo(id);
        if (info.owner && info.owner !== r) others.push({ id, owner: info.owner });
      }
      if (close.length === 0) {
        if (others.length) {
          const o = others[0];
          return familiar.error(
            "tab_not_in_session",
            `Tab ${o.id} belongs to another session ("${o.owner.session === "__shared__" ? "shared" : oneLine(o.owner.name || o.owner.session, 60)}").`,
            "Use tabs_context_mcp to list your own tabs."
          );
        }
        return familiar.text(
          `No tab was closed: [${requested.join(", ")}] not in the MCP group, so skipped. tabs_context_mcp shows which tabs are in it.`
        );
      }
      // Our debugger sessions on these tabs end here, before removal, so the
      // worker's tab-removed handler finds nothing left to clean up. (Removal
      // skips any "leave this page?" prompt.)
      const core = familiar.core;
      for (const id of close) {
        if (core && core.attachedTabs && core.attachedTabs.has(id)) {
          try {
            await chrome().debugger.detach({ tabId: id });
          } catch {}
          core.attachedTabs.delete(id);
        }
      }
      await closeTabs(chrome(), close);
      if (core && core.tabGroupTabs && typeof core.tabGroupTabs.delete === "function") {
        for (const id of close) core.tabGroupTabs.delete(id);
      }
      const head =
        `Closed ${close.length} tab(s): [${close.join(", ")}]` + (skipped.length ? `. Skipped (not in this session's group): [${skipped.join(", ")}]` : "");
      // Closing the last tab removes the group (Chrome does that); sessionTabs
      // drops the record's group id when it is gone.
      const tabs = await mgr.sessionTabs(r);
      await mgr.syncCore(r);
      if (tabs.length === 0) {
        return familiar.text(
          head + `. That was the last tab, so the browser removed the MCP tab group too (had that been the browser's last window, it would have kept one new tab so the browser stays open); tabs_context_mcp with createIfEmpty set to true makes a fresh one.`
        );
      }
      return familiar.text(head + ".\n\n" + formatContext(tabs, r.groupId, { sessionLine: sessionLine(r) }));
    },
    "sessions"
  );
}
