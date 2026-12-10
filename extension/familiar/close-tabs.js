// Closing tabs without leaving a saved tab group behind.
//
// Chrome saves tab groups: when the tabs of a group are closed, the group can
// live on as a saved group (a chip on the bookmarks bar, an entry in the Tab
// groups menu) that extensions can neither see nor delete. A group whose tabs
// all left it first is gone as a group, so nothing is saved. Every place
// Familiar closes tabs (or a window) that may sit in a group goes through
// here: ungroup first, then close. And the profile's last window is never
// left without a tab.

const grouped = (t) => !!t && t.groupId !== undefined && t.groupId !== null && t.groupId !== -1;

// Closes run one at a time. Each one looks at every window and then removes
// tabs; two sessions closing their last tabs at the same moment would
// otherwise each count the other's window as the one that stays open, and
// both windows would close.
let queue = Promise.resolve();
function oneAtATime(work) {
  const run = queue.then(work, work);
  queue = run.then(
    () => {},
    () => {}
  );
  return run;
}

function ownPagePrefix(chrome) {
  try {
    return chrome.runtime && typeof chrome.runtime.getURL === "function" ? chrome.runtime.getURL("") : "";
  } catch {
    return "";
  }
}

/**
 * One look at every window with its tabs. Returns { emptied, staying }:
 * emptied lists the normal windows whose every tab is closing; staying
 * counts the windows that will still be open afterwards and keep the profile
 * loaded: a normal window with a tab left, or a popup or app window with a
 * page left that is not one of Familiar's own (its prompt and run windows
 * close by themselves). Devtools windows never count. A window named in
 * `except` counts as closing whatever it holds.
 */
async function lookAtWindows(chrome, closing, except = null) {
  const all = await chrome.windows.getAll({ populate: true });
  const own = ownPagePrefix(chrome);
  const emptied = [];
  let staying = 0;
  for (const w of all) {
    const type = w.type || "normal";
    if (type === "devtools") continue;
    let tabs = Array.isArray(w.tabs) ? w.tabs : null;
    if (!tabs) {
      try {
        tabs = await chrome.tabs.query({ windowId: w.id });
      } catch {
        tabs = [];
      }
    }
    const left = w.id === except ? [] : tabs.filter((t) => !closing.has(t.id));
    if (type === "normal") {
      if (left.length) staying += 1;
      else if (tabs.length) emptied.push(w.id);
    } else if (left.some((t) => !(own && String(t.url || t.pendingUrl || "").startsWith(own)))) {
      staying += 1;
    }
  }
  return { emptied, staying };
}

/**
 * Before tabs close: if they would leave the profile with no browser window
 * that stays open, open one plain new tab (the browser's new-tab page,
 * outside any group) in one of the normal windows being emptied. Chrome
 * closes a window whose last tab closes, and closing the profile's last
 * window unloads the profile, and Familiar with it. A window Familiar opened
 * for a session may close as usual while other windows stay open. Returns
 * the ids of the tabs it opened. Call it inside oneAtATime.
 */
async function keepLastWindow(chrome, ids) {
  const closing = new Set([].concat(ids).filter((id) => Number.isInteger(id)));
  if (!closing.size) return [];
  let seen;
  try {
    seen = await lookAtWindows(chrome, closing);
  } catch {
    return [];
  }
  if (seen.staying > 0 || !seen.emptied.length) return [];
  try {
    const fresh = await chrome.tabs.create({ windowId: seen.emptied[0], active: true });
    // A new tab opened next to grouped tabs can land in their group.
    if (fresh && grouped(fresh)) await chrome.tabs.ungroup([fresh.id]);
    return fresh ? [fresh.id] : [];
  } catch {
    return [];
  }
}

/** keepLastWindow on its own, in turn with every other close. */
export function keepWindowsOpen(chrome, ids) {
  return oneAtATime(() => keepLastWindow(chrome, ids));
}

async function closeNow(chrome, list) {
  await keepLastWindow(chrome, list);
  const inGroups = [];
  for (const id of list) {
    try {
      if (grouped(await chrome.tabs.get(id))) inGroups.push(id);
    } catch {
      // already gone
    }
  }
  if (inGroups.length) {
    try {
      await chrome.tabs.ungroup(inGroups);
    } catch {}
  }
  await chrome.tabs.remove(list);
  return list.length;
}

/**
 * Close tabs by id. Every Familiar close path goes through here: if the
 * profile's last window would close it first gets a plain new tab
 * (keepLastWindow), and grouped tabs are taken out of their group before
 * they close. Closes run one at a time. Returns how many were asked to close.
 */
export function closeTabs(chrome, ids) {
  const list = [].concat(ids).filter((id) => Number.isInteger(id));
  if (!list.length) return Promise.resolve(0);
  return oneAtATime(() => closeNow(chrome, list));
}

/**
 * Close a window Familiar opened for a run, taking its grouped tabs out of
 * their groups first. If no other window would stay open, only its tabs are
 * closed (a plain new tab keeps the window and the profile open).
 */
export function closeWindow(chrome, windowId) {
  return oneAtATime(async () => {
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ windowId });
    } catch {}
    let staying = 1;
    try {
      staying = (await lookAtWindows(chrome, new Set(tabs.map((t) => t.id)), windowId)).staying;
    } catch {}
    if (staying === 0) {
      if (tabs.length) await closeNow(chrome, tabs.map((t) => t.id));
      return;
    }
    const inGroups = tabs.filter(grouped).map((t) => t.id);
    if (inGroups.length) {
      try {
        await chrome.tabs.ungroup(inGroups);
      } catch {}
    }
    await chrome.windows.remove(windowId);
  });
}
