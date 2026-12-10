// The recorder's offscreen document (extension/recorder/offscreen.js) in
// node, with an in-memory IndexedDB, a fake microphone and encoder, and a
// mocked speech-to-text endpoint. Checks the command protocol, the trace it
// assembles at stop, transcription statuses and retranscription.
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { fakeIndexedDB } from "./_fake-idb.mjs";

// ---- fake microphone and encoder ------------------------------------------------
let micAllowed = true;
let chunkBytes = 50;
class FakeRecorder {
  static isTypeSupported() {
    return true;
  }
  constructor(stream, opts) {
    this.stream = stream;
    this.opts = opts;
    this.state = "inactive";
  }
  start(slice) {
    this.slice = slice;
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    setTimeout(() => {
      if (chunkBytes) this.ondataavailable({ data: new Blob([new Uint8Array(chunkBytes)], { type: "audio/webm" }) });
      this.onstop();
    }, 5);
  }
}

const chrome = mockChrome();
globalThis.chrome = chrome;
globalThis.indexedDB = fakeIndexedDB();
globalThis.MediaRecorder = FakeRecorder;
let stoppedTracks = 0;
Object.defineProperty(globalThis, "navigator", {
  value: {
    mediaDevices: {
      getUserMedia: async () => {
        if (!micAllowed) {
          const e = new Error("Permission denied");
          e.name = "NotAllowedError";
          throw e;
        }
        return { getTracks: () => [{ stop: () => stoppedTracks++ }] };
      }
    }
  },
  configurable: true
});
let copied = null;
globalThis.document = {
  body: { appendChild() {} },
  createElement: () => ({ setAttribute() {}, style: {}, select() {}, remove() {}, set value(v) { copied = v; } }),
  execCommand: (c) => c === "copy"
};

// Speech-to-text endpoint.
const sttCalls = [];
let sttReply = () => ({ status: 200, body: { text: "hello there", duration: 3, segments: [{ start: 0, end: 1, text: " warm-up " }, { start: 2.6, end: 4, text: " search for shoes " }] } });
globalThis.fetch = async (url, init) => {
  sttCalls.push({ url, init });
  const r = sttReply(init);
  return { ok: r.status < 300, status: r.status, json: async () => r.body, text: async () => JSON.stringify(r.body) };
};

const { frameSize } = await import("../../extension/recorder/offscreen.js");

section("frames are stored at a readable size");
{
  // A 2x display: the capture is 2360x1600 device pixels of a page 1180 CSS px wide.
  const a = frameSize(2360, 1600, 1180);
  ok(a.w === 1180 && a.h === 800, `the page's own CSS width (${a.w}x${a.h})`);
  const b = frameSize(5120, 2880, 2560);
  ok(b.w === 1280 && b.h === 720, `capped at 1280 wide (${b.w}x${b.h})`);
  const c = frameSize(800, 600, null);
  ok(c.w === 800 && c.h === 600, "no viewport known: the capture's size, never upscaled");
  ok(frameSize(2360, 1600, 1180).w > 240, "far larger than the old 240-px-high thumbnails");
}
const send = (cmd, extra = {}) => chrome.runtime.sendMessage({ __familiar_offscreen: true, cmd, ...extra });

section("protocol");
let r = await send("nonsense");
ok(r && r.ok === false && /unknown/.test(r.error), "unknown command answered with an error");
const plain = chrome._events.runtimeMessage._emit({ cmd: "stop" }, {}, () => {});
ok(plain.every((x) => x !== true), "messages without the offscreen marker are ignored");
r = await send("stop");
ok(r.ok === false, "stop with nothing running is an error");
r = await send("event", { event: { t: 1, action: "x" } });
ok(r.ok === false, "events are ignored when nothing runs");

