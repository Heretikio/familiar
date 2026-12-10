// Familiar, slot "sessions": per-session tab groups, the central tab
// guard, navigate hygiene, this browser's identity on a shared bridge,
// browser_status, and window_map for Familiar for Mac.
//
// The gate (wrapper order 900, outermost) runs before every tool:
//   (a) a tab in no managed group is refused ("Tab N is not in the MCP group."),
//       for every tool, including tools other packages wrote, so no package
//       can drive the person's own tabs by forgetting its own check;
//   (b) the extension's own pages are refused while protect_own_pages is on;
//   (c) in per_session mode, a tab of another LIVE session is refused.
// A tab in an unowned MCP group (from shared mode or an ended session)
// is claimed by the caller. After a reload of the extension, the first result
// of a session whose tabs could not all be put back says which ones.

import { createGroupManager, SHARED, SWEEP_ALARM, EXPIRE_ALARM } from "./groups.js";
import { installTabTools } from "./tabs-tools.js";
import { installNavigate } from "./navigate.js";
import { installStatus } from "./status.js";
import { installWindowMap, WINDOW_MAP } from "./window-map.js";
import { createIdentity, DEVICE_KEY } from "./identity.js";
import { isOwnUrl, oneLine, MESSAGES } from "./url.js";

// Tools that may name a tab without it having to be in a managed group:
// settings and diagnostics take tabId as a filter or a scope, and
// tabs_close_mcp does its own per-session check.
export const GATE_EXEMPT = new Set(["get_config", "set_config", "debug", "debug_timings", "shortcuts_list", "tabs_close_mcp"]);

const bool = (v) => typeof v === "boolean";

export const SETTINGS = {
  session_isolation: {
    description:
      'Tab groups per session: "per_session" (default; each MCP session gets its own group and cannot act on another live session\'s tabs) or "shared" (one MCP group for everyone).',
    default: "per_session",
    validate: (v) => v === "per_session" || v === "shared"
  },
  session_tab_cleanup: {
    description: 'What happens to a session\'s group after the session ends: "keep", "collapse" (default: collapse, grey, title marked ended) or "close" (close its tabs). Tabs you handed over are never closed.',
    default: "collapse",
    validate: (v) => v === "keep" || v === "collapse" || v === "close"
  },
  session_cleanup_grace_s: {
    description: "Seconds to wait after a session disconnects before cleaning up its group, in case it reconnects (0 to 600, default 120).",
    default: 120,
    validate: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 600
  },
  session_window: {
    description:
      'Where a new agent tab group opens: "current" (default) in the window you last used, next to your own tabs; "shared" in one agent window that every session shares (opened unfocused when none is left), each session with its own group. Not used on Firefox, where every group gets a window of its own.',
    default: "current",
    validate: (v) => v === "current" || v === "shared"
  },
  session_new_window: {
    description: 'Older form of session_window, still read when session_window is not set: false means "current", true means "shared".',
    default: null,
    validate: bool
  },
  ended_group_ttl_min: {
    description:
      "Minutes an ended session's group stays before it is tidied by itself: its blank and local tabs are closed, every other tab is taken out of the group and kept open. 0 turns this off. Default 60.",
    default: 60,
    validate: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 10080
  },
  session_activity_indicator: {
    description: "Colour a session's tab group yellow while its agent is working (default true).",
    default: true,
    validate: bool
  },
  protect_own_pages: {
    description: "Refuse every tool on Familiar's own extension pages (settings, prompts), so a page or model cannot approve prompts or read the stored key through them (default true).",
    default: true,
    validate: bool
  },
  navigate_file_urls: {
    description:
      "Allow navigate to open file: URLs. Default true in the open profile, false in standard and strict. While on, an agent can read any local file the browser can open.",
    default: true,
    validate: bool
  },
  navigate_javascript_urls: {
    description:
      "Allow navigate to open javascript: URLs, which run code in the current page. Default true in the open profile, false in standard and strict (javascript_tool runs code either way).",
    default: true,
    validate: bool
  }
};

/** How another session is named in a refusal: its name, else its id. */
export function ownerLabel(r) {
  if (r.session === SHARED) return "shared";
  return oneLine(r.name || r.session, 60);
}

function senderOk(chrome, sender) {
  try {
    return (
      !!sender &&
      sender.id === chrome.runtime.id &&
      typeof sender.url === "string" &&
      sender.url.startsWith(chrome.runtime.getURL(""))
    );
  } catch {
    return false;
  }
}

/**
 * Build the whole module. install() uses the real clock; tests pass a fake one
 * through deps ({ now, setTimeout, clearTimeout, loadCapMs }).
 */
