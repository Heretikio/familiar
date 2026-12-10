// The worker bridge (extension/familiar/panel/index.js) against makeWorld, and a
// scripted conversation that runs through it to the worker's tools.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { blockNetwork, openPort, pageRuntime, scriptedLlm, say, call, tick, fakeFetch, response, completion } from "./_util.mjs";
import { install, senderOk, restrictedReason, MENU_ID } from "../../extension/familiar/panel/index.js";
import { connectBridge } from "../../extension/sidepanel/bridge-client.js";
import { runTurn } from "../../extension/sidepanel/agent-loop.js";
import { runModelTool, openAiTools, modelToolNames, toolsAsText } from "../../extension/sidepanel/tools.js";
import { buildSystemPrompt } from "../../extension/sidepanel/prompt.js";
import { createLlmClient } from "../../extension/sidepanel/llm-client.js";
import { saveLlmConfig, loadLlmConfig, LLM_KEY } from "../../extension/sidepanel/llm-config.js";
import { saveConversation, PANEL_KEY } from "../../extension/sidepanel/store.js";
import { maxCharsFor } from "../../extension/sidepanel/history.js";

blockNetwork();

function world(extra = {}) {
  const w = makeWorld({
    tabs: [
      { id: 1, windowId: 1, url: "https://a.test/", title: "A", groupId: 10 },
      { id: 2, windowId: 1, url: "https://b.test/", title: "B", groupId: -1 },
      { id: 3, windowId: 2, url: "https://c.test/", title: "C", groupId: -1 },
      { id: 4, windowId: 1, url: "chrome://settings/", groupId: -1 },
      { id: 5, windowId: 1, url: "https://chromewebstore.google.com/detail/x", groupId: -1 },
      { id: 6, windowId: 1, url: "chrome-extension://other-extension-id/page.html", groupId: -1 },
      { id: 7, windowId: 1, url: "chrome-extension://familiar-test-extension-id/settings/llm.html", groupId: -1 },
      { id: 8, windowId: 1, url: "https://chrome.google.com/webstore/detail/y", groupId: -1 }
    ],
    groups: [{ id: 10, title: "Familiar", windowId: 1 }],
    ...extra
  });
  const events = [];
  w.familiar.on("session:joined", (p) => events.push({ ev: "joined", ...p }));
  w.familiar.on("session:gone", (p) => events.push({ ev: "gone", ...p }));
  w.events = events;
  return w;
}

async function rpc(port, msg) {
  const before = port.received.length;
  port.page.postMessage(msg);
  for (let i = 0; i < 50 && port.received.length === before; i++) await tick(1);
  return port.received[before];
}

section("install: access level, panel behaviour, menu, command");
{
  const w = world();
  install(w.familiar);
  w.finalize();
  ok(w.chrome.storage.local.setAccessLevel === undefined, "install without setAccessLevel does not throw");
  ok(w.chrome._calls.some((c) => c.name === "sidePanel.setPanelBehavior" && c.args[0].openPanelOnActionClick === true), "a click on the toolbar icon opens the panel");
  ok(!w.chrome._calls.some((c) => c.name === "contextMenus.create"), "no menu item of its own on the toolbar icon (Chrome's 'Open side panel' is already there)");
  ok(w.chrome._calls.some((c) => c.name === "contextMenus.remove" && c.args[0] === MENU_ID), "an item left by an earlier build is removed");
  ok(!w.chrome._names().includes("contextMenus.removeAll"), "other packages' menu items are left alone");
  w.chrome._events.runtimeInstalled._emit({ reason: "update" });
  ok(!w.chrome._calls.some((c) => c.name === "contextMenus.create"), "and none on onInstalled either");
  w.chrome._events.command._emit("open-side-panel", { id: 3, windowId: 2 });
  ok(w.chrome._calls.some((c) => c.name === "sidePanel.open" && c.args[0].windowId === 2), "the keyboard command opens the panel");
  w.chrome._reset();
  w.chrome._events.command._emit("open-side-panel", undefined);
  await tick(5);
  ok(w.chrome._calls.some((c) => c.name === "sidePanel.open"), "without a tab the last focused window is used");
}
{
  const w = world();
  const seen = [];
  w.chrome.storage.local.setAccessLevel = async (o) => seen.push(o);
  install(w.familiar);
  ok(seen.length === 1 && seen[0].accessLevel === "TRUSTED_CONTEXTS", "setAccessLevel(TRUSTED_CONTEXTS) when the API exists");
  const w2 = world();
  w2.chrome.storage.local.setAccessLevel = () => Promise.reject(new Error("nope"));
  let threw = false;
  try {
    install(w2.familiar);
  } catch {
    threw = true;
  }
  await tick(2);
  ok(!threw, "a rejecting setAccessLevel is harmless");
  const w3 = world();
  delete w3.chrome.sidePanel;
  delete w3.chrome.contextMenus;
  delete w3.chrome.commands;
  threw = false;
  try {
    install(w3.familiar);
  } catch {
    threw = true;
  }
  ok(!threw, "missing sidePanel, contextMenus and commands are harmless");
}

