// Firefox / LibreWolf compatibility layer for Familiar's Chromium build.
//
// Loaded by background-entry.js before background.js. It leaves the ordinary
// WebExtension APIs alone (Firefox's chrome.* namespace already returns
// promises) and fills in the two pieces Firefox has no equivalent for:
//
//   chrome.debugger  Firefox has no debugger WebExtension API at all, and
//                    Familiar drives pages with the Chrome DevTools Protocol.
//                    This module implements the handful of CDP commands the
//                    extension uses on top of the scripting, tabs and
//                    tabs.captureTab APIs, dispatching input through
//                    firefox-input.js in each tab.
//   chrome.sidePanel  Firefox uses sidebar_action; map the calls onto it.
//
// Everything else (tabs, tab groups, storage, alarms, native messaging,
// notifications, downloads, windows, commands) exists in Firefox as it is.
//
// One more difference matters for speed: Firefox throttles a tab that is not
// the selected tab of its window. So each agent group gets a window of its own
// (familiar/agent-window.js) and the tab being driven is made the selected tab
// of that window before each action (keepLive below).

import { forgetGroupWindow, isGroupWindow, keepPersonFocus } from "./familiar/agent-window.js";

const api = globalThis.browser;

// ---------------------------------------------------------------------------
// Talking to the tab's content scripts
// ---------------------------------------------------------------------------

const INPUT_SCRIPTS = ["content.js", "firefox-input.js"];

/** Send one message to a tab, injecting the content scripts if they are absent. */
async function messageTab(tabId, message) {
  try {
    return await api.tabs.sendMessage(tabId, message);
  } catch (first) {
    try {
      await api.scripting.executeScript({ target: { tabId }, files: INPUT_SCRIPTS });
    } catch {
      // restricted page (about:, the add-ons manager, a PDF viewer): try once more
    }
    return api.tabs.sendMessage(tabId, message);
  }
}

// ---------------------------------------------------------------------------
// Runtime.evaluate / Runtime.awaitPromise / Runtime.callFunctionOn
// ---------------------------------------------------------------------------
//
// Two routes into the page's own world:
//
//   user script   When the optional "userScripts" permission is granted,
//                 userScripts.execute runs the code as a script of its own in
//                 the MAIN world. Firefox compiles such code itself (from a
//                 data: URL), so the page's Content Security Policy does not
//                 apply to it, and pages that forbid eval work. Code inside
//                 the script that builds code from strings is still refused.
//   eval          Otherwise scripting.executeScript runs a small function in
//                 the MAIN world that hands the code to the page's indirect
//                 eval. A page whose CSP forbids eval refuses it; a probe
//                 finds that out before any of the code runs, and the reply
//                 says so (familiarCspBlocked) instead of a page error.
//
// scripting.executeScript cannot take code as text in Manifest V3, and a
// content script's isolated world is held to the extension's own CSP, which
// forbids eval too, so these are the only two routes.

/** The userScripts API when the permission is granted and it can execute code, else null. */
export function userScriptsApi() {
  const us = api && api.userScripts;
  return us && typeof us.execute === "function" ? us : null;
}

/**
 * Why the user script route is not in use: "no_execute" when the permission
 * is granted but this Firefox has no userScripts.execute (it came in 153),
 * else "not_granted". Asked only after a page refused eval.
 */
export async function userScriptsGap() {
  try {
    if (api && api.permissions && (await api.permissions.contains({ permissions: ["userScripts"] }))) return "no_execute";
  } catch {}
  return "not_granted";
}

/** "Name: message" for a thrown value, as the page would print it. */
function thrownText(e) {
  if (e && typeof e === "object") {
    const message = typeof e.message === "string" ? e.message : String(e);
    return `${e.name || "Error"}: ${message}`;
  }
  return String(e);
}

// The name Firefox gives code run from text (ExtensionContent.sys.mjs).
const USER_CODE_FILE = "<anonymous code>";
const NOT_CLONABLE = /non-structured-clon/i;

