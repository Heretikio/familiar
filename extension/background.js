// The extension's service worker. It keeps the connection to the native host,
// drives pages through chrome.debugger (CDP), runs the browser tools, owns the
// MCP tab group, stores settings, keeps diagnostics and hosts the recorder.
//
// This file is an ES module (manifest "background.type": "module").

import * as humanize from "./humanize/index.js";
import * as audit from "./audit/index.js";
import { familiar } from "./familiar/registry.js";
import { createRecorder, ensureOffscreen, readTranscribeKey } from "./recorder/worker.js";
import { imageBytesForName } from "./familiar/media/util.js";
import { checkPainting, nudgeRenderer, readViewportContent } from "./familiar/media/paint-check.js";
import { BUILD_LIST, buildFiles, buildHash } from "./familiar/build.js";
import { LOADED_BUILD } from "./familiar/build-id.js";
import { hiddenText } from "./familiar/secret-field.js";
import { openAgentTab, selectNewTab, windowMode } from "./familiar/agent-window.js";
import { normalizeTranscribeConfig } from "./recorder/transcribe.js";
import { closeTabs } from "./familiar/close-tabs.js";

// A promise that fails with nobody listening is logged by the browser and
// otherwise ignored here; it must never end the worker.
function swallowRejection(ev) {
  ev.preventDefault();
}
self.addEventListener("unhandledrejection", swallowRejection);

// The name install.sh registers in the native messaging manifest.
const HOST_APP_ID = "io.heretik.familiar";

// Upper bound for one debugger command, attach included. A command that never
// answers (a frozen renderer, a tab in the back-forward cache) would otherwise
// hold the tool call until the MCP client gives up.
const DEBUGGER_CALL_LIMIT_MS = 20000;
const WORKER_STARTED_AT = Date.now();

// --- Worker state ------------------------------------------------------------
// The open native messaging port, or null while there is none.
let hostPort = null;
// The tab group the browser tools work in: its id (null when not known) and
// the ids of the tabs believed to belong to it.
const mcpGroup = { id: null, members: new Set() };
// Per tab, keyed by tab id:
const attachedTabs = new Map(); // live debugger sessions, { enabledDomains: Set of CDP domains }
const attachInFlight = new Map(); // an attach that is still running (a Promise)
const consoleMessages = new Map(); // captured console lines, { level, text, url, timestamp }[]
const networkRequests = new Map(); // captured requests, { url, method, status, statusText, type, mimeType, timestamp }[]
const networkIndex = new Map(); // CDP requestId => { list, rec } for the request list above
const networkRecordIds = new WeakMap(); // request record => its CDP requestId
const pointerPosByTab = new Map(); // where the mouse was last sent, { x, y }
// Screenshots the model may refer to later, image id => base64 JPEG.
const screenshotStore = new Map();

// The demonstration recorder (recorder/worker.js). Created here so its state
// object exists before the core is handed to the registry; its listeners are
// installed in the recorder section further down.
const recorderModule = createRecorder({
  getNativePort: () => hostPort,
  checkTranscribeKey,
  onAuditEvents: (msg) => callAudit("ingest", msg),
  onTabRemoved: (tabId) => callAudit("tabRemoved", tabId),
});
const recorder = recorderModule.state;

/** A tool result made of one text block. */
const asText = (message) => ({ content: [{ type: "text", text: String(message) }] });

/** A tool result's image block for a base64 JPEG. */
const jpegBlock = (data) => ({ type: "image", data, mimeType: "image/jpeg" });

/** Put `head` in front of the first text block of a result (in place). */
function prependText(result, head) {
  result.content[0].text = head + result.content[0].text;
  return result;
}

/** Put `line` after the first text block of a result (the block is replaced, not changed). */
function appendTextLine(result, line) {
  if (!result || !Array.isArray(result.content) || !result.content.length) return result;
  const first = result.content[0];
  if (!first || first.type !== "text") return result;
  return { ...result, content: [{ ...first, text: `${first.text}\n${line}` }, ...result.content.slice(1)] };
}

// Firefox has no debugger API: mouse and keyboard input is replayed as ordinary
// DOM events, which are untrusted. The tools say so, so an agent that sees a
// click ignored knows why.
const FIREFOX_SYNTHETIC_INPUT = new Set([
  "left_click",
  "right_click",
  "double_click",
  "triple_click",
  "hover",
  "type",
  "key",
  "scroll",
  "scroll_to",
  "left_click_drag"
]);
const SYNTHETIC_INPUT_NOTE =
  "Firefox: input was replayed as DOM events (event.isTrusted is false), so a page that only trusts real user input may ignore it.";

/** On Firefox, say when a result came from replayed input. */
async function noteSyntheticInput(name, result) {
  try {
    const browser = await browserName();
    if (browser !== "Firefox" && browser !== "LibreWolf") return result;
    if (name === "form_input") {
      return appendTextLine(result, "Firefox: the value was set from a script, not typed, so no key events were sent.");
    }
    if (name === "insert_text") {
      return appendTextLine(result, "Firefox: the text was inserted from a page script (an editing command or the field's value setter), so the page saw no key events.");
    }
    if (FIREFOX_SYNTHETIC_INPUT.has(name)) return appendTextLine(result, SYNTHETIC_INPUT_NOTE);
  } catch {}
  return result;
}

// Wording shared with the feature modules and the failure detector in
// familiar/registry.js, so it must not change.
const notInGroup = (id) => asText(`Tab ${id} is not in the MCP group.`);

const sleep = (ms) => new Promise((wake) => setTimeout(wake, ms));

function errMessage(e) {
  return (e && e.message) || String(e);
}

// ===========================================================================
// Diagnostics: the debug event ring and the call timing ring
// ===========================================================================

const EVENT_RING_SIZE = 1000;
const debugEvents = [];
let eventsEvicted = 0;

/**
 * Append one diagnostic event. Never throws. extra.session names the session
 * the event belongs to (a tool call's own lines); the debug tool shows a
 * session only its own events, the events about its own tabs, and the ones
 * that belong to no session and no tab (the native port, say).
 */
function debugLog(kind, detail, extra) {
  try {
    const ev = { t: Date.now(), kind: String(kind || "misc"), detail: String(detail ?? "").slice(0, 300) };
    if (extra && typeof extra === "object") {
      if (typeof extra.session === "string" && extra.session) ev.session = extra.session;
      if (extra.tab !== undefined && extra.tab !== null) ev.tab = extra.tab;
      if (Number.isFinite(extra.ms)) ev.ms = extra.ms;
      if (Number.isFinite(extra.x)) ev.x = extra.x;
      if (Number.isFinite(extra.y)) ev.y = extra.y;
      if (extra.err) ev.err = String(extra.err).slice(0, 300);
    }
    debugEvents.push(ev);
    if (debugEvents.length > EVENT_RING_SIZE) {
      const extraCount = debugEvents.length - EVENT_RING_SIZE;
      debugEvents.splice(0, extraCount);
      eventsEvicted += extraCount;
    }
  } catch {}
}

/** The session a debug event is filed under for this caller, or null. */
function debugSessionOf(meta) {
  // The same key the permissions gate files its own lines under (sessionKey).
  if (meta && meta.session) return String(meta.session);
  return meta && meta.clientId ? `client-${meta.clientId}` : null;
}

/**
 * Which debug events this caller may see: all of them in dangerous bypass
 * mode, else its own session's, those about tabs it may see (the sessions
 * module's tabVisibleTo), and those of no session and no tab.
 */
async function debugEventsVisibleTo(meta) {
  const events = debugEvents.slice();
  if (familiar.isBypass(meta || {})) return events;
  const caller = debugSessionOf(meta);
  const visible = familiar.getOverride("tabVisibleTo");
  const seen = new Map();
  const tabOk = async (tab) => {
    if (typeof visible !== "function") return true;
    const key = String(tab);
    if (!seen.has(key)) {
      let v = false;
      try {
        v = !!(await visible(Number(tab), meta || {}));
      } catch {}
      seen.set(key, v);
    }
    return seen.get(key);
  };
  const out = [];
  for (const e of events) {
    if (e.session !== undefined) {
      if (e.session === caller) out.push(e);
    } else if (e.tab !== undefined) {
      if (await tabOk(e.tab)) out.push(e);
    } else out.push(e);
  }
  return out;
}

/** get_config's perTab, limited to the tabs this caller may see (all in bypass). */
async function perTabVisibleTo(meta) {
  const all = settingsStore.byTab || {};
  const visible = familiar.getOverride("tabVisibleTo");
  if (familiar.isBypass(meta || {}) || typeof visible !== "function") return all;
  const out = {};
  for (const [tab, cfg] of Object.entries(all)) {
    let ok = false;
    try {
      ok = !!(await visible(Number(tab), meta || {}));
    } catch {}
    if (ok) out[tab] = cfg;
  }
  return out;
}

function summarizeValue(v, depth = 0) {
  if (typeof v === "string") {
    if (v.length <= 60) return JSON.stringify(v);
    return JSON.stringify(v.slice(0, 60)) + `...(+${v.length - 60})`;
  }
  if (Array.isArray(v)) {
    if (depth > 0) return `[${v.length} items]`;
    const head = v.slice(0, 4).map((x) => summarizeValue(x, depth + 1));
    if (v.length > 4) head.push(`+${v.length - 4}`);
    return `[${head.join(",")}]`;
  }
  if (v && typeof v === "object") return "{...}";
  return String(v);
}

/** Tool arguments on one line as key=value pairs (the tab id is implied elsewhere). */
function summarizeArgs(args) {
  if (args === null || typeof args !== "object") return "(no args)";
  let pairs;
  try {
    pairs = Object.keys(args)
      .filter((name) => name !== "tabId")
      .map((name) => name + "=" + summarizeValue(args[name]));
  } catch {
    return "(arguments could not be read)";
  }
  return pairs.length === 0 ? "(no args)" : pairs.join(" ");
}

const TIMING_MAX = 600;
// The browser's own new-tab page, by any of its addresses.
const NEW_TAB_PAGE = /^(?:chrome|edge|brave):\/\/(?:newtab|new-tab-page)\/?$/;
const TIMINGS_KEY = "mcp_call_timings";
const BOOT_KEY = "mcp_boot_at";
let timingLog = [];
let timingAppends = 0;

function noteCallTiming(entry) {
  try {
    timingLog.push(entry);
    if (timingLog.length > TIMING_MAX) timingLog.splice(0, timingLog.length - TIMING_MAX);
    timingAppends++;
    if (timingAppends % 20 === 0) {
      Promise.resolve(chrome.storage.session.set({ [TIMINGS_KEY]: timingLog.slice(), [BOOT_KEY]: WORKER_STARTED_AT })).catch(() => {});
    }
  } catch {}
}

// ===========================================================================
// Settings: defaults in storage.local, per-tab overrides in storage.session
// ===========================================================================

const CONFIG_KEY = "familiar_config_v1";
const PER_TAB_SETTINGS_KEY = "familiar_tab_config_v1";
const BUILTIN_DEFAULTS = Object.freeze({
  humanize: false,
  humanize_speed: "fast",
  humanize_seed: null,
  audit_mode: "off"
});
const HAND_KEYS = ["humanize", "humanize_speed", "humanize_seed"];

// The values the built-in keys accept. A value outside these would be stored
// and then quietly ignored, so set_config refuses it instead.
const BUILTIN_VALUE_CHECKS = {
  humanize: (v) => typeof v === "boolean",
  humanize_speed: (v) => ["fastest", "fast", "natural", "relaxed"].includes(v),
  humanize_seed: (v) => typeof v === "number" && Number.isFinite(v),
  audit_mode: (v) => v === "off" || v === "audit"
};

// The catalog get_config reports. Feature modules add their keys to this same
// object through familiar.registerConfig, also after start-up.
const SETTING_DEFS = {
  humanize:
    "true or false (default false). Move the mouse along curved, human-paced paths, hold clicks for a realistic time and type with human gaps between keys. Every action ends in the same place with the same result; it only takes longer.",
  humanize_speed:
    '"fastest", "fast" (default), "natural" or "relaxed". How much time humanized motion and typing may take. Only used while humanize is true.',
  humanize_seed:
    "A number, or null (default) for a random one. Fixes the simulated hand (its speed, steadiness and typing tempo) so humanized input can be reproduced. Only used while humanize is true.",
  audit_mode:
    '"off" (default) or "audit". Audit mode keeps a replayable log of what each MCP session did: every tab a tool touches gets a DOM recording from that moment on, and the Audits section of the options page plays a session\'s tabs back as a single timeline. Only the DOM is captured (from an isolated world), never pixels, so video and canvas content will be blank.'
};

const settingsStore = { default: { ...BUILTIN_DEFAULTS }, byTab: {} };
// JSON of values this worker wrote itself, so their storage echo is not
// applied a second time over a newer in-memory value.
const ownLocalWrites = new Set();
const ownSessionWrites = new Set();

