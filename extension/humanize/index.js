// Humanized input: the one module the worker imports.
//
//   import * as humanize from "./humanize/index.js";
//
// A "session" (a hand) owns a seeded random stream, a persona drawn once, a
// typematic model drawn once, and the active speed tier. Planners return
// plans: ordered arrays of plain steps ({ k: "move" | "down" | "up" | "wheel"
// | "kdown" | "kup" | "text" | "sleep", ... }). The worker runs plans with
// createPlanRunner (executor.js). Humanization changes how and when an
// action happens, never what happens: presses, releases and typed text are
// exactly what the plain path would send.
//
// Pure module: no chrome.*, no DOM, no CDP, no timers.

import { TEMPOS, DEFAULT_TEMPO, createSession, setSpeed } from "./session.js";
import { cursorPath, sampleInBox as boxSample, distance, defaultStart, isPoint, DEFAULT_TARGET, SAMPLE_MS } from "./cursor.js";
import { typeSteps, keySteps, keyDescriptor, plainTypeSteps, ms } from "./keyboard.js";

export { distance, defaultStart, DEFAULT_TARGET, SAMPLE_MS, keyDescriptor };
export { TEMPOS, DEFAULT_TEMPO, createSession, setSpeed };
export { createPlanRunner } from "./executor.js";
export { createHandKeeper, describeHand } from "./hand.js";

/** The character-to-key mapping, for the plain `type` path too. */
export function keyInfoFor(ch) {
  return keyDescriptor(ch);
}

/** Plan for the plain (humanize off) `type` action. Needs no session. */
export function planPlainType(text) {
  return plainTypeSteps(text);
}

// A dwell drawn at the natural tier, then scaled by the motion multiplier.
function dwell(s, median, spread, lo, hi) {
  return { k: "sleep", ms: ms(s.rng.bounded(median, spread, lo, hi) * s.tempo.motion) };
}

function pathSteps(rng, s, from, to, targetSize) {
  const start = isPoint(from) ? from : defaultStart(to);
  const samples = cursorPath(rng, s.persona, start, to, { targetSize, motion: s.tempo.motion });
  const steps = [];
  for (const p of samples) {
    if (p.pause > 0) steps.push({ k: "sleep", ms: ms(p.pause) });
    steps.push({ k: "sleep", ms: ms(p.dt) });
    steps.push({ k: "move", x: p.x, y: p.y });
  }
  return steps;
}

/** One press and release at point p; `nth` is the click's place in a multi-click. */
function pressRelease(s, p, button, nth) {
  const press = { k: "down", x: p.x, y: p.y, button, clickCount: nth };
  const release = { ...press, k: "up" };
  return [press, dwell(s, 80, 1.45, 40, 200), release];
}

/** A one pixel wobble between the clicks of a double or triple click, half the time. */
function maybeWobble(s, p) {
  if (!s.rng.chance(0.5)) return [];
  const dx = s.rng.pick([-1, 0, 1]);
  const dy = dx === 0 ? s.rng.pick([-1, 1]) : s.rng.pick([-1, 0, 1]);
  return [{ k: "move", x: p.x + dx, y: p.y + dy }];
}

/**
 * Approach `to` from `from` and click there. opts.button defaults to "left",
 * opts.clickCount to 1, opts.targetSize to the default target in px. Presses
 * and releases all land exactly on `to`; click n of a multi-click carries
 * clickCount n.
 */
export function clickSteps(s, from, to, opts = {}) {
  const button = opts.button ? opts.button : "left";
  const total = Math.max(1, Math.floor(Number(opts.clickCount) || 1));
  const steps = [...pathSteps(s.rng.fork(), s, from, to, opts.targetSize ?? DEFAULT_TARGET), dwell(s, 85, 1.6, 25, 300)];
  for (let nth = 1; nth <= total; nth++) {
    if (nth > 1) steps.push(dwell(s, 105, 1.35, 60, 200), ...maybeWobble(s, to));
    steps.push(...pressRelease(s, to, button, nth));
  }
  return steps;
}

/**
 * Approach `to` and stay put. Holding still matters here: hovering usually
 * exists to keep a menu or tooltip showing, and a small drift across the
 * target's border would close it again.
 */
export function hoverSteps(s, from, to, opts = {}) {
  const travel = pathSteps(s.rng.fork(), s, from, to, opts.targetSize ?? DEFAULT_TARGET);
  return [...travel, dwell(s, 210, 1.55, 90, 700)];
}

/**
 * Drag with the left button: reach `start` (from `from`, or begin there),
 * pause, press exactly at `start`, pause, follow a curved path to `end`, let
 * it settle, release exactly at `end`.
 */
export function dragSteps(s, from, start, end, opts = {}) {
  const size = opts.targetSize ?? DEFAULT_TARGET;
  const reachRng = s.rng.fork();
  const carryRng = s.rng.fork();
  const origin = isPoint(from) ? from : start;
  const press = { k: "down", x: start.x, y: start.y, button: "left", clickCount: 1 };
  const release = { k: "up", x: end.x, y: end.y, button: "left", clickCount: 1 };
  const reach = pathSteps(reachRng, s, origin, start, size);
  const beforePress = dwell(s, 120, 1.45, 50, 340);
  const afterPress = dwell(s, 85, 1.5, 40, 240);
  const carry = pathSteps(carryRng, s, start, end, size);
  const settle = dwell(s, 120, 1.45, 50, 320);
  return [...reach, beforePress, press, afterPress, ...carry, settle, release];
}

/** Plan for typing `text`: real key events around mappable characters. */
export function typingSteps(s, text) {
  return typeSteps(s, text);
}

/** Plan for one key press, held for `holdMs` (auto-repeating) if given. */
export function planKey(s, desc) {
  return keySteps(s, desc);
}

/**
 * One orienting pause in ms. Right-skewed around 200 ms times `factor` times
 * the persona's speed, clamped before the tier multiplier is applied.
 */
export function thinkDelay(hand, factor) {
  const scale = typeof factor === "number" && factor > 0 && Number.isFinite(factor) ? factor : 1;
  const median = 200 * scale * hand.persona.speed;
  const natural = Math.min(900, Math.max(60, hand.rng.logNormal(median, 1.55)));
  return ms(natural * hand.tempo.motion);
}

/** A landing point inside a box. `rng` may be a session's rng or a session. */
export function sampleInBox(rect, rng, persona) {
  const source = rng && rng.rng ? rng.rng : rng;
  const who = persona || (rng && rng.persona) || undefined;
  return boxSample(rect, source, who);
}

/** Total of the sleep steps in a plan, in ms. */
export function planDuration(plan) {
  return plan.reduce((t, st) => t + (st.k === "sleep" ? st.ms : 0), 0);
}