section("microphone refused");
micAllowed = false;
r = await send("start", { recording_id: "rec_nomic000", started_at: Date.now(), apiKey: "k", url0: null });
ok(!r.ok && /options page/.test(r.error), "a refusal points at the options page");
ok(r.mic && r.mic.kind === "denied" && /not allowed/.test(r.mic.reason), "and tells the worker it is a permission it can ask for");
r = await send("start", { recording_id: "rec_noaudio0", started_at: Date.now(), apiKey: "", url0: null, noAudio: true });
ok(r.ok === true && r.audio === false, "noAudio: the recording starts without the microphone");
await send("event", { event: { __familiar: "behavior_event", t: Date.now(), action: "left_click" } });
const quiet = await send("stop");
ok(quiet.ok && quiet.bundle && quiet.bundle.trace.behavior.length === 1, "and keeps clicks, with no audio");
micAllowed = true;

section("a recording");
const t0 = Date.now();
r = await send("start", { recording_id: "rec_aaaaaaaa", started_at: t0, apiKey: "sk-1", url0: "https://shop.test/" });
ok(r.ok === true, "start succeeded after warm-up");
const again = await send("start", { recording_id: "rec_bbbbbbbb", started_at: Date.now(), apiKey: "", url0: null });
ok(again.ok === false && again.already === true && again.session.recording_id === "rec_aaaaaaaa" && again.session.started_at >= t0 + 2400, "a second start is refused with the live session (clock zero moved past warm-up)");
const zero = again.session.started_at;
await send("event", { event: { __familiar: "behavior_event", t: zero + 2000, tab: 7, frame: 0, action: "left_click", command: { tool: "computer", input: { action: "left_click", coordinate: [1, 2] } } } });
await send("event", { event: { __familiar: "behavior_event", t: zero + 500, tab: 7, frame: 0, action: "left_click_drag", t_down: zero + 500, t_up: zero + 900, command: { tool: "computer", input: { action: "left_click_drag", start_coordinate: [0, 0], coordinate: [9, 9] } } } });
await send("cursor", { points: [{ t: zero - 100, x: 1, y: 1 }, { t: zero + 10.4, x: 3.6, y: 4.2 }] });
await send("cursor", { points: [] });
r = await send("stop");
ok(r.ok && r.bundle && r.bundle.schema === "v0" && r.bundle.recording_id === "rec_aaaaaaaa", "stop returns the bundle");
const tr = r.bundle.trace;
ok(tr.started_at === zero && typeof tr.ended_at === "number" && tr.url0 === "https://shop.test/" && tr.transcript_status === "pending" && tr.cognitive.length === 0, "trace header");
ok(tr.behavior.length === 2 && tr.behavior[0].action === "left_click_drag" && tr.behavior[0].t === 500 && tr.behavior[1].t === 2000, "behavior on the shared clock, sorted");
ok(tr.behavior[0].t_down === 500 && tr.behavior[0].t_up === 900, "drag times on the shared clock");
ok(!("__familiar" in tr.behavior[0]) && !("seq" in tr.behavior[0]), "routing marker and store key removed");
ok(tr.cursor.length === 1 && tr.cursor[0].t === 10 && tr.cursor[0].x === 4 && tr.cursor[0].y === 4, "cursor: early point dropped, rounded");
ok(stoppedTracks === 1, "microphone released");
ok(r.bundle.audioFiles.length === 1 && r.bundle.audioFiles[0].name === "audio/000.webm" && r.bundle.audioFiles[0].size === 50, "one audio segment listed");

r = await send("audio_slice", { index: 0, start: 10, len: 20 });
ok(r.ok && Buffer.from(r.b64, "base64").length === 20, "audio_slice returns the requested bytes");

const dbs = globalThis.indexedDB._dbs.get("familiar-recorder");
let rec = dbs.stores.get("sessions").rows.get("rec_aaaaaaaa");
ok(rec && rec.transcriptStatus === "pending" && rec.events === 2 && rec.clipStarts.length === 1 && rec.trace, "session record written at stop");

