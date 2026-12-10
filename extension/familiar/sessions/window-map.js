// window_map and os_input_target: what Familiar for Mac needs to match a
// browser window it sees through accessibility to this extension's tabs.
//
// Neither tool is listed to MCP clients. They answer bridge requests:
//
//   window_map {}            every normal window of this browser, for
//                            Familiar for Mac's own bridge client (the
//                            native host stamps its requests client
//                            "familiar-mac"). Any other caller must name a tab.
//   window_map { tabId }     the window holding that tab, with the tab's
//                            zoom; the sessions gate makes sure the tab is
//                            the caller's.
//   os_input_target { tabId, action, coordinate?, text? }
//                            the same facts for one tab, after the checks a
//                            computer call with that action gets (the
//                            permissions gate classifies it as one), so real
//                            OS input through Familiar for Mac never skips a
//                            site rule or a prompt. A tab behind another of
//                            the agent's tabs is made the selected tab first,
//                            by the same rule as the browser's own input
//                            (agent-window.js bringTabForward: never over a
//                            tab of the person's, the window never raised);
//                            otherwise a tab its window does not show is
//                            refused, unless need_visible is false.
//   os_input_target { ..., need_visible: false }
//                            browser_ui: Familiar for Mac reads and presses
//                            the whole browser window (toolbar, tab strip,
//                            the page in front), not one tab. So the tab the
//                            window shows must be one of the caller's own
//                            (any tab in bypass), and no tab of the window
//                            may be one of Familiar's own pages (settings,
//                            prompts), in any mode.
//
// os_input_target answers the facts as JSON in its first text block; any
// further text block (the note that the tab was brought forward, the sessions
// gate's note after a reload) is for the agent, and host/tools/mac.js passes
// it on with Familiar for Mac's result.
//
// What Familiar for Mac matches on: the window's bounds (screen points, the
// same space as accessibility frames on macOS), the title and URL of the tab
// the window shows, and the tab group's title, which the browser's tab strip
// shows to accessibility as well ("Familiar: pi"). Nothing is added to the
// page or its title: a page can rewrite its own title, and the person would
// see the change.

import { bringTabForward } from "../agent-window.js";
import { forwardNote } from "../agent/tab-front.js";
import { isMcpTitle } from "./groups.js";
import { oneLine, isOwnUrl } from "./url.js";

export const MAC_CLIENT = "familiar-mac";
export const OS_INPUT_TARGET = "os_input_target";
export const WINDOW_MAP = "window_map";

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function boundsOf(w) {
  return { left: num(w.left), top: num(w.top), width: num(w.width), height: num(w.height) };
}

/** chrome.tabs.getZoom, or null when the browser (or the mock) cannot say. */
async function zoomOf(chrome, tabId) {
  try {
    if (!chrome.tabs || typeof chrome.tabs.getZoom !== "function") return null;
    return num(await chrome.tabs.getZoom(tabId));
  } catch {
    return null;
  }
}

