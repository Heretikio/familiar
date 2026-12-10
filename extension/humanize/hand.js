// The worker's single hand: one per browser, rebuilt only when the pinned
// seed changes, so the same person moves the mouse in every tab.
//
// Pure module: no chrome.*, no timers.

import { createSession, setSpeed, DEFAULT_TEMPO } from "./session.js";

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

/** `{ seed, speed, steadiness, overshoot, typeTempo }` for a hand; seed null when random. */
export function describeHand(session) {
  if (!session) return null;
  const p = session.persona;
  return {
    seed: session.pinned ? session.seed : null,
    speed: round3(p.speed),
    steadiness: round3(p.steadiness),
    overshoot: round3(p.overshoot),
    typeTempo: round3(p.typeTempo)
  };
}

/**
 * Keeps the hand. `get(config)` takes the effective config for a tab
 * (`humanize_speed`, `humanize_seed`) and returns the hand to use:
 * - no hand yet, or a different wanted seed: build a new one;
 * - otherwise keep it and only switch the tier.
 * An unset seed means one random hand for the keeper's lifetime.
 */
export function createHandKeeper(make = createSession) {
  let hand = null;
  let wantedSeed = null;

  return {
    get(config = {}) {
      const speed = typeof config.humanize_speed === "string" ? config.humanize_speed : DEFAULT_TEMPO;
      const seed = typeof config.humanize_seed === "number" && Number.isFinite(config.humanize_seed) ? config.humanize_seed : null;
      if (!hand || seed !== wantedSeed) {
        hand = make(seed === null ? undefined : seed, speed);
        wantedSeed = seed;
      } else {
        setSpeed(hand, speed);
      }
      return hand;
    },
    /** The current hand, or null before the first use. */
    current() {
      return hand;
    },
    /** What get_config reports as activeHand. */
    describe() {
      return describeHand(hand);
    },
    /** The line set_config adds after changing a humanize key. */
    summaryLine() {
      const d = describeHand(hand);
      if (!d) return "Humanize hand: none yet.";
      const { seed, ...persona } = d;
      const who = seed === null ? "random seed" : `seed ${seed}`;
      return `Humanize hand: ${who}, persona ${JSON.stringify(persona)}`;
    },
    /** Forget the hand (for tests). */
    reset() {
      hand = null;
      wantedSeed = null;
    }
  };
}
