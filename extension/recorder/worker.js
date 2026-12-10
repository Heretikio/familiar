// Recorder, service-worker side.
//
// The toolbar button starts and stops a demonstration recording. While one
// runs, this module routes what the capture script and the tab events report
// to the offscreen document (the durable buffer), takes at most one frame a
// second, and keeps the badge honest. On stop it writes the bundle to disk
// through the native host, transcribes the narration, puts a reference on
// the clipboard and tells every connected MCP client.
//
// background.js owns the native port and the tool dispatcher, so it creates
// this module once at start-up and wires four hooks into its own code (see
// createRecorder below). Everything here registers its chrome.* listeners
// synchronously inside install(), so MV3 wake-up events are not missed.

import { mintRecordingId, referenceText, summaryLine, SCHEMA_VERSION, SCHEMA_DOC } from "./schema.js";

export const STATE_KEY = "recorder_state_v1";
export const OFFSCREEN_PATH = "recorder/offscreen.html";
export const IDLE_TITLE = "Familiar: open the chat panel (right-click for Start recording)";
// The toolbar icon's right-click menu item that starts and stops a recording,
// and the keyboard command that does the same (no default key: the obvious
// ones reload the page in Chrome; set one at chrome://extensions/shortcuts).
export const RECORD_MENU_ID = "familiar-recording";
export const RECORD_COMMAND = "toggle-recording";
const HOW_TO_STOP = 'Stop it from the toolbar icon\'s right-click menu ("Stop recording") or your recording shortcut.';

const RESULT_CLEAR_MS = 4000;
const MIN_PROCESSING_MS = 800;
const SAVE_TIMEOUT_MS = 8000;
const ACK_WAIT_MS = 12000;
const ACK_POLL_MS = 250;
const FRAME_EVERY_MS = 1000;
const AUDIO_PIECE_BYTES = 768 * 1024;

const COLORS = { busy: "#d97706", rec: "#dc2626", ok: "#16a34a", warn: "#d97706", fail: "#dc2626" };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errText = (e) => (e && e.message ? e.message : String(e));
const pad = (n, width) => String(n).padStart(width, "0");

/** The transcription key the options page stored, or "". */
export async function readTranscribeKey() {
  try {
    const got = await chrome.storage.local.get("openai_api_key");
    return got && typeof got.openai_api_key === "string" ? got.openai_api_key : "";
  } catch {
    return "";
  }
}

let creatingOffscreen = null;

/**
 * Make sure the recorder's offscreen document exists. An extension may have
 * only one; the recorder owns it, so any other feature that needs one must
 * add commands to recorder/offscreen.js instead of creating its own.
 */
