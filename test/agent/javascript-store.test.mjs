// javascript_tool keeps what a tab needs outside the page: the value of a
// script that outlived its wait (run_id), and what scripts save on purpose
// with familiar.store.set (read_store). Kept in the extension's session
// storage, bounded, cleared with the tab.
import vm from "node:vm";
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { createScriptStore, prune, storePrelude, usesStore, isRunId, STORE_LIMITS, RUN_FOLLOW_MS } from "../../extension/familiar/agent/script-store.js";
import { scopedSource, lostReason } from "../../extension/familiar/agent/javascript.js";
import { el, makeDocument, loadContentScript } from "./_fakedom.mjs";

const TABS = { tabs: [{ id: 1, groupId: 10, url: "https://shop.test/orders" }, { id: 2, groupId: 10, url: "https://shop.test/" }], groups: [{ id: 10 }] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const allText = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

function memoryArea() {
  const data = {};
  return {
    data,
    async get(k) {
      return k in data ? { [k]: JSON.parse(JSON.stringify(data[k])) } : {};
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) data[k] = JSON.parse(JSON.stringify(v));
    }
  };
}

section("the store on its own: tokens, sizes, keys, age");
{
  let t = 1000;
  const limits = { ...STORE_LIMITS, valueChars: 50, tabChars: 90, keys: 3, maxAgeMs: 10000, runs: 2, resultChars: 40 };
  const store = createScriptStore(memoryArea(), { now: () => t, limits });
  let r = await store.write(1, { token: "fs-x", op: "set", key: "a", json: "1" });
  ok(r.ok === false && /not started by Familiar/.test(r.error), "a write without a token the tab was given is refused");
  await store.addToken(1, "fs-x");
  r = await store.write(1, { token: "fs-x", op: "set", key: "a", json: '{"n":1}' });
  ok(r.ok === true, "with the token it is kept");
  ok((await store.write(2, { token: "fs-x", op: "set", key: "a", json: "1" })).ok === false, "the token belongs to its tab only");
  r = await store.write(1, { token: "fs-x", op: "set", key: "big", json: JSON.stringify("x".repeat(60)) });
  ok(r.ok === false && /at most 50 fit/.test(r.error), `a value over the size limit is refused (${r.error})`);
  r = await store.write(1, { token: "fs-x", op: "set", key: "b", json: "not json" });
  ok(r.ok === false, "text that is not JSON is refused");
  await store.write(1, { token: "fs-x", op: "set", key: "b", json: "2" });
  await store.write(1, { token: "fs-x", op: "set", key: "c", json: "3" });
  r = await store.write(1, { token: "fs-x", op: "set", key: "d", json: "4" });
  ok(r.ok === false && /already keeps 3 values/.test(r.error), "the number of keys is bounded");
  ok((await store.write(1, { token: "fs-x", op: "set", key: "a", json: "5" })).ok === true, "an existing key can still change");
  for (const k of ["b", "c"]) await store.write(1, { token: "fs-x", op: "delete", key: k });
  r = await store.write(1, { token: "fs-x", op: "set", key: "e", json: JSON.stringify("y".repeat(45)) });
  const r2 = await store.write(1, { token: "fs-x", op: "set", key: "f", json: JSON.stringify("z".repeat(45)) });
  ok(r.ok && r2.ok === false && /store is full/.test(r2.error), `everything one tab keeps is bounded (${r2.error})`);
  ok(Object.keys(await store.values(1)).sort().join() === "a,e", "values listed by key");
  t += 11000;
  ok(Object.keys(await store.values(1)).length === 0, "values are dropped after their age");
  await store.addToken(1, "fs-y");
  await store.write(1, { token: "fs-y", op: "set", key: "k", json: "1" });
  await store.write(1, { token: "fs-y", op: "clear" });
  ok(Object.keys(await store.values(1)).length === 0, "clear empties the tab's values");

  // Runs (a store with room for them).
  const store2 = createScriptStore(memoryArea(), { now: () => t, limits: { ...limits, tabChars: 1000 } });
  await runChecks(store2);
}

