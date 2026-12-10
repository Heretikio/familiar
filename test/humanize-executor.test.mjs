// Humanize executor: plans turned into CDP input calls through stubbed
// collaborators (spec 09, section 10.2).
import { ok, section, done } from "./_harness.mjs";
import * as H from "../extension/humanize/index.js";

function rig() {
  const calls = [];
  const sleeps = [];
  const attached = [];
  const pointerPosByTab = new Map();
  const debugLog = [];
  const dispatchPlan = H.createPlanRunner({
    attach: async (tabId) => attached.push(tabId),
    sleep: async (ms) => sleeps.push(ms),
    cdp: async (tabId, method, params) => calls.push({ tabId, method, params }),
    pointerPosByTab,
    debug: (event, detail) => debugLog.push({ event, detail })
  });
  const mouse = (type) => calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === type);
  const keys = (type) => calls.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === type);
  const texts = () => calls.filter((c) => c.method === "Input.insertText");
  return { calls, sleeps, attached, pointerPosByTab, debugLog, dispatchPlan, mouse, keys, texts };
}

section("1. click plan");
{
  const r = rig();
  const s = H.createSession(21, "natural");
  await r.dispatchPlan(1, H.clickSteps(s, { x: 10, y: 10 }, { x: 400, y: 300 }), 0);
  ok(r.attached.length === 1 && r.attached[0] === 1, "attached once before the steps");
  ok(r.mouse("mouseMoved").length > 5, `more than 5 mouseMoved (${r.mouse("mouseMoved").length})`);
  const pr = r.mouse("mousePressed");
  const rl = r.mouse("mouseReleased");
  ok(pr.length === 1 && rl.length === 1, "exactly one press and one release");
  ok(pr[0].params.x === 400 && pr[0].params.y === 300 && pr[0].params.button === "left" && pr[0].params.clickCount === 1, "press at (400,300), left, count 1");
  ok(r.sleeps.length > 5, "more than 5 sleeps");
  const c = r.pointerPosByTab.get(1);
  ok(c && c.x === 400 && c.y === 300, "pointerPosByTab ends on the target");
  ok(r.mouse("mouseMoved").every((m) => m.params.button === "none" && m.params.buttons === 0), "plain moves carry no held button");
}

section("modifiers pass through");
{
  const r = rig();
  await r.dispatchPlan(1, H.clickSteps(H.createSession(2), { x: 0, y: 0 }, { x: 90, y: 90 }), 2);
  ok(r.calls.filter((c) => c.method === "Input.dispatchMouseEvent").every((c) => c.params.modifiers === 2), "every mouse event has the action's modifiers");
}

section("2 and 3. continuity per tab");
{
  const r = rig();
  const s = H.createSession(33, "fast");
  await r.dispatchPlan(5, H.clickSteps(s, { x: 10, y: 10 }, { x: 400, y: 300 }));
  const prev = r.pointerPosByTab.get(5);
  const before = r.mouse("mouseMoved").length;
  await r.dispatchPlan(5, H.clickSteps(s, r.pointerPosByTab.get(5), { x: 120, y: 520 }));
  const first = r.mouse("mouseMoved")[before];
  ok(first && Math.hypot(first.params.x - prev.x, first.params.y - prev.y) < 90, "the next path starts near the previous landing point");
  await r.dispatchPlan(6, H.clickSteps(s, null, { x: 700, y: 50 }));
  ok(r.pointerPosByTab.get(5).x === 120 && r.pointerPosByTab.get(6).x === 700, "two tabs keep separate cursors");
}

section("4. typing Hi!");
{
  const r = rig();
  await r.dispatchPlan(1, H.typingSteps(H.createSession(4, "natural"), "Hi!"));
  const downs = r.keys("rawKeyDown");
  ok(downs.length === 3 && r.keys("keyUp").length === 3, "three rawKeyDown, three keyUp");
  ok(r.texts().length === 3 && r.texts().map((c) => c.params.text).join("") === "Hi!", "three insertText joining to Hi!");
  ok(downs.every((c) => c.params.autoRepeat === false), "no autoRepeat");
  ok(downs.some((c) => c.params.modifiers === 8), "a shifted keydown has modifiers 8");
  ok(downs.every((c) => typeof c.params.windowsVirtualKeyCode === "number"), "numeric windowsVirtualKeyCode");
  ok(downs.every((c) => !("text" in c.params)), "keydowns carry no text");
  const order = r.calls.map((c) => (c.method === "Input.insertText" ? "t" : c.params.type === "rawKeyDown" ? "d" : "u")).join("");
  ok(order === "dtudtudtu", `strict keydown, text, keyup per character (${order})`);
}

