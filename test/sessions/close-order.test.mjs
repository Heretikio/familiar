// Tabs in a group are taken out of it before they are closed, everywhere
// Familiar closes them: Chrome keeps a "saved group" for a group whose tabs
// were closed, and an extension can neither see nor delete it. Also the
// ended_group_ttl_min auto-tidy of ended groups.
import { ok, section, done } from "../_harness.mjs";
import { world, contextJson } from "./_setup.mjs";
import { closeTabs, closeWindow } from "../../extension/familiar/close-tabs.js";
import { mockChrome } from "../_mock-chrome.mjs";

/** Index of the first call named `name` touching tab `id` (-1 if none). */
function firstCall(chrome, name, id) {
  return chrome._calls.findIndex((c) => c.name === name && [].concat(c.args[0]).includes(id));
}
function ungroupedBeforeRemoved(chrome, ids) {
  return ids.every((id) => {
    const u = firstCall(chrome, "tabs.ungroup", id);
    const r = firstCall(chrome, "tabs.remove", id);
    return u >= 0 && r > u;
  });
}

section("the helper");
{
  const chrome = mockChrome({ tabs: [{ id: 1, windowId: 1, groupId: 10 }, { id: 2, windowId: 1, groupId: -1 }, { id: 3, windowId: 2, groupId: 20 }, { id: 4, windowId: 3, groupId: -1, url: "https://mine.test/" }], groups: [{ id: 10, windowId: 1 }, { id: 20, windowId: 2 }] });
  await closeTabs(chrome, [1, 2]);
  ok(ungroupedBeforeRemoved(chrome, [1]), "a grouped tab is ungrouped, then removed");
  ok(firstCall(chrome, "tabs.ungroup", 2) === -1 && firstCall(chrome, "tabs.remove", 2) >= 0, "an ungrouped tab is just removed");
  await closeWindow(chrome, 2);
  const u = firstCall(chrome, "tabs.ungroup", 3);
  const wr = chrome._calls.findIndex((c) => c.name === "windows.remove");
  ok(u >= 0 && wr > u, "a window's grouped tabs are ungrouped before the window closes");
}

section("tabs_close_mcp, the last tab of a session");
{
  const w = world();
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A")));
  const id = ctx.availableTabs[0].tabId;
  w.chrome._reset();
  await w.callAs("tabs_close_mcp", { tabId: id }, "A");
  ok(ungroupedBeforeRemoved(w.chrome, [id]), "ungrouped before it was closed");
}

section("session end with session_tab_cleanup close");
{
  const w = world({ config: { session_tab_cleanup: "close", session_cleanup_grace_s: 0 } });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A")));
  const id = ctx.availableTabs[0].tabId;
  w.chrome._reset();
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(50);
  ok(!w.tab(id) && ungroupedBeforeRemoved(w.chrome, [id]), "ungrouped before it was closed");
}

section("tidy of an ended group");
{
  const w = world({ config: { session_cleanup_grace_s: 0 }, tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }] });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A")));
  const id = ctx.availableTabs[0].tabId;
  // A local page: Tidy closes it (a blank tab would already be gone at the end).
  w.tab(id).url = "http://localhost:3000/";
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(50);
  w.chrome._reset();
  await w.s.onPageMessage({ familiar: "sessions:tidy" });
  ok(!w.tab(id) && ungroupedBeforeRemoved(w.chrome, [id]), "ungrouped before it was closed");
}

section("ended_group_ttl_min tidies an ended group by itself");
{
  const w = world({ config: { session_cleanup_grace_s: 0 }, tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", groupId: -1, active: true }] });
  w.host({ type: "client_joined", clientId: "1", session: "A" });
  const ctx = contextJson(w.text(await w.callAs("tabs_context_mcp", { createIfEmpty: true }, "A")));
  const blank = ctx.availableTabs[0].tabId;
  await w.callAs("tabs_create_mcp", {}, "A");
  const all = contextJson(w.text(await w.callAs("tabs_context_mcp", {}, "A"))).availableTabs.map((t) => t.tabId);
  const page = all.find((x) => x !== blank);
  w.tab(page).url = "https://shop.test/cart";
  // A local dev page stands in for what expiry closes (blank tabs are
  // already closed when the session ends).
  w.tab(blank).url = "http://127.0.0.1:5173/";
  w.host({ type: "client_gone", clientId: "1", session: "A" });
  await w.clock.advance(50);
  ok(w.mgr.records.get("A").ended && w.tab(blank), "ended and collapsed, tabs still there");
  let r = await w.mgr.expireEnded();
  ok(r.expired === 0 && w.tab(blank), "not before the time is up (default 60 min)");
  await w.clock.advance(61 * 60000);
  w.chrome._reset();
  r = await w.mgr.expireEnded();
  ok(r.expired === 1 && !w.tab(blank) && ungroupedBeforeRemoved(w.chrome, [blank]), `the local page is ungrouped and closed (${JSON.stringify(r)})`);
  ok(w.tab(page) && w.tab(page).groupId === -1 && r.ungrouped === 1, "the other page is ungrouped and kept");
  const off = world({ config: { ended_group_ttl_min: 0 } });
  ok((await off.mgr.expireEnded()).expired === 0, "0 turns it off");
}

done();
