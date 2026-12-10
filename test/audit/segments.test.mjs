// Session audit: segment derivation (pure, plain node, no browser globals).
//
// segmentsOf() groups back-to-back actions that share an rrweb stream; each
// group is one segment. The cases below are the audit spec's acceptance
// criteria (section 10).

import { ok, section, done } from "../_harness.mjs";

// Importing the worker module must not need chrome or indexedDB.
const savedChrome = globalThis.chrome;
delete globalThis.chrome;
const { segmentsOf } = await import("../../extension/audit/index.js");
if (savedChrome) globalThis.chrome = savedChrome;

const act = (t, streamId, tabId = 1, tool = "computer") => ({ t, tool, action: "left_click", tabId, streamId, detail: null });

section("one stream");
{
  const segs = segmentsOf({ actions: [act(100, "sA"), act(200, "sA"), act(350, "sA")] });
  ok(segs.length === 1, "three actions on one stream make one segment");
  ok(segs[0].tStart === 100 && segs[0].tEnd === 350, "it spans the first to the last action time");
  ok(segs[0].actions.length === 3, "it holds all three actions");
  ok(segs[0].streamId === "sA" && segs[0].tabId === 1, "it names the stream and the tab");
}

section("two streams");
{
  const segs = segmentsOf({ actions: [act(100, "sA", 1), act(200, "sB", 2)] });
  ok(segs.length === 2, "A then B gives two segments");
  ok(segs[0].streamId === "sA" && segs[1].streamId === "sB", "in action order");
}

section("going back to an earlier stream");
{
  const segs = segmentsOf({ actions: [act(100, "sA", 1), act(200, "sB", 2), act(300, "sA", 1)] });
  ok(segs.length === 3, "A, B, A gives three segments, not two");
  ok(segs[2].streamId === "sA", "the third points at stream A");
  ok(segs[1].tStart >= segs[0].tEnd && segs[2].tStart >= segs[1].tEnd, "each segment starts at or after the previous one ends");
  ok(segs[2].tStart === 300, "the third starts at the third action's time");
  ok(segs[0].tEnd === 100, "the first ends at the first action's time");
}

section("segmentation is by stream, not by tab");
{
  const segs = segmentsOf({ actions: [act(100, "s1_100", 1), act(200, "s1_150", 1)] });
  ok(segs.length === 2, "one tab with two stream ids (a navigation) gives two segments");
}

section("actions without a stream");
{
  let segs = null;
  let threw = false;
  try {
    segs = segmentsOf({ actions: [{ t: 50, tool: "tabs_context_mcp", action: null, tabId: null, streamId: null, detail: null }, act(100, "sA")] });
  } catch {
    threw = true;
  }
  ok(!threw, "nothing throws");
  ok(segs && segs.length === 1 && segs[0].streamId === "sA", "exactly one segment, on A");
}

section("empty sessions");
ok(segmentsOf({ actions: [] }).length === 0, "an empty action list gives no segments");
ok(segmentsOf({}).length === 0, "a session without actions gives no segments");
ok(segmentsOf(null).length === 0, "no session at all gives no segments");

done();