export function installWindowMap(familiar, mgr, identity, deps = {}) {
  const chromeRef = () => deps.chrome || globalThis.chrome;

  async function groupTitle(groupId) {
    if (groupId === undefined || groupId === null || groupId === -1) return null;
    try {
      const g = await chromeRef().tabGroups.get(groupId);
      return g && typeof g.title === "string" ? g.title : null;
    } catch {
      return null;
    }
  }

  /** One tab as Familiar for Mac sees it: is it Familiar's, whose, and is it the caller's. */
  async function tabFacts(tab, callerSession) {
    const info = await mgr.tabInfo(tab.id);
    const group = await groupTitle(tab.groupId);
    const owner = info.owner || null;
    return {
      tabId: tab.id,
      title: oneLine(tab.title || "", 200),
      url: oneLine(tab.url || tab.pendingUrl || "", 500),
      active: !!tab.active,
      familiar: !!info.managed,
      group: info.managed || isMcpTitle(group) ? group : null,
      session: owner ? owner.session : null,
      inSession: !!owner && owner.session === callerSession
    };
  }

  async function windowFacts(win, callerSession) {
    const tabs = Array.isArray(win.tabs) ? win.tabs : [];
    const active = tabs.find((t) => t.active) || null;
    const out = {
      windowId: win.id,
      bounds: boundsOf(win),
      focused: !!win.focused,
      state: win.state || "normal",
      incognito: !!win.incognito,
      title: active ? oneLine(active.title || "", 200) : "",
      url: active ? oneLine(active.url || active.pendingUrl || "", 500) : "",
      activeTab: active ? await tabFacts(active, callerSession) : null,
      familiarTabs: []
    };
    for (const t of tabs) {
      if (t.groupId === undefined || t.groupId === -1) continue;
      const f = await tabFacts(t, callerSession);
      if (f.familiar) out.familiarTabs.push({ tabId: f.tabId, group: f.group, session: f.session, inSession: f.inSession, active: f.active });
    }
    return out;
  }

  async function browserFacts() {
    let d = null;
    try {
      d = await identity.device();
    } catch {}
    let version = "";
    try {
      version = chromeRef().runtime.getManifest().version || "";
    } catch {}
    return { name: d ? d.browser : "unknown", displayName: d ? d.displayName : "", deviceId: d ? d.deviceId : "", extensionVersion: version };
  }

  async function oneTab(tabId, callerSession) {
    const chrome = chromeRef();
    const tab = await chrome.tabs.get(Number(tabId));
    const win = await chrome.windows.get(tab.windowId, { populate: true });
    if (!Array.isArray(win.tabs)) {
      // populate is not honoured everywhere (older Firefox, the test mock).
      win.tabs = await chrome.tabs.query({ windowId: tab.windowId });
    }
    const facts = await tabFacts(tab, callerSession);
    facts.zoom = await zoomOf(chrome, tab.id);
    return { browser: await browserFacts(), window: await windowFacts(win, callerSession), tab: facts };
  }

  const sessionOf = (meta) => mgr.keyFor(meta || {});

  /**
   * Why browser_ui may not work on this tab's window, or null. It acts on
   * the window, so the window's front tab is what it reaches: that tab must
   * be the caller's, and none of the window's tabs one of Familiar's pages.
   */
  async function windowRefusal(facts, meta) {
    const chrome = chromeRef();
    let own = "";
    try {
      own = chrome.runtime.getURL("");
    } catch {}
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ windowId: facts.window.windowId });
    } catch {}
    if (own && tabs.some((t) => isOwnUrl(t.url || t.pendingUrl || "", own))) {
      return familiar.error(
        "not_supported",
        `The window holding tab ${facts.tab.tabId} has one of Familiar's own pages open (settings or a prompt), and browser_ui could reach it there.`,
        "Ask the person to close Familiar's page in that window, or move your tab to another window."
      );
    }
    const front = facts.window.activeTab;
    if (front && own && isOwnUrl(front.url || "", own)) {
      return familiar.error("not_supported", "The window shows one of Familiar's own pages; browser_ui never acts on it.", "Ask the person.");
    }
    if (!familiar.isBypass(meta || {}) && !(front && front.inSession)) {
      return familiar.error(
        "tab_not_shown",
        `browser_ui reads and presses the whole browser window, and the window holding tab ${facts.tab.tabId} shows a tab that is not this session's.`,
        `Call set_tab_focus with tabId ${facts.tab.tabId} (it is refused when that would hide the person's tab), then repeat the call.`
      );
    }
    return null;
  }
  const fromMac = (meta) => !!meta && meta.client === MAC_CLIENT;
  const json = (value) => familiar.text(JSON.stringify(value));

  familiar.defineTool(
    WINDOW_MAP,
    async (args, meta) => {
      const a = args || {};
      await mgr.ready;
      const caller = sessionOf(meta);
      if (a.tabId !== undefined && a.tabId !== null) return json(await oneTab(a.tabId, caller));
      if (!fromMac(meta) && !familiar.isBypass(meta)) {
        return familiar.error(
          "not_supported",
          "window_map without a tabId is for Familiar for Mac's own bridge connection.",
          "Pass the tabId of one of your tabs."
        );
      }
      const chrome = chromeRef();
      const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
      const windows = [];
      for (const w of wins) windows.push(await windowFacts(w, caller));
      return json({ browser: await browserFacts(), session: caller, windows });
    },
    "sessions"
  );

  familiar.defineTool(
    OS_INPUT_TARGET,
    async (args, meta) => {
      const a = args || {};
      if (a.tabId === undefined || a.tabId === null) {
        return familiar.error("invalid_args", "os_input_target needs a tabId.", "Pass the tab the input is for.");
      }
      await mgr.ready;
      let facts = await oneTab(a.tabId, sessionOf(meta));
      let note = "";
      if (a.need_visible !== false && !facts.tab.active) {
        // The same rule as the browser's own input (agent/tab-front.js): a tab
        // behind the agent's own tabs is selected, one behind the person's is not.
        let where = null;
        try {
          where = await bringTabForward(chromeRef(), facts.tab.tabId);
        } catch {}
        if (where && where.state === "selected") {
          facts = await oneTab(a.tabId, sessionOf(meta));
          note = forwardNote(facts.tab.tabId, a.action, where);
        }
      }
      if (a.need_visible !== false && !facts.tab.active) {
        return familiar.error(
          "tab_not_shown",
          `Tab ${facts.tab.tabId} is not the tab its window shows, and real OS input only reaches the tab on screen. A tab that is not this agent group's is showing there, so Familiar left it in front.`,
          `Call set_tab_focus with tabId ${facts.tab.tabId}, then repeat the call.`
        );
      }
      if (a.need_visible === false) {
        const refusal = await windowRefusal(facts, meta);
        if (refusal) return refusal;
      }
      if (facts.window.state === "minimized") {
        return familiar.error(
          "tab_not_shown",
          `The window holding tab ${facts.tab.tabId} is minimized, so real OS input cannot reach it.`,
          `Call set_tab_focus with tabId ${facts.tab.tabId} and focus_window: true, then repeat the call.`
        );
      }
      const out = json(facts);
      return note ? { ...out, content: [...out.content, familiar.text(note).content[0]] } : out;
    },
    "sessions"
  );

  // Inside the browser (browser_batch, shortcuts, the side panel) computer
  // runs the extension's own input. input "os" is answered by the MCP server
  // (host/tools/mac.js), so an item that asks for it is refused here rather
  // than silently getting synthetic input.
  familiar.wrapTools({
    id: "computer-input-os",
    order: 950,
    filter: (name) => name === "computer",
    wrap: (name, next) => async (args, meta) => {
      const input = args && args.input;
      if (input === undefined || input === null || input === "browser") {
        if (args && Object.hasOwn(args, "input")) {
          const { input: _drop, ...rest } = args;
          return next(rest, meta);
        }
        return next(args, meta);
      }
      if (input === "os") {
        return familiar.error(
          "not_supported",
          'computer with input "os" works only as a direct call from the MCP server, not inside browser_batch, a shortcut or the side panel.',
          'Call computer with input "os" on its own.'
        );
      }
      return familiar.error("invalid_args", `input must be "browser" or "os" (got ${oneLine(JSON.stringify(input) ?? "", 30)}).`);
    }
  });
}
