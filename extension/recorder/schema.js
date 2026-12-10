// Trace format v0 for demonstration recordings: constructors, clock
// conversion and the short texts built from a finished trace.
//
// Pure ES module: no chrome.*, no DOM, no IndexedDB. The service worker, the
// offscreen document, the options page and node tests all import it.
//
// The shared clock: every `t` (and `end`, `t_down`, `t_up`) in a trace is
// milliseconds since `started_at`, the epoch time the microphone finished
// warming up. SCHEMA_v0.md, shipped next to each trace.json, documents the
// fields for whoever reads a bundle.

import { redactBehaviorEvent } from "../familiar/secret-field.js";

export const SCHEMA_VERSION = "v0";
export const SCHEMA_DOC = `SCHEMA_${SCHEMA_VERSION}.md`;

/** A new recording id: "rec_" and 8 base-36 characters. */
export function mintRecordingId() {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(8);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let out = "rec_";
  for (const b of bytes) out += alphabet[b % 36];
  return out;
}

/** Epoch ms to the shared clock. */
export function toShared(epochMs, startedAt) {
  return Math.round(Number(epochMs) - Number(startedAt));
}

const byT = (a, b) => (Number(a.t) || 0) - (Number(b.t) || 0);

/** An empty-or-filled trace with every v0 field present. */
export function newTrace({ recording_id, started_at, ended_at = null, url0 = null, behavior = [], cursor = [], images = [], cognitive = [], transcript_status = "pending", transcript_segments = [] } = {}) {
  return {
    schema: SCHEMA_VERSION,
    recording_id: String(recording_id || ""),
    started_at: Number(started_at) || 0,
    ended_at: ended_at === null || ended_at === undefined ? null : Number(ended_at),
    url0: typeof url0 === "string" && url0 ? url0 : null,
    behavior: [...behavior].sort(byT),
    cursor: [...cursor].sort(byT),
    images: [...images].sort(byT),
    cognitive: sortUtterances(cognitive),
    transcript_status,
    transcript_segments: [...transcript_segments]
  };
}

/**
 * One behavior event as stored: the capture or worker fields with `t` (and
 * the drag times) moved to the shared clock and the routing marker removed.
 */
export function behaviorToShared(event, startedAt) {
  // Text typed into a password or one-time-code field is never stored.
  const e = { ...(redactBehaviorEvent(event) || {}) };
  delete e.__familiar;
  e.t = toShared(e.t, startedAt);
  if (typeof e.t_down === "number") e.t_down = toShared(e.t_down, startedAt);
  if (typeof e.t_up === "number") e.t_up = toShared(e.t_up, startedAt);
  return e;
}

/** Raw cursor batches ({ points: [{ t epoch, x, y }] }) to track C points. */
export function cursorFromBatches(batches, startedAt) {
  const out = [];
  for (const b of batches || []) {
    for (const p of (b && b.points) || []) {
      if (!p || typeof p.t !== "number") continue;
      const t = toShared(p.t, startedAt);
      if (t < 0) continue;
      out.push({ t, x: Math.round(Number(p.x) || 0), y: Math.round(Number(p.y) || 0) });
    }
  }
  return out.sort(byT);
}

/** Stored frame rows ({ t epoch, ref, w, h, vw, vh, ... }) to track D references. */
export function imagesFromRows(rows, startedAt) {
  const out = [];
  for (const r of rows || []) {
    if (!r || typeof r.t !== "number") continue;
    const t = toShared(r.t, startedAt);
    if (t < 0) continue;
    out.push({ t, ref: r.ref, w: r.w, h: r.h, vw: r.vw, vh: r.vh });
  }
  return out.sort(byT);
}

/** Utterances ordered by start, then end. */
export function sortUtterances(list) {
  return [...(list || [])].sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0) || (Number(a.end) || 0) - (Number(b.end) || 0));
}

/**
 * Speech-to-text segments (seconds from the start of one audio file) to
 * utterances on the shared clock. Anything that ends at or before zero is
 * microphone warm-up and is dropped; a start before zero is clamped.
 */
