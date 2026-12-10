// window_map and os_input_target (sessions/window-map.js): what Familiar for
// Mac matches browser windows by, scoped to the caller; and computer's input
// "os" refused inside the browser.
import { ok, section, done } from "../_harness.mjs";
import { world, contextJson } from "./_setup.mjs";
import { permWorld } from "../permissions/_world.mjs";

const json = (w, r) => {
  try {
    return JSON.parse(w.text(r));
  } catch {
    return null;
  }
};

/** Two windows: window 1 holds a session's group and the person's own tab group; window 2 a lone tab. */
function twoWindows() {
  const w = world({
    tabs: [
      { id: 5, windowId: 1, url: "https://a.test/", title: "A page", groupId: 10, active: true, index: 0 },
      { id: 6, windowId: 1, url: "https://b.test/", title: "B page", groupId: 10, active: false, index: 1 },
      { id: 7, windowId: 1, url: "https://mine.test/", title: "Mine", groupId: 20, active: false, index: 2 },
      { id: 8, windowId: 2, url: "https://other.test/", title: "Other", groupId: -1, active: true, index: 0 }
    ],
    groups: [
      { id: 10, title: "Familiar: pi", windowId: 1 },
      { id: 20, title: "Holiday plans", windowId: 1 }
    ]
  });
  const wins = w.chrome._state.windows;
  Object.assign(wins.get(1), { left: 0, top: 25, width: 1440, height: 875, focused: true });
  Object.assign(wins.get(2), { left: 200, top: 100, width: 800, height: 600 });
  w.chrome.tabs.getZoom = async (tabId) => (tabId === 5 ? 1.25 : 1);
  return w;
}

section("window_map without a tabId is for Familiar for Mac only");
{
  const w = twoWindows();
  const r = await w.callAs("window_map", {}, "S1");
  ok(/^Error \[not_supported\]: window_map without a tabId is for Familiar for Mac/.test(w.text(r)), `an ordinary MCP caller is refused (${w.text(r).split("\n")[0]})`);
  ok(r.isError === true, "isError");
}

section("window_map for Familiar for Mac: every window, bounds, active tab, Familiar's tabs");
{
  const w = twoWindows();
  // The session claims its group with a first call (as a real session does).
  await w.callAs("tabs_context_mcp", {}, "S1", "pi");
  const r = await w.callAs("window_map", {}, "S1", null, { client: "familiar-mac" });
  const j = json(w, r);
  ok(j && Array.isArray(j.windows) && j.windows.length === 2, `two windows (${w.text(r).slice(0, 120)})`);
  ok(j.browser && j.browser.name === "Chrome" && j.browser.extensionVersion === "0.0.0-test", "the browser is named");
  ok(j.session === "S1", "the caller's session is echoed");
  const w1 = j.windows.find((x) => x.windowId === 1);
  const w2 = j.windows.find((x) => x.windowId === 2);
  ok(w1.bounds.left === 0 && w1.bounds.top === 25 && w1.bounds.width === 1440 && w1.bounds.height === 875, "bounds in screen points");
  ok(w1.focused === true && w2.focused === false, "focused");
  ok(w1.title === "A page" && w1.url === "https://a.test/", "title and URL of the tab the window shows");
  ok(w1.activeTab.tabId === 5 && w1.activeTab.familiar === true && w1.activeTab.inSession === true && w1.activeTab.group === "Familiar: pi", "the active tab is marked as this session's Familiar tab, with its group title");
  ok(w1.familiarTabs.map((t) => t.tabId).join(",") === "5,6", "Familiar's tabs of the window, and not the person's own group");
  ok(!JSON.stringify(j).includes("Holiday plans"), "the person's own group title is not passed on");
  ok(w2.activeTab.tabId === 8 && w2.activeTab.familiar === false && w2.activeTab.group === null && w2.familiarTabs.length === 0, "a window without Familiar tabs");

  const other = await w.callAs("window_map", {}, "S2", null, { client: "familiar-mac" });
  const jo = json(w, other);
  const o1 = jo.windows.find((x) => x.windowId === 1);
  ok(o1.activeTab.familiar === true && o1.activeTab.inSession === false && o1.activeTab.session === "S1", "for another session the same tab is Familiar's but not its own");
}

