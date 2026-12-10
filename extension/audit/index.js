// Session audit: service worker side.
//
// When the default config has audit_mode "audit", every MCP tool call that
// names a tab first makes sure that tab's document runs an rrweb recorder
// (audit/inject.js, injected on demand into the isolated world), then the call
// is appended to the calling session's action log. The page streams rrweb
// events back in small batches; they are stored as chunks in IndexedDB. A few
// seconds after activity the whole session is written to disk through the
// native host (<configDir>/audits/<sessionId>/audit.json).
//
// Sessions are keyed by our own session id (meta.session: FAMILIAR_SESSION or the
// host's "client-<n>" fallback), so one MCP client keeps one audit across a
// host respawn. A session idle for 30 minutes starts a new audit.
//
// This module never sees the native port: the dispatch hook passes a `post`
// function. Any failure in here is swallowed; auditing must never change or
// fail a tool call.
//
// Worker hooks (background.js):
//   setEnabled(defaults.audit_mode === "audit")   after hydration and on change
//   await noteToolCall({ requestId, msg, tool, args, summary, post })   before a tool runs
//   claimRuntimeMessage(msg)                      first thing in runtime.onMessage
//   tabRemoved(tabId)                             in tabs.onRemoved

import { defaultStore, setDefaultStore } from "./store.js";
import { segmentsOf, listSessions, readSession, deleteSession, hostOf, summarizeSession } from "./read.js";

export { segmentsOf, listSessions, readSession, deleteSession, hostOf, summarizeSession };

/** Per-stream cap on stored event JSON; past it the stream is marked truncated. */
export const STREAM_BYTE_CAP = 40 * 1024 * 1024;
/** A session with no action for this long is closed; the next action opens a new one. */
export const SESSION_IDLE_MS = 30 * 60 * 1000;
/** endQuietStreams() ends streams with no event for this long. */
export const STREAM_IDLE_MS = 30 * 60 * 1000;
/** Delay between the first action after a save and the next checkpoint. */
export const CHECKPOINT_DELAY_MS = 5000;
/**
 * Native messages from the extension to the host are limited to 64 MB. A
 * session whose estimated JSON size is at most this many characters goes out
 * as one save_audit message; a bigger one is sent as save_audit_chunk pieces.
 */
export const SINGLE_SAVE_MAX_CHARS = 16 * 1024 * 1024;
/**
 * Characters per save_audit_chunk. A UTF-16 unit costs at most 6 bytes once
 * serialized (a \uXXXX escape), so a chunk stays under 48 MB on the wire.
 */
export const SAVE_CHUNK_CHARS = 8 * 1024 * 1024;
const PING_TIMEOUT_MS = 2000;
const READY_WAIT_MS = 3000;

const settings = {
  store: null,
  now: () => Date.now(),
  checkpointDelayMs: CHECKPOINT_DELAY_MS,
  singleSaveMaxChars: SINGLE_SAVE_MAX_CHARS,
  saveChunkChars: SAVE_CHUNK_CHARS,
  streamByteCap: STREAM_BYTE_CAP
};

function store() {
  return settings.store || defaultStore();
}

function now() {
  return settings.now();
}

// --- enablement --------------------------------------------------------------

// null until the worker has told us (config hydration can finish after the
// first page batch or tool call arrives on a fresh worker).
let enabled = null;
let markKnown;
let known = new Promise((r) => (markKnown = r));

/** Turn auditing on or off. True only for the exact boolean true. */
export function setEnabled(on) {
  const was = enabled;
  enabled = on === true;
  markKnown();
  // Turning it off stops the recorders that are still running, so "off"
  // really stores nothing more.
  if (was === true && !enabled) endOpenStreams("disabled", true).catch(() => {});
}

export function isEnabled() {
  return enabled === true;
}

function waitUntilKnown() {
  if (enabled !== null) return Promise.resolve();
  return Promise.race([known, new Promise((r) => setTimeout(r, READY_WAIT_MS))]);
}

// --- small helpers -------------------------------------------------------------

const locks = new Map();