export function utterancesFromSegments(segments, segStartEpoch, startedAt) {
  const offset = Number(segStartEpoch) - Number(startedAt);
  const out = [];
  for (const s of segments || []) {
    if (!s) continue;
    const text = typeof s.text === "string" ? s.text.trim() : "";
    if (!text) continue;
    const start = Math.round(Number(s.start) * 1000 + offset);
    const end = Math.round(Number(s.end) * 1000 + offset);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end <= 0) continue;
    out.push({ t: Math.max(0, start), end, text });
  }
  return out;
}

/**
 * The overall narration status from the per-segment results
 * ([{ index, t, status }]).
 */
export function overallStatus(segResults) {
  const list = segResults || [];
  if (!list.length) return "failed: no audio was captured (the microphone produced nothing)";
  const failed = list.filter((s) => s.status !== "ok");
  if (!failed.length) return "ok";
  if (failed.length === list.length) return failed[0].status;
  const firstError = String(failed[0].status).replace(/^failed:\s*/, "");
  return `partial: ${failed.length}/${list.length} audio segments could not be transcribed (first error: ${firstError})`;
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname || null;
  } catch {
    return null;
  }
}

/** One sentence describing a finished trace, for notifications and replies. */
export function summaryLine(trace, status) {
  const t = trace || {};
  const st = status || t.transcript_status || "pending";
  const seconds = typeof t.ended_at === "number" && typeof t.started_at === "number" ? Math.max(0, Math.round((t.ended_at - t.started_at) / 1000)) : 0;
  const tabs = new Set((t.behavior || []).map((e) => e && e.tab).filter((x) => typeof x === "number" && x >= 0));
  const tabCount = Math.max(1, tabs.size);
  const where = hostOf(t.url0) || "the browser";
  const events = (t.behavior || []).length;
  const said = (t.cognitive || []).length;
  const narration =
    st === "ok"
      ? `${said} narrated utterance${said === 1 ? "" : "s"}`
      : /^skipped: no audio\b/.test(st)
        ? `no narration was captured (${String(st).replace(/^skipped: no audio\s*/, "").replace(/^\((.*)\)$/, "$1")})`
        : /^skipped\b/.test(st)
        ? `narration not transcribed (${String(st).replace(/^skipped:\s*/, "")}); retranscribe_recording can transcribe it later once a transcription service is set`
        : `no usable narration (transcript status: ${st})`;
  return `Demonstration of ${seconds} s on ${where} across ${tabCount} tab${tabCount === 1 ? "" : "s"}, ${events} recorded action${events === 1 ? "" : "s"}, ${narration}.`;
}

/**
 * The paragraph put on the clipboard after a recording: where the bundle is
 * and how to read it. Never claims narration the bundle lacks.
 */
export function referenceText({ path, transcriptStatus = "ok", recordingId = "" } = {}) {
  if (!path) {
    return `Recording ${recordingId || "(unknown id)"} exists only in the browser, because saving it to disk failed. The extension's options page can still show it.`;
  }
  let text =
    `I recorded a browser demonstration for you at ${path} . ` +
    `trace.json there holds what I did (behavior), the pointer path (cursor), screen frames (images) and what I said (cognitive), all on one clock in milliseconds from the start. ` +
    `${SCHEMA_DOC} in the same folder explains every field, and the frames are in its images/ folder.`;
  if (/^skipped: no audio\b/.test(String(transcriptStatus))) {
    text += `\n\nNote: no sound was recorded (${String(transcriptStatus).replace(/^skipped: no audio\s*/, "").replace(/^\((.*)\)$/, "$1")}), so there is no narration; the cognitive track is empty for that reason.`;
  } else if (/^skipped\b/.test(String(transcriptStatus))) {
    text += [
      "",
      "",
      `Note: my narration was not transcribed (${String(transcriptStatus).replace(/^skipped:\s*/, "")}). `,
      "The sound is in audio/; the cognitive track is empty for that reason, not because I said nothing. ",
      "Once a transcription service is set, retranscribe_recording can transcribe it."
    ].join("");
  } else if (transcriptStatus !== "ok") {
    text += [
      "",
      "",
      `Caution: transcription of my narration is incomplete (transcript status: ${transcriptStatus}). `,
      "If the cognitive track is empty or thin, that is a gap in transcription, not silence on my part. ",
      "Each audio segment's outcome is listed under transcript_segments in trace.json, and the original sound files are in audio/. ",
      "Check with me before you lean on the narration."
    ].join("");
  }
  return text;
}
