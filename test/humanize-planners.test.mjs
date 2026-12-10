// Humanize planners: pure plan invariants (spec 09, section 10.1).
import { ok, section, done } from "./_harness.mjs";
import * as H from "../extension/humanize/index.js";
import { createRng } from "../extension/humanize/rng.js";

const moves = (plan) => plan.filter((s) => s.k === "move");
const kinds = (plan, k) => plan.filter((s) => s.k === k);
const sleepTotal = (plan) => plan.reduce((t, s) => t + (s.k === "sleep" ? s.ms : 0), 0);
const typed = (plan) => kinds(plan, "text").map((s) => s.text).join("");
const TIERS = ["fastest", "fast", "natural", "relaxed"];

// Holds while typing: the sleeps between each kdown and its kup.
function holds(plan) {
  const out = [];
  let acc = null;
  for (const s of plan) {
    if (s.k === "kdown") acc = 0;
    else if (s.k === "sleep" && acc !== null) acc += s.ms;
    else if (s.k === "kup" && acc !== null) {
      out.push(acc);
      acc = null;
    }
  }
  return out;
}

// Sleeps that come right before a move (the device sample intervals).
function cadence(plan) {
  const out = [];
  for (let i = 1; i < plan.length; i++) if (plan[i].k === "move" && plan[i - 1].k === "sleep") out.push(plan[i - 1].ms);
  return out;
}

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((t, v) => t + (v - m) ** 2, 0) / a.length);
};

section("plan steps are well formed");
{
  const s = H.createSession(1, "natural");
  const p = H.clickSteps(s, { x: 5, y: 5 }, { x: 300, y: 200 });
  ok(p.every((st) => ["move", "down", "up", "sleep"].includes(st.k)), "a click plan uses only move, down, up and sleep");
  ok(kinds(p, "sleep").every((st) => Number.isInteger(st.ms) && st.ms >= 1), "every sleep is a whole ms of at least 1");
  ok(H.clickSteps(H.createSession(2), { x: 100, y: 100 }, { x: 100.4, y: 100.6 }).filter((st) => st.k === "move").length === 0, "already there: no path");
}

section("1. press and release land exactly on the target");
{
  let exact = true;
  for (let seed = 0; seed < 300; seed++) {
    const to = { x: 37 + (seed * 13) % 900, y: 21 + (seed * 7) % 600 };
    const p = H.clickSteps(H.createSession(seed), { x: (seed * 31) % 1000, y: (seed * 17) % 700 }, to);
    const d = kinds(p, "down")[0];
    const u = kinds(p, "up")[0];
    const lastMove = moves(p).at(-1);
    if (!d || !u || d.x !== to.x || d.y !== to.y || u.x !== to.x || u.y !== to.y) exact = false;
    if (lastMove && (lastMove.x !== to.x || lastMove.y !== to.y)) exact = false;
  }
  ok(exact, "300 seeds: down, up and the last move are exactly on target");
}

section("2. paths vary between hands");
{
  const mids = new Set();
  const counts = new Set();
  for (let seed = 0; seed < 300; seed++) {
    const m = moves(H.clickSteps(H.createSession(seed, "natural"), { x: 50, y: 60 }, { x: 700, y: 450 }));
    const mid = m[Math.floor(m.length / 2)];
    mids.add(`${mid.x},${mid.y}`);
    counts.add(m.length);
  }
  ok(mids.size > 250, `distinct midpoints over 300 seeds: ${mids.size}`);
  ok(counts.size > 8, `distinct sample counts: ${counts.size}`);
}

section("3 and 4. click shape");
{
  const p = H.clickSteps(H.createSession(5), { x: 10, y: 10 }, { x: 400, y: 300 });
  const firstDown = p.findIndex((st) => st.k === "down");
  ok(moves(p.slice(0, firstDown)).length >= 5, "at least 5 moves before the press");
  const dbl = H.clickSteps(H.createSession(5), { x: 10, y: 10 }, { x: 400, y: 300 }, { clickCount: 2 });
  ok(kinds(dbl, "down").length === 2 && kinds(dbl, "up").length === 2, "clickCount 2: two downs, two ups");
  ok(kinds(dbl, "down").map((st) => st.clickCount).join(",") === "1,2", "click counts go 1 then 2");
  const right = H.clickSteps(H.createSession(5), { x: 10, y: 10 }, { x: 400, y: 300 }, { button: "right" });
  ok(kinds(right, "down")[0].button === "right" && kinds(right, "up")[0].button === "right", "the button is passed through");
}