section("R2: only the extension's own pages may use the port");
{
  const w = world();
  install(w.familiar);
  w.finalize();
  const evil = openPort(w.chrome, { url: "https://evil.test/" });
  evil.page.postMessage({ type: "hello", windowId: 1 });
  evil.page.postMessage({ type: "call", callId: "x", tool: "navigate", args: { tabId: 1, url: "https://evil.test/" } });
  evil.page.postMessage({ type: "adopt", callId: "y", tabId: 2 });
  await tick(10);
  ok(evil.received.length === 0, "a content-script sender gets no hello_ack and no results");
  ok(w.reached().length === 0 && !w.chrome._names().includes("tabs.group"), "no call ran and no tab was grouped");
  ok(w.events.length === 0, "no session event");
  const wrongId = openPort(w.chrome, { id: "another-extension" });
  wrongId.page.postMessage({ type: "hello", windowId: 1 });
  await tick(5);
  ok(wrongId.received.length === 0, "another extension id is ignored");
  const otherName = openPort(w.chrome, { name: "something-else" });
  otherName.page.postMessage({ type: "hello", windowId: 1 });
  await tick(5);
  ok(otherName.received.length === 0, "ports with another name are not ours");
  ok(!senderOk({ id: w.chrome.runtime.id }, w.chrome.runtime), "a sender without url is refused");
  ok(senderOk({ id: w.chrome.runtime.id, url: w.chrome.runtime.getURL("sidepanel/panel.html") }, w.chrome.runtime), "the panel page is accepted");
}

