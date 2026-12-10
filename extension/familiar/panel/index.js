// Familiar fork, slot "panel": the worker side of the chat side panel.
//
// The side panel page runs the agent loop itself and talks to the worker over
// one port per page (name "familiar-panel"). Through it the page runs tools with
// familiar.call, the same handlers and wrappers MCP clients get, under its own
// session ("panel:<windowId>", or the session a headless shortcut run was given).
//
// This module also opens the panel: a click on the toolbar icon, the keyboard
// command, or Chrome's own "Open side panel" item in the icon's menu.

import { oneLine } from "../../sidepanel/prompt.js";

export const PORT_NAME = "familiar-panel";
export const MENU_ID = "familiar-open-panel";
export const COMMAND = "open-side-panel";

/**
 * R2: only the extension's own pages may drive the bridge. Content scripts
 * share the extension id, so the URL is what tells them apart.
 */
export function senderOk(sender, runtime) {
  if (!sender || !runtime) return false;
  let base = "";
  try {
    base = runtime.getURL("");
  } catch {
    return false;
  }
  return sender.id === runtime.id && typeof sender.url === "string" && !!base && sender.url.startsWith(base);
}

export { restrictedReason, ownPageName } from "../../sidepanel/restricted.js";
import { restrictedReason } from "../../sidepanel/restricted.js";

function openPanel(chrome, windowId) {
  if (!chrome || !chrome.sidePanel || typeof chrome.sidePanel.open !== "function") return;
  const go = (id) => {
    try {
      const p = chrome.sidePanel.open({ windowId: id });
      if (p && typeof p.catch === "function") p.catch((e) => console.warn("[familiar panel] sidePanel.open failed:", e && e.message));
    } catch (e) {
      console.warn("[familiar panel] sidePanel.open failed:", e && e.message);
    }
  };
  // Called straight from the user's gesture: no await before open(), or the
  // browser no longer counts it as a user action.
  if (Number.isInteger(windowId) && windowId >= 0) return go(windowId);
  if (chrome.windows && typeof chrome.windows.getLastFocused === "function") {
    chrome.windows.getLastFocused().then((w) => w && go(w.id), () => {});
  }
}

/**
 * Chrome itself puts "Open side panel" in the toolbar icon's menu for any
 * extension with a side panel, so Familiar adds no item of its own there.
 * Builds before this one did: their item (MENU_ID) is removed.
 */
function removeOldMenu(chrome) {
  const menus = chrome && chrome.contextMenus;
  if (!menus || typeof menus.remove !== "function") return;
  try {
    const p = menus.remove(MENU_ID, () => {
      void (chrome.runtime && chrome.runtime.lastError);
    });
    if (p && typeof p.then === "function") p.then(() => {}, () => {});
  } catch {}
}

/**
 * Make a tab usable by the chat. Only ever called for a person's action (the
 * attach when the panel opens, the "Use this tab" button): the model cannot
 * adopt tabs.
 */
export async function adoptTab(familiar, chrome, tabId, meta) {
  const core = familiar.core;
  if (!Number.isInteger(tabId)) return familiar.error("invalid_args", "adopt needs a numeric tabId.");
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return familiar.error("no_tab", `Tab ${tabId} does not exist any more.`);
  }
  const ownBase = chrome.runtime.getURL("");
  const why = restrictedReason(tab.url || tab.pendingUrl, ownBase);
  if (why) return familiar.error("not_supported", why);

  const override = familiar.getOverride("adoptTab");
  if (override) {
    try {
      const r = await override(tabId, meta);
      if (r && r.error) return familiar.error("not_supported", String(r.error));
      return familiar.text(`Tab ${tabId} is ready for this chat${r && r.groupId !== undefined ? ` (group ${r.groupId})` : ""}.`);
    } catch (e) {
      return familiar.error("tool_threw", `Could not prepare tab ${tabId}: ${e && e.message ? e.message : String(e)}`);
    }
  }

  if (await core.isInGroup(tabId)) return familiar.text(`Tab ${tabId} is already in the MCP group.`);

  let groupId = core.tabGroupId;
  if (groupId !== null && groupId !== undefined) {
    let group = null;
    try {
      group = await chrome.tabGroups.get(groupId);
    } catch {
      group = null;
    }
    if (group) {
      if (group.windowId !== undefined && tab.windowId !== undefined && group.windowId !== tab.windowId) {
        // tabs.group() would MOVE the person's tab into the other window.
        return familiar.error(
          "not_supported",
          `The MCP tab group is in another window, and adding this tab would move it there.`,
          "Open the chat panel in the window that holds the MCP group, or drag this tab into that group."
        );
      }
      await chrome.tabs.group({ tabIds: [tabId], groupId });
      try {
        core.tabGroupTabs.add(tabId);
      } catch {}
      return familiar.text(`Tab ${tabId} added to the MCP group.`);
    }
    // The remembered group is gone: start a new one below.
  }
  groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
  try {
    await chrome.tabGroups.update(groupId, { title: "Familiar", color: "blue" });
  } catch {}
  core.tabGroupId = groupId;
  core.tabGroupTabs = new Set([tabId]);
  return familiar.text(`Tab ${tabId} is now in a new MCP group.`);
}

