// The Firefox shim: dialogs only in tabs an agent drives, and a method it
// cannot serve says so instead of answering with an empty result.
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { isGroupWindow, openAgentTab } from "../../extension/familiar/agent-window.js";

const TAB = { id: 7, windowId: 1, url: "https://a.test/", groupId: -1 };

/** A fresh shim instance over a fresh mock (module state is per instance). */
async function freshShim(options = {}) {
  globalThis.browser = mockChrome({ tabs: [TAB], ...options });
  const shim = await import(`../../extension/fireshim.js?case=${Math.round(Math.random() * 1e9)}`);
  return { shim, chrome: globalThis.browser };
}

const calls = (chrome, name) => chrome._calls.filter((c) => c.name === name);

section("chrome.debugger.firefox tells the tools which browser this is");
{
  const { shim } = await freshShim();
  ok(shim.debuggerApi.firefox === true, "the marker is set");
  ok(globalThis.chrome.debugger === shim.debuggerApi, "chrome.debugger is the shim");
}

section("a method with no Firefox equivalent throws, never returns {}");
{
  const { shim } = await freshShim();
  await shim.debuggerApi.attach({ tabId: TAB.id });
  for (const method of [
    "Page.getLayoutMetrics",
    "Runtime.awaitPromise",
    "Runtime.callFunctionOn",
    "DOM.resolveNode",
    "DOM.getNodeForLocation",
    "Familiar.notAThing"
  ]) {
    let error = null;
    try {
      await shim.debuggerApi.sendCommand({ tabId: TAB.id }, method, {});
    } catch (e) {
      error = e;
    }
    ok(error && error.message === `unsupported on Firefox: ${method}`, `${method} says unsupported on Firefox`);
  }
}

section("attaching wraps dialogs in that tab only, detaching restores the page");
{
  const { shim, chrome } = await freshShim();
  await shim.debuggerApi.attach({ tabId: TAB.id });
  const injected = calls(chrome, "scripting.executeScript").map((c) => c.args[0]);
  ok(
    injected.some((o) => o.world === "MAIN" && o.func === shim.DIALOG_SHIM && o.target.tabId === TAB.id),
    "the wrapper goes into the attached tab's main world"
  );
  ok(
    injected.every((o) => o.target.tabId === TAB.id),
    "no other tab is touched"
  );
  ok(
    injected.some((o) => Array.isArray(o.files) && o.files.includes("firefox-input.js")),
    "the content script that reports dialogs is injected too"
  );
  await shim.debuggerApi.detach({ tabId: TAB.id });
  ok(
    calls(chrome, "scripting.executeScript").some((c) => c.args[0].func === shim.DIALOG_UNSHIM && c.args[0].target.tabId === TAB.id),
    "detaching puts the page's own dialogs back"
  );
}

