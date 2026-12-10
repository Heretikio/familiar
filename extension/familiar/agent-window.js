// Where a new agent tab group opens (setting session_window):
//   "current" (default): in the browser window the person last focused, next
//                        to their own tabs, as a labelled group;
//   "shared":            in ONE agent window that every session shares, each
//                        session with its own labelled group. It is reused
//                        while it exists (its id is kept in storage.session,
//                        so a worker restart finds it) and opened, unfocused,
//                        only when none is left.
// The older boolean session_new_window is still read when session_window was
// never set: false meant the current window, true a window per session (now
// the shared agent window).
//
// Returns the first tab of the new group: { tab, windowId }. The blank tab a
// new shared window comes with IS that tab, so no stray blank tab is left.
//
// Firefox (fireshim.js marks chrome.debugger.firefox) is different: every new
// group gets a browser window of its own, whatever session_window says.
// Firefox throttles a tab that is not the selected tab of its window (timers
// and animation frames slow to about once a second), so an agent tab sharing a
// window with the person's tabs, or with another group, runs slowly whenever
// it is not the one showing. In a window of its own the group's working tab
// can be made the selected tab (fireshim.js does that before each action)
// without touching any tab of the person's. Those windows are remembered in
// storage.session (GROUP_WINDOWS_KEY), so a worker restart still knows them.

export const AGENT_WINDOW_KEY = "familiar_agent_window";
export const WINDOW_MODES = ["current", "shared"];

/** "current" or "shared", from the stored (not defaulted) settings. */
export function windowMode(stored) {
  const s = stored || {};
  if (WINDOW_MODES.includes(s.session_window)) return s.session_window;
  if (s.session_new_window === true) return "shared";
  return "current";
}

async function sharedWindowId(chrome) {
  let id = null;
  try {
    const got = await chrome.storage.session.get(AGENT_WINDOW_KEY);
    id = got && got[AGENT_WINDOW_KEY];
  } catch {}
  if (!Number.isInteger(id)) return null;
  try {
    const w = await chrome.windows.get(id);
    if (w && (w.type || "normal") === "normal") return id;
  } catch {}
  return null;
}

// ---- Firefox: one window per group ----------------------------------------

export const GROUP_WINDOWS_KEY = "familiar_group_windows";
const MAX_GROUP_WINDOWS = 50;
// Shown before the page title in the window's title bar (Firefox only).
export const GROUP_WINDOW_TITLE = "Familiar: ";

/** Is this the Firefox build (the shim's chrome.debugger)? */
export function isFirefox(chrome) {
  try {
    return !!(chrome && chrome.debugger && chrome.debugger.firefox === true);
  } catch {
    return false;
  }
}

// The remembered group windows, per storage area (one per browser; tests make
// many), loaded from storage.session once and then kept in memory.
const groupWindows = new WeakMap();

async function groupWindowSet(chrome) {
  const area = chrome && chrome.storage && chrome.storage.session;
  if (!area) return new Set();
  const cached = groupWindows.get(area);
  if (cached) return cached;
  const loaded = new Set();
  try {
    const got = await area.get(GROUP_WINDOWS_KEY);
    const list = got && got[GROUP_WINDOWS_KEY];
    if (Array.isArray(list)) for (const id of list) if (Number.isInteger(id)) loaded.add(id);
  } catch {}
  // Two first calls may race: keep the set that got there first.
  const first = groupWindows.get(area);
  if (first) {
    for (const id of loaded) first.add(id);
    return first;
  }
  groupWindows.set(area, loaded);
  return loaded;
}

async function saveGroupWindows(chrome, set) {
  const list = Array.from(set).slice(-MAX_GROUP_WINDOWS);
  if (list.length < set.size) {
    set.clear();
    for (const id of list) set.add(id);
  }
  try {
    await chrome.storage.session.set({ [GROUP_WINDOWS_KEY]: list });
  } catch {}
}

/** Did Familiar open this window for an agent group (Firefox)? */
export async function isGroupWindow(chrome, windowId) {
  if (!Number.isInteger(windowId)) return false;
  return (await groupWindowSet(chrome)).has(windowId);
}

/** A group window closed: forget it. */
export async function forgetGroupWindow(chrome, windowId) {
  const set = await groupWindowSet(chrome);
  if (set.delete(windowId)) await saveGroupWindows(chrome, set);
}