section("5. typed text reassembles exactly");
{
  const samples = ["hello world", "a@b.co, x!", "Mixed: café \u{1F600} 漢字 ok?", "Tabs\tand\nnewlines", ""];
  let exact = true;
  for (let seed = 0; seed < 100; seed++) for (const t of samples) if (typed(H.typingSteps(H.createSession(seed), t)) !== t) exact = false;
  ok(exact, "100 seeds x ASCII, punctuation, emoji and CJK");
}

section("6. typing hello");
{
  const s = H.createSession(11, "natural");
  const p = H.typingSteps(s, "hello");
  ok(kinds(p, "kdown").length === 5 && kinds(p, "kup").length === 5, "five kdown, five kup");
  ok(kinds(p, "kdown").every((st) => !st.autoRepeat && typeof st.code === "string" && st.code.length > 0), "no autoRepeat, every kdown has a code");
  ok(holds(p).every((h) => h < s.tm.initialDelayMs), "every hold is below the initial auto-repeat delay");
  let order = true;
  for (let i = 0; i < p.length; i++) if (p[i].k === "kdown" && p[i + 1].k !== "text") order = false;
  ok(order, "each kdown is followed by its text");
  const shifted = kinds(H.typingSteps(H.createSession(3), "A!a"), "kdown").map((st) => st.mods).join(",");
  ok(shifted === "8,8,0", "shift bit on A and !, not on a");
}

section("7. no fabricated keys for emoji and CJK");
{
  const t = "\u{1F600}漢字\u{1F680}";
  const p = H.typingSteps(H.createSession(4), t);
  ok(kinds(p, "kdown").length === 0 && kinds(p, "kup").length === 0, "no key events");
  ok(kinds(p, "text").length === 4, "one text step per code point");
}

section("8. planKey auto-repeat");
{
  const s = H.createSession(8);
  const p = H.planKey(s, { key: "a", code: "KeyA", keyCode: 65, holdMs: 1200 });
  ok(kinds(p, "kdown").filter((st) => st.autoRepeat).length > 10, "a 1.2 s hold repeats more than 10 times");
  ok(kinds(p, "kup").length === 1 && kinds(p, "text").length === 0, "exactly one kup, no text");
  const short = H.planKey(H.createSession(8), { key: "Enter", code: "Enter", keyCode: 13 });
  ok(kinds(short, "kdown").length === 1 && !kinds(short, "kdown")[0].autoRepeat && kinds(short, "kup").length === 1, "no holdMs: one kdown, no repeat");
}

section("9. sampleInBox");
{
  const rng = createRng(99);
  const box = { x: 100, y: 50, width: 60, height: 24 };
  const seen = new Set();
  let inside = true;
  for (let i = 0; i < 500; i++) {
    const p = H.sampleInBox(box, rng);
    if (p.x < box.x || p.x > box.x + box.width || p.y < box.y || p.y > box.y + box.height) inside = false;
    if (!Number.isInteger(p.x) || !Number.isInteger(p.y)) inside = false;
    seen.add(`${p.x},${p.y}`);
  }
  ok(inside, "500 samples inside a 60x24 box, whole pixels");
  ok(seen.size > 40, `distinct points: ${seen.size}`);
  const small = { x: 10, y: 10, width: 8, height: 8 };
  let smallInside = true;
  for (let i = 0; i < 300; i++) {
    const p = H.sampleInBox(small, rng, { steadiness: 1.35 });
    if (p.x < 10 || p.x > 18 || p.y < 10 || p.y > 18) smallInside = false;
  }
  ok(smallInside, "300 samples inside an 8x8 box");
  ok(H.sampleInBox(null, rng) === null && H.sampleInBox({ x: 0, y: 0, width: 0, height: 5 }, rng) === null, "missing or empty box: null");
  const fromSession = H.sampleInBox(box, H.createSession(1));
  ok(fromSession && fromSession.x >= 100, "a session works as the random source");
}

section("10. drag");
{
  const p = H.dragSteps(H.createSession(10), { x: 5, y: 5 }, { x: 100, y: 120 }, { x: 500, y: 330 });
  const di = p.findIndex((st) => st.k === "down");
  const ui = p.findIndex((st) => st.k === "up");
  ok(p[di].x === 100 && p[di].y === 120 && p[di].button === "left", "press exactly at the start");
  ok(p[ui].x === 500 && p[ui].y === 330, "release exactly at the end");
  ok(moves(p.slice(di, ui)).length > 5, "more than 5 moves between press and release");
  const noFrom = H.dragSteps(H.createSession(10), null, { x: 100, y: 120 }, { x: 500, y: 330 });
  ok(noFrom[0].k !== "move" || noFrom.findIndex((st) => st.k === "down") < 3, "no known cursor: the drag begins at its start");
}

section("11. unseeded hands differ");
{
  const a = H.createSession();
  const b = H.createSession();
  ok(JSON.stringify(a.persona) !== JSON.stringify(b.persona), "two fresh hands have different personas");
}