async function runChecks(store) {
  let run;
  await store.startRun(1, "js-aaaaaa");
  ok((await store.run(1, "js-aaaaaa")).state === "running", "a run starts as running");
  await store.endRun(1, "js-aaaaaa", { result: { type: "object", value: { rows: [1, 2] } } });
  run = await store.run(1, "js-aaaaaa");
  ok(run.state === "done" && JSON.parse(run.json).value.rows.length === 2 && run.ended >= run.started, "its value is kept when it ends");
  await store.startRun(1, "js-bbbbbb");
  await store.endRun(1, "js-bbbbbb", { result: { type: "string", value: "q".repeat(100) } });
  run = await store.run(1, "js-bbbbbb");
  ok(run.state === "done" && run.cut > 40, "a result over its limit keeps its start and says how long it was");
  await store.startRun(1, "js-cccccc");
  await store.endRun(1, "js-cccccc", { lost: "the page navigated" });
  ok((await store.run(1, "js-cccccc")).state === "lost", "a run whose page went away is recorded as lost");
  ok((await store.run(1, "js-aaaaaa")) === null, "at most `runs` runs per tab: the oldest finished one went");
  await store.forgetTab(1);
  ok((await store.run(1, "js-cccccc")) === null && Object.keys(await store.values(1)).length === 0, "forgetTab clears the tab");
}

section("pure helpers");
{
  ok(usesStore("await familiar.store.set('a', 1)") && usesStore("familiar?.store.set") && !usesStore("myfamiliar.storeroom") && !usesStore("document.title"), "usesStore");
  ok(isRunId("js-k3x9q2m7ab") && !isRunId("js-") && !isRunId("../x"), "isRunId");
  ok(/navigated/.test(lostReason(new Error("Execution context was destroyed."))) && /30 minutes/.test(lostReason(new Error("CDP Runtime.evaluate timed out after 1800000 ms"))), "lostReason");
  const d = { tabs: { 1: { values: {}, runs: { "js-r": { state: "running", started: 0 } }, tokens: [] } } };
  prune(d, RUN_FOLLOW_MS + STORE_LIMITS.maxAgeMs + 1);
  ok(!d.tabs[1], "a run nobody can follow any more is dropped in the end");
}

section("the prelude, run in a page world, through the real content script to the store");
{
  const area = memoryArea();
  const store = createScriptStore(area);
  await store.addToken(1, "fs-tok");
  // content.js on the page; its chrome.runtime.sendMessage reaches the worker's store.
  const sent = [];
  const env = loadContentScript(
    makeDocument(el("body", {}, [])),
    { sendMessage: async (m) => (sent.push(m), m.type === "familiarScriptStore" ? store.write(1, m) : undefined) }
  );
  const page = { document: env.document, JSON, setTimeout, clearTimeout, CustomEvent, Promise, Object, String, TypeError, RangeError };
  vm.createContext(page);
  // Ends with a promise rather than a top-level await (node's vm runs a
  // classic script; Chrome's replMode would take the await as well).
  const code =
    "const rows = [{ id: 1 }, { id: 2 }];\nconst big = (() => { try { familiar.store.set('x', 'y'.repeat(300000)); return 'no throw'; } catch (e) { return e.name; } })();\n" +
    "familiar.store.set('orders', rows).then((kept) => ({ kept, big, n: rows.length }))";
  // The same text the tool evaluates.
  const { source } = scopedSource(code, storePrelude("fs-tok"));
  const value = await vm.runInContext(source, page);
  ok(value && value.kept === true && value.n === 2, `familiar.store.set resolves true once Familiar kept it (${JSON.stringify(value)})`);
  ok(value.big === "RangeError", "a value over the size limit throws at once, in the script");
  ok(sent.length === 1 && sent[0].type === "familiarScriptStore" && sent[0].token === "fs-tok" && sent[0].key === "orders", "one write reached the worker, with its token");
  ok((await store.values(1)).orders.json === '[{"id":1},{"id":2}]', "kept in the extension's storage, as JSON");
  ok(!("familiar" in page), "familiar is not put on the page's window");
  // A page that makes up a token gets nothing in.
  const forged = await new Promise((resolve) => {
    env.document.addEventListener("familiar:store-reply", (e) => resolve(JSON.parse(e.detail)));
    env.document.dispatchEvent(new CustomEvent("familiar:store", { detail: JSON.stringify({ token: "fs-guess", id: "z:1", op: "set", key: "orders", json: "[]" }) }));
  });
  ok(forged.ok === false && (await store.values(1)).orders.json !== "[]", "a made-up token is refused");
}