/**
 * Session lifecycle events (R9), for the sessions this bridge owns.
 *
 * The bridge owns "panel:<windowId>": it says session:joined when the first
 * page of that window connects and session:gone when the last one leaves (a
 * panel and a second copy of it in a tab share the session, so the events are
 * counted, not sent per port).
 *
 * A headless shortcut run borrows its session from whoever started the run:
 * a schedule (the shortcuts package says joined and gone around the run
 * itself) or the MCP client that called shortcuts_execute (alive well after
 * the run). Saying session:gone for a borrowed session would make the other
 * packages forget a session that is still in use (its permission grants and
 * plan, its tab group), so a headless port sends no session events at all.
 */
function sessionEvents(familiar) {
  const ports = new Map(); // session -> number of connected pages
  return {
    join(session, sessionName) {
      const n = ports.get(session) || 0;
      ports.set(session, n + 1);
      if (n === 0) familiar.emit("session:joined", { session, sessionName, source: "panel" });
    },
    leave(session) {
      const n = ports.get(session) || 0;
      if (n > 1) {
        ports.set(session, n - 1);
        return;
      }
      if (n === 1) {
        ports.delete(session);
        familiar.emit("session:gone", { session });
      }
    }
  };
}

function handlePort(familiar, chrome, port, events) {
  let session = null;
  let sessionName = null;
  let headless = false;
  let owned = false; // true while this port counts towards a "panel:" session
  const post = (m) => {
    try {
      port.postMessage(m);
    } catch {}
  };
  const leave = () => {
    if (session && owned) events.leave(session);
    owned = false;
  };

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    // Keep-alive from the page (see bridge-client.js): receiving it is the
    // whole point, there is nothing to answer.
    if (msg.type === "ping") return;
    if (msg.type === "hello") {
      const prev = session;
      const prevOwned = owned;
      if (typeof msg.session === "string" && msg.session) {
        // Headless shortcut run: the session comes from the run's URL.
        session = msg.session.slice(0, 200);
        sessionName = typeof msg.sessionName === "string" && msg.sessionName ? msg.sessionName.slice(0, 120) : "Shortcut run";
        headless = true;
      } else {
        const w = Number(msg.windowId);
        session = `panel:${Number.isInteger(w) ? w : "unknown"}`;
        sessionName = "Chat";
        headless = false;
      }
      const nowOwned = !headless;
      if (prev !== session || prevOwned !== nowOwned) {
        if (prev && prevOwned) events.leave(prev);
        owned = nowOwned;
        if (owned) events.join(session, sessionName);
      }
      post({ type: "hello_ack", session, sessionName, tools: familiar.toolNames(), modules: familiar.modules() });
      return;
    }
    if (msg.type === "call" || msg.type === "adopt") {
      const callId = msg.callId;
      if (!session) {
        post({ type: "result", callId, result: familiar.error("invalid_args", "Say hello on the port before calling tools.") });
        return;
      }
      const meta = { source: "panel", session, sessionName };
      if (msg.type === "call") {
        const tool = typeof msg.tool === "string" ? msg.tool : "";
        Promise.resolve(familiar.call(tool, msg.args && typeof msg.args === "object" ? msg.args : {}, meta)).then(
          (result) => post({ type: "result", callId, result }),
          (e) => post({ type: "result", callId, result: familiar.error("tool_threw", String(e && e.message ? e.message : e)) })
        );
        return;
      }
      if (headless) {
        // A shortcut run uses the tab it was given; it never takes a new one.
        post({ type: "result", callId, result: familiar.error("not_supported", "A shortcut run cannot adopt tabs.") });
        return;
      }
      adoptTab(familiar, chrome, Number(msg.tabId), meta).then(
        (result) => post({ type: "result", callId, result }),
        (e) => post({ type: "result", callId, result: familiar.error("tool_threw", String(e && e.message ? e.message : e)) })
      );
    }
  });
  port.onDisconnect.addListener(() => {
    void (chrome.runtime && chrome.runtime.lastError);
    leave();
    session = null;
  });
}

export function install(familiar) {
  const chrome = globalThis.chrome;
  if (!chrome || !chrome.runtime) throw new Error("chrome.runtime is not available");

  // Keep chrome.storage.local (the chat key, the recorder's key) out of
  // content scripts. None of this extension's content scripts read it.
  try {
    const local = chrome.storage && chrome.storage.local;
    if (local && typeof local.setAccessLevel === "function") {
      const p = local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  } catch {}

  // A click on the toolbar icon opens the panel. Recording starts and stops
  // from the icon's right-click menu and its own keyboard command (recorder).
  try {
    if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === "function") {
      const p = chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  } catch {}

  if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(() => removeOldMenu(chrome));
  removeOldMenu(chrome);
  if (chrome.commands && chrome.commands.onCommand) {
    chrome.commands.onCommand.addListener((command, tab) => {
      if (command === COMMAND) openPanel(chrome, tab && tab.windowId);
    });
  }

  const events = sessionEvents(familiar);
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== PORT_NAME) return;
    if (!senderOk(port.sender, chrome.runtime)) return;
    handlePort(familiar, chrome, port, events);
  });
}
