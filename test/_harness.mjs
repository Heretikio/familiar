// Shared test harness for the Familiar modules: a tiny assert helper,
// and a registry wired to a fake service-worker core over the chrome mock.
//
// Usage:
//   import { ok, section, done, makeWorld } from "../_harness.mjs";
//   import { install } from "../../extension/familiar/<slot>/index.js";
//   const w = makeWorld({ tabs: [{ id: 1, url: "https://a.test/", groupId: 10 }] });
//   install(w.familiar);
//   w.finalize();
//   const r = await w.call("my_tool", { tabId: 1 });
//   ok(/expected/.test(w.text(r)), "my_tool says what happened");
//   done();
//
// Shared by every work package. Do not edit it from a package branch: wrap or
// extend it in your own test files.

import { createRegistry, firstText } from "../extension/familiar/registry.js";
import { mockChrome } from "./_mock-chrome.mjs";

let failures = 0;
let passes = 0;

export function ok(cond, message) {
  if (cond) passes++;
  else failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
  return !!cond;
}

export function section(name) {
  console.log(`== ${name} ==`);
}

/** Print the tally and set the exit code. Call once, at the end of a test file. */
export function done() {
  console.log(`\n${passes}/${passes + failures} passed`);
  if (failures) process.exitCode = 1;
}

/**
 * A fake service worker: chrome mock + registry + a core that mirrors the
 * shape background.js passes to familiar.setCore(). Built-in tools are simple
 * recorders, so a test can see what reached "the browser".
 *
 * options: everything mockChrome() takes, plus
 *   config:   default config values (what set_config would have stored)
 *   builtins: extra or replacement built-in tool handlers
 *   content:  (tabId, message) => response, for core.sendContentMessage
 *   native:   (message) => result, for core.askHost (throw to reject)
 *   groupId:  the id of the MCP tab group (default: the first group given)
 */
