// Session audit, page side (extension/audit/inject.js) run in a node vm
// context standing in for a tab's isolated world.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = fs.readFileSync(path.join(ROOT, "extension/audit/inject.js"), "utf8");

function page({ rrweb = true, recordThrows = false } = {}) {
  const sent = [];
  const listeners = [];
  const intervals = new Map();
  let nextId = 1;
  const rec = { emit: null, stops: 0, options: null };
  let sendThrows = false;
  const win = {
    console,
    document: { visibilityState: "visible", addEventListener() {} },
    addEventListener() {},
    setInterval(fn) {
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    chrome: {
      runtime: {
        sendMessage(m) {
          if (sendThrows) throw new Error("Extension context invalidated.");
          sent.push(JSON.parse(JSON.stringify(m)));
          return Promise.reject(new Error("no receiver"));
        },
        onMessage: { addListener: (fn) => listeners.push(fn) }
      }
    }
  };
  if (rrweb) {
    win.rrweb = {
      record(o) {
        if (recordThrows) throw new Error("record broke");
        rec.emit = o.emit;
        rec.options = o;
        return () => {
          rec.stops++;
          rec.emit = null;
        };
      }
    };
  }
  win.window = win;
  const ctx = vm.createContext(win);
  const run = (code) => vm.runInContext(code, ctx);
  run(SRC);
  const message = (msg) => {
    let answer;
    let answered = false;
    const returns = listeners.map((fn) =>
      fn(msg, {}, (r) => {
        answered = true;
        answer = r;
      })
    );
    return { answered, answer, returns };
  };
  return {
    run,
    win,
    sent,
    rec,
    listeners,
    intervals,
    message,
    tick: () => [...intervals.values()].forEach((f) => f()),
    setSendThrows: (v) => (sendThrows = v)
  };
}

section("load guard");
{
  const p = page();
  p.run(SRC);
  ok(p.listeners.length === 1, "a second injection into the same document does nothing");
  ok(p.win.__familiarAuditReady === true, "guard flag set on the isolated-world window");
}

section("start");
{
  const p = page();
  const r = p.run(`__familiarAuditStart("s1_10", { maskInputs: false })`);
  ok(r.ok === true && r.streamId === "s1_10" && !r.already, "starts and reports the stream id");
  const again = p.run(`__familiarAuditStart("s1_99", {})`);
  ok(again.ok === true && again.already === true && again.streamId === "s1_10", "already recording: same id, marked already");
  ok(p.rec.options.maskAllInputs === false, "maskAllInputs follows maskInputs");

  const masked = page();
  masked.run(`__familiarAuditStart("s2_1", { maskInputs: true })`);
  ok(masked.rec.options.maskAllInputs === true, "maskInputs true masks all inputs");
  {
    // What rrweb keeps of an input's value goes through maskInputFn.
    const fn = p.rec.options.maskInputFn;
    const el = (type, autocomplete) => ({ tagName: "INPUT", type, getAttribute: (k) => (k === "autocomplete" ? autocomplete ?? null : k === "type" ? type : null) });
    ok(p.rec.options.maskInputOptions.input === true && typeof fn === "function", "every input goes through the mask");
    ok(fn("hunter2", el("password")) === "(typed 7 characters, hidden)", "a password keeps only its length");
    ok(fn("123456", el("text", "one-time-code")) === "(typed 6 characters, hidden)", "a one-time code too");
    ok(fn("s3cret!", el("text", "username current-password")) === "(typed 7 characters, hidden)", "autocomplete current-password among other tokens");
    ok(fn("Ada", el("text", "name")) === "Ada", "an ordinary field keeps its text");
    ok(masked.rec.options.maskInputFn("Ada", el("text")) === "***" && masked.rec.options.maskInputFn("pw", el("password")) === "(typed 2 characters, hidden)", "masking all inputs: stars, secrets still the placeholder");
  }

  const none = page({ rrweb: false });
  ok(none.run(`__familiarAuditStart("s3_1", {})`).ok === false, "no rrweb global: failure");
  const broken = page({ recordThrows: true });
  const b = broken.run(`__familiarAuditStart("s4_1", {})`);
  ok(b.ok === false && /record broke/.test(b.error), "record throws: failure with the message");
  ok(broken.message({ type: "audit_ping" }).answer.streamId === null, "and the page is not left recording");
}

section("batching");
{
  const p = page();
  p.run(`__familiarAuditStart("s1_10", {})`);
  for (let i = 0; i < 39; i++) p.rec.emit({ type: 3, timestamp: i });
  ok(p.sent.length === 0, "39 events stay buffered");
  p.rec.emit({ type: 3, timestamp: 39 });
  ok(p.sent.length === 1 && p.sent[0].events.length === 40, "the 40th event flushes a batch of 40");
  ok(p.sent[0].type === "audit_events" && p.sent[0].streamId === "s1_10" && p.sent[0].seq === 0, "message shape and seq 0");
  p.rec.emit({ type: 3, timestamp: 40 });
  p.tick();
  ok(p.sent.length === 2 && p.sent[1].seq === 1 && p.sent[1].events.length === 1, "the interval flushes the rest with the next seq");
  p.tick();
  ok(p.sent.length === 2, "an empty buffer sends nothing");
}

section("ping");
{
  const p = page();
  let r = p.message({ type: "audit_ping" });
  ok(r.answered && r.answer.streamId === null, "not recording: answers null");
  p.run(`__familiarAuditStart("s1_10", {})`);
  r = p.message({ type: "audit_ping" });
  ok(r.answer.streamId === "s1_10", "recording: answers the stream id");
  r = p.message({ type: "getRefCoordinates", ref: "x" });
  ok(!r.answered && r.returns.every((x) => x !== true), "other messages are not answered and not held open");
}

section("stop");
{
  const p = page();
  p.run(`__familiarAuditStart("s1_10", {})`);
  p.rec.emit({ type: 2, timestamp: 1 });
  const r = p.run(`__familiarAuditStop()`);
  ok(r.ok && r.streamId === "s1_10", "stop reports the stream id");
  ok(p.sent.length === 1 && p.sent[0].events.length === 1, "stop flushes first");
  ok(p.rec.stops === 1 && p.intervals.size === 0, "rrweb stopped and the interval cleared");
  ok(p.message({ type: "audit_ping" }).answer.streamId === null, "the id is forgotten");
  const again = p.run(`__familiarAuditStart("s1_20", {})`);
  ok(again.ok && again.streamId === "s1_20" && !again.already, "it can start again with a new id");
  p.rec.emit({ type: 2, timestamp: 2 });
  p.tick();
  ok(p.sent.at(-1).seq === 0 && p.sent.at(-1).streamId === "s1_20", "seq restarts at 0 for the new stream");
}

section("extension context gone");
{
  const p = page();
  p.run(`__familiarAuditStart("s1_10", {})`);
  p.rec.emit({ type: 3, timestamp: 1 });
  p.setSendThrows(true);
  p.tick();
  ok(p.rec.stops === 1 && p.intervals.size === 0, "a throwing sendMessage tears the recorder down");
  ok(p.message({ type: "audit_ping" }).answer.streamId === null, "and the page no longer claims a stream");
}

done();
