// The recorder's offscreen document.
//
// The service worker can be stopped by the browser at any moment and has no
// microphone, canvas or clipboard, so this long-lived page holds everything a
// recording needs while it runs:
//   - a durable buffer in IndexedDB (events, cursor batches, frames, audio),
//   - the microphone and the audio encoder (one file per 10 minute segment),
//   - frame shrinking, transcription after stop, and the clipboard copy.
//
// It only answers messages marked { __familiar_offscreen: true, cmd }, sent by the
// worker with chrome.runtime.sendMessage. It cannot read chrome.storage, so
// the API key arrives with each command that needs it.

import { transcribe, validateOpenAiKey, setTranscribeConfig } from "./transcribe.js";
import * as idb from "./db.js";
import {
  SCHEMA_VERSION,
  newTrace,
  toShared,
  behaviorToShared,
  cursorFromBatches,
  imagesFromRows,
  utterancesFromSegments,
  sortUtterances,
  overallStatus,
  summaryLine
} from "./schema.js";

const SEGMENT_MS = 10 * 60 * 1000; // rotate the audio file every 10 minutes
const CHUNK_MS = 3000; // the encoder hands over data every 3 seconds
const WARMUP_MS = 2500; // microphones need a moment before they capture speech
const AUDIO_BPS = 32000;
// Frames are kept readable: the page's own CSS width (the captured image is in
// device pixels), at most FRAME_MAX_WIDTH, never larger than the capture.
const FRAME_MAX_WIDTH = 1280;
const FRAME_QUALITY = 0.6;

let live = null; // the running recording
let awaitingSave = null; // the stopped recording waiting for audio_slice / transcribe
let dbPromise = null;
const writes = new Set(); // IndexedDB writes still in flight