export function createSessions(familiar, deps = {}) {
  const chrome = deps.chrome || globalThis.chrome;

  for (const [key, spec] of Object.entries(SETTINGS)) familiar.registerConfig(key, spec);
  // Security settings are read without a tab id, so a per-tab override cannot weaken them.
  const config = () => familiar.config();

  const mgr = createGroupManager({
    chrome,
    config,
    core: () => familiar.core,
    now: deps.now,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
    // session:ended (not session:gone, which this module itself listens to).
    onEnded: (session, source) => familiar.emit("session:ended", { session, source })
  });
  const identity = createIdentity(familiar, { chrome, now: deps.now });

  // ---- overrides ----------------------------------------------------------
  familiar.setOverride("isInGroup", (tabId) => mgr.isInManagedGroup(tabId));

  // May this caller see the tab's title and URL? (browser_batch's closing
  // "Now on" line.) The same rule as the gate: bypass sees any tab, else the
  // tab must be in a managed group that is unowned or the caller's own.
  familiar.setOverride("tabVisibleTo", async (tabId, meta) => {
    if (familiar.isBypass(meta)) return true;
    const info = await mgr.tabInfo(tabId);
    if (!info.managed) return false;
    return !info.owner || info.owner === mgr.recordFor(meta || {});
  });

  familiar.setOverride("adoptTab", async (tabId, meta) => {
    const tab = await chrome.tabs.get(Number(tabId));
    if (config().protect_own_pages !== false && isOwnUrl(tab.url || tab.pendingUrl || "", chrome.runtime.getURL(""))) {
      throw new Error(MESSAGES.OWN_PAGE_MESSAGE);
    }
    const r = mgr.recordFor(meta || {});
    return mgr.adopt(r, tab);
  });

  // ---- tools --------------------------------------------------------------
  installTabTools(familiar, mgr);
  installNavigate(familiar, mgr, { loadCapMs: deps.loadCapMs, setTimeout: deps.navSetTimeout, clearTimeout: deps.navClearTimeout });
  installStatus(familiar, mgr, identity);
  installWindowMap(familiar, mgr, identity, { chrome });

  // switch_browser is answered by the native host now (host/native/sessions.js)
  // and never reaches the extension from an MCP client. The built-in released
  // the native port for 15 s, which would cut every session off; an in-browser
  // caller (side panel, batch) gets this instead.
  familiar.defineTool(
    "switch_browser",
    async () =>
      familiar.text(
        "switch_browser is handled by the MCP bridge, not inside the browser. From an MCP client use list_connected_browsers and select_browser (or switch_browser) to choose a browser."
      ),
    "sessions"
  );

  // ---- the gate -----------------------------------------------------------
  async function gate(name, args, meta, r) {
    if (!args || GATE_EXEMPT.has(name)) return null;
    let tabId = args.tabId;
    if (tabId === undefined || tabId === null) return null; // the call names no tab
    // Any string a tool might turn into a tab id with Number() ("12", " 12",
    // "1e1", "0x10") is checked as that number, not waved through.
    if (typeof tabId === "string" && tabId.trim() !== "") tabId = Number(tabId);
    // Anything else that is not a whole number ([12], true, 1.5, "abc") is
    // refused here. The MCP server's schema never lets such a value through,
    // but browser_batch items, shortcut steps and the side panel are not
    // checked against a schema, and a built-in handler that coerces the value
    // itself would otherwise act on a tab neither gate looked at.
    if (typeof tabId !== "number" || !Number.isInteger(tabId)) {
      return familiar.error("invalid_args", `tabId must be a whole number (got ${oneLine(JSON.stringify(args.tabId) ?? String(args.tabId), 40)}).`, "Use tabs_context_mcp to list your tabs.");
    }

    const info = await mgr.tabInfo(tabId);
    const bypass = familiar.isBypass(meta);
    // Dangerous bypass mode: any tab of the browser, except the extension's
    // own pages, whatever protect_own_pages says (that is what keeps a
    // session from turning bypass on for everyone).
    if (bypass) {
      if (!info.tab) return familiar.text(`Tab ${tabId} does not exist.`);
      const where = info.tab.url || info.tab.pendingUrl || "";
      if (isOwnUrl(where, chrome.runtime.getURL(""))) {
        return familiar.error("not_supported", MESSAGES.OWN_PAGE_MESSAGE, "Familiar's own pages stay refused in bypass mode too.");
      }
      return null;
    }
    // (a) the central group check, in shared mode too.
    if (!info.managed) return familiar.text(`Tab ${tabId} is not in the MCP group.`);
    // (b) the extension's own pages.
    const c = config();
    const url = (info.tab && (info.tab.url || info.tab.pendingUrl)) || "";
    if (c.protect_own_pages !== false && isOwnUrl(url, chrome.runtime.getURL(""))) {
      return familiar.error("not_supported", MESSAGES.OWN_PAGE_MESSAGE, "Tools cannot drive this page while protect_own_pages is on.");
    }
    // (c) isolation between live sessions. In shared mode every MCP client
    // is the one shared session, so another live owner there is a session of
    // its own kind (the side panel, a schedule, a shortcut run): refused too.
    if (info.owner && info.owner !== r) {
      return familiar.error(
        "tab_not_in_session",
        `Tab ${tabId} belongs to another session ("${ownerLabel(info.owner)}").`,
        "Use tabs_context_mcp to list your own tabs."
      );
    }
    if (!info.owner) await mgr.claimGroupOf(r, info.tab.groupId);
    return null;
  }

  familiar.wrapTools({
    id: "sessions-gate",
    order: 900,
    wrap: (name, next) => {
      if (familiar.isComposite(name)) return next;
      return async (args, meta) => {
        const m = meta || {};
        await mgr.ready;
        const r = mgr.recordFor(m);
        await mgr.touch(r);
        mgr.beginCall(r);
        let allowed = null;
        // After a reload of the extension: tabs that could not be put back
        // into this session's group, said once, on whatever comes next.
        // Not on window_map: its JSON is read by programs (Familiar for Mac,
        // the MCP server's native dialog check), never shown to the agent.
        const withNote = (result) => {
          if (name === WINDOW_MAP) return result;
          const note = mgr.takeRestoreNote(r);
          if (!note) return result;
          const content = Array.isArray(result && result.content) ? result.content.slice() : [];
          content.push({ type: "text", text: note });
          return { ...result, content };
        };
        try {
          const refused = await gate(name, args, m, r);
          if (refused) return withNote(refused);
          if (familiar.isBypass(m)) {
            // A session started with the launch flag carries BYPASS on its
            // group; the global toggle shows on the extension's badge instead.
            if (m.bypass === true) await mgr.markBypass(r);
            const id = args && args.tabId !== undefined && args.tabId !== null ? Number(args.tabId) : NaN;
            if (Number.isInteger(id)) {
              allowed = id;
              mgr.allowBypassTab(id);
            }
          }
          const core = familiar.core;
          if (core && core.tabGroupId !== r.groupId) await mgr.syncCore(r);
          return withNote(await next(args, meta));
        } finally {
          if (allowed !== null) mgr.releaseBypassTab(allowed);
          mgr.endCall(r);
        }
      };
    }
  });

  // ---- lifecycle: MCP clients ---------------------------------------------
  // The registry keeps ONE handler per native message type, and another module
  // (or a test) may already listen for client_joined / client_gone. Chain in
  // front of the dispatcher instead of replacing whoever claimed them.
  const tapped = { client_joined: (msg) => mgr.joined(msg), client_gone: (msg) => mgr.gone(msg) };
  const dispatch = familiar.handleNativeMessage;
  familiar.handleNativeMessage = function (msg) {
    const mine = msg && tapped[msg.type];
    if (mine) {
      try {
        const p = mine(msg);
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {}
    }
    const theirs = dispatch.call(this, msg);
    return theirs || !!mine;
  };

  familiar.onNativeMessage("connect_request", (msg) => identity.onConnectRequest(msg));
  familiar.onNativeMessage("connect_closed", (msg) => identity.onConnectClosed(msg));
  // From the operator (node host/doctor.js --tidy) through the native host, never from a tool:
  // the same tidy as the Sessions page button, answered with its counts.
  familiar.onNativeMessage("tidy_groups", async (msg) => {
    let result;
    try {
      result = { ok: true, ...(await mgr.tidyEnded()) };
    } catch (e) {
      result = { ok: false, error: String((e && e.message) || e) };
    }
    if (familiar.core) familiar.core.postToHost({ id: msg.id, type: "tidy_ack", result });
  });

  familiar.on("native:connect", () => {
    mgr.nativeConnected().catch(() => {});
    identity.hello().catch(() => {});
  });
  // native:disconnect: nothing. The host restarting is not a session ending.

  // ---- lifecycle: sessions that are not MCP clients (panel, shortcuts) ----
  familiar.on("session:joined", (p) => mgr.joined({ session: p && p.session, sessionName: p && p.sessionName, source: p && p.source }));
  familiar.on("session:gone", (p) => mgr.gone({ session: p && p.session }));

  // ---- chrome listeners (registered synchronously, MV3 wakes on them) -----
  try {
    chrome.tabGroups.onRemoved.addListener((g) => mgr.onGroupRemoved(g));
  } catch {}
  try {
    // A browser start (not a reload of the extension): the saved tab ids are from the last run.
    if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => mgr.onBrowserStartup());
  } catch {}
  try {
    chrome.tabs.onRemoved.addListener((tabId) => mgr.onTabRemoved(tabId));
  } catch {}
  try {
    if (chrome.alarms && chrome.alarms.onAlarm) {
      // Every 5 minutes: tidy ended groups whose ended_group_ttl_min ran out.
      try {
        chrome.alarms.create(EXPIRE_ALARM, { periodInMinutes: 5 });
      } catch {}
      chrome.alarms.onAlarm.addListener((a) => {
        if (a && a.name === SWEEP_ALARM) mgr.sweep().catch(() => {});
        if (a && a.name === EXPIRE_ALARM) mgr.expireEnded().catch(() => {});
      });
    }
  } catch {}
  try {
    if (chrome.notifications) {
      chrome.notifications.onButtonClicked.addListener((id) => identity.onButton(id));
      chrome.notifications.onClicked.addListener((id) => identity.onButton(id));
    }
  } catch {}
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      // The settings page renamed this browser (or storage was edited): tell the host.
      if (area === "local" && changes[DEVICE_KEY] && identity.differs(changes[DEVICE_KEY].newValue)) {
        identity.forget();
        if (familiar.core && familiar.core.nativePort) identity.hello().catch(() => {});
      }
    });
  } catch {}

  // ---- settings page ------------------------------------------------------
  async function pageState() {
    const d = await identity.device();
    const c = config();
    const settings = {};
    for (const key of Object.keys(SETTINGS)) settings[key] = c[key];
    const sessions = [];
    for (const s of mgr.list()) {
      if (s.session === SHARED && s.groupId === null) continue;
      const r = mgr.records.get(s.session);
      const tabs = r ? await mgr.sessionTabs(r) : [];
      sessions.push({
        session: s.session,
        name: s.name,
        source: s.source,
        state: s.ended ? "ended" : s.pendingEndAt ? "ending" : "live",
        tabs: tabs.length,
        groupId: s.groupId
      });
    }
    let leftover = null;
    try {
      leftover = await mgr.leftoverSummary();
    } catch {}
    return { device: d, settings, sessions, leftover, connected: !!(familiar.core && familiar.core.nativePort) };
  }

  async function onPageMessage(msg) {
    switch (msg.familiar) {
      case "sessions:state":
        return { ok: true, ...(await pageState()) };
      case "sessions:set_config": {
        const spec = SETTINGS[msg.key];
        if (!spec) return { ok: false, error: "unknown setting" };
        if (msg.value !== null && !spec.validate(msg.value)) return { ok: false, error: "invalid value" };
        await familiar.core.storeSetting(msg.key, msg.value);
        return { ok: true };
      }
      case "sessions:set_name": {
        const name = oneLine(msg.displayName || "", 60);
        if (!name) return { ok: false, error: "empty name" };
        const d = await identity.device();
        // The storage listener above announces the new name to the host.
        await chrome.storage.local.set({ [DEVICE_KEY]: { deviceId: d.deviceId, displayName: name } });
        return { ok: true };
      }
      case "sessions:setup_status": {
        // For the Get started page: the native host, the agents connected
        // through it, and whether the running code is the code on disk.
        let build = null;
        try {
          build = familiar.core && familiar.core.buildInfo ? await familiar.core.buildInfo : null;
        } catch {}
        return {
          ok: true,
          connected: !!(familiar.core && familiar.core.nativePort),
          mcpClients: mgr.mcpClientCount(),
          build
        };
      }
      case "sessions:tidy":
        return { ok: true, ...(await mgr.tidyEnded()) };
      case "sessions:connect_info":
        return { ok: true, request: identity.pendingInfo(String(msg.requestId || "")) };
      case "sessions:connect_accept":
        return { ok: await identity.accept(String(msg.requestId || "")) };
      default:
        return { ok: false, error: "unknown message" };
    }
  }

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg.familiar !== "string" || !msg.familiar.startsWith("sessions:")) return false;
      // Content scripts share the extension id; only the extension's own pages may ask.
      if (!senderOk(chrome, sender)) return false;
      onPageMessage(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    });
  } catch {}

  return { mgr, identity, gate, onPageMessage, senderOk: (s) => senderOk(chrome, s) };
}

export function install(familiar) {
  createSessions(familiar);
}
