// Typing for the humanize planners: which physical key makes a character,
// the per-hand auto-repeat (typematic) timing, and typing/key plans.
//
// Pure module: no chrome.*, no DOM, no timers. Durations are milliseconds.

import { clamp } from "./rng.js";

export const SHIFT = 8;

// US layout punctuation keys, read row by row from the top left of the
// keyboard: each physical key with the character it types plain and shifted.
const PUNCT_KEYS = [
  ["Backquote", "`~"],
  ["Minus", "-_"],
  ["Equal", "=+"],
  ["BracketLeft", "[{"],
  ["BracketRight", "]}"],
  ["Backslash", "\\|"],
  ["Semicolon", ";:"],
  ["Quote", "'\""],
  ["Comma", ",<"],
  ["Period", ".>"],
  ["Slash", "/?"]
];
// character -> [code, needs shift]
const PUNCT = Object.fromEntries(
  PUNCT_KEYS.flatMap(([code, [plain, shifted]]) => [
    [plain, [code, false]],
    [shifted, [code, true]]
  ])
);

// Shifted number row, in order of the digit key that makes them.
const SHIFTED_DIGITS = { "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0" };

/**
 * The key that types `ch` on a US keyboard: { code, keyCode, shift }, or null
 * when there is no such key (emoji, CJK, control characters, more than one
 * UTF-16 unit).
 */
export function keyDescriptor(ch) {
  if (typeof ch !== "string" || ch.length !== 1) return null;
  if (ch >= "a" && ch <= "z") {
    const upper = ch.toUpperCase();
    return { code: "Key" + upper, keyCode: upper.charCodeAt(0), shift: false };
  }
  if (ch >= "A" && ch <= "Z") return { code: "Key" + ch, keyCode: ch.charCodeAt(0), shift: true };
  if (ch >= "0" && ch <= "9") return { code: "Digit" + ch, keyCode: ch.charCodeAt(0), shift: false };
  if (ch === " ") return { code: "Space", keyCode: 32, shift: false };
  const digit = SHIFTED_DIGITS[ch];
  if (digit) return { code: "Digit" + digit, keyCode: digit.charCodeAt(0), shift: true };
  const p = PUNCT[ch];
  if (p) return { code: p[0], keyCode: 0, shift: p[1] };
  return null;
}

/** Alias kept for the worker and tests. */
export const keyInfoFor = keyDescriptor;

/** Auto-repeat timing of the hand's (imagined) operating system. */
export function drawTypematic(rng) {
  return {
    initialDelayMs: Math.round(rng.bounded(380, 1.22, 250, 550)),
    repeatMs: Math.round(rng.range(25, 40))
  };
}

const PAUSE_AFTER = new Set([".", ",", ";", ":", "!", "?"]);

/** Whole ms, at least 1. */
export function ms(v) {
  return Math.max(1, Math.round(v));
}

/** Gap before the next character, given the one just typed. Natural-tier ms. */
export function interKeyGap(rng, persona, prev) {
  let median = 86 * persona.typeTempo;
  if (prev === " ") median *= 1.3;
  else if (PAUSE_AFTER.has(prev)) median *= 1.7;
  let gap = rng.logNormal(median, 1.32);
  if (rng.chance(0.02)) gap += rng.range(250, 650);
  return clamp(gap, 30, 1100);
}

/** How long a key stays down while typing, already scaled by the tier. */
export function keyHold(rng, persona, tm, typingMult) {
  const raw = Math.max(20, rng.logNormal(44 * persona.typeTempo, 1.3)) * typingMult;
  // Strictly below half the auto-repeat delay, so typing never repeats.
  const cap = Math.ceil(tm.initialDelayMs / 2) - 1;
  return Math.min(ms(raw), cap);
}

// Key events for one character, with `holdStep` (a sleep step, or null)
// between the inserted text and the key-up. A character that has no key on a
// US layout becomes a bare text insert.
function strokeFor(ch, holdStep) {
  const desc = keyDescriptor(ch);
  if (desc === null) return [{ k: "text", text: ch }];
  const key = { key: ch, code: desc.code, keyCode: desc.keyCode, mods: desc.shift ? SHIFT : 0 };
  const out = [{ k: "kdown", ...key }, { k: "text", text: ch }];
  if (holdStep) out.push(holdStep);
  out.push({ k: "kup", ...key });
  return out;
}

/** Plan for typing `text`, one code point at a time. */
export function typeSteps(s, text) {
  const chars = Array.from(String(text ?? ""));
  return chars.flatMap((ch, i) => {
    const hold = { k: "sleep", ms: keyHold(s.rng, s.persona, s.tm, s.tempo.typing) };
    if (i === 0) return strokeFor(ch, hold);
    // The gap depends on the character typed just before this one.
    const gap = { k: "sleep", ms: ms(interKeyGap(s.rng, s.persona, chars[i - 1]) * s.tempo.typing) };
    return [gap, ...strokeFor(ch, hold)];
  });
}

// Intervals between auto-repeat key-downs, each near the hand's repeat rate,
// trimmed so that together they end exactly when the hold does.
function repeatIntervals(s, totalMs) {
  const out = [];
  let left = totalMs;
  while (left > 0) {
    const jittered = ms(s.tm.repeatMs * s.rng.range(0.86, 1.14));
    const step = Math.min(jittered, ms(left));
    out.push(step);
    left -= step;
  }
  return out;
}

/**
 * Plan for one key press. With `holdMs` past the hand's initial auto-repeat
 * delay the key repeats at the hand's repeat rate until the hold is over.
 * Never inserts text.
 */
export function keySteps(s, desc = {}) {
  const fields = { key: desc.key, code: desc.code, keyCode: desc.keyCode || 0, mods: desc.mods || 0 };
  const holdFor = Number(desc.holdMs);
  const delay = s.tm.initialDelayMs;
  const repeats = Number.isFinite(holdFor) && holdFor > delay;
  const middle = repeats
    ? [{ k: "sleep", ms: ms(delay) }].concat(
        repeatIntervals(s, holdFor - delay).flatMap((wait) => [
          { k: "kdown", ...fields, autoRepeat: true },
          { k: "sleep", ms: wait }
        ])
      )
    : [{ k: "sleep", ms: keyHold(s.rng, s.persona, s.tm, s.tempo.typing) }];
  return [{ k: "kdown", ...fields, autoRepeat: false }, ...middle, { k: "kup", ...fields }];
}

/**
 * The plain (humanize off) typing plan: real key events around every
 * mappable character, then a flat 10 ms pause.
 */
export function plainTypeSteps(text) {
  return Array.from(String(text ?? "")).flatMap((ch) => [...strokeFor(ch, null), { k: "sleep", ms: 10 }]);
}