function plainObject(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

async function loadStoredConfig() {
  try {
    const [local, session] = await Promise.all([
      Promise.resolve(chrome.storage.local.get(CONFIG_KEY)).catch(() => ({})),
      Promise.resolve(chrome.storage.session.get(PER_TAB_SETTINGS_KEY)).catch(() => ({}))
    ]);
    settingsStore.default = { ...BUILTIN_DEFAULTS, ...plainObject(local && local[CONFIG_KEY]) };
    settingsStore.byTab = { ...plainObject(session && session[PER_TAB_SETTINGS_KEY]) };
  } catch {}
  syncAuditMode();
  return settingsStore;
}

// Before the rename to Familiar, stored keys were spelled "ocic_*". On the
// first start after the update, copy each such key to its new name once
// (the old values win over anything this start wrote meanwhile), then
// reload so every module starts from the copied values.
const LEGACY_MARK = "familiar_migrated_v1";
// A first install opens the Get started page: every requirement, one row each.
chrome.runtime.onInstalled?.addListener((details) => {
  if (!details || details.reason !== "install") return;
  try {
    Promise.resolve(chrome.tabs.create({ url: chrome.runtime.getURL("settings/get-started.html") })).catch(() => {});
  } catch {}
});
// Import settings (Get started page) writes this key and reloads the
// extension, which closes the page; the new worker opens it again, once.
const REOPEN_KEY = "familiar_reopen_get_started";
(async () => {
  const got = await chrome.storage.local.get(REOPEN_KEY);
  const at = got && got[REOPEN_KEY];
  if (!at) return;
  await chrome.storage.local.remove(REOPEN_KEY);
  if (Date.now() - Number(at) < 120000) await chrome.tabs.create({ url: chrome.runtime.getURL("settings/get-started.html") });
})().catch(() => {});
chrome.runtime.onInstalled?.addListener((details) => {
  if (!details || details.reason !== "update") return;
  (async () => {
    const all = await chrome.storage.local.get(null);
    if (all[LEGACY_MARK]) return;
    const copy = {};
    for (const [key, value] of Object.entries(all)) {
      if (key.includes("ocic")) copy[key.replace(/ocic/g, "familiar")] = value;
    }
    await chrome.storage.local.set({ ...copy, [LEGACY_MARK]: { at: Date.now(), keys: Object.keys(copy).length } });
    if (Object.keys(copy).length) chrome.runtime.reload();
  })().catch(() => {});
});

const configHydrated = loadStoredConfig();

// The build id of the code this worker runs: the stamp in familiar/build-id.js
// (see familiar/build.js), with the manifest version. doctor.js and the
// bench compare it with the checkout. onDisk is the same hash over the
// extension's files as they are on disk now; when it differs, the files
// changed after this worker was loaded and the extension needs a reload.
async function computeBuildInfo() {
  let version = "";
  try {
    version = chrome.runtime.getManifest().version || "";
  } catch {}
  try {
    const read = async (file) => new Uint8Array(await (await fetch(chrome.runtime.getURL(file))).arrayBuffer());
    const sha256Hex = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
    const list = buildFiles(JSON.parse(new TextDecoder().decode(await read(BUILD_LIST))));
    const onDisk = await buildHash(list, read, sha256Hex);
    return { version, build: LOADED_BUILD, onDisk, stale: onDisk !== LOADED_BUILD, files: list.length };
  } catch (e) {
    return { version, build: LOADED_BUILD, onDisk: "unknown", stale: null, files: 0, error: errMessage(e) };
  }
}

// Stale code: the files changed on disk after Chrome loaded this worker, and
// Chrome keeps running the old worker (even across a browser restart) until
// the extension is reloaded. Checked once per worker start and on each
// get_config. The settings overview shows it (storage.session), and the
// first tool result an agent gets from this worker carries a note.
const STALE_KEY = "familiar_build_stale";
const STALE_NOTE =
  "Note: Familiar's files changed on disk; the running code is older. Ask the user to reload the extension " +
  "(the reload arrow on the Familiar card in the extensions page, or node host/doctor.js --reload). Restarting the browser is not enough.";
let buildState = null;
let staleNoteSent = false;
function noteBuildState(info) {
  buildState = info || null;
  try {
    if (info && info.stale === true) chrome.storage.session.set({ [STALE_KEY]: { build: info.build, onDisk: info.onDisk, at: Date.now() } });
    else if (info && info.stale === false) chrome.storage.session.remove(STALE_KEY);
  } catch {}
  return info;
}
const buildInfo = computeBuildInfo().then(noteBuildState);

function resolvedSettings(tabId) {
  // No tab means the defaults only. String(undefined) would otherwise merge
  // an entry stored under the key "undefined".
  if (tabId === undefined || tabId === null) return { ...settingsStore.default };
  return { ...settingsStore.default, ...plainObject(settingsStore.byTab[String(tabId)]) };
}

function rememberWrite(set, value) {
  try {
    set.add(JSON.stringify(value));
    if (set.size > 50) set.delete(set.values().next().value);
  } catch {}
}

function persistDefaults() {
  rememberWrite(ownLocalWrites, settingsStore.default);
  return Promise.resolve(chrome.storage.local.set({ [CONFIG_KEY]: settingsStore.default })).catch((e) =>
    debugLog("tool", `settings not saved: ${errMessage(e)}`)
  );
}

function persistTabOverrides() {
  rememberWrite(ownSessionWrites, settingsStore.byTab);
  return Promise.resolve(chrome.storage.session.set({ [PER_TAB_SETTINGS_KEY]: settingsStore.byTab })).catch((e) =>
    debugLog("tool", `per-tab settings not saved: ${errMessage(e)}`)
  );
}

/** Copy of obj with one key set, or removed when value is null/undefined. */
function withEntry(obj, name, value) {
  const copy = { ...obj };
  if (value === null || value === undefined) delete copy[name];
  else copy[name] = value;
  return copy;
}

/**
 * Change one setting: the shared default when tabId is absent, otherwise one
 * tab's override (null or undefined removes it). Memory changes first and
 * storage after, so a read right after this call already sees the new value.
 */
async function storeSetting(name, value, tabId) {
  await configHydrated;
  const field = String(name);
  const forOneTab = tabId !== undefined && tabId !== null;
  if (!forOneTab) {
    settingsStore.default = { ...BUILTIN_DEFAULTS, ...withEntry(settingsStore.default, field, value) };
    syncAuditMode();
    await persistDefaults();
    return { ...settingsStore.default };
  }
  const overrides = withEntry(plainObject(settingsStore.byTab[String(tabId)]), field, value);
  settingsStore.byTab = withEntry(settingsStore.byTab, String(tabId), Object.keys(overrides).length ? overrides : null);
  await persistTabOverrides();
  return resolvedSettings(tabId);
}

/** A closed tab's overrides go with it. */
function forgetTabOverrides(tabId) {
  if (!Object.hasOwn(settingsStore.byTab, String(tabId))) return;
  settingsStore.byTab = withEntry(settingsStore.byTab, String(tabId), null);
  persistTabOverrides();
}

chrome.storage.onChanged.addListener((changes, area) => {
  try {
    if (area === "local" && changes[CONFIG_KEY]) {
      const nv = changes[CONFIG_KEY].newValue;
      const json = JSON.stringify(nv === undefined ? null : nv);
      if (ownLocalWrites.has(json)) ownLocalWrites.delete(json);
      else settingsStore.default = { ...BUILTIN_DEFAULTS, ...plainObject(nv) };
      syncAuditMode();
    }
    if (area === "session" && changes[PER_TAB_SETTINGS_KEY]) {
      const nv = changes[PER_TAB_SETTINGS_KEY].newValue;
      const json = JSON.stringify(nv === undefined ? null : nv);
      if (ownSessionWrites.has(json)) ownSessionWrites.delete(json);
      else settingsStore.byTab = { ...plainObject(nv) };
    }
  } catch {}
});

// --- audit module bridge ---------------------------------------------------
// The audit module is reached by name and only when the export exists, so a
// mismatch or a missing function never stops the worker.
function auditFn(name) {
  try {
    const f = audit && audit[name];
    return typeof f === "function" ? f : null;
  } catch {
    return null;
  }
}

/** Call an audit export if it exists; never throws, resolves to its result or null. */
function callAudit(name, ...args) {
  const f = auditFn(name);
  if (!f) return Promise.resolve(null);
  try {
    return Promise.resolve(f(...args)).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function syncAuditMode() {
  const set = auditFn("setEnabled");
  if (!set) return;
  try {
    set(settingsStore.default.audit_mode === "audit");
  } catch {}
}

// ===========================================================================
// Browser detection
// ===========================================================================

let browserNamePromise = null;
let braveCached = null;

async function sniffBrowser() {
  try {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    if (!nav) return "Chrome";
    if (nav.brave && typeof nav.brave.braveBrowser === "function") {
      try {
        if (await nav.brave.braveBrowser()) return "Brave";
      } catch {}
    }
    const ua = typeof nav.userAgent === "string" ? nav.userAgent : "";
    if (/\bEdg(e|A|iOS)?\//.test(ua)) return "Edge";
    if (/\bOPR\/|\bOpera\b/.test(ua)) return "Opera";
    // Firefox has no userAgentData: ask the browser itself.
    if (/\bFirefox\/|\bLibreWolf\//.test(ua)) {
      try {
        const info = await (globalThis.browser && globalThis.browser.runtime.getBrowserInfo());
        if (info && info.name === "Firefox") return /LibreWolf/i.test(ua) ? "LibreWolf" : "Firefox";
      } catch {}
      return "Firefox";
    }
    const brands = nav.userAgentData && Array.isArray(nav.userAgentData.brands) ? nav.userAgentData.brands : [];
    if (brands.some((b) => b && /brave/i.test(String(b.brand)))) return "Brave";
  } catch {}
  return "Chrome";
}

/** "Brave", "Edge", "Opera" or "Chrome". */
function detectBrowser() {
  if (!browserNamePromise) browserNamePromise = sniffBrowser().catch(() => "Chrome");
  return browserNamePromise;
}

async function braveBrowser() {
  if (braveCached === null) braveCached = (await detectBrowser()) === "Brave";
  return braveCached;
}

// A repeating alarm wakes the worker now and then; each wake reopens the
// native port if it was lost. Audit idle reaping is deliberately not done
// here: streams end when their tab closes, a long-idle one stays open.
const WAKE_ALARM = "keepalive";
chrome.alarms.create(WAKE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === WAKE_ALARM) ensureHostConnection();
});

// ===========================================================================
// Native messaging
// ===========================================================================

const HEARTBEAT_MS = 15000;
const RECONNECT_MS = 250;
// A host that answers heartbeats (heartbeat_ack) and then says nothing for
// this long is treated as gone, even if Chrome never reported the port closed.
const HOST_SILENT_MS = 45000;
// The longest a release window (switch_browser) may hold connections back.
const RELEASE_MAX_MS = 15000;
let heartbeatTimer = null;
let retryTimer = null;
let retryDue = 0;
// While Date.now() is before this, connection attempts wait (switch_browser).
let releaseUntil = 0;
// When the host last sent anything, and whether it answers heartbeats at all
// (hosts from before heartbeat_ack never do; the silence check needs one).
let lastHeardFromHost = 0;
let hostAcksHeartbeats = false;
const nativeWaiters = new Map(); // request id -> { resolve, reject, timer }
const pendingShots = new Map(); // save id -> { resolve, reject, timer }
let nativeSeq = 0;

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(checkHostPort, HEARTBEAT_MS);
}

/**
 * Is the open port still a working connection? Posting to a port Chrome has
 * closed throws, and a host that answers heartbeats but has gone quiet is
 * not there any more: either way the port is dropped and a new one opened,
 * whether or not onDisconnect ever arrived.
 */
let lastPortCheck = 0;
function checkHostPort() {
  if (hostPort === null) return stopHeartbeat();
  if (!postNative({ type: "heartbeat", t: Date.now() })) return dropHostPort("posting to the native host failed");
  // Checks come every 15 s (heartbeat) and 30 s (alarm). A much longer gap
  // means the computer slept, and the host could not answer meanwhile
  // either: start its quiet clock again instead of dropping the port.
  const now = Date.now();
  const slept = lastPortCheck && now - lastPortCheck > HEARTBEAT_MS * 3;
  lastPortCheck = now;
  if (slept) {
    lastHeardFromHost = now;
    return;
  }
  if (hostAcksHeartbeats && Date.now() - lastHeardFromHost > HOST_SILENT_MS) {
    dropHostPort(`no answer from the native host for ${Math.round((Date.now() - lastHeardFromHost) / 1000)} s`);
  }
}

/**
 * Make sure a connection is open or on its way (the wake alarm, each worker
 * start). Repairs every state that could otherwise keep the worker from
 * trying again: a dead port still held, a retry timer that never fired, a
 * release window further ahead than any switch_browser sets.
 */
function ensureHostConnection() {
  if (releaseUntil - Date.now() > RELEASE_MAX_MS) releaseUntil = 0;
  if (retryTimer && Date.now() > retryDue + 5000) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (hostPort !== null) return checkHostPort();
  connectNativeHost();
}

function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function scheduleReconnect(ms) {
  if (retryTimer) return;
  retryDue = Date.now() + ms;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connectNativeHost();
  }, ms);
}

// Fail every request still waiting in `waiters` with the same reason.
function rejectAllWaiting(waiters, why) {
  const stuck = [...waiters.values()];
  waiters.clear();
  for (const w of stuck) {
    clearTimeout(w.timer);
    try {
      w.reject(new Error(why));
    } catch {
      // a waiter that throws on rejection is its own problem
    }
  }
}

// Messages the host starts (as opposed to replies), by type. A type that is
// not listed here may still answer a request this worker sent (askHost).
const HOST_MESSAGE_ROUTES = {
  tool_request(m) {
    if (m.id) handleToolRequest(m.id, m.tool, m.args || {}, m);
  },
  recording_saved(m) {
    recorderModule.onRecordingSaved(m);
  },
  screenshot_saved(m) {
    settlePending(pendingShots, m, (reply) => reply.path);
  },
  // From the operator (node host/doctor.js --reload) through the native host,
  // never from a tool: answer, then reload. Chrome starts the native host
  // again once the new worker connects.
  async reload_extension(m) {
    let info = {};
    try {
      info = await buildInfo;
    } catch {}
    postNative({ id: m.id, type: "reload_ack", result: { reloading: true, version: info.version, build: info.build } });
    debugLog("port", "reloading the extension at the operator's request");
    setTimeout(() => chrome.runtime.reload(), 300);
  }
};

function routeHostMessage(m) {
  lastHeardFromHost = Date.now();
  if (m && typeof m === "object" && m.type === "heartbeat_ack") {
    hostAcksHeartbeats = true;
    return;
  }
  // Feature modules may claim message types of their own first.
  if (familiar.handleNativeMessage(m)) return;
  if (m === null || typeof m !== "object") return;
  if (Object.hasOwn(HOST_MESSAGE_ROUTES, m.type)) {
    HOST_MESSAGE_ROUTES[m.type](m);
  } else if (m.id !== undefined && nativeWaiters.has(m.id)) {
    settlePending(nativeWaiters, m, (reply) => reply.result);
  }
  // Anything else (acks, heartbeats echoed by older hosts) is dropped.
}

function onHostGone(port) {
  const why = chrome.runtime.lastError && chrome.runtime.lastError.message;
  if (hostPort !== port) return; // an older port, already replaced
  forgetHostPort(why ? `native host disconnected: ${why}` : "native host disconnected");
}

/** Drop a port that no longer works (Chrome may never report it closed), then reconnect. */
function dropHostPort(why) {
  const port = hostPort;
  if (port === null) return;
  try {
    port.disconnect();
  } catch {}
  forgetHostPort(`native port dropped: ${why}`);
}

function forgetHostPort(line) {
  hostPort = null;
  hostAcksHeartbeats = false;
  stopHeartbeat();
  debugLog("port", line);
  rejectAllWaiting(nativeWaiters, "The native host disconnected before it answered.");
  rejectAllWaiting(pendingShots, "The native host disconnected before the screenshot was saved.");
  familiar.emit("native:disconnect");
  scheduleReconnect(RECONNECT_MS);
}

/** Open the port to the native host unless one is open or a release window is running. */
function connectNativeHost() {
  if (hostPort) return;
  const holdMs = releaseUntil - Date.now();
  if (holdMs > 0) return scheduleReconnect(Math.min(500, holdMs));
  try {
    hostPort = chrome.runtime.connectNative(HOST_APP_ID);
  } catch (e) {
    hostPort = null;
    stopHeartbeat();
    debugLog("port", `connectNative failed: ${errMessage(e)}`);
    return scheduleReconnect(RECONNECT_MS);
  }
  const port = hostPort;
  lastHeardFromHost = Date.now();
  hostAcksHeartbeats = false;
  port.onMessage.addListener(routeHostMessage);
  port.onDisconnect.addListener(() => onHostGone(port));
  startHeartbeat();
  debugLog("port", "native host connected");
  familiar.emit("native:connect");
}

function settlePending(map, msg, pick) {
  const p = map.get(msg.id);
  if (!p) return;
  map.delete(msg.id);
  clearTimeout(p.timer);
  const failed = msg.ok === false || (msg.ok !== true && msg.error !== undefined && msg.error !== null);
  if (failed) p.reject(new Error(String(msg.error ?? "The native host refused the request.")));
  else p.resolve(pick(msg));
}

/** Post to the native host. false when there is no port or posting threw. */
function postNative(message) {
  if (hostPort === null) return false;
  try {
    hostPort.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

/**
 * Register a reply slot under `id` in `waiters` and return its promise. The
 * slot rejects with `lateText` when nothing arrives within `limitMs`.
 */
function awaitReply(waiters, id, limitMs, lateText) {
  let slot = null;
  const settled = new Promise((resolve, reject) => (slot = { resolve, reject }));
  const expire = () => waiters.delete(id) && slot.reject(new Error(lateText));
  slot.timer = setTimeout(expire, limitMs);
  waiters.set(id, slot);
  return settled;
}

/** Withdraw a reply slot whose request never left (it rejects with `why`). */
function cancelReply(waiters, id, why) {
  const slot = waiters.get(id);
  if (!slot) return;
  waiters.delete(id);
  clearTimeout(slot.timer);
  slot.reject(why instanceof Error ? why : new Error(String(why)));
}

/**
 * Ask the native host something and wait for the reply that echoes the id.
 * Resolves with reply.result; rejects with the host's error text unchanged.
 */
function askHost(msg) {
  if (hostPort === null) return Promise.reject(new Error("There is no connection to the native host, so the request was not sent."));
  const id = ["nr", Date.now(), ++nativeSeq].join("_");
  const what = (msg && msg.type) || "request";
  const answered = awaitReply(nativeWaiters, id, DEBUGGER_CALL_LIMIT_MS, `The native host did not answer ${what} within ${DEBUGGER_CALL_LIMIT_MS / 1000} s.`);
  if (!postNative({ ...msg, id })) cancelReply(nativeWaiters, id, `The ${what} request could not be posted to the native host.`);
  return answered;
}

/** Have the native host write a JPEG screenshot to disk; resolves with its path. */
function saveShotFile(base64) {
  if (hostPort === null) return Promise.reject(new Error("the native host is not connected"));
  const id = `shot_${Date.now()}_${++nativeSeq}`;
  const raw = String(base64 || "");
  const dataUrl = raw.startsWith("data:") ? raw : "data:image/jpeg;base64," + raw;
  const saved = awaitReply(pendingShots, id, 5000, "the native host did not confirm the save within 5 s");
  try {
    hostPort.postMessage({ type: "save_screenshot_to_disk", id, dataUrl });
  } catch (e) {
    cancelReply(pendingShots, id, e);
  }
  return saved;
}

// Tool replies to the host. A lost port drops them silently: the host fails
// the call on its side when the port closes.
const answerTool = (id, result) => postNative({ id, type: "tool_response", result });
const failTool = (id, error) => postNative({ id, type: "tool_error", error: String(error) });

// ===========================================================================
// The MCP tab group
// ===========================================================================

// How the group looks in the tab strip. The title doubles as the marker that
// finds the group again after a worker restart.
const MCP_GROUP_LOOK = Object.freeze({ title: "Familiar", color: "blue" });
// The title builds from before the rename used for the same group.
const LEGACY_GROUP_TITLE = "MCP";

/** The ids of the tabs in a browser tab group, as a Set. */
async function memberIdsOf(groupId) {
  const inside = await chrome.tabs.query({ groupId });
  return new Set(inside.map(({ id }) => id));
}

function forgetGroup() {
  mcpGroup.id = null;
  mcpGroup.members = new Set();
}

/** Re-read the remembered group. true when it still exists and holds a tab. */
async function refreshGroupMembers() {
  if (mcpGroup.id === null) return false;
  try {
    const group = await chrome.tabGroups.get(mcpGroup.id);
    if (!group) return false;
    mcpGroup.members = await memberIdsOf(mcpGroup.id);
    return mcpGroup.members.size > 0;
  } catch {
    forgetGroup();
    return false;
  }
}

/**
 * Open a background window (unfocused, so the screen the person is using is
 * left alone) with one blank tab, and make that tab the new group.
 */
async function openGroupWindow() {
  // Where the setting session_window says (familiar/agent-window.js).
  const { tab, windowId } = await openAgentTab(chrome, windowMode(settingsStore.default));
  const firstTabId = tab.id;
  const groupId = await chrome.tabs.group({ tabIds: [firstTabId], createProperties: { windowId } });
  await chrome.tabGroups.update(groupId, { ...MCP_GROUP_LOOK });
  mcpGroup.id = groupId;
  mcpGroup.members = new Set([firstTabId]);
}

/** Make sure the group is known and non-empty; create it only when asked to. */
async function ensureTabGroup(createIfEmpty) {
  if (await refreshGroupMembers()) return;
  if (createIfEmpty) await openGroupWindow();
}

/**
 * The tool result that lists the group's tabs: a JSON line for programs,
 * then the same list for people. Feature modules and tests read this shape.
 */
function formatTabContext(tabs) {
  const availableTabs = tabs.map(({ id, title, url }) => ({ tabId: id, title: title || "Untitled", url: url || "" }));
  const rows = availableTabs.map(({ tabId, title, url }) => `  • tabId ${tabId}: "${title}" (${url})`);
  const forPeople = ["Tab Context:", "- Available tabs:", ...rows].join("\n") + "\n";
  return asText(JSON.stringify({ availableTabs, tabGroupId: mcpGroup.id }) + "\n\n" + forPeople);
}

/** After a worker restart: take over a group titled like ours, if `groupId` is one. */
async function adoptIfMcpGroup(groupId) {
  try {
    const group = await chrome.tabGroups.get(groupId);
    if (group.title !== MCP_GROUP_LOOK.title && group.title !== LEGACY_GROUP_TITLE) return;
    mcpGroup.id = group.id;
    mcpGroup.members = await memberIdsOf(group.id);
  } catch {
    // the group vanished in between; membership is decided below anyway
  }
}

async function isInGroup(tabId) {
  // A feature module (per-session tab groups) may own the membership test.
  const override = familiar.getOverride("isInGroup");
  if (override) return override(tabId);
  // Ask the browser every time: the remembered state can be stale after the
  // worker restarted.
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }
  if (tab.groupId === -1) return mcpGroup.members.has(tabId);
  if (mcpGroup.id === null) await adoptIfMcpGroup(tab.groupId);
  return tab.groupId === mcpGroup.id;
}

// ===========================================================================
// Chrome DevTools Protocol
// ===========================================================================

/** Settle like `promise`, or reject once `ms` have passed without an answer. */
function raceDeadline(work, limitMs, what) {
  let timer;
  const expiry = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error(`${what || "The operation"} timed out after ${limitMs} ms without an answer`)), limitMs);
  });
  return Promise.race([Promise.resolve(work), expiry]).finally(() => clearTimeout(timer));
}

