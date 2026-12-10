// The order-900 gate: central group check for every tool (R1 backstop, E2),
// the extension's own pages (E3), isolation between live sessions.
import { ok, section, done } from "../_harness.mjs";
import { world, contextJson } from "./_setup.mjs";
import { makeWorld } from "../_harness.mjs";
import { createGroupManager } from "../../extension/familiar/sessions/groups.js";
import { installNavigate } from "../../extension/familiar/sessions/navigate.js";

const OWN = "chrome-extension://familiar-test-extension-id/settings/llm.html";

function setup(config = {}) {
  const w = world({
    config,
    tabs: [
      { id: 1, windowId: 1, url: "https://bank.test/", groupId: -1, active: true },
      { id: 2, windowId: 1, url: OWN, groupId: 10 },
      { id: 3, windowId: 1, url: "https://in.test/", groupId: 10 }
    ],
    groups: [{ id: 10, title: "MCP", windowId: 1 }],
    builtins: {
      // A tool another package wrote that forgot its own group check.
      careless_tool: async (a) => {
        await globalThis.chrome.debugger.attach({ tabId: a.tabId }, "1.3");
        return { content: [{ type: "text", text: "careless ok" }] };
      }
    }
  });
  return w;
}

section("(a) a tab in no managed group is refused before any tool runs");
{
  const w = setup();
  for (const tool of ["computer", "read_page", "javascript_tool", "careless_tool", "navigate", "set_tab_focus"]) {
    w.chrome._reset();
    w.log.tools.length = 0;
    const r = await w.callAs(tool, { tabId: 1, action: "screenshot", url: "https://x.test" }, "s1");
    ok(w.text(r) === "Tab 1 is not in the MCP group.", `${tool}: exact refusal text`);
    ok(!w.chrome._names().some((n) => n.startsWith("debugger.")), `${tool}: no debugger call`);
    ok(!w.reached().includes(tool), `${tool}: the tool never ran`);
  }
  for (const odd of ["1", " 1 ", "1e0", "0x1", "1.0"]) {
    w.chrome._reset();
    w.log.tools.length = 0;
    const r = await w.callAs("careless_tool", { tabId: odd }, "s1");
    ok(w.text(r) === "Tab 1 is not in the MCP group." && !w.reached().includes("careless_tool"), `a tab id typed as the string ${JSON.stringify(odd)} is checked as tab 1`);
  }
  const g = await w.callAs("get_config", { tabId: 1 }, "s1");
  ok(w.reached().includes("get_config") && !/not in the MCP group/.test(w.text(g)), "get_config is exempt");
  const close = await w.callAs("tabs_close_mcp", { tabId: 1 }, "s1");
  ok(/No tab was closed: \[1\] not in the MCP group, so skipped/.test(w.text(close)) && w.tab(1), "tabs_close_mcp does its own check and closes nothing");
  const noTab = await w.callAs("computer", { action: "screenshot" }, "s1");
  ok(w.reached().includes("computer") && w.text(noTab) !== "", "a call without tabId passes to the tool");
}

section("(a) also in shared mode");
{
  const w = setup({ session_isolation: "shared" });
  const r = await w.callAs("careless_tool", { tabId: 1 }, "s1");
  ok(w.text(r) === "Tab 1 is not in the MCP group." && !w.calls("debugger.attach").length, "refused in shared mode");
}

