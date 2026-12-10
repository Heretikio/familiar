// Session audit, worker side: injection, action log, sessions keyed by our
// session id, ingest and the size cap, tab close, disable, idle reaping,
// checkpoints (single and chunked, written by the real host module), read
// side, and that no audit failure ever reaches a tool call.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { auditWorld } from "./_world.mjs";
import * as audit from "../../extension/audit/index.js";
import { memoryStore } from "../../extension/audit/store.js";
import { handleChunk } from "../../host/native/audit.js";

let clock = 1_700_000_000_000;
const now = () => clock;

function fresh(opts = {}) {
  const w = auditWorld();
  globalThis.chrome = w.chrome;
  const store = memoryStore();
  audit.configureForTest({ store, now, enabled: true, checkpointDelayMs: 60_000, ...opts });
  return { w, store };
}

const req = (n, client = 3) => `h${client}_${n}`;
const call = (tool, args, { requestId = req(1), session = "sess-A", sessionName = "Agent A", post } = {}) =>
  audit.noteToolCall({ requestId, msg: { session, sessionName }, tool, args, summary: `summary of ${tool}`, post });

section("off: nothing is injected, logged or stored");
{
  const { w, store } = fresh({ enabled: false });
  w.addTab(1);
  const r = await call("computer", { action: "screenshot", tabId: 1 });
  ok(r === null, "noteToolCall returns null");
  ok(w.calls.executeScript.length === 0 && w.calls.sendMessage.length === 0, "the tab is not touched");
  ok(store.sessions.size === 0 && store.streams.size === 0, "nothing stored");
  ok(audit.isEnabled() === false, "isEnabled is false");
}