function db() {
  if (!dbPromise) {
    dbPromise = idb.openDb().catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

// Remember a write so stop can wait until everything captured is stored.
function track(promise) {
  const p = Promise.resolve(promise).catch(() => {});
  writes.add(p);
  p.finally(() => writes.delete(p));
  return p;
}

async function settleWrites() {
  while (writes.size) await Promise.allSettled([...writes]);
}

const pad = (n, width) => String(n).padStart(width, "0");
const errText = (e) => (e && e.message ? e.message : String(e));

// ---------------------------------------------------------------------------
// Transcription endpoint config
// ---------------------------------------------------------------------------

// Fork: this document has no chrome.storage, so it asks the worker for the
// transcription endpoint (familiar_transcribe_v1) right before it is needed. If
// nobody answers, the defaults (OpenAI) stay in place.
async function refreshTranscribeConfig() {
  try {
    const r = await chrome.runtime.sendMessage({ familiar: "shortcuts:transcribe_config" });
    if (r && r.ok && r.config) setTranscribeConfig(r.config);
  } catch {}
}

// The worker sends the stored config along with the start-up probe, so the
// recording that follows uses it even if the request above went unanswered.
function applyProbeConfig(msg) {
  if (msg && msg.cmd === "probe_key" && msg.transcribe && typeof msg.transcribe === "object") setTranscribeConfig(msg.transcribe);
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

function audioMime() {
  const wanted = ["audio/webm;codecs=opus", "audio/webm"];
  for (const m of wanted) {
    try {
      if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
    } catch {}
  }
  return "";
}

// Begin a new, independently playable audio file on the session's stream.
function startSegment(session) {
  const index = session.segments.length;
  const mimeType = audioMime();
  const encoder = new MediaRecorder(session.stream, mimeType ? { mimeType, audioBitsPerSecond: AUDIO_BPS } : { audioBitsPerSecond: AUDIO_BPS });
  const recordingId = session.recording_id;
  encoder.ondataavailable = (ev) => {
    if (!ev.data || !ev.data.size) return;
    track(
      ev.data.arrayBuffer().then(async (bytes) => {
        const d = await db();
        await idb.add(d, "audio", { recording_id: recordingId, seg: index, bytes, at: Date.now() });
      })
    );
  };
  session.encoderDone = new Promise((resolve) => {
    encoder.onstop = () => resolve();
    encoder.onerror = () => resolve();
  });
  encoder.start(CHUNK_MS);
  session.encoder = encoder;
  session.segments.push({ beganAt: Date.now(), index });
}

// Stop the current encoder; resolves after its last chunk was handed over.
function stopEncoder(session) {
  const enc = session.encoder;
  if (!enc || enc.state === "inactive") return Promise.resolve();
  const done = session.encoderDone;
  try {
    enc.stop();
  } catch {
    return Promise.resolve();
  }
  return done;
}

function rotate(session) {
  if (live !== session || session.rotating) return;
  session.rotating = (async () => {
    await stopEncoder(session);
    if (live === session) {
      try {
        startSegment(session);
      } catch (e) {
        console.warn("[recorder] could not start the next audio segment:", errText(e));
      }
    }
  })().finally(() => {
    session.rotating = null;
  });
}

// One Blob per audio segment of a recording, from the stored chunks.
function segmentBlobs(audioRows, recordingId, clipStarts) {
  const bySeg = new Map();
  for (const row of audioRows) {
    if (!row || row.recording_id !== recordingId) continue;
    if (!bySeg.has(row.seg)) bySeg.set(row.seg, []);
    bySeg.get(row.seg).push(row.bytes);
  }
  const out = [];
  for (const s of clipStarts || []) {
    const parts = bySeg.get(s.index) || [];
    const blob = new Blob(parts, { type: "audio/webm" });
    if (blob.size > 0) out.push({ index: s.index, beganAt: s.beganAt, blob });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Transcription of a whole recording
// ---------------------------------------------------------------------------

/** Timed pieces of a transcription reply; a text-only reply becomes one piece. */
function timedParts(reply) {
  if (Array.isArray(reply.segments) && reply.segments.length) return reply.segments;
  const said = typeof reply.text === "string" ? reply.text.trim() : "";
  return said ? [{ start: 0, end: reply.duration || 0, text: reply.text }] : reply.segments;
}

async function transcribeSegments(clips, apiKey, startedAt) {
  const cognitive = [];
  const results = [];
  for (const { index, beganAt, blob } of clips) {
    const t = toShared(beganAt, startedAt);
    let status = "ok";
    try {
      const reply = await transcribe(blob, apiKey, { filename: `clip-${pad(index, 3)}.webm` });
      cognitive.push(...utterancesFromSegments(timedParts(reply), beganAt, startedAt));
    } catch (e) {
      status = `failed: ${errText(e)}`;
    }
    results.push({ index, t, status });
  }
  return { cognitive: sortUtterances(cognitive), transcript_status: overallStatus(results), transcript_segments: results };
}

// ---------------------------------------------------------------------------
// Session records (read by the options page)
// ---------------------------------------------------------------------------

// The list view on the options page shows these without opening the trace.
function sessionSummary(trace) {
  const count = (list) => (Array.isArray(list) ? list.length : 0);
  return {
    url0: trace.url0,
    started_at: trace.started_at,
    ended_at: trace.ended_at,
    transcriptStatus: trace.transcript_status,
    events: count(trace.behavior),
    utterances: count(trace.cognitive)
  };
}

async function writeSession({ recording_id, trace, clips, clipStarts, imageRows }) {
  const d = await db();
  const prior = (await idb.get(d, "sessions", recording_id)) || {};
  const record = Object.assign({}, prior, sessionSummary(trace), {
    recording_id,
    trace,
    clipStarts: (clipStarts || []).map(({ index, beganAt }) => ({ index, beganAt })),
    audio: clips && clips.length > 0 ? new Blob(clips.map((s) => s.blob), { type: "audio/webm" }) : null,
    images: imageRows || prior.images || []
  });
  await idb.put(d, "sessions", record);
  return record;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Why the microphone could not start, for the worker to act on:
 * kind "denied" (not granted yet, or refused: a visible page can ask),
 * "none" (no microphone) or "error"; reason is one plain line.
 */
function micProblem(e) {
  const name = e && e.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return { kind: "denied", reason: "microphone access is not allowed for Familiar" };
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") return { kind: "none", reason: "no microphone found" };
  return { kind: "error", reason: `the microphone did not start (${name ? `${name}: ` : ""}${errText(e)})` };
}

function micError(e) {
  const name = e && e.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError")
    return "Microphone access has not been granted to the extension. Grant it from the extension's options page (the Allow microphone button).";
  const label = name ? `${name}: ` : "";
  return `Starting the microphone failed (${label}${errText(e)}).`;
}

async function cmdStart(msg) {
  if (live) return { ok: false, already: true, session: { recording_id: live.recording_id, started_at: live.started_at } };
  const session = {
    recording_id: String(msg.recording_id || ""),
    started_at: Number(msg.started_at) || Date.now(),
    segments: [],
    apiKey: typeof msg.apiKey === "string" ? msg.apiKey : "",
    url0: typeof msg.url0 === "string" ? msg.url0 : null,
    stream: null,
    encoder: null,
    rotateTimer: null,
    rotating: null
  };
  live = session; // claim at once so a second start cannot slip in
  try {
    const d = await db();
    await settleWrites();
    for (const store of ["events", "audio", "cursor", "images"]) await idb.clear(d, store);
    awaitingSave = null; // its audio is gone now
  } catch (e) {
    live = null;
    return { ok: false, error: `the recorder database is unavailable (${errText(e)})` };
  }
  // noAudio: record clicks, pages and frames only (no microphone, or the
  // person chose to record without narration).
  if (msg.noAudio === true) {
    session.started_at = Date.now();
    return { ok: true, audio: false };
  }
  try {
    session.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    live = null;
    // The worker decides: ask the person (denied) or record without audio.
    return { ok: false, error: micError(e), mic: micProblem(e) };
  }
  try {
    startSegment(session);
  } catch (e) {
    for (const tr of session.stream.getTracks()) tr.stop();
    live = null;
    return { ok: false, error: `audio recording could not start (${errText(e)})`, mic: { kind: "error", reason: `audio recording could not start (${errText(e)})` } };
  }
  session.rotateTimer = setInterval(() => rotate(session), SEGMENT_MS);
  await new Promise((resolve) => setTimeout(resolve, WARMUP_MS));
  if (live !== session) return { ok: false, error: "the recording was stopped while the microphone warmed up" };
  session.started_at = Date.now(); // zero of the shared clock
  return { ok: true };
}

async function cmdEvent(msg) {
  const s = live;
  if (!s || !msg.event || typeof msg.event !== "object") return { ok: false };
  const row = behaviorToShared(msg.event, s.started_at);
  delete row.seq;
  await track(db().then((d) => idb.add(d, "events", row)));
  return { ok: true };
}

async function cmdCursor(msg) {
  if (!live || !Array.isArray(msg.points) || !msg.points.length) return { ok: false };
  const points = msg.points
    .filter((p) => p && typeof p.t === "number")
    .map((p) => ({ t: p.t, x: Number(p.x) || 0, y: Number(p.y) || 0 }));
  if (!points.length) return { ok: false };
  await track(db().then((d) => idb.add(d, "cursor", { points })));
  return { ok: true };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error || new Error("could not read the frame"));
    r.readAsDataURL(blob);
  });
}

/** Pure. The stored size of a frame captured at srcW x srcH from a page cssW wide. */
export function frameSize(srcW, srcH, cssW) {
  const sw = Math.max(1, Number(srcW) || 1);
  const sh = Math.max(1, Number(srcH) || 1);
  const css = Number(cssW) > 0 ? Number(cssW) : sw;
  const w = Math.max(1, Math.round(Math.min(sw, css, FRAME_MAX_WIDTH)));
  return { w, h: Math.max(1, Math.round((sh / sw) * w)) };
}

async function shrinkFrame(dataUrl, cssW) {
  const src = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(src);
  const { w, h } = frameSize(bmp.width, bmp.height, cssW);
  let out;
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    out = await canvas.convertToBlob({ type: "image/jpeg", quality: FRAME_QUALITY });
  } else {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    out = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", FRAME_QUALITY));
  }
  if (bmp.close) bmp.close();
  return { dataUrl: await blobToDataUrl(out), w, h };
}

async function cmdImage(msg) {
  if (!live || typeof msg.dataUrl !== "string") return { ok: false };
  const small = await shrinkFrame(msg.dataUrl, msg.vw);
  const row = { t: Number(msg.t) || Date.now(), ref: String(msg.ref || ""), dataUrl: small.dataUrl, w: small.w, h: small.h, vw: msg.vw, vh: msg.vh };
  await track(db().then((d) => idb.add(d, "images", row)));
  return { ok: true, dataUrl: small.dataUrl, w: small.w, h: small.h };
}

async function cmdStop() {
  const s = live;
  if (!s) return { ok: false, error: "no recording is running" };
  clearInterval(s.rotateTimer);
  if (s.rotating) await s.rotating;
  await stopEncoder(s);
  if (s.stream) for (const tr of s.stream.getTracks()) tr.stop();
  live = null;
  await settleWrites();

  const d = await db();
  const [eventRows, audioRows, cursorRows, imageRowsRaw] = await Promise.all([
    idb.getAll(d, "events"),
    idb.getAll(d, "audio"),
    idb.getAll(d, "cursor"),
    idb.getAll(d, "images")
  ]);
  const clips = segmentBlobs(audioRows, s.recording_id, s.segments);
  const behavior = eventRows.map((r) => {
    const e = { ...r };
    delete e.seq;
    return e;
  });
  const trace = newTrace({
    recording_id: s.recording_id,
    started_at: s.started_at,
    ended_at: Date.now(),
    url0: s.url0,
    behavior,
    cursor: cursorFromBatches(cursorRows, s.started_at),
    images: imagesFromRows(imageRowsRaw, s.started_at)
  });
  const imageRows = imageRowsRaw
    .map((r) => ({ t: toShared(r.t, s.started_at), ref: r.ref, dataUrl: r.dataUrl, w: r.w, h: r.h, vw: r.vw, vh: r.vh }))
    .filter((r) => r.t >= 0)
    .sort((a, b) => a.t - b.t);

  awaitingSave = { recording_id: s.recording_id, apiKey: s.apiKey, trace, clips, clipStarts: s.segments, imageRows };
  // Listed on the options page even if nothing after this runs.
  try {
    await writeSession(awaitingSave);
  } catch (e) {
    console.warn("[recorder] could not store the session record:", errText(e));
  }

  const audioFiles = [];
  for (const { index, blob } of clips) audioFiles.push({ index, size: blob.size, name: `audio/${pad(index, 3)}.webm` });
  return { ok: true, bundle: { recording_id: s.recording_id, schema: SCHEMA_VERSION, trace, audioFiles } };
}

function toBase64(bytes) {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return btoa(bin);
}

async function cmdAudioSlice(msg) {
  if (!awaitingSave) return { ok: false, error: "no stopped recording is waiting to be saved" };
  const seg = awaitingSave.clips.find((b) => b.index === msg.index);
  if (!seg) return { ok: false, error: `no audio segment ${msg.index}` };
  const start = Math.max(0, Number(msg.start) || 0);
  const len = Math.max(0, Number(msg.len) || 0);
  const bytes = new Uint8Array(await seg.blob.slice(start, start + len).arrayBuffer());
  return { ok: true, b64: toBase64(bytes) };
}

async function cmdTranscribe() {
  const p = awaitingSave;
  if (!p) return { ok: false, error: "no stopped recording is waiting for transcription" };
  const r = await transcribeSegments(p.clips, p.apiKey, p.trace.started_at);
  p.trace.cognitive = r.cognitive;
  p.trace.transcript_status = r.transcript_status;
  p.trace.transcript_segments = r.transcript_segments;
  try {
    await writeSession(p);
  } catch (e) {
    console.warn("[recorder] could not update the session record:", errText(e));
  }
  if (awaitingSave === p) awaitingSave = null;
  return { ok: true, ...r, summary: summaryLine(p.trace, r.transcript_status) };
}

async function cmdRetranscribe(msg) {
  const id = String(msg.recording_id || "");
  const d = await db();
  const record = id ? await idb.get(d, "sessions", id) : null;
  if (!record || !record.trace) return { ok: false, error: `recording ${id || "(no id)"} not found: no such recording is stored in this browser` };
  if (!Array.isArray(record.clipStarts) || !record.clipStarts.length)
    return { ok: false, error: `recording ${id} was made before audio segments were tracked, so it cannot be transcribed again here` };
  const clips = segmentBlobs(await idb.getAll(d, "audio"), id, record.clipStarts);
  if (!clips.length) return { ok: false, error: `the audio of ${id} is gone: a newer recording cleared it` };
  const apiKey = typeof msg.apiKey === "string" ? msg.apiKey : "";
  const trace = { ...record.trace };
  const r = await transcribeSegments(clips, apiKey, trace.started_at);
  trace.cognitive = r.cognitive;
  trace.transcript_status = r.transcript_status;
  trace.transcript_segments = r.transcript_segments;
  record.trace = trace;
  record.transcriptStatus = r.transcript_status;
  record.utterances = r.cognitive.length;
  await idb.put(d, "sessions", record);
  return { ok: true, recording_id: id, trace, ...r, summary: summaryLine(trace, r.transcript_status) };
}

// An offscreen document made with the CLIPBOARD reason may use the copy
// command on a selected text field.
function cmdCopy(msg) {
  const area = document.createElement("textarea");
  area.value = String(msg.text ?? "");
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.appendChild(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  return { ok: !!copied };
}

async function cmdSetPath(msg) {
  const d = await db();
  const record = await idb.get(d, "sessions", String(msg.recording_id || ""));
  if (!record) return { ok: false, error: "no such recording" };
  record.path = typeof msg.path === "string" ? msg.path : null;
  await idb.put(d, "sessions", record);
  return { ok: true };
}

const COMMANDS = {
  probe_key: (msg) => validateOpenAiKey(typeof msg.apiKey === "string" ? msg.apiKey : ""),
  start: cmdStart,
  event: cmdEvent,
  cursor: cmdCursor,
  image: cmdImage,
  stop: cmdStop,
  audio_slice: cmdAudioSlice,
  transcribe: cmdTranscribe,
  retranscribe: cmdRetranscribe,
  copy: cmdCopy,
  set_path: cmdSetPath
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.__familiar_offscreen !== true) return undefined;
  (async () => {
    try {
      if (msg.cmd === "probe_key" || msg.cmd === "transcribe" || msg.cmd === "retranscribe") await refreshTranscribeConfig();
      applyProbeConfig(msg);
      const fn = Object.prototype.hasOwnProperty.call(COMMANDS, msg.cmd) ? COMMANDS[msg.cmd] : null;
      if (!fn) return { ok: false, error: `unknown recorder command: ${msg.cmd}` };
      return await fn(msg);
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  })().then(sendResponse);
  return true;
});
