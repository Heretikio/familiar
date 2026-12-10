// Hands and speed tiers for the humanize planners.
//
// Pure module: no chrome.*, no DOM, no timers.

import { createRng, freshSeed, drawPersona } from "./rng.js";
import { drawTypematic } from "./keyboard.js";

/**
 * Speed tiers. `motion` scales movement durations and every dwell; `typing`
 * scales inter-key gaps and key holds. The slow end of `typing` is damped on
 * purpose: a careful user moves the mouse more slowly but barely types slower.
 */
export const TEMPOS = Object.freeze({
  fastest: Object.freeze({ motion: 0.15, typing: 0.2 }),
  fast: Object.freeze({ motion: 0.4, typing: 0.42 }),
  natural: Object.freeze({ motion: 1, typing: 1 }),
  relaxed: Object.freeze({ motion: 1.5, typing: 1.1 })
});

export const DEFAULT_TEMPO = "fast";

function tierName(speed) {
  return typeof speed === "string" && Object.prototype.hasOwnProperty.call(TEMPOS, speed) ? speed : DEFAULT_TEMPO;
}

/**
 * A new hand. `seed`: a number pins it (same seed, same persona and stream);
 * anything else draws fresh entropy. Unknown `speed` means the default tier.
 */
export function createSession(seed, speed) {
  const pinned = typeof seed === "number" && Number.isFinite(seed);
  const used = pinned ? seed : freshSeed();
  const rng = createRng(used);
  // Persona and typematic first: they must not depend on the tier.
  const persona = drawPersona(rng);
  const tm = drawTypematic(rng);
  const tier = tierName(speed);
  return { seed: used, pinned, rng, persona, tm, tier, tempo: TEMPOS[tier] };
}

/** Switch the tier of a live hand. Persona and random stream are untouched. */
export function setSpeed(session, speed) {
  const tier = tierName(speed);
  session.tier = tier;
  session.tempo = TEMPOS[tier];
  return session;
}
