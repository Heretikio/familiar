// Per-session tab groups: creation, titles, storage across a worker restart,
// shared mode, the isInGroup and adoptTab overrides, claiming unowned groups,
// and core.tabGroupId following the latest caller.
import { ok, section, done } from "../_harness.mjs";
import { world, contextJson, flush } from "./_setup.mjs";
import { titleFor, isMcpTitle, STORAGE_KEY } from "../../extension/familiar/sessions/groups.js";

section("titles (pure)");
ok(titleFor(null, []) === "Familiar", "unnamed and alone: Familiar");
ok(titleFor(null, ["Familiar"]) === "Familiar 2", "unnamed with another: Familiar 2");
ok(titleFor(null, ["Familiar", "Familiar 2"]) === "Familiar 3", "next free number");
ok(titleFor("pi", ["Familiar"]) === "Familiar: pi", "named: Familiar: <name>");
ok(titleFor('a\n"b"', []) === "Familiar: a 'b'", "names are made one line");
ok(isMcpTitle("Familiar") && isMcpTitle("Familiar: x") && isMcpTitle("Familiar 3") && isMcpTitle("Familiar: pi (ended)"), "our titles");
ok(!isMcpTitle("MCPX") && !isMcpTitle("Shopping") && !isMcpTitle("") && !isMcpTitle(null), "not our titles");
ok(isMcpTitle("MCP") && isMcpTitle("MCP: pi (ended)") && isMcpTitle("MCP 2"), "groups titled by a build from before the rename are still ours");
ok(!isMcpTitle("Familiar notes") && !isMcpTitle("MCP servers") && !isMcpTitle("BYPASS Familiar: x"), "the person's own groups (and bypass groups) are not");

section("two live sessions get two groups");
{
  const w = world({ tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }] });
  const a = await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "sess-A");
  const b = await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "sess-B", "research");
  const ja = contextJson(w.text(a));
  const jb = contextJson(w.text(b));
  ok(ja && jb && ja.tabGroupId !== jb.tabGroupId, `different groups (${ja && ja.tabGroupId}, ${jb && jb.tabGroupId})`);
  ok(w.group(ja.tabGroupId).title === "Familiar" && w.group(ja.tabGroupId).color === "blue", "first unnamed session: MCP, blue");
  ok(w.group(jb.tabGroupId).title === "Familiar: research", "named session: Familiar: research");
  const c = await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "sess-C");
  ok(w.group(contextJson(w.text(c)).tabGroupId).title === "Familiar 2", "another unnamed session: Familiar 2");
  ok(ja.availableTabs.length === 1 && jb.availableTabs.length === 1, "each sees only its own tab");
  ok(w.calls("windows.create").every((x) => x.args[0].focused === false), "groups are made in unfocused windows");

  section("isInGroup override");
  ok((await w.core.isInGroup(ja.availableTabs[0].tabId)) === true, "a session tab is in a managed group");
  ok((await w.core.isInGroup(1)) === false, "the person's own tab is not");
  ok((await w.core.isInGroup(424242)) === false, "a missing tab is not");

  section("core.tabGroupId follows the latest caller");
  await w.callAs("get_config", {}, "sess-A");
  ok(w.core.tabGroupId === ja.tabGroupId, "after A's call: A's group");
  await w.callAs("get_config", {}, "sess-B");
  ok(w.core.tabGroupId === jb.tabGroupId, "after B's call: B's group");
  ok(w.core.tabGroupTabs.has(jb.availableTabs[0].tabId), "tabGroupTabs holds B's tabs");

  section("state survives a worker restart");
  await flush();
  const stored = w.chrome.storage.session._data[STORAGE_KEY];
  ok(stored && stored.records.length >= 3, "records are mirrored to storage.session");
  const w2 = world({
    tabs: Array.from(w.chrome._state.tabs.values()),
    groups: Array.from(w.chrome._state.groups.values()),
    session: JSON.parse(JSON.stringify(w.chrome.storage.session._data))
  });
  await w2.mgr.ready;
  const a2 = contextJson(w2.text(await w2.callAs("tabs_context_mcp", {}, "sess-A")));
  ok(a2 && a2.tabGroupId === ja.tabGroupId, "A finds its group after the restart");
  const cross = await w2.callAs("computer", { action: "screenshot", tabId: jb.availableTabs[0].tabId }, "sess-A");
  ok(/tab_not_in_session/.test(w2.text(cross)), "isolation still holds after the restart");
}

section("a stored group that disappeared is dropped on load");
{
  const w = world({
    session: { [STORAGE_KEY]: { version: 1, records: [{ session: "old", name: null, source: "mcp", groupId: 77, extraGroups: [], adoptedTabs: [], ended: false, createdAt: 1, lastActiveAt: 1 }] } }
  });
  await w.mgr.ready;
  ok(w.mgr.records.get("old").groupId === null, "groupId 77 no longer exists, so the record forgets it");
}

section("a group left in the working colour by an evicted worker is put back to blue");
{
  const w = world({
    tabs: [{ id: 5, windowId: 1, url: "https://a.test/", groupId: 10 }],
    groups: [{ id: 10, title: "Familiar", color: "yellow", windowId: 1 }],
    session: { [STORAGE_KEY]: { version: 1, records: [{ session: "busy", name: null, source: "mcp", groupId: 10, extraGroups: [], adoptedTabs: [], ended: false, createdAt: 1, lastActiveAt: 1 }] } }
  });
  await w.mgr.ready;
  ok(w.group(10).color === "blue", "yellow is reset when the records are loaded");
}

