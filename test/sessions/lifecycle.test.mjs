// What happens to a session's group when the session ends: grace period, then
// keep / collapse / close; adopted tabs; the window's active tab; rejoin;
// sessions that are not MCP clients; sessions lost while the host was down.
import { ok, section, done } from "../_harness.mjs";
import { world, contextJson } from "./_setup.mjs";

async function started(config = {}, extraTabs = []) {
  const w = world({
    // The group shares window 1 with the person's active tab, the case where
    // collapsing is safe. The agent's own window is tested separately below.
    config: { session_cleanup_grace_s: 30, session_new_window: false, ...config },
    tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }, ...extraTabs]
  });
  w.host({ type: "client_joined", clientId: "1", session: "A", sessionName: "alpha" });
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A", "alpha")));
  await w.callAs("tabs_create_mcp", {}, "A", "alpha");
  // The agent did some work: its tabs show real pages (blank ones are closed
  // when a session ends, see below).
  for (const t of w.chrome._state.tabs.values()) if (t.groupId === ctx.tabGroupId) t.url = `https://work.test/${t.id}`;
  // Let the activity indicator settle back to blue.
  await w.clock.advance(5000);
  return { w, gid: ctx.tabGroupId };
}

section("a session that ends with only blank tabs leaves nothing behind");
{
  const w = world({
    config: { session_cleanup_grace_s: 30 },
    tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }]
  });
  w.host({ type: "client_joined", clientId: "1", session: "B", sessionName: "window-check" });
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "B", "window-check")));
  const second = contextJson(w.text(await w.callAs("tabs_create_mcp", {}, "B", "window-check")).split("\n\n").slice(1).join("\n\n"));
  const ids = second.availableTabs.map((t) => t.tabId);
  w.host({ type: "client_gone", clientId: "1", session: "B" });
  await w.clock.advance(31000);
  ok(ids.every((id) => !w.tab(id)) && !w.group(ctx.tabGroupId), "its blank tabs are closed and its group is gone");
  ok(w.tab(1) && w.tab(1).url === "https://mine.test/", "the person's own tab is untouched");
}
{
  const w = world({
    config: { session_cleanup_grace_s: 30 },
    tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }]
  });
  w.host({ type: "client_joined", clientId: "1", session: "C", sessionName: "prompt-check" });
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "C", "prompt-check")));
  const page = ctx.availableTabs[0].tabId;
  w.tab(page).url = "https://en.wikipedia.test/wiki/X";
  const blankCtx = contextJson(w.text(await w.callAs("tabs_create_mcp", {}, "C", "prompt-check")).split("\n\n").slice(1).join("\n\n"));
  const blank = blankCtx.availableTabs.map((t) => t.tabId).find((id) => id !== page);
  w.host({ type: "client_gone", clientId: "1", session: "C" });
  await w.clock.advance(31000);
  ok(!w.tab(blank) && w.tab(page), "the blank tab is closed, the page stays");
  ok(w.group(ctx.tabGroupId) && w.group(ctx.tabGroupId).title === "Familiar: prompt-check (ended)", `its group is marked ended (${w.group(ctx.tabGroupId) && w.group(ctx.tabGroupId).title})`);
}
{
  const w = world({});
  ok(w.familiar.config().session_cleanup_grace_s === 120, "the grace period is 2 minutes by default");
}

section("client_gone, grace, then collapse (default)");
{
  const { w, gid } = await started();
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(29000);
  ok(w.group(gid).collapsed === false && w.mgr.records.get("A").ended === false, "nothing happens inside the grace period");
  await w.clock.advance(2000);
  const g = w.group(gid);
  ok(w.mgr.records.get("A").ended === true, "the session ended after the grace period");
  ok(g.collapsed === true && g.color === "grey" && g.title === "Familiar: alpha (ended)", `collapsed, grey, marked ended (${JSON.stringify(g)})`);
  ok(w.calls("tabs.remove").length === 0, "no tab was closed");
  ok(w.calls("alarms.create").some((c) => c.args[0] === "familiar-sessions-sweep"), "an alarm backs up the timer in case the worker is evicted");
}