section("through the tool: a script that outlives its wait, then its value by run_id");
{
  const w = makeWorld(TABS);
  install(w.familiar);
  w.finalize();
  let finish;
  const scriptDone = new Promise((resolve) => (finish = resolve));
  const evals = [];
  w.core.cdp = async (tabId, method, params, opts) => {
    if (method === "Runtime.evaluate" && params.expression === "0") return { result: { type: "number", value: 0 } }; // the page is free: the script waits
    if (method === "Runtime.evaluate") {
      evals.push({ params, opts });
      return scriptDone;
    }
    return {};
  };
  const t0 = Date.now();
  let r = await w.call("javascript_tool", { action: "javascript_exec", text: "await slowFetches()", tabId: 1, timeout_s: 1 });
  const text = w.text(r);
  const id = (/run (js-[a-z0-9]+)/.exec(text) || [])[1];
  ok(Date.now() - t0 < 3000 && r.isError === true && /^Error \[script_timeout\]: The script did not finish \(or its promise did not settle\) within 1 s \(timed out after 1000 ms\)/.test(text), `answers at the wait, not the follow limit (${text.split("\n")[0]})`);
  ok(id && /NOT stopped/.test(text) && new RegExp(`run_id: "${id}"`).test(text) && /familiar\.store\.set/.test(text), "the message gives the run id, says it is still running, and how to keep partial results");
  ok(evals[0].opts.follow === true && evals[0].opts.limitMs === RUN_FOLLOW_MS, "the debugger call is followed for 30 minutes");
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, run_id: id });
  ok(r.isError === true && /^Error \[script_running\]: Script run js-[a-z0-9]+ on tab 1 is still running/.test(w.text(r)), `still running (${w.text(r).split("\n")[0]})`);
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 2, run_id: id });
  ok(/^Error \[unknown_run\]/.test(w.text(r)), "run ids belong to their tab");
  // It ends 300 ms into a check that waits for it.
  setTimeout(() => finish({ result: { type: "object", value: { orders: 83, items: 159 } } }), 300);
  const t1 = Date.now();
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, run_id: id, timeout_s: 5 });
  ok(Date.now() - t1 < 2000 && !r.isError && /"orders":\s*83/.test(allText(r)) && /^Result of script run js-[a-z0-9]+, ended \d+ s after it started: an object with 2 keys, as JSON:$/.test(w.text(r)), `run_id with timeout_s waits for it and gives the value (${allText(r).slice(0, 200)})`);
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, run_id: id });
  ok(/"items":\s*159/.test(allText(r)), "and keeps it for later reads");

  // A run whose page navigated away.
  let fail;
  const gone = new Promise((_, reject) => (fail = reject));
  w.core.cdp = async (tabId, method, params) => (method === "Runtime.evaluate" && params.expression === "0" ? { result: { type: "number", value: 0 } } : method === "Runtime.evaluate" ? gone : {});
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "await longExtraction()", tabId: 1, timeout_s: 1 });
  const id2 = (/run (js-[a-z0-9]+)/.exec(w.text(r)) || [])[1];
  fail(new Error("CDP Runtime.evaluate: Execution context was destroyed."));
  await sleep(20);
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, run_id: id2 });
  ok(/^Error \[run_lost\]: Script run js-[a-z0-9]+ on tab 1 ended without a value: the page navigated/.test(w.text(r)) && /read_store: true/.test(w.text(r)), `lost with the page, and where saved values are (${w.text(r).split("\n")[0]})`);

  // A run that threw after the wait: its error, as page text.
  let finish3;
  const later3 = new Promise((resolve) => (finish3 = resolve));
  w.core.cdp = async (tabId, method, params) => (method === "Runtime.evaluate" && params.expression === "0" ? { result: { type: "number", value: 0 } } : method === "Runtime.evaluate" ? later3 : {});
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "await x()", tabId: 1, timeout_s: 1 });
  const id3 = (/run (js-[a-z0-9]+)/.exec(w.text(r)) || [])[1];
  finish3({ exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: rows is undefined\n    at <anonymous>:3:5" } } });
  await sleep(20);
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, run_id: id3 });
  ok(r.isError === true && /TypeError: rows is undefined \(line 3, column 5\)/.test(w.text(r)), `the error it ended with (${w.text(r).slice(0, 160)})`);

  // Arguments.
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, run_id: "nope" });
  ok(/^Error \[invalid_args\]: run_id is the id/.test(w.text(r)), "a malformed run id is refused");
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, run_id: id, text: "1" });
  ok(/^Error \[invalid_args\]: Pass either text/.test(w.text(r)), "text and run_id together are refused");
}

