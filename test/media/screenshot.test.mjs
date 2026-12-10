// computer screenshot scale and zoom (wrapper order 100).
import { ok, section, done } from "../_harness.mjs";
import { mediaWorld, cdpCalls, untouched, IN, OUT } from "./_world.mjs";
import { effectiveScale, freshScreenshotId, zoomPlan, regionProblem } from "../../extension/familiar/media/screenshot.js";
import { parseViewport, VIEWPORT_EXPR } from "../../extension/familiar/media/util.js";

// A 1280x800 viewport on a 2x display; `viewport` is what the page reports
// ([innerWidth, innerHeight, devicePixelRatio, pageLeft, pageTop]).
function world(config = {}, viewport = "[1280,800,2,0,0]") {
  const w = mediaWorld({
    config,
    cdp: (tabId, method, params) => {
      if (method === "Runtime.evaluate") return params.expression === VIEWPORT_EXPR ? { result: { type: "string", value: viewport } } : { result: { type: "undefined" } };
      if (method === "Page.captureScreenshot") return { data: "/9j/SCALED" };
      return {};
    }
  });
  return w;
}
const captures = (w) => cdpCalls(w.chrome).filter(([m]) => m === "Page.captureScreenshot").map(([, p]) => p);

section("scale 1 calls through untouched");
let w = world();
let r = await w.call("computer", { action: "screenshot", tabId: IN });
ok(w.reached().includes("computer") && /screenshot_test/.test(w.text(r)), "the built-in answered");
ok(captures(w).length === 0, "the wrapper captured nothing itself");
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 1 });
ok(w.reached().filter((t) => t === "computer").length === 2 && captures(w).length === 0, "an explicit scale 1 too");
r = await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 2] });
ok(w.text(r) === "left_click ok", "other actions are untouched");

section("scale 0.5");
w = world();
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 0.5 });
let cap = captures(w);
ok(cap.length === 1 && cap[0].clip.x === 0 && cap[0].clip.y === 0 && cap[0].clip.width === 1280 && cap[0].clip.height === 800, "clip is the whole viewport");
ok(cap[0].clip.scale === 0.25 && cap[0].format === "jpeg" && cap[0].quality === 45, "clip scale is scale / dpr, jpeg at screenshot_quality");
const t = w.text(r);
const id = (/ID: (screenshot_\d+)/.exec(t) || [])[1];
ok(t.startsWith("Successfully captured screenshot (1280x800 viewport, image scaled to 640x400, jpeg) - ID: screenshot_"), `text: ${t}`);
ok(/Coordinates for clicks are in the full 1280x800 frame: multiply a position in this image by 2\./.test(t), "the text states the coordinate frame");
ok(id && w.core.screenshotStore.get(id) === "/9j/SCALED", "the image is stored under its id");
ok(r.content[1].type === "image" && r.content[1].data === "/9j/SCALED", "the image is returned");
ok(!w.reached().includes("computer"), "the built-in was not called");

section("screenshot_scale setting and quality");
w = world({ screenshot_scale: 0.3, screenshot_quality: 70 });
r = await w.call("computer", { action: "screenshot", tabId: IN });
cap = captures(w);
ok(cap.length === 1 && Math.abs(cap[0].clip.scale - 0.15) < 1e-9 && cap[0].quality === 70, "the default scale and quality come from settings");
ok(/image scaled to 384x240/.test(w.text(r)) && /by 3\.333\./.test(w.text(r)), `text: ${w.text(r).split(".")[0]}`);
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 1 });
ok(w.reached().includes("computer"), "an explicit scale 1 beats the setting");
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 5 });
ok(r.isError && /invalid_args/.test(w.text(r)), "an out-of-range scale is refused");

section("save_to_disk");
w = world();
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 0.5, save_to_disk: true });
ok(/Saved to disk: \/tmp\/familiar-test\/screenshot\.jpg/.test(w.text(r)), "scaled screenshot saved");
w.core.saveShotFile = async () => {
  throw new Error("native host not connected");
};
r = await w.call("computer", { action: "zoom", tabId: IN, region: [0, 0, 100, 100], save_to_disk: true });
ok(!r.isError && /Unable to save to disk: native host not connected/.test(w.text(r)), "a failed save never fails the zoom");

section("id collision");
w = world();
const realNow = Date.now;
Date.now = () => 1733300000000;
try {
  w.core.screenshotStore.set("screenshot_1733300000000", "WORKER");
  w.core.screenshotStore.set("screenshot_1733300000001", "WORKER2");
  r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 0.5 });
} finally {
  Date.now = realNow;
}
ok(/ID: screenshot_1733300000002\./.test(w.text(r)) && w.core.screenshotStore.get("screenshot_1733300000000") === "WORKER", "a taken millisecond is skipped, not overwritten");
const store = new Map();
for (let i = 0; i < 12; i++) store.set(`screenshot_${i}`, "x");
ok(freshScreenshotId(store, 5) === "screenshot_12", "freshScreenshotId counts up past taken ids");
w = world();
for (let i = 0; i < 10; i++) w.core.screenshotStore.set(`screenshot_${1000 + i}`, "x");
await w.call("computer", { action: "screenshot", tabId: IN, scale: 0.5 });
ok(w.core.screenshotStore.size === 10 && !w.core.screenshotStore.has("screenshot_1000"), "the store keeps the newest 10");