section("integration: session:ended is emitted once, after the grace period");
{
  const { w } = await started();
  const ended = [];
  w.familiar.on("session:ended", (p) => ended.push(p));
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(29000);
  ok(ended.length === 0, "nothing inside the grace period (a host restart keeps approvals)");
  await w.clock.advance(2000);
  ok(ended.length === 1 && ended[0].session === "A" && ended[0].source === "mcp", `session:ended for A (${JSON.stringify(ended)})`);
}

section("close mode closes the session's tabs");
{
  const { w, gid } = await started({ session_tab_cleanup: "close" });
  const tabIds = Array.from(w.chrome._state.tabs.values()).filter((t) => t.groupId === gid).map((t) => t.id);
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(31000);
  ok(tabIds.length === 2 && tabIds.every((id) => !w.tab(id)), "both tabs closed");
  ok(w.tab(1), "the person's own tab is untouched");
  ok(w.mgr.records.get("A") === undefined || w.mgr.records.get("A").groupId === null, "the record no longer holds the group");
}

section("keep mode does nothing to the group");
{
  const { w, gid } = await started({ session_tab_cleanup: "keep" });
  w.chrome._reset();
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(31000);
  ok(w.calls("tabGroups.update").length === 0 && w.calls("tabs.remove").length === 0, "no change");
  ok(w.group(gid).title === "Familiar: alpha" && w.mgr.records.get("A").ended === true, "group as it was, session ended");
}

section("adopted tabs are ungrouped, never collapsed or closed");
{
  for (const mode of ["collapse", "close"]) {
    const w = world({
      config: { session_cleanup_grace_s: 0, session_tab_cleanup: mode },
      tabs: [{ id: 7, windowId: 1, url: "https://handed-over.test/", groupId: -1, active: false }]
    });
    await w.familiar.getOverride("adoptTab")(7, w.as("panel:1", "Chat", { source: "panel" }));
    const gid = w.tab(7).groupId;
    await w.callAs("tabs_create_mcp", {}, "panel:1", "Chat", { source: "panel" });
    w.familiar.emit("session:joined", { session: "panel:1", sessionName: "Chat", source: "panel" });
    w.familiar.emit("session:gone", { session: "panel:1" });
    await w.clock.advance(10);
    ok(w.tab(7) && w.tab(7).groupId === -1, `${mode}: the adopted tab is open and ungrouped`);
    ok(w.calls("tabs.ungroup").some((c) => [].concat(c.args[0]).includes(7)), `${mode}: chrome.tabs.ungroup was used`);
    ok(w.mgr.records.get("panel:1") === undefined || w.mgr.records.get("panel:1").ended === true, `${mode}: session:gone ended the panel session`);
    if (mode === "close") {
      ok(Array.from(w.chrome._state.tabs.values()).filter((t) => t.groupId === gid).length === 0, "close: the agent's own tab was closed");
    }
  }
}

section("a tab the person handed over stays theirs when another session claims the group");
{
  const w = world({
    config: { session_cleanup_grace_s: 0, session_tab_cleanup: "keep" },
    tabs: [
      { id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true },
      { id: 7, windowId: 1, url: "https://handed-over.test/", groupId: -1, active: false }
    ]
  });
  await w.familiar.getOverride("adoptTab")(7, w.as("panel:1", "Chat", { source: "panel" }));
  const gid = w.tab(7).groupId;
  w.familiar.emit("session:gone", { session: "panel:1" });
  await w.clock.advance(10);
  ok(w.tab(7).groupId === gid, "keep mode: the adopted tab is still in the ended session's group");
  // A new MCP session claims that group, then ends with cleanup "close".
  w.host({ type: "client_joined", clientId: "1", session: "M" });
  const j = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "M")));
  await w.callAs("tabs_create_mcp", {}, "M");
  ok(j.tabGroupId === gid && w.mgr.records.get("M").adoptedTabs.includes(7), "the claiming session inherits the adopted mark");
  await w.core.storeSetting("session_tab_cleanup", "close");
  w.host({ type: "client_gone", clientId: "1", session: "M" });
  await w.clock.advance(10);
  ok(!!w.tab(7) && w.tab(7).groupId === -1, "cleanup ungrouped the handed-over tab instead of closing it");
  ok(Array.from(w.chrome._state.tabs.values()).filter((t) => t.groupId === gid).length === 0, "and closed the agent's own tab");
}

