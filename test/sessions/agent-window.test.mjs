// Where agent tab groups open (session_window): by default in the window the
// person last used; set to "shared", in ONE agent window every session
// shares, reused while it exists (also after a worker restart) and opened,
// unfocused, only when none is left. The older session_new_window is still
// read when session_window was never set.
//
// Firefox (the shim marks chrome.debugger.firefox) ignores session_window:
// every group gets a window of its own, so its working tab can be the
// selected tab there without touching the person's windows (Firefox throttles
// tabs that are not selected).
import { ok, section, done } from "../_harness.mjs";
import { world, contextJson } from "./_setup.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import {
  AGENT_WINDOW_KEY,
  GROUP_WINDOWS_KEY,
  GROUP_WINDOW_TITLE,
  isGroupWindow,
  openAgentTab,
  selectNewTab,
  windowMode
} from "../../extension/familiar/agent-window.js";

const MINE = [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }];
const group = async (w, session) => contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, session)));
const windowOf = (w, ctx) => w.group(ctx.tabGroupId).windowId;

section("default: the current window");
{
  const w = world({ tabs: MINE });
  const a = await group(w, "A");
  const b = await group(w, "B");
  ok(w.calls("windows.create").length === 0, "no window is opened");
  ok(windowOf(w, a) === 1 && windowOf(w, b) === 1 && a.tabGroupId !== b.tabGroupId, "each session's own group, in the person's window");
  ok(w.calls("tabs.create").every((c) => c.args[0].active === false && c.args[0].windowId === 1), "background tabs, in the last focused window");
  ok(w.familiar.config().session_window === "current", "session_window reads current");
}

section("shared: one agent window for every session");
{
  const w = world({ tabs: MINE, config: { session_window: "shared" } });
  const a = await group(w, "A");
  const b = await group(w, "B");
  const c = await group(w, "C");
  ok(w.calls("windows.create").length === 1 && w.calls("windows.create")[0].args[0].focused === false, "one unfocused window for three sessions");
  const agentWin = windowOf(w, a);
  ok(agentWin !== 1 && windowOf(w, b) === agentWin && windowOf(w, c) === agentWin, "all three groups are in it");
  ok(new Set([a.tabGroupId, b.tabGroupId, c.tabGroupId]).size === 3, "each session keeps its own group");
  ok(a.availableTabs.length === 1 && b.availableTabs.length === 1, "the window's first blank tab is session A's tab, not a stray one");
  ok(w.chrome.storage.session._data[AGENT_WINDOW_KEY] === agentWin, "its id is kept in storage.session");
  ok(w.tab(1) && w.tab(1).windowId === 1, "the person's own window and tab are left alone");

  // A worker restart: a new worker with the same storage finds the window.
  const again = world({ tabs: MINE, config: { session_window: "shared" }, session: { [AGENT_WINDOW_KEY]: 777 } });
  again.chrome._state.windows.set(777, { id: 777, focused: false, state: "normal", type: "normal" });
  const d = await group(again, "D");
  ok(again.calls("windows.create").length === 0 && windowOf(again, d) === 777, "after a restart the remembered window is reused");

  // The remembered window was closed: a new one is opened.
  const gone = world({ tabs: MINE, config: { session_window: "shared" }, session: { [AGENT_WINDOW_KEY]: 778 } });
  const e = await group(gone, "E");
  ok(gone.calls("windows.create").length === 1 && windowOf(gone, e) !== 778 && gone.chrome.storage.session._data[AGENT_WINDOW_KEY] === windowOf(gone, e), "a remembered window that is gone is replaced, and the new id kept");
}

section("the older session_new_window");
ok(windowMode({ session_new_window: false }) === "current", "false: current window");
ok(windowMode({ session_new_window: true }) === "shared", "true: the shared agent window");
ok(windowMode({ session_new_window: true, session_window: "current" }) === "current", "session_window wins when both are set");
ok(windowMode({}) === "current" && windowMode({ session_window: "bogus" }) === "current", "unset or invalid: current");
{
  const w = world({ tabs: MINE, config: { session_new_window: false } });
  await group(w, "A");
  ok(w.calls("windows.create").length === 0, "a stored session_new_window false still means the current window");
}