/** Session bookkeeping for one attached tab: which CDP domains are enabled. */
const freshSession = () => ({ enabledDomains: new Set() });

// Best-effort commands sent right after attaching. Older builds forced a
// device-metrics override, so any that survived is cleared; focus emulation
// lets input reach a tab that is not the selected one in its window without
// ever selecting it.
const AFTER_ATTACH = [
  ["Emulation.clearDeviceMetricsOverride", {}],
  ["Emulation.setFocusEmulationEnabled", { enabled: true }]
];

async function attachNow(tabId) {
  const t0 = Date.now();
  try {
    await raceDeadline(chrome.debugger.attach({ tabId }, "1.3"), DEBUGGER_CALL_LIMIT_MS, `debugger attach to tab ${tabId}`);
  } catch (e) {
    // After a worker restart the browser may still hold this extension's
    // earlier session on the tab; that session is usable as it is.
    if (!/already attached/i.test(errMessage(e))) {
      debugLog("cdp", `attach failed`, { tab: tabId, ms: Date.now() - t0, err: errMessage(e) });
      throw e;
    }
  }
  attachedTabs.set(tabId, freshSession());
  debugLog("cdp", "attach", { tab: tabId, ms: Date.now() - t0 });
  for (const [method, params] of AFTER_ATTACH) {
    try {
      await raceDeadline(chrome.debugger.sendCommand({ tabId }, method, params), 5000, method);
    } catch (e) {
      debugLog("cdp", `${method.split(".")[1]} failed`, { tab: tabId, err: errMessage(e) });
    }
  }
}

// The extension's own pages (settings, permissions, side panel) run with
// every chrome.* API: script evaluated there could switch dangerous bypass on
// or read saved keys. The debugger is never used on them, whatever
// protect_own_pages or bypass say.
const OWN_PAGE_CDP_REFUSED = "Familiar's own pages cannot be driven through the debugger, in any mode.";

async function refuseOwnPage(tabId) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return; // no such tab: the debugger call fails on its own
  }
  let own = "";
  try {
    own = String(chrome.runtime.getURL("") || "").toLowerCase();
  } catch {}
  if (!own || !tab) return;
  const urls = [tab.url, tab.pendingUrl].filter((u) => typeof u === "string" && u);
  if (urls.some((u) => u.toLowerCase().startsWith(own))) throw new Error(OWN_PAGE_CDP_REFUSED);
}

/**
 * Resolves once the debugger is attached to the tab. Callers that arrive while
 * an attach is running share it (a second attach call would fail). Refuses
 * the extension's own pages, also when the tab was attached on another page
 * first.
 */
async function ensureAttached(tab) {
  await refuseOwnPage(tab);
  if (attachedTabs.has(tab)) return;
  let running = attachInFlight.get(tab);
  if (!running) {
    running = attachNow(tab).finally(() => attachInFlight.delete(tab));
    attachInFlight.set(tab, running);
  }
  await running;
}

/** Enable a CDP domain ("Network", "Console", ...) on a tab once per session. */
async function ensureDomain(tab, domain) {
  await ensureAttached(tab);
  const session = attachedTabs.get(tab);
  if (!session) throw new Error(`The debugger session for tab ${tab} ended before ${domain} could be enabled.`);
  if (session.enabledDomains.has(domain)) return;
  await cdp(tab, domain + ".enable", {});
  session.enabledDomains.add(domain);
}

// A few words about a CDP call for the debug stream, per method.
const CDP_SUMMARIES = {
  "Runtime.evaluate": (p) => String(p.expression || "").replace(/\s+/g, " ").slice(0, 60),
  "Input.dispatchMouseEvent": (p) => `${p.type} (${p.x}, ${p.y})`,
  "Input.dispatchKeyEvent": (p) => `${p.type} ${p.key || ""}`,
  "Input.insertText": (p) => JSON.stringify(String(p.text || "").slice(0, 20))
};

function describeCdpCall(method, params) {
  const summarize = CDP_SUMMARIES[method];
  if (!summarize) return method;
  try {
    return `${method} ${summarize(params || {})}`;
  } catch {
    return method;
  }
}

// The longest wait a caller may ask cdp() for (javascript_tool's timeout_s
// plus its grace).
const DEBUGGER_CALL_MAX_MS = 130000;
// The longest a script that outlived its wait is followed in the background
// (opts.follow: javascript_tool keeps its value for run_id; see
// familiar/agent/script-store.js RUN_FOLLOW_MS). The tool itself has answered.
const DEBUGGER_FOLLOW_MAX_MS = 1860000;

/**
 * Send one debugger command to a tab (attaching first), bounded in time and
 * logged. opts.limitMs replaces the usual 20 s bound for a command that is
 * expected to take longer (a script given a longer timeout), up to
 * DEBUGGER_CALL_MAX_MS, or DEBUGGER_FOLLOW_MAX_MS with opts.follow (a script
 * followed after its tool call answered).
 */
async function cdp(tab, method, params = {}, opts = {}) {
  await ensureAttached(tab);
  const began = Date.now();
  const note = (extra) => debugLog("cdp", describeCdpCall(method, params), { tab, ms: Date.now() - began, ...extra });
  const asked = Number(opts && opts.limitMs);
  const most = opts && opts.follow === true ? DEBUGGER_FOLLOW_MAX_MS : DEBUGGER_CALL_MAX_MS;
  const limit = asked > 0 ? Math.min(Math.round(asked), most) : DEBUGGER_CALL_LIMIT_MS;
  let answer;
  try {
    answer = await raceDeadline(chrome.debugger.sendCommand({ tabId: tab }, method, params), limit, `CDP ${method}`);
  } catch (e) {
    note({ err: errMessage(e) });
    throw e;
  }
  note({});
  return answer;
}

// Per-tab maps that simply lose their entry when the tab closes.
const PER_TAB_SCRATCH = [consoleMessages, networkRequests, networkIndex, pointerPosByTab];

/**
 * A closed tab takes everything kept for it along: group membership, its
 * debugger session, captured logs, the pointer position and its setting
 * overrides. (The recorder's own listener tells the audit module.)
 */
function forgetClosedTab(tabId) {
  mcpGroup.members.delete(tabId);
  if (attachedTabs.delete(tabId)) {
    try {
      Promise.resolve(chrome.debugger.detach({ tabId })).catch(() => {});
    } catch {}
  }
  for (const map of PER_TAB_SCRATCH) map.delete(tabId);
  forgetTabOverrides(tabId);
}
chrome.tabs.onRemoved.addListener(forgetClosedTab);

// The person dismissed the "started debugging this browser" bar, or the
// browser ended the session for another reason.
chrome.debugger.onDetach.addListener((target, reason) => {
  const known = attachedTabs.delete(target.tabId);
  debugLog("cdp", `debugger detached (${reason || "unknown reason"})${known ? "" : ", no session was recorded"}`, { tab: target.tabId });
});

// One record per CDP request id: created by whichever network event arrives
// first, completed in place by the others.
function networkRecord(tabId, requestId) {
  let list = networkRequests.get(tabId);
  if (!list) {
    list = [];
    networkRequests.set(tabId, list);
  }
  let index = networkIndex.get(tabId);
  if (!index) {
    index = new Map();
    networkIndex.set(tabId, index);
  }
  const key = requestId === undefined || requestId === null ? "" : String(requestId);
  let entry = key ? index.get(key) : null;
  // The list was replaced (cleared by a reader): the old record is gone.
  if (entry && entry.list !== list) entry = null;
  if (entry) return { rec: entry.rec, fresh: false };
  const rec = { url: "", method: "", status: 0, type: "Other", timestamp: Date.now() };
  list.push(rec);
  if (key) {
    index.set(key, { list, rec });
    networkRecordIds.set(rec, key);
  }
  if (list.length > CAPTURE_CAP) {
    const evicted = list.splice(0, list.length - CAPTURE_CAP);
    for (const old of evicted) {
      const k = networkRecordIds.get(old);
      if (k && index.get(k) && index.get(k).rec === old) index.delete(k);
    }
  }
  return { rec, fresh: true };
}

// How many console lines (and network records) are kept per tab.
const CAPTURE_CAP = 1000;

/** Add a console line to a tab's list, dropping the oldest beyond the cap. */
function keepConsoleLine(tabId, line) {
  const lines = consoleMessages.get(tabId) || [];
  lines.push({ ...line, timestamp: Date.now() });
  if (lines.length > CAPTURE_CAP) lines.splice(0, lines.length - CAPTURE_CAP);
  consoleMessages.set(tabId, lines);
}

// Debugger events that feed read_console_messages and read_network_requests.
// One console.log argument as a person would read it in DevTools: strings
// bare, other primitives as written, objects and arrays from the preview
// Chrome sends along (one level deep), anything else by its description.
function previewText(p) {
  if (!p || !Array.isArray(p.properties)) return null;
  const item = (prop) => (prop.type === "string" ? JSON.stringify(prop.value ?? "") : String(prop.value ?? prop.subtype ?? prop.type));
  const more = p.overflow ? ", ..." : "";
  if (p.subtype === "array") return `[${p.properties.map(item).join(", ")}${more}]`;
  if (p.subtype && p.subtype !== "object") return null;
  return `{${p.properties.map((prop) => `${prop.name}: ${item(prop)}`).join(", ")}${more}}`;
}

function consoleArgText(arg) {
  if (!arg) return "";
  if (arg.type === "string") return String(arg.value ?? "");
  if (arg.type === "undefined") return "undefined";
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue);
  if (arg.value !== undefined) {
    if (arg.value === null || typeof arg.value !== "object") return String(arg.value);
    try {
      return JSON.stringify(arg.value);
    } catch {}
  }
  if (arg.type === "object" && arg.subtype !== "error" && arg.subtype !== "node") {
    const shown = previewText(arg.preview);
    if (shown !== null) return shown;
  }
  return String(arg.description ?? arg.className ?? arg.type ?? "");
}

const CAPTURE_HANDLERS = {
  "Console.messageAdded"(tabId, { message }) {
    if (!message) return;
    // console.* calls also arrive as Runtime.consoleAPICalled, which carries
    // the arguments; listing them from here too would show each one twice.
    if (message.source === "console-api") return;
    keepConsoleLine(tabId, { level: message.level, text: message.text, url: message.url || "" });
  },
  "Runtime.consoleAPICalled"(tabId, { args, type, stackTrace }) {
    if (!args) return;
    const words = args.map(consoleArgText);
    const topFrame = stackTrace && stackTrace.callFrames ? stackTrace.callFrames[0] : null;
    keepConsoleLine(tabId, { level: type || "log", text: words.join(" "), url: (topFrame && topFrame.url) || "" });
  },
  // An error nobody caught: what DevTools shows in red as "Uncaught ...".
  "Runtime.exceptionThrown"(tabId, { exceptionDetails }) {
    const d = exceptionDetails || {};
    const ex = d.exception || {};
    let what = (typeof ex.description === "string" && ex.description.split("\n")[0]) || (ex.value !== undefined ? String(ex.value) : "");
    if (!what) what = d.text || "exception";
    const text = /^uncaught\b/i.test(what) ? what : `Uncaught ${what}`;
    const frame = d.stackTrace && d.stackTrace.callFrames ? d.stackTrace.callFrames[0] : null;
    keepConsoleLine(tabId, { level: "error", text, url: d.url || (frame && frame.url) || "" });
  },
  "Network.requestWillBeSent"(tabId, { request, requestId, type }) {
    if (!request) return;
    const { rec, fresh } = networkRecord(tabId, requestId);
    Object.assign(rec, { url: request.url, method: request.method || rec.method || "GET", type: type || rec.type || "Other", fromRequest: true });
    // A redirect hop under the same id starts a new wait for its response.
    if (!fresh) rec.status = 0;
  },
  "Network.responseReceived"(tabId, { response, requestId, type }) {
    if (!response) return;
    const { rec } = networkRecord(tabId, requestId);
    rec.url = rec.url || response.url;
    if (!rec.fromRequest) rec.method = response.requestHeaders ? "?" : "GET";
    Object.assign(rec, { status: response.status, statusText: response.statusText, mimeType: response.mimeType });
    if (type) rec.type = type;
  }
};

chrome.debugger.onEvent.addListener((target, method, params) => {
  if (!params || !Object.hasOwn(CAPTURE_HANDLERS, method)) return;
  CAPTURE_HANDLERS[method](target.tabId, params);
});

// --- Keys ---------------------------------------------------------------------
// Key names a caller may write (any case) mapped to DOM KeyboardEvent.key
// values. A name that is not here is sent as written.
const NAMED_KEYS = new Map();
for (const domKey of ["Enter", "Tab", "Escape", "Backspace", "Delete", "Space", "Home", "End", "PageUp", "PageDown"]) {
  NAMED_KEYS.set(domKey.toLowerCase(), domKey);
}
for (const way of ["Up", "Down", "Left", "Right"]) {
  NAMED_KEYS.set(way.toLowerCase(), "Arrow" + way);
  NAMED_KEYS.set("arrow" + way.toLowerCase(), "Arrow" + way);
}
for (let n = 1; n <= 12; n++) NAMED_KEYS.set("f" + n, "F" + n);
NAMED_KEYS.set("return", "Enter").set("esc", "Escape").set("space", " ").set("spacebar", " ").set("del", "Delete").set("insert", "Insert");

// What a real keyboard sends for the named keys: the physical code, the
// Windows virtual key code (Chrome's default actions, such as deleting a
// character or moving focus, go by this number) and the text it types, if any.
const KEY_FACTS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Insert: { code: "Insert", keyCode: 45 },
  " ": { code: "Space", keyCode: 32, text: " " },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 }
};
for (let n = 1; n <= 12; n++) KEY_FACTS["F" + n] = { code: "F" + n, keyCode: 111 + n };

// On macOS the browser, not the page, turns Cmd shortcuts into editing
// commands, so a synthetic Cmd+A selects nothing unless the command is named.
const MAC_EDIT_COMMANDS = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo" };
const onMac = () => /mac/i.test((globalThis.navigator && (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent)) || "");

/**
 * The Input.dispatchKeyEvent fields for one key with a modifier mask:
 * { key, code, windowsVirtualKeyCode, text?, commands? }.
 */
function keyEventFields(key, modifiers) {
  const chord = (modifiers & (1 | 2 | 4)) !== 0; // Alt, Ctrl or Meta held: no text is typed
  const out = { key, code: key, windowsVirtualKeyCode: 0 };
  let text = "";
  if (Object.hasOwn(KEY_FACTS, key)) {
    const f = KEY_FACTS[key];
    out.code = f.code;
    out.windowsVirtualKeyCode = f.keyCode;
    text = f.text || "";
  } else if ([...key].length === 1) {
    const upper = key.toUpperCase();
    if (/^[a-z]$/i.test(key)) {
      out.code = "Key" + upper;
      out.windowsVirtualKeyCode = upper.charCodeAt(0);
    } else if (/^[0-9]$/.test(key)) {
      out.code = "Digit" + key;
      out.windowsVirtualKeyCode = key.charCodeAt(0);
    } else {
      const kd = keyDescriptor(key);
      out.code = kd && kd.code ? kd.code : "";
      out.windowsVirtualKeyCode = kd && kd.keyCode ? kd.keyCode : 0;
    }
    text = (modifiers & 8) && /^[a-z]$/.test(key) ? upper : key;
  }
  if (text && !chord) out.text = out.unmodifiedText = text;
  const lower = key.toLowerCase();
  if ((modifiers & 4) && onMac() && Object.hasOwn(MAC_EDIT_COMMANDS, lower)) {
    out.commands = [(modifiers & 8) && lower === "z" ? "redo" : MAC_EDIT_COMMANDS[lower]];
  }
  return out;
}

// CDP modifier bit for each modifier word (Alt 1, Ctrl 2, Meta 4, Shift 8).
const MODIFIER_BIT = Object.assign(Object.create(null), {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  win: 4,
  windows: 4,
  shift: 8
});

const comboParts = (spec) => String(spec).split("+").map((piece) => piece.trim().toLowerCase());

/** "ctrl+shift+a" to { key: "a", modifiers: 10 }; the last non-modifier part is the key. */
function parseKeyCombo(spec) {
  let mask = 0;
  let key = "";
  for (const piece of comboParts(spec)) {
    if (MODIFIER_BIT[piece]) mask |= MODIFIER_BIT[piece];
    else key = NAMED_KEYS.get(piece) ?? piece;
  }
  return { key, modifiers: mask };
}

/** The CDP modifier mask for a string such as "cmd+shift"; 0 when empty. */
function parseModifierString(spec) {
  if (!spec) return 0;
  return comboParts(spec).reduce((mask, piece) => mask | (MODIFIER_BIT[piece] || 0), 0);
}

// --- Talking to the content script -------------------------------------------
// A page that was open before the extension loaded has no content script; the
// first failed send injects one and the message goes out once more.
async function sendContentMessage(tabId, payload) {
  const deliver = () => chrome.tabs.sendMessage(tabId, payload);
  try {
    return await deliver();
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    return deliver();
  }
}

// --- Typing into secret fields ---
// Whether a call types into a password field or one whose autocomplete asks
// for a password or a one-time code (computer type: the focused field;
// form_input: its ref). The debug log, the audit and GIF captions then keep
// only the length of the text. A page that cannot be asked counts as secret.
async function typesIntoSecretField(tool, args) {
  const a = args || {};
  const typing = (tool === "computer" && (a.action === "type" || a.action === "insert_text")) || tool === "form_input";
  const tabId = Number(a.tabId);
  if (!typing || !Number.isInteger(tabId)) return false;
  try {
    const answer = await raceDeadline(sendContentMessage(tabId, { type: "fieldSecrecy", ref: tool === "form_input" ? a.ref : undefined }), 1500, "field check");
    const r = answer && answer.result;
    return r ? r.secret === true : true;
  } catch {
    return true;
  }
}

/** The arguments with the typed text replaced by its placeholder. */
function withTypingHidden(tool, args) {
  const a = args || {};
  if (tool === "form_input") return { ...a, value: hiddenText(a.value) };
  return { ...a, text: hiddenText(a.text) };
}

