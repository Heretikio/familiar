// gif_creator: recording per tab group, capture after actions, export with a
// fake raster one frame at a time, the time budget, saving and deliveries.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { mediaWorld, fakeHost, tempDir, cdpCalls, untouched, IN, OUT } from "./_world.mjs";
import { readGif } from "./_gif-decode.mjs";
import { createMemoryFrameStore, gifFileName, viewportFromText, clickPointFromText, STALE_MS } from "../../extension/familiar/media/gif-recorder.js";

const tmp = tempDir("familiar-media-gif-");

function fakeRaster(clock, { msPerFrame = 0 } = {}) {
  const stats = { decoded: 0, painted: 0, maxLive: 0, ops: [] };
  return {
    stats,
    async decode(b64) {
      stats.decoded++;
      stats.maxLive = Math.max(stats.maxLive, stats.decoded - stats.painted);
      return { width: 1280, height: 800, b64 };
    },
    async paint(decoded, ops, width, height) {
      stats.painted++;
      stats.ops.push(ops);
      clock.t += msPerFrame;
      const a = new Uint8ClampedArray(width * height * 4);
      const shade = decoded.b64.length * 20 % 255;
      for (let i = 0; i < width * height; i++) a.set([shade, 100, 200, 255], i * 4);
      return a;
    }
  };
}

let shot = 0;
function world({ config = {}, clock = { t: 1733300000000 }, raster, frameStore, failCapture = false, yieldLog = [], native, viewport = "[1280,800,2,0,0]" } = {}) {
  const r = raster || fakeRaster(clock);
  const w = mediaWorld({
    config: { gif_max_width: 320, ...config },
    native: native || fakeHost(path.join(tmp, "config")),
    cdp: (tabId, method) => {
      if (method === "Runtime.evaluate") return { result: { type: "string", value: viewport } };
      if (method === "Page.captureScreenshot") {
        if (failCapture) throw new Error("capture failed");
        return { data: `/9j/F${++shot}` };
      }
      return {};
    },
    gif: {
      raster: r,
      now: () => (clock.t += 700),
      yieldFn: async () => yieldLog.push(1),
      frameStore: frameStore || createMemoryFrameStore()
    }
  });
  w.raster = r;
  w.clock = clock;
  return w;
}
const gif = (w, args) => w.call("gif_creator", { tabId: IN, ...args });
const captures = (w) => cdpCalls(w.chrome).filter(([m]) => m === "Page.captureScreenshot");

