// End to end through the real background.js: the slot line installs the
// module, the tools replace the stubs, and the keepalive alarm still works.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { familiar } from "../../extension/familiar/registry.js";

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }],
  groups: [{ id: 10, title: "MCP" }]
});

section("the slot installs");
const mod = familiar.modules().find((m) => m.name === "shortcuts");
ok(mod && mod.ok, `the shortcuts module installed (${mod && mod.error})`);
ok(familiar.isComposite("shortcuts_execute"), "shortcuts_execute is marked composite");
ok(typeof familiar.original("shortcuts_list") === "function", "the built-in stub stays reachable as the original");

section("the tools are real");
let r = await w.request("shortcuts_list", { tabId: 1 });
ok(/^No shortcuts saved yet\./.test(r.content[0].text), "shortcuts_list answers with the real empty text, not the stub");
// get_config: a real built-in that answers at once in the mock (the real
// navigate waits for a load event the mock fires before it listens).
r = await w.request("shortcuts_save", { command: "hello", description: "Read the settings", steps: [{ name: "get_config", input: {} }] });
ok(/^Saved \/hello/.test(r.content[0].text), "shortcuts_save works through the worker");
r = await w.request("shortcuts_list", { tabId: 1 });
ok(JSON.parse(r.content[0].text.split("\n")[0]).shortcuts[0].command === "hello", "the saved shortcut is listed");
r = await w.request("shortcuts_execute", { tabId: 1, command: "/hello" });
ok(/^\[1\/1\] get_config: "\{/.test(r.content[0].text) && /Done: the 1 step ran\./.test(r.content[0].text), `a steps shortcut runs through a real built-in (${r.content[0].text.split("\n")[0]})`);

section("settings are registered");
r = await w.request("get_config", {});
const cat = JSON.parse(r.content[0].text).recognizedKeys;
ok(cat.shortcut_runner && cat.shortcut_step_budget_s && cat.shortcut_notify, "get_config lists the three settings");

section("the keepalive alarm is untouched");
ok(w.chrome._state.alarms.has("keepalive"), "keepalive still exists");
w.chrome.alarms._fire("keepalive");
await new Promise((res) => setTimeout(res, 20));
ok(w.chrome._state.alarms.has("keepalive"), "and survives a reconcile");

done();
process.exit(process.exitCode || 0);