// --- Where a ref is on screen ---
// Asks the content script for the element's click point: { x, y, reachable,
// covering, scrolledFrom }. The element is scrolled into view first unless
// opts.scrollIntoView is false. null when the ref no longer resolves.
async function resolveRefToCoordinates(tabId, ref, opts = {}) {
  const scroll = !(opts && opts.scrollIntoView === false);
  const answer = await sendContentMessage(tabId, { type: "getRefCoordinates", ref, scrollIntoView: scroll });
  const point = answer ? answer.result : null;
  const usable = point && [point.x, point.y].every(Number.isFinite);
  return usable ? point : null;
}

// --- What is under a point ---
async function hitTestAt(tabId, [px, py]) {
  let reply;
  try {
    reply = await raceDeadline(sendContentMessage(tabId, { type: "pointInfo", x: px, y: py }), 3000, "pointInfo");
  } catch (e) {
    return { ok: false, err: errMessage(e) };
  }
  const info = reply && reply.result;
  return info && typeof info === "object" ? { ok: true, r: info } : { ok: false, err: "the content script gave no answer" };
}

function formatHit(probe) {
  try {
    if (!probe || !probe.ok) return `probe failed: ${(probe && probe.err) || "no answer"}`;
    const r = probe.r || {};
    const vp = Array.isArray(r.viewport) ? ` (viewport ${r.viewport[0]}x${r.viewport[1]})` : "";
    if (r.outside) return `nothing: the point is outside the viewport${vp}`;
    const h = r.hit;
    if (!h) return `nothing at that point${vp}`;
    const a = h.attrs || {};
    let s = `<${h.tag || "?"}`;
    if (a.id) s += `#${a.id}`;
    if (h.cls) s += `.${h.cls}`;
    s += ">";
    const bits = [];
    if (a["data-testid"]) bits.push(`testid=${a["data-testid"]}`);
    if (a["data-test"]) bits.push(`test=${a["data-test"]}`);
    if (a.role) bits.push(`role=${a.role}`);
    if (a["aria-label"]) bits.push(`aria-label=${JSON.stringify(a["aria-label"])}`);
    if (a.name) bits.push(`name=${a.name}`);
    if (a.type) bits.push(`type=${a.type}`);
    if (h.ref) bits.push(`ref=${h.ref}`);
    if (bits.length) s += " " + bits.join(" ");
    if (h.text) s += ` ${JSON.stringify(h.text)}`;
    if (r.bare) s += " (page background)";
    if (r.deadLabel) s += " (label with no working control)";
    return s + vp;
  } catch {
    return "probe not readable";
  }
}

/** The warning appended to an action line, or "" when the hit looks fine. */
function hitNote(probe) {
  if (!probe || !probe.ok || !probe.r) return "";
  const r = probe.r;
  if (r.outside) {
    return " - Note: those coordinates are off screen, so the action reached no element. Target the element by its ref, which brings it on screen before acting.";
  }
  if (!r.hit) return " - Note: the action reached no element; nothing is drawn at those coordinates.";
  if (r.bare) {
    return ` - Note: only the page background (<${r.hit.tag}>) is at those coordinates. Target the element by a ref from read_page or find.`;
  }
  if (r.deadLabel) {
    return " - Note: the point is on a <label> tied to an input that is absent or disabled, so most likely nothing toggled. Click the input itself, using its ref.";
  }
  return ` on ${targetLabel(r.hit)}`;
}

/** A short name for the element under a point: <tag#id.class> and its label or text. */
function targetLabel(h) {
  const a = h.attrs || {};
  let s = `<${h.tag || "?"}${a.id ? `#${a.id}` : ""}${h.cls ? `.${h.cls}` : ""}>`;
  const label = a["aria-label"] || h.text || "";
  if (label) s += ` ${JSON.stringify(String(label).replace(/\s+/g, " ").trim().slice(0, 60))}`;
  if (h.ref) s += ` (${h.ref})`;
  return s;
}

// --- Screenshots ---------------------------------------------------------------
// The image is the viewport in CSS pixels, never scaled here; scaled copies
// are the media module's job.

// One page read: CSS viewport size, device pixel ratio, and where the visual
// viewport sits in the document.
const PAGE_GEOMETRY_EXPR =
  "(() => { const vv = window.visualViewport; const sx = vv ? vv.pageLeft : window.scrollX || 0; " +
  "const sy = vv ? vv.pageTop : window.scrollY || 0; " +
  "return JSON.stringify([window.innerWidth, window.innerHeight, window.devicePixelRatio, sx, sy]); })()";

// The capture clip for what is on screen now, in CSS pixels at scale 1/dpr,
// or null when the page could not be read (then the capture has no clip).
async function readPageGeometry(tabId) {
  let numbers;
  try {
    const out = await cdp(tabId, "Runtime.evaluate", { expression: PAGE_GEOMETRY_EXPR, returnByValue: true });
    numbers = JSON.parse(out.result.value);
  } catch (e) {
    debugLog("cdp", `viewport read failed, capturing without a clip: ${errMessage(e)}`, { tab: tabId });
    return null;
  }
  const [width, height, ratio, left, top] = numbers;
  if (!(width > 0 && height > 0)) return null;
  const followScroll = resolvedSettings().screenshot_scroll_offset !== false;
  const x = followScroll && Number.isFinite(left) ? left : 0;
  const y = followScroll && Number.isFinite(top) ? top : 0;
  const scale = ratio > 0 ? 1 / ratio : 1;
  return {
    clip: { x, y, width, height, scale },
    label: `CSS ${width}x${height} at dpr ${ratio}, clip scale ${scale.toFixed(3)} from (${x}, ${y})`
  };
}

// How many screenshots stay addressable by id (upload_image and friends).
const SCREENSHOT_KEEP = 10;

/** Store a capture under a fresh "screenshot_<ms>" id and drop the oldest beyond the limit. */
function rememberScreenshot(jpeg) {
  let stamp = Date.now();
  while (screenshotStore.has(`screenshot_${stamp}`)) stamp += 1;
  const id = `screenshot_${stamp}`;
  screenshotStore.set(id, jpeg);
  const surplus = screenshotStore.size - SCREENSHOT_KEEP;
  if (surplus > 0) for (const old of [...screenshotStore.keys()].slice(0, surplus)) screenshotStore.delete(old);
  return id;
}

async function takeScreenshot(tabId) {
  // Page.captureScreenshot reads its clip in DOCUMENT coordinates, also with
  // captureBeyondViewport false (the browser adds the current scroll offset
  // back when it applies the clip; Playwright and Puppeteer both add the
  // scroll position to a viewport rectangle before passing it). A clip at 0,0
  // is therefore the top of the page, not what is on screen, once the page
  // has scrolled, so the scroll position is read with the viewport size and
  // used as the clip origin. Setting screenshot_scroll_offset false goes back
  // to 0,0 for every capture path at once.
  const geometry = await readPageGeometry(tabId);
  const request = { format: "jpeg", quality: 45, captureBeyondViewport: false, optimizeForSpeed: true };
  if (geometry) request.clip = geometry.clip;
  const first = await cdp(tabId, "Page.captureScreenshot", request);
  let base64 = (first && first.data) || "";
  // Still large (busy pages, big windows): one more try at a lower quality.
  if (base64.length > 350000) {
    const smaller = await cdp(tabId, "Page.captureScreenshot", { ...request, quality: 28 });
    if (smaller && smaller.data) base64 = smaller.data;
  }
  debugLog("cdp", `screenshot ${geometry ? geometry.label : "no clip, device pixels"}, ${base64.length} base64 chars`, { tab: tabId });
  // A flat black or blank capture of a page that has visible text: the page
  // stopped painting. Nudge it once and capture again; say so if it stays.
  const painted = await checkPainting(base64, {
    pageContent: () => readViewportContent(cdp, tabId),
    nudge: () => nudgeRenderer(cdp, tabId),
    recapture: async () => ((await cdp(tabId, "Page.captureScreenshot", request)) || {}).data
  });
  if (painted.recovered || painted.note) debugLog("cdp", painted.recovered ? "screenshot was flat; the page painted after a nudge" : "screenshot is flat: the page is not painting", { tab: tabId });
  base64 = painted.base64;
  const viewport = geometry ? { width: geometry.clip.width, height: geometry.clip.height } : null;
  return { base64, imageId: rememberScreenshot(base64), viewport, paintNote: painted.note };
}

// ===========================================================================
// Mouse and keyboard
// ===========================================================================

/**
 * One Input.dispatchMouseEvent, always bounded by the CDP timeout.
 * noAck: send and go on. awaitAck: wait for the answer. Neither: wait a short
 * window (50 ms on Chrome, 250 ms on Brave), then go on. A failure that
 * arrives after the caller moved on is logged, never thrown.
 */
async function fireMouse(tabId, params, ack = {}) {
  await ensureAttached(tabId);
  const policy = ack.noAck ? "send-only" : ack.awaitAck ? "wait" : "brief";
  const began = Date.now();
  const where = `(${params.x}, ${params.y})`;
  const pending = raceDeadline(
    chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", params),
    DEBUGGER_CALL_LIMIT_MS,
    `Input.dispatchMouseEvent ${params.type}`
  );
  const logLate = (e) =>
    debugLog("input", `${params.type} at ${where} failed after it was sent`, { tab: tabId, err: errMessage(e), x: params.x, y: params.y });
  switch (policy) {
    case "send-only":
      pending.catch(logLate);
      return;
    case "wait":
      try {
        await pending;
      } catch (e) {
        debugLog("input", `${params.type} ${where}`, { tab: tabId, ms: Date.now() - began, err: errMessage(e) });
        throw e;
      }
      if (params.type !== "mouseMoved") debugLog("input", `${params.type} ${where}`, { tab: tabId, ms: Date.now() - began, x: params.x, y: params.y });
      return;
    default: {
      // Give the answer a short head start, then move on either way.
      const graceMs = (await braveBrowser()) ? 250 : 50;
      pending.catch(logLate);
      await Promise.race([pending.then(() => {}, () => {}), sleep(graceMs)]);
    }
  }
}

/** One mouse event with the usual defaults for its type; see fireMouse for the waiting rules. */
async function dispatchMouse(tabId, type, x, y, extra = {}) {
  const moving = type === "mouseMoved";
  const params = { type, x, y, button: extra.button || (moving ? "none" : "left"), clickCount: extra.clickCount || (moving ? 0 : 1), modifiers: extra.modifiers || 0 };
  if (Number.isFinite(extra.buttons)) params.buttons = extra.buttons;
  let ack = { awaitAck: true };
  if (extra.noAck) ack = { noAck: true };
  // Chrome applies moves without waiting for the answer; Brave can drop the
  // next press while a move is unanswered, so there every move is awaited.
  else if (moving && !(await braveBrowser())) ack = {};
  return fireMouse(tabId, params, ack);
}

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

/** A full click at (x, y): humanized when the tab asks for it, else move, press, release. */
async function mouseClick(tabId, x, y, opts = {}) {
  const press = { button: opts.button || "left", clickCount: opts.clickCount || 1 };
  const mods = opts.modifiers || 0;
  const hand = await humanHandFor(tabId);
  if (hand && typeof humanize.clickSteps === "function") {
    const start = pointerPosByTab.get(tabId) || defaultApproach(x, y);
    if (Number.isFinite(opts.targetSize)) press.targetSize = opts.targetSize;
    await dispatchPlan(tabId, humanize.clickSteps(hand, start, { x, y }, press), mods);
    pointerPosByTab.set(tabId, { x, y });
    return;
  }
  // Move, then press and release once per click: a double click is two
  // press/release pairs (click counts 1 and 2) as a real mouse sends them, so
  // the page sees a click for each, then the dblclick. Brave loses presses
  // that follow too closely, so there (and on a retry) each phase gets a gap.
  const spacingMs = Number.isFinite(opts.spacingMs) ? opts.spacingMs : (await braveBrowser()) ? 50 : 0;
  const phases = [["mouseMoved", { modifiers: mods }]];
  for (let n = 1; n <= press.clickCount; n++) {
    const one = { ...press, clickCount: n };
    phases.push(["mousePressed", { ...one, modifiers: mods, buttons: BUTTON_BITS[press.button] || 1 }]);
    phases.push(["mouseReleased", { ...one, modifiers: mods, buttons: 0 }]);
  }
  for (const [index, [type, opts]] of phases.entries()) {
    if (index > 0 && spacingMs > 0) await sleep(spacingMs);
    await dispatchMouse(tabId, type, x, y, opts);
  }
  pointerPosByTab.set(tabId, { x, y });
}

// --- Humanized input -------------------------------------------------------
// One simulated hand for the whole browser (humanize/hand.js keeps it and
// rebuilds it only when the pinned seed changes), and one plan runner that
// turns humanize plans into the same CDP input the plain path sends.
const handKeeper = typeof humanize.createHandKeeper === "function" ? humanize.createHandKeeper() : null;
const planRunner =
  typeof humanize.createPlanRunner === "function"
    ? humanize.createPlanRunner({
        attach: ensureAttached,
        sleep,
        cdp,
        pointerPosByTab,
        // Presses and releases are awaited; moves and wheel events are not.
        mouse: (tabId, params) => fireMouse(tabId, params, { awaitAck: true }),
        mouseNoWait: (tabId, params) => fireMouse(tabId, params, { noAck: true }),
        wheel: (tabId, params) => fireMouse(tabId, params, { noAck: true }),
        debug: (event, detail) => debugLog("input", `${event} ${detail && detail.what ? detail.what : ""}`, { tab: detail && detail.tabId, err: detail && detail.error }),
      })
    : null;

function humanizeSeed(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** The hand for this tab's settings (built or retuned now), or null when the module is missing. */
function ensureHand(tabId) {
  if (!handKeeper || !planRunner) return null;
  const cfg = resolvedSettings(tabId);
  return handKeeper.get({ humanize_speed: cfg.humanize_speed, humanize_seed: humanizeSeed(cfg.humanize_seed) });
}

/** The hand when humanize is on for this tab, else null (plain input). */
async function humanHandFor(tabId) {
  try {
    await configHydrated;
    if (!resolvedSettings(tabId).humanize) return null;
    return ensureHand(tabId);
  } catch (e) {
    debugLog("input", `humanize unavailable, using plain input: ${errMessage(e)}`, { tab: tabId });
    return null;
  }
}

function handReport() {
  try {
    return handKeeper ? handKeeper.describe() : null;
  } catch {
    return null;
  }
}

// Where a humanized path starts when the tab has no known cursor position:
// up and to the left of the target.
function defaultApproach(x, y) {
  if (typeof humanize.defaultStart === "function") {
    try {
      const p = humanize.defaultStart({ x, y });
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
    } catch {}
  }
  return { x: Math.max(0, x - 200), y: Math.max(0, y - 150) };
}

function keyDescriptor(ch) {
  try {
    if (typeof humanize.keyInfoFor === "function") return humanize.keyInfoFor(ch) || null;
  } catch {}
  return null;
}

/** Run a humanize plan against the tab (humanize/executor.js). */
async function dispatchPlan(tabId, plan, modifiers) {
  if (!planRunner) throw new Error("the humanize executor is not available");
  return planRunner(tabId, plan, modifiers || 0);
}

/** Plain typing: a real key down and up around each character that has a key. */
async function typePlain(tabId, text) {
  for (const ch of text) {
    const kd = keyDescriptor(ch);
    if (kd && kd.code) {
      const fields = { key: ch, code: kd.code, windowsVirtualKeyCode: kd.keyCode || 0, modifiers: kd.shift ? 8 : 0 };
      await cdp(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", ...fields });
      await cdp(tabId, "Input.insertText", { text: ch });
      await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...fields });
    } else {
      await cdp(tabId, "Input.insertText", { text: ch });
    }
    await sleep(10);
  }
}

// ===========================================================================
// Built-in tool helpers
// ===========================================================================

const POINTER_ACTIONS = new Set(["left_click", "right_click", "double_click", "triple_click", "hover", "scroll", "left_click_drag"]);
const PROBED_ACTIONS = new Set(["left_click", "right_click", "double_click", "triple_click", "hover", "scroll"]);

/** The layout viewport as "WIDTHxHEIGHT", or "" when the page cannot be asked. */
async function viewportText(tabId) {
  let reply = null;
  try {
    reply = await cdp(tabId, "Runtime.evaluate", { expression: 'innerWidth + "x" + innerHeight' });
  } catch {
    return "";
  }
  const size = reply && reply.result ? reply.result.value : null;
  return size ? String(size) : "";
}

async function saveNote(base64, wanted) {
  if (!wanted) return "";
  try {
    const path = await saveShotFile(base64);
    return `\nSaved to disk: ${path}`;
  } catch (e) {
    return `\n(The image could not be saved to disk: ${errMessage(e)})`;
  }
}

/**
 * Put files on the <input type=file> a ref points at. The content script
 * marks the element in the shared DOM, the debugger finds it by that mark.
 * files is a list of paths, or an async function that produces them once the
 * target is known to be a file input (it returns { files } or { text } to stop).
 * Returns { ok: true, files } or { ok: false, text }.
 */
async function setFilesOnRef(tabId, ref, files, hint) {
  await ensureDomain(tabId, "DOM");
  const mark = await sendContentMessage(tabId, { type: "tagUploadTarget", ref });
  if (!mark || !mark.ok) {
    return { ok: false, text: `The ref ${ref} does not match anything on the page any more. Get a current ref from read_page or find.` };
  }
  const unmark = async () => {
    try {
      await sendContentMessage(tabId, { type: "unmarkElementForUpload" });
    } catch {}
  };
  if (!mark.isFileInput) {
    await unmark();
    const extra = hint ? ` ${hint}` : "";
    return { ok: false, text: `Files can only be attached to <input type="file">, and ${ref} is a <${mark.tag || "element"}>.${extra}` };
  }
  try {
    let list = files;
    if (typeof files === "function") {
      const made = await files();
      if (!made || !Array.isArray(made.files)) return { ok: false, text: (made && made.text) || "Could not prepare the files to upload." };
      list = made.files;
    }
    const rootId = (await cdp(tabId, "DOM.getDocument", {}))?.root?.nodeId;
    const found = rootId ? await cdp(tabId, "DOM.querySelector", { nodeId: rootId, selector: "[data-familiar-upload-target]" }) : null;
    const nodeId = found && found.nodeId;
    if (!nodeId) return { ok: false, text: `Could not find the file input for ref=${ref} in the page's DOM.` };
    await cdp(tabId, "DOM.setFileInputFiles", { nodeId, files: list });
    return { ok: true, files: list };
  } finally {
    await unmark();
  }
}

