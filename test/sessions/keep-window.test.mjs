// No Familiar close path leaves the profile without a browser window: Chrome
// closes a window whose last tab closes, and closing a profile's last window
// unloads the profile and Familiar with it. Only when a close would empty
// the last normal window is one plain new tab (outside any group) opened in
// it first; a window of an agent's own closes as usual while others stay.
// Checked for the helper and for every path that closes tabs:
// tabs_close_mcp, session end (close), Tidy of ended and leftover groups,
// ended-group expiry, and a shortcut run's window.
import { ok, section, done } from "../_harness.mjs";
import { world, contextJson } from "./_setup.mjs";
import { closeTabs, closeWindow } from "../../extension/familiar/close-tabs.js";
import { mockChrome } from "../_mock-chrome.mjs";

const tabsIn = (chrome, windowId) => Array.from(chrome._state.tabs.values()).filter((t) => t.windowId === windowId);
const plainNewTab = (chrome, windowId) => tabsIn(chrome, windowId).some((t) => t.groupId === -1 && t.active && !t.url.startsWith("http"));
const opened = (chrome) => chrome._calls.filter((x) => x.name === "tabs.create");
/** The new tab was opened before anything was removed. */
function createdBeforeRemove(chrome, windowId) {
  const c = chrome._calls.findIndex((x) => x.name === "tabs.create" && x.args[0].windowId === windowId);
  const r = chrome._calls.findIndex((x) => x.name === "tabs.remove");
  return c >= 0 && (r === -1 || c < r);
}

section("the helper");
{
  // Window 1 holds only group tabs; window 2 also holds a tab of the person's.
  const chrome = mockChrome({
    tabs: [
      { id: 1, windowId: 1, groupId: 10, url: "about:blank" },
      { id: 2, windowId: 1, groupId: 10, url: "http://127.0.0.1:9/" },
      { id: 3, windowId: 2, groupId: 20, url: "about:blank" },
      { id: 4, windowId: 2, groupId: -1, url: "https://mine.test/" }
    ],
    groups: [{ id: 10, windowId: 1 }, { id: 20, windowId: 2 }]
  });
  await closeTabs(chrome, [1, 2, 3]);
  ok(tabsIn(chrome, 1).length === 0 && opened(chrome).length === 0, "two windows, one emptied: it closes as usual, nothing is opened");
  ok(tabsIn(chrome, 2).length === 1 && tabsIn(chrome, 2)[0].id === 4, "the other window keeps the person's tab");
}
{
  // A profile with exactly one window, holding only one group.
  const chrome = mockChrome({ tabs: [{ id: 1, windowId: 5, groupId: 10 }, { id: 2, windowId: 5, groupId: 10 }], groups: [{ id: 10, windowId: 5 }] });
  await closeTabs(chrome, [1, 2]);
  ok(tabsIn(chrome, 5).length === 1 && plainNewTab(chrome, 5) && createdBeforeRemove(chrome, 5), "the only window of the profile stays open with a new tab, opened first");
}
{
  // Two windows, both emptied by one close: exactly one keeps a tab.
  const chrome = mockChrome({ tabs: [{ id: 1, windowId: 1, groupId: 10 }, { id: 2, windowId: 2, groupId: 20 }], groups: [{ id: 10, windowId: 1 }, { id: 20, windowId: 2 }] });
  await closeTabs(chrome, [1, 2]);
  ok(opened(chrome).length === 1 && tabsIn(chrome, 1).length + tabsIn(chrome, 2).length === 1, "every window emptied at once: one keeps a new tab");
}
{
  // closeWindow: the profile's only window keeps a new tab; with another window it closes.
  const one = mockChrome({ tabs: [{ id: 1, windowId: 7, groupId: 10 }], groups: [{ id: 10, windowId: 7 }] });
  await closeWindow(one, 7);
  ok(!one._calls.some((x) => x.name === "windows.remove") && tabsIn(one, 7).length === 1 && plainNewTab(one, 7), "the only window is not closed; its tabs are, a new tab keeps it");
  const two = mockChrome({ tabs: [{ id: 1, windowId: 7, groupId: 10 }, { id: 2, windowId: 8, groupId: -1 }], groups: [{ id: 10, windowId: 7 }] });
  await closeWindow(two, 7);
  ok(two._calls.some((x) => x.name === "windows.remove" && x.args[0] === 7), "with another window open, a run's own window is closed");
}

section("closes at the same moment");
{
  // The profile's last two windows, each emptied by its own close, both
  // started before either finished. Looked at together, each close would
  // count the other window as the one that stays, and the profile would be
  // left with no window. One at a time, the second close keeps its window.
  const chrome = mockChrome({ tabs: [{ id: 1, windowId: 1, groupId: 10 }, { id: 2, windowId: 2, groupId: 20 }], groups: [{ id: 10, windowId: 1 }, { id: 20, windowId: 2 }] });
  await Promise.all([closeTabs(chrome, [1]), closeTabs(chrome, [2])]);
  ok(chrome._state.windows.size === 1 && opened(chrome).length === 1, `one window left, with one new tab (${chrome._state.windows.size} window(s), ${opened(chrome).length} opened)`);
}
{
  // The person's window plus nine agent windows, all emptied at once: the
  // count goes back to where it started and no new tab is opened anywhere.
  const tabs = [{ id: 900, windowId: 99, groupId: -1, url: "about:blank", active: true }];
  for (let i = 1; i <= 9; i++) tabs.push({ id: i, windowId: i, groupId: 10 + i }, { id: 100 + i, windowId: i, groupId: 10 + i });
  const chrome = mockChrome({ tabs, groups: Array.from({ length: 9 }, (_, i) => ({ id: 11 + i, windowId: i + 1 })) });
  await Promise.all(Array.from({ length: 9 }, (_, i) => closeTabs(chrome, [i + 1, 101 + i])));
  ok(chrome._state.windows.size === 1 && chrome._state.windows.has(99) && opened(chrome).length === 0, `nine agent windows closed, only the person's is left (${chrome._state.windows.size} window(s), ${opened(chrome).length} opened)`);
}

