// Session audit: read side.
//
// Both the service worker (for checkpoints) and the viewer on the options page
// import this file, which keeps the two from drifting apart on how actions
// group into segments. segmentsOf() and the small
// helpers are pure; the rest take a store (see store.js) and default to the
// shared IndexedDB one. No browser global is touched at import time.

import { defaultStore } from "./store.js";

/**
 * Split a session's action log into segments: runs of consecutive actions on
 * the same rrweb stream. Actions without a stream are skipped. Going back to a
 * tab (or stream) seen earlier opens a new segment; grouping is by stream in
 * action order, never by tab.
 *
 * @returns {Array<{ streamId, tabId, tStart, tEnd, actions }>}
 */
export function segmentsOf(session) {
  const actions = session && Array.isArray(session.actions) ? session.actions : [];
  const out = [];
  for (const a of actions) {
    if (!a || !a.streamId) continue;
    const prev = out[out.length - 1];
    if (prev && prev.streamId === a.streamId) {
      prev.tEnd = a.t;
      prev.actions.push(a);
    } else {
      out.push({ streamId: a.streamId, tabId: a.tabId ?? null, tStart: a.t, tEnd: a.t, actions: [a] });
    }
  }
  return out;
}

/** Host of a URL, or null when there is none to show (unparseable, about:, file:). */
export function hostOf(url) {
  if (typeof url !== "string" || !url) return null;
  try {
    const h = new URL(url).host;
    return h || null;
  } catch {
    return null;
  }
}

/** Short label for where a segment happened: the host, else "tab <id>". */
export function siteLabel(stream, tabId) {
  return hostOf(stream && stream.url) || `tab ${tabId ?? "?"}`;
}

/**
 * Summary row for the session list. `streamsById` maps stream ids to stream
 * records (events not needed).
 */
export function summarizeSession(session, streamsById) {
  const segments = segmentsOf(session);
  const tabs = new Set();
  const journey = [];
  let title = "";
  let url = "";
  for (const seg of segments) {
    if (seg.tabId != null) tabs.add(seg.tabId);
    const stream = streamsById[seg.streamId] || null;
    const label = siteLabel(stream, seg.tabId);
    if (journey[journey.length - 1] !== label) journey.push(label);
    if (!title && stream && stream.title) title = stream.title;
    if (!url && stream && stream.url) url = stream.url;
  }
  return {
    sessionId: session.sessionId,
    clientId: session.clientId ?? null,
    sessionKey: session.sessionKey ?? null,
    sessionName: session.sessionName ?? null,
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
    actionCount: Array.isArray(session.actions) ? session.actions.length : 0,
    segmentCount: segments.length,
    tabs: tabs.size,
    journey,
    title: title || "(untitled)",
    url
  };
}

/** Every stored session, newest first, as summaries. */
export async function listSessions(store = defaultStore()) {
  const [sessions, streams] = await Promise.all([store.allSessions(), store.allStreams()]);
  const byId = {};
  for (const s of streams) byId[s.streamId] = s;
  return sessions
    .map((s) => summarizeSession(s, byId))
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

/**
 * One session in full: `{ session, segments, streams }`, where `streams` maps
 * each stream the segments use to its record plus `events` (all chunks in seq
 * order, concatenated). Streams without a record are left out. Null when the
 * session does not exist.
 */
export async function readSession(sessionId, store = defaultStore()) {
  const session = await store.getSession(sessionId);
  if (!session) return null;
  const segments = segmentsOf(session);
  const streams = {};
  for (const id of new Set(segments.map((s) => s.streamId))) {
    const rec = await store.getStream(id);
    if (!rec) continue;
    const chunks = await store.chunksOf(id);
    const events = [];
    for (const c of chunks) if (Array.isArray(c.events)) for (const e of c.events) events.push(e);
    streams[id] = { ...rec, events };
  }
  return { session, segments, streams };
}

/**
 * Delete a session, its stream records and their chunks. A stream another
 * session also used goes too (two clients acting on one document); the
 * other session then shows those actions without a replay.
 */
export async function deleteSession(sessionId, store = defaultStore()) {
  const session = await store.getSession(sessionId);
  if (!session) return false;
  const ids = new Set();
  for (const a of session.actions || []) if (a && a.streamId) ids.add(a.streamId);
  for (const id of ids) await store.deleteStream(id);
  await store.deleteSessionRecord(sessionId);
  return true;
}
