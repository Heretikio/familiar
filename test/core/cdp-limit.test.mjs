// The worker's cdp(): a debugger command is bounded by 20 s unless the caller
// asks for a different limit (javascript_tool's timeout_s), and never more
// than DEBUGGER_CALL_MAX_MS. The function is taken from background.js and run
// with short limits.
import { ok, section, done } from "../_harness.mjs";
import { extractFunction, compile, BACKGROUND } from "../_extract.mjs";
import fs from "node:fs";

const src = fs.readFileSync(BACKGROUND, "utf8");
const constant = (name) => Number((new RegExp(`const ${name} = (\\d+);`).exec(src) || [])[1]);

section("the limits in background.js");
{
  const usual = constant("DEBUGGER_CALL_LIMIT_MS");
  const most = constant("DEBUGGER_CALL_MAX_MS");
  ok(usual === 20000, "20 s by default");
  // javascript_tool's longest timeout_s (120 s) plus its 2 s grace has to fit.
  ok(most >= 122000 && most <= 170000, `room for 120 s scripts, under browser_batch's own stop (${most})`);
  // A script that outlived its wait is followed in the background for 30
  // minutes (script-store.js RUN_FOLLOW_MS); the tool call itself has answered.
  const follow = constant("DEBUGGER_FOLLOW_MAX_MS");
  ok(follow >= 1800000 && follow <= 1900000, `room to follow a script for 30 minutes (${follow})`);
}

const sent = [];
let answer = () => new Promise(() => {}); // a command that never answers
const deps = {
  chrome: { debugger: { sendCommand: (target, method, params) => (sent.push({ target, method, params }), answer()) } },
  ensureAttached: async () => {},
  debugLog: () => {},
  describeCdpCall: (m) => m,
  errMessage: (e) => String(e && e.message),
  DEBUGGER_CALL_LIMIT_MS: 40,
  DEBUGGER_CALL_MAX_MS: 120,
  DEBUGGER_FOLLOW_MAX_MS: 200
};
const raceDeadline = compile(extractFunction("raceDeadline"), {}, "raceDeadline");
const cdp = compile(extractFunction("cdp"), { ...deps, raceDeadline }, "cdp");

async function failure(p) {
  const t0 = Date.now();
  try {
    await p;
    return { ms: Date.now() - t0, message: null };
  } catch (e) {
    return { ms: Date.now() - t0, message: e.message };
  }
}

section("bounded by the usual limit, or the one asked for");
{
  let r = await failure(cdp(1, "Runtime.evaluate", { expression: "1" }));
  ok(r.message === "CDP Runtime.evaluate timed out after 40 ms without an answer", `no limit asked: the usual one (${r.message})`);
  r = await failure(cdp(1, "Runtime.evaluate", { expression: "1" }, { limitMs: 80 }));
  ok(r.message === "CDP Runtime.evaluate timed out after 80 ms without an answer" && r.ms >= 70, `a longer limit asked: that one (${r.message})`);
  r = await failure(cdp(1, "Runtime.evaluate", { expression: "1" }, { limitMs: 99999 }));
  ok(r.message === "CDP Runtime.evaluate timed out after 120 ms without an answer", `never more than the most (${r.message})`);
  r = await failure(cdp(1, "Runtime.evaluate", { expression: "1" }, { limitMs: 99999, follow: true }));
  ok(r.message === "CDP Runtime.evaluate timed out after 200 ms without an answer", `a followed call: up to the follow limit (${r.message})`);
  r = await failure(cdp(1, "Runtime.evaluate", { expression: "1" }, { limitMs: "nonsense" }));
  ok(r.message === "CDP Runtime.evaluate timed out after 40 ms without an answer", "a limit that is not a number: the usual one");
  answer = async () => ({ result: { type: "number", value: 7 } });
  const ok7 = await cdp(1, "Runtime.evaluate", { expression: "7" }, { limitMs: 80 });
  ok(ok7.result.value === 7, "an answer in time comes back as it is");
  ok(sent.every((c) => c.target.tabId === 1 && c.method === "Runtime.evaluate"), "the command goes to the tab unchanged");
}

done();