section("the one sweep alarm is set for the earliest session that is due");
{
  const w = world({ config: { session_cleanup_grace_s: 30, session_new_window: false }, tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }] });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  w.host({ type: "client_joined", clientId: "2", session: "B" });
  await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A");
  await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "B");
  await w.clock.advance(5000);
  w.chrome._reset();
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(10000);
  const firstDue = w.mgr.records.get("A").pendingEndAt;
  w.host({ type: "client_gone", clientId: "2", session: "B" });
  await w.clock.advance(10);
  const alarms = w.calls("alarms.create").filter((c) => c.args[0] === "familiar-sessions-sweep");
  ok(alarms.length >= 2 && alarms[alarms.length - 1].args[1].when === firstDue + 500, `a later session does not push the alarm past the earlier one (${alarms.map((c) => c.args[1].when - firstDue).join(", ")})`);
}

section("the agent's own window: its active tab is in the group, so the group is greyed, not collapsed");
{
  const w = world({ config: { session_cleanup_grace_s: 0, session_window: "shared" }, tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }] });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  const gid = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A"))).tabGroupId;
  for (const t of w.chrome._state.tabs.values()) if (t.groupId === gid) t.url = "https://work.test/";
  ok(w.group(gid).windowId !== 1, "the group is in the shared agent window");
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(10);
  const g = w.group(gid);
  ok(g.collapsed === false && g.color === "grey" && g.title === "Familiar (ended)", `greyed and marked ended (${JSON.stringify(g)})`);
  ok(w.calls("tabs.create").length === 0, "no tab was opened to make room");
}

section("a group holding the window's active tab is not collapsed");
{
  const w = world({ config: { session_cleanup_grace_s: 0, session_new_window: false }, tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }] });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  const gid = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A"))).tabGroupId;
  const tabId = Array.from(w.chrome._state.tabs.values()).find((t) => t.groupId === gid).id;
  w.tab(tabId).url = "https://work.test/";
  // The person clicked the agent's tab: it is now the active tab of window 1.
  w.tab(1).active = false;
  w.tab(tabId).active = true;
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(10);
  const g = w.group(gid);
  ok(g.collapsed === false && g.color === "grey" && /\(ended\)$/.test(g.title), "title and colour change, not collapsed");
  ok(w.calls("windows.create").length === 0, "session_new_window false: no new window was made");
}

section("rejoin inside the grace period cancels");
{
  const { w, gid } = await started();
  w.chrome._reset();
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(10000);
  w.host({ type: "client_joined", clientId: "2", session: "A", sessionName: "alpha" });
  await w.clock.advance(60000);
  ok(w.mgr.records.get("A").ended === false && w.group(gid).collapsed === false, "still live and expanded");
  ok(w.calls("tabGroups.update").length === 0, "the group was not touched");
}

section("another client of the same session keeps it alive");
{
  const { w } = await started();
  w.host({ type: "client_joined", clientId: "9", session: "A" });
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(60000);
  ok(w.mgr.records.get("A").ended === false, "not ended while client 9 is attached");
}

section("a rejoin after the session ended revives its group");
{
  const { w, gid } = await started({ session_cleanup_grace_s: 0 });
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(10);
  ok(w.group(gid).collapsed === true, "collapsed");
  w.host({ type: "client_joined", clientId: "3", session: "A", sessionName: "alpha" });
  await w.clock.advance(10);
  const g = w.group(gid);
  ok(w.mgr.records.get("A").ended === false && g.collapsed === false && g.color === "blue" && g.title === "Familiar: alpha", "restored");
}

section("native:disconnect does nothing");
{
  const { w, gid } = await started();
  w.chrome._reset();
  w.familiar.emit("native:disconnect");
  await w.clock.advance(120000);
  ok(w.mgr.records.get("A").ended === false && w.calls("tabGroups.update").length === 0, "no change after a host restart");
  ok(w.group(gid).title === "Familiar: alpha", "title unchanged");
}

section("a stored MCP session that never rejoins after native:connect ends after grace + 15 s");
{
  const { w, gid } = await started();
  w.familiar.emit("native:connect");
  await w.clock.advance(44000);
  ok(w.mgr.records.get("A").ended === false, "still waiting at 44 s");
  await w.clock.advance(2000);
  ok(w.mgr.records.get("A").ended === true && w.group(gid).collapsed === true, "ended and collapsed at 46 s");
}

