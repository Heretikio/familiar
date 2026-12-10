// End to end through the REAL service worker (background.js with the sessions
// slot line): two sessions get different groups and cannot touch each
// other's tabs; built-in tools refuse the person's own tab.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { familiar } from "../../extension/familiar/registry.js";

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", title: "Mine", groupId: -1, active: true }]
});

const json = (r) => JSON.parse(r.content[0].text.split("\n", 1)[0]);

section("the sessions module installed through its slot line");
ok(familiar.modules().some((m) => m.name === "sessions" && m.ok), "sessions module installed");

section("two sessions, two groups");
w.fromHost({ type: "client_joined", clientId: "1", session: "S1", sessionName: "one" });
w.fromHost({ type: "client_joined", clientId: "2", session: "S2", sessionName: "two" });
const a = json(await w.request("tabs_context_mcp", { createIfEmpty: true }, { clientId: "1", session: "S1", sessionName: "one" }));
const b = json(await w.request("tabs_context_mcp", { createIfEmpty: true }, { clientId: "2", session: "S2", sessionName: "two" }));
ok(a.tabGroupId !== b.tabGroupId, `different groups (${a.tabGroupId}, ${b.tabGroupId})`);
ok(w.chrome._state.groups.get(a.tabGroupId).title === "Familiar: one" && w.chrome._state.groups.get(b.tabGroupId).title === "Familiar: two", "titled per session");

section("neither can touch the other's tabs");
const aTab = a.availableTabs[0].tabId;
const bTab = b.availableTabs[0].tabId;
const cross1 = await w.request("computer", { action: "screenshot", tabId: aTab }, { clientId: "2", session: "S2" });
ok(/^Error \[tab_not_in_session\]: Tab \d+ belongs to another session \("one"\)/.test(cross1.content[0].text), "S2 on S1's tab refused");
const cross2 = await w.request("navigate", { tabId: bTab, url: "example.com" }, { clientId: "1", session: "S1" });
ok(/tab_not_in_session/.test(cross2.content[0].text), "S1 navigating S2's tab refused");
const close = await w.request("tabs_close_mcp", { tabId: bTab }, { clientId: "1", session: "S1" });
ok(/tab_not_in_session/.test(close.content[0].text) && w.chrome._state.tabs.has(bTab), "S1 cannot close S2's tab");

section("each acts on its own");
const nav = await w.request("navigate", { tabId: aTab, url: "10.0.0.50:8123/x" }, { clientId: "1", session: "S1" });
ok(/^Navigated to http:\/\/10\.0\.0\.50:8123\/x/.test(nav.content[0].text), "S1 navigates its own tab over http");
const created = await w.request("tabs_create_mcp", {}, { clientId: "2", session: "S2" });
ok(/Tab ID: \d+/.test(created.content[0].text), "S2 creates a tab");

section("the person's own tab is refused by built-in tools");
w.chrome._reset();
const mine = await w.request("read_page", { tabId: 1 }, { clientId: "1", session: "S1" });
ok(mine.content[0].text === "Tab 1 is not in the MCP group.", "read_page on the person's tab refused");
ok(!w.chrome._names().some((n) => n.startsWith("debugger.")), "no debugger call");

section("no tool selected a tab or raised a window");
const all = w.chrome._calls;
ok(!all.some((c) => c.name === "windows.update"), "no windows.update");
ok(!all.some((c) => c.name === "tabs.update" && c.args[1] && c.args[1].active === true), "no tab selected");

section("browser_status through the worker");
const st = await w.request("browser_status", {}, { clientId: "1", session: "S1", sessionName: "one" });
ok(/This session: "one"/.test(st.content[0].text) && /Other live sessions: 1 \("two"\)/.test(st.content[0].text), "status lists this and the other session");

section("browser_batch never shows another session's tab in its closing line");
{
  // S1's tab holds a reset link with a token in its URL.
  const secret = w.chrome._state.tabs.get(aTab);
  secret.url = "https://bank.test/reset?token=SECRET123";
  secret.title = "Reset your password";
  const probe = await w.request("browser_batch", { actions: [{ name: "find", input: { tabId: aTab, query: "x" } }] }, { clientId: "2", session: "S2", sessionName: "two" });
  const out = probe.content.map((b) => b.text || "").join("\n");
  ok(/tab_not_in_session/.test(out), "the item on S1's tab is refused");
  ok(!/SECRET123|Reset your password|bank\.test/.test(out), `nothing of S1's tab is shown (${out.split("\n").pop()})`);
  // A refused item after one that ran: the line names the tab that ran.
  const own = w.chrome._state.tabs.get(bTab);
  own.url = "https://two.test/";
  own.title = "Two";
  const mixed = await w.request("browser_batch", { actions: [{ name: "find", input: { tabId: bTab, query: "x" } }, { name: "find", input: { tabId: aTab, query: "x" } }], continueOnError: true }, { clientId: "2", session: "S2", sessionName: "two" });
  const text2 = mixed.content.map((b) => b.text || "").join("\n");
  ok(!/SECRET123/.test(text2) && /Now on: "Two" \("https:\/\/two\.test\/"\)/.test(text2), "a refused item does not move the closing line to S1's tab");
  // The owner itself still gets the line.
  const mine = await w.request("browser_batch", { actions: [{ name: "find", input: { tabId: aTab, query: "x" } }] }, { clientId: "1", session: "S1", sessionName: "one" });
  ok(/Now on: "Reset your password"/.test(mine.content.map((b) => b.text || "").join("\n")), "S1's own batch on its tab still ends with the line");
}

done();
process.exit(process.exitCode || 0);
