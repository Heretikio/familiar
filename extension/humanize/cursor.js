// Cursor geometry and timing for the humanize planners: Fitts-shaped move
// durations, a single-bow eased path sampled on a steady device clock, small
// tremor, an occasional overshoot with a correction, and landing points
// inside a box.
//
// Pure module: no chrome.*, no DOM, no timers. Points are { x, y } in CSS
// pixels of the viewport; durations are milliseconds.

import { clamp } from "./rng.js";

/** Device sample interval (about 125 Hz polling). Never scaled by the tier. */
export const SAMPLE_MS = 8;
/** Target size assumed when the caller does not give one. */
export const DEFAULT_TARGET = 24;

const MIN_MOVE_MS = 40;
const MAX_MOVE_MS = 2000;
const MIN_HOP_MS = 24;

export function distance(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function isPoint(p) {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
}

/** Where a hand with no known position starts: up and to the left of the target. */
export function defaultStart(to) {
  return { x: Math.max(0, Math.round(to.x - 200)), y: Math.max(0, Math.round(to.y - 150)) };
}

/** Fitts's-law shaped move time at the natural tier, before persona and tier. */
export function fittsMs(dist, targetSize = DEFAULT_TARGET) {
  const w = clamp(Number(targetSize) || DEFAULT_TARGET, 8, 260);
  const id = Math.log2(dist / w + 1);
  return 25 + 160 * id;
}

// Minimum-jerk progress: accelerate, cruise, decelerate.
function ease(t) {
  return t * t * t * (10 - 15 * t + 6 * t * t);
}

/**
 * Sample one segment along `curve(e)` (e in 0..1 is eased progress).
 * Appends to `out`, which carries the running clock and the last emitted point.
 */
function sampleSegment(out, rng, curve, durMs, tremorSd, { pause = 0, exactEnd = null } = {}) {
  const n = Math.max(3, Math.round(durMs / SAMPLE_MS));
  out.pending += pause;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const p = curve(ease(t));
    let x, y;
    if (i === n && exactEnd) {
      x = exactEnd.x;
      y = exactEnd.y;
    } else {
      // Tremor fades out towards the end of each segment.
      const sd = tremorSd * Math.sqrt(Math.sin(Math.PI * t));
      x = Math.round(p.x + rng.gauss(0, sd));
      y = Math.round(p.y + rng.gauss(0, sd));
    }
    // Device clock: steady interval with sub-millisecond jitter, rounded
    // cumulatively so the long-run rate stays exact.
    out.clock += SAMPLE_MS + clamp(rng.gauss(0, 0.3), -0.7, 0.7);
    const at = Math.round(out.clock);
    const dt = Math.max(1, at - out.emitted);
    out.emitted += dt;
    if (out.last && out.last.x === x && out.last.y === y) {
      // No motion, no report: the time still passes.
      out.pending += dt;
      continue;
    }
    out.samples.push({ x, y, dt, pause: out.pending });
    out.pending = 0;
    out.last = { x, y };
  }
}

function lineCurve(a, b) {
  return (e) => ({ x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e });
}

function bowCurve(a, b, c) {
  // Quadratic Bezier through control point c.
  return (e) => {
    const u = 1 - e;
    return {
      x: u * u * a.x + 2 * u * e * c.x + e * e * b.x,
      y: u * u * a.y + 2 * u * e * c.y + e * e * b.y
    };
  };
}

/**
 * Samples for moving from `from` to `to`: [{ x, y, dt, pause }], where `dt`
 * is the device interval before the sample and `pause` any extra idle time
 * before it (a reaction gap or skipped still samples). Empty when the points
 * are within 1.5 px. The last sample is exactly `to`.
 *
 * opts: targetSize (px), motion (tier multiplier for the duration).
 */