section("12. tiers");
{
  const from = { x: 20, y: 20 };
  const to = { x: 640, y: 400 };
  const plans = TIERS.map((t) => H.clickSteps(H.createSession(1234, t), from, to));
  const totals = plans.map(sleepTotal);
  const counts = plans.map((p) => moves(p).length);
  ok(totals.every((v, i) => i === 0 || v > totals[i - 1]), `sleep total strictly increases: ${totals.join(" < ")}`);
  ok(counts.every((v, i) => i === 0 || v >= counts[i - 1]), `move count never decreases: ${counts.join(", ")}`);
  ok(counts.every((c) => c >= 3), "every tier moves at least 3 times");
  ok(plans.every((p) => kinds(p, "down")[0].x === 640 && kinds(p, "up")[0].y === 400), "every tier lands exactly");
  // The same over many seeds, not just one.
  let robust = true;
  for (let seed = 0; seed < 200; seed++) {
    const ps = TIERS.map((t) => H.clickSteps(H.createSession(seed, t), from, to));
    const tt = ps.map(sleepTotal);
    const cc = ps.map((p) => moves(p).length);
    if (!tt.every((v, i) => i === 0 || v > tt[i - 1])) robust = false;
    if (!cc.every((v, i) => i === 0 || v >= cc[i - 1])) robust = false;
  }
  ok(robust, "200 seeds: tier ordering holds for time and move count");
}

section("13. typing at every tier");
{
  ok(Object.keys(H.TEMPOS).length === 4 && TIERS.every((t) => t in H.TEMPOS), "TEMPOS has the four tiers");
  ok(H.DEFAULT_TEMPO === "fast", "default tier is fast");
  ok(TIERS.every((t) => typed(H.typingSteps(H.createSession(77, t), "user@example.com")) === "user@example.com"), "user@example.com typed exactly at every tier");
  const s = H.createSession(77, "relaxed");
  ok(holds(H.typingSteps(s, "user@example.com")).every((h) => h < s.tm.initialDelayMs), "relaxed holds stay below the initial delay");
  ok(H.createSession(1, "bogus").tier === "fast" && H.createSession(1).tier === "fast", "unknown or missing tier is fast");
}

section("14. damping of the slow end");
{
  const text = "Hello World 123";
  const click = (t) => sleepTotal(H.clickSteps(H.createSession(2024, t), { x: 20, y: 20 }, { x: 640, y: 400 }));
  const type = (t) => sleepTotal(H.typingSteps(H.createSession(2024, t), text));
  ok(click("relaxed") / click("natural") > type("relaxed") / type("natural"), "relaxed slows clicks proportionally more than typing");
  ok(type("relaxed") < 3600, `relaxed typing of 15 characters sleeps ${type("relaxed")} ms (< 3600)`);
  ok(type("fastest") < type("fast") && type("fast") < type("natural"), "typing time increases fastest < fast < natural");
  let worst = 0;
  for (let seed = 0; seed < 200; seed++) worst = Math.max(worst, sleepTotal(H.typingSteps(H.createSession(seed, "relaxed"), text)));
  ok(worst < 4000, `200 seeds: slowest relaxed typing of 15 characters is ${worst} ms (< 4000)`);
}

section("15. seeds");
{
  ok(JSON.stringify(H.createSession(42).persona) === JSON.stringify(H.createSession(42).persona), "same seed, same persona");
  ok(JSON.stringify(H.createSession(42).tm) === JSON.stringify(H.createSession(42).tm), "same seed, same typematic model");
  ok(JSON.stringify(H.createSession(42).persona) !== JSON.stringify(H.createSession(43).persona), "different seeds, different personas");
  ok(JSON.stringify(H.createSession(42, "fastest").persona) === JSON.stringify(H.createSession(42, "relaxed").persona), "the tier does not change the persona");
  const a = H.clickSteps(H.createSession(42, "natural"), { x: 1, y: 2 }, { x: 600, y: 500 }, { clickCount: 3 });
  const b = H.clickSteps(H.createSession(42, "natural"), { x: 1, y: 2 }, { x: 600, y: 500 }, { clickCount: 3 });
  ok(JSON.stringify(a) === JSON.stringify(b), "same seed and tier, identical click plan");
  const z = H.createSession(0);
  ok(Object.values(z.persona).every(Number.isFinite) && z.rng.next() !== z.rng.next(), "seed 0 gives a working stream");
  const s = H.createSession(5, "natural");
  const before = JSON.stringify(s.persona);
  H.setSpeed(s, "relaxed");
  ok(JSON.stringify(s.persona) === before && s.tempo === H.TEMPOS.relaxed, "setSpeed changes the tier only");
}