function describeResult(result) {
  try {
    const items = (result && result.content) || [];
    let chars = 0;
    let images = 0;
    let imageChars = 0;
    for (const it of items) {
      if (it && it.type === "text") chars += String(it.text || "").length;
      if (it && it.type === "image") {
        images++;
        imageChars += String(it.data || "").length;
      }
    }
    return images ? `${chars} chars, ${images} image(s) ${Math.round(imageChars / 1024)} KB` : `${chars} chars`;
  } catch {
    return "?";
  }
}

// --- Navigation helpers ------------------------------------------------------

// How long navigate waits for the load to finish. Kept short so a slow page
// cannot hold the worker near its idle limit; the caller can wait or take a
// screenshot to see the rest.
const NAV_WAIT_MS = 10000;

/**
 * The URL navigate should load: http(s), about:, chrome: and brave: URLs pass
 * as they are; anything else gets https:// in front, after a mangled scheme
 * such as "hps://" or "http:/" is dropped. null when even that does not parse.
 */
function normalizeNavigationUrl(raw) {
  const passes = /^https?:\/\//i.test(raw) || /^(about|chrome|brave):/.test(raw);
  const candidate = passes ? raw : "https://" + raw.replace(/^[a-z]{1,5}:\/+/i, "");
  try {
    new URL(candidate);
  } catch {
    return null;
  }
  return candidate;
}

/** Resolve when the tab reports status "complete", or after `limitMs` either way. */
function waitForLoad(tabId, limitMs) {
  return new Promise((done) => {
    let timer = null;
    function finish() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(watch);
      done();
    }
    function watch(id, change) {
      if (id === tabId && change.status === "complete") finish();
    }
    chrome.tabs.onUpdated.addListener(watch);
    timer = setTimeout(finish, limitMs);
  });
}

// --- The computer tool ---------------------------------------------------------

/**
 * Where a computer action lands and what to warn about. A ref (pointer actions
 * only, and only when no coordinate is given) is scrolled into view and turned
 * into its click point; a plain coordinate is probed for what lies under it
 * before anything can change. Returns { at, note } or { refused: result }.
 */
async function aimFor(tabId, args) {
  const { action, ref } = args;
  let at = args.coordinate;
  let note = "";
  if (ref && !at && POINTER_ACTIONS.has(action)) {
    const spot = await resolveRefToCoordinates(tabId, ref, { scrollIntoView: true });
    if (!spot) {
      return { refused: refusal("stale_ref", `ref "${ref}" was not found on the page: it is stale, the element is gone. Nothing was sent. Call read_page or find again for a current ref.`) };
    }
    if (spot.reachable === false) {
      return {
        refused: refusal(
          "off_screen",
          `ref "${ref}" is still off screen after the attempt to scroll to it, so the action was not sent; acting there would only hit the page background. A hidden element, or one inside its own scrolling box, behaves like this.`
        )
      };
    }
    if (spot.blocked && CLICK_ACTIONS.has(action)) {
      debugLog("hit", `ref ${ref} refused: ${spot.blocked.why}`, { tab: tabId });
      return { refused: refusal("not_clickable", blockedRefText(ref, spot)) };
    }
    at = [spot.x, spot.y];
    if (spot.scrolledFrom) {
      debugLog("hit", `ref ${ref} scrolled into view from (${spot.scrolledFrom[0]}, ${spot.scrolledFrom[1]}) to (${spot.x}, ${spot.y})`, { tab: tabId, x: spot.x, y: spot.y });
    }
    note = refLandingNote(ref, spot);
  }
  if (!ref || args.coordinate) {
    let probePoint = null;
    if (action === "left_click_drag") probePoint = args.start_coordinate || null;
    else if (PROBED_ACTIONS.has(action) && at) probePoint = at;
    if (probePoint) {
      const probe = await hitTestAt(tabId, probePoint);
      debugLog("hit", `${action} (${probePoint[0]}, ${probePoint[1]}): ${formatHit(probe)}`, { tab: tabId, x: probePoint[0], y: probePoint[1] });
      note = hitNote(probe);
    }
  }
  return { at, note };
}

/**
 * A refused action: nothing was sent to the page. It is an error result
 * ("Error [code]: ..." and isError), so browser_batch stops there and the
 * wrappers that add notes to a finished action leave it alone.
 */
function refusal(code, message) {
  return { ...asText(`Error [${code}]: ${message}`), isError: true };
}

// --- Where a ref's click lands ---
// The content script says which element a click at the ref's point reaches
// (spot.hit), whether something stood in for the ref (spot.standIn) and,
// when nothing can take the click, why (spot.blocked). Clicks are refused in
// that last case; other pointer actions go ahead with a note.
const CLICK_ACTIONS = new Set(["left_click", "right_click", "double_click", "triple_click"]);

/** "ref_3 (<button> "Post")": the ref with the element it names, when known. */
function refWithTarget(ref, spot) {
  return spot && spot.target ? `${ref} (${targetLabel({ ...spot.target, ref: null })})` : ref;
}

/** The refusal for a ref whose element cannot take a click. */
function blockedRefText(ref, spot) {
  const b = spot.blocked || {};
  const named = refWithTarget(ref, spot);
  if (b.why === "covered" && b.cover && /^(html|body)$/.test(b.cover.tag)) {
    return (
      `Ref ${named} does not answer to the pointer: at every point of it that was checked, a click would reach only the page background. Nothing was sent. ` +
      "The element may let clicks pass through it (pointer-events: none) or be drawn somewhere other than its box. Click the control a person would use (find it with find or a screenshot), or use form_input for a form control."
    );
  }
  if (b.why === "covered") {
    const cover = b.cover ? targetLabel(b.cover) : "another element";
    return (
      `Ref ${named} is covered by ${cover} at every point of it that was checked, so a click would land on that element instead. Nothing was sent. ` +
      "Usually a dialog, menu, banner or overlay is open on top: take a screenshot or call find to see it, then close it or act inside it."
    );
  }
  return (
    `Ref ${named} cannot take a click: ${b.reason || "it is not on screen"}, and no visible element clearly stands in for it (no label of it, nothing visible inside it). Nothing was sent. ` +
    "For a form control, form_input sets it without a click; otherwise find the visible control with find or a screenshot."
  );
}

/** " on <element>" for a ref action, with a note when something stood in for the ref. */
function refLandingNote(ref, spot) {
  const b = spot.blocked;
  if (b && b.why === "covered") return ` - Note: ${b.cover ? targetLabel(b.cover) : "another element"} lies over ${ref} there and took the action instead.`;
  if (b) return ` - Note: ${ref} cannot be reached by the pointer (${b.reason}), so the action went to whatever is at that point.`;
  // A content script from before this build answers with covering only.
  if (!spot.hit && !spot.standIn) return spot.covering ? ` - Note: ${spot.covering} lies over the element there and took the action instead.` : "";
  let note = spot.hit ? ` on ${targetLabel(spot.hit)}` : "";
  const s = spot.standIn;
  if (!s) return note;
  if (s.why === "visible-part") {
    const cover = s.cover ? targetLabel(s.cover) : "another element";
    note += ` - Note: the middle of ${ref} is covered by ${cover}, so the action went to a visible part of ${ref} instead.`;
  } else if (s.why === "label") {
    note += ` - Note: ${ref} itself cannot take a click (${s.reason}); its label ${s.el ? targetLabel(s.el) : ""} took it instead.`;
  } else if (s.why === "inside") {
    note += ` - Note: ${ref} itself cannot take a click (${s.reason}); the visible element inside it, ${s.el ? targetLabel(s.el) : ""}, took it instead.`;
  }
  return note;
}

// The four click actions differ only in the button, the click count and the verb.
const CLICK_STYLES = {
  left_click: ["Clicked", {}],
  right_click: ["Right-clicked", { button: "right" }],
  double_click: ["Double-clicked", { clickCount: 2 }],
  triple_click: ["Triple-clicked", { clickCount: 3 }]
};

// --- Did the page get the click? ---------------------------------------------
// Before a click, a capturing listener in the page starts counting trusted
// mousedown, click, contextmenu and auxclick events; after it, the counts are
// read. A page that received nothing at all gets the click once more, with
// short gaps between the events; if it still received nothing, or saw the
// press but no click, the result says so instead of claiming success.
const CLICK_PROBE = "familiar.clickProbe";

function clickProbeStart(token, x, y) {
  return `(() => {
    const k = Symbol.for(${JSON.stringify(CLICK_PROBE)});
    let s = window[k];
    if (!s) {
      s = window[k] = {};
      for (const type of ["mousedown", "click", "contextmenu", "auxclick"]) {
        addEventListener(type, (e) => { const c = window[k]; if (c && c.on && e.isTrusted) c[type] = (c[type] || 0) + 1; }, true);
      }
    }
    Object.assign(s, { on: true, token: ${JSON.stringify(token)}, mousedown: 0, click: 0, contextmenu: 0, auxclick: 0 });
    const el = document.elementFromPoint(${Number(x)}, ${Number(y)});
    return el && /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(el.tagName) ? "frame" : "ok";
  })()`;
}

function clickProbeRead(token, keepOn) {
  return `(() => {
    const s = window[Symbol.for(${JSON.stringify(CLICK_PROBE)})];
    if (!s || s.token !== ${JSON.stringify(token)}) return null;
    if (!${keepOn ? "true" : "false"}) s.on = false;
    return JSON.stringify({ mousedown: s.mousedown, click: s.click, contextmenu: s.contextmenu, auxclick: s.auxclick });
  })()`;
}

async function pageEval(tabId, expression) {
  try {
    const r = await raceDeadline(cdp(tabId, "Runtime.evaluate", { expression, returnByValue: true }), 2000, "click check");
    return r && r.result ? r.result.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the page saw of a click: null when it cannot be told (the page went
 * away, which usually means the click navigated, or the point is on a frame
 * whose events stay inside it), else { pressed, clicked }.
 */
async function readClickProbe(tabId, token, button, keepOn = false) {
  const raw = await pageEval(tabId, clickProbeRead(token, keepOn));
  if (typeof raw !== "string") return null;
  let c;
  try {
    c = JSON.parse(raw);
  } catch {
    return null;
  }
  const clicked = button === "right" ? c.contextmenu : button === "middle" ? c.auxclick : c.click;
  return { pressed: c.mousedown || 0, clicked: clicked || 0 };
}

/** Click and check that the page received it. Returns a note for the result ("" when it did). */
async function verifiedClick(tabId, x, y, opts) {
  // Firefox: the page-side input sends DOM events, which always arrive and are
  // never trusted, so the probe (it counts trusted events only) would see
  // nothing, warn about a dialog that is not there and click a second time.
  if (chrome.debugger && chrome.debugger.firefox) {
    await mouseClick(tabId, x, y, opts);
    return "";
  }
  const token = Math.random().toString(36).slice(2);
  const started = await pageEval(tabId, clickProbeStart(token, x, y));
  await mouseClick(tabId, x, y, opts);
  if (started !== "ok") return "";
  let seen = await readClickProbe(tabId, token, opts.button, true);
  if (seen && seen.pressed === 0 && seen.clicked === 0) {
    debugLog("input", `no mouse event reached the page at (${x}, ${y}); sending the click again`, { tab: tabId, x, y });
    await mouseClick(tabId, x, y, { ...opts, spacingMs: 40 });
    seen = await readClickProbe(tabId, token, opts.button);
    if (seen && seen.pressed === 0 && seen.clicked === 0) {
      return (
        " - Note: the page did not receive this click (no mouse event arrived, also after a second try). The browser is most likely showing a dialog of its own over this tab " +
        "(for example Chrome's warning that a password was found in a data breach, or a save-password or permission prompt); while it is open the page gets no mouse or keyboard input, " +
        "and screenshots do not show it. Ask the user to close it. A scripted click (javascript_tool: element.click()) still reaches the page."
      );
    }
  } else {
    await pageEval(tabId, clickProbeRead(token, false));
  }
  if (seen && seen.pressed > 0 && seen.clicked === 0) {
    return " - Note: the page saw the mouse press but no click event followed (the element may have been replaced or moved between press and release). Check the page before repeating.";
  }
  return "";
}

// --- What has focus ------------------------------------------------------------
// The content script names the focused element (through shadow roots and
// readable frames) and says whether it takes text. A click result reports it,
// so a caller knows whether the click put the caret in the field; type and
// insert_text refuse when there is no field to take the text, and check
// whether it landed: given `probe` (the text sent), the report counts how
// often the field holds it. null when the page cannot be asked (it is
// navigating, say).
async function focusReport(tabId, probe) {
  try {
    const message = typeof probe === "string" ? { type: "focusInfo", probe } : { type: "focusInfo" };
    const reply = await raceDeadline(sendContentMessage(tabId, message), 1500, "focus check");
    const r = reply && reply.result;
    return r && typeof r === "object" && typeof r.known === "boolean" ? r : null;
  } catch {
    return null;
  }
}

/** The line a click result ends with: what has focus now. "" when unknown. */
function focusLine(f) {
  if (!f) return "";
  if (!f.known) return `\nFocus: inside ${f.desc}; whether it takes text cannot be told.`;
  if (f.none) return "\nFocus: nothing on the page has focus, so type and insert_text have no field to go to.";
  if (f.editable) return `\nFocus: ${f.desc}, which takes text.`;
  if (f.keys) return `\nFocus: ${f.desc}, which takes typed keys (type sends them) but holds no text.`;
  return `\nFocus: ${f.desc}, which does not take text.`;
}

// Focus only changes with the primary button; a right click opens a menu.
const FOCUS_REPORTING_CLICKS = new Set(["left_click", "double_click", "triple_click"]);

function clickAction(name) {
  const [verb, style] = CLICK_STYLES[name];
  return async ({ tabId, at, note, modifiers }) => {
    if (!at) return asText(`A coordinate (or a ref) is required for ${name}.`);
    const delivery = await verifiedClick(tabId, at[0], at[1], { ...style, modifiers });
    const focus = FOCUS_REPORTING_CLICKS.has(name) ? focusLine(await focusReport(tabId)) : "";
    return asText(`${verb} at (${at[0]}, ${at[1]})${note}${delivery}${focus}`);
  };
}

/**
 * Before text goes in: refuse when focus is known to be somewhere that takes
 * no text. A widget that acts on typed keys (a select, a listbox, a grid)
 * still gets them from type. Returns { refused } or { before } (the focus
 * report, may be null).
 */
async function textTarget(tabId, action, sent) {
  const before = await focusReport(tabId, sent);
  if (before && before.known && !before.editable && !(before.keys && action === "type")) {
    const where = before.none ? "nothing on the page has focus" : `the focused element is ${before.desc}, which does not take text`;
    const keys = before.keys ? " It acts on typed keys, so type works on it." : "";
    return {
      refused: asText(
        `Error: nothing was entered: ${where}.${keys} Click the field first (the click result names what got focus), then ${action} again. ` +
          "To send keystrokes to the page itself (a game, keyboard shortcuts), use the key action."
      )
    };
  }
  return { before };
}

/**
 * Did the text land? From the focus reports before and after (lengths, the
 * selection the text replaces, how often the field holds the text) and the
 * text sent. Pure. { into, outcome, why }:
 *   landed     the field holds the text as sent (or grew by exactly its
 *              length and holds it);
 *   reworded   the field grew by at least the text's length, but does not
 *              hold it as sent (the page reformatted it, say);
 *   nothing    the field is as it was;
 *   partial    the field changed by less than the text's length;
 *   unverified it could not be checked (why says what was missing);
 *   keys       sent as keys to a widget that holds no text.
 */
function textLanding(before, after, sent) {
  if (!before) return { into: "", outcome: "unverified", why: "the page did not say what had focus" };
  const into = before.desc ? ` into ${before.desc}` : "";
  if (before.known && !before.editable && before.keys) return { into: before.desc ? ` to ${before.desc}` : "", outcome: "keys" };
  if (!before.known) return { into, outcome: "unverified", why: "Familiar cannot look inside what has focus" };
  if (!after) return { into, outcome: "unverified", why: "the page did not answer afterwards (it may be loading)" };
  if (!after.known) return { into, outcome: "unverified", why: `focus is now inside ${after.desc}` };
  if (after.desc !== before.desc) return { into, outcome: "unverified", why: `focus is now on ${after.none ? "nothing" : after.desc}` };
  if (!Number.isFinite(before.length) || !Number.isFinite(after.length)) return { into, outcome: "unverified", why: "the field's length could not be read" };
  const n = Array.from(String(sent)).length;
  const selected = Number.isFinite(before.selected) ? before.selected : null;
  const expected = before.length - (selected || 0) + n;
  const counted = Number.isFinite(before.count) && Number.isFinite(after.count);
  const facts = { before: before.length, after: after.length, expected, selected };
  if (counted && (after.count > before.count || (after.count > 0 && after.length === expected))) return { into, outcome: "landed", ...facts };
  if (!counted && selected !== null && after.length === expected && after.length !== before.length) return { into, outcome: "landed", ...facts };
  if (after.length === before.length || (selected && after.length === before.length - selected)) {
    // The same length again can also be a selection replaced by text of
    // that length; without a count to tell, say so rather than guess.
    if (!counted && (selected === null || selected === n)) return { into, outcome: "unverified", why: "the field's length is the same as before, which an insertion over a selection of the same length also gives" };
    return { into, outcome: "nothing", ...facts };
  }
  if (after.length < expected) return { into, outcome: "partial", ...facts };
  if (!counted && selected === null) return { into, outcome: "unverified", why: "the selection the text replaced could not be read" };
  return { into, outcome: "reworded", ...facts };
}

/**
 * The type or insert_text result: `lead` is the sentence for text that
 * verifiably landed ("Typed "..." into <x>"), `verb` what was done
 * ("typed" or "inserted"), `count` the characters sent.
 */
function landingReport(landing, { lead, verb, count }) {
  const chars = `${count} character${count === 1 ? "" : "s"}`;
  const check = "Check the field (a screenshot or read_page) before going on.";
  switch (landing.outcome) {
    case "landed":
      return lead;
    case "keys":
      return `${lead}. It holds no text, so what the keys did cannot be read back: check it.`;
    case "reworded":
      return (
        `${lead}. Note: the field grew from ${landing.before} to ${landing.after} characters, but does not hold the text exactly as sent; ` +
        `the page may have reformatted it (quotes, list markers, line breaks). ${check}`
      );
    case "nothing":
      return (
        `Error: the text did not land (applied: false): ${verb} ${chars}${landing.into}, and the field still holds ${landing.after} characters as before. ` +
        `The page may want a real click in the field first, or the tab may not have focus (set_tab_focus). ${check}`
      );
    case "partial":
      return (
        `Error: only part of the text landed (applied: false): ${verb} ${chars}${landing.into}; the field went from ${landing.before} to ${landing.after} characters, ` +
        `where all of it would make ${landing.expected}. A length limit or the page dropped the rest, or reformatted it. Do not treat it as entered. ${check}`
      );
    default:
      return `${lead.replace(/^(Typed|Inserted)/, (w) => (w === "Typed" ? "Sent the keys for" : "Sent"))}; not verified: ${landing.why}. ${check}`;
  }
}

// --- Clipboard shortcuts -------------------------------------------------------
// A paste shortcut inserts whatever the system clipboard holds, which Familiar
// never sets and every other app shares; copy and cut overwrite it. The key
// result says so, and points at insert_text for known text.
const CLIPBOARD_LETTERS = { v: "paste", c: "copy", x: "cut" };

function clipboardNote(sequence) {
  const used = new Set();
  for (const { key, modifiers } of String(sequence || "").split(" ").filter(Boolean).map(parseKeyCombo)) {
    const k = String(key).toLowerCase();
    if ((modifiers & (2 | 4)) && Object.hasOwn(CLIPBOARD_LETTERS, k)) used.add(CLIPBOARD_LETTERS[k]);
    else if (key === "Insert" && (modifiers & 8)) used.add("paste");
    else if (key === "Insert" && (modifiers & 2)) used.add("copy");
  }
  if (!used.size) return "";
  const firefox = !!(chrome.debugger && chrome.debugger.firefox);
  let note = "";
  if (used.has("paste")) {
    note +=
      " - Note: a paste shortcut inserts whatever the system clipboard holds at that moment. Familiar never sets the clipboard, and every other app on the computer shares it, " +
      "so what lands can be stale or unrelated. To put known text into the focused field, use insert_text.";
  }
  if (used.has("copy") || used.has("cut")) note += " - Note: copy and cut write to the system clipboard, which every other app on the computer shares.";
  if (firefox) note += " On Firefox the shortcut is replayed as a DOM key event, which neither pastes nor copies.";
  return note;
}

// Wheel direction as unit steps on x and y; one tick is 100 pixels.
const SCROLL_UNIT = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
const DRAG_STEPS = 10;

/** Plain-input key presses: each space-separated combo, `times` rounds over. */
async function pressKeys(tabId, sequence, times) {
  const combos = sequence.split(" ").filter(Boolean).map(parseKeyCombo);
  const pauseMs = (await braveBrowser()) ? 30 : 0;
  for (let round = 0; round < times; round++) {
    for (const { key, modifiers } of combos) {
      const { commands, text, unmodifiedText, ...fields } = keyEventFields(key, modifiers);
      // A key that types text goes down as keyDown (Chrome then inserts the
      // text and runs default actions such as submitting a form on Enter);
      // any other key as rawKeyDown, the way a real keyboard reports it.
      const down = text ? { type: "keyDown", ...fields, text, unmodifiedText, modifiers } : { type: "rawKeyDown", ...fields, modifiers };
      if (commands) down.commands = commands;
      await cdp(tabId, "Input.dispatchKeyEvent", down);
      await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...fields, modifiers });
      if (pauseMs) await sleep(pauseMs);
    }
  }
}