section("hello, call, sessions");
{
  const w = world();
  install(w.familiar);
  w.finalize();
  const p = openPort(w.chrome);
  const early = await rpc(p, { type: "call", callId: "e", tool: "find", args: { tabId: 1, query: "x" } });
  ok(early.type === "result" && /^Error \[invalid_args\]: Say hello/.test(early.result.content[0].text), "a call before hello is refused");
  const ack = await rpc(p, { type: "hello", windowId: 1 });
  ok(ack.type === "hello_ack" && ack.tools.includes("computer") && ack.tools.includes("read_page") && Array.isArray(ack.modules), "hello_ack lists the tools and modules");
  ok(ack.session === "panel:1" && ack.sessionName === "Chat", "session panel:<windowId>, name Chat");
  ok(w.events.length === 1 && w.events[0].ev === "joined" && w.events[0].session === "panel:1" && w.events[0].sessionName === "Chat" && w.events[0].source === "panel", "session:joined emitted");
  const r = await rpc(p, { type: "call", callId: "k1", tool: "find", args: { tabId: 1, query: "Save" } });
  ok(r.type === "result" && r.callId === "k1" && r.result.content[0].text === "find ok", "a call runs and answers with its callId");
  const last = w.log.tools.at(-1);
  ok(last.tool === "find" && last.meta.source === "panel" && last.meta.session === "panel:1" && last.meta.sessionName === "Chat", "it went through familiar.call with source panel and the session");
  const unknown = await rpc(p, { type: "call", callId: "k2", tool: "no_such_tool", args: {} });
  ok(/Unknown tool/.test(unknown.result.content[0].text), "an unknown tool is an error result, not a crash");
  p.page.disconnect();
  await tick(5);
  ok(w.events.at(-1).ev === "gone" && w.events.at(-1).session === "panel:1", "session:gone on disconnect");
}
{
  // Two pages of one window (the panel, and a copy of it in a tab) share the
  // session: it is joined once and gone only when the last page leaves.
  const w = world();
  install(w.familiar);
  w.finalize();
  const a = openPort(w.chrome);
  const b = openPort(w.chrome);
  await rpc(a, { type: "hello", windowId: 1 });
  await rpc(b, { type: "hello", windowId: 1 });
  await rpc(a, { type: "hello", windowId: 1 });
  ok(w.events.length === 1 && w.events[0].ev === "joined", "a second page of the same window, or a repeated hello, does not join again");
  a.page.disconnect();
  await tick(5);
  ok(w.events.length === 1, "one page leaving does not end a session another page still uses");
  const still = await rpc(b, { type: "call", callId: "s1", tool: "find", args: { tabId: 1, query: "x" } });
  ok(still.result.content[0].text === "find ok", "the remaining page keeps working");
  b.page.disconnect();
  await tick(5);
  ok(w.events.length === 2 && w.events[1].ev === "gone" && w.events[1].session === "panel:1", "session:gone when the last page leaves");
  const c = openPort(w.chrome);
  await rpc(c, { type: "hello", windowId: 1 });
  await rpc(c, { type: "hello", windowId: 2 });
  ok(w.events.slice(2).map((e) => `${e.ev}:${e.session}`).join(",") === "joined:panel:1,gone:panel:1,joined:panel:2", "a hello for another window moves the page to that session");
}
{
  const w = world();
  install(w.familiar);
  w.finalize();
  const p = openPort(w.chrome);
  const ack = await rpc(p, { type: "hello", session: "schedule:sc_abc", sessionName: "Morning digest" });
  ok(ack.session === "schedule:sc_abc" && ack.sessionName === "Morning digest", "headless hello uses the session from the URL");
  await rpc(p, { type: "call", callId: "h1", tool: "get_page_text", args: { tabId: 1 } });
  ok(w.log.tools.at(-1).meta.session === "schedule:sc_abc", "calls carry it");
  p.page.disconnect();
  await tick(5);
  // The session is borrowed (from a schedule, or from the MCP client that
  // called shortcuts_execute). Its owner says when it starts and ends: a
  // session:gone from here would make the other packages drop a live session.
  ok(w.events.length === 0, "a headless port sends no session:joined and no session:gone for the borrowed session");
}
{
  const w = world();
  install(w.familiar);
  w.finalize();
  const p = openPort(w.chrome);
  await rpc(p, { type: "hello", session: "schedule:sc_abc", sessionName: "Morning digest" });
  const ad = await rpc(p, { type: "adopt", callId: "h2", tabId: 2 });
  ok(/^Error \[not_supported\]: A shortcut run cannot adopt tabs/.test(ad.result.content[0].text) && !w.chrome._names().includes("tabs.group"), "a headless session cannot adopt a tab");
}