section("5. a held key auto-repeats");
{
  const r = rig();
  await r.dispatchPlan(1, H.planKey(H.createSession(5), { key: "ArrowDown", code: "ArrowDown", keyCode: 40, holdMs: 1000 }));
  ok(r.keys("rawKeyDown").filter((c) => c.params.autoRepeat).length > 8, "more than 8 auto-repeat keydowns");
  ok(r.keys("keyUp").length === 1 && r.texts().length === 0, "one keyUp, no insertText");
}

section("6. drag");
{
  const r = rig();
  await r.dispatchPlan(1, H.dragSteps(H.createSession(6), { x: 0, y: 0 }, { x: 50, y: 60 }, { x: 450, y: 260 }));
  const pr = r.mouse("mousePressed");
  const rl = r.mouse("mouseReleased");
  ok(pr.length === 1 && pr[0].params.x === 50 && pr[0].params.y === 60, "one press at the start");
  ok(rl.length === 1 && rl[0].params.x === 450 && rl[0].params.y === 260, "release at the end");
  const pi = r.calls.indexOf(pr[0]);
  const ri = r.calls.indexOf(rl[0]);
  const during = r.calls.slice(pi + 1, ri).filter((c) => c.params && c.params.type === "mouseMoved");
  ok(during.length > 5 && during.every((c) => c.params.button === "left" && c.params.buttons === 1), "moves while pressed carry the held left button");
  ok(r.pointerPosByTab.get(1).x === 450, "cursor recorded at the drop point");
}

section("wheel, unknown steps, late failures");
{
  const r = rig();
  await r.dispatchPlan(1, [{ k: "wheel", x: 5, y: 6, dx: 0, dy: 300 }, { k: "bogus" }, null, { k: "sleep", ms: 3 }]);
  const w = r.mouse("mouseWheel");
  ok(w.length === 1 && w[0].params.deltaY === 300 && w[0].params.deltaX === 0, "one wheel event with the step's deltas");
  ok(r.sleeps.join(",") === "3", "unknown steps are ignored");

  const debugLog = [];
  const cursor = new Map();
  const failing = H.createPlanRunner({
    attach: async () => {},
    sleep: async () => {},
    cdp: async (tabId, method, params) => {
      if (params.type === "mouseMoved") throw new Error("detached");
    },
    pointerPosByTab: cursor,
    debug: (event, detail) => debugLog.push({ event, detail })
  });
  let threw = false;
  try {
    await failing(9, [{ k: "move", x: 1, y: 2 }]);
  } catch {
    threw = true;
  }
  await new Promise((res) => setTimeout(res, 0));
  ok(!threw && debugLog.length === 1 && /detached/.test(debugLog[0].detail.error), "a failed move is logged, not thrown");
  ok(cursor.get(9).x === 1, "and the cursor is still recorded");
}

section("moves are not awaited");
{
  const calls = [];
  let release;
  const gate = new Promise((res) => (release = res));
  const run = H.createPlanRunner({
    attach: async () => {},
    sleep: async () => {},
    cdp: (tabId, method, params) => {
      calls.push(params.type || method);
      return params.type === "mouseMoved" ? gate : Promise.resolve();
    },
    pointerPosByTab: new Map()
  });
  await run(1, [{ k: "move", x: 1, y: 1 }, { k: "down", x: 1, y: 1, button: "left", clickCount: 1 }, { k: "up", x: 1, y: 1, button: "left", clickCount: 1 }]);
  ok(calls.join(",") === "mouseMoved,mousePressed,mouseReleased", "the plan finishes while a move is still unacknowledged");
  release();
}

section("plain typing plan through the same runner");
{
  const r = rig();
  await r.dispatchPlan(1, H.planPlainType("a\u{1F600}"));
  ok(r.keys("rawKeyDown").length === 1 && r.texts().map((c) => c.params.text).join("") === "a\u{1F600}" && r.sleeps.join(",") === "10,10", "key events for a, text only for the emoji, 10 ms pauses");
}

done();