section("through the tool: familiar.store in a script, read_store, a closed tab");
{
  const w = makeWorld(TABS);
  install(w.familiar);
  w.finalize();
  let expression = "";
  w.core.cdp = async (tabId, method, params) => {
    if (method === "Runtime.evaluate") {
      expression = params.expression;
      return { result: { type: "boolean", value: true } };
    }
    return {};
  };
  let r = await w.call("javascript_tool", { action: "javascript_exec", text: "document.title", tabId: 1 });
  ok(expression === "{document.title\n}", "a script without familiar.store gets no prelude");
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "await familiar.store.set('page1', [1,2,3])", tabId: 1 });
  const token = (/const T="(fs-[a-z0-9]+)"/.exec(expression) || [])[1];
  ok(token && expression.startsWith("{const familiar=") && expression.endsWith("await familiar.store.set('page1', [1,2,3])\n}}"), "a script that uses it gets the prelude, in a block around its own");
  ok(w.log.content.some((m) => m.message && m.message.type === "familiarStoreReady"), "the content script is made ready first");
  // What content.js passes on (sender: the tab's content script).
  const deliver = (msg, tabId = 1) =>
    new Promise((resolve) => {
      const out = w.chrome.runtime.onMessage._emit(msg, { id: w.chrome.runtime.id, tab: { id: tabId } }, resolve);
      if (!out.includes(true)) resolve("not handled");
    });
  ok((await deliver({ type: "familiarScriptStore", token, op: "set", key: "page1", json: "[1,2,3]" })).ok === true, "the write is kept");
  ok((await deliver({ type: "familiarScriptStore", token, op: "set", key: "page2", json: '{"done":true}' })).ok === true, "and another");
  ok((await deliver({ type: "familiarScriptStore", token, op: "set", key: "x", json: "1" }, 2)).ok === false, "the token does not work from another tab");
  // A page load does not touch the store: it is not in the page.
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, read_store: true });
  ok(!r.isError && allText(r).includes('"page1":[1,2,3]') && allText(r).includes('"page2":{"done":true}') && /^Saved values for tab 1 \(familiar\.store\): an object with 2 keys/.test(w.text(r)), `read_store lists the values (${allText(r)})`);
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, store_key: "page2" });
  ok(allText(r).includes('{"done":true}') && !allText(r).includes("page1"), "store_key reads one value");
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, store_key: "nope" });
  ok(/^Error \[no_such_key\]/.test(w.text(r)), "a key that is not there");
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 2, read_store: true });
  ok(/^Error \[store_empty\]: Nothing is stored for tab 2/.test(w.text(r)), "another tab has its own (empty) store");
  w.chrome.tabs.onRemoved._emit(1, {});
  await sleep(10);
  r = await w.call("javascript_tool", { action: "javascript_exec", tabId: 1, read_store: true });
  ok(/^Error \[store_empty\]/.test(w.text(r)), "closing the tab clears its store");
  // Kept in extension storage, not in the page.
  ok(Object.keys(w.chrome.storage.session._data).includes("familiar_script_store_v1"), "the store lives in storage.session");
}

done();
process.exit(process.exitCode || 0);