section("adopt: refusals");
{
  const w = world();
  install(w.familiar);
  w.finalize();
  const p = openPort(w.chrome);
  await rpc(p, { type: "hello", windowId: 1 });
  for (const [tabId, re, label] of [
    [4, /browser page/, "chrome:// page"],
    [5, /extension store/, "Chrome Web Store (new)"],
    [8, /extension store/, "Chrome Web Store (old)"],
    [6, /another extension's page/, "another extension's page"],
    [7, /Familiar's own pages/, "the extension's own settings page"],
    [999, /does not exist/, "a missing tab"]
  ]) {
    const r = await rpc(p, { type: "adopt", callId: `r${tabId}`, tabId });
    ok(r.result.isError && re.test(r.result.content[0].text), `${label} refused: ${r.result.content[0].text.split("\n")[0]}`);
  }
  ok(!w.chrome._names().includes("tabs.group") && !w.chrome._names().includes("tabGroups.update"), "no tab or group was changed for a refused tab");
  ok(restrictedReason("about:blank", "chrome-extension://x/") === null && restrictedReason("file:///tmp/a.html", "chrome-extension://x/") === null, "about:blank and file pages are allowed");
  ok(/browser page/.test(restrictedReason("edge://settings", "")) && /browser page/.test(restrictedReason("about:settings", "")), "other browser schemes refused");
  const own = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";
  const llm = restrictedReason(own + "settings/llm.html", own);
  ok(llm === "This is one of Familiar's own pages (Familiar's chat model settings). The chat never drives them.", `an own page is named plainly (${llm})`);
  ok(!llm.includes("abcdefghijklmnopabcdefghijklmnop") && !/browser page/.test(llm), "never the extension id, never 'a browser page'");
  ok(/a Familiar page/.test(restrictedReason(own + "settings/new.html?x=1", own)), "an unlisted own page is 'a Familiar page'");
}

section("adopt: override and fallback");
{
  const w = world();
  const seen = [];
  w.familiar.setOverride("adoptTab", async (tabId, meta) => {
    seen.push({ tabId, meta });
    return { groupId: 77 };
  });
  install(w.familiar);
  w.finalize();
  const p = openPort(w.chrome);
  await rpc(p, { type: "hello", windowId: 1 });
  const r = await rpc(p, { type: "adopt", callId: "o1", tabId: 2 });
  ok(seen.length === 1 && seen[0].tabId === 2 && seen[0].meta.session === "panel:1" && seen[0].meta.source === "panel", "the adoptTab override is used with the session meta");
  ok(!r.result.isError && /group 77/.test(r.result.content[0].text) && !w.chrome._names().includes("tabs.group"), "and the fallback does not run");
  const bad = await rpc(p, { type: "adopt", callId: "o2", tabId: 4 });
  ok(bad.result.isError && seen.length === 1, "refusals apply before the override too");
}
{
  const w = world();
  install(w.familiar);
  w.finalize();
  const p = openPort(w.chrome);
  await rpc(p, { type: "hello", windowId: 1 });
  const same = await rpc(p, { type: "adopt", callId: "f0", tabId: 1 });
  ok(!same.result.isError && /already in the MCP group/.test(same.result.content[0].text), "a tab already in the group needs nothing");
  const add = await rpc(p, { type: "adopt", callId: "f1", tabId: 2 });
  ok(!add.result.isError && w.chrome._state.tabs.get(2).groupId === 10 && w.core.tabGroupTabs.has(2), "fallback adds the tab to the existing group in its window");
  const other = await rpc(p, { type: "adopt", callId: "f2", tabId: 3 });
  ok(other.result.isError && /another window/.test(other.result.content[0].text) && w.chrome._state.tabs.get(3).groupId === -1, "a tab in another window is not moved into the group's window");
}
{
  const w = world({ groupId: null });
  w.core.tabGroupId = null;
  w.chrome._state.groups.clear();
  w.chrome._state.tabs.get(1).groupId = -1;
  install(w.familiar);
  w.finalize();
  const p = openPort(w.chrome);
  await rpc(p, { type: "hello", windowId: 2 });
  const r = await rpc(p, { type: "adopt", callId: "n1", tabId: 3 });
  const g = w.chrome._calls.find((c) => c.name === "tabs.group");
  ok(!r.result.isError && g && g.args[0].createProperties.windowId === 2, "with no group, one is created in the tab's own window");
  ok(w.chrome._calls.some((c) => c.name === "tabGroups.update" && c.args[1].title === "Familiar"), "titled Familiar");
  ok(w.core.tabGroupId === w.chrome._state.tabs.get(3).groupId && w.core.tabGroupTabs.has(3), "core.tabGroupId and tabGroupTabs set");
}

section("a scripted conversation through the bridge and the worker's tools");
{
  const w = world();
  install(w.familiar);
  w.finalize();
  const bridge = connectBridge({ runtime: pageRuntime(w.chrome), hello: { type: "hello", windowId: 1 } });
  const adopt = await bridge.adopt(2);
  ok(!adopt.isError, "the person attaches tab 2");
  const KEY = "sk-bridge-SECRET-42";
  await saveLlmConfig({ apiKey: KEY }, w.chrome.storage.local);
  const config = await loadLlmConfig(w.chrome.storage.local);
  // The model is reached through the real client with a fake fetch.
  const script = [
    completion({ toolCalls: [{ id: "a", name: "open_url", arguments: { url: "https://b.test/search" } }] }),
    completion({ toolCalls: [{ id: "b", name: "read_page", arguments: {} }] }),
    completion({ toolCalls: [{ id: "c", name: "type_text", arguments: { ref: "ref_1", text: "shoes", submit: true } }] }),
    completion({ content: "<think>done</think>I searched for shoes." })
  ];
  const fetchFn = fakeFetch(() => response(200, script.shift()));
  const llm = createLlmClient({ fetch: fetchFn, config });
  const ctx = { tabId: 2, config, maxChars: maxCharsFor(config) };
  const events = [];
  const r = await runTurn({
    llm,
    callTool: (name, args) => runModelTool({ name, args, ctx, callWorker: (t, a) => bridge.call(t, a) }),
    history: [],
    userText: "Search this site for shoes",
    config,
    onEvent: (e) => events.push(e),
    interactive: true,
    systemPrompt: (json) => buildSystemPrompt({ tab: { id: 2, title: "B", url: "https://b.test/" }, config, jsonMode: json, toolsText: toolsAsText(config) }),
    tools: openAiTools(config),
    toolNames: modelToolNames(config)
  });
  ok(r.status === "done" && r.text === "I searched for shoes." && r.steps === 3, `the task completes (${r.status}: ${r.text})`);
  ok(w.reached().join(",") === "navigate,read_page,computer,computer,computer", `worker tools reached in order (${w.reached().join(",")})`);
  ok(w.log.tools.every((t) => t.meta.source === "panel" && t.meta.session === "panel:1" && t.args.tabId === 2), "every call carried source panel, the session and the attached tab");
  ok(fetchFn.requests.every((q) => q.url === "http://127.0.0.1:8080/v1/chat/completions" && q.body.model === "local-model"), "every request went to the default endpoint with local-model");
  ok(fetchFn.requests.every((q) => q.init.headers.Authorization === `Bearer ${KEY}`), "with the key in the header only");

  section("the key never leaks");
  await saveConversation(w.chrome.storage.local, { id: "cv1", messages: r.history });
  const saved = JSON.stringify(w.chrome.storage.local._data[PANEL_KEY]);
  ok(saved.includes("I searched for shoes.") && !saved.includes(KEY), "the saved conversation has no key");
  ok(!JSON.stringify(events).includes(KEY), "no event has the key");
  const otherStorage = Object.entries(w.chrome.storage.local._data).filter(([k]) => k !== LLM_KEY);
  ok(!JSON.stringify(otherStorage).includes(KEY), "no storage key other than familiar_llm_v1 holds the key");
  ok(!JSON.stringify(w.log).includes(KEY) && !JSON.stringify(w.chrome._calls).includes(KEY), "nothing the worker saw or logged has the key");
  ok(fetchFn.requests.every((q) => !q.url.includes(KEY) && !JSON.stringify(q.body).includes(KEY)), "the key is never in a URL or a request body");
  bridge.close();
}

section("the bridge client survives a worker restart");
{
  const w = world();
  install(w.familiar);
  w.finalize();
  let ports = 0;
  let last = null;
  const runtime = {
    connect: ({ name }) => {
      ports++;
      last = openPort(w.chrome, { name });
      return last.page;
    }
  };
  const bridge = connectBridge({ runtime, hello: { type: "hello", windowId: 1 } });
  const a = await bridge.call("find", { tabId: 1, query: "x" });
  ok(a.content[0].text === "find ok" && ports === 1, "first call opens a port");
  last.worker.disconnect();
  await tick(5);
  const b = await bridge.call("find", { tabId: 1, query: "y" });
  ok(b.content[0].text === "find ok" && ports === 2, "after the worker dropped the port, the next call reconnects");
  bridge.close();

  // Keep-alive: an MV3 worker stops after 30 idle seconds unless events keep
  // arriving, so the page pings while its port is open.
  const sentByPage = [];
  let pingPort = null;
  const pingRuntime = {
    connect: ({ name }) => {
      pingPort = openPort(w.chrome, { name });
      const post = pingPort.page.postMessage;
      pingPort.page.postMessage = (m) => {
        sentByPage.push(m);
        post(m);
      };
      return pingPort.page;
    }
  };
  const pinger = connectBridge({ runtime: pingRuntime, hello: { type: "hello", windowId: 1 }, pingMs: 10 });
  await pinger.ready();
  const reachedBefore = w.reached().length;
  await tick(60);
  const pings = sentByPage.filter((m) => m.type === "ping").length;
  ok(pings >= 2, `the page pings the worker while the port is open (${pings})`);
  ok(pingPort.received.every((m) => m.type === "hello_ack") && w.reached().length === reachedBefore, "the worker ignores pings: no reply, no tool call");
  const c = await pinger.call("find", { tabId: 1, query: "z" });
  ok(c.content[0].text === "find ok", "calls still work between pings");
  pinger.close();
  const atClose = sentByPage.length;
  await tick(40);
  ok(sentByPage.length === atClose, "closing the bridge stops the pings");

  const slow = connectBridge({ runtime: { connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} }) }, hello: { type: "hello" }, helloTimeoutMs: 20 });
  const s = await slow.call("find", {});
  ok(s.isError && /did not answer/.test(s.content[0].text), "a worker that never answers hello gives an error result, not a hang");
}