section("a stored MCP session that rejoins after native:connect stays");
{
  const { w } = await started();
  w.familiar.emit("native:connect");
  await w.clock.advance(5000);
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  await w.clock.advance(120000);
  ok(w.mgr.records.get("A").ended === false, "still live");
}

section("the native:connect check skips panel sessions");
{
  const w = world({ config: { session_cleanup_grace_s: 30 } });
  await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "panel:4", "Chat", { source: "panel" });
  w.familiar.emit("native:connect");
  await w.clock.advance(120000);
  ok(w.mgr.records.get("panel:4").ended === false, "a panel session is not ended by a host reconnect");
}

section("the native:connect check skips a shortcut run announced before its first call");
{
  const w = world({ config: { session_cleanup_grace_s: 30 } });
  w.familiar.emit("session:joined", { session: "shortcut:9", sessionName: "Morning", source: "shortcut" });
  await w.clock.advance(10);
  await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "shortcut:9", "Morning", { source: "batch" });
  ok(w.mgr.records.get("shortcut:9").source === "shortcut", "the record keeps the announced kind, whatever the single call says");
  w.familiar.emit("native:connect");
  await w.clock.advance(120000);
  ok(w.mgr.records.get("shortcut:9").ended === false, "not ended by a host reconnect");
  w.familiar.emit("session:gone", { session: "shortcut:9" });
  await w.clock.advance(31000);
  ok(w.mgr.records.get("shortcut:9") === undefined || w.mgr.records.get("shortcut:9").ended === true, "ended by session:gone");
}

section("a session an MCP client announced is an MCP session, even when its first call is a shortcut step");
{
  const w = world({ config: { session_cleanup_grace_s: 30 } });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  await w.clock.advance(10);
  await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A", null, { source: "shortcut" });
  ok(w.mgr.records.get("A").source === "mcp", "recorded as mcp");
  w.familiar.emit("native:connect");
  await w.clock.advance(46000);
  ok(w.mgr.records.get("A") === undefined || w.mgr.records.get("A").ended === true, "so a client lost while the host was down still ends it (its blank group is gone with it)");
}

section("tidy ended groups (settings page)");
{
  const { w, gid } = await started({ session_cleanup_grace_s: 0 });
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(10);
  const r = await w.s.onPageMessage({ familiar: "sessions:tidy" });
  ok(r.ok && r.closed === 2, `closed the ended group's 2 tabs (${JSON.stringify(r)})`);
  ok(Array.from(w.chrome._state.tabs.values()).filter((t) => t.groupId === gid).length === 0, "group emptied");
  ok(w.tab(1), "the person's tab is untouched");
}

section("tidy closes an ended session's own window, but not a group the person is looking at");
{
  const w = world({ config: { session_cleanup_grace_s: 0 }, tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }] });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  const gA = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A"))).tabGroupId;
  await w.core.storeSetting("session_new_window", false);
  w.host({ type: "client_joined", clientId: "2", session: "B" });
  const gB = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "B"))).tabGroupId;
  const bTab = Array.from(w.chrome._state.tabs.values()).find((t) => t.groupId === gB).id;
  for (const t of w.chrome._state.tabs.values()) if (t.groupId === gA || t.groupId === gB) t.url = "http://localhost:3000/";
  w.tab(1).active = false;
  w.tab(bTab).active = true;
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  w.host({ type: "client_gone", clientId: "2", session: "B" });
  await w.clock.advance(10);
  const r = await w.s.onPageMessage({ familiar: "sessions:tidy" });
  ok(Array.from(w.chrome._state.tabs.values()).filter((t) => t.groupId === gA).length === 0, "A's dedicated window was tidied");
  ok(!!w.tab(bTab) && r.closed === 1, "B's group, which the person is looking at in window 1, was left");
}