export function cursorPath(rng, persona, from, to, opts = {}) {
  const d = distance(from, to);
  if (!(d > 1.5)) return [];
  const motion = opts.motion ?? 1;
  const p = persona || { speed: 1, steadiness: 1, overshoot: 1 };
  const targetSize = opts.targetSize ?? DEFAULT_TARGET;

  // Every random choice about the shape is drawn before any sampling, so the
  // shape does not depend on the tier.
  const dur = clamp(fittsMs(d, targetSize) * rng.logNormal(1, 1.15) * p.speed * motion, MIN_MOVE_MS, MAX_MOVE_MS);
  const side = rng.chance(0.5) ? 1 : -1;
  const bow = clamp(d * rng.range(0.03, 0.2), Math.min(3, d * 0.3), 150);
  const slide = rng.range(-0.15, 0.15);
  const tremorSd = rng.range(0.3, 1.0) * p.steadiness;
  const overshoots = d > 180 && rng.chance(Math.min(0.5, 0.25 * p.overshoot));
  const osDist = clamp(d * rng.range(0.015, 0.05), 3, 25);
  const osPerp = rng.gauss(0, 2);
  const reaction = rng.bounded(80, 1.4, 30, 150) * motion;
  const twoHops = rng.chance(0.4);
  const hopFrac = rng.range(0.6, 0.85);
  const hopGap = rng.bounded(40, 1.4, 15, 90) * motion;

  const ux = (to.x - from.x) / d;
  const uy = (to.y - from.y) / d;
  const nx = -uy;
  const ny = ux;

  const aim = overshoots ? { x: to.x + ux * osDist + nx * osPerp, y: to.y + uy * osDist + ny * osPerp } : to;
  const ad = distance(from, aim);
  const mid = { x: from.x + (aim.x - from.x) * (0.5 + slide), y: from.y + (aim.y - from.y) * (0.5 + slide) };
  const ctrl = { x: mid.x + nx * side * bow * 2, y: mid.y + ny * side * bow * 2 };

  const out = { samples: [], clock: 0, emitted: 0, pending: 0, last: { x: Math.round(from.x), y: Math.round(from.y) } };
  sampleSegment(out, rng, bowCurve(from, aim, ctrl), dur * (ad / d), tremorSd, { exactEnd: overshoots ? null : to });

  if (overshoots) {
    const hopMs = (len) => clamp(fittsMs(len, targetSize) * 0.6 * p.speed * motion, MIN_HOP_MS, 400);
    const hopTremor = tremorSd * 0.5;
    if (twoHops) {
      const part = { x: aim.x + (to.x - aim.x) * hopFrac, y: aim.y + (to.y - aim.y) * hopFrac };
      sampleSegment(out, rng, lineCurve(aim, part), hopMs(distance(aim, part)), hopTremor, { pause: Math.round(reaction) });
      sampleSegment(out, rng, lineCurve(part, to), hopMs(distance(part, to)), hopTremor, { pause: Math.round(hopGap), exactEnd: to });
    } else {
      sampleSegment(out, rng, lineCurve(aim, to), hopMs(distance(aim, to)), hopTremor, { pause: Math.round(reaction), exactEnd: to });
    }
  }

  // Guarantee an exact landing even if the last sample was dropped as still.
  const last = out.samples[out.samples.length - 1];
  if (!last || last.x !== to.x || last.y !== to.y) {
    out.samples.push({ x: to.x, y: to.y, dt: SAMPLE_MS, pause: out.pending });
  }
  return out.samples;
}

/**
 * A whole-pixel landing point inside `rect` ({ x, y, width, height }), drawn
 * around the centre with a spread that grows with the box but is capped.
 * Returns null for a missing or empty box.
 */
export function sampleInBox(rect, rng, persona) {
  if (!rect) return null;
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const steady = (persona && persona.steadiness) || 1;
  const sdX = Math.min(width * 0.18, 12) * steady;
  const sdY = Math.min(height * 0.18, 10) * steady;
  const mx = Math.min(width / 3, 5.5);
  const my = Math.min(height / 3, 5.5);
  const axis = (start, size, margin, sd) => {
    const lo = Math.ceil(start + margin);
    const hi = Math.floor(start + size - margin);
    const centre = start + size / 2;
    if (lo > hi) {
      // Box too small for a margin: the whole pixel nearest the centre that is inside.
      return clamp(Math.round(centre), Math.ceil(start), Math.max(Math.ceil(start), Math.ceil(start + size) - 1));
    }
    return clamp(Math.round(centre + rng.gauss(0, sd)), lo, hi);
  };
  return { x: axis(x, width, mx, sdX), y: axis(y, height, my, sdY) };
}