/** Plain-input drag: move to the start, press, ten even moves, release. */
async function plainDrag(tabId, [sx, sy], [ex, ey], modifiers) {
  const held = { button: "left", modifiers };
  // [event type, x, y, options, pause after it on Brave in ms]
  const route = [
    ["mouseMoved", sx, sy, { modifiers }, 50],
    ["mousePressed", sx, sy, { ...held, buttons: 1 }, 50]
  ];
  for (let step = 1; step <= DRAG_STEPS; step++) {
    route.push(["mouseMoved", sx + ((ex - sx) * step) / DRAG_STEPS, sy + ((ey - sy) * step) / DRAG_STEPS, { ...held, buttons: 1 }, 20]);
  }
  route.push(["mouseReleased", ex, ey, { ...held, buttons: 0 }, 0]);
  const brave = await braveBrowser();
  for (const [type, x, y, extra, pauseMs] of route) {
    await dispatchMouse(tabId, type, x, y, extra);
    if (brave && pauseMs) await sleep(pauseMs);
  }
}

// One function per computer action. Each gets { tabId, args, at, note,
// modifiers }: `at` is the target point (coordinate or resolved ref), `note`
// the warning from the hit probe, `modifiers` the CDP modifier mask.
const COMPUTER_ACTIONS = {
  async screenshot({ tabId, args }) {
    const { base64, imageId, viewport, paintNote } = await takeScreenshot(tabId);
    const dims = viewport ? `${viewport.width}x${viewport.height}` : await viewportText(tabId);
    const saved = await saveNote(base64, args.save_to_disk);
    return { content: [{ type: "text", text: `Successfully captured screenshot (${dims}, jpeg) - ID: ${imageId}${saved}${paintNote || ""}` }, jpegBlock(base64)] };
  },

  left_click: clickAction("left_click"),
  right_click: clickAction("right_click"),
  double_click: clickAction("double_click"),
  triple_click: clickAction("triple_click"),

  async hover({ tabId, at, note, modifiers }) {
    if (!at) return asText("A coordinate (or a ref) is required for hover.");
    const [x, y] = at;
    const hand = await humanHandFor(tabId);
    if (hand && typeof humanize.hoverSteps === "function") {
      const start = pointerPosByTab.get(tabId) || defaultApproach(x, y);
      await dispatchPlan(tabId, humanize.hoverSteps(hand, start, { x, y }), modifiers);
    } else {
      await dispatchMouse(tabId, "mouseMoved", x, y, { modifiers });
      // Brave shows hover effects only after a moment.
      if (await braveBrowser()) await sleep(200);
    }
    pointerPosByTab.set(tabId, { x, y });
    return asText(`Hovered at (${x}, ${y})${note}`);
  },

  async type({ tabId, args }) {
    const typed = args.text;
    if (!typed) return asText("Text to enter is required for the type action.");
    const target = await textTarget(tabId, "type", String(typed));
    if (target.refused) return target.refused;
    const hand = await humanHandFor(tabId);
    if (hand && typeof humanize.typingSteps === "function") await dispatchPlan(tabId, humanize.typingSteps(hand, String(typed)), 0);
    else await typePlain(tabId, String(typed));
    const after = target.before && target.before.known ? await focusReport(tabId, String(typed)) : null;
    const shown = typed.length > 50 ? typed.substring(0, 50) + "..." : typed;
    const landing = textLanding(target.before, after, String(typed));
    return asText(landingReport(landing, { lead: `Typed "${shown}"${landing.into}`, verb: "typed", count: Array.from(String(typed)).length }));
  },

  // The whole text at the caret in one step: Input.insertText (Firefox
  // replays it in the page with execCommand or the field's value setter). No
  // key events, no humanized timing, and never the system clipboard.
  async insert_text({ tabId, args }) {
    const given = args.text;
    if (typeof given !== "string" || !given) return asText("Text to insert is required for the insert_text action.");
    const target = await textTarget(tabId, "insert_text", given);
    if (target.refused) return target.refused;
    await cdp(tabId, "Input.insertText", { text: given });
    const after = target.before && target.before.known ? await focusReport(tabId, given) : null;
    const landing = textLanding(target.before, after, given);
    const n = Array.from(given).length;
    const lead = `Inserted ${n} character${n === 1 ? "" : "s"}${landing.into}, without the system clipboard`;
    return asText(landingReport(landing, { lead, verb: "inserted", count: n }) + (landing.outcome === "landed" ? "." : ""));
  },

  async key({ tabId, args }) {
    if (!args.text) return asText("A key sequence in text is required for the key action.");
    const times = Math.min(args.repeat || 1, 100);
    await pressKeys(tabId, args.text, times);
    return asText(`Pressed ${times} key${times > 1 ? "s" : ""}: ${args.text}${clipboardNote(args.text)}`);
  },

  async scroll({ tabId, args, at, note, modifiers }) {
    if (!at) return asText("A coordinate (or a ref) is required for scroll.");
    const way = args.scroll_direction || "down";
    const ticks = Math.min(args.scroll_amount || 3, 10);
    const [ux, uy] = Object.hasOwn(SCROLL_UNIT, way) ? SCROLL_UNIT[way] : [0, 0];
    const [x, y] = at;
    const hand = await humanHandFor(tabId);
    const last = pointerPosByTab.get(tabId);
    if (hand && last && (last.x !== x || last.y !== y) && typeof humanize.hoverSteps === "function") {
      await dispatchPlan(tabId, humanize.hoverSteps(hand, last, { x, y }), modifiers);
    }
    // One wheel event, the same with or without humanize. Brave never
    // answers wheel events, so the wait for an answer is bounded.
    await fireMouse(tabId, { type: "mouseWheel", x, y, deltaX: ux * ticks * 100, deltaY: uy * ticks * 100, modifiers });
    pointerPosByTab.set(tabId, { x, y });
    if (hand && typeof humanize.thinkDelay === "function") {
      try {
        await sleep(Math.max(1, Math.round(humanize.thinkDelay(hand, 0.5))));
      } catch {}
    }
    await sleep((await braveBrowser()) ? 300 : 100);
    const line = `Scrolled ${way} by ${ticks} ticks at (${x}, ${y})${note}`;
    try {
      const { base64 } = await raceDeadline(takeScreenshot(tabId), 6000, "post-scroll screenshot");
      return { content: [{ type: "text", text: line }, jpegBlock(base64)] };
    } catch (e) {
      return asText(`${line} (The scroll was sent, but the screenshot after it is unavailable: ${errMessage(e)}. Take a screenshot to see the page.)`);
    }
  },

  async scroll_to({ tabId, args, at }) {
    if (!at && !args.ref) return asText("scroll_to got neither a ref nor a coordinate; one of them is required for scrolling.");
    if (args.ref) {
      const moved = await sendContentMessage(tabId, { type: "scrollToRef", ref: args.ref });
      if (moved && moved.ok === false) {
        return asText(`Could not scroll to ref "${args.ref}": the element is gone. Call read_page or find again for a fresh ref.`);
      }
    }
    // A coordinate is a document position for the window to scroll to.
    if (at) await cdp(tabId, "Runtime.evaluate", { expression: `window.scrollTo(${Number(at[0]) || 0}, ${Number(at[1]) || 0})` });
    await sleep((await braveBrowser()) ? 300 : 100);
    return asText("Scrolled to the requested position.");
  },

  async wait({ args }) {
    // Only a missing duration means the default second; 0 returns at once.
    const asked = Number(args.duration);
    const secs = args.duration === undefined || args.duration === null || !Number.isFinite(asked) ? 1 : Math.max(0, Math.min(asked, 30));
    await sleep(secs * 1000);
    return asText(`Waited ${secs} second${secs === 1 ? "" : "s"}.`);
  },

  async left_click_drag({ tabId, args, at, note, modifiers }) {
    if (!args.start_coordinate || !at) {
      return asText("start_coordinate (where the drag begins) and coordinate (where it ends) are required for left_click_drag.");
    }
    const [fromX, fromY] = args.start_coordinate;
    const [toX, toY] = at;
    const hand = await humanHandFor(tabId);
    if (hand && typeof humanize.dragSteps === "function") {
      const start = pointerPosByTab.get(tabId) || { x: fromX, y: fromY };
      await dispatchPlan(tabId, humanize.dragSteps(hand, start, { x: fromX, y: fromY }, { x: toX, y: toY }), modifiers);
    } else {
      await plainDrag(tabId, [fromX, fromY], [toX, toY], modifiers);
    }
    pointerPosByTab.set(tabId, { x: toX, y: toY });
    return asText(`Dragged from (${fromX}, ${fromY}) to (${toX}, ${toY})${note}`);
  },

  async zoom({ tabId, args }) {
    const box = args.region;
    if (!Array.isArray(box) || box.length !== 4) return asText("region is required for zoom: four numbers, left, top, right and bottom.");
    // The whole viewport is captured; the client crops it to the region.
    const shot = await takeScreenshot(tabId);
    const saved = await saveNote(shot.base64, args.save_to_disk);
    return { content: [{ type: "text", text: `Zoom on [${box.join(", ")}]: the image is the whole viewport, to be cropped to that region.${saved}` }, jpegBlock(shot.base64)] };
  },

  async diag_input({ tabId, at }) {
    // Hidden diagnostic (not in the MCP schema): how long each kind of input
    // dispatch takes on this tab, in seconds.
    const [dx, dy] = Array.isArray(at) ? at : [200, 200];
    await ensureAttached(tabId);
    const variants = [
      ["mouseMoved", "Input.dispatchMouseEvent", { type: "mouseMoved", x: dx, y: dy, button: "none" }],
      ["mousePressed", "Input.dispatchMouseEvent", { type: "mousePressed", x: dx, y: dy, button: "left", clickCount: 1 }],
      ["mouseReleased", "Input.dispatchMouseEvent", { type: "mouseReleased", x: dx, y: dy, button: "left", clickCount: 1 }],
      ["touchStart", "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: dx, y: dy }] }],
      ["touchEnd", "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }],
      ["tapGesture", "Input.synthesizeTapGesture", { x: dx, y: dy }],
      ["scrollGesture", "Input.synthesizeScrollGesture", { x: dx, y: dy, yDistance: 0, xDistance: 0 }],
      ["insertTextEmpty", "Input.insertText", { text: "" }]
    ];
    const out = {};
    for (const [name, method, params] of variants) {
      const t0 = Date.now();
      try {
        await raceDeadline(chrome.debugger.sendCommand({ tabId }, method, params), 5000, method);
        out[name] = (Date.now() - t0) / 1000;
      } catch (e) {
        out[name] = { seconds: (Date.now() - t0) / 1000, error: errMessage(e).slice(0, 120) };
      }
    }
    return asText(JSON.stringify(out));
  }
};

// --- Console and network listings ---------------------------------------------

/** A predicate for console lines: errors only if asked, then the pattern (regex, or plain text if invalid). */
function consoleLineFilter(pattern, errorsOnly) {
  let matches = () => true;
  if (pattern) {
    let re = null;
    try {
      re = new RegExp(pattern, "i");
    } catch {
      // not a valid expression: plain substring search instead
    }
    matches = re ? (m) => re.test(m.text) || re.test(m.level) : (m) => m.text.includes(pattern);
  }
  return (m) => (!errorsOnly || m.level === "error" || m.level === "exception") && matches(m);
}

/** What an evaluation produced, as the javascript_tool reply text. */
function describeEvaluation({ exceptionDetails, result }) {
  if (exceptionDetails) return `Error: ${exceptionDetails.text || JSON.stringify(exceptionDetails)}`;
  if (result.type === "undefined") return "undefined";
  if (result.value !== undefined) return JSON.stringify(result.value);
  return result.description || String(result);
}

// --- form_input: set, then read back -----------------------------------------
// The content script sets plain controls itself and reads them back at once;
// a page that throws a value away a moment later is caught by one more read
// after FIELD_SETTLE_MS. A rich text editor gets the text the way typing
// inserts it (Input.insertText, which Firefox replays in the page), after the
// content script focused it and selected its content; when that changes
// nothing, the content script tries from the page (execCommand, then a
// beforeinput event). Every path ends in a read back, and the result says
// applied: false with what the field holds when it does not match.
const FIELD_SETTLE_MS = 120;

async function readFieldBack(tabId, ref, value) {
  try {
    const reply = await raceDeadline(sendContentMessage(tabId, { type: "readFieldValue", ref, value }), 3000, "field read back");
    const r = reply && reply.result;
    return r && typeof r === "object" && typeof r.applied === "boolean" ? r : null;
  } catch {
    return null;
  }
}

/** A second look after the page had a moment to undo the value. */
async function confirmField(tabId, ref, value, first) {
  await sleep(FIELD_SETTLE_MS);
  const later = await readFieldBack(tabId, ref, value);
  if (!later) return first;
  if (!later.applied) return { ...later, note: "the field took the value, then the page changed it back" };
  return { ...first, ...later };
}

async function fillEditableField(tabId, ref, value) {
  const sent = String(value);
  let method = "Input.insertText";
  try {
    if (sent) await cdp(tabId, "Input.insertText", { text: sent });
    else await pressKeys(tabId, "Delete", 1);
    if (!sent) method = "Delete key";
  } catch (e) {
    method = "";
    debugLog("input", `form_input: insertion into the editor failed: ${errMessage(e)}`, { tab: tabId });
  }
  await sleep(FIELD_SETTLE_MS);
  let check = await readFieldBack(tabId, ref, value);
  // Nothing landed, or the lines were run together (or the insertion could
  // not be sent): try from the page.
  if (!check || (!check.applied && (check.changed === false || check.lineBreaksDiffer)) || !method) {
    try {
      const reply = await raceDeadline(sendContentMessage(tabId, { type: "fillEditable", ref, value }), 3000, "editor fill");
      const r = reply && reply.result;
      if (r && r.error) return r;
      if (r && r.method && r.method !== "none") method = `page ${r.method}`;
    } catch {}
    await sleep(FIELD_SETTLE_MS);
    check = (await readFieldBack(tabId, ref, value)) || check;
  }
  return check ? { ...check, editable: true, method: method || "none" } : check;
}

/** The form_input result: confirmed, or an error that says what the field holds. */
function formInputReport(ref, value, outcome) {
  const sent = String(value);
  const shown = outcome && outcome.secret ? hiddenText(sent) : `"${sent.length > 100 ? sent.slice(0, 100) + "..." : sent}"`;
  if (!outcome || typeof outcome !== "object" || outcome.error) {
    const why = outcome && outcome.error ? outcome.error : "the page gave no answer";
    return asText(`Error: form_input sent ${shown} to ${ref}, but ${why}, so it is not known whether the field holds it. Check the field (read_page or a screenshot) before going on.`);
  }
  const reported = JSON.stringify(outcome);
  if (outcome.applied === true) return asText(`Set ${ref} to ${shown}, and reading the field back confirms it (applied: true). The page reported: ${reported}`);
  let holds;
  const runTogether = !!outcome.lineBreaksDiffer;
  if (typeof outcome.checked === "boolean") holds = `it is ${outcome.checked ? "checked" : "not checked"}`;
  else if (runTogether) holds = `it holds the words sent, but in ${outcome.linesHeld} line(s) where ${outcome.linesSent} were sent: the line and paragraph breaks were lost`;
  else if (outcome.secret) holds = `it holds ${outcome.length} character(s)`;
  else holds = outcome.length ? `it holds ${JSON.stringify(outcome.value)} (${outcome.length} characters)` : "it is empty";
  const hint = runTogether
    ? "Click into the field and use computer insert_text, or put the text in a paragraph at a time with the key action's Enter between them, then look at a screenshot."
    : outcome.editable
    ? "This is a rich text editor that did not keep the text. Click into it, check the click result says the editor has focus, then use computer insert_text, and look at a screenshot."
    : "The page rejected, changed or reformatted the value. Check the field, or click it and use computer insert_text or type.";
  const later = outcome.note ? ` (${outcome.note})` : "";
  return asText(`Error: form_input did not take effect on ${ref} (applied: false): ${holds}${later}${runTogether ? "" : ", not the value sent"}. Do not treat it as entered. ${hint} The page reported: ${reported}`);
}

// ===========================================================================
// The built-in tools
// ===========================================================================

const toolHandlers = {
  async tabs_context_mcp({ createIfEmpty } = {}) {
    await ensureTabGroup(createIfEmpty);
    // Feature modules and the side panel recognise this reply by its first words.
    if (mcpGroup.id === null) return asText("No MCP tab group exists yet. Call again with createIfEmpty: true and one is opened.");
    return formatTabContext(await chrome.tabs.query({ groupId: mcpGroup.id }));
  },

  async tabs_create_mcp() {
    await ensureTabGroup(true);
    // The new tab opens in the background, in the window that holds the group
    // (on Firefox, selected in the group's own window: see selectNewTab).
    const where = { active: false, url: "about:blank" };
    try {
      const [anchor] = await chrome.tabs.query({ groupId: mcpGroup.id });
      if (anchor) {
        where.windowId = anchor.windowId;
        if (await selectNewTab(chrome, anchor.windowId)) where.active = true;
      }
    } catch {}
    const opened = await chrome.tabs.create(where);
    await chrome.tabs.group({ groupId: mcpGroup.id, tabIds: [opened.id] });
    mcpGroup.members.add(opened.id);
    const listing = formatTabContext(await chrome.tabs.query({ groupId: mcpGroup.id }));
    return prependText(listing, `Created new tab. Tab ID: ${opened.id}\n\n`);
  },

  async tabs_close_mcp(args = {}) {
    let requested = [];
    if (Array.isArray(args.tabIds)) requested = args.tabIds;
    else if (args.tabId !== undefined && args.tabId !== null) requested = [args.tabId];
    requested = requested.map((v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v)).filter((v) => v !== undefined && v !== null);
    if (!requested.length) return asText("No tab to close: pass `tabId: <number>` or `tabIds: [<number>, ...]`.");

    const close = [];
    const skipped = [];
    for (const id of requested) {
      if (await isInGroup(id)) close.push(id);
      else skipped.push(id);
    }
    if (!close.length) {
      return asText(
        `No tab was closed: [${requested.join(", ")}] not in the MCP group, so skipped. tabs_context_mcp shows which tabs are in it.`
      );
    }
    // Detach first, so the tab-removed listener has nothing left to race.
    for (const id of close) {
      if (attachedTabs.has(id)) {
        attachedTabs.delete(id);
        try {
          await chrome.debugger.detach({ tabId: id });
        } catch {}
      }
    }
    await closeTabs(chrome, close);
    for (const id of close) mcpGroup.members.delete(id);

    let head = `Closed ${close.length} tab(s): [${close.join(", ")}]`;
    if (skipped.length) head += `. Skipped (not in the MCP group): [${skipped.join(", ")}]`;
    let remaining = [];
    try {
      if (mcpGroup.id !== null) remaining = await chrome.tabs.query({ groupId: mcpGroup.id });
    } catch {}
    if (!remaining.length) {
      forgetGroup();
      return asText(
        `${head}. That was the last tab of the MCP group, so the group is gone (the browser's last window always keeps a tab). A new group comes from tabs_context_mcp with createIfEmpty: true.`
      );
    }
    return prependText(formatTabContext(remaining), `${head}.\n\n`);
  },

  async navigate({ url, tabId }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    if (url === "back" || url === "forward") {
      await (url === "back" ? chrome.tabs.goBack(tabId) : chrome.tabs.goForward(tabId));
    } else {
      const target = normalizeNavigationUrl(url);
      if (target === null) return asText(`Invalid URL: "${url}" cannot be read as a web address, even with https:// in front.`);
      await chrome.tabs.update(tabId, { url: target });
    }
    await waitForLoad(tabId, NAV_WAIT_MS);
    const [tab, pages] = await Promise.all([chrome.tabs.get(tabId), chrome.tabs.query({ groupId: mcpGroup.id })]);
    const rows = pages.map((page, n) => `${n + 1}: ${page.url}${page.id === tabId ? " [selected]" : ""}`);
    const state = tab.status === "complete" ? "" : " (still loading)";
    return asText([`Navigated to ${tab.url}${state}.`, "## Pages", rows.join("\n")].join("\n"));
  },

  async computer(args) {
    if (!(await isInGroup(args.tabId))) return notInGroup(args.tabId);
    const run = Object.hasOwn(COMPUTER_ACTIONS, args.action) ? COMPUTER_ACTIONS[args.action] : null;
    if (!run) return asText(`Unknown computer action: ${args.action}`);
    const aim = await aimFor(args.tabId, args);
    if (aim.refused) return aim.refused;
    const result = await run({ tabId: args.tabId, args, at: aim.at, note: aim.note, modifiers: parseModifierString(args.modifiers) });
    return noteSyntheticInput(args.action, result);
  },

  async read_page({ tabId, filter, depth, max_chars, ref_id }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    const reply = await sendContentMessage(tabId, { type: "generateAccessibilityTree", options: { filter, depth, max_chars, ref_id } });
    const tree = (reply && reply.result) || "Error: Could not generate accessibility tree";
    // The viewport size tells the reader which coordinate space refs live in.
    const size = await viewportText(tabId);
    return asText(size ? `${tree}\n\nViewport: ${size}` : tree);
  },

  async get_page_text({ tabId }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    const reply = await sendContentMessage(tabId, { type: "getPageText" });
    const raw = reply && reply.result;
    if (!raw) return asText("Error: Could not extract page text");
    let page;
    try {
      page = JSON.parse(raw);
    } catch {
      return asText(raw);
    }
    return asText([`Title: ${page.title}`, `URL: ${page.url}`, `Source: <${page.sourceTag}>`, "", page.text].join("\n"));
  },

  async find({ query, tabId }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    const reply = await sendContentMessage(tabId, { type: "findElements", query });
    const hits = (reply && reply.result) || [];
    if (!hits.length) return asText(`No elements found matching "${query}"`);
    const rows = hits.map(({ ref, role, name, coordinates, offViewport }) => {
      const flag = offViewport ? " [OFF-VIEWPORT]" : "";
      return `[${ref}] ${role} "${name}" at (${coordinates[0]}, ${coordinates[1]})${flag}`;
    });
    const lines = [`Found ${hits.length} element(s) matching "${query}":`, "", ...rows];
    if (hits.some((h) => h.offViewport)) {
      lines.push(
        "",
        "Note: entries marked [OFF-VIEWPORT] are not on screen at the moment, and clicking their coordinates would only " +
          "reach the page background. Bring the element on screen first (computer scroll_to with its ref), then repeat find " +
          "for up-to-date coordinates."
      );
    }
    return asText(lines.join("\n") + "\n");
  },

  async form_input({ ref, value, tabId }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    const reply = await sendContentMessage(tabId, { type: "setFormValue", ref, value });
    let outcome = reply ? reply.result : undefined;
    if (outcome && outcome.error) return asText(`Error: ${outcome.error}`);
    if (outcome && outcome.editable) outcome = await fillEditableField(tabId, ref, value);
    else if (outcome && outcome.applied === true) outcome = await confirmField(tabId, ref, value, outcome);
    return noteSyntheticInput("form_input", formInputReport(ref, value, outcome));
  },

  async javascript_tool({ text: source, tabId }) {
    const arrived = Date.now();
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    await ensureAttached(tabId);
    const evalStart = Date.now();
    const logTiming = () =>
      noteCallTiming({ t: arrived, tool: "javascript_tool", tab: tabId, preMs: evalStart - arrived, evalMs: Date.now() - evalStart, bytes: String(source || "").length });
    let answer;
    try {
      const reply = await cdp(tabId, "Runtime.evaluate", { expression: source, awaitPromise: true, returnByValue: true });
      logTiming();
      answer = describeEvaluation(reply);
    } catch (e) {
      logTiming();
      answer = `Error: ${errMessage(e)}`;
    }
    return asText(answer);
  },

  async read_console_messages({ tabId, pattern, limit = 100, onlyErrors, clear }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    // Console events only arrive once these domains are on.
    for (const domain of ["Console", "Runtime"]) await ensureDomain(tabId, domain);
    const picked = (consoleMessages.get(tabId) || []).filter(consoleLineFilter(pattern, onlyErrors)).slice(-limit);
    if (clear) consoleMessages.set(tabId, []);
    if (!picked.length) return asText("No console messages matching the pattern.");
    const lines = picked.map(({ level, text, url }) => `[${level}] ${text}` + (url ? ` (${url})` : ""));
    return asText([`Console messages (${picked.length}):`, ...lines].join("\n"));
  },

  async read_network_requests({ tabId, urlPattern, limit = 100, clear }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    await ensureDomain(tabId, "Network");
    const all = networkRequests.get(tabId) || [];
    const picked = (urlPattern ? all.filter((r) => r.url.includes(urlPattern)) : all).slice(-limit);
    if (clear) {
      networkRequests.set(tabId, []);
      networkIndex.delete(tabId);
    }
    if (!picked.length) return asText("No network requests matching the pattern.");
    const lines = picked.map((r) => {
      const outcome = r.status ? `→ ${r.status}` : "(pending)";
      return [r.method, r.url, outcome].join(" ") + (r.mimeType ? ` [${r.mimeType}]` : "");
    });
    return asText([`Network requests (${picked.length}):`, ...lines].join("\n"));
  },

  async resize_window({ width, height, tabId }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    const { windowId: winId } = await chrome.tabs.get(tabId);
    const readViewport = async () => {
      try {
        const vp = await cdp(tabId, "Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true });
        const v = vp && vp.result && vp.result.value;
        return Array.isArray(v) && v.length >= 2 ? [Number(v[0]), Number(v[1])] : null;
      } catch {
        return null;
      }
    };
    const bounds = (w) => (w ? { width: w.width, height: w.height, state: w.state } : null);

    // A maximized, minimized or full-screen window ignores a size: ask for a normal one first.
    let win = await chrome.windows.get(winId);
    if (win.state && win.state !== "normal") {
      const was = win.state;
      try {
        await chrome.windows.update(winId, { state: "normal" });
      } catch {}
      const until = Date.now() + 2000;
      while (Date.now() < until) {
        win = await chrome.windows.get(winId);
        if (win.state === "normal") break;
        await sleep(100);
      }
      if (win.state !== "normal") {
        return asText(
          `Could not resize the window: it stays "${win.state}" (it was "${was}") and does not accept a size in that state. Leave full screen or restore the window, then try again.`
        );
      }
    }

    const before = bounds(win);
    const vpBefore = await readViewport();
    let updateError = null;
    try {
      await chrome.windows.update(winId, { width, height, state: "normal" });
    } catch (e) {
      updateError = errMessage(e);
    }
    await sleep(150);
    let after = null;
    try {
      after = bounds(await chrome.windows.get(winId));
    } catch {}

    // The page lays out again a little later: wait for its viewport to change.
    let vpAfter = vpBefore;
    const vpUntil = Date.now() + 900;
    while (Date.now() < vpUntil) {
      const now = await readViewport();
      if (now && (!vpBefore || now[0] !== vpBefore[0] || now[1] !== vpBefore[1])) {
        await sleep(60);
        vpAfter = (await readViewport()) || now;
        break;
      }
      vpAfter = now || vpAfter;
      await sleep(60);
    }
    debugLog("tool", `resize_window ${width}x${height}: window ${JSON.stringify(before)} -> ${JSON.stringify(after)}${updateError ? `, error ${updateError}` : ""}`, { tab: tabId });

    const near = (got, want) => Math.abs(got - want) <= 8;
    const took = !!after && near(after.width, width) && near(after.height, height);
    const dims = (w, h) => `${w}x${h}`;
    const changedSize = !!before && !!after && dims(before.width, before.height) !== dims(after.width, after.height);
    const viewportMoved = !!vpBefore && !!vpAfter && dims(...vpBefore) !== dims(...vpAfter);
    const said = [
      `Asked for a ${dims(width, height)} window.` +
        (after ? ` Window now ${dims(after.width, after.height)},` : "") +
        (vpAfter ? ` page viewport ${dims(vpAfter[0], vpAfter[1])}.` : " page viewport could not be read.")
    ];
    if (!took) {
      said.push("Warning: the requested size was not applied.");
      if (before && after) {
        said.push(
          changedSize
            ? `It moved from ${dims(before.width, before.height)} but stopped short of the request.`
            : `Its size stayed at ${dims(after.width, after.height)}.`
        );
      }
      said.push(
        "A tiled, snapped or full-screen window usually refuses new sizes, and on macOS so does a window in Stage Manager or split view, even though its state reads as normal."
      );
      if (updateError) said.push(`Browser error: ${updateError}`);
    } else if (changedSize && !viewportMoved) {
      said.push(
        "Warning: the window has the new size, but this tab has not laid out again yet; Chrome does that only for the tab currently showing in the window.",
        "If the page must use the new size, call set_tab_focus for this tab. A script in the page cannot tell, because emulated focus makes the page believe it is visible and focused."
      );
    }
    const text = said.join(" ");
    return asText(text);
  },

  async upload_image({ imageId, tabId, ref, filename = "image.png" }) {
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    if (typeof ref !== "string" || !ref) {
      return asText("upload_image needs a 'ref' that points at an <input type=file>; read_page and find report such refs.");
    }
    const image = screenshotStore.get(imageId);
    if (!image) {
      return asText(`Image ${imageId} not found: only the newest ${SCREENSHOT_KEEP} screenshots are kept. Capture a new one and use its id.`);
    }
    // The bytes are staged as a file only once the target is a file input.
    const staged = await setFilesOnRef(tabId, ref, async () => {
      const failed = (why) => ({ text: `Failed to stage image ${imageId} as a file for upload: ${why}` });
      let tempPath;
      try {
        // Bytes in the format the name promises (a .png name gets PNG bytes).
        const bytes = await imageBytesForName(image, filename);
        tempPath = await askHost({ type: "write_temp_file", dataUrl: bytes.base64, filename });
      } catch (e) {
        return failed(errMessage(e));
      }
      return typeof tempPath === "string" && tempPath ? { files: [tempPath] } : failed("the native host returned no path.");
    });
    if (!staged.ok) return asText(staged.text);
    return asText(`File input ${ref} now holds ${filename} (from image ${imageId}), staged at ${staged.files[0]}.`);
  },

  async file_upload(args) {
    const { paths, ref, tabId } = args;
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    const okPaths = Array.isArray(paths) && paths.length > 0 && paths.every((p) => typeof p === "string" && p.trim() !== "");
    if (!okPaths) {
      return asText("file_upload needs 'paths': at least one absolute path to a file that exists on this computer.");
    }
    if (typeof ref !== "string" || !ref) {
      return asText("file_upload needs a 'ref' that points at an <input type=file>; read_page and find report such refs.");
    }
    const set = await setFilesOnRef(tabId, ref, paths, "read_page and find also list hidden file inputs; look for the one next to the visible upload button.");
    if (!set.ok) return asText(set.text);
    const what = paths.length === 1 ? paths[0] : `${paths.length} files`;
    return asText(`File input ${ref} now holds ${what}.`);
  },

  // Placeholders the media and shortcuts modules replace with working tools.
  async gif_creator() {
    return asText("gif_creator is not available: the media module that provides it did not load.");
  },

  async shortcuts_list() {
    return asText("shortcuts_list is not available: the shortcuts module that provides it did not load.");
  },

  async shortcuts_execute() {
    return asText("shortcuts_execute is not available: the shortcuts module that provides it did not load.");
  },

  async switch_browser() {
    // Only reached when no module answers it: let another browser take over
    // the bridge for a short window, then come back if nobody did.
    const name = await detectBrowser();
    setTimeout(() => {
      releaseUntil = Date.now() + 15000;
      const port = hostPort;
      hostPort = null;
      stopHeartbeat();
      try {
        if (port) port.disconnect();
      } catch {}
      debugLog("port", "native port released for switch_browser");
      familiar.emit("native:disconnect");
      scheduleReconnect(500);
    }, 300);
    return asText(
      `Releasing ${name}'s connection to the bridge. Enable this extension in the browser you want to use (no restart needed): ` +
        "for the next 15 seconds that browser can take over the shared bridge. Only one browser drives at a time. " +
        `If no other browser takes over, ${name} reconnects afterwards. Call tabs_context_mcp again in a few seconds.`
    );
  },

  async update_plan({ domains, approach } = {}) {
    const sites = Array.isArray(domains) ? domains : [];
    const steps = Array.isArray(approach) ? approach : [];
    const lines = ["Plan:", "", `Domains: ${sites.join(", ")}`, "", "Approach:", ...steps.map((step) => `- ${step}`)];
    lines.push("", "Nothing to approve: without the permissions module every site is allowed, so the plan stands as given.");
    return asText(lines.join("\n"));
  },

  async debug(args = {}, meta = {}) {
    const now = Date.now();
    const limit = Math.max(1, Math.min(1000, Math.floor(Number(args.limit) || 100)));
    const mine = await debugEventsVisibleTo(meta);
    let events = mine.slice();
    const total = events.length;
    if (Number.isFinite(Number(args.since_ms)) && Number(args.since_ms) > 0) {
      const from = now - Number(args.since_ms);
      events = events.filter((e) => e.t >= from);
    }
    if (typeof args.kind === "string" && args.kind) events = events.filter((e) => e.kind === args.kind);
    if (args.tabId !== undefined && args.tabId !== null) events = events.filter((e) => String(e.tab) === String(args.tabId));
    // Plain text, never a regular expression: one pattern with nested
    // repeats could stall the worker every session shares. "|" separates
    // alternatives.
    if (typeof args.filter === "string" && args.filter) {
      const needles = args.filter.slice(0, 500).toLowerCase().split("|").map((x) => x.trim()).filter(Boolean);
      const matches = (line) => {
        const low = line.toLowerCase();
        return needles.some((n) => low.includes(n));
      };
      if (needles.length) events = events.filter((e) => matches([e.kind, e.detail, e.err].filter(Boolean).join(" ")));
    }
    const matched = events.length;
    const shown = events.slice(-limit);

    const lines = [];
    lines.push(
      `Familiar debug log: ${shown.length} shown of ${matched} matching, ${total} in buffer for this session.` +
        (familiar.isBypass(meta || {}) ? "" : " Other sessions' calls and tabs are not shown.")
    );
    lines.push(`Memory holds only the newest ${EVENT_RING_SIZE} events; ${eventsEvicted} were discarded to make room.`);
    lines.push(
      `The log begins when this service worker started, ${Math.round((now - WORKER_STARTED_AT) / 1000)} s ago; earlier events are gone. ` +
        "A very short log usually means the worker was restarted."
    );
    if (!shown.length) {
      lines.push("");
      lines.push("Nothing passed the filter. Note how much time the log covers (see above) before deciding that nothing happened.");
    } else {
      const t0 = shown[0].t;
      lines.push(`Span shown: ${shown[shown.length - 1].t - t0} ms.`);
      lines.push("");
      for (const e of shown) {
        let line = `${`+${e.t - t0}`.padStart(8)}  ${e.kind.padEnd(5)} ${e.detail}`;
        if (Number.isFinite(e.ms)) line += ` (${e.ms}ms)`;
        if (e.tab !== undefined) line += ` tab=${e.tab}`;
        if (e.err) line += ` error: ${e.err}`;
        lines.push(line);
      }
      // No prototype, so a detail that starts with "constructor" or
      // "toString" cannot hit an inherited property and break the report.
      const byKind = Object.create(null);
      for (const e of shown) {
        if (!Number.isFinite(e.ms)) continue;
        const word = String(e.detail).split(/\s+/, 1)[0] || e.kind;
        const g = byKind[word] || (byKind[word] = { count: 0, total: 0, max: 0 });
        g.count++;
        g.total += e.ms;
        if (e.ms > g.max) g.max = e.ms;
      }
      const top = Object.keys(byKind)
        .map((k) => [k, byKind[k]])
        .sort((a, b) => b[1].total - a[1].total)
        .slice(0, 6);
      if (top.length) {
        lines.push("");
        lines.push("Slowest by total time:");
        for (const [word, g] of top) lines.push(`  ${word}: ${g.count} call(s), ${g.total} ms total, slowest ${g.max} ms`);
      }
    }
    if (args.clear) {
      // Only what this caller could see that is its own: its session's events
      // and those about its tabs. Bypass clears everything.
      if (familiar.isBypass(meta || {})) {
        debugEvents.length = 0;
        eventsEvicted = 0;
      } else {
        const gone = new Set(mine.filter((e) => e.session !== undefined || e.tab !== undefined));
        const keep = debugEvents.filter((e) => !gone.has(e));
        debugEvents.length = 0;
        debugEvents.push(...keep);
      }
      lines.push("");
      lines.push("This session's events were cleared.");
    }
    return asText(lines.join("\n"));
  },

  async debug_timings(args = {}) {
    const limit = Math.max(1, Math.min(TIMING_MAX, Math.floor(Number(args.limit) || 200)));
    let stored = {};
    try {
      stored = (await chrome.storage.session.get([TIMINGS_KEY, BOOT_KEY])) || {};
    } catch {}
    const storedList = Array.isArray(stored[TIMINGS_KEY]) ? stored[TIMINGS_KEY] : [];
    const live = new Set(timingLog.map((e) => `${e.t}|${e.tool}`));
    const merged = storedList.filter((e) => e && !live.has(`${e.t}|${e.tool}`)).concat(timingLog);

    // What the group's tabs and their windows look like right now: lifecycle
    // flags help explain slow calls (a discarded or frozen tab, say).
    const originOf = (url) => {
      try {
        return new URL(url || "").origin.replace(/^null$/, "");
      } catch {
        return "";
      }
    };
    const tabRows = await Promise.all(
      [...mcpGroup.members].map((id) =>
        Promise.resolve(chrome.tabs.get(id)).then(
          (tab) => ({
            id: tab.id,
            windowId: tab.windowId,
            origin: originOf(tab.url),
            active: Boolean(tab.active),
            audible: Boolean(tab.audible),
            discarded: Boolean(tab.discarded),
            frozen: Boolean(tab.frozen)
          }),
          () => null
        )
      )
    );
    const tabs = tabRows.filter(Boolean);
    const windowRows = await Promise.all(
      [...new Set(tabs.map((t) => t.windowId))].map((id) =>
        Promise.resolve(chrome.windows.get(id)).then((win) => ({ id: win.id, state: win.state, focused: Boolean(win.focused) }), () => null)
      )
    );
    // Two numbers about the whole profile (no ids, no addresses): how many
    // normal windows are open, and how many of them hold nothing but one
    // new-tab page. A run that leaves windows behind shows in these.
    let windowCount = null;
    let newTabOnlyWindows = null;
    try {
      const all = await chrome.windows.getAll({ windowTypes: ["normal"], populate: true });
      windowCount = all.length;
      newTabOnlyWindows = all.filter((w) => Array.isArray(w.tabs) && w.tabs.length === 1 && NEW_TAB_PAGE.test(w.tabs[0].url || w.tabs[0].pendingUrl || "")).length;
    } catch {}
    const out = Object.assign(
      { bootAt: WORKER_STARTED_AT, persistedStartTime: stored[BOOT_KEY] ?? null, now: Date.now() },
      { count: merged.length, tabs, windows: windowRows.filter(Boolean), windowCount, newTabOnlyWindows, timings: merged.slice(-limit) }
    );
    if (args.clear) {
      timingLog = [];
      timingAppends = 0;
      try {
        await chrome.storage.session.remove([TIMINGS_KEY, BOOT_KEY]);
      } catch {}
    }
    return asText(JSON.stringify(out));
  },

  async get_config(args = {}, meta = {}) {
    await configHydrated;
    let build = null;
    try {
      build = noteBuildState(await raceDeadline(computeBuildInfo(), 3000, "build id"));
    } catch {}
    const out = {
      build,
      default: { ...BUILTIN_DEFAULTS, ...settingsStore.default },
      perTab: await perTabVisibleTo(meta),
      recognizedKeys: SETTING_DEFS,
      activeHand: handReport(),
    };
    if (args.tabId !== undefined && args.tabId !== null) {
      out.settingsForTab = { tabId: args.tabId, config: resolvedSettings(args.tabId) };
    }
    return asText(JSON.stringify(out, null, 2));
  },

  async set_config(args = {}) {
    const { key } = args;
    if (typeof key !== "string" || !key) {
      return asText("set_config requires 'key': the name of the setting to change (get_config lists them).");
    }
    let value = args.value === undefined ? null : args.value;
    const hasTab = args.tabId !== undefined && args.tabId !== null;
    if (value !== null && Object.hasOwn(BUILTIN_VALUE_CHECKS, key)) {
      if (key === "humanize" && (value === "true" || value === "false")) value = value === "true";
      if (key === "humanize_seed" && typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) value = Number(value);
      if (!BUILTIN_VALUE_CHECKS[key](value)) {
        return {
          ...asText(`Error [invalid_args]: ${JSON.stringify(value)} is not a valid value for ${key}; nothing was changed. ${SETTING_DEFS[key]}`),
          isError: true
        };
      }
    }
    const eff = await storeSetting(key, value, hasTab ? args.tabId : undefined);
    const scope = hasTab ? `tab ${args.tabId} only` : "all tabs (default)";
    let first = `Set ${key}=${JSON.stringify(value)} for ${scope}.`;
    if (!Object.prototype.hasOwnProperty.call(SETTING_DEFS, key)) {
      first += ` Note: ${key} is not in the settings catalog. The value is saved, but no part of the extension uses it.`;
    }
    const lines = [first, JSON.stringify(eff)];
    if (HAND_KEYS.includes(key)) {
      try {
        if (ensureHand(hasTab ? args.tabId : undefined)) lines.push(handKeeper.summaryLine());
      } catch (e) {
        lines.push(`(The humanize hand could not be built: ${errMessage(e)})`);
      }
    }
    return asText(lines.join("\n"));
  },

  async set_tab_focus(args = {}) {
    const { tabId } = args;
    if (!(await isInGroup(tabId))) return notInGroup(tabId);
    let tab;
    try {
      tab = await chrome.tabs.update(tabId, { active: true });
    } catch (e) {
      return asText(`Could not select tab ${tabId}: ${errMessage(e)}`);
    }
    if (!args.focus_window) return asText(`Tab ${tabId} is now the active tab in its window.`);
    try {
      const winId = tab && tab.windowId !== undefined ? tab.windowId : (await chrome.tabs.get(tabId)).windowId;
      await chrome.windows.update(winId, { focused: true });
    } catch (e) {
      return asText(`Tab ${tabId} is now the active tab in its window. (Its window could not be brought to the front: ${errMessage(e)})`);
    }
    return asText(`Tab ${tabId} is now the active tab in its window, and the window was brought to the front.`);
  },

  async retranscribe_recording(args = {}) {
    return recorderModule.retranscribe(args);
  },
};

// --- Tool dispatch ---

/** The first result an agent gets from a worker running stale code carries STALE_NOTE. */
function withStaleNote(result, msg) {
  if (staleNoteSent || !buildState || buildState.stale !== true) return result;
  // Not to doctor, and not in get_config: that reports build.stale itself
  // and is often a client's first call, which would use the note up.
  if (msg && (msg.session === "familiar-doctor" || msg.tool === "get_config")) return result;
  if (!result || !Array.isArray(result.content)) return result;
  staleNoteSent = true;
  return { ...result, content: [...result.content, { type: "text", text: STALE_NOTE }] };
}

// Session audit: note the action (and start the tab's DOM recording) before
// the tool runs. Audits are keyed by our session id (meta.session). Never
// changes or fails the call.
async function noteAuditAction(id, tool, args, msg, summary) {
  try {
    if (settingsStore.default.audit_mode !== "audit") return;
    if (!/^h\d+_/.test(String(id))) return;
    await callAudit("noteToolCall", { requestId: id, msg, tool, args, summary, post: postNative, meta: familiar.metaFromRequest(id, msg) });
  } catch (e) {
    debugLog("tool", `audit note failed: ${errMessage(e)}`);
  }
}

async function handleToolRequest(id, tool, args, msg) {
  // Not a tool: an MCP client confirming it received a finished recording.
  if (tool === "recording_ack") {
    answerTool(id, recorderModule.handleAck(args || {}));
    return;
  }

  // Own properties only, so "constructor" or "toString" is not a tool.
  const handler = Object.prototype.hasOwnProperty.call(toolHandlers, tool) ? toolHandlers[tool] : null;
  if (typeof handler !== "function") {
    failTool(id, `Unknown tool: ${tool}`);
    return;
  }

  const a = args || {};
  const label = tool === "computer" && a.action ? `computer.${a.action}` : String(tool);
  const shown = (await typesIntoSecretField(tool, a)) ? withTypingHidden(tool, a) : a;
  const summary = summarizeArgs(shown);
  const tab = a.tabId === undefined || a.tabId === null ? undefined : a.tabId;
  const session = debugSessionOf(familiar.metaFromRequest(id, msg)) || undefined;
  debugLog("tool", `${label} ${summary}`, { tab, session });

  await noteAuditAction(id, tool, shown, msg, summary);

  const t0 = Date.now();
  try {
    const result = await handler(args, familiar.metaFromRequest(id, msg));
    const ms = Date.now() - t0;
    debugLog("tool", `${label} done: ${describeResult(result)}`, { tab, ms, session });
    if (tool !== "javascript_tool" && tool !== "debug_timings") noteCallTiming({ t: t0, tool: label, tab: tab ?? null, ms });
    answerTool(id, withStaleNote(result, msg));
  } catch (err) {
    debugLog("tool", `${label} threw`, { tab, ms: Date.now() - t0, err: errMessage(err), session });
    failTool(id, `${tool} failed: ${errMessage(err)}`);
  }
}

// ===========================================================================
// Feature modules
// ---------------------------------------------------------------------------
// Features beyond the core do not live in this file. Each one is a module under
// extension/familiar/<slot>/ that registers tools and wrappers with the registry
// (extension/familiar/registry.js) and reaches the worker's own helpers through
// familiar.core, set here. The registry applies everything to toolHandlers in one
// pass at the bottom of this file (familiar.finalize).
// ===========================================================================
familiar.setCore({
  // Live worker state. Getters, because these values are replaced over time.
  get nativePort() { return hostPort; },
  get tabGroupId() { return mcpGroup.id; },
  set tabGroupId(v) { mcpGroup.id = v; },
  get tabGroupTabs() { return mcpGroup.members; },
  set tabGroupTabs(v) { mcpGroup.members = v; },
  get settingsStore() { return settingsStore; },
  get configHydrated() { return configHydrated; },
  get recorder() { return recorder; },
  toolHandlers,
  SETTING_DEFS,
  attachedTabs,
  consoleMessages,
  networkRequests,
  screenshotStore,
  pointerPosByTab,
  typesIntoSecretField,
  // Native host.
  askHost,
  postToHost: postNative,
  // Tabs and config.
  isInGroup,
  ensureTabGroup,
  formatTabContext,
  resolvedSettings,
  storeSetting,
  detectBrowser,
  braveBrowser,
  // CDP and input.
  cdp,
  ensureAttached,
  ensureDomain,
  raceDeadline,
  sleep,
  sendContentMessage,
  resolveRefToCoordinates,
  takeScreenshot,
  saveShotFile,
  mouseClick,
  dispatchMouse,
  fireMouse,
  hitTestAt,
  formatHit,
  parseKeyCombo,
  keyEventFields,
  parseModifierString,
  // Diagnostics and recorder plumbing.
  debugLog,
  summarizeArgs,
  ensureOffscreen,
  readTranscribeKey,
  buildInfo
});

// One slot per work package. A package edits ONLY the placeholder line of its
// own slot, replacing it with its import and install lines, for example:
//   import { install as installAgent } from "./familiar/agent/index.js";
//   familiar.install("agent", installAgent);
// Imports are hoisted, so they are legal here. familiar.install contains a module
// that throws, so one broken feature cannot stop the worker from starting.
// Keep the slot headers and the blank lines between slots exactly as they
// are: they are what lets the package branches merge without conflicts.

// ---- slot: agent (pkg/agent-efficiency) -----------------------------------
import { install as installAgent } from "./familiar/agent/index.js";
familiar.install("agent", installAgent);

// ---- slot: permissions (pkg/permissions-safety) ---------------------------
import { install as installPermissions } from "./familiar/permissions/index.js";
familiar.install("permissions", installPermissions);

// ---- slot: media (pkg/media-uploads) --------------------------------------
import { install as installMedia } from "./familiar/media/index.js";
familiar.install("media", installMedia);

// ---- slot: panel (pkg/sidepanel-chat) -------------------------------------
import { install as installPanel } from "./familiar/panel/index.js";
familiar.install("panel", installPanel);

// ---- slot: shortcuts (pkg/shortcuts-workflows) ----------------------------
import { install as installShortcuts } from "./familiar/shortcuts/index.js";
familiar.install("shortcuts", installShortcuts);

// ---- slot: sessions (pkg/sessions-browsers) -------------------------------
import { install as installSessions } from "./familiar/sessions/index.js";
familiar.install("sessions", installSessions);

// ---- end of slots ----------------------------------------------------------

// ===========================================================================
// Recorder: demonstration recording with narration (toolbar button)
// ---------------------------------------------------------------------------
// recorder/worker.js holds the recorder: the toolbar toggle (the extension's
// only action.onClicked listener), badge states, capture routing, tab events,
// frames, the stop pipeline, disk writes, recording_complete and
// retranscribe_recording. Its page-message listener also hands audit_events
// to the audit module, and its tabs.onRemoved listener tells audit a tab is
// gone. This file keeps the key probe (tests extract it from here).
// ===========================================================================

async function checkTranscribeKey(apiKey) {
  // A local transcription server may need no key. requireKey false in
  // familiar_transcribe_v1 (recorder options) lets a recording start without one;
  // the probe below still checks that the endpoint really transcribes.
  const { familiar_transcribe_v1: transcribeCfg } = await chrome.storage.local.get("familiar_transcribe_v1");
  const keyOptional = normalizeTranscribeConfig(transcribeCfg).requireKey === false;
  if (!apiKey && !keyOptional) return { ok: false, error: "no transcription key is set (enter one, or a keyless endpoint, on the recorder options page)" };
  try {
    await ensureOffscreen();
    const reply = await chrome.runtime.sendMessage({
      __familiar_offscreen: true,
      cmd: "probe_key",
      apiKey,
      // The offscreen document cannot read storage; it also asks for this
      // itself, but a recording must not depend on that round trip.
      transcribe: transcribeCfg || null
    });
    if (reply && reply.ok) return { ok: true };
    return { ok: false, error: (reply && reply.error) || "transcription is unavailable: the recorder did not confirm the key" };
  } catch (e) {
    return { ok: false, error: "the transcription check failed: " + ((e && e.message) || String(e)) };
  }
}

recorderModule.install();

// --- Start-up ---------------------------------------------------------------

// A restarted worker has forgotten its group; the title identifies it again.
// Failure here is harmless: the first tabs_context_mcp call sets things up.
async function rediscoverMcpGroup() {
  let found = null;
  try {
    [found] = await chrome.tabGroups.query({ title: MCP_GROUP_LOOK.title });
    if (!found) [found] = await chrome.tabGroups.query({ title: LEGACY_GROUP_TITLE });
  } catch {
    return;
  }
  if (!found) return;
  mcpGroup.id = found.id;
  try {
    mcpGroup.members = await memberIdsOf(found.id);
  } catch {}
}

// Apply every module tool definition and wrapper to toolHandlers, once, before
// the first request can arrive.
familiar.finalize(toolHandlers);

rediscoverMcpGroup();
connectNativeHost();
