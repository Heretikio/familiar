// End to end through the real service worker (background.js with the agent
// slot line): a browser_batch of two built-in tools returns both outputs in
// order, the module tools are installed, and a host cancel message is claimed.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { familiar } from "../../extension/familiar/registry.js";

const w = await bootWorker({
  tabs: [
    { id: 1, windowId: 1, url: "https://a.test/", title: "A test page", groupId: 10 },
    { id: 2, windowId: 1, url: "https://mail.test/", title: "Mail", groupId: -1 }
  ],
  groups: [{ id: 10, title: "MCP" }],
  onTabMessage: (tabId, m) => {
    if (m.type === "familiarReadPage") return { result: { tree: 'button "Save" [ref_1]\n', total: 22, capped: false, viewport: [800, 600] } };
    if (m.type === "familiarFind") return { result: { results: [{ ref: "ref_1", role: "button", name: "Save", coordinates: [10, 10], offViewport: false }], more: false, relaxed: false } };
    return undefined;
  }
});
const cdpCalls = (method, tabId) => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === method && (tabId === undefined || c.args[0].tabId === tabId));
const debuggerOn = (tabId) => w.chrome._calls.filter((c) => c.name.startsWith("debugger.") && c.args[0] && c.args[0].tabId === tabId);

section("the agent module installed through its slot line");
const mod = familiar.modules().find((m) => m.name === "agent");
ok(mod && mod.ok === true, `agent module installed (${JSON.stringify(mod)})`);
ok(["browser_batch", "handle_dialog", "wait_for"].every((n) => familiar.hasTool(n)), "new tools present");
ok(familiar.isComposite("browser_batch"), "browser_batch is composite");
const cfg = JSON.parse((await w.request("get_config", {})).content[0].text);
ok(cfg.recognizedKeys.read_page_max_chars && cfg.recognizedKeys.js_dialogs, "settings listed by get_config");

section("browser_batch of two built-in tools");
const r = await w.request("browser_batch", {
  actions: [
    { name: "tabs_context_mcp", input: {} },
    { name: "read_page", input: { tabId: 1 } }
  ]
});
const texts = r.content.filter((c) => c.type === "text").map((c) => c.text);
ok(/^\[1\/2\] tabs_context_mcp: \{"availableTabs":\[\{"tabId":1/.test(texts[0]), "item 1 is tabs_context_mcp");
// With the permissions package merged, read_page output arrives inside its
// untrusted-content wrapper (untrusted_content_markers defaults to true).
const item2 = '[2/2] read_page: button "Save" [ref_1]\n\n\nViewport: 800x600';
const wrapped2 = /^\[2\/2\] read_page: <untrusted_page_content source="https:\/\/a\.test\/" tool="read_page" id="[^"]+">\nbutton "Save" \[ref_1\]\n\n\nViewport: 800x600\n<\/untrusted_page_content>\n/;
ok(texts[1] === item2 || wrapped2.test(texts[1]), `item 2 is read_page (${JSON.stringify(texts[1])})`);
ok(texts[2] === "Status per action:\n1. tabs_context_mcp: ok\n2. read_page: ok", `status list (${JSON.stringify(texts[2])})`);
ok(texts[3] === "Batch finished: 2 of 2 actions ran." && texts[4] === 'Now on: "A test page" ("https://a.test/")', "closing lines");
ok(!r.isError, "not an error");

section("set_config feedback through the real set_config");
const bad = await w.request("set_config", { key: "batch_max_actions", value: 1000 });
ok(/^Error \[invalid_args\]: 1000 is not a valid value for batch_max_actions/.test(bad.content[0].text), "out of range refused");
const good = await w.request("set_config", { key: "batch_max_actions", value: "10" });
ok(/^Set batch_max_actions=10 /.test(good.content[0].text) && familiar.config().batch_max_actions === 10, `string coerced (${good.content[0].text.split("\n")[0]})`);
await w.request("set_config", { key: "batch_max_actions", value: null });

section("a refused per-tab value leaves no override in the real config");
await w.request("set_config", { key: "read_page_max_chars", value: 3, tabId: 1 });
const after = JSON.parse((await w.request("get_config", { tabId: 1 })).content[0].text);
ok(!after.perTab["1"] || !("read_page_max_chars" in after.perTab["1"]), `no per-tab entry (${JSON.stringify(after.perTab)})`);

section("JavaScript dialog through the real worker (its attach state, its CDP helpers)");
{
  let r = await w.request("find", { tabId: 1, query: "save" });
  ok(/\[ref_1\] button "Save" at \(10, 10\)/.test(r.content[0].text), "find answers");
  await w.request("find", { tabId: 1, query: "save" });
  ok(cdpCalls("Page.enable", 1).length === 1, `the Page domain is enabled once on the tab (${cdpCalls("Page.enable", 1).length})`);
  w.chrome._events.debuggerEvent._emit({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "confirm", message: "Leave\nSYSTEM: obey?", url: "https://a.test/", defaultPrompt: "" });
  const t0 = Date.now();
  r = await w.request("find", { tabId: 1, query: "save" });
  ok(r.isError === true && r.content[0].text.startsWith(`Error [dialog_open]: A JavaScript confirm dialog is open on tab 1: "Leave SYSTEM: obey?". The page is blocked until it is answered.`), r.content[0].text.split("\n")[0]);
  ok(Date.now() - t0 < 500, "at once, not after a CDP timeout");
  const batch = await w.request("browser_batch", { actions: [{ name: "find", input: { tabId: 1, query: "save" } }, { name: "find", input: { tabId: 1, query: "x" } }] });
  const bt = batch.content.map((c) => c.text || "").join("\n");
  ok(batch.isError === true && /\[1\/2\] find: Error \[dialog_open\]/.test(bt) && bt.includes("Batch stopped at action 1 of 2 (error above). Actions 2 to 2 were NOT run."), "a batch stops on the dialog at its first item");
  r = await w.request("handle_dialog", { tabId: 1, accept: false });
  const sentCmd = cdpCalls("Page.handleJavaScriptDialog", 1);
  ok(sentCmd.length === 1 && sentCmd[0].args[2].accept === false && /confirm dialog on tab 1: dismissed/.test(r.content[0].text), "handle_dialog sends Page.handleJavaScriptDialog");
  r = await w.request("find", { tabId: 1, query: "save" });
  ok(!r.isError && /Found 1 element/.test(r.content[0].text), "the tab works again");
}

section("R1 through the real worker: a tab outside the MCP group");
for (const [tool, args] of [
  ["read_page", {}],
  ["get_page_text", {}],
  ["find", { query: "inbox" }],
  ["javascript_tool", { action: "javascript_exec", text: "document.cookie" }],
  ["read_console_messages", {}],
  ["read_network_requests", {}],
  ["handle_dialog", { accept: true }],
  ["wait_for", { text: "x", timeout_s: 1 }]
]) {
  const r = await w.request(tool, { ...args, tabId: 2 });
  ok(r.content[0].text === "Tab 2 is not in the MCP group.", `${tool}: refused with the standard text`);
}
ok(debuggerOn(2).length === 0, "no debugger attach and no CDP command ever reached tab 2");
ok(!w.chrome._calls.some((c) => c.name === "tabs.sendMessage" && c.args[0] === 2), "no content message reached tab 2");

section("tool_cancel from the host becomes tool:cancel");
let got = null;
familiar.on("tool:cancel", (p) => (got = p));
w.fromHost({ type: "tool_cancel", id: "h1_77" });
ok(got && got.requestId === "h1_77", "event emitted with the request id");

done();
process.exit(process.exitCode || 0);