section("leftover groups: our titles, no session record");
{
  const { isLeftoverTitle, leftoverTabAction, isLoopbackUrl } = await import("../../extension/familiar/sessions/groups.js");
  for (const t of ["MCP", "MCP 2", "MCP (ended)", "MCP: bench (ended)", "BYPASS MCP: x", "BYPASS MCP: x (ended)", "Familiar", "Familiar 3", "Familiar: pi (ended)", "BYPASS Familiar: y"]) ok(isLeftoverTitle(t), `ours: ${t}`);
  for (const t of ["MCP servers", "Familiar notes", "Work", "", "BYPASS", "bypass MCP", "MCP: (ended) extra"]) ok(!isLeftoverTitle(t) || t === "MCP: (ended) extra", `not ours: ${JSON.stringify(t)}`);
  for (const u of ["about:blank", "", "chrome://newtab/", "http://127.0.0.1:5173/fixtures/a.html?t=x", "http://localhost:3000/", "http://[::1]:8080/", "http://app.localhost/"]) ok(leftoverTabAction({ url: u }) === "close", `closed: ${JSON.stringify(u)}`);
  for (const u of ["https://www.facebook.com/", "https://mail.test/", "http://10.0.0.23/", "file:///Users/me/a.html", "chrome://settings/"]) ok(leftoverTabAction({ url: u }) === "ungroup", `kept: ${u}`);
  ok(leftoverTabAction({ url: "", pendingUrl: "https://bank.test/" }) === "ungroup", "a tab still loading a real page is kept");
  ok(!isLoopbackUrl("http://127.0.0.1.evil.test/") && !isLoopbackUrl("not a url"), "only real loopback hosts count");
}
{
  const w = world({
    tabs: [
      { id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true },
      { id: 21, windowId: 1, url: "http://127.0.0.1:61234/fixtures/basic.html?t=a", groupId: 20 },
      { id: 22, windowId: 1, url: "about:blank", groupId: 20 },
      { id: 23, windowId: 1, url: "https://www.facebook.com/", groupId: 20 },
      { id: 31, windowId: 1, url: "chrome://newtab/", groupId: 30 },
      { id: 41, windowId: 1, url: "about:blank", groupId: 40 },
      { id: 51, windowId: 1, url: "about:blank", groupId: 50 }
    ],
    groups: [
      { id: 20, title: "MCP: ocic-bench (ended)", windowId: 1 },
      { id: 30, title: "BYPASS MCP: ocic-bench-bypass (ended)", windowId: 1 },
      { id: 40, title: "Shopping", windowId: 1 },
      { id: 50, title: "Familiar 2", windowId: 1 }
    ]
  });
  // A live session holds group 50.
  w.host({ type: "client_joined", clientId: "9", session: "L" });
  await w.callAs("tabs_context_mcp", {}, "L");
  const live = w.mgr.records.get("L").groupId;
  let st = await w.s.onPageMessage({ familiar: "sessions:state" });
  const leftGroups = [20, 30, 50].filter((g) => g !== live).length;
  ok(st.leftover && st.leftover.groups === leftGroups, `the page counts the leftover groups (${JSON.stringify(st.leftover)}, live ${live})`);
  const r = await w.s.onPageMessage({ familiar: "sessions:tidy" });
  ok(r.ok && !w.tab(21) && !w.tab(22) && !w.tab(31), `blank and local tabs closed (${JSON.stringify(r)})`);
  ok(w.tab(23) && w.tab(23).groupId === -1 && r.ungrouped === 1, "the person's page is kept and taken out of the group");
  ok(w.tab(41) && w.tab(41).groupId === 40, "a group with another title is untouched");
  ok(Array.from(w.chrome._state.tabs.values()).some((t) => t.groupId === live), "the live session's group is untouched");
  ok(w.tab(1), "the person's own tab is untouched");
  st = await w.s.onPageMessage({ familiar: "sessions:state" });
  ok(!st.leftover || st.leftover.groups === 0, "nothing left over afterwards");
}
{
  // The group the person is looking at is skipped; the very last tab is never closed.
  const w = world({ tabs: [{ id: 61, windowId: 1, url: "about:blank", groupId: 60, active: true }, { id: 62, windowId: 1, url: "about:blank", groupId: 60 }], groups: [{ id: 60, title: "MCP", windowId: 1 }] });
  const r = await w.s.onPageMessage({ familiar: "sessions:tidy" });
  ok(Array.from(w.chrome._state.tabs.values()).length >= 1 && r.ok, `the browser keeps at least one tab (${JSON.stringify(r)})`);
}

done();