export function makeWorld(options = {}) {
  const chrome = mockChrome(options);
  globalThis.chrome = chrome;

  const familiar = createRegistry();
  const log = { tools: [], debugLog: [], host: [], content: [], native: [] };
  const settingsStore = { default: { ...(options.config || {}) }, byTab: {} };
  const screenshotStore = new Map();
  let shotSeq = 0;
  let groupId = options.groupId ?? (options.groups && options.groups[0] ? options.groups[0].id : null);

  const builtin = (name, fn) => async (args, meta) => {
    log.tools.push({ tool: name, args, meta });
    return fn ? fn(args, meta) : { content: [{ type: "text", text: `${name} ok` }] };
  };

  const toolHandlers = {
    tabs_context_mcp: builtin("tabs_context_mcp"),
    tabs_create_mcp: builtin("tabs_create_mcp"),
    tabs_close_mcp: builtin("tabs_close_mcp"),
    navigate: builtin("navigate", (a) => ({ content: [{ type: "text", text: `Navigated to ${a.url}.` }] })),
    computer: builtin("computer", (a) =>
      a.action === "screenshot"
        ? {
            content: [
              { type: "text", text: "Successfully captured screenshot (1280x800, jpeg) - ID: screenshot_test" },
              { type: "image", data: "AAAA", mimeType: "image/jpeg" }
            ]
          }
        : { content: [{ type: "text", text: `${a.action} ok` }] }
    ),
    read_page: builtin("read_page", () => ({ content: [{ type: "text", text: 'button "Save" [ref_1]\n\nViewport: 1280x800' }] })),
    get_page_text: builtin("get_page_text", () => ({ content: [{ type: "text", text: "Title: T\nURL: https://a.test/\nSource: <main>\n\nHello" }] })),
    find: builtin("find"),
    form_input: builtin("form_input"),
    javascript_tool: builtin("javascript_tool"),
    read_console_messages: builtin("read_console_messages"),
    read_network_requests: builtin("read_network_requests"),
    resize_window: builtin("resize_window"),
    upload_image: builtin("upload_image"),
    file_upload: builtin("file_upload"),
    gif_creator: builtin("gif_creator"),
    shortcuts_list: builtin("shortcuts_list"),
    shortcuts_execute: builtin("shortcuts_execute"),
    switch_browser: builtin("switch_browser"),
    update_plan: builtin("update_plan"),
    get_config: builtin("get_config"),
    set_config: builtin("set_config", async (a) => {
      await core.storeSetting(a.key, a.value === undefined ? null : a.value, a.tabId);
      return { content: [{ type: "text", text: `Set ${a.key}` }] };
    }),
    set_tab_focus: builtin("set_tab_focus"),
    debug: builtin("debug"),
    ...(options.builtins || {})
  };

  const core = {
    nativePort: {},
    get tabGroupId() {
      return groupId;
    },
    set tabGroupId(v) {
      groupId = v;
    },
    tabGroupTabs: new Set(),
    settingsStore,
    configHydrated: Promise.resolve(settingsStore),
    recorder: { active: false },
    toolHandlers,
    SETTING_DEFS: {},
    attachedTabs: new Map(),
    consoleMessages: new Map(),
    networkRequests: new Map(),
    screenshotStore,
    pointerPosByTab: new Map(),
    async askHost(message) {
      log.native.push(message);
      if (typeof options.native === "function") return options.native(message);
      throw new Error("Native host not connected");
    },
    postToHost(message) {
      log.host.push(message);
      return true;
    },
    async isInGroup(tabId) {
      const override = familiar.getOverride("isInGroup");
      if (override) return override(tabId);
      const t = chrome._state.tabs.get(tabId);
      return !!t && t.groupId !== -1 && (groupId === null || t.groupId === groupId);
    },
    async ensureTabGroup() {},
    formatTabContext: (tabs) => ({
      content: [{ type: "text", text: JSON.stringify({ availableTabs: tabs.map((t) => ({ tabId: t.id, title: t.title || "Untitled", url: t.url || "" })), tabGroupId: groupId }) }]
    }),
    resolvedSettings: (tabId) => ({ ...settingsStore.default, ...(settingsStore.byTab[String(tabId)] || {}) }),
    async storeSetting(key, value, tabId) {
      const target = tabId === undefined || tabId === null ? settingsStore.default : (settingsStore.byTab[String(tabId)] ||= {});
      if (value === null) delete target[key];
      else target[key] = value;
      return core.resolvedSettings(tabId);
    },
    detectBrowser: async () => "Chrome",
    braveBrowser: async () => false,
    // Debugger plumbing over the mock: attach once per tab, enable a CDP
    // domain once per attach.
    cdp: (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params),
    async ensureAttached(tabId) {
      if (core.attachedTabs.has(tabId)) return;
      const target = { tabId };
      await chrome.debugger.attach(target, "1.3");
      core.attachedTabs.set(tabId, { enabledDomains: new Set() });
    },
    async ensureDomain(tabId, domain) {
      await core.ensureAttached(tabId);
      const { enabledDomains } = core.attachedTabs.get(tabId);
      if (!enabledDomains.has(domain)) {
        await core.cdp(tabId, domain + ".enable");
        enabledDomains.add(domain);
      }
    },
    raceDeadline: (promise) => promise,
    sleep: async () => {},
    async sendContentMessage(tabId, message) {
      log.content.push({ tabId, message });
      if (typeof options.content === "function") return options.content(tabId, message);
      return undefined;
    },
    async resolveRefToCoordinates() {
      return { x: 10, y: 10, reachable: true, covering: null, scrolledFrom: null };
    },
    async takeScreenshot() {
      const imageId = `screenshot_${++shotSeq}`;
      screenshotStore.set(imageId, "AAAA");
      return { base64: "AAAA", imageId };
    },
    async saveShotFile() {
      return "/tmp/familiar-test/screenshot.jpg";
    },
    async mouseClick(tabId, x, y, opts) {
      log.tools.push({ tool: "(mouseClick)", args: { tabId, x, y, opts } });
    },
    async dispatchMouse(tabId, type, x, y, opts) {
      log.tools.push({ tool: "(dispatchMouse)", args: { tabId, type, x, y, opts } });
    },
    async fireMouse(tabId, params) {
      log.tools.push({ tool: "(fireMouse)", args: { tabId, params } });
    },
    hitTestAt: async () => null,
    formatHit: () => "",
    parseKeyCombo: (k) => ({ key: k, modifiers: 0 }),
    parseModifierString: () => 0,
    debugLog(kind, detail, extra) {
      log.debugLog.push({ kind, detail: String(detail), extra });
    },
    summarizeArgs: (args) => JSON.stringify(args || {}),
    ensureOffscreen: async () => {},
    readTranscribeKey: async () => ""
  };

  familiar.setCore(core);

  return {
    chrome,
    familiar,
    core,
    log,
    toolHandlers,
    /** Apply definitions and wrappers, as the end of background.js does. */
    finalize: () => familiar.finalize(toolHandlers),
    /** Run a tool the way the worker does for an MCP request. */
    call: (tool, args = {}, meta = { source: "mcp", session: "test-session", clientId: "1" }) => familiar.call(tool, args, meta),
    /** First text block of a result. */
    text: (result) => firstText(result),
    /** Which built-in tools were reached, in order. */
    reached: () => log.tools.map((t) => t.tool)
  };
}
