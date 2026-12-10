// Headless shortcut runs: the logic behind panel.html?run=...&headless=1.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { blockNetwork, pageRuntime, fakeFetch, response, completion } from "./_util.mjs";
import { install } from "../../extension/familiar/panel/index.js";
import { connectBridge } from "../../extension/sidepanel/bridge-client.js";
import { parseRunParams, runHeadless, SUMMARY_MAX } from "../../extension/sidepanel/headless.js";
import { normalizeLlmConfig } from "../../extension/sidepanel/llm-config.js";
import { SHORTCUTS_KEY } from "../../extension/sidepanel/store.js";

blockNetwork();

const shortcuts = {
  version: 1,
  shortcuts: [
    { id: "sc_aaaa1111", command: "price", description: "", prompt: "Find the price of {{item}} on this page.", steps: null, isWorkflow: false, inputs: [{ name: "item", description: "", default: "milk" }], url: null, schedule: null, source: "manual", createdAt: 0, updatedAt: 0 },
    { id: "sc_empty000", command: "empty", description: "", prompt: "   ", steps: [{ name: "navigate", input: {} }], isWorkflow: true, inputs: [], url: null, schedule: null, source: "recording", createdAt: 0, updatedAt: 0 }
  ]
};

function setup({ tabGroup = 10 } = {}) {
  const w = makeWorld({
    tabs: [
      { id: 1, windowId: 1, url: "https://shop.test/", title: "Shop", groupId: tabGroup },
      { id: 2, windowId: 1, url: "https://mail.test/", title: "Mail", groupId: -1 }
    ],
    groups: [{ id: 10, title: "MCP", windowId: 1 }],
    local: { [SHORTCUTS_KEY]: shortcuts }
  });
  // The worker's tabs_context_mcp answers with the real JSON line format.
  w.toolHandlers.tabs_context_mcp = async (args, meta) => {
    w.log.tools.push({ tool: "tabs_context_mcp", args, meta });
    const tabs = Array.from(w.chrome._state.tabs.values()).filter((t) => t.groupId === 10);
    return w.core.formatTabContext(tabs);
  };
  const joined = [];
  const gone = [];
  w.familiar.on("session:joined", (p) => joined.push(p));
  w.familiar.on("session:gone", (p) => gone.push(p));
  install(w.familiar);
  w.finalize();
  return { w, joined, gone };
}

async function run(w, search, script, extra = {}) {
  const sent = [];
  let closed = 0;
  const fetchFn = fakeFetch(() => response(200, script.shift() || completion({ content: "(end)" })));
  const outcome = await runHeadless({
    params: parseRunParams(search),
    storage: w.chrome.storage.local,
    config: normalizeLlmConfig({}),
    fetch: fetchFn,
    connect: (hello) => connectBridge({ runtime: pageRuntime(w.chrome), hello }),
    sendMessage: async (m) => sent.push(m),
    close: () => closed++,
    sleep: async () => {},
    ...extra
  });
  return { outcome, sent, closed, fetchFn };
}

const URL_OK = "?run=sc_aaaa1111&runId=run_1&tabId=1&headless=1&inputs=" + encodeURIComponent(JSON.stringify({ item: "eggs" })) + "&session=schedule%3Asc_aaaa1111&sessionName=Price%20check";

section("parameters");
{
  const p = parseRunParams(URL_OK);
  ok(p.headless && p.run === "sc_aaaa1111" && p.runId === "run_1" && p.tabId === 1 && p.inputs.item === "eggs", "run, runId, tabId, inputs");
  ok(p.session === "schedule:sc_aaaa1111" && p.sessionName === "Price check", "session and sessionName from the URL");
  ok(parseRunParams("?run=x&headless=1").tabId === null && parseRunParams("?tabId=").tabId === null && parseRunParams("?tabId=0").tabId === 0, "a missing tabId is null, not tab 0");
  ok(!parseRunParams("").headless && parseRunParams("?inputs=%7Bbad").inputs && Object.keys(parseRunParams("?inputs=%7Bbad").inputs).length === 0, "bad inputs JSON is ignored");
}