section("zoom returns only the region");
w = world();
r = await w.call("computer", { action: "zoom", tabId: IN, region: [100, 200, 420, 400] });
cap = captures(w);
ok(cap.length === 1 && cap[0].clip.x === 100 && cap[0].clip.y === 200 && cap[0].clip.width === 320 && cap[0].clip.height === 200, "the clip is the region");
// 320x200 region in 1280x800: enlarge min(3, 4, 4) = 3, dpr 2 -> clip scale 1.5
ok(cap[0].clip.scale === 1.5, `small regions are enlarged up to 3x (clip scale ${cap[0].clip.scale})`);
ok(/returned at 960x600 \(3x\)/.test(w.text(r)) && /\[100, 200, 420, 400\]/.test(w.text(r)), `text: ${w.text(r).split("\n")[0]}`);
ok(!w.reached().includes("computer") && r.content[1].type === "image", "the built-in (whole screenshot) is not used");
r = await w.call("computer", { action: "zoom", tabId: IN, region: [0, 0, 1280, 800], scale: 0.5 });
ok(captures(w)[1].clip.scale === 0.25 && /returned at 640x400/.test(w.text(r)), "a full-viewport zoom at scale 0.5 is half size");
for (const bad of [[10, 10, 5, 20], [0, 0, 2000, 10], [-1, 0, 5, 5], [1, 2, 3], "x"]) {
  r = await w.call("computer", { action: "zoom", tabId: IN, region: bad });
  ok(r.isError && w.text(r).startsWith("Error [invalid_args]"), `bad region ${JSON.stringify(bad)} is refused`);
}
r = await w.call("computer", { action: "zoom", tabId: IN });
ok(r.isError && /invalid_args/.test(w.text(r)), "a missing region is refused");

section("a scrolled page: the clip follows the scroll position");
// Page.captureScreenshot reads its clip in document coordinates. Scrolled 1500
// px down (and 40 px right), a clip at 0,0 would be the top of the page.
w = world({}, "[1280,800,2,40,1500]");
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 0.5 });
cap = captures(w);
ok(cap[0].clip.x === 40 && cap[0].clip.y === 1500 && cap[0].clip.width === 1280 && cap[0].clip.height === 800, `a scaled screenshot captures what is on screen (clip at ${cap[0].clip.x},${cap[0].clip.y})`);
ok(/\(1280x800 viewport, image scaled to 640x400, jpeg\)/.test(w.text(r)), "the reported frame is still the viewport");
r = await w.call("computer", { action: "zoom", tabId: IN, region: [100, 200, 420, 400] });
cap = captures(w);
ok(cap[1].clip.x === 140 && cap[1].clip.y === 1700 && cap[1].clip.width === 320 && cap[1].clip.height === 200, `a zoom region in viewport pixels lands on the scrolled content (clip at ${cap[1].clip.x},${cap[1].clip.y})`);
ok(/Zoomed region \[100, 200, 420, 400\]/.test(w.text(r)), "the text keeps the viewport region the caller gave");
w = world({}, "[1280,800,2]");
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 0.5 });
ok(captures(w)[0].clip.x === 0 && captures(w)[0].clip.y === 0, "a page that reports no scroll position is captured from 0,0");
w = world({}, "[0,0,1,0,0]");
r = await w.call("computer", { action: "screenshot", tabId: IN, scale: 0.5 });
ok(r.isError && /not_supported/.test(w.text(r)) && captures(w).length === 0, "a viewport without a size is an error, not a capture");

section("pure helpers");
const pv = parseViewport("[1000,600,0,12.5,300]");
ok(pv.vw === 1000 && pv.vh === 600 && pv.dpr === 1 && pv.px === 12.5 && pv.py === 300, "parseViewport reads size, ratio and scroll");
ok(/visualViewport/.test(VIEWPORT_EXPR) && /pageTop/.test(VIEWPORT_EXPR) && /scrollY/.test(VIEWPORT_EXPR), "the page is asked for its scroll position");
ok(zoomPlan([10, 20, 110, 70], 1280, 800, 1, 1, 5, 1000).clip.y === 1020, "zoomPlan adds the scroll position to the clip origin");
ok(effectiveScale(undefined, 0.4) === 0.4 && effectiveScale(0.7, 0.4) === 0.7 && effectiveScale(undefined, "x") === 1 && effectiveScale(0, 1) === null, "effectiveScale");
const plan = zoomPlan([0, 0, 1000, 100], 1280, 800, 1, 1);
ok(plan.factor === 1.28 && plan.width === 1280 && plan.height === 128, "enlargement stops at the viewport width");
ok(regionProblem([0, 0, 10, 10], 1280, 800) === null, "a good region");

section("a tab outside the group is never captured");
w = world();
r = await w.call("computer", { action: "screenshot", tabId: OUT, scale: 0.5 });
ok(w.text(r) === `Tab ${OUT} is not in the MCP group.`, "scale: the group check text");
r = await w.call("computer", { action: "zoom", tabId: OUT, region: [0, 0, 10, 10] });
ok(w.text(r) === `Tab ${OUT} is not in the MCP group.`, "zoom: the group check text");
ok(untouched(w.chrome, OUT), "no debugger attach and no CDP command for that tab");

done();