export async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error("this browser does not support offscreen documents");
  try {
    if (await chrome.offscreen.hasDocument()) return;
  } catch {
    // Older builds without hasDocument: try to create and accept "exists".
  }
  if (!creatingOffscreen) {
    creatingOffscreen = Promise.resolve(
      chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ["USER_MEDIA", "CLIPBOARD"],
        justification: "Records spoken narration from the microphone, holds the recording safely while it runs, and puts a pointer to the saved recording on the clipboard."
      })
    )
      .catch((e) => {
        if (!/single offscreen|already/i.test(errText(e))) throw e;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  return creatingOffscreen;
}

/** Send one command to the offscreen document. Resolves its reply or null. */
async function offscreen(cmd, payload = {}) {
  try {
    const reply = await chrome.runtime.sendMessage({ __familiar_offscreen: true, cmd, ...payload });
    return reply === undefined ? null : reply;
  } catch {
    return null;
  }
}

/**
 * Fold the offscreen document's transcription reply into the bundle and
 * return the transcript status line to store with it.
 */
function mergeTranscript(bundle, reply) {
  if (!reply || !reply.ok) {
    const why = reply && reply.error ? reply.error : "no transcription result came back";
    return `failed: ${why}`;
  }
  const listOr = (v) => (Array.isArray(v) ? v : []);
  Object.assign(bundle.trace, { cognitive: listOr(reply.cognitive), transcript_segments: listOr(reply.transcript_segments) });
  if (reply.summary) bundle.summary = reply.summary;
  return reply.transcript_status || "ok";
}

function text(t) {
  return { content: [{ type: "text", text: t }] };
}

/**
 * Create the recorder. deps:
 *   getNativePort()          the live native port or null (required)
 *   checkTranscribeKey(apiKey)      background.js's key probe, { ok, error? } (required)
 *   onAuditEvents(msg, sender)  optional: hand { type: "audit_events" } page messages to the audit module
 *   onTabRemoved(tabId)         optional: tell the audit module a tab is gone
 *
 * Returns { state, install, toggle, start, stop, onRecordingSaved,
 * handleAck, retranscribe }.
 */
export function createRecorder(deps) {
  const getPort = () => {
    try {
      return deps.getNativePort() || null;
    } catch {
      return null;
    }
  };

  // Field names are part of the persisted state (storage.session) and of
  // what background.js and the tests read, so they stay as they are.
  const state = {};
  // The recording in progress, if any. epoch changes on every start and stop
  // so late callbacks from an earlier recording can tell they are stale.
  Object.assign(state, { active: false, busy: false, epoch: 0, recordingId: null, startedAt: null });
  // Why narration will not be transcribed for the recording in progress
  // (no usable transcription service at start), or null.
  state.noTranscribe = null;
  // Why the recording in progress has no sound (no microphone, not allowed,
  // or the person chose to record without narration), or null.
  state.noMic = null;
  // Frame capture: frames taken so far, when the last one was taken, and the
  // viewport it showed.
  Object.assign(state, { imgSeq: 0, lastCapture: 0, lastVw: null, lastVh: null });
  // Delivery: recordings an MCP client has acknowledged, and bundle writes
  // waiting for the native host's answer.
  Object.assign(state, { deliveredIds: new Set(), pendingSaves: new Map() });

  let hydrated = Promise.resolve();
  let clearTimer = null;
  let busyToken = null;
  let schemaDocText = null;

  // ---- badge and tooltip ----------------------------------------------------

  function setBadge(textValue, color) {
    try {
      const a = chrome.action;
      if (!a) return;
      Promise.resolve(a.setBadgeText({ text: textValue })).catch(() => {});
      if (color) Promise.resolve(a.setBadgeBackgroundColor({ color })).catch(() => {});
    } catch {}
  }

  function setTitle(title) {
    try {
      if (chrome.action) Promise.resolve(chrome.action.setTitle({ title })).catch(() => {});
    } catch {}
  }

  function cancelClear() {
    if (clearTimer) clearTimeout(clearTimer);
    clearTimer = null;
  }

  function showIdle() {
    setBadge("");
    setTitle(IDLE_TITLE);
  }

  function showStarting() {
    setBadge("…", COLORS.busy);
    setTitle("Starting: checking the transcription key and warming up the microphone. Wait for REC before you start talking.");
  }

  function showRecording() {
    setBadge("REC", COLORS.rec);
    if (state.noMic) setTitle(`Recording (no microphone: ${state.noMic}; narration off). ${HOW_TO_STOP}`);
    else setTitle(state.noTranscribe ? `Recording (narration will not be transcribed: ${state.noTranscribe}). ${HOW_TO_STOP}` : `Recording. ${HOW_TO_STOP}`);
    menuTitle(true);
  }

  function showProcessing(stage) {
    setBadge("…", COLORS.busy);
    setTitle(stage ? `Processing the recording (${stage}).` : "Processing the recording.");
  }

  // The three result states clear themselves unless something newer happened.
  function showResult(kind, title) {
    const glyph = kind === "ok" ? "📋" : kind === "warn" ? "⚠" : "✕";
    setBadge(glyph, COLORS[kind]);
    setTitle(title);
    cancelClear();
    const epoch = state.epoch;
    clearTimer = setTimeout(() => {
      clearTimer = null;
      if (state.epoch === epoch && !state.active && !state.busy) showIdle();
    }, RESULT_CLEAR_MS);
  }

  // ---- persistence across worker restarts -----------------------------------

  function persist() {
    try {
      const value = {
        active: state.active,
        recordingId: state.recordingId,
        startedAt: state.startedAt,
        imgSeq: state.imgSeq,
        noTranscribe: state.noTranscribe,
        noMic: state.noMic,
        lastVw: state.lastVw,
        lastVh: state.lastVh
      };
      Promise.resolve(chrome.storage.session.set({ [STATE_KEY]: value })).catch(() => {});
    } catch {}
  }

  function hydrate() {
    return (async () => {
      try {
        const got = await chrome.storage.session.get(STATE_KEY);
        const saved = got && got[STATE_KEY];
        if (saved && saved.active && !state.active) {
          state.active = true;
          state.recordingId = saved.recordingId || null;
          state.startedAt = saved.startedAt || null;
          state.imgSeq = Number(saved.imgSeq) || 0;
          state.noTranscribe = typeof saved.noTranscribe === "string" ? saved.noTranscribe : null;
          state.noMic = typeof saved.noMic === "string" ? saved.noMic : null;
          state.lastVw = saved.lastVw ?? null;
          state.lastVh = saved.lastVh ?? null;
          showRecording();
        }
      } catch {
        // No session storage: a restart forgets the recording state.
      }
    })();
  }

  // ---- tabs -------------------------------------------------------------------

  /**
   * Tell a tab's capture script the recording state. A page that was open
   * before the extension was (re)loaded has no capture script (Chrome adds
   * manifest content scripts only to pages loaded afterwards, and a page
   * that changes address without reloading, like most web apps, never gets
   * one): when starting, it is injected into every frame of such a tab.
   */
  async function tellTab(tabId, on, url) {
    try {
      await chrome.tabs.sendMessage(tabId, { __familiar: "recording_state", on });
      return;
    } catch {}
    if (!on || !/^(https?|file):/i.test(String(url || ""))) return;
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["recorder/capture.js"] });
    } catch {
      return; // a page the browser does not let extensions script
    }
    // The fresh script asks for the state itself (recorder_hello); say it too.
    try {
      await chrome.tabs.sendMessage(tabId, { __familiar: "recording_state", on: true });
    } catch {}
  }

  async function broadcast(on) {
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({});
    } catch {
      return;
    }
    await Promise.all(
      (tabs || []).filter((t) => typeof t.id === "number").map((t) => tellTab(t.id, on, t.url || t.pendingUrl).catch(() => {}))
    );
  }

  /** URL of the tab the user is looking at, or null. */
  async function currentPageUrl() {
    const found = await Promise.resolve()
      .then(() => chrome.tabs.query({ active: true, lastFocusedWindow: true }))
      .catch(() => []);
    const front = Array.isArray(found) ? found[0] : null;
    return front ? front.url || front.pendingUrl || null : null;
  }

  // ---- frames -------------------------------------------------------------------

  async function tryFrame(t) {
    const port = getPort();
    if (!state.active || !port) return;
    const now = Date.now();
    if (now - state.lastCapture < FRAME_EVERY_MS) return;
    if (!chrome.tabs || typeof chrome.tabs.captureVisibleTab !== "function") return;
    state.lastCapture = now;
    const recordingId = state.recordingId;
    let dataUrl;
    try {
      dataUrl = await chrome.tabs.captureVisibleTab({ format: "jpeg", quality: 60 });
    } catch {
      return; // browser pages, devtools, a minimized window...
    }
    if (!dataUrl || !state.active || state.recordingId !== recordingId) return;
    // The viewport of the tab the frame shows, in CSS pixels (the capture is
    // in device pixels); the capture script's last report when the tab has none.
    let vw = state.lastVw;
    let vh = state.lastVh;
    try {
      const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (front && Number.isFinite(front.width) && Number.isFinite(front.height)) {
        vw = front.width;
        vh = front.height;
      }
    } catch {}
    state.imgSeq += 1;
    const name = `${pad(state.imgSeq, 5)}.jpg`;
    persist();
    const reply = await offscreen("image", { t: t ?? now, ref: `images/${name}`, vw, vh, dataUrl });
    if (!reply || !reply.ok || !reply.dataUrl) return;
    const p = getPort();
    if (!p) return;
    try {
      p.postMessage({ type: "save_screenshot", recording_id: recordingId, name, dataUrl: reply.dataUrl });
    } catch {}
  }

  // ---- events from pages and tabs -------------------------------------------------

  async function onBehavior(msg, sender) {
    await hydrated;
    if (!state.active) return;
    if (typeof msg.vw === "number") state.lastVw = msg.vw;
    if (typeof msg.vh === "number") state.lastVh = msg.vh;
    const event = { ...msg, tab: sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : -1, frame: sender && typeof sender.frameId === "number" ? sender.frameId : 0 };
    await offscreen("event", { event });
    tryFrame(typeof msg.t === "number" ? msg.t : undefined);
  }

  async function onCursor(msg) {
    await hydrated;
    if (!state.active) return;
    if (typeof msg.vw === "number") state.lastVw = msg.vw;
    if (typeof msg.vh === "number") state.lastVh = msg.vh;
    await offscreen("cursor", { points: Array.isArray(msg.points) ? msg.points : [] });
    tryFrame();
  }

  async function tabEvent(fields) {
    await hydrated;
    if (!state.active) return;
    const event = { t: Date.now(), frame: 0, ...fields };
    if (event.url === undefined && fields.action === "tab_activated") {
      try {
        const tab = await chrome.tabs.get(fields.tab);
        event.url = (tab && (tab.url || tab.pendingUrl)) || "";
      } catch {
        event.url = "";
      }
    }
    await offscreen("event", { event });
    tryFrame(event.t);
  }

  // ---- disk writes through the native host -------------------------------------

  async function schemaDoc() {
    if (schemaDocText) return schemaDocText;
    try {
      const res = await fetch(chrome.runtime.getURL(`recorder/${SCHEMA_DOC}`));
      const body = res.ok ? await res.text() : "";
      if (body) schemaDocText = body;
      return body;
    } catch {
      return "";
    }
  }

  /** Write trace.json (and the schema doc). Resolves the bundle folder or null. */
  async function persistTrace(recordingId, schema, trace) {
    if (!getPort()) return null;
    const schemaMd = await schemaDoc();
    const port = getPort();
    if (!port) return null;
    return new Promise((resolve) => {
      const earlier = state.pendingSaves.get(recordingId);
      if (earlier) earlier(null);
      let timer = null;
      const settle = (path) => {
        if (timer) clearTimeout(timer);
        if (state.pendingSaves.get(recordingId) === settle) state.pendingSaves.delete(recordingId);
        resolve(path || null);
      };
      state.pendingSaves.set(recordingId, settle);
      timer = setTimeout(() => settle(null), SAVE_TIMEOUT_MS);
      try {
        port.postMessage({ type: "save_recording", recording_id: recordingId, schema: schema || SCHEMA_VERSION, schema_md: schemaMd, trace });
      } catch {
        settle(null);
      }
    });
  }

  /** background.js calls this for every { type: "recording_saved" } from the host. */
  function onRecordingSaved(msg) {
    if (!msg || msg.type !== "recording_saved") return false;
    const settle = state.pendingSaves.get(msg.recording_id);
    if (settle) settle(msg.ok ? msg.path || null : null);
    return true;
  }

  // Every (segment, byte offset) pair to copy, in order. A native message
  // has a size limit, so each segment travels as AUDIO_PIECE_BYTES pieces.
  function* audioPieces(segments) {
    for (const segment of segments) {
      for (let offset = 0; offset < segment.size; offset += AUDIO_PIECE_BYTES) yield { segment, offset };
    }
  }

  // Copy the narration audio from the offscreen buffer into the bundle. The
  // first piece of a segment creates its file; later pieces are appended.
  async function saveAudio(bundle) {
    for (const { segment, offset } of audioPieces(bundle.audioFiles || [])) {
      const piece = await offscreen("audio_slice", { index: segment.index, start: offset, len: AUDIO_PIECE_BYTES });
      if (!piece || !piece.ok) {
        throw new Error(`audio segment ${segment.index}: ${(piece && piece.error) || "the recorder did not answer"}`);
      }
      const port = getPort();
      if (!port) throw new Error("the native host disconnected");
      const append = offset !== 0;
      port.postMessage({ type: "save_audio", recording_id: bundle.recording_id, name: segment.name, b64: piece.b64, append });
    }
  }

  // ---- MCP clients ----------------------------------------------------------------

  async function notifyClients({ recording_id, path, schema, summary, transcript_status }) {
    const port = getPort();
    if (!port) return "no_session";
    try {
      port.postMessage({ type: "recording_complete", recording_id, path, schema, summary, transcript_status: transcript_status || "ok" });
    } catch {
      return "no_session";
    }
    const deadline = Date.now() + ACK_WAIT_MS;
    while (Date.now() < deadline) {
      if (state.deliveredIds.has(recording_id)) return "delivered";
      await sleep(ACK_POLL_MS);
    }
    return state.deliveredIds.has(recording_id) ? "delivered" : "sent_unconfirmed";
  }

  /** The recording_ack pseudo tool. Answer it before the normal tool lookup. */
  function handleAck(args) {
    const id = args && args.recording_id !== undefined && args.recording_id !== null ? String(args.recording_id) : "";
    if (id) state.deliveredIds.add(id);
    return text(id ? `Receipt of recording ${id} noted.` : "Receipt noted.");
  }

  // ---- start and stop ------------------------------------------------------------------

  // ---- the microphone request a person can see --------------------------------

  const MIC_ASK_MS = 60000;
  const micAsks = new Map(); // requestId -> settle({ granted, reason })

  /**
   * Open recorder/mic.html in a small window in front (centred on the
   * browser window last used, asking for attention) and wait for its answer.
   * Closing the window, or no answer within a minute, means no microphone.
   */
  async function askForMicrophone() {
    const requestId = `mic_${Date.now().toString(36)}`;
    let windowId = null;
    const answered = new Promise((resolve) => {
      micAsks.set(requestId, resolve);
      setTimeout(() => resolve({ granted: false, reason: "no answer to the microphone request" }), MIC_ASK_MS);
    });
    try {
      const size = { width: 460, height: 260 };
      let place = {};
      try {
        const last = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
        if (last && [last.left, last.top, last.width, last.height].every(Number.isFinite)) {
          place = { left: Math.round(last.left + Math.max(0, (last.width - size.width) / 2)), top: Math.round(last.top + Math.max(0, (last.height - size.height) / 3)) };
        }
      } catch {}
      const win = await chrome.windows.create({ url: chrome.runtime.getURL(`recorder/mic.html#mic=${requestId}`), type: "popup", focused: true, ...size, ...place });
      windowId = win && Number.isInteger(win.id) ? win.id : null;
      if (windowId !== null) {
        try {
          await chrome.windows.update(windowId, { focused: true, drawAttention: true });
        } catch {}
        const onGone = (id) => {
          if (id !== windowId) return;
          chrome.windows.onRemoved.removeListener(onGone);
          const settle = micAsks.get(requestId);
          if (settle) settle({ granted: false, reason: "the microphone window was closed" });
        };
        chrome.windows.onRemoved.addListener(onGone);
      }
    } catch (e) {
      micAsks.delete(requestId);
      return { granted: false, reason: `the microphone request could not be shown (${errText(e)})` };
    }
    const said = await answered;
    micAsks.delete(requestId);
    if (windowId !== null) Promise.resolve(chrome.windows.remove(windowId)).catch(() => {});
    return said;
  }

  /** The answer from recorder/mic.html. */
  function onMicAnswer(msg) {
    const settle = micAsks.get(String(msg.requestId || ""));
    if (!settle) return false;
    micAsks.delete(String(msg.requestId || ""));
    settle({ granted: msg.granted === true, reason: typeof msg.reason === "string" ? msg.reason : "" });
    return true;
  }

  async function start() {
    state.epoch += 1;
    cancelClear();
    showStarting();
    const apiKey = await readTranscribeKey();
    let v;
    try {
      v = await deps.checkTranscribeKey(apiKey);
    } catch (e) {
      v = { ok: false, error: errText(e) };
    }
    // No usable transcription service is no reason not to record: clicks,
    // pages, frames and the sound are kept, and the narration can be
    // transcribed later with retranscribe_recording.
    const noTranscribe = !v || !v.ok ? String((v && v.error) || "transcription is not available").replace(/[.\s]+$/, "") : null;
    try {
      await ensureOffscreen();
    } catch (e) {
      setBadge("");
      setTitle(`Cannot record: ${errText(e)}`);
      return { ok: false, error: errText(e) };
    }
    const recordingId = mintRecordingId();
    state.startedAt = Date.now();
    state.imgSeq = 0;
    state.lastCapture = 0;
    const url0 = await currentPageUrl();
    setTitle("Starting the microphone. Wait for REC before you start talking.");
    const reply = await offscreen("start", { recording_id: recordingId, started_at: state.startedAt, apiKey, url0 });

    if (reply && reply.already && reply.session) {
      // A recording is still live in the offscreen document (the worker was
      // restarted and lost track of it). Take it over; never start over it.
      state.active = true;
      state.recordingId = reply.session.recording_id;
      state.startedAt = reply.session.started_at;
      showRecording();
      persist();
      broadcast(true);
      return { ok: true, resumed: true };
    }
    // The microphone is never a reason not to record. Not allowed yet: ask
    // the person in a window they can see (the offscreen document cannot show
    // Chrome's prompt). No microphone, refused, or the window closed: record
    // clicks, pages and frames without sound.
    let noMic = null;
    let current = reply;
    if (current && !current.ok && current.mic) {
      noMic = current.mic.reason || "the microphone did not start";
      if (current.mic.kind === "denied") {
        setTitle("Familiar wants your microphone: answer in the small window that opened.");
        const said = await askForMicrophone();
        if (said.granted) {
          current = await offscreen("start", { recording_id: recordingId, started_at: state.startedAt, apiKey, url0 });
          noMic = current && current.ok ? null : (current && current.mic && current.mic.reason) || "the microphone did not start";
        } else noMic = said.reason || "microphone access was not allowed";
      }
      if (noMic) current = await offscreen("start", { recording_id: recordingId, started_at: state.startedAt, apiKey, url0, noAudio: true });
    }
    if (!current || !current.ok) {
      // Only the recording itself (its database, the offscreen document) can stop a start.
      const error = (current && current.error) || "the recorder is not available";
      state.active = false;
      state.recordingId = null;
      persist();
      setBadge("");
      setTitle(`Cannot record: ${error}`);
      return { ok: false, error };
    }
    state.noMic = noMic;
    state.active = true;
    state.recordingId = recordingId;
    state.noTranscribe = noTranscribe;
    showRecording();
    persist();
    await broadcast(true);
    if (noMic) return { ok: true, audio: false, transcription: `skipped: no audio (${noMic})` };
    return noTranscribe ? { ok: true, transcription: `skipped: ${noTranscribe}` } : { ok: true };
  }

  async function stop(release = () => {}) {
    const epoch = ++state.epoch;
    const began = Date.now();
    const recordingId = state.recordingId;
    state.active = false;
    persist();
    menuTitle(false);
    cancelClear();
    showProcessing();
    broadcast(false);
    const mine = () => state.epoch === epoch;

    const r = await offscreen("stop");
    if (!r || !r.ok || !r.bundle) {
      const error = (r && r.error) || "the recorder did not answer";
      if (mine()) showResult("fail", `The recording could not be saved: ${error}.`);
      return { ok: false, error };
    }
    const bundle = r.bundle;
    const id = bundle.recording_id || recordingId;
    const schema = bundle.schema || SCHEMA_VERSION;

    let path = await persistTrace(id, schema, bundle.trace);
    if (!path) {
      if (mine())
        showResult("fail", "The recording could not be written to disk. Check that the native host is installed (run install.sh) and connected.");
      return { ok: false, error: "the recording could not be saved" };
    }

    if (mine()) showProcessing("saving audio");
    try {
      await saveAudio(bundle);
    } catch (e) {
      console.warn("[recorder] audio was not saved:", errText(e));
    }

    const noMic = state.noMic;
    const skipped = noMic ? `no audio (${noMic})` : state.noTranscribe;
    state.noTranscribe = null;
    state.noMic = null;
    persist();
    let status;
    if (skipped) {
      // Nothing to transcribe with: say so, keep the sound for later.
      status = `skipped: ${skipped}`;
      Object.assign(bundle.trace, { cognitive: [], transcript_segments: [] });
      bundle.summary = summaryLine(bundle.trace, status);
    } else {
      if (mine()) showProcessing("transcribing");
      status = mergeTranscript(bundle, await offscreen("transcribe"));
    }
    bundle.trace.transcript_status = status;
    bundle.transcriptStatus = status;

    const again = await persistTrace(id, schema, bundle.trace);
    if (again) path = again;

    await offscreen("copy", { text: referenceText({ path, transcriptStatus: status, recordingId: id }) });
    const shown = Date.now() - began;
    if (shown < MIN_PROCESSING_MS) await sleep(MIN_PROCESSING_MS - shown);
    if (mine()) {
      if (status === "ok") showResult("ok", `Saved to ${path}. A reference is on the clipboard: paste it into your coding agent.`);
      else if (noMic)
        showResult("warn", `Saved to ${path}, without narration: no sound was recorded (${noMic}). A reference is on the clipboard.`);
      else if (skipped)
        showResult(
          "warn",
          `Saved to ${path}, narration not transcribed (${skipped}). The sound is in the bundle's audio folder; once a transcription service is set, retranscribe_recording can transcribe it.`
        );
      else
        showResult(
          "warn",
          `Saved WITHOUT narration (${status}). A reference is on the clipboard; the raw audio is in the bundle's audio folder.`
        );
    }
    release();

    await offscreen("set_path", { recording_id: id, path });
    const summary = bundle.summary || summaryLine(bundle.trace, status);
    const outcome = await notifyClients({ recording_id: id, path, schema, summary, transcript_status: status });
    if (mine() && !state.active && !state.busy) {
      const note =
        outcome === "delivered"
          ? "Your coding agent session confirmed it received the recording."
          : outcome === "sent_unconfirmed"
            ? "Sent to the connected coding agent sessions, but none confirmed receipt."
            : "No coding agent session is connected; paste the reference from the clipboard.";
      setTitle(`Saved to ${path}. ${note}`);
    }
    return { ok: true, path, connectionState: outcome, transcriptStatus: status };
  }

  /** The toolbar click. Ignored while starting or while a stop is processing. */
  /** The right-click menu item, labelled for the current state. */
  function makeMenu() {
    const menus = chrome.contextMenus;
    if (!menus || typeof menus.create !== "function") return;
    const create = () => {
      try {
        menus.create({ id: RECORD_MENU_ID, title: state.active ? "Stop recording" : "Start recording", contexts: ["action"] }, () => void chrome.runtime.lastError);
      } catch {}
    };
    if (typeof menus.remove === "function") {
      try {
        const p = menus.remove(RECORD_MENU_ID, () => {
          void chrome.runtime.lastError;
          create();
        });
        if (p && typeof p.then === "function") p.then(() => {}, () => {});
        return;
      } catch {}
    }
    create();
  }

  function menuTitle(active) {
    try {
      if (chrome.contextMenus && typeof chrome.contextMenus.update === "function") {
        const p = chrome.contextMenus.update(RECORD_MENU_ID, { title: active ? "Stop recording" : "Start recording" }, () => void chrome.runtime.lastError);
        if (p && typeof p.then === "function") p.then(() => {}, () => {});
      }
    } catch {}
  }

  async function toggle() {
    await hydrated;
    if (state.busy) return { ok: false, error: "busy" };
    const token = {};
    busyToken = token;
    state.busy = true;
    const release = () => {
      if (busyToken === token) {
        busyToken = null;
        state.busy = false;
      }
    };
    try {
      return state.active ? await stop(release) : await start();
    } catch (e) {
      setTitle(`Recorder error: ${errText(e)}`);
      return { ok: false, error: errText(e) };
    } finally {
      release();
    }
  }

  // ---- retranscribe_recording -----------------------------------------------------------

  async function retranscribe(args) {
    const id = args && typeof args.recording_id === "string" ? args.recording_id.trim() : "";
    if (!id) return text("Error: recording_id is required (the rec_... id from the recording's bundle path).");
    const apiKey = await readTranscribeKey();
    let r = null;
    try {
      await ensureOffscreen();
      r = await offscreen("retranscribe", { recording_id: id, apiKey });
    } catch (e) {
      r = { ok: false, error: errText(e) };
    }
    if (!r || !r.ok) return text(`Error: retranscribing ${id} failed: ${(r && r.error) || "the recorder did not answer"}.`);
    const trace = r.trace || {};
    const path = await persistTrace(id, trace.schema || SCHEMA_VERSION, trace);
    const count = Array.isArray(r.cognitive) ? r.cognitive.length : 0;
    const where = path
      ? `The updated trace is at ${path}/trace.json.`
      : "Warning: the updated trace could not be written to disk (is the native host connected?); the browser's copy was updated.";
    return text(`Recording ${id} was transcribed again: status ${r.transcript_status}, ${count} utterance${count === 1 ? "" : "s"}. ${where}`);
  }

  // ---- listeners ---------------------------------------------------------------------------

  function install() {
    hydrated = hydrate();

    // The icon's click opens the chat panel (panel module); recording is
    // started and stopped from its right-click menu and a keyboard command.
    makeMenu();
    if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(() => makeMenu());
    if (chrome.contextMenus && chrome.contextMenus.onClicked) {
      chrome.contextMenus.onClicked.addListener((info) => {
        if (info && info.menuItemId === RECORD_MENU_ID) toggle();
      });
    }
    if (chrome.commands && chrome.commands.onCommand) {
      chrome.commands.onCommand.addListener((command) => {
        if (command === RECORD_COMMAND) toggle();
      });
    }

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg !== "object") return undefined;
      if (msg.type === "audit_events") {
        if (typeof deps.onAuditEvents === "function") {
          try {
            Promise.resolve(deps.onAuditEvents(msg, sender)).catch(() => {});
          } catch {}
        }
        return undefined;
      }
      if (sender && sender.id && sender.id !== chrome.runtime.id) return undefined;
      if (msg.__familiar === "behavior_event") {
        onBehavior(msg, sender).catch(() => {});
        return undefined;
      }
      if (msg.__familiar === "cursor_batch") {
        onCursor(msg).catch(() => {});
        return undefined;
      }
      if (msg.familiar === "recorder:mic_answer" && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL("recorder/mic.html"))) {
        sendResponse({ ok: onMicAnswer(msg) });
        return undefined;
      }
      if (msg.__familiar === "recorder_hello") {
        hydrated.then(
          () => sendResponse({ on: state.active }),
          () => sendResponse({ on: false })
        );
        return true;
      }
      return undefined;
    });

    chrome.tabs.onActivated.addListener((info) => {
      tabEvent({ tab: info.tabId, action: "tab_activated" }).catch(() => {});
    });
    chrome.tabs.onCreated.addListener((tab) => {
      tabEvent({ tab: tab.id, action: "tab_opened", url: tab.url || tab.pendingUrl || "", command: { tool: "tabs_create_mcp", input: {} } }).catch(() => {});
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      if (typeof deps.onTabRemoved === "function") {
        try {
          Promise.resolve(deps.onTabRemoved(tabId)).catch(() => {});
        } catch {}
      }
      tabEvent({ tab: tabId, action: "tab_closed", command: { tool: "tabs_close_mcp", input: {} } }).catch(() => {});
    });
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (!changeInfo || !changeInfo.url) return;
      tabEvent({ tab: tabId, action: "navigate", url: changeInfo.url, command: { tool: "navigate", input: { url: changeInfo.url } } }).catch(() => {});
    });
  }

  return {
    state,
    install,
    toggle,
    start,
    stop,
    onRecordingSaved,
    handleAck,
    retranscribe,
    persistTrace,
    get hydrated() {
      return hydrated;
    }
  };
}