section("on: first call on a tab injects and records");
let firstStream;
{
  const { w, store } = fresh();
  w.addTab(1, { url: "https://shop.test/cart", title: "Cart" });
  const sid = await call("computer", { action: "left_click", tabId: 1, coordinate: [1, 2] });
  ok(typeof sid === "string" && sid.startsWith("sess-A_"), `session id is keyed by our session id (${sid})`);
  ok(w.calls.sendMessage[0] && w.calls.sendMessage[0].msg.type === "audit_ping", "asks the page first with audit_ping");
  const files = w.calls.executeScript.find((c) => c.files);
  ok(files && files.files.join(",") === "vendor/rrweb.umd.min.js,audit/inject.js", "injects rrweb then inject.js together");
  const start = w.calls.executeScript.find((c) => c.func);
  ok(start && start.args[1] && start.args[1].maskInputs === false, "starts with maskInputs false");
  ok(w.tab(1).isRecording, "rrweb.record is running in the page");
  const opts = w.tab(1).doc.recorder.options;
  ok(opts.recordCanvas === false && opts.collectFonts === false && opts.inlineStylesheet === true && opts.maskAllInputs === false, "record options: no canvas, no fonts, inline styles, inputs unmasked");
  ok(opts.sampling.mousemove === 50 && opts.sampling.scroll === 100 && opts.sampling.media === 800 && opts.sampling.input === "last" && opts.sampling.mouseInteraction === true, "sampling as specified");
  const [stream] = [...store.streams.values()];
  firstStream = stream.streamId;
  ok(/^s1_\d+$/.test(stream.streamId), `stream id format s<tab>_<ms> (${stream.streamId})`);
  ok(stream.url === "https://shop.test/cart" && stream.title === "Cart", "stream keeps the tab URL and title");
  ok(stream.endedAt === null && stream.truncated === false && stream.seqCount === 0 && stream.bytes === 0 && stream.events === 0, "fresh counters");
  const session = store.sessions.get(sid);
  ok(session.sessionKey === "sess-A" && session.clientId === "3" && session.sessionName === "Agent A", "session keeps our key, the host client id and the name");
  const a = session.actions[0];
  ok(a.tool === "computer" && a.action === "left_click" && a.tabId === 1 && a.streamId === stream.streamId && a.detail === "summary of computer" && a.t === clock, "action entry has t, tool, action, tabId, streamId, detail");

  clock += 1000;
  const sid2 = await call("computer", { action: "type", tabId: 1 }, { requestId: req(2) });
  ok(sid2 === sid, "a second call joins the same session");
  ok(w.calls.executeScript.filter((c) => c.files).length === 1, "the page answers the ping, so no second injection");
  ok(store.sessions.get(sid).actions[1].streamId === stream.streamId, "same stream");

  section("ingest: page batches reach the stream");
  w.tab(1).emit(45);
  w.tab(1).tickFlush();
  const results = await w.deliver(audit);
  ok(results.length === 2 && results.every((r) => r.stored), "a flush at 40 events and one on the interval");
  const s2 = store.streams.get(stream.streamId);
  ok(s2.seqCount === 2 && s2.events === 45 && s2.bytes > 0, "seqCount, events and bytes are counted");
  ok(s2.lastEventAt === clock, "lastEventAt updated");
  const chunks = await store.chunksOf(stream.streamId);
  ok(chunks.length === 2 && chunks[0].seq === 0 && chunks[1].seq === 1 && chunks[0].events.length === 40, "chunks stored under [streamId, seq]");

  w.tab(1).emit(3);
  w.tab(1).pagehide();
  w.tab(1).emit(2);
  w.tab(1).hide();
  const r3 = await w.deliver(audit);
  ok(r3.length === 2 && r3.every((r) => r.stored), "pagehide and becoming hidden both flush");

  section("navigation makes a new stream");
  w.tab(1).navigate("https://shop.test/pay", "Pay");
  clock += 1000;
  await call("computer", { action: "left_click", tabId: 1 }, { requestId: req(3) });
  const ids = [...store.streams.keys()];
  ok(ids.length === 2, "two streams for one tab");
  const read = await audit.readSession(sid);
  ok(read.segments.length === 2 && read.segments[0].streamId !== read.segments[1].streamId, "two segments in the read session");
  ok(read.streams[firstStream].events.length === 50, "read session concatenates every chunk in seq order");
  ok(read.streams[firstStream].events[0].data.n === 0 && read.streams[firstStream].events[49].data.n === 49, "events in order");

  section("tab removed");
  await audit.tabRemoved(1);
  ok([...store.streams.values()].every((s) => s.endedAt === clock), "every open stream of the tab ends");

  section("list sessions");
  w.addTab(2, { url: "https://docs.test/a", title: "Docs" });
  clock += 1000;
  await call("navigate", { url: "https://docs.test/a", tabId: 2 }, { requestId: req(4) });
  const list = await audit.listSessions();
  ok(list.length === 1, "one session");
  const sum = list[0];
  ok(sum.actionCount === 4 && sum.segmentCount === 3 && sum.tabs === 2, "counts: actions, segments, distinct tabs");
  ok(sum.journey.join(" ") === "shop.test docs.test", `journey collapses consecutive hosts (${sum.journey.join(" > ")})`);
  ok(sum.title === "Cart" && sum.url === "https://shop.test/cart", "title and url from the first stream that has them");

  section("delete session");
  ok(await audit.deleteSession(sid), "deleted");
  ok(store.sessions.size === 0 && store.streams.size === 0 && store.chunks.size === 0, "session, streams and chunks are gone");
  ok((await audit.readSession(sid)) === null, "reading it gives null");
}

section("session keys and the 30 minute rule");
{
  const { w, store } = fresh();
  w.addTab(1);
  const a = await call("tabs_context_mcp", {}, { requestId: req(1, 3), session: "S1" });
  const b = await call("tabs_context_mcp", {}, { requestId: req(1, 9), session: "S1" });
  ok(a && a === b, "two host clients with the same session id share one audit");
  const c = await call("tabs_context_mcp", {}, { requestId: req(1, 4), session: null });
  ok(c && c.startsWith("client-4_"), `no session id: the host's client-<n> fallback (${c})`);
  const d = await call("tabs_context_mcp", {}, { requestId: "plain", session: null });
  ok(d === null, "no prefix and no session: not audited");
  const e = await call("tabs_context_mcp", {}, { requestId: "plain", session: "../../etc" });
  ok(e && !e.includes("/") && !e.startsWith("."), `odd session ids are made folder safe (${e})`);
  ok(store.sessions.get(a).actions[0].streamId === null && store.sessions.get(a).actions[0].tabId === null, "a call without tabId logs null tab and stream");

  clock += 29 * 60 * 1000;
  ok((await call("tabs_context_mcp", {}, { session: "S1" })) === a, "29 minutes later: same audit");
  clock += 31 * 60 * 1000;
  const f = await call("tabs_context_mcp", {}, { session: "S1" });
  ok(f && f !== a, "after 31 idle minutes: a new audit");

  // The worker was evicted: the cache is empty, the store still knows.
  audit.configureForTest({ store, now, enabled: true, checkpointDelayMs: 60_000 });
  clock += 1000;
  ok((await call("tabs_context_mcp", {}, { session: "S1" })) === f, "after a worker restart the latest audit is found again");

  const long = await call("javascript_tool", { text: "x" }, { session: "S2" });
  ok(long, "logged");
  ok(store.sessions.get(long).actions[0].detail === "summary of javascript_tool", "detail is the argument summary");
  await audit.noteAction({ key: "S2", tool: "x", detail: "y".repeat(500) });
  ok(store.sessions.get(long).actions[1].detail.length === 200, "detail is cut to 200 characters");
}