try {
  section("start, capture after actions, stop");
  let w = world();
  let r = await gif(w, { action: "start_recording" });
  ok(/Recording started/.test(w.text(r)) && /Take a screenshot now/.test(w.text(r)), "start reminds to take the first screenshot");
  ok(/including account details\. Review the GIF before sharing it\./.test(w.text(r)), "start warns what the recording captures");
  await w.call("computer", { action: "screenshot", tabId: IN });
  ok(captures(w).length === 0, "a screenshot result's own image is reused as the frame");
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [640, 400] });
  await w.call("computer", { action: "type", tabId: IN, text: "hello" });
  await w.call("navigate", { tabId: IN, url: "https://example.com/x" });
  await w.call("computer", { action: "zoom", tabId: IN, region: [0, 0, 10, 10] });
  const cap = captures(w);
  ok(cap.length === 4, `a frame was captured after click, type, navigate and for the zoom's own capture only (${cap.length} captures)`);
  const frameCap = cap.find(([, p]) => p.quality === 70);
  ok(frameCap && frameCap[1].clip.scale === 0.125, "frames are captured at GIF width directly (320/1280 / dpr 2)");
  ok(!w.core.screenshotStore.size, "frame captures never touch the model's screenshot store");
  r = await gif(w, { action: "stop_recording" });
  ok(/Recording stopped: 4 frames kept/.test(w.text(r)), `stop keeps the frames (${w.text(r)})`);
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 1] });
  ok(captures(w).length === 4, "no frames after stop");

  section("export: one frame at a time, saved under the config dir");
  const yieldLog = [];
  w = world({ yieldLog });
  await gif(w, { action: "start_recording" });
  await w.call("computer", { action: "screenshot", tabId: IN });
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [640, 400] });
  await w.call("computer", { action: "left_click_drag", tabId: IN, start_coordinate: [10, 10], coordinate: [600, 300] });
  await w.call("navigate", { tabId: IN, url: "https://example.com/" });
  r = await gif(w, { action: "export", download: true, filename: "demo run.gif" });
  const t = w.text(r);
  ok(/^Exported GIF: 4 frames, 320x200 px/.test(t), `summary: ${t.split("\n")[0]}`);
  ok(w.raster.stats.maxLive === 1 && w.raster.stats.painted === 4, "never more than one decoded frame alive");
  ok(yieldLog.length === 4, "yielded to the event loop after each frame");
  const saved = (/Saved: (.+)/.exec(t) || [])[1];
  ok(saved && saved === path.join(tmp, "config", "gifs", "demo_run.gif") && fs.existsSync(saved), `saved under <configDir>/gifs (${saved})`);
  const parsed = readGif(new Uint8Array(fs.readFileSync(saved)));
  ok(parsed.header === "GIF89a" && parsed.frames.length === 4 && parsed.width === 320 && parsed.height === 200, "the saved file is a 4-frame GIF");
  ok(parsed.frames[3].delayCs === 250 && parsed.frames.slice(0, 3).every((f) => f.delayCs >= 30 && f.delayCs <= 250), "delays from capture times, clamped");
  const ops = w.raster.stats.ops;
  ok(ops[1].some((o) => o.kind === "circle" && o.x === 160 && o.y === 100), "the click frame has a ring at the scaled point");
  ok(ops[2].some((o) => o.kind === "arrow"), "the drag frame has an arrow");
  ok(ops[3].some((o) => o.kind === "label" && o.text === "Go to example.com"), "the navigate frame is labelled");
  const dl = w.chrome._calls.find((c) => c.name === "downloads.download");
  ok(dl && dl.args[0].url.startsWith("data:image/gif;base64,R0lGODlh") && dl.args[0].filename === "demo_run.gif", "download true also downloads a data URL");
  ok(/Downloaded in the browser as demo_run\.gif/.test(t), "the delivery is reported");
  const written = fs.readdirSync(path.join(tmp, "config"));
  ok(written.join(",") === "gifs", "nothing written outside <configDir>/gifs");

  section("export with coordinate drops the GIF on the page");
  r = await gif(w, { action: "export", coordinate: [50, 60] });
  const drags = cdpCalls(w.chrome).filter(([m]) => m === "Input.dispatchDragEvent");
  ok(drags.length === 3 && drags[2][1].type === "drop" && /\.gif$/.test(drags[2][1].data.files[0]) && drags[2][1].x === 50, "drag events carry the saved GIF");
  ok(/Dropped at \(50, 60\) via drag: take a screenshot to confirm it landed/.test(w.text(r)), "the drop is reported");
  ok(/recording-.*\.gif/.test(w.text(r)), "the default name is recording-<timestamp>.gif");

  section("the 150 s cut");
  const clock = { t: 0 };
  w = world({ clock, raster: fakeRaster(clock, { msPerFrame: 60000 }) });
  await gif(w, { action: "start_recording" });
  for (let i = 0; i < 6; i++) await w.call("computer", { action: "left_click", tabId: IN, coordinate: [i, i] });
  r = await gif(w, { action: "export" });
  ok(/^Exported GIF: 3 frames/.test(w.text(r)) && /the last 3 frames were left out/.test(w.text(r)), `finished with the frames done so far (${w.text(r).split("\n").slice(0, 2).join(" / ")})`);

  section("typing into a secret field: the caption keeps only the length");
  w = world();
  w.familiar.core.typesIntoSecretField = async (tool, a) => a.text === "hunter2";
  await gif(w, { action: "start_recording" });
  await w.call("computer", { action: "screenshot", tabId: IN });
  await w.call("computer", { action: "type", tabId: IN, text: "hunter2" });
  await w.call("computer", { action: "type", tabId: IN, text: "Ada" });
  r = await gif(w, { action: "export", download: false, filename: "secret.gif" });
  {
    const labels = w.raster.stats.ops.flat().filter((o) => o.kind === "label").map((o) => o.text);
    ok(labels.includes("Type (typed 7 characters, hidden)"), `the password frame says only how long it was (${labels})`);
    ok(!labels.some((l) => l.includes("hunter2")), "the password is in no caption");
    ok(labels.some((l) => l.includes("Ada")), "ordinary typing keeps its text");
  }

  section("frame cap, clear, no frames");
  w = world({ config: { gif_max_frames: 3 } });
  await gif(w, { action: "start_recording" });
  for (let i = 0; i < 5; i++) await w.call("computer", { action: "scroll", tabId: IN, coordinate: [1, 1], scroll_direction: "down" });
  r = await gif(w, { action: "stop_recording" });
  ok(/3 frames kept/.test(w.text(r)), "only gif_max_frames frames are kept");
  r = await gif(w, { action: "export" });
  ok(/2 older frames were dropped while recording \(gif_max_frames 3\)/.test(w.text(r)), "dropped frames are counted");
  r = await gif(w, { action: "clear" });
  ok(/Cleared 3 frames/.test(w.text(r)), "clear discards frames");
  r = await gif(w, { action: "export" });
  ok(r.isError && w.text(r).startsWith("Error [invalid_args]: No frames recorded"), "export with no frames is an error");

  section("a failed capture never fails the action");
  w = world({ failCapture: true });
  await gif(w, { action: "start_recording" });
  r = await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 1] });
  ok(!r.isError && w.text(r) === "left_click ok", "the click result is unchanged");
  ok(w.log.debugLog.some((d) => /gif frame not captured/.test(d.detail)), "the miss is logged for debugging");

  section("not recording: no capture work at all");
  w = world();
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 1] });
  ok(captures(w).length === 0 && !w.chrome._calls.some((c) => c.name === "tabs.get"), "no tab lookups or captures");

  section("frames survive a worker restart through the frame store");
  const store = createMemoryFrameStore();
  w = world({ frameStore: store });
  await gif(w, { action: "start_recording" });
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 1] });
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [2, 2] });
  await new Promise((r2) => setTimeout(r2, 5));
  const w2 = world({ frameStore: store });
  await w2.call("computer", { action: "left_click", tabId: IN, coordinate: [3, 3] });
  r = await gif(w2, { action: "export" });
  ok(/^Exported GIF: 3 frames/.test(w2.text(r)), `the new worker exports the old frames plus its own (${w2.text(r).split("\n")[0]})`);

  section("a browser start forgets every recording");
  const store2 = createMemoryFrameStore();
  w = world({ frameStore: store2 });
  await gif(w, { action: "start_recording" });
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 1] });
  await new Promise((r2) => setTimeout(r2, 5));
  ok(store2._metas.size === 1 && store2._frames.get("group:10").size === 1, "(a recording with one frame is stored)");
  // Tab and group ids start over with the browser: a worker that wakes for
  // onStartup must not attach the old recording to whatever has those ids now.
  const w3 = world({ frameStore: store2 });
  w3.chrome.runtime.onStartup._emit();
  const before = captures(w3).length;
  await w3.call("computer", { action: "left_click", tabId: IN, coordinate: [2, 2] });
  ok(captures(w3).length === before, "nothing is captured after the browser restarted");
  ok(store2._metas.size === 0 && store2._frames.size === 0, "the stored frames are gone");
  r = await gif(w3, { action: "export" });
  ok(r.isError && /No frames recorded/.test(w3.text(r)), "there is nothing left to export");

  section("a recording nobody touched for a long time is discarded on load");
  const store3 = createMemoryFrameStore();
  const old = { t: 1733300000000 };
  w = world({ frameStore: store3, clock: old });
  await gif(w, { action: "start_recording" });
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 1] });
  await new Promise((r2) => setTimeout(r2, 5));
  let later = world({ frameStore: store3, clock: { t: old.t + STALE_MS - 60000 } });
  await later.call("computer", { action: "left_click", tabId: IN, coordinate: [2, 2] });
  ok(later.raster && store3._frames.get("group:10").size === 2, "inside the limit the recording goes on");
  later = world({ frameStore: store3, clock: { t: old.t + 3 * STALE_MS } });
  const n0 = captures(later).length;
  await later.call("computer", { action: "left_click", tabId: IN, coordinate: [3, 3] });
  await new Promise((r2) => setTimeout(r2, 5));
  ok(captures(later).length === n0 && store3._metas.size === 0 && store3._frames.size === 0, "past it, the recording is not resumed and its frames are deleted");

  section("frames follow the scroll position");
  w = world({ viewport: "[1280,800,2,0,2400]" });
  await gif(w, { action: "start_recording" });
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [5, 5] });
  ok(captures(w).length === 1 && captures(w)[0][1].clip.y === 2400 && captures(w)[0][1].clip.x === 0, "a frame of a scrolled page captures what is on screen");

  section("a frame that will not decode is skipped, not fatal");
  const bad = fakeRaster({ t: 0 });
  const goodDecode = bad.decode;
  let nth = 0;
  bad.decode = async (b64) => {
    if (++nth === 2) throw new Error("corrupt jpeg");
    return goodDecode(b64);
  };
  w = world({ raster: bad });
  await gif(w, { action: "start_recording" });
  for (let i = 0; i < 3; i++) await w.call("computer", { action: "left_click", tabId: IN, coordinate: [i, i] });
  r = await gif(w, { action: "export" });
  ok(!r.isError && /^Exported GIF: 2 frames/.test(w.text(r)) && /1 frame could not be decoded and was skipped/.test(w.text(r)), `the other frames are exported (${w.text(r).split("\n").slice(0, 2).join(" / ")})`);
  bad.decode = async () => {
    throw new Error("corrupt jpeg");
  };
  r = await gif(w, { action: "export" });
  ok(r.isError && /None of the 3 recorded frames could be decoded/.test(w.text(r)), "no decodable frame is an error");

  section("a GIF that reached nobody is an error, and the frames are kept");
  w = world({
    native: async () => {
      throw new Error("Native host not connected");
    }
  });
  await gif(w, { action: "start_recording" });
  await w.call("computer", { action: "left_click", tabId: IN, coordinate: [1, 1] });
  r = await gif(w, { action: "export" });
  ok(r.isError && /could not be delivered anywhere/.test(w.text(r)) && /Not saved to disk: Native host not connected/.test(w.text(r)), `export says it failed (${w.text(r).split("\n")[0]})`);
  r = await gif(w, { action: "export", download: true });
  ok(!r.isError && /Not saved to disk/.test(w.text(r)) && /Downloaded in the browser/.test(w.text(r)), "with the download as the only delivery it is a success that names the failed save");
  r = await gif(w, { action: "export", coordinate: [5, 5] });
  ok(r.isError && /Not dropped on the page/.test(w.text(r)) && !cdpCalls(w.chrome).some(([m]) => m === "Input.dispatchDragEvent"), "without a saved file nothing is dropped");

  section("a tab outside the group is never touched");
  w = world();
  await gif(w, { action: "start_recording" });
  w.chrome._reset();
  r = await w.call("gif_creator", { tabId: OUT, action: "start_recording" });
  ok(w.text(r) === `Tab ${OUT} is not in the MCP group.`, "gif_creator: the group check text");
  await w.call("computer", { action: "left_click", tabId: OUT, coordinate: [1, 1] });
  ok(untouched(w.chrome, OUT) && !w.chrome._calls.some((c) => c.name === "tabs.get" && c.args[0] === OUT), "the capture wrapper did not touch it");

  section("helpers");
  ok(viewportFromText("Successfully captured screenshot (1280x800, jpeg) - ID: x").w === 1280, "viewport from the built-in text");
  ok(viewportFromText("Successfully captured screenshot (1280x800 viewport, image scaled to 640x400, jpeg)").h === 800, "viewport from the scaled text");
  ok(String(clickPointFromText("Clicked at (12, 34.5) - NOTE: x")) === "12,34.5" && clickPointFromText("Typed x") === null, "click point from a ref click's result");
  ok(gifFileName("../../x") === "x.gif" && gifFileName("a b") === "a_b.gif" && /^recording-/.test(gifFileName("")), "file names are sanitised");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
done();