/**
 * Should a further tab of a group, opened in this window, be its selected tab?
 * Only on Firefox and only in a window Familiar opened for a group: the new
 * tab is the one the agent works on next, and a background tab there would be
 * throttled while its first page loads. Everywhere else (Chromium, the
 * person's own windows) new agent tabs open in the background, as before.
 */
export async function selectNewTab(chrome, windowId) {
  return isFirefox(chrome) && (await isGroupWindow(chrome, windowId));
}

/**
 * Run `work` (which may bring a window to the front) and then give focus back
 * to the window the person was using, if a Firefox window had it. When the
 * person is in another program no Firefox window is focused, and none is
 * focused afterwards either.
 */
export async function keepPersonFocus(chrome, work) {
  let before = null;
  try {
    before = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  } catch {}
  const result = await work();
  if (before && before.focused === true && Number.isInteger(before.id)) {
    try {
      await chrome.windows.update(before.id, { focused: true });
    } catch {}
  }
  return result;
}

/**
 * Firefox: open a new window for one agent group; its blank tab is the
 * group's first tab. Firefox has no unfocused windows.create (it accepts
 * focused: false but opens the window active anyway), so the person's window
 * gets focus back straight after.
 */
async function openGroupWindow(chrome) {
  const win = await keepPersonFocus(chrome, () =>
    chrome.windows.create({ url: "about:blank", state: "normal", titlePreface: GROUP_WINDOW_TITLE })
  );
  const set = await groupWindowSet(chrome);
  set.add(win.id);
  await saveGroupWindows(chrome, set);
  let tab = Array.isArray(win.tabs) && win.tabs[0];
  if (!tab) [tab] = await chrome.tabs.query({ windowId: win.id });
  return { tab, windowId: win.id };
}

/** Open the first tab of a new agent group, in the window the mode asks for. */
export async function openAgentTab(chrome, mode) {
  if (isFirefox(chrome)) return openGroupWindow(chrome);
  if (mode === "shared") {
    const id = await sharedWindowId(chrome);
    if (id !== null) {
      const tab = await chrome.tabs.create({ active: false, windowId: id, url: "about:blank" });
      return { tab, windowId: id };
    }
    // None left: open it in the background, so the window the person works in stays on top.
    const win = await chrome.windows.create({ focused: false, url: "about:blank" });
    try {
      await chrome.storage.session.set({ [AGENT_WINDOW_KEY]: win.id });
    } catch {}
    return { tab: win.tabs[0], windowId: win.id };
  }
  let win = null;
  try {
    win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  } catch {}
  const tab = await chrome.tabs.create(win && Number.isInteger(win.id) ? { active: false, windowId: win.id, url: "about:blank" } : { active: false, url: "about:blank" });
  return { tab, windowId: tab.windowId };
}

// ---- Input on a background tab ----------------------------------------------

/**
 * Before input or a capture on a tab: make it the selected tab of its own
 * window when that hides none of the person's tabs, so the page is drawn,
 * runs its animations at full speed and takes keyboard focus. That is the
 * case in a window Familiar opened for agents (the shared agent window, a
 * Firefox group window), in a window whose selected tab belongs to the same
 * agent group, and in a window with no selected tab. The window itself is
 * never raised or focused. Anywhere else (the person's own tab is showing)
 * the tab is left where it is.
 *
 * Returns { state, windowId }: "shown" (it already was the selected tab),
 * "selected" (it is now), "left" (a tab of the person's is showing), or
 * "unknown" (the tab could not be read); plus minimized: true when its window
 * is minimized (then nothing is drawn whatever tab is selected).
 */
export async function bringTabForward(chrome, tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { state: "unknown" };
  }
  const windowId = tab.windowId;
  let minimized = false;
  try {
    const win = await chrome.windows.get(windowId);
    minimized = !!win && win.state === "minimized";
  } catch {}
  const out = (state) => (minimized ? { state, windowId, minimized } : { state, windowId });
  if (tab.active) return out("shown");
  let showing = null;
  try {
    [showing] = await chrome.tabs.query({ active: true, windowId });
  } catch {}
  const sameGroup = !!showing && Number.isInteger(tab.groupId) && tab.groupId !== -1 && showing.groupId === tab.groupId;
  const agentsOnly = (await isGroupWindow(chrome, windowId)) || (await sharedWindowId(chrome)) === windowId;
  if (!showing || sameGroup || agentsOnly) {
    try {
      await chrome.tabs.update(tabId, { active: true });
      return out("selected");
    } catch {
      return out("left");
    }
  }
  return out("left");
}