r = await send("transcribe");
ok(r.ok && r.transcript_status === "ok" && r.transcript_segments.length === 1 && r.transcript_segments[0].status === "ok", "transcription ok");
const seg0 = rec.clipStarts[0].beganAt;
const off = seg0 - zero;
ok(r.cognitive.length === 2 || r.cognitive.length === 1, "utterances built");
const last = r.cognitive[r.cognitive.length - 1];
ok(last.text === "search for shoes" && last.t === Math.max(0, Math.round(2600 + off)), "utterance text trimmed and shifted by the segment start");
ok(r.cognitive.every((u) => u.end > 0 && u.t >= 0), "warm-up speech dropped or clamped");
ok(typeof r.summary === "string" && /shop\.test/.test(r.summary), "summary names the site");
ok(sttCalls.at(-1).init.headers.Authorization === "Bearer sk-1", "the key from start is used");
rec = dbs.stores.get("sessions").rows.get("rec_aaaaaaaa");
ok(rec.transcriptStatus === "ok" && rec.trace.transcript_status === "ok" && rec.utterances === r.cognitive.length, "session record updated");
r = await send("transcribe");
ok(r.ok === false, "the pending stop is gone after transcription");

r = await send("set_path", { recording_id: "rec_aaaaaaaa", path: "/cfg/recordings/rec_aaaaaaaa" });
ok(r.ok && dbs.stores.get("sessions").rows.get("rec_aaaaaaaa").path === "/cfg/recordings/rec_aaaaaaaa", "set_path stored");
r = await send("copy", { text: "reference text" });
ok(r.ok && copied === "reference text", "copy uses the clipboard command");

section("retranscribe");
sttReply = () => ({ status: 401, body: { error: { message: "Incorrect API key" } } });
r = await send("retranscribe", { recording_id: "rec_aaaaaaaa", apiKey: "bad" });
ok(r.ok && /^failed: the OpenAI API key is invalid/.test(r.transcript_status) && r.cognitive.length === 0, "a failed retranscription reports failed with the reason");
sttReply = () => ({ status: 200, body: { text: "again", duration: 1, segments: [{ start: 3, end: 3.5, text: "again" }] } });
r = await send("retranscribe", { recording_id: "rec_aaaaaaaa", apiKey: "good" });
ok(r.ok && r.transcript_status === "ok" && r.cognitive.length === 1 && r.trace.cognitive[0].text === "again" && r.recording_id === "rec_aaaaaaaa", "retranscription replaces the narration");
ok(dbs.stores.get("sessions").rows.get("rec_aaaaaaaa").trace.cognitive[0].text === "again", "and the stored record");
r = await send("retranscribe", { recording_id: "rec_missing0" });
ok(!r.ok && /not found: no such recording/.test(r.error), "unknown id");

section("a newer recording clears the audio; partial status");
r = await send("start", { recording_id: "rec_cccccccc", started_at: Date.now(), apiKey: "k", url0: null });
ok(r.ok, "second recording started");
r = await send("retranscribe", { recording_id: "rec_aaaaaaaa", apiKey: "k" });
ok(!r.ok && /newer recording/.test(r.error), "the older recording's audio is gone");
r = await send("stop");
let calls = 0;
sttReply = () => (++calls === 1 ? { status: 400, body: { error: "bad audio" } } : { status: 200, body: { segments: [] } });
r = await send("transcribe");
ok(r.ok && /^failed: /.test(r.transcript_status), "one segment, failed: status is that failure");

section("no audio at all");
chunkBytes = 0;
r = await send("start", { recording_id: "rec_dddddddd", started_at: Date.now(), apiKey: "k", url0: null });
r = await send("stop");
ok(r.ok && r.bundle.audioFiles.length === 0, "no audio segments");
r = await send("transcribe");
ok(r.ok && /^failed: no audio/.test(r.transcript_status), "status says no audio was captured");

done();
process.exit();