section("shared mode: one group for everyone");
{
  const w = world({ config: { session_isolation: "shared" } });
  const a = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "sess-A")));
  const b = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "sess-B", "x")));
  ok(a.tabGroupId === b.tabGroupId, "same group");
  ok(w.group(a.tabGroupId).title === "Familiar", "titled Familiar");
  ok(w.calls("windows.create").length === 0, "no window was made: both groups' tabs are in the current window (the default)");
}

section("a session without a group claims an unowned MCP group");
{
  const w = world({
    tabs: [{ id: 5, windowId: 1, url: "https://left.test/", title: "Left over", groupId: 10 }],
    groups: [{ id: 10, title: "Familiar: old (ended)", color: "grey", collapsed: true, windowId: 1 }]
  });
  const r = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "fresh")));
  ok(r && r.tabGroupId === 10, "claimed group 10");
  ok(w.calls("windows.create").length === 0, "no new window");
  ok(w.group(10).title === "Familiar" && w.group(10).color === "blue" && w.group(10).collapsed === false, "title, colour and expansion restored");
  const other = await w.callAs("tabs_context_mcp", {}, "second");
  ok(/No MCP tab group exists/.test(w.text(other)), "a second live session does not get the claimed group");
}

section("the most recently used unowned group wins");
{
  const w = world({
    tabs: [
      { id: 5, windowId: 1, url: "https://a.test/", groupId: 10 },
      { id: 6, windowId: 1, url: "https://b.test/", groupId: 11 }
    ],
    groups: [
      { id: 10, title: "Familiar", windowId: 1 },
      { id: 11, title: "Familiar 2", windowId: 1 }
    ],
    session: {
      [STORAGE_KEY]: {
        version: 1,
        records: [
          { session: "x", source: "mcp", groupId: 10, extraGroups: [], adoptedTabs: [], ended: true, createdAt: 1, lastActiveAt: 100 },
          { session: "y", source: "mcp", groupId: 11, extraGroups: [], adoptedTabs: [], ended: true, createdAt: 1, lastActiveAt: 900 }
        ]
      }
    }
  });
  const r = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "new")));
  ok(r && r.tabGroupId === 11, `group of the most recent ended session (${r && r.tabGroupId})`);
  ok(!w.mgr.records.get("y") || w.mgr.records.get("y").groupId !== 11, "the ended record no longer holds it");
}

section("adoptTab");
{
  const w = world({ tabs: [{ id: 3, windowId: 2, url: "https://page.test/", groupId: -1, active: true }] });
  const adopt = w.familiar.getOverride("adoptTab");
  const res = await adopt(3, w.as("panel:2", "Chat", { source: "panel" }));
  ok(res && typeof res.groupId === "number" && w.tab(3).groupId === res.groupId, "the tab is put into a group of the panel session");
  ok(w.group(res.groupId).windowId === 2 && w.group(res.groupId).title === "Familiar: Chat", "group made in the tab's window, titled for the session");
  ok(w.mgr.records.get("panel:2").adoptedTabs.includes(3), "the tab is marked adopted");
  ok(w.calls("tabs.update").length === 0 && w.calls("windows.update").length === 0, "nothing was focused");
  const own = { id: 4, windowId: 2, url: "chrome-extension://familiar-test-extension-id/settings/sessions.html", groupId: -1 };
  w.chrome._state.tabs.set(4, own);
  let refused = null;
  try {
    await adopt(4, w.as("panel:2", "Chat", { source: "panel" }));
  } catch (e) {
    refused = e.message;
  }
  ok(/protect_own_pages/.test(refused || ""), "the extension's own page cannot be adopted");
}

section("shared mode never takes the side panel's group, or a live schedule's");
{
  const w = world({
    config: { session_isolation: "shared" },
    tabs: [{ id: 3, windowId: 2, url: "https://page.test/", groupId: -1, active: true }]
  });
  w.familiar.emit("session:joined", { session: "panel:2", sessionName: "Chat", source: "panel" });
  const handed = await w.familiar.getOverride("adoptTab")(3, w.as("panel:2", "Chat", { source: "panel" }));
  const panelGroup = handed.groupId;
  ok(w.group(panelGroup).title === "Familiar: Chat", "the panel's group is titled for it");
  w.familiar.emit("session:joined", { session: "schedule:sc_1", sessionName: "/daily", source: "schedule" });
  const sched = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "schedule:sc_1", "/daily", { source: "schedule" })));
  ok(sched.tabGroupId !== panelGroup, "a schedule run gets its own group, not the panel's");
  const a = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "sess-A")));
  ok(a.tabGroupId !== panelGroup && a.tabGroupId !== sched.tabGroupId, `the shared group is a new one (${a.tabGroupId} vs panel ${panelGroup}, schedule ${sched.tabGroupId})`);
  ok(!a.availableTabs.some((t) => t.tabId === 3), "the panel's handed-over tab is not listed to the agent");
  ok(w.group(panelGroup).title === "Familiar: Chat", "the panel's group keeps its title");
  const b = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "sess-B")));
  ok(b.tabGroupId === a.tabGroupId, "a second agent shares the agents' group");
  const nav = await w.callAs("navigate", { tabId: 3, url: "https://example.com/" }, "sess-A");
  ok(/not in the MCP group|another session|belongs to/i.test(w.text(nav)) && w.tab(3).url === "https://page.test/", `an agent cannot drive the panel's tab (${w.text(nav).slice(0, 80)})`);
  const panelCtx = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "panel:2", "Chat", { source: "panel" })));
  ok(panelCtx.tabGroupId === panelGroup && panelCtx.availableTabs.some((t) => t.tabId === 3), "the panel still has its group and tab");
}

done();