section("bridge: the worker does not take the connection");
{
  // Chrome reports "Receiving end does not exist" on the port's lastError
  // when no worker listener took the connection. The page must read it (no
  // "Unchecked runtime.lastError"), try once more (a connect is also what
  // starts a stopped worker), and then say what to do.
  let connects = 0;
  let reads = 0;
  let current = null;
  const runtime = {
    get lastError() {
      reads++;
      return current;
    },
    connect() {
      connects++;
      const listeners = [];
      const port = { onMessage: { addListener() {} }, onDisconnect: { addListener: (fn) => listeners.push(fn) }, postMessage() {}, disconnect() {} };
      setTimeout(() => {
        current = { message: "Could not establish connection. Receiving end does not exist." };
        for (const fn of listeners) fn(port);
        current = null;
      }, 5);
      return port;
    }
  };
  const bridge = connectBridge({ runtime, hello: { type: "hello", windowId: 1 }, helloTimeoutMs: 200, retryMs: 20 });
  const r = await bridge.call("get_page_text", { tabId: 1 });
  ok(reads >= 2, `lastError was read in each onDisconnect (${reads} reads)`);
  ok(connects === 2, `one retry before giving up (${connects} connects)`);
  ok(r.isError === true && /Receiving end does not exist/.test(r.content[0].text) && /reload Familiar on the extensions page/.test(r.content[0].text), `the result names the cause and the way out (${r.content[0].text})`);
  let later = 0;
  const recovering = {
    lastError: null,
    connect() {
      later++;
      const msgs = [];
      const discs = [];
      const port = {
        onMessage: { addListener: (fn) => msgs.push(fn) },
        onDisconnect: { addListener: (fn) => discs.push(fn) },
        postMessage(m) {
          if (later === 1 && m.type === "hello") setTimeout(() => discs.forEach((fn) => fn()), 1);
          else if (m.type === "hello") setTimeout(() => msgs.forEach((fn) => fn({ type: "hello_ack" })), 1);
          else if (m.type === "call") setTimeout(() => msgs.forEach((fn) => fn({ type: "result", callId: m.callId, result: { content: [{ type: "text", text: "ok" }] } })), 1);
        },
        disconnect() {}
      };
      return port;
    }
  };
  const b2 = connectBridge({ runtime: recovering, hello: { type: "hello", windowId: 1 }, helloTimeoutMs: 200, retryMs: 10 });
  const r2 = await b2.call("get_page_text", { tabId: 1 });
  ok(r2.content[0].text === "ok" && later === 2, "a worker that answers the second connect gets the call");
}

done();