/**
 * The reply for code that ran but ended with a value Firefox cannot copy back
 * to the extension (it copies the value only after the code has run). kind is
 * what the page called the value ("[object HTMLDivElement]"), or "".
 */
export function notSendableText(kind) {
  const what = kind ? ` (${kind})` : "";
  return (
    `The script ran, but the value it ended with${what} cannot be sent back (a DOM element, a function, a window or similar). ` +
    "Whatever it changed on the page stays changed, so do not run it again just to get a value. End with plain data instead, for example JSON.stringify(...) or element.outerHTML."
  );
}
// What goes in front of the code on its first line (see userScriptSource).
const USER_CODE_PREFIX = "try {";

/** A key a page cannot guess, for the marker of a thrown error. */
function markerKey() {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `__familiarThrown_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The text of the user script for some code. The code goes inside a try
 * block, on its first line so line numbers stay true. The block keeps the
 * value of the last expression, and a let or const in one call does not
 * collide with the same name in the next (as with indirect eval). A throw
 * becomes a marker object under a key the page cannot guess: Firefox would
 * otherwise keep only the message of an error thrown straight away.
 */
export function userScriptSource(expression, key) {
  const k = JSON.stringify(key);
  return (
    `${USER_CODE_PREFIX}${String(expression)}\n} catch (__familiarCaught) { ` +
    `const __familiarIsObject = __familiarCaught !== null && typeof __familiarCaught === "object"; ` +
    `({ [${k}]: __familiarIsObject ? { name: String(__familiarCaught.name || "Error"), message: String(__familiarCaught.message), ` +
    `fileName: String(__familiarCaught.fileName || ""), lineNumber: __familiarCaught.lineNumber, columnNumber: __familiarCaught.columnNumber } ` +
    `: { message: String(__familiarCaught) } }); }`
  );
}

/**
 * Where in the code an error was thrown, as CDP's 0-based line and column,
 * or {} when it was not in the code itself (a page script it called).
 */
function codePosition(err) {
  if (!err || typeof err !== "object" || err.fileName !== USER_CODE_FILE || !Number.isInteger(err.lineNumber)) return {};
  const out = { lineNumber: err.lineNumber - 1 };
  // Firefox counts columns from 1; line 1 also carries the prefix.
  if (Number.isInteger(err.columnNumber)) out.columnNumber = Math.max(0, err.columnNumber - 1 - (err.lineNumber === 1 ? USER_CODE_PREFIX.length : 0));
  return out;
}

/** Run code as a user script in the MAIN world (see the note above). */
async function evaluateAsUserScript(us, tabId, expression) {
  const key = markerKey();
  let frames;
  try {
    frames = await us.execute({
      target: { tabId },
      world: "MAIN",
      injectImmediately: true,
      js: [{ code: userScriptSource(expression, key) }]
    });
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    // The script ran; only its value could not be sent back.
    if (NOT_CLONABLE.test(message)) return { ok: false, error: notSendableText("") };
    throw e;
  }
  const frame = Array.isArray(frames) ? frames[0] : frames;
  if (!frame) return undefined;
  // A rejected promise, or a script that did not compile.
  if (Object.prototype.hasOwnProperty.call(frame, "error")) return { ok: false, error: thrownText(frame.error), ...codePosition(frame.error) };
  const value = frame.result;
  if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, key)) {
    const thrown = value[key] || {};
    const text = thrown.name ? `${thrown.name}: ${thrown.message}` : String(thrown.message);
    return { ok: false, error: text, ...codePosition(thrown) };
  }
  return { ok: true, value };
}

/** The function the eval route runs in the page (serialised: no closures). */
export async function evalInPage(source, wait) {
  // Can this page eval at all? If not, nothing of the code has run yet.
  try {
    (0, eval)("0");
  } catch (e) {
    if (e && e.name === "EvalError") return { ok: false, cspBlocked: true, error: `${e.name}: ${e.message}` };
  }
  try {
    // Indirect eval: the expression runs as page code, not inside this function.
    let value = (0, eval)(source);
    if (wait && value && typeof value.then === "function") value = await value;
    // Firefox copies the value back only after the code ran, and refuses one
    // it cannot copy. Find that out here, where the value can still be named.
    if (typeof structuredClone === "function") {
      try {
        structuredClone(value);
      } catch {
        let kind = typeof value;
        try {
          kind = Object.prototype.toString.call(value);
        } catch {}
        return { ok: false, notSendable: true, kind: String(kind) };
      }
    }
    return { ok: true, value };
  } catch (e) {
    const text = e && typeof e === "object" ? `${e.name || "Error"}: ${e.message || String(e)}` : String(e);
    return { ok: false, error: text };
  }
}

/** Evaluate an expression in the page's own JavaScript context. */
async function evaluateInPage(tabId, expression, awaitPromise) {
  const us = userScriptsApi();
  if (us) return evaluateAsUserScript(us, tabId, expression);
  let frames;
  try {
    frames = await api.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: evalInPage,
      args: [String(expression), !!awaitPromise]
    });
  } catch (e) {
    // The code ran; only its value could not be copied back (a page whose
    // structuredClone was replaced, or a value the check above let through).
    if (NOT_CLONABLE.test(e && e.message ? e.message : String(e))) return { ok: false, error: notSendableText("") };
    throw e;
  }
  const frame = Array.isArray(frames) ? frames[0] : frames;
  const out = frame ? frame.result : undefined;
  if (out && out.notSendable === true) {
    // The kind comes from the page (Symbol.toStringTag): keep only a plain type name.
    const kind = typeof out.kind === "string" && /^\[object [A-Za-z0-9_$]{1,60}\]$/.test(out.kind) ? out.kind : "";
    return { ok: false, error: notSendableText(kind) };
  }
  return out;
}

function typeOfValue(value) {
  if (value === undefined) return { type: "undefined" };
  if (value === null) return { type: "object", subtype: "null", value: null };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "number" || typeof value === "boolean") return { type: typeof value, value };
  if (typeof value === "bigint") return { type: "bigint", description: String(value) };
  if (typeof value === "function") return { type: "function", description: String(value) };
  let description;
  try {
    description = JSON.stringify(value);
  } catch {
    description = String(value);
  }
  return { type: "object", value, description };
}

async function cdpEvaluate(tabId, params) {
  const out = await evaluateInPage(tabId, params.expression, params.awaitPromise);
  if (!out) return { result: {} };
  if (!out.ok) {
    const exceptionDetails = { text: out.error, exception: { type: "object", description: out.error, value: out.error } };
    if (Number.isInteger(out.lineNumber)) exceptionDetails.lineNumber = out.lineNumber;
    if (Number.isInteger(out.columnNumber)) exceptionDetails.columnNumber = out.columnNumber;
    // Familiar's own finding: the page refused eval before the code ran.
    if (out.cspBlocked === true) {
      exceptionDetails.familiarCspBlocked = true;
      exceptionDetails.familiarUserScripts = await userScriptsGap();
    }
    return { result: { type: "object", subtype: "error" }, exceptionDetails };
  }
  return { result: typeOfValue(out.value) };
}

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------

/** The page's devicePixelRatio (1 when the page cannot be read). */
async function pageRatio(tabId) {
  try {
    const frames = await api.scripting.executeScript({ target: { tabId }, func: () => window.devicePixelRatio });
    const dpr = Number(frames && frames[0] && frames[0].result);
    return dpr > 0 ? dpr : 1;
  } catch {
    return 1;
  }
}

/** The tab's zoom factor (1 when unknown). */
async function tabZoom(tabId) {
  try {
    const zoom = Number(await api.tabs.getZoom(tabId));
    return zoom > 0 ? zoom : 1;
  } catch {
    return 1;
  }
}

/**
 * Map a CDP clip onto captureTab's { rect, scale }.
 *
 * Both rectangles are in CSS pixels relative to the document, not the
 * viewport: CDP's Page.captureScreenshot clip is (background.js adds the
 * scroll position), and captureTab's rect is "the area of the document to
 * capture, in CSS pixels, relative to the page" (MDN extensionTypes.ImageDetails;
 * Firefox's WindowGlobalParent.drawSnapshot says the same, and that it is
 * viewport-relative only with drawView, which captureTab does not set). So
 * the rectangle passes through unchanged.
 *
 * Scale differs. In CDP the output is CSS size * clip.scale * devicePixelRatio;
 * captureTab renders at CSS size * scale * zoom (ext-tabs-base.js passes
 * scale * zoom to drawSnapshot; scale defaults to devicePixelRatio). So
 * scale = clip.scale * dpr / zoom.
 */
export function captureOptions(clip, dpr, zoom = 1) {
  if (!clip) return {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const rect = { x: num(clip.x), y: num(clip.y), width: num(clip.width), height: num(clip.height) };
  const clipScale = Number(clip.scale) > 0 ? Number(clip.scale) : 1;
  return { rect, scale: (clipScale * (dpr > 0 ? dpr : 1)) / (zoom > 0 ? zoom : 1) };
}

async function cdpScreenshot(tabId, params) {
  // captureTab returns a data: URL. With no clip it is the visible viewport
  // in device pixels, as CDP gives; with a clip, see captureOptions.
  const quality = Number.isFinite(params && params.quality) ? Math.max(1, Math.min(100, Math.round(params.quality))) : 45;
  const clip = params && params.clip;
  const extra = clip ? captureOptions(clip, await pageRatio(tabId), await tabZoom(tabId)) : {};
  const dataUrl = await api.tabs.captureTab(tabId, { format: "jpeg", quality, ...extra });
  const comma = String(dataUrl).indexOf(",");
  return { data: comma === -1 ? String(dataUrl) : String(dataUrl).slice(comma + 1) };
}

// ---------------------------------------------------------------------------
// Navigation and DOM commands
// ---------------------------------------------------------------------------

async function currentTabUrl(tabId) {
  try {
    return (await api.tabs.get(tabId)).url || "";
  } catch {
    return "";
  }
}

/**
 * Which history steps exist, from the page: the Navigation API's canGoBack /
 * canGoForward where Firefox has it, else history.length (1 means neither).
 * Unknown (a restricted page, or more than one entry without the Navigation
 * API) offers both; navigateToHistoryEntry then checks that the tab moved.
 */
async function historySteps(tabId) {
  try {
    const frames = await api.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        const nav = window.navigation;
        if (nav && typeof nav.canGoBack === "boolean") return { back: nav.canGoBack, forward: nav.canGoForward };
        return history.length <= 1 ? { back: false, forward: false } : null;
      }
    });
    const r = frames && frames[0] && frames[0].result;
    if (r && typeof r.back === "boolean") return { back: r.back, forward: !!r.forward };
  } catch {}
  return { back: true, forward: true };
}

async function tabState(tabId) {
  try {
    const tab = await api.tabs.get(tabId);
    return { url: tab.url || "", status: tab.status || "" };
  } catch {
    return { url: "", status: "" };
  }
}

/** Did the tab start a navigation (a new URL, or loading) within ms? */
async function tabMoved(tabId, before, ms = HISTORY_WAIT_MS) {
  const t0 = Date.now();
  for (;;) {
    const now = await tabState(tabId);
    if (now.url !== before.url || now.status === "loading") return true;
    if (Date.now() - t0 >= ms) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}
let HISTORY_WAIT_MS = 1500;
/** Tests shorten the wait. */
export function setHistoryWait(ms) {
  HISTORY_WAIT_MS = ms;
}

/** A CDP method with no Firefox equivalent: an error, never an empty reply. */
function unsupported(method) {
  return new Error(`unsupported on Firefox: ${method}`);
}

/** Emit a CDP event to whatever is listening, as chrome.debugger.onEvent would. */
function emit(tabId, method, params) {
  for (const fn of eventListeners) {
    try {
      fn({ tabId }, method, params);
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Keeping a driven tab live
// ---------------------------------------------------------------------------

// Chromium keeps a background tab running while a debugger is attached (focus
// emulation). Firefox does not: a tab that is not the selected tab of its
// window, or that sits in a minimized window, runs its timers and animation
// frames about once a second. Each agent group has a window of its own on
// Firefox, so before an action the tab being driven becomes the selected tab
// of that window, and the window is restored if someone minimized it (focus
// then goes back to the window the person was using). A tab in any other
// window (a tab the person handed over, a group from an older build) is left
// exactly as it is: selecting it would switch what the person is looking at.
async function keepLive(tabId) {
  let tab;
  try {
    tab = await api.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab || !(await isGroupWindow(api, tab.windowId))) return;
  if (!tab.active) {
    try {
      await api.tabs.update(tabId, { active: true });
    } catch {}
  }
  try {
    const win = await api.windows.get(tab.windowId);
    if (win && win.state === "minimized") {
      await keepPersonFocus(api, () => api.windows.update(tab.windowId, { state: "normal" }));
    }
  } catch {}
}

// Commands with nothing to do on Firefox (attaching and domains). Focus
// emulation is one: keepLive does its job here.
const NO_PAGE_WORK = new Set([
  "Runtime.enable",
  "Runtime.disable",
  "Runtime.releaseObjectGroup",
  "Page.enable",
  "Page.disable",
  "DOM.enable",
  "DOM.disable",
  "Network.enable",
  "Network.disable",
  "Console.enable",
  "Console.disable",
  "Emulation.clearDeviceMetricsOverride",
  "Emulation.setFocusEmulationEnabled",
  "Emulation.setDeviceMetricsOverride"
]);

async function cdpSend(tabId, method, params) {
  // Attaching and domains: nothing to do, and no live tab needed.
  if (NO_PAGE_WORK.has(method)) return {};
  await keepLive(tabId);
  switch (method) {
    // --- page JavaScript --------------------------------------------------
    case "Runtime.evaluate":
      return cdpEvaluate(tabId, params);
    // Firefox has no remote object handles: Runtime.evaluate returns its value
    // by value, so a promise is already settled and an object has no objectId
    // to call a function on. Saying so beats inventing an empty result.
    case "Runtime.awaitPromise":
    case "Runtime.callFunctionOn":
      throw unsupported(method);

    // --- screenshots ------------------------------------------------------
    case "Page.captureScreenshot":
      return cdpScreenshot(tabId, params || {});

    // --- input ------------------------------------------------------------
    case "Input.dispatchMouseEvent":
    case "Input.dispatchKeyEvent":
    case "Input.insertText":
    case "Input.dispatchTouchEvent":
    case "Input.synthesizeTapGesture":
    case "Input.synthesizeScrollGesture":
    case "Input.dispatchDragEvent":
      await messageTab(tabId, { __familiarFirefoxInput: true, method, params: params || {} });
      return {};

    // --- navigation -------------------------------------------------------
    case "Page.navigate": {
      await api.tabs.update(tabId, { url: String(params && params.url) });
      return { frameId: "0", loaderId: "firefox", url: String(params && params.url) };
    }
    case "Page.getNavigationHistory": {
      // Firefox hides the history list, but it can step one entry back or
      // forward, which is all Familiar asks for (sessions/navigate.js reads
      // entries[currentIndex +- 1] and passes its id to navigateToHistoryEntry).
      // Offer only the steps that exist, when the page can tell.
      const can = await historySteps(tabId);
      const entries = [];
      if (can.back) entries.push({ id: -1, url: "", title: "Back" });
      entries.push({ id: 0, url: await currentTabUrl(tabId), title: "" });
      if (can.forward) entries.push({ id: 1, url: "", title: "Forward" });
      return { currentIndex: can.back ? 1 : 0, entries };
    }
    case "Page.navigateToHistoryEntry": {
      const id = Number(params && params.entryId);
      if (id === 0) return {};
      const way = id < 0 ? "back" : "forward";
      const before = await tabState(tabId);
      try {
        if (id < 0) await api.tabs.goBack(tabId);
        else await api.tabs.goForward(tabId);
      } catch (e) {
        throw new Error(`Firefox could not go ${way} in tab ${tabId}: ${(e && e.message) || e}`);
      }
      // tabs.goBack resolves at once even when there is nothing to go back to
      // (Firefox's ext-tabs.js calls the browser's goBack, which does nothing
      // without an entry). So check that the tab started to move.
      if (!(await tabMoved(tabId, before))) {
        const e = new Error(`no page to go ${way} to in tab ${tabId}: Firefox stayed on ${before.url || "the same page"}`);
        e.code = "no_history";
        throw e;
      }
      return {};
    }
    case "Page.getFrameTree":
      return { frameTree: { frame: { id: "0", url: await currentTabUrl(tabId), loaderId: "firefox" }, childFrames: [] } };
    case "Page.setDocumentContent":
      await messageTab(tabId, { __familiarFirefoxInput: true, method: "SetDocumentContent", params: params || {} });
      return {};

    // --- file inputs and dialogs: best effort -----------------------------
    case "DOM.getDocument":
      return { root: { nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: "#document" } };
    case "DOM.querySelector": {
      const found = await messageTab(tabId, {
        __familiarFirefoxInput: true,
        method: "QuerySelector",
        params: { selector: String((params && params.selector) || "") }
      });
      return { nodeId: found && found.nodeId ? found.nodeId : 0 };
    }
    // No node handles in Firefox: upload_image at a coordinate needs these,
    // and a placeholder would make it guess wrong.
    case "DOM.getNodeForLocation":
    case "DOM.resolveNode":
      throw unsupported(method);
    case "DOM.setFileInputFiles": {
      const done = await messageTab(tabId, {
        __familiarFirefoxInput: true,
        method: "SetFileInputFiles",
        params: params || {}
      });
      if (done && done.ok === false) throw new Error(done.error || "could not attach files");
      return {};
    }
    case "Page.handleJavaScriptDialog": {
      // The wrapper already returned its answer to the page; this closes the
      // dialog state. dialogs.js does not call it for a dialog marked
      // firefoxAnswered: it reports what the page really got instead.
      await messageTab(tabId, {
        __familiarFirefoxInput: true,
        method: "HandleJavaScriptDialog",
        params: params || {}
      });
      emit(tabId, "Page.javascriptDialogClosed", { result: !!(params && params.accept) });
      return {};
    }

    default:
      throw unsupported(method);
  }
}

// ---------------------------------------------------------------------------
// chrome.debugger
// ---------------------------------------------------------------------------

const attached = new Set();
const eventListeners = new Set();
const detachListeners = new Set();

// Firefox has no way to watch or answer a page's alert/confirm/prompt from an
// extension, and an open dialog freezes the tab's content scripts, which would
// hang every tool call. So a tab an agent is driving gets the page's dialog
// functions wrapped when the debugger attaches, and unwrapped on detach: the
// person's own tabs are left alone, and nothing is left behind afterwards.
//
// The wrapper cannot block the page while the extension decides (Firefox gives
// a dialog no hook to answer later), so it reports the dialog and returns the
// value Chromium gives when a dialog is dismissed - alert nothing, confirm
// false, prompt null - never "yes". Familiar's own socket then sees a normal
// Page.javascriptDialogOpening, so its dialog state, handle_dialog and the
// js_dialogs setting take their usual path.
const DIALOG_SHIM = () => {
  const KEY = "__familiarDialogs";
  if (window[KEY]) return true;
  const state = { originals: {}, log: [] };
  try {
    Object.defineProperty(window, KEY, { value: state, enumerable: false, configurable: true });
  } catch {
    return false;
  }
  // pageGot: what the page already received, "ok" (alert), "cancel" (confirm
  // false, prompt null) or "default" (prompt with a default: that text).
  const report = (type, message, defaultPrompt, pageGot) => {
    state.log.push({ type, message, defaultPrompt, pageGot, t: Date.now() });
    if (state.log.length > 20) state.log.shift();
    try {
      document.dispatchEvent(
        new CustomEvent("familiar:dialog", { detail: { type, message, defaultPrompt, pageGot } })
      );
    } catch {}
  };
  const wrap = (name, answer) => {
    const original = window[name];
    if (typeof original !== "function") return;
    state.originals[name] = original;
    window[name] = function (...args) {
      const value = answer(args);
      const pageGot = name === "alert" ? "ok" : typeof value === "string" ? "default" : "cancel";
      report(name, args.length ? String(args[0]) : "", typeof args[1] === "string" ? args[1] : "", pageGot);
      return value;
    };
  };
  wrap("alert", () => undefined);
  wrap("confirm", () => false);
  wrap("prompt", (args) => (typeof args[1] === "string" ? args[1] : null));
  if (typeof window.print === "function") {
    const original = window.print;
    state.originals.print = original;
    window.print = function () {
      report("print", "", "", "cancel");
    };
  }
  return true;
};

const DIALOG_UNSHIM = () => {
  const KEY = "__familiarDialogs";
  const state = window[KEY];
  if (!state) return false;
  for (const [name, fn] of Object.entries(state.originals || {})) {
    try {
      window[name] = fn;
    } catch {}
  }
  try {
    delete window[KEY];
  } catch {}
  return true;
};

async function installDialogShim(tabId) {
  try {
    // The content scripts carry the listener that turns the page event into a
    // Page.javascriptDialogOpening below.
    await api.scripting.executeScript({ target: { tabId }, files: INPUT_SCRIPTS });
  } catch {}
  try {
    await api.scripting.executeScript({ target: { tabId }, world: "MAIN", func: DIALOG_SHIM });
  } catch {
    // a restricted page (about:, the add-ons manager); dialogs there do not matter
  }
}

async function uninstallDialogShim(tabId) {
  try {
    await api.scripting.executeScript({ target: { tabId }, world: "MAIN", func: DIALOG_UNSHIM });
  } catch {}
}

const debuggerApi = {
  // Tools that Firefox cannot serve read this instead of returning an empty
  // list as if the page had nothing to show.
  firefox: true,
  async attach(target) {
    const tabId = target && target.tabId;
    if (attached.has(tabId)) throw new Error("Another debugger is already attached to the tab with id: " + tabId);
    attached.add(tabId);
    await keepLive(tabId);
    await installDialogShim(tabId);
  },
  async detach(target) {
    const tabId = target && target.tabId;
    if (!attached.delete(tabId)) throw new Error("Debugger is not attached to the tab with id: " + tabId);
    await uninstallDialogShim(tabId);
  },
  async sendCommand(target, method, params) {
    const tabId = target && target.tabId;
    if (!attached.has(tabId)) throw new Error("Debugger is not attached to the tab with id: " + tabId);
    return cdpSend(tabId, method, params || {});
  },
  onEvent: {
    addListener(fn) {
      eventListeners.add(fn);
    },
    removeListener(fn) {
      eventListeners.delete(fn);
    },
    hasListener(fn) {
      return eventListeners.has(fn);
    }
  },
  onDetach: {
    addListener(fn) {
      detachListeners.add(fn);
    },
    removeListener(fn) {
      detachListeners.delete(fn);
    },
    hasListener(fn) {
      return detachListeners.has(fn);
    }
  }
};

// A new document in a tab an agent drives needs the dialog wrapper again: the
// attach-time copy went away with the old document. Injecting on "loading"
// would run before the page has any dialogs to wrap, so wait for "complete";
// a dialog raised while a page is still loading stays Firefox's own.
api.tabs.onUpdated.addListener((tabId, change) => {
  if (!attached.has(tabId)) return;
  if (change && change.status === "complete") installDialogShim(tabId);
});

// A tab that closes takes its (fake) debugger session with it, and the
// extension is told, exactly as Chromium would.
api.tabs.onRemoved.addListener((tabId) => {
  if (!attached.delete(tabId)) return;
  for (const fn of detachListeners) {
    try {
      fn({ tabId }, "target_closed");
    } catch {}
  }
});

// A group window that closes (its last tab closed, or the person closed it)
// is forgotten; Firefox does not reuse window ids within a session.
if (api.windows && api.windows.onRemoved) {
  api.windows.onRemoved.addListener((windowId) => {
    forgetGroupWindow(api, windowId);
  });
}

// A dialog raised by a wrapped tab: the content script forwards the page's
// event here, and it leaves as the ordinary CDP event Familiar already handles.
api.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.__familiarFirefoxDialog !== true) return false;
  const tabId = sender && sender.tab && sender.tab.id;
  if (typeof tabId !== "number" || !attached.has(tabId)) return false;
  const type = ["alert", "confirm", "prompt", "print"].includes(msg.type) ? msg.type : "alert";
  // The page already has its answer (the wrapper cannot wait): say which, so
  // handle_dialog and js_dialogs report what happened instead of "accepted".
  const got = ["ok", "cancel", "default"].includes(msg.pageGot) ? msg.pageGot : type === "alert" ? "ok" : "cancel";
  emit(tabId, "Page.javascriptDialogOpening", {
    type: type === "print" ? "alert" : type,
    message: String(msg.message || ""),
    defaultPrompt: String(msg.defaultPrompt || ""),
    url: String((sender.tab && sender.tab.url) || ""),
    firefoxAnswered: { got, text: got === "default" ? String(msg.defaultPrompt || "") : null }
  });
  return false;
});

// ---------------------------------------------------------------------------
// chrome.sidePanel over sidebar_action
// ---------------------------------------------------------------------------

// Firefox opens a sidebar from a click on the toolbar icon only if the
// extension asks for it (sidebarAction.open, inside the click's user gesture).
// Chromium says it with setPanelBehavior({openPanelOnActionClick}); that is
// what "a click on the icon opens the panel" in familiar/panel/index.js means.
let openPanelOnActionClick = false;

async function openSidebar() {
  try {
    if (openPanelOnActionClick && typeof api.sidebarAction.toggle === "function") {
      await api.sidebarAction.toggle();
      return;
    }
    await api.sidebarAction.open();
  } catch {
    // no user gesture (a call from the settings page), or no such sidebar
  }
}

const sidePanelApi = {
  async open() {
    await openSidebar();
  },
  async setPanelBehavior(options) {
    if (options && typeof options.openPanelOnActionClick === "boolean") openPanelOnActionClick = options.openPanelOnActionClick;
  },
  async setOptions() {},
  async getOptions() {
    return { enabled: true, openPanelOnActionClick };
  }
};

api.action.onClicked.addListener(() => {
  if (openPanelOnActionClick) openSidebar();
});

// Firefox has no offscreen documents; the recorder reports this itself.
globalThis.chrome = new Proxy(api, {
  get(target, prop) {
    if (prop === "debugger") return debuggerApi;
    if (prop === "sidePanel") return sidePanelApi;
    return target[prop];
  },
  has(target, prop) {
    return prop === "debugger" || prop === "sidePanel" || prop in target;
  }
});

export { cdpSend, unsupported, DIALOG_SHIM, DIALOG_UNSHIM, debuggerApi, keepLive };