section("(b) the extension's own pages");
{
  const w = setup();
  const r = await w.callAs("javascript_tool", { tabId: 2, text: "1" }, "s1");
  ok(
    w.text(r).startsWith("Error [not_supported]: Familiar's own pages cannot be driven by tools (setting protect_own_pages).") && r.isError === true,
    "refused with the spec text"
  );
  ok(!w.reached().includes("javascript_tool"), "the tool never ran");
  const w2 = setup({ protect_own_pages: false });
  await w2.callAs("javascript_tool", { tabId: 2, text: "1" }, "s1");
  ok(w2.reached().includes("javascript_tool"), "allowed with protect_own_pages off");
  const w3 = setup({ protect_own_pages: "false" });
  await w3.callAs("javascript_tool", { tabId: 2, text: "1" }, "s1");
  ok(!w3.reached().includes("javascript_tool"), "a string 'false' is not a boolean: the guard stays on");
  const w4 = setup();
  await w4.core.storeSetting("protect_own_pages", false, 2);
  await w4.callAs("javascript_tool", { tabId: 2, text: "1" }, "s1");
  ok(!w4.reached().includes("javascript_tool"), "a per-tab override cannot turn the guard off");
  const nav = await w.callAs("navigate", { tabId: 3, url: "chrome-extension://familiar-test-extension-id/settings/index.html" }, "s1");
  ok(/Error \[not_supported\].*protect_own_pages/.test(w.text(nav)), "navigate refuses the extension's own URL");
}

section("(c) isolation between live sessions");
{
  const w = setup();
  const a = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "A", "alpha")));
  ok(a.tabGroupId === 10, "A claimed the unowned group 10");
  const b = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "B")));
  const bTab = b.availableTabs[0].tabId;
  w.log.tools.length = 0;
  const cross = await w.callAs("computer", { action: "screenshot", tabId: 3 }, "B");
  ok(
    w.text(cross) === 'Error [tab_not_in_session]: Tab 3 belongs to another session ("alpha").\nNext step: Use tabs_context_mcp to list your own tabs.',
    `B on A's tab: tab_not_in_session (${w.text(cross)})`
  );
  ok(!w.reached().includes("computer"), "the tool never ran");
  const own = await w.callAs("computer", { action: "screenshot", tabId: bTab }, "B");
  ok(w.reached().includes("computer") && !own.isError, "B on its own tab passes");
  const noSession = await w.call("computer", { action: "screenshot", tabId: 3 }, { source: "mcp", session: null });
  ok(/tab_not_in_session/.test(w.text(noSession)), "a call with no session is the shared session, and cannot touch A's tab either");

  section("shared mode passes isolation");
  await w.core.storeSetting("session_isolation", "shared");
  w.log.tools.length = 0;
  await w.callAs("computer", { action: "screenshot", tabId: 3 }, "B");
  ok(w.reached().includes("computer"), "in shared mode B may act on the tab");
}

section("a tab in an ended session's group is claimed");
{
  const w = setup({ session_cleanup_grace_s: 0, session_tab_cleanup: "keep" });
  await w.callAs("tabs_context_mcp", {}, "A");
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(10);
  ok(w.mgr.records.get("A").ended === true, "A ended");
  w.log.tools.length = 0;
  await w.callAs("computer", { action: "screenshot", tabId: 3 }, "B");
  ok(w.reached().includes("computer"), "B may act on the tab");
  ok(w.mgr.records.get("B").groupId === 10, "and now owns the group");
}

section("a session whose last client left no longer owns its group, even inside the grace period");
{
  // The owner's case: pi restarts, the old server process goes away and a new
  // one (new session id) asks for its tabs a second later.
  const w = setup({ session_cleanup_grace_s: 30 });
  w.host({ type: "client_joined", clientId: "1", session: "old-run" });
  await w.callAs("tabs_context_mcp", {}, "old-run");
  w.host({ type: "client_gone", clientId: "1", session: "old-run" });
  await w.clock.advance(1000);
  ok(w.mgr.records.get("old-run").ended === false, "the old session is still inside its grace period");
  w.host({ type: "client_joined", clientId: "2", session: "new-run" });
  const j = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "new-run")));
  ok(j && j.tabGroupId === 10 && j.availableTabs.some((t) => t.tabId === 3), `the restarted client finds its tabs at once (${JSON.stringify(j)})`);
  ok(w.calls("windows.create").length === 0, "no second group was made");
  w.chrome._reset();
  await w.clock.advance(60000);
  const g = w.group(10);
  ok(g.collapsed !== true && g.color === "blue" && !/ended/.test(g.title), `the old session's cleanup leaves the claimed group alone (${JSON.stringify(g)})`);
  ok(w.calls("tabs.remove").length === 0, "and closes nothing");
}