section("positional call form (the worker's dispatch hook)");
{
  const { w, store } = fresh();
  w.addTab(1);
  const posted = [];
  const sid = await audit.noteAction("sess-P", "computer", "left_click", 1, "coordinate=[1,2]", (m) => posted.push(m));
  ok(sid && sid.startsWith("sess-P_"), "noteAction(key, tool, action, tabId, detail, post) works");
  const a = store.sessions.get(sid).actions[0];
  ok(a.tool === "computer" && a.action === "left_click" && a.tabId === 1 && /^s1_/.test(a.streamId) && a.detail === "coordinate=[1,2]", "fields land in the action entry");
  await audit.flushCheckpoints();
  ok(posted.length === 1 && posted[0].type === "save_audit", "the post function is used for the checkpoint");
}

section("restricted pages");
{
  const { w, store } = fresh();
  w.addTab(7, { restricted: true });
  const sid = await call("computer", { action: "screenshot", tabId: 7 });
  ok(sid, "the action is still logged");
  ok(store.sessions.get(sid).actions[0].streamId === null, "with streamId null");
  ok(store.streams.size === 0, "no stream stored");
}

section("ingest rules");
{
  const { w, store } = fresh({ streamByteCap: 2000 });
  w.addTab(1);
  ok((await audit.ingest({ type: "audit_events", streamId: "s9_1", seq: 0, events: [{ a: 1 }] })).reason === "unknown-stream", "unknown stream: dropped");
  ok(store.streams.size === 0 && store.chunks.size === 0, "no record created for it");
  ok((await audit.ingest({ type: "audit_events", streamId: "", seq: 0, events: [{}] })).stored === false, "no stream id: ignored");
  ok((await audit.ingest({ type: "audit_events", streamId: "x", seq: 0, events: [] })).stored === false, "empty events: ignored");
  ok((await audit.ingest({ type: "audit_events", streamId: "x", seq: 0, events: "no" })).stored === false, "events not an array: ignored");

  await call("computer", { action: "left_click", tabId: 1 });
  const [stream] = [...store.streams.keys()];
  w.tab(1).emit(5, 100);
  w.tab(1).tickFlush();
  const r1 = await w.deliver(audit);
  ok(r1[0].stored, "a small batch is stored");
  w.tab(1).emit(20, 100);
  w.tab(1).tickFlush();
  const r2 = await w.deliver(audit);
  ok(r2[0].reason === "cap", "a batch past the cap is refused");
  const s = store.streams.get(stream);
  ok(s.truncated === true && s.endedAt === clock, "the stream is marked truncated and ended");
  w.tab(1).emit(1, 1);
  w.tab(1).tickFlush();
  const r3 = await w.deliver(audit);
  ok(r3[0].reason === "truncated", "later batches are dropped");
  ok(store.chunks.size === 1, "only the first batch was stored");

  ok(audit.claimRuntimeMessage({ type: "audit_events", streamId: stream, seq: 9, events: [{}] }) === true, "claimRuntimeMessage claims audit_events");
  ok(audit.claimRuntimeMessage({ type: "other" }) === false && audit.claimRuntimeMessage(null) === false, "and nothing else");
}

section("ingest waits for the enabled flag on a fresh worker");
{
  const { w, store } = fresh();
  w.addTab(1);
  await call("computer", { action: "left_click", tabId: 1 });
  const [stream] = [...store.streams.keys()];
  audit.configureForTest({ store, now, enabled: null });
  const pending = audit.ingest({ type: "audit_events", streamId: stream, seq: 0, events: [{ timestamp: 1 }] });
  await new Promise((r) => setTimeout(r, 20));
  audit.setEnabled(true);
  ok((await pending).stored === true, "a batch that arrives before hydration is kept once auditing turns out to be on");
  audit.setEnabled(false);
  ok((await audit.ingest({ type: "audit_events", streamId: stream, seq: 1, events: [{ timestamp: 2 }] })).reason === "disabled", "after auditing is turned off, batches are dropped");
}

