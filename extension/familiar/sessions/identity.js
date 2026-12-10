// This browser's identity on the bridge, and the "use this browser" prompt.
//
// Several browsers can now attach to one bridge (the second browser's native
// host joins the first as a peer). The MCP tools list_connected_browsers,
// select_browser and switch_browser need a stable id and a readable name for
// each browser, so on every native connect the worker says who it is:
//
//   { type: "browser_hello", deviceId, displayName, browser, platform, extensionVersion }
//
// deviceId is a random UUID made once and kept in chrome.storage.local, so it
// survives restarts; displayName defaults to the browser's name and can be
// changed on the settings page.
//
// switch_browser asks every browser at once; the person picks one by clicking
// "Use this browser" in the small "Use this browser?" popup window every
// browser opens (or on the notification shown with it), and that browser
// answers connect_accept. Accepting, or the request closing, closes the
// popups and clears the notifications.

import { oneLine } from "./url.js";
import { LOADED_BUILD } from "../build-id.js";

export const DEVICE_KEY = "familiar_device_v1";
const NOTIFY_PREFIX = "familiar-connect-";
const REQUEST_TTL_MS = 110000;

function randomId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch {}
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-${hex()}-${hex()}${hex()}${hex()}`;
}

function platformName() {
  try {
    const nav = globalThis.navigator || {};
    const p = (nav.userAgentData && nav.userAgentData.platform) || nav.platform || "";
    if (p) return String(p);
  } catch {}
  return "unknown";
}

export function createIdentity(familiar, { chrome, now = () => Date.now() } = {}) {
  const pending = new Map(); // requestId -> { sessionName, at }
  let cached = null;

  async function device() {
    if (cached) return cached;
    let stored = null;
    try {
      const got = await chrome.storage.local.get(DEVICE_KEY);
      stored = got && got[DEVICE_KEY];
    } catch {}
    let browser = "Chrome";
    try {
      browser = (familiar.core && (await familiar.core.detectBrowser())) || "Chrome";
    } catch {}
    const fresh = !stored || typeof stored.deviceId !== "string" || !stored.deviceId;
    if (fresh) stored = { deviceId: randomId(), displayName: browser };
    cached = {
      deviceId: stored.deviceId,
      displayName: oneLine(stored.displayName || browser, 60) || browser,
      browser
    };
    if (fresh) {
      try {
        await chrome.storage.local.set({ [DEVICE_KEY]: stored });
      } catch {}
    }
    return cached;
  }

  /** storage.local changed: true when the stored identity differs from the one announced. */
  function differs(value) {
    if (!cached || !value) return false;
    return value.deviceId !== cached.deviceId || oneLine(value.displayName || cached.browser, 60) !== cached.displayName;
  }

  function forget() {
    cached = null;
  }

  async function hello() {
    const d = await device();
    let version = "";
    try {
      version = chrome.runtime.getManifest().version || "";
    } catch {}
    const msg = {
      type: "browser_hello",
      deviceId: d.deviceId,
      displayName: d.displayName,
      browser: d.browser,
      platform: platformName(),
      extensionVersion: version,
      build: LOADED_BUILD
    };
    try {
      if (familiar.core) familiar.core.postToHost(msg);
    } catch {}
    return msg;
  }

  async function accept(requestId) {
    if (!pending.has(requestId)) return false;
    const d = await device();
    pending.delete(requestId);
    try {
      if (familiar.core) familiar.core.postToHost({ type: "connect_accept", requestId, deviceId: d.deviceId });
    } catch {}
    clearPrompt(requestId);
    return true;
  }

  // The "Use this browser?" popup opened for each request: requestId -> windowId.
  const popups = new Map();

  /** Close this request's popup window and clear its notification. */
  function clearPrompt(requestId) {
    try {
      if (chrome.notifications) chrome.notifications.clear(NOTIFY_PREFIX + requestId);
    } catch {}
    const windowId = popups.get(requestId);
    popups.delete(requestId);
    if (Number.isInteger(windowId)) {
      try {
        Promise.resolve(chrome.windows.remove(windowId)).catch(() => {});
      } catch {}
    }
  }

  /**
   * switch_browser asks every connected browser. Each one always opens a
   * small "Use this browser?" popup window, brought to the front: a
   * notification alone can be muted by the system (macOS
   * notification settings, Focus) while Chrome reports it shown. Where the
   * notifications API exists, a notification with the same button is shown
   * too. Either one accepts.
   */
  async function onConnectRequest(msg) {
    const requestId = msg && typeof msg.requestId === "string" ? msg.requestId : null;
    if (!requestId) return;
    const sessionName = oneLine((msg && msg.sessionName) || "an MCP session", 60);
    const d0 = await device();
    // The name this browser goes by on the bridge ("Chrome (profile 2)" when
    // several share a name), else its own display name.
    const thisBrowser = oneLine((msg && typeof msg.thisBrowser === "string" && msg.thisBrowser) || d0.displayName, 80);
    pending.set(requestId, { sessionName, thisBrowser, at: now() });
    for (const [id, p] of pending) {
      if (now() - p.at > REQUEST_TTL_MS) {
        pending.delete(id);
        clearPrompt(id);
      }
    }
    try {
      // The person asked for this switch and has to answer it: unlike other
      // windows Familiar opens, this one comes to the front, centred on the
      // browser window last used, and asks for attention (on macOS a Dock
      // bounce when Chrome may not take focus from another app).
      const size = { width: 440, height: 300 };
      let place = {};
      try {
        const last = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
        if (last && [last.left, last.top, last.width, last.height].every(Number.isFinite)) {
          place = {
            left: Math.round(last.left + Math.max(0, (last.width - size.width) / 2)),
            top: Math.round(last.top + Math.max(0, (last.height - size.height) / 3))
          };
        }
      } catch {}
      const win = await chrome.windows.create({
        url: chrome.runtime.getURL(`settings/sessions.html#connect=${encodeURIComponent(requestId)}`),
        type: "popup",
        ...size,
        ...place,
        focused: true
      });
      if (win && Number.isInteger(win.id)) {
        // Answered while the window was opening: close it at once.
        if (pending.has(requestId)) {
          popups.set(requestId, win.id);
          try {
            await chrome.windows.update(win.id, { focused: true, drawAttention: true });
          } catch {}
        } else Promise.resolve(chrome.windows.remove(win.id)).catch(() => {});
      }
    } catch {}
    if (chrome.notifications && typeof chrome.notifications.create === "function" && pending.has(requestId)) {
      try {
        await chrome.notifications.create(NOTIFY_PREFIX + requestId, {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon128.png"),
          title: "Use this browser?",
          message: `"${sessionName}" asks which browser to use. Use this one (${thisBrowser})?`,
          buttons: [{ title: "Use this browser" }],
          requireInteraction: true
        });
      } catch {}
    }
  }

  function onConnectClosed(msg) {
    const requestId = msg && msg.requestId;
    if (!requestId) return;
    pending.delete(requestId);
    clearPrompt(requestId);
  }

  // chrome.notifications listeners, registered by install() synchronously.
  function onButton(notificationId) {
    if (typeof notificationId === "string" && notificationId.startsWith(NOTIFY_PREFIX)) {
      accept(notificationId.slice(NOTIFY_PREFIX.length));
    }
  }

  function pendingInfo(requestId) {
    const p = pending.get(requestId);
    return p ? { requestId, sessionName: p.sessionName, thisBrowser: p.thisBrowser } : null;
  }

  return { device, forget, differs, hello, accept, onConnectRequest, onConnectClosed, onButton, pendingInfo, NOTIFY_PREFIX };
}