section("Firefox: a window of its own for each group");
{
  for (const mode of ["current", "shared"]) {
    const w = world({ tabs: MINE, config: { session_window: mode } });
    w.chrome.debugger.firefox = true;
    w.chrome._state.windows.get(1).focused = true;
    const a = await group(w, "A");
    const b = await group(w, "B");
    const creates = w.calls("windows.create");
    ok(creates.length === 2, `${mode}: two sessions, two windows`);
    ok(creates.every((c) => c.args[0].url === "about:blank" && c.args[0].titlePreface === GROUP_WINDOW_TITLE), `${mode}: each opens on a blank page, titled as Familiar's`);
    const winA = windowOf(w, a);
    const winB = windowOf(w, b);
    ok(winA !== 1 && winB !== 1 && winA !== winB, `${mode}: neither group is in the person's window, and they do not share one`);
    ok(a.availableTabs.length === 1 && w.tab(a.availableTabs[0].tabId).windowId === winA, `${mode}: the window's own blank tab is the group's first tab`);
    ok(w.calls("tabs.create").length === 0, `${mode}: no tab is opened in any other window`);
    ok(
      JSON.stringify(w.chrome.storage.session._data[GROUP_WINDOWS_KEY]) === JSON.stringify([winA, winB]),
      `${mode}: both windows are remembered in storage.session`
    );
    ok(w.chrome.storage.session._data[AGENT_WINDOW_KEY] === undefined, `${mode}: the shared agent window is not used`);
    const refocus = w.calls("windows.update").filter((c) => c.args[0] === 1 && c.args[1].focused === true);
    ok(refocus.length === 2, `${mode}: the person's window gets focus back after each window opens`);
    ok(w.tab(1).windowId === 1 && w.calls("tabs.update").every((c) => c.args[0] !== 1), `${mode}: the person's tab is not touched`);
  }
}

section("Firefox: later tabs of a group go into its window, selected");
{
  const w = world({ tabs: MINE });
  w.chrome.debugger.firefox = true;
  const a = await group(w, "A");
  const winA = windowOf(w, a);
  const made = w.text(await w.callAs("tabs_create_mcp", {}, "A"));
  const id = Number(/Tab ID: (\d+)/.exec(made)[1]);
  const call = w.calls("tabs.create").at(-1).args[0];
  ok(call.windowId === winA && call.active === true, "the new tab opens in the group's window as its selected tab");
  ok(w.tab(id).groupId === a.tabGroupId, "and joins the group");
  ok(w.calls("windows.create").length === 1, "no further window is opened");
}

section("Firefox: closing a group's last tab closes only its own window");
{
  const w = world({ tabs: MINE });
  w.chrome.debugger.firefox = true;
  const a = await group(w, "A");
  const b = await group(w, "B");
  const winA = windowOf(w, a);
  const winB = windowOf(w, b);
  const last = a.availableTabs[0].tabId;
  const text = w.text(await w.callAs("tabs_close_mcp", { tabId: last }, "A"));
  ok(/Closed 1 tab/.test(text), "the tab closes");
  ok(!w.chrome._state.windows.has(winA), "its window closes with it");
  ok(w.chrome._state.windows.has(1) && w.tab(1) && w.tab(1).windowId === 1, "the person's window and tab stay");
  ok(w.chrome._state.windows.has(winB) && w.group(b.tabGroupId), "another session's window and group stay");
  ok(w.calls("windows.remove").length === 0, "no window is closed outright");
  ok(w.calls("tabs.remove").every((c) => [].concat(c.args[0]).every((id) => id === last)), "no other tab is closed");
}

section("openAgentTab: the Chromium path is unchanged");
{
  const chrome = mockChrome({ tabs: MINE });
  const { tab, windowId } = await openAgentTab(chrome, "current");
  ok(windowId === 1 && tab.windowId === 1, "Chromium, current: a tab in the last focused window");
  ok(chrome._names().join(",") === "windows.getLastFocused,tabs.create", "and nothing else: no window, no storage, no focus change");
  ok(chrome.storage.session._data[GROUP_WINDOWS_KEY] === undefined, "no group window is remembered");
  ok((await selectNewTab(chrome, 1)) === false, "new tabs stay in the background");

  const shared = mockChrome({ tabs: MINE });
  await openAgentTab(shared, "shared");
  await openAgentTab(shared, "shared");
  ok(shared._calls.filter((c) => c.name === "windows.create").length === 1, "Chromium, shared: one window for every group, as before");
  ok(shared.storage.session._data[GROUP_WINDOWS_KEY] === undefined, "and not remembered as a group window");
}

section("openAgentTab: Firefox, the person in another program");
{
  const chrome = mockChrome({ tabs: MINE });
  chrome.debugger.firefox = true;
  const { tab, windowId } = await openAgentTab(chrome, "current");
  ok(windowId !== 1 && tab.windowId === windowId, "a window of its own");
  ok(await isGroupWindow(chrome, windowId), "remembered as a group window");
  ok(!(await isGroupWindow(chrome, 1)), "the person's window is not one");
  ok(chrome._calls.filter((c) => c.name === "windows.update").length === 0, "no Firefox window had focus, so none is focused afterwards");
  ok(await selectNewTab(chrome, windowId), "a further tab there is selected");
  ok(!(await selectNewTab(chrome, 1)), "one in the person's window is not");
}

section("Firefox: group windows are remembered across a worker restart");
{
  const chrome = mockChrome({ tabs: MINE, session: { [GROUP_WINDOWS_KEY]: [42] } });
  chrome.debugger.firefox = true;
  ok(await isGroupWindow(chrome, 42), "a window from before the restart is still known");
}

done();