section("windows that are not normal browser windows");
{
  // A popup or app window of the person's keeps the profile loaded as well.
  const chrome = mockChrome({ tabs: [{ id: 1, windowId: 1, groupId: 10 }, { id: 2, windowId: 2, url: "https://app.test/" }], groups: [{ id: 10, windowId: 1 }] });
  chrome._state.windows.get(2).type = "app";
  await closeTabs(chrome, [1]);
  ok(opened(chrome).length === 0 && !chrome._state.windows.has(1), "with an app window open, the agent's window closes as usual");
}
{
  // Familiar's own prompt or run popup closes by itself: it does not count.
  const chrome = mockChrome({ tabs: [{ id: 1, windowId: 1, groupId: 10 }, { id: 2, windowId: 2, url: "chrome-extension://familiar-test/settings/sessions.html" }], groups: [{ id: 10, windowId: 1 }] });
  chrome._state.windows.get(2).type = "popup";
  chrome.runtime.getURL = (p = "") => "chrome-extension://familiar-test/" + p;
  await closeTabs(chrome, [1]);
  ok(opened(chrome).length === 1 && plainNewTab(chrome, 1), "with only Familiar's own popup left, the last browser window keeps a new tab");
}
{
  // A devtools window never counts.
  const chrome = mockChrome({ tabs: [{ id: 1, windowId: 1, groupId: 10 }, { id: 2, windowId: 2, url: "devtools://devtools/x" }], groups: [{ id: 10, windowId: 1 }] });
  chrome._state.windows.get(2).type = "devtools";
  await closeTabs(chrome, [1]);
  ok(opened(chrome).length === 1, "a devtools window does not keep the profile open");
}

/**
 * A sessions world where session A's group is alone in its window. With
 * other: true the person also has a window of their own.
 */
async function agentWindow({ other = false, config = {} } = {}) {
  const tabs = other ? [{ id: 900, windowId: 99, url: "https://mine.test/", groupId: -1, active: true }] : [];
  const w = world({ config: { session_new_window: true, session_cleanup_grace_s: 0, ...config }, tabs });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A")));
  const id = ctx.availableTabs[0].tabId;
  const windowId = w.tab(id).windowId;
  w.tab(id).active = false; // the person is not looking at it
  return { w, id, windowId };
}

const paths = [
  ["tabs_close_mcp of a session's last tab", {}, async ({ w, id }) => w.callAs("tabs_close_mcp", { tabId: id }, "A")],
  ["session end with session_tab_cleanup close", { session_tab_cleanup: "close" }, async ({ w }) => {
    w.host({ type: "client_gone", clientId: "1", session: "A" });
    await w.clock.advance(50);
  }],
  ["Tidy of an ended group", {}, async ({ w }) => {
    w.host({ type: "client_gone", clientId: "1", session: "A" });
    await w.clock.advance(50);
    await w.s.onPageMessage({ familiar: "sessions:tidy" });
  }],
  ["expiry of an ended group (ended_group_ttl_min)", {}, async ({ w }) => {
    w.host({ type: "client_gone", clientId: "1", session: "A" });
    await w.clock.advance(61 * 60000);
    await w.mgr.expireEnded();
  }]
];

for (const [title, config, close] of paths) {
  section(title);
  {
    const s = await agentWindow({ other: true, config });
    s.w.chrome._reset();
    await close(s);
    ok(!s.w.tab(s.id) && tabsIn(s.w.chrome, s.windowId).length === 0 && opened(s.w.chrome).length === 0, "with a window of the person's open, the agent's window closes as usual");
    ok(s.w.tab(900), "the person's window is untouched");
  }
  {
    const s = await agentWindow({ other: false, config });
    s.w.chrome._reset();
    await close(s);
    ok(!s.w.tab(s.id) && tabsIn(s.w.chrome, s.windowId).length === 1 && plainNewTab(s.w.chrome, s.windowId) && createdBeforeRemove(s.w.chrome, s.windowId), "as the profile's last window it keeps a new tab");
  }
}

section("Tidy of a leftover group in the last window");
{
  const w = world({ tabs: [{ id: 21, windowId: 3, url: "about:blank", groupId: 20 }, { id: 22, windowId: 3, url: "http://localhost:5000/", groupId: 20 }], groups: [{ id: 20, title: "MCP: old-bench (ended)", windowId: 3 }] });
  await w.s.onPageMessage({ familiar: "sessions:tidy" });
  ok(!w.tab(21) && !w.tab(22) && tabsIn(w.chrome, 3).length === 1 && plainNewTab(w.chrome, 3), "both leftover tabs closed, the last window keeps a new tab");
}

done();
