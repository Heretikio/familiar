// Layout for the recordings viewer's timeline. Pure: no DOM, no chrome.*,
// so node tests can check it.
//
// Three lanes (behavior, cursor gestures, narration) share one vertical time
// axis. Time pushes the position down a few pixels per second, so quiet
// stretches show as gaps; when a lane is still occupied by its previous
// block, the shared position is pushed further for every lane. The lanes
// therefore stay aligned with each other and with the time rail, and no
// block overlaps another in its lane.

export const PX_PER_SEC = 4;
export const MAX_GAP_PX = 160; // one long idle stretch never takes more than this
export const GESTURE_GAP_MS = 500;
export const LANES = Object.freeze({ behavior: 0, cursor: 1, narration: 2 });

const TOP = 8;
const BOTTOM = 12;
const GAP = 3;
const H_MARK = 22;
const H_GESTURE_FRAME = 72;
const H_GESTURE_PLAIN = 16;
const LINE = 16;

/** Cursor points into gestures: a pause longer than 500 ms starts a new one. */
export function groupGestures(cursor, gapMs = GESTURE_GAP_MS) {
  const out = [];
  let cur = null;
  for (const p of cursor || []) {
    if (!p || typeof p.t !== "number") continue;
    if (!cur || p.t - cur.t1 > gapMs) {
      cur = { t0: p.t, t1: p.t, points: [] };
      out.push(cur);
    }
    cur.points.push(p);
    cur.t1 = p.t;
  }
  return out;
}

/** The frame whose time is closest to t, or null. */
export function nearestFrame(images, t) {
  let best = null;
  let bestD = Infinity;
  for (const img of images || []) {
    if (!img || typeof img.t !== "number") continue;
    const d = Math.abs(img.t - t);
    if (d < bestD) {
      best = img;
      bestD = d;
    }
  }
  return best;
}

export function hasViewport(frame) {
  return !!frame && Number(frame.vw) > 0 && Number(frame.vh) > 0;
}

function utterHeight(text) {
  const lines = Math.min(4, Math.max(1, Math.ceil(String(text || "").length / 38)));
  return lines * LINE + 6;
}

/** A tick step (ms) that gives a readable rail for this length. */
export function tickStep(totalMs) {
  const steps = [1000, 2000, 5000, 10000, 15000, 30000, 60000];
  for (const s of steps) if (totalMs / s <= 30) return s;
  return 60000;
}

/**
 * trace -> { items, ticks, height }.
 * items: [{ lane, kind, t, top, height, data }], data being the behavior
 * event, the gesture ({ t0, t1, points, frame }) or the utterance.
 * frames: the image list used for gesture thumbnails (defaults to trace.images).
 */
export function layoutTimeline(trace, frames) {
  const t = trace || {};
  const images = frames || t.images || [];
  const entries = [];
  for (const b of t.behavior || []) {
    if (b && typeof b.t === "number") entries.push({ lane: LANES.behavior, kind: "behavior", t: b.t, height: H_MARK, data: b });
  }
  for (const g of groupGestures(t.cursor)) {
    const frame = nearestFrame(images, (g.t0 + g.t1) / 2);
    const withFrame = hasViewport(frame);
    entries.push({ lane: LANES.cursor, kind: "gesture", t: g.t0, height: withFrame ? H_GESTURE_FRAME : H_GESTURE_PLAIN, data: { ...g, frame: frame || null } });
  }
  for (const u of t.cognitive || []) {
    if (u && typeof u.t === "number") entries.push({ lane: LANES.narration, kind: "utterance", t: u.t, height: utterHeight(u.text), data: u });
  }
  entries.sort((a, b) => a.t - b.t || a.lane - b.lane);

  const laneBottom = [TOP, TOP, TOP];
  const anchors = [{ t: 0, pos: TOP }];
  let pos = TOP;
  let prevT = 0;
  for (const e of entries) {
    const advance = Math.min(MAX_GAP_PX, (Math.max(0, e.t - prevT) / 1000) * PX_PER_SEC);
    pos = Math.max(pos + advance, laneBottom[e.lane]);
    prevT = Math.max(prevT, e.t);
    e.top = Math.round(pos);
    laneBottom[e.lane] = pos + e.height + GAP;
    anchors.push({ t: e.t, pos });
  }

  let endT = prevT;
  for (const u of t.cognitive || []) if (u && typeof u.end === "number") endT = Math.max(endT, u.end);
  if (typeof t.ended_at === "number" && typeof t.started_at === "number") endT = Math.max(endT, t.ended_at - t.started_at);
  const tail = Math.min(MAX_GAP_PX, (Math.max(0, endT - prevT) / 1000) * PX_PER_SEC);
  const endPos = Math.max(pos + tail, ...laneBottom);
  anchors.push({ t: endT, pos: endPos });

  const posAt = (T) => {
    let i = 0;
    while (i + 1 < anchors.length && anchors[i + 1].t <= T) i++;
    const a = anchors[i];
    const next = anchors[i + 1];
    const p = a.pos + ((T - a.t) / 1000) * PX_PER_SEC;
    return next ? Math.min(p, next.pos) : p;
  };

  const ticks = [];
  const step = tickStep(endT);
  let lastTop = -Infinity;
  for (let T = 0; T <= endT; T += step) {
    const top = Math.round(posAt(T));
    if (top - lastTop < 12) continue;
    ticks.push({ t: T, top });
    lastTop = top;
  }

  return { items: entries, ticks, height: Math.round(endPos + BOTTOM) };
}