section("turning auditing off stops recorders");
{
  const { w, store } = fresh();
  w.addTab(1);
  w.addTab(2);
  await call("computer", { action: "left_click", tabId: 1 });
  await call("computer", { action: "left_click", tabId: 2 });
  audit.setEnabled(false);
  await new Promise((r) => setTimeout(r, 30));
  const streams = [...store.streams.values()];
  ok(streams.length === 2 && streams.every((s) => s.endedAt === clock && s.endedReason === "disabled"), "open streams end with reason disabled");
  ok(!w.tab(1).isRecording && !w.tab(2).isRecording, "page recorders are stopped");
  ok((await w.chrome.tabs.sendMessage(1, { type: "audit_ping" })).streamId === null, "the page answers the ping with null");
}

section("idle reaping");
{
  const { w, store } = fresh();
  w.addTab(1);
  w.addTab(2);
  await call("computer", { action: "left_click", tabId: 1 });
  clock += 20 * 60 * 1000;
  await call("computer", { action: "left_click", tabId: 2 });
  clock += 11 * 60 * 1000;
  const ended = await audit.endQuietStreams();
  ok(ended.length === 1 && ended[0].startsWith("s1_"), "only the stream idle for over 30 minutes is reaped");
  const s = [...store.streams.values()].find((x) => x.tabId === 1);
  ok(s.endedReason === "idle" && s.endedAt === clock, "it is marked idle and ended");
  ok(!w.tab(1).isRecording && w.tab(2).isRecording, "its page recorder is stopped, the other keeps going");
}

section("a deleted audit gets a fresh recording on the next action");
{
  const { w, store } = fresh();
  w.addTab(1);
  const sid = await call("computer", { action: "left_click", tabId: 1 });
  const [first] = [...store.streams.keys()];
  await audit.deleteSession(sid);
  clock += 1000;
  const sid2 = await call("computer", { action: "left_click", tabId: 1 });
  const [second] = [...store.streams.keys()];
  ok(second && second !== first, "a new stream id after the record was deleted");
  ok(store.sessions.get(sid2).actions.at(-1).streamId === second, "the action points at the new stream");
  ok(w.tab(1).isRecording, "the page records again");
}

section("checkpoints");
{
  const { w } = fresh({ checkpointDelayMs: 40 });
  w.addTab(1);
  const posted = [];
  const post = (m) => posted.push(m);
  const sid = await call("computer", { action: "left_click", tabId: 1 }, { post });
  await call("computer", { action: "type", tabId: 1 }, { post });
  w.tab(1).emit(3);
  w.tab(1).tickFlush();
  await w.deliver(audit);
  ok(posted.length === 0, "nothing is posted before the delay");
  await new Promise((r) => setTimeout(r, 120));
  ok(posted.length === 1, "one checkpoint for several actions (debounced)");
  const m = posted[0];
  ok(m.type === "save_audit" && m.session_id === sid, "save_audit with the session id");
  ok(m.payload && m.payload.session.sessionId === sid && m.payload.segments.length === 1, "payload has session and segments");
  const streamId = m.payload.segments[0].streamId;
  ok(m.payload.streams[streamId].events.length === 3, "payload has the stream with its events");

  ok((await audit.checkpoint(sid)).sent === false, "no post function: nothing is sent");
  ok((await audit.checkpoint("nope", post)).sent === false, "unknown session: nothing is sent");
}