/** Run fn after every earlier fn queued under the same key (read-modify-write safety). */
function serial(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.then(
    () => {},
    () => {}
  );
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

function chromeApi() {
  return globalThis.chrome;
}

function raceDeadline(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

let lastStreamStamp = 0;
function mintStreamId(tabId) {
  let t = now();
  if (t <= lastStreamStamp) t = lastStreamStamp + 1;
  lastStreamStamp = t;
  return `s${tabId}_${t}`;
}

/** A session key made safe for ids (and so for folder names on disk). */
export function sessionIdPart(key) {
  const s = String(key ?? "")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return s || "session";
}

/** Same rule as the worker's request meta: `h<digits>_` prefix gives the host client id. */
export function metaFromRequestId(requestId, msg) {
  const clientId = (String(requestId ?? "").match(/^h(\d+)_/) || [])[1] ?? null;
  const session = (msg && typeof msg.session === "string" && msg.session) || (clientId ? `client-${clientId}` : null);
  return { clientId, session, sessionName: (msg && msg.sessionName) || null };
}

// --- page side control -----------------------------------------------------------

// These run inside the tab (executeScript func): self-contained, no closures.
function pageStart(streamId, options) {
  const start = window.__familiarAuditStart;
  if (typeof start !== "function") return { ok: false, error: "audit script is not loaded" };
  return start(streamId, options);
}

function pageStop() {
  const stop = window.__familiarAuditStop;
  if (typeof stop !== "function") return { ok: false, error: "audit script is not loaded" };
  return stop();
}

async function pingTab(tabId) {
  try {
    const answer = await raceDeadline(chromeApi().tabs.sendMessage(tabId, { type: "audit_ping" }, { frameId: 0 }), PING_TIMEOUT_MS);
    return answer && typeof answer.streamId === "string" && answer.streamId ? answer.streamId : null;
  } catch {
    // No listener (fresh document), restricted page, or tab gone.
    return null;
  }
}

async function stopInTab(tabId) {
  try {
    await chromeApi().scripting.executeScript({ target: { tabId }, func: pageStop });
  } catch {}
}

async function tabInfo(tabId) {
  try {
    const tab = await chromeApi().tabs.get(tabId);
    return { url: (tab && (tab.url || tab.pendingUrl)) || "", title: (tab && tab.title) || "" };
  } catch {
    return { url: "", title: "" };
  }
}

function newStreamRecord(streamId, tabId, t, info) {
  return {
    streamId,
    tabId,
    startedAt: t,
    endedAt: null,
    url: info.url,
    title: info.title,
    seqCount: 0,
    bytes: 0,
    events: 0,
    truncated: false,
    lastEventAt: t
  };
}

/**
 * Make sure the tab's current document is being recorded. Returns its stream
 * id, or null (auditing off, restricted page, injection failed). Never throws.
 */
export async function ensureStream(tabId) {
  if (!isEnabled() || !Number.isInteger(tabId)) return null;
  try {
    return await serial(`tab:${tabId}`, () => startOrReuse(tabId));
  } catch {
    return null;
  }
}

async function startOrReuse(tabId) {
  // The page is the source of truth: the worker may have been evicted while
  // the document kept recording.
  const live = await pingTab(tabId);
  if (live) {
    if (await store().getStream(live)) return live;
    // Recording, but its record is gone (the session was deleted in the
    // viewer). Later batches would be dropped and the full snapshot is lost,
    // so restart the recorder for a fresh snapshot under a new id.
    await stopInTab(tabId);
  }

  const c = chromeApi();
  let streamId = mintStreamId(tabId);
  let started;
  try {
    await c.scripting.executeScript({ target: { tabId }, files: ["vendor/rrweb.umd.min.js", "audit/inject.js"] });
    const results = await c.scripting.executeScript({
      target: { tabId },
      func: pageStart,
      args: [streamId, { maskInputs: false }]
    });
    started = results && results[0] && results[0].result;
  } catch {
    // chrome://, the Web Store, a closed tab: nothing is recorded, the action
    // is still logged with streamId null.
    return null;
  }
  if (!started || started.ok !== true) return null;
  if (started.already && typeof started.streamId === "string" && started.streamId) {
    streamId = started.streamId;
    if (await store().getStream(streamId)) return streamId;
  }
  const t = now();
  await store().putStream(newStreamRecord(streamId, tabId, t, await tabInfo(tabId)));
  return streamId;
}

// --- ingest -------------------------------------------------------------------------

/**
 * Store one batch from a page: `{ type: "audit_events", streamId, seq, events }`.
 * Resolves with what happened (for tests); never throws.
 */
export async function ingest(msg) {
  try {
    if (!msg || typeof msg.streamId !== "string" || !msg.streamId) return { stored: false, reason: "no-stream" };
    if (!Array.isArray(msg.events) || msg.events.length === 0) return { stored: false, reason: "no-events" };
    if (!Number.isInteger(msg.seq) || msg.seq < 0) return { stored: false, reason: "bad-seq" };
    await waitUntilKnown();
    if (enabled === false) return { stored: false, reason: "disabled" };
    const { streamId, seq, events } = msg;
    return await serial(`stream:${streamId}`, async () => {
      const s = await store().getStream(streamId);
      if (!s) return { stored: false, reason: "unknown-stream" };
      if (s.truncated) return { stored: false, reason: "truncated" };
      const size = JSON.stringify(events).length;
      const t = now();
      if ((s.bytes || 0) + size > settings.streamByteCap) {
        s.truncated = true;
        s.endedAt = t;
        await store().putStream(s);
        return { stored: false, reason: "cap" };
      }
      s.seqCount = Math.max(s.seqCount || 0, seq + 1);
      s.bytes = (s.bytes || 0) + size;
      s.events = (s.events || 0) + events.length;
      s.lastEventAt = t;
      await store().saveBatch(s, { streamId, seq, events });
      return { stored: true };
    });
  } catch (e) {
    return { stored: false, reason: "error", error: String((e && e.message) || e) };
  }
}

/**
 * For the worker's runtime.onMessage listener: claims audit_events messages
 * (fire and forget, no response) and returns true; false for anything else.
 */
export function claimRuntimeMessage(msg) {
  if (!msg || msg.type !== "audit_events") return false;
  ingest(msg).catch(() => {});
  return true;
}

// --- stream endings ---------------------------------------------------------------------

async function endStream(streamId, fields) {
  return serial(`stream:${streamId}`, async () => {
    const s = await store().getStream(streamId);
    if (!s || s.endedAt != null) return false;
    Object.assign(s, { endedAt: now() }, fields || {});
    await store().putStream(s);
    return true;
  });
}

/** The tab closed: every open stream of it ends now. */
export async function tabRemoved(tabId) {
  try {
    const streams = await store().allStreams();
    for (const s of streams) if (s.tabId === tabId && s.endedAt == null) await endStream(s.streamId);
  } catch {}
}

async function endOpenStreams(reason, stopPages, filter = () => true) {
  const streams = await store().allStreams();
  const ended = [];
  for (const s of streams) {
    if (s.endedAt != null || !filter(s)) continue;
    if (await endStream(s.streamId, { endedReason: reason })) {
      ended.push(s.streamId);
      if (stopPages) await stopInTab(s.tabId);
    }
  }
  return ended;
}

/**
 * End streams with no event (or, without events, no start) in the last 30
 * minutes and stop their recorders. Choice: this is exported but NOT
 * scheduled, matching the behavior the spec describes; a caller may run it from
 * the worker's keepalive alarm. Returns the ended stream ids.
 */
export async function endQuietStreams() {
  try {
    const cutoff = now() - STREAM_IDLE_MS;
    return await endOpenStreams("idle", true, (s) => (s.lastEventAt ?? s.startedAt ?? 0) < cutoff);
  } catch {
    return [];
  }
}

// --- actions and sessions -----------------------------------------------------------------

const sessionByKey = new Map(); // session key -> current audit session id (cache)

async function currentSession(key, t) {
  let session = null;
  const cached = sessionByKey.get(key);
  if (cached) {
    session = await store().getSession(cached);
    if (session && session.sessionKey !== key) session = null;
  }
  if (!session) {
    for (const s of await store().allSessions()) {
      if (String(s.sessionKey) !== key) continue;
      if (!session || (s.startedAt || 0) > (session.startedAt || 0)) session = s;
    }
  }
  if (session && t - (session.lastActivityAt || 0) < SESSION_IDLE_MS) return session;
  return null;
}

/**
 * Log one action. `key` is our session id; nothing happens without one or
 * when auditing is off. Resolves with the audit session id or null; never
 * throws.
 *
 * Two call forms:
 *   noteAction({ key, clientId, sessionName, tool, action, tabId, detail, post })
 *   noteAction(key, tool, action, tabId, detail, post)
 */
export async function noteAction(first, ...rest) {
  const o =
    first && typeof first === "object"
      ? first
      : { key: first, tool: rest[0], action: rest[1], tabId: rest[2], detail: rest[3], post: rest[4] };
  let { key, clientId = null, sessionName = null, tool, action = null, tabId = null, detail = null, post } = o;
  try {
    if (!isEnabled() || key == null || key === "") return null;
    key = String(key);
    const streamId = Number.isInteger(tabId) ? await ensureStream(tabId) : null;
    const sessionId = await serial(`session:${key}`, async () => {
      const t = now();
      let session = await currentSession(key, t);
      if (!session) {
        let id = `${sessionIdPart(key)}_${t}`;
        for (let n = 1; await store().getSession(id); n++) id = `${sessionIdPart(key)}_${t + n}`;
        session = { sessionId: id, sessionKey: key, clientId, sessionName, startedAt: t, lastActivityAt: t, actions: [] };
      }
      if (clientId != null) session.clientId = String(clientId);
      if (sessionName) session.sessionName = sessionName;
      session.actions.push({
        t,
        tool: String(tool ?? ""),
        action: typeof action === "string" ? action : null,
        tabId: Number.isInteger(tabId) ? tabId : null,
        streamId: streamId || null,
        detail: typeof detail === "string" ? detail.slice(0, 200) : null
      });
      session.lastActivityAt = t;
      await store().putSession(session);
      sessionByKey.set(key, session.sessionId);
      return session.sessionId;
    });
    scheduleCheckpoint(sessionId, post);
    return sessionId;
  } catch {
    return null;
  }
}

/**
 * The dispatch hook: note an MCP tool call before it runs. `post` sends one
 * message to the native host and must swallow its own errors. Never throws.
 */
export async function noteToolCall({ requestId, msg, tool, args, summary, post, meta } = {}) {
  try {
    if (enabled === null) await waitUntilKnown();
    if (!isEnabled()) return null;
    const m = meta && typeof meta === "object" ? meta : metaFromRequestId(requestId, msg);
    const a = args && typeof args === "object" ? args : {};
    return await noteAction({
      key: m.session,
      clientId: m.clientId ?? null,
      sessionName: m.sessionName ?? null,
      tool,
      action: a.action,
      tabId: a.tabId,
      detail: summary,
      post
    });
  } catch {
    return null;
  }
}

// --- checkpoints ------------------------------------------------------------------------------

const pendingCheckpoints = new Map(); // sessionId -> { timer, post }

function scheduleCheckpoint(sessionId, post) {
  const pending = pendingCheckpoints.get(sessionId);
  if (pending) {
    if (typeof post === "function") pending.post = post;
    return;
  }
  const entry = { post, timer: null };
  entry.timer = setTimeout(() => {
    pendingCheckpoints.delete(sessionId);
    checkpoint(sessionId, entry.post).catch(() => {});
  }, settings.checkpointDelayMs);
  pendingCheckpoints.set(sessionId, entry);
}

/** Run every pending checkpoint now (tests, or a worker about to go idle). */
export async function flushCheckpoints() {
  const all = [...pendingCheckpoints.entries()];
  pendingCheckpoints.clear();
  const out = [];
  for (const [sessionId, entry] of all) {
    clearTimeout(entry.timer);
    out.push(await checkpoint(sessionId, entry.post).catch(() => ({ sent: false })));
  }
  return out;
}

/**
 * Pretty JSON of `value` (identical to JSON.stringify(value, null, 2)),
 * produced in pieces so a payload far bigger than one string never has to
 * exist at once. Containers are walked down to `walkDepth`; anything deeper
 * (single rrweb events) is stringified whole and re-indented.
 */
export function* prettyJsonPieces(value, indent = "", depth = 0, walkDepth = 4) {
  if (value && typeof value.toJSON === "function") value = value.toJSON();
  const inner = indent + "  ";
  if (depth < walkDepth && Array.isArray(value)) {
    if (value.length === 0) {
      yield "[]";
      return;
    }
    yield "[\n";
    for (let i = 0; i < value.length; i++) {
      yield inner;
      const v = value[i];
      if (v === undefined || typeof v === "function" || typeof v === "symbol") yield "null";
      else yield* prettyJsonPieces(v, inner, depth + 1, walkDepth);
      yield i < value.length - 1 ? ",\n" : "\n";
    }
    yield indent + "]";
    return;
  }
  if (depth < walkDepth && value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => {
      const v = value[k];
      return !(v === undefined || typeof v === "function" || typeof v === "symbol");
    });
    if (keys.length === 0) {
      yield "{}";
      return;
    }
    yield "{\n";
    for (let i = 0; i < keys.length; i++) {
      yield `${inner}${JSON.stringify(keys[i])}: `;
      yield* prettyJsonPieces(value[keys[i]], inner, depth + 1, walkDepth);
      yield i < keys.length - 1 ? ",\n" : "\n";
    }
    yield indent + "}";
    return;
  }
  const text = JSON.stringify(value, null, 2);
  yield text === undefined ? "null" : indent ? text.replace(/\n/g, "\n" + indent) : text;
}

function estimateChars(payload) {
  let n = JSON.stringify({ session: payload.session, segments: payload.segments }).length;
  for (const s of Object.values(payload.streams || {})) n += (s.bytes || 0) + 1024;
  return n;
}

function newSaveId() {
  return `${now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The native messages that write `payload` to disk. Small sessions: one
 * `save_audit`. Large ones: `save_audit_chunk` messages
 * `{ session_id, save_id, index, last, data }`; their data, joined in index
 * order, is the same pretty JSON the host writes for save_audit, and only the
 * final one has `last: true`.
 */
export function* saveMessages(sessionId, payload, { singleMaxChars = settings.singleSaveMaxChars, chunkChars = settings.saveChunkChars } = {}) {
  if (estimateChars(payload) <= singleMaxChars) {
    yield { type: "save_audit", session_id: sessionId, payload };
    return;
  }
  const saveId = newSaveId();
  let index = 0;
  let held = null; // one chunk is held back so the final one can carry last: true
  const make = (data) => ({ type: "save_audit_chunk", session_id: sessionId, save_id: saveId, index: index++, last: false, data });
  let buf = "";
  for (const p of prettyJsonPieces(payload)) {
    buf += p;
    while (buf.length >= chunkChars) {
      let cut = chunkChars;
      const c = buf.charCodeAt(cut - 1);
      if (cut > 1 && c >= 0xd800 && c <= 0xdbff) cut--;
      if (held) yield held;
      held = make(buf.slice(0, cut));
      buf = buf.slice(cut);
    }
  }
  if (buf.length || !held) {
    if (held) yield held;
    held = make(buf);
  }
  held.last = true;
  yield held;
}

/**
 * Write the session to disk through the host. `post(message)` sends one
 * native message. Resolves with `{ sent, messages, mode }`; never throws.
 */
export async function checkpoint(sessionId, post) {
  try {
    if (typeof post !== "function") return { sent: false, reason: "no-post" };
    const payload = await readSession(sessionId, store());
    if (!payload) return { sent: false, reason: "no-session" };
    let count = 0;
    let mode = "single";
    for (const m of saveMessages(sessionId, payload)) {
      if (m.type === "save_audit_chunk") mode = "chunked";
      post(m);
      count++;
    }
    return { sent: true, messages: count, mode };
  } catch (e) {
    return { sent: false, reason: "error", error: String((e && e.message) || e) };
  }
}

// --- tests ----------------------------------------------------------------------------------------

/**
 * Test hook: swap the store, clock and limits. Call with no argument to reset.
 * Also forgets in-memory state (session cache, locks, pending checkpoints).
 */
export function configureForTest(opts = {}) {
  settings.store = opts.store || null;
  if (opts.store) setDefaultStore(opts.store);
  settings.now = opts.now || (() => Date.now());
  settings.checkpointDelayMs = opts.checkpointDelayMs ?? CHECKPOINT_DELAY_MS;
  settings.singleSaveMaxChars = opts.singleSaveMaxChars ?? SINGLE_SAVE_MAX_CHARS;
  settings.saveChunkChars = opts.saveChunkChars ?? SAVE_CHUNK_CHARS;
  settings.streamByteCap = opts.streamByteCap ?? STREAM_BYTE_CAP;
  for (const e of pendingCheckpoints.values()) clearTimeout(e.timer);
  pendingCheckpoints.clear();
  sessionByKey.clear();
  locks.clear();
  lastStreamStamp = 0;
  if ("enabled" in opts) {
    enabled = opts.enabled === null ? null : opts.enabled === true;
    if (enabled === null) known = new Promise((r) => (markKnown = r));
    else markKnown();
  }
}