section("16. cadence");
{
  const from = { x: 20, y: 20 };
  const to = { x: 640, y: 400 };
  const iv = Object.fromEntries(TIERS.map((t) => [t, cadence(H.clickSteps(H.createSession(31, t), from, to))]));
  ok(TIERS.every((t) => sd(iv[t]) / mean(iv[t]) < 0.25), "interval spread below 0.25 of the mean at every tier");
  ok(Math.abs(mean(iv.natural) - mean(iv.fastest)) < 2 && Math.abs(mean(iv.natural) - mean(iv.relaxed)) < 2, "mean interval about the same at every tier");
  ok(iv.fastest.length < iv.fast.length && iv.fast.length < iv.natural.length, "slower tiers send more samples");
}

section("thinkDelay and hover");
{
  const s = H.createSession(3, "natural");
  const ds = Array.from({ length: 200 }, () => H.thinkDelay(s));
  ok(ds.every((d) => Number.isInteger(d) && d >= 60 && d <= 900), "think pauses stay in band at natural");
  ok(H.thinkDelay(H.createSession(3, "fastest")) < 900 * 0.2, "fastest scales them down");
  const hv = H.hoverSteps(H.createSession(6), { x: 0, y: 0 }, { x: 300, y: 300 });
  ok(hv.at(-1).k === "sleep" && moves(hv).at(-1).x === 300 && moves(hv).at(-1).y === 300, "hover lands exactly and then stays still");
}

section("keyDescriptor");
{
  const k = H.keyInfoFor;
  ok(JSON.stringify(k("a")) === JSON.stringify({ code: "KeyA", keyCode: 65, shift: false }), "a");
  ok(JSON.stringify(k("Z")) === JSON.stringify({ code: "KeyZ", keyCode: 90, shift: true }), "Z");
  ok(JSON.stringify(k("7")) === JSON.stringify({ code: "Digit7", keyCode: 55, shift: false }), "7");
  ok(JSON.stringify(k(" ")) === JSON.stringify({ code: "Space", keyCode: 32, shift: false }), "space");
  ok(JSON.stringify(k("@")) === JSON.stringify({ code: "Digit2", keyCode: 50, shift: true }), "@ is shift 2");
  ok(JSON.stringify(k(")")) === JSON.stringify({ code: "Digit0", keyCode: 48, shift: true }), ") is shift 0");
  ok(JSON.stringify(k("_")) === JSON.stringify({ code: "Minus", keyCode: 0, shift: true }), "_ is shift minus, keyCode 0");
  ok(k("?").code === "Slash" && k("?").shift && k("/").shift === false, "? and /");
  ok(k("~").code === "Backquote" && k("|").code === "Backslash" && k("\"").code === "Quote", "~ | \"");
  ok(k("é") === null && k("\u{1F600}") === null && k("ab") === null && k("") === null && k("\n") === null, "unmapped: null");
  const plain = H.planPlainType("Hi\u{1F600}");
  ok(plain.map((st) => st.k).join(",") === "kdown,text,kup,sleep,kdown,text,kup,sleep,text,sleep", "plain typing plan: key events around mapped characters, 10 ms pauses");
}

section("hand keeper");
{
  const keeper = H.createHandKeeper();
  ok(keeper.describe() === null, "no hand before first use");
  const a = keeper.get({});
  ok(a.tier === "fast" && keeper.describe().seed === null, "unset: random hand at the default tier");
  ok(keeper.get({ humanize_speed: "relaxed" }) === a && a.tier === "relaxed", "a new tier keeps the same hand");
  const b = keeper.get({ humanize_seed: 9, humanize_speed: "natural" });
  ok(b !== a && keeper.describe().seed === 9, "a pinned seed builds a new hand");
  ok(keeper.get({ humanize_seed: 9 }) === b, "the same seed keeps it");
  const again = H.createHandKeeper();
  again.get({ humanize_seed: 9 });
  ok(JSON.stringify(again.describe()) === JSON.stringify(keeper.describe()), "re-pinning a seed in a new keeper reproduces the persona");
  const d = keeper.describe();
  ok(Object.keys(d).join(",") === "seed,speed,steadiness,overshoot,typeTempo", "activeHand fields");
  ok(["speed", "steadiness", "overshoot", "typeTempo"].every((f) => Math.round(d[f] * 1000) / 1000 === d[f]), "persona numbers rounded to 3 decimals");
  ok(/^Humanize hand: seed 9, persona \{"speed":/.test(keeper.summaryLine()), "summary line names the seed and persona");
  keeper.get({ humanize_seed: null });
  ok(/random seed/.test(keeper.summaryLine()), "back to random");
}

done();