section("a new document in a driven tab gets the wrapper again");
{
  const { shim, chrome } = await freshShim();
  await shim.debuggerApi.attach({ tabId: TAB.id });
  const before = calls(chrome, "scripting.executeScript").length;
  chrome._events.tabsUpdated._emit(TAB.id, { status: "complete" }, { ...TAB });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(
    calls(chrome, "scripting.executeScript").length === before + 2,
    "a finished navigation in an attached tab re-injects the wrapper"
  );
  chrome._events.tabsUpdated._emit(8, { status: "complete" }, { id: 8 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(
    calls(chrome, "scripting.executeScript").length === before + 2,
    "a tab nobody attached is left alone"
  );
}

section("the panel opens from a click on the toolbar icon, as on Chromium");
{
  const { shim, chrome } = await freshShim();
  chrome.sidebarAction = {
    calls: [],
    async open() {
      this.calls.push("open");
    },
    async toggle() {
      this.calls.push("toggle");
    }
  };
  globalThis.chrome.sidebarAction = chrome.sidebarAction;
  const sidePanel = globalThis.chrome.sidePanel;
  await sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  chrome._events.actionClicked._emit({ id: TAB.id });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(chrome.sidebarAction.calls.length === 1, "a click toggles the sidebar");
  await sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  chrome._events.actionClicked._emit({ id: TAB.id });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(chrome.sidebarAction.calls.length === 1, "and nothing happens when the behavior is off");
}

section("the wrapper dismisses, reports, and leaves nothing visible");
{
  const { shim } = await freshShim();
  const reported = [];
  const print = { called: false };
  globalThis.window = {
    alert: () => "the native alert ran",
    confirm: () => true,
    prompt: () => "typed by hand",
    print: () => {
      print.called = true;
    }
  };
  globalThis.document = { dispatchEvent: (e) => reported.push(e.detail) };

  shim.DIALOG_SHIM();
  ok(globalThis.window.confirm("Delete this?") === false, "confirm is dismissed, never accepted for the page");
  ok(globalThis.window.alert("hi") === undefined, "alert returns at once");
  ok(globalThis.window.prompt("Name?", "default") === "default", "prompt keeps its default answer");
  globalThis.window.print();
  ok(print.called === false, "print is a no-op, so it cannot block the tab");

  ok(reported.length === 4, "every dialog is reported once");
  ok(reported[0].type === "confirm" && reported[0].message === "Delete this?", "the report carries type and text");
  ok(reported[2].defaultPrompt === "default", "a prompt reports its default text");
  ok(reported[0].pageGot === "cancel" && reported[1].pageGot === "ok" && reported[2].pageGot === "default" && reported[3].pageGot === "cancel", "each report says what the page already got");
  ok(globalThis.window.prompt("No default?") === null && reported[4].pageGot === "cancel", "a prompt without a default got null: Cancel");
  ok(globalThis.window.__familiarDialogs !== undefined, "one marker, for tools that read what was answered");
  ok(!Object.keys(globalThis.window).includes("__familiarDialogs"), "and it is not enumerable");
  ok(globalThis.window.confirm.__familiarOriginal === undefined, "no extra properties on the page's functions");

  shim.DIALOG_UNSHIM();
  ok(typeof globalThis.window.confirm === "function" && globalThis.window.confirm() === true, "the original confirm is back");
  ok(globalThis.window.__familiarDialogs === undefined, "and the marker is gone");
}

section("a reported dialog becomes Page.javascriptDialogOpening for that tab");
{
  const { shim, chrome } = await freshShim({
    tabs: [TAB, { id: 8, windowId: 1, url: "https://b.test/", groupId: -1 }]
  });
  const events = [];
  shim.debuggerApi.onEvent.addListener((source, method, params) => events.push({ source, method, params }));
  const dialog = { __familiarFirefoxDialog: true, type: "confirm", message: "Delete?", defaultPrompt: "" };

  chrome._events.runtimeMessage._emit(dialog, { tab: { id: 8, url: "https://b.test/" } });
  ok(events.length === 0, "a tab nobody attached is ignored");

  await shim.debuggerApi.attach({ tabId: 8 });
  chrome._events.runtimeMessage._emit(dialog, { tab: { id: 8, url: "https://b.test/" } });
  ok(events.length === 1 && events[0].method === "Page.javascriptDialogOpening", "an attached tab's dialog is announced");
  ok(events[0].params.type === "confirm" && events[0].params.message === "Delete?", "with its type and text");
  ok(events[0].source.tabId === 8, "for the tab that raised it");
  ok(events[0].params.firefoxAnswered && events[0].params.firefoxAnswered.got === "cancel", "marked as already answered with Cancel");
  events.length = 0;
  chrome._events.runtimeMessage._emit({ ...dialog, type: "prompt", defaultPrompt: "Bob", pageGot: "default" }, { tab: { id: 8, url: "https://b.test/" } });
  ok(events[0].params.firefoxAnswered.got === "default" && events[0].params.firefoxAnswered.text === "Bob", "a prompt's default text is what the page got");

  events.length = 0;
  await shim.debuggerApi.sendCommand({ tabId: 8 }, "Page.handleJavaScriptDialog", { accept: true, promptText: "" });
  ok(events.some((e) => e.method === "Page.javascriptDialogClosed"), "answering it closes Familiar's dialog state");
}

section("screenshots: the clip becomes captureTab's rect and scale");
{
  /** A shim whose page reports this devicePixelRatio and zoom; returns the captureTab options seen. */
  async function shoot(clip, { dpr = 1, zoom = 1 } = {}) {
    const { shim, chrome } = await freshShim();
    const seen = [];
    chrome.tabs.captureTab = async (tabId, opts) => (seen.push({ tabId, opts }), "data:image/jpeg;base64,QUJD");
    chrome.tabs.getZoom = async () => zoom;
    chrome.scripting.executeScript = async () => [{ result: dpr }];
    await shim.debuggerApi.attach({ tabId: TAB.id });
    const out = await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Page.captureScreenshot", { format: "jpeg", quality: 60, ...(clip ? { clip } : {}) });
    return { opts: seen[0].opts, out, shim };
  }

  let r = await shoot(null, { dpr: 2 });
  ok(r.out.data === "QUJD" && !("rect" in r.opts) && !("scale" in r.opts) && r.opts.quality === 60, "no clip: the visible viewport at Firefox's default (device pixels, as CDP gives)");

  // computer screenshot at scale 0.5 on a dpr 1 page: clip.scale = 0.5 / 1.
  r = await shoot({ x: 0, y: 0, width: 1280, height: 800, scale: 0.5 });
  ok(JSON.stringify(r.opts.rect) === '{"x":0,"y":0,"width":1280,"height":800}' && r.opts.scale === 0.5, "a clip with scale: rect as given, scale 0.5 (a 640x400 image)");

  // A page scrolled to 0, 1500: background.js passes document coordinates.
  r = await shoot({ x: 0, y: 1500, width: 1280, height: 800, scale: 1 });
  ok(r.opts.rect.y === 1500 && r.opts.rect.x === 0, "a scrolled page: the document-relative rect passes through (captureTab's rect is document-relative too)");

  // dpr 2: callers send clip.scale = 1 / 2 for CSS-pixel output.
  r = await shoot({ x: 10, y: 20, width: 1280, height: 800, scale: 0.5 }, { dpr: 2 });
  ok(r.opts.scale === 1, "dpr 2, clip.scale 1/dpr: captureTab scale 1, so the image is 1280x800 CSS pixels, not twice that");

  // zoom from screenshot.js: region 100x50 enlarged, dpr 2.
  const { zoomPlan } = await import("../../extension/familiar/media/screenshot.js");
  const plan = zoomPlan([100, 100, 300, 200], 1280, 800, 2, 1, 0, 400);
  r = await shoot(plan.clip, { dpr: 2 });
  ok(r.opts.rect.x === plan.clip.x && r.opts.rect.y === plan.clip.y && r.opts.rect.width === plan.clip.width, "zoom: only the region is captured (scroll offset included)");
  ok(Math.abs(r.opts.scale - plan.clip.scale * 2) < 1e-9, "zoom: the enlargement survives the dpr (scale = clip.scale * dpr)");

  // Page zoom: captureTab multiplies scale by the tab's zoom, so divide it out.
  r = await shoot({ x: 0, y: 0, width: 1000, height: 500, scale: 0.5 }, { dpr: 3, zoom: 1.5 });
  ok(Math.abs(r.opts.scale - 1) < 1e-9, "page zoom 150%: scale divided by the zoom captureTab applies");
  ok(JSON.stringify(r.shim.captureOptions(null, 2)) === "{}", "captureOptions without a clip adds nothing");
}

section("history is one step at a time");
{
  const { shim, chrome } = await freshShim();
  shim.setHistoryWait(50);
  // The page cannot tell (more than one entry, no Navigation API): both steps offered.
  chrome.scripting.executeScript = async () => [{ result: null }];
  // goBack / goForward move the tab, as a real step would.
  chrome.tabs.goBack = async (tabId) => (chrome._calls.push({ name: "tabs.goBack", args: [tabId] }), (chrome._state.tabs.get(tabId).url = "https://a.test/prev"));
  chrome.tabs.goForward = async (tabId) => (chrome._calls.push({ name: "tabs.goForward", args: [tabId] }), (chrome._state.tabs.get(tabId).url = "https://a.test/next"));
  await shim.debuggerApi.attach({ tabId: TAB.id });
  const hist = await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Page.getNavigationHistory", {});
  ok(hist.currentIndex === 1 && hist.entries.length === 3, "unknown: a back entry, the current page, a forward entry");
  ok(hist.entries[1].url === TAB.url, "the current entry is the tab's URL");
  await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Page.navigateToHistoryEntry", { entryId: hist.entries[0].id });
  ok(calls(chrome, "tabs.goBack").length === 1, "the back entry calls tabs.goBack");
  await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Page.navigateToHistoryEntry", { entryId: hist.entries[2].id });
  ok(calls(chrome, "tabs.goForward").length === 1, "the forward entry calls tabs.goForward");
}
{
  const { shim, chrome } = await freshShim();
  shim.setHistoryWait(50);
  await shim.debuggerApi.attach({ tabId: TAB.id });
  chrome.scripting.executeScript = async () => [{ result: { back: false, forward: false } }];
  let hist = await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Page.getNavigationHistory", {});
  ok(hist.entries.length === 1 && hist.currentIndex === 0, "a first page (history.length 1, or canGoBack false): no back or forward entry");
  chrome.scripting.executeScript = async () => [{ result: { back: true, forward: false } }];
  hist = await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Page.getNavigationHistory", {});
  ok(hist.entries.length === 2 && hist.entries[hist.currentIndex - 1].id === -1 && !hist.entries[hist.currentIndex + 1], "Navigation API: back only");

  // tabs.goBack that resolves quietly and goes nowhere (the mock's default).
  let error = null;
  try {
    await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Page.navigateToHistoryEntry", { entryId: -1 });
  } catch (e) {
    error = e;
  }
  ok(error && error.code === "no_history" && /^no page to go back to in tab 7: Firefox stayed on https:\/\/a\.test\//.test(error.message), `a quiet no-op is "no page to go back to", not success (${error && error.message})`);
}
section("logs cannot be read on Firefox, and the tools are told so");
{
  const { shim } = await freshShim();
  const { firefoxCannotReadLogs } = await import("../../extension/familiar/agent/logs.js");
  ok(firefoxCannotReadLogs(globalThis.chrome) === true, "the marker reaches the log tools");
  ok(firefoxCannotReadLogs(mockChrome()) === false, "a Chromium mock is not Firefox");
  const { cannotReadText } = await import("../../extension/familiar/agent/logs.js");
  ok(/cannot read a page's console/.test(cannotReadText("read_console_messages", "console")), "the console tool says why");
  ok(cannotReadText("read_network_requests", "network").startsWith("Error [unsupported_on_firefox]: read_network_requests cannot read a page's network on Firefox"), "with the error code prefix");
  const fs = await import("node:fs");
  const bg = fs.readFileSync(new URL("../../extension/background.js", import.meta.url), "utf-8");
  ok(!/cannot read a page's/.test(bg), "one wording: background.js has no second copy (its log handlers are replaced by agent/logs.js)");
  void shim;
}

section("Firefox: the tab being driven is the selected tab of its group window");
{
  const { shim, chrome } = await freshShim();
  // The person's window has focus; a session opens its group.
  chrome._state.windows.get(1).focused = true;
  const { tab: first, windowId } = await openAgentTab(globalThis.chrome, "current");
  ok(windowId !== 1 && (await isGroupWindow(chrome, windowId)), "the group opens in a window of its own");
  const second = await chrome.tabs.create({ windowId, active: false, url: "https://game.test/" });
  chrome._state.tabs.get(first.id).active = true;

  const selects = (id) => calls(chrome, "tabs.update").filter((c) => c.args[0] === id && c.args[1].active === true).length;
  await shim.debuggerApi.attach({ tabId: second.id });
  ok(selects(second.id) === 1, "attaching selects the driven tab in its window");
  await shim.debuggerApi.sendCommand({ tabId: second.id }, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  ok(selects(second.id) === 1, "it is already selected: no second update");

  // Something else became the selected tab of that window (the agent drove the other tab).
  chrome._state.tabs.get(second.id).active = false;
  chrome._state.tabs.get(first.id).active = true;
  await shim.debuggerApi.sendCommand({ tabId: second.id }, "Input.dispatchKeyEvent", { type: "keyDown", key: "a" });
  ok(selects(second.id) === 2, "the driven tab is selected again before the next action");

  const before = calls(chrome, "tabs.get").length;
  await shim.debuggerApi.sendCommand({ tabId: second.id }, "Runtime.enable", {});
  ok(calls(chrome, "tabs.get").length === before, "a command with nothing to do on Firefox does not look at the tab");
  ok(selects(TAB.id) === 0, "the person's tab is never selected");
}

section("Firefox: a tab outside a group window is never selected");
{
  const { shim, chrome } = await freshShim();
  await shim.debuggerApi.attach({ tabId: TAB.id });
  await shim.debuggerApi.sendCommand({ tabId: TAB.id }, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  ok(calls(chrome, "tabs.update").length === 0, "a tab in the person's own window (a handed-over tab, an older group) is left as it is");
  ok(calls(chrome, "windows.update").length === 0, "and its window too");
}

section("Firefox: a minimized group window is restored, and focus goes back");
{
  const { shim, chrome } = await freshShim();
  chrome._state.windows.get(1).focused = true;
  const { tab, windowId } = await openAgentTab(globalThis.chrome, "current");
  await shim.debuggerApi.attach({ tabId: tab.id });
  chrome._state.windows.get(windowId).state = "minimized";
  chrome._reset();
  await shim.debuggerApi.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  const updates = calls(chrome, "windows.update").map((c) => [c.args[0], c.args[1]]);
  ok(updates.length === 2 && updates[0][0] === windowId && updates[0][1].state === "normal", "the group window is restored (Firefox throttles a minimized window)");
  ok(updates[1][0] === 1 && updates[1][1].focused === true, "then the person's window is focused again");
  chrome._reset();
  await shim.debuggerApi.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  ok(calls(chrome, "windows.update").length === 0, "a window that is not minimized is left alone");
}

section("Firefox: a closed group window is forgotten");
{
  const { chrome } = await freshShim();
  const { windowId } = await openAgentTab(globalThis.chrome, "current");
  ok(await isGroupWindow(chrome, windowId), "remembered while open");
  chrome._events.windowRemoved._emit(windowId);
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(!(await isGroupWindow(chrome, windowId)), "forgotten once closed");
  ok(JSON.stringify(chrome.storage.session._data.familiar_group_windows) === "[]", "in storage.session too");
}

done();