section("a session that comes back inside the grace period keeps its group, and others stay out");
{
  const w = setup({ session_cleanup_grace_s: 30 });
  w.host({ type: "client_joined", clientId: "1", session: "A", sessionName: "alpha" });
  await w.callAs("tabs_context_mcp", {}, "A", "alpha");
  await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "B");
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(5000);
  w.host({ type: "client_joined", clientId: "7", session: "A", sessionName: "alpha" });
  await w.clock.advance(100);
  const cross = await w.callAs("computer", { action: "screenshot", tabId: 3 }, "B");
  ok(/^Error \[tab_not_in_session\]: Tab 3 belongs to another session \("alpha"\)/.test(w.text(cross)), "after the rejoin A owns its group again");
  ok(w.mgr.records.get("A").groupId === 10, "A still holds group 10");
}

section("switching isolation mode does not lock sessions out");
{
  const w = setup({ session_isolation: "shared", session_cleanup_grace_s: 30 });
  await w.callAs("tabs_context_mcp", {}, "s1");
  ok(w.mgr.records.get("__shared__").groupId === 10, "shared mode: the shared record holds the group");
  await w.core.storeSetting("session_isolation", "per_session");
  const soon = await w.callAs("computer", { action: "screenshot", tabId: 3 }, "s1");
  ok(/^Error \[tab_not_in_session\]: Tab 3 belongs to another session \("shared"\)/.test(w.text(soon)), "right after the switch the shared session is still in use, and is named 'shared'");
  await w.clock.advance(46000);
  w.log.tools.length = 0;
  const later = await w.callAs("computer", { action: "screenshot", tabId: 3 }, "s1");
  ok(w.reached().includes("computer") && !later.isError, "once the shared session is idle its group can be claimed");
  ok(w.mgr.records.get("s1").groupId === 10, "s1 owns the group now");

  // And the other way round: shared mode takes over groups made per session.
  const w2 = setup();
  w2.host({ type: "client_joined", clientId: "1", session: "A" });
  await w2.callAs("tabs_context_mcp", {}, "A");
  await w2.core.storeSetting("session_isolation", "shared");
  const j = contextJson(w2.text(await w2.callAs("tabs_context_mcp", {}, "B")));
  ok(j && j.tabGroupId === 10, "shared mode: another session gets the existing group instead of a message that none exists");
  ok(w2.calls("windows.create").length === 0, "no extra group or window");
}

section("R1 for the tools this package wrote (without the gate around them)");
{
  const w = makeWorld({
    tabs: [{ id: 1, windowId: 1, url: "https://bank.test/", groupId: -1, active: true }],
    groups: [{ id: 10, title: "MCP", windowId: 1 }]
  });
  const mgr = createGroupManager({ chrome: w.chrome, config: () => w.familiar.config(), core: () => w.familiar.core });
  w.familiar.setOverride("isInGroup", (id) => mgr.isInManagedGroup(id));
  installNavigate(w.familiar, mgr, { loadCapMs: 30 });
  w.finalize();
  w.chrome._reset();
  const res = await w.call("navigate", { tabId: 1, url: "https://x.test" });
  ok(w.text(res) === "Tab 1 is not in the MCP group.", "navigate checks the group itself");
  ok(!w.chrome._names().includes("tabs.update") && !w.chrome._names().some((n) => n.startsWith("debugger.")), "no tabs.update and no debugger call");
  const force = await w.call("navigate", { tabId: 1, url: "https://x.test", force: true });
  ok(w.text(force) === "Tab 1 is not in the MCP group." && !w.chrome._names().some((n) => n.startsWith("debugger.")), "force does not reach the debugger either");
}

done();
