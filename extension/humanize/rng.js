// Seedable random numbers for the humanize planners, plus the persona that
// makes one "hand" a little different from another.
//
// Pure module: no chrome.*, no DOM, no timers.

const TWO_32 = 4294967296;

/** Turn anything into an unsigned 32-bit seed. Non-numbers and NaN give 0. */
export function normalizeSeed(seed) {
  if (typeof seed !== "number" || !Number.isFinite(seed)) return 0;
  // Keep fractional seeds distinct from their integer part.
  const whole = Math.floor(seed);
  const frac = Math.round((seed - whole) * 1e6);
  return ((whole >>> 0) ^ Math.imul(frac, 0x9e3779b1)) >>> 0;
}

/** A fresh random 32-bit seed for sessions that were not pinned. */
export function freshSeed() {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    c.getRandomValues(buf);
    return buf[0] >>> 0;
  }
  return Math.floor(Math.random() * TWO_32) >>> 0;
}

// splitmix32: spreads one 32-bit seed over the four state words of sfc32,
// so seed 0 still gives a healthy stream.
function splitmix(state) {
  let s = state >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

/**
 * Create a random source. Same seed, same stream.
 * Uses sfc32 (Small Fast Counting generator, public domain).
 */
export function createRng(seed) {
  const mix = splitmix(normalizeSeed(seed));
  let a = mix();
  let b = mix();
  let c = mix();
  let d = mix();
  let spare = null;

  function nextU32() {
    const t = (((a + b) >>> 0) + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) >>> 0;
    return t;
  }
  // Warm up so nearby seeds diverge quickly.
  for (let i = 0; i < 12; i++) nextU32();

  const rng = {
    /** Uniform in [0, 1). */
    next() {
      return nextU32() / TWO_32;
    },
    /** Raw unsigned 32-bit value. */
    u32() {
      return nextU32();
    },
    /** Uniform real in [lo, hi). */
    range(lo, hi) {
      return lo + (hi - lo) * rng.next();
    },
    /** Uniform integer in [lo, hi], both ends included. */
    int(lo, hi) {
      return lo + Math.floor(rng.next() * (hi - lo + 1));
    },
    /** True with probability p. */
    chance(p) {
      return rng.next() < p;
    },
    /** One element of a non-empty list. */
    pick(list) {
      return list[Math.floor(rng.next() * list.length)];
    },
    /** Normal distribution (Box-Muller, the second value is kept for the next call). */
    gauss(mean = 0, sd = 1) {
      let z;
      if (spare !== null) {
        z = spare;
        spare = null;
      } else {
        let u = 0;
        while (u <= Number.EPSILON) u = rng.next();
        const v = rng.next();
        const r = Math.sqrt(-2 * Math.log(u));
        z = r * Math.cos(2 * Math.PI * v);
        spare = r * Math.sin(2 * Math.PI * v);
      }
      return mean + sd * z;
    },
    /**
     * Log-normal given its median and a multiplicative spread: about two
     * thirds of draws fall within median / spread .. median * spread.
     */
    logNormal(median, spread) {
      const sigma = Math.log(Math.max(1.0001, spread));
      return median * Math.exp(sigma * rng.gauss());
    },
    /** A log-normal duration clamped into [lo, hi]. */
    bounded(median, spread, lo, hi) {
      return clamp(rng.logNormal(median, spread), lo, hi);
    },
    /** A new independent stream seeded from this one (consumes one draw). */
    fork() {
      return createRng(nextU32());
    }
  };
  return rng;
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Draw the persona of a hand. Called once per hand, before anything that
 * depends on the speed tier, so the tier never changes who the hand is.
 */
export function drawPersona(rng) {
  return {
    speed: rng.bounded(1, 1.12, 0.8, 1.25),
    steadiness: rng.bounded(1, 1.17, 0.7, 1.35),
    overshoot: rng.range(0.5, 1.5),
    typeTempo: rng.bounded(1, 1.12, 0.8, 1.25)
  };
}