section("a run that completes");
{
  const { w, joined, gone } = setup();
  const script = [
    completion({ toolCalls: [{ id: "a", name: "find", arguments: { query: "eggs price" } }] }),
    completion({ content: "Eggs cost 3.20." })
  ];
  const { outcome, sent, closed, fetchFn } = await run(w, URL_OK, script);
  ok(outcome.ok && sent.length === 1, "reports once");
  const m = sent[0];
  ok(m.familiar === "shortcuts:run_finished" && m.runId === "run_1" && m.shortcutId === "sc_aaaa1111" && m.ok === true && m.summary === "Eggs cost 3.20." && m.error === null, `run_finished message (${JSON.stringify(m)})`);
  ok(closed === 1, "the window is closed");
  ok(fetchFn.requests[0].body.messages.some((x) => x.role === "user" && x.content === "Find the price of eggs on this page."), "inputs substituted into the prompt");
  ok(w.log.tools.filter((t) => t.tool === "find").every((t) => t.meta.session === "schedule:sc_aaaa1111" && t.args.tabId === 1), "tools ran in that session on the given tab");
  ok(!w.chrome._names().includes("tabs.group"), "the tab was not adopted");
  ok(w.log.tools.some((t) => t.meta.sessionName === "Price check" && t.meta.source === "panel"), "with the session name from the URL");
  await new Promise((r) => setTimeout(r, 5));
  ok(joined.length === 0 && gone.length === 0, "the run's session is borrowed: the bridge does not announce or end it");
}

section("runs that cannot start report ok false");
{
  const { w } = setup();
  const missing = await run(w, "?run=sc_nope&runId=r2&tabId=1&headless=1&session=s", []);
  ok(!missing.outcome.ok && missing.sent[0].ok === false && /not found/.test(missing.sent[0].error) && missing.closed === 1, "a missing shortcut");
  const empty = await run(w, "?run=sc_empty000&runId=r3&tabId=1&headless=1&session=s", []);
  ok(!empty.outcome.ok && /empty prompt/.test(empty.sent[0].error), "an empty prompt");
  const notMine = await run(w, "?run=sc_aaaa1111&runId=r4&tabId=2&headless=1&session=schedule%3Ax", []);
  ok(!notMine.outcome.ok && /Tab 2 is not usable by session schedule:x/.test(notMine.sent[0].error) && notMine.fetchFn.requests.length === 0, "a tab outside the session ends the run before the model is asked");
  ok(!w.chrome._names().includes("tabs.group") && w.chrome._state.tabs.get(2).groupId === -1, "and it is never adopted");
  const noTab = await run(w, "?run=sc_aaaa1111&runId=r6&headless=1&session=s", []);
  ok(!noTab.outcome.ok && /No tabId in the run URL/.test(noTab.sent[0].error), "a run URL without a tabId says so");
  const noSession = await run(w, "?run=sc_aaaa1111&runId=r5&tabId=1&headless=1", []);
  ok(!noSession.outcome.ok && /No session/.test(noSession.sent[0].error), "a run URL without a session");
}

section("a permission prompt ends a headless run");
{
  const { w } = setup();
  w.toolHandlers.find = async () => ({ content: [{ type: "text", text: "Error [permission_required]: Allow reading shop.test?" }], isError: true });
  // finalize already wrapped handlers; replace through the registry path the bridge uses.
  const script = [completion({ toolCalls: [{ id: "a", name: "find", arguments: { query: "x" } }] }), completion({ content: "never" })];
  const { sent } = await run(w, URL_OK, script);
  ok(sent[0].ok === false && sent[0].error === "needs permission: shop.test", `ok false with needs permission (${sent[0].error})`);
}

section("model errors and limits end the run with a reason");
{
  const { w } = setup();
  const sent = [];
  await runHeadless({
    params: parseRunParams(URL_OK),
    storage: w.chrome.storage.local,
    config: normalizeLlmConfig({}),
    fetch: fakeFetch(() => new TypeError("Failed to fetch")),
    connect: (hello) => connectBridge({ runtime: pageRuntime(w.chrome), hello }),
    sendMessage: async (m) => sent.push(m),
    close: () => {}
  });
  ok(sent[0].ok === false && /127\.0\.0\.1:8080/.test(sent[0].error), "an unreachable endpoint is reported with the URL");
  const long = "z".repeat(5000);
  const r = await run(w, URL_OK, [completion({ content: long })]);
  ok(r.sent[0].ok && r.sent[0].summary.length === SUMMARY_MAX, "the summary is cut to 2000 characters");
}

done();