section("window_map { tabId }: one window, with the tab's zoom, only for the caller's tabs");
{
  const w = twoWindows();
  await w.callAs("tabs_context_mcp", {}, "S1", "pi");
  const r = await w.callAs("window_map", { tabId: 5 }, "S1");
  const j = json(w, r);
  ok(j && j.window && j.window.windowId === 1 && j.tab.tabId === 5 && j.tab.zoom === 1.25, `the tab's window and zoom (${w.text(r).slice(0, 160)})`);
  ok(j.tab.inSession === true && j.tab.active === true, "the tab is the caller's and on screen");
  const outside = await w.callAs("window_map", { tabId: 8 }, "S1");
  ok(/^Tab 8 is not in the MCP group/.test(w.text(outside)), "a tab outside every group is refused by the sessions gate");
  const theirs = await w.callAs("window_map", { tabId: 5 }, "S2");
  ok(/^Error \[tab_not_in_session\]/.test(w.text(theirs)), "another live session's tab is refused");
}

section("os_input_target: the shown tab only, unless need_visible is false");
{
  const w = twoWindows();
  await w.callAs("tabs_context_mcp", {}, "S1", "pi");
  const r = await w.callAs("os_input_target", { tabId: 5, action: "left_click", coordinate: [10, 20] }, "S1");
  const j = json(w, r);
  ok(j && j.tab.tabId === 5 && j.window.bounds.width === 1440 && j.browser.name === "Chrome", "facts for the shown tab");
  const ui = await w.callAs("os_input_target", { tabId: 6, action: "screenshot", need_visible: false }, "S1");
  ok(json(w, ui) && json(w, ui).tab.tabId === 6 && json(w, ui).tab.active === false && w.tab(6).active === false, "need_visible false (browser_ui) accepts a background tab and leaves it there");
  // browser_ui acts on the whole window: the tab in front must be this
  // session's, and no Familiar page may be open in that window.
  w.tab(5).active = false;
  w.tab(7).active = true;
  let refusedUi = await w.callAs("os_input_target", { tabId: 6, action: "left_click", need_visible: false }, "S1");
  ok(/^Error \[tab_not_shown\]: browser_ui reads and presses the whole browser window/.test(w.text(refusedUi)) && w.tab(7).active === true, "need_visible false while the person's tab is in front: refused, the person's tab left in front");
  refusedUi = await w.callAs("os_input_target", { tabId: 6, action: "screenshot", need_visible: false }, "S1", "pi", { bypass: true });
  ok(/^Error \[tab_not_shown\]/.test(w.text(refusedUi)), "a bypass flag the person never allowed changes nothing");
  w.familiar.setOverride("bypassFlagAllowed", () => true);
  const bypassUi = await w.callAs("os_input_target", { tabId: 6, action: "screenshot", need_visible: false }, "S1", "pi", { bypass: true });
  ok(json(w, bypassUi) && json(w, bypassUi).tab.tabId === 6, "a bypass session may (any tab is its tab)");
  w.familiar.setOverride("bypassFlagAllowed", () => false);
  w.tab(7).active = false;
  w.tab(5).active = true;
  const ownUrl = w.chrome.runtime.getURL("settings/permissions.html");
  w.chrome._state.tabs.set(30, { id: 30, windowId: 1, url: ownUrl, title: "Familiar: permissions and safety", groupId: -1, active: false, index: 3 });
  refusedUi = await w.callAs("os_input_target", { tabId: 6, action: "left_click", need_visible: false }, "S1");
  ok(/^Error \[not_supported\]: The window holding tab 6 has one of Familiar's own pages open/.test(w.text(refusedUi)), `a Familiar page open in the window: refused (${w.text(refusedUi).split("\n")[0]})`);
  w.familiar.setOverride("bypassFlagAllowed", () => true);
  refusedUi = await w.callAs("os_input_target", { tabId: 6, action: "left_click", need_visible: false }, "S1", "pi", { bypass: true });
  ok(/^Error \[not_supported\]/.test(w.text(refusedUi)), "in bypass too");
  w.familiar.setOverride("bypassFlagAllowed", () => false);
  w.chrome._state.tabs.delete(30);
  const behind = await w.callAs("os_input_target", { tabId: 6, action: "left_click", coordinate: [10, 20] }, "S1");
  ok(json(w, behind) && json(w, behind).tab.tabId === 6 && json(w, behind).tab.active === true && w.tab(6).active === true, "a tab behind the group's own tab is made the selected tab first, as for the browser's own input");
  ok(behind.content.length === 2 && /^\(Tab 6 was in the background; Familiar made it the selected tab of its window first, without raising the window\.\)$/.test(behind.content[1].text), "and a second block says so, after the JSON");
  // The person's own tab is the one showing: never hidden for real OS input.
  w.tab(5).active = false;
  w.tab(6).active = false;
  w.tab(7).active = true;
  const hidden = await w.callAs("os_input_target", { tabId: 6, action: "left_click", coordinate: [10, 20] }, "S1");
  ok(/^Error \[tab_not_shown\]: Tab 6 is not the tab its window shows/.test(w.text(hidden)) && /set_tab_focus with tabId 6/.test(w.text(hidden)), "behind the person's tab: refused with set_tab_focus as the next step");
  ok(w.tab(7).active === true && w.tab(6).active === false, "and the person's tab stays in front");
  w.tab(7).active = false;
  w.tab(5).active = true;
  w.chrome._state.windows.get(1).state = "minimized";
  const mini = await w.callAs("os_input_target", { tabId: 5, action: "left_click", coordinate: [1, 1] }, "S1");
  ok(/^Error \[tab_not_shown\]: The window holding tab 5 is minimized/.test(w.text(mini)), "a minimized window is refused");
  const none = await w.callAs("os_input_target", { action: "key", text: "a" }, "S1");
  ok(/^Error \[invalid_args\]: os_input_target needs a tabId/.test(w.text(none)), "no tabId: invalid_args");
}

section("computer input inside the browser");
{
  const w = twoWindows();
  await w.callAs("tabs_context_mcp", {}, "S1", "pi");
  const os = await w.callAs("computer", { action: "left_click", coordinate: [1, 1], tabId: 5, input: "os" }, "S1");
  ok(/^Error \[not_supported\]: computer with input "os" works only as a direct call/.test(w.text(os)), "input os is refused inside the browser (browser_batch, shortcuts)");
  ok(!w.log.tools.some((t) => t.tool === "computer"), "and the built-in input never ran");
  const plain = await w.callAs("computer", { action: "left_click", coordinate: [1, 1], tabId: 5, input: "browser" }, "S1");
  ok(w.text(plain) === "left_click ok", "input browser runs the built-in");
  const seen = w.log.tools.filter((t) => t.tool === "computer").pop();
  ok(seen && !Object.hasOwn(seen.args, "input"), "without the input key");
  const bad = await w.callAs("computer", { action: "left_click", coordinate: [1, 1], tabId: 5, input: "mouse" }, "S1");
  ok(/^Error \[invalid_args\]: input must be "browser" or "os"/.test(w.text(bad)), "any other input is invalid_args");
}

section("os_input_target is checked by the permissions gate as the computer call it stands for");
{
  const reached = [];
  const w = permWorld({
    config: { permission_mode: "ask" },
    builtins: {
      os_input_target: async (a) => {
        reached.push(a);
        return w.familiar.text(JSON.stringify({ reached: true }));
      }
    }
  });
  const r = await w.call("os_input_target", { tabId: 1, action: "left_click", coordinate: [5, 6] }, w.meta());
  ok(/^Error \[permission_required\]: Waiting for the user to approve left click on a\.test/.test(w.text(r)), `a click needs the same approval (${w.text(r).split("\n")[0]})`);
  ok(reached.length === 0, "and the facts are not handed out before it");
  const p = w.parts.prompts.list()[0];
  ok(p && p.host === "a.test" && /At \(5, 6\)/.test(p.detail || ""), "the prompt names the site and the point");
}
{
  const reached = [];
  const w = permWorld({
    config: { permission_mode: "ask" },
    builtins: {
      os_input_target: async (a) => {
        reached.push(a);
        return w.familiar.text(JSON.stringify({ reached: true }));
      }
    }
  });
  const typed = await w.call("os_input_target", { tabId: 1, action: "type", text: "hello" }, w.meta());
  ok(/^Error \[permission_required\]: Waiting for the user to approve typing on a\.test/.test(w.text(typed)) && reached.length === 0, `real OS typing needs the approval typing needs (${w.text(typed).split("\n")[0]})`);
  const tp = w.parts.prompts.list()[0];
  ok(tp && tp.tool === "computer" && /Types 5 character/.test(tp.detail || ""), "its prompt is the computer type prompt, with how much it types");
}

done();