section("large checkpoints are chunked and the host rebuilds the same file");
{
  const { w, store } = fresh({ singleSaveMaxChars: 100, saveChunkChars: 777 });
  w.addTab(1, { title: "Unicode é😀 title" });
  const sid = await call("computer", { action: "left_click", tabId: 1 });
  w.tab(1).emit(30, 50);
  w.tab(1).tickFlush();
  await w.deliver(audit);
  const posted = [];
  const r = await audit.checkpoint(sid, (m) => posted.push(m));
  ok(r.sent && r.mode === "chunked" && posted.length > 3, `sent as ${posted.length} chunks`);
  ok(posted.every((m) => m.type === "save_audit_chunk" && m.session_id === sid && m.save_id === posted[0].save_id), "same session and save id on every chunk");
  ok(posted.every((m, i) => m.index === i), "indices run 0..n-1");
  ok(posted.filter((m) => m.last).length === 1 && posted.at(-1).last === true, "only the final chunk is marked last");
  ok(posted.every((m) => m.data.length <= 777), "no chunk is longer than the chunk size");
  const payload = await audit.readSession(sid, store);
  const joined = posted.map((m) => m.data).join("");
  ok(joined === JSON.stringify(payload, null, 2), "joined chunks equal the pretty JSON of the payload");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-audit-"));
  const outcomes = posted.map((m) => handleChunk(m, { configDir: dir }));
  ok(outcomes.at(-1) === "written", "the host writes the file on the last chunk");
  const file = path.join(dir, "audits", sid, "audit.json");
  ok(fs.readFileSync(file, "utf8") === JSON.stringify(payload, null, 2), "the file on disk is the same pretty JSON save_audit writes");
  ok(fs.readdirSync(path.dirname(file)).length === 1, "no partial file is left behind");
  fs.rmSync(dir, { recursive: true, force: true });
}

section("pretty JSON pieces match JSON.stringify exactly");
{
  const tricky = {
    a: [1, undefined, () => 1, { b: undefined, c: [[], {}, [[[[1, { d: "x\ny" }]]]]] }],
    e: "  😀 \"q\"",
    f: null,
    g: undefined,
    h: { toJSON: () => ({ i: 1 }) },
    streams: { s1: { events: [{ deep: { deeper: [1, 2, { k: "v" }] } }, { x: 1 }] } }
  };
  ok([...audit.prettyJsonPieces(tricky)].join("") === JSON.stringify(tricky, null, 2), "nested objects, arrays, undefined, functions, toJSON, unicode");
  ok([...audit.prettyJsonPieces([])].join("") === "[]" && [...audit.prettyJsonPieces({})].join("") === "{}", "empty containers");
  const msgs = [...audit.saveMessages("s", { session: {}, segments: [], streams: {} }, { singleMaxChars: 0, chunkChars: 4 })];
  ok(msgs.map((m) => m.data).join("") === JSON.stringify({ session: {}, segments: [], streams: {} }, null, 2) && msgs.at(-1).last, "tiny chunk size still reassembles");
  const surrogate = [...audit.saveMessages("s", { session: { t: "😀😀😀" }, segments: [], streams: {} }, { singleMaxChars: 0, chunkChars: 17 })];
  ok(surrogate.every((m) => !/[\ud800-\udbff]$/.test(m.data)), "a chunk never ends inside a surrogate pair");
}

section("audit failures never reach the tool call");
{
  const broken = new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error("database exploded");
      }
    }
  );
  const w = auditWorld();
  globalThis.chrome = w.chrome;
  w.addTab(1);
  audit.configureForTest({ store: broken, now, enabled: true });
  let threw = false;
  let r;
  try {
    r = await call("computer", { action: "left_click", tabId: 1 });
  } catch {
    threw = true;
  }
  ok(!threw && r === null, "noteToolCall resolves null when the store throws");
  ok((await audit.ingest({ type: "audit_events", streamId: "s1_1", seq: 0, events: [{}] })).stored === false, "ingest reports instead of throwing");
  await audit.tabRemoved(1);
  ok(true, "tabRemoved does not throw");
  ok((await audit.endQuietStreams()).length === 0, "endQuietStreams does not throw");

  // A dispatch shaped like the worker's: the audit step must not change the result.
  const handler = async (args) => ({ content: [{ type: "text", text: `clicked ${args.tabId}` }] });
  async function dispatch(id, tool, args, msg) {
    try {
      await audit.noteToolCall({ requestId: id, msg, tool, args, summary: "s", post: () => {} });
    } catch {}
    return handler(args);
  }
  const res = await dispatch("h1_1", "computer", { action: "left_click", tabId: 1 }, { session: "S" });
  ok(res.content[0].text === "clicked 1", "the tool result is unchanged");

  globalThis.chrome = undefined;
  audit.configureForTest({ store: memoryStore(), now, enabled: true });
  ok((await audit.ensureStream(1)) === null, "ensureStream without chrome returns null");
}

audit.configureForTest({ enabled: false });
done();
