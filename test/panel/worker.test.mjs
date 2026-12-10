// End to end through the real service worker: the panel slot installs, the
// toolbar icon stays the recorder toggle, and a panel port reaches the
// built-in handlers.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { blockNetwork, openPort, tick } from "./_util.mjs";
import { familiar } from "../../extension/familiar/registry.js";

blockNetwork();

const w = await bootWorker({
  tabs: [
    { id: 1, windowId: 1, url: "https://a.test/", title: "A", groupId: 10 },
    { id: 2, windowId: 1, url: "https://b.test/", title: "B", groupId: -1 }
  ],
  groups: [{ id: 10, title: "MCP", windowId: 1 }]
});
const chrome = w.chrome;

section("the slot line installs the panel module");
const mod = familiar.modules().find((m) => m.name === "panel");
ok(mod && mod.ok === true, `panel module installed (${JSON.stringify(mod)})`);

section("a click on the toolbar icon opens the chat panel");
ok(chrome._calls.some((c) => c.name === "sidePanel.setPanelBehavior" && c.args[0].openPanelOnActionClick === true), "openPanelOnActionClick true");
ok(chrome._events.actionClicked._listeners.size === 0, "nothing else listens to the click (a recording never starts from it)");
ok(!chrome._calls.some((c) => c.name === "sidePanel.open"), "nothing opened the panel on its own");
ok(!chrome._state.menus.has("familiar-open-panel") && chrome._state.menus.has("familiar-recording"), "the icon's menu has 'Start recording' and no panel item of ours (Chrome adds 'Open side panel')");
const man = JSON.parse((await import("node:fs")).readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf-8"));
ok(man.commands["toggle-recording"] && !man.commands["toggle-recording"].suggested_key, "a recording command, with no default key (Ctrl/Cmd+Shift+R reloads the page in Chrome)");
ok(/open the chat panel/.test(man.action.default_title) && /Start recording/.test(man.action.default_title), `the icon's title says what a click does (${man.action.default_title})`);

section("a panel port reaches the real handlers");
const joined = [];
familiar.on("session:joined", (p) => joined.push(p));
const p = openPort(chrome);
p.page.postMessage({ type: "hello", windowId: 1 });
for (let i = 0; i < 50 && !p.received.length; i++) await tick(2);
const ack = p.received[0];
ok(ack && ack.type === "hello_ack" && ack.tools.includes("tabs_context_mcp") && ack.modules.some((m) => m.name === "panel"), "hello_ack from the real worker");
ok(joined[0] && joined[0].session === "panel:1", "session:joined");
p.page.postMessage({ type: "call", callId: "t1", tool: "tabs_context_mcp", args: {} });
for (let i = 0; i < 100 && p.received.length < 2; i++) await tick(2);
const res = p.received[1];
ok(res && res.callId === "t1" && /"availableTabs":\[\{"tabId":1/.test(res.result.content[0].text), "tabs_context_mcp answered through the bridge");
p.page.postMessage({ type: "adopt", callId: "t2", tabId: 2 });
for (let i = 0; i < 100 && p.received.length < 3; i++) await tick(2);
ok(p.received[2] && !p.received[2].result.isError && chrome._state.tabs.get(2).groupId === 10, "adopt puts the tab in the worker's MCP group");
p.page.postMessage({ type: "call", callId: "t3", tool: "find", args: { tabId: 2, query: "x" } });
for (let i = 0; i < 100 && p.received.length < 4; i++) await tick(2);
ok(p.received[3] && !/not in the MCP group/.test(p.received[3].result.content[0].text), "the adopted tab passes the built-in group check");

const evil = openPort(chrome, { url: "https://evil.test/" });
evil.page.postMessage({ type: "hello", windowId: 1 });
evil.page.postMessage({ type: "call", callId: "e", tool: "tabs_context_mcp", args: {} });
await tick(20);
ok(evil.received.length === 0, "a content-script sender is ignored by the real worker too");

done();
process.exit(process.exitCode || 0);
