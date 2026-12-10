// End to end through the REAL service worker (background.js with the media
// slot line), the chrome mock, and the real host handlers answering the
// worker's native requests against a temp config dir.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { familiar } from "../../extension/familiar/registry.js";
import { handlers as hostHandlers } from "../../host/native/media.js";
import { tempDir } from "./_world.mjs";

const tmp = tempDir("familiar-media-worker-");
const configDir = path.join(tmp, "config");
const plain = path.join(tmp, "notes.txt");
fs.writeFileSync(plain, "hello\n");
const envFile = path.join(tmp, ".env");
fs.writeFileSync(envFile, "TOKEN=<SET>\n");

const w = await bootWorker({
  tabs: [
    { id: 1, windowId: 1, url: "https://a.test/", groupId: 10 },
    { id: 2, windowId: 1, url: "https://bank.test/", groupId: -1 }
  ],
  groups: [{ id: 10, title: "MCP" }],
  onTabMessage: (tabId, m) => (m.type === "tagUploadTarget" ? { ok: true, isFileInput: true, tag: "input" } : { ok: true }),
  cdp: (tabId, method) => {
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelector") return { nodeId: 5 };
    if (method === "Runtime.evaluate") return { result: { type: "string", value: "[1000,600,1]" } };
    if (method === "Page.captureScreenshot") return { data: "/9j/WORKER" };
    return {};
  }
});

// Answer the worker's native requests the way native-host.js would: claimed
// types go to host/native/media.js handlers, with ctx.reply posting back.
const post = w.port.postMessage;
w.port.postMessage = (m) => {
  post(m);
  const h = m && hostHandlers[m.type];
  if (!h) return;
  h(m, {
    configDir,
    reply: (msg, payload) => queueMicrotask(() => w.fromHost({ id: msg.id, type: `${msg.type}_result`, ...payload }))
  });
};
const setFiles = () => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === "DOM.setFileInputFiles");

try {
  section("the slot line installs the module");
  const mod = familiar.modules().find((m) => m.name === "media");
  ok(mod && mod.ok, `media installed (${JSON.stringify(mod)})`);
  const cfg = await w.request("get_config", {});
  ok(/upload_block_credentials/.test(cfg.content[0].text) && /image_results/.test(cfg.content[0].text), "get_config lists the media settings");

  section("file_upload through the real worker and host handler");
  let r = await w.request("file_upload", { tabId: 1, ref: "ref_1", paths: [envFile] });
  ok(/^Error \[upload_path_denied\]/.test(r.content[0].text) && setFiles().length === 0, `the standard profile (default) refuses a .env (${r.content[0].text.split("\n")[0]})`);
  r = await w.request("set_config", { key: "safety_profile", value: "standard" });
  ok(!r.isError && /safety_profile/.test(r.content[0].text), `setting the standard profile needs no approval (${r.content[0].text.split("\n")[0]})`);
  r = await w.request("file_upload", { tabId: 1, ref: "ref_1", paths: [envFile] });
  ok(/^Error \[upload_path_denied\]/.test(r.content[0].text) && setFiles().length === 0, `standard: a .env is refused (${r.content[0].text.split("\n")[0]})`);
  r = await w.request("file_upload", { tabId: 1, ref: "ref_1", paths: [plain] });
  ok(/^File input \S+ now holds/.test(r.content[0].text), `a plain file is attached (${r.content[0].text})`);
  ok(setFiles().length === 1 && setFiles()[0].args[2].files[0] === plain, "the built-in attached the judged real path");
  r = await w.request("file_upload", { tabId: 2, ref: "ref_1", paths: [plain] });
  ok(r.content[0].text === "Tab 2 is not in the MCP group.", "a tab outside the group is refused");

  section("screenshot scale through the real worker");
  r = await w.request("computer", { action: "screenshot", tabId: 1, scale: 0.5 });
  ok(/1000x600 viewport, image scaled to 500x300/.test(r.content[0].text) && r.content[1].data === "/9j/WORKER", "scaled screenshot");
  const id = /ID: (screenshot_\d+)/.exec(r.content[0].text)[1];
  ok(familiar.core.screenshotStore.get(id) === "/9j/WORKER", "stored in the worker's own screenshot store");

  section("zoom through the real worker");
  // The page mock reports no scroll position ([w, h, dpr] only): clips start at the viewport origin.
  const clips = () => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === "Page.captureScreenshot").map((c) => c.args[2].clip);
  ok(clips().length === 1 && clips()[0].x === 0 && clips()[0].y === 0 && clips()[0].scale === 0.5, "the scaled capture's clip");
  r = await w.request("computer", { action: "zoom", tabId: 1, region: [100, 100, 300, 200] });
  ok(/^Zoomed region \[100, 100, 300, 200\]/.test(r.content[0].text) && r.content.length === 2, "zoom answers with the region only");
  ok(clips().length === 2 && clips()[1].x === 100 && clips()[1].width === 200 && clips()[1].height === 100, "one capture, clipped to the region (the built-in's whole screenshot is not taken)");
  r = await w.request("computer", { action: "zoom", tabId: 2, region: [0, 0, 10, 10] });
  ok(r.content[0].text === "Tab 2 is not in the MCP group." && clips().length === 2, "zoom on a tab outside the group captures nothing");

  section("gif_creator through the real worker");
  r = await w.request("gif_creator", { action: "start_recording", tabId: 1 });
  ok(/^Recording started/.test(r.content[0].text), "start_recording answers");
  const before = clips().length;
  r = await w.request("computer", { action: "wait", tabId: 1, duration: 0.01 });
  ok(/^Waited/.test(r.content[0].text), "an action while recording returns its own result");
  ok(clips().length === before + 1, "and the capture wrapper took one frame after it");
  r = await w.request("computer", { action: "wait", tabId: 2, duration: 0.01 });
  ok(r.content[0].text === "Tab 2 is not in the MCP group." && clips().length === before + 1, "no frame for a tab outside the group");
  r = await w.request("gif_creator", { action: "stop_recording", tabId: 1 });
  ok(r.content[0].text.startsWith("Recording stopped: 1 frame kept"), `stop_recording keeps the frame (${r.content[0].text})`);
  r = await w.request("computer", { action: "wait", tabId: 1, duration: 0.01 });
  ok(clips().length === before + 1, "no frame after stop");
  r = await w.request("gif_creator", { action: "export", tabId: 1 });
  // node has no createImageBitmap or OffscreenCanvas, as a browser without them would not.
  ok(/^Error \[not_supported\]: This browser cannot decode images/.test(r.content[0].text), `export without a raster says so (${r.content[0].text.split("\n")[0]})`);
  r = await w.request("gif_creator", { action: "clear", tabId: 1 });
  ok(/^Cleared 1 frame\./.test(r.content[0].text), "clear discards the frame");
  r = await w.request("gif_creator", { action: "export", tabId: 1 });
  ok(/^Error \[invalid_args\]: No frames recorded/.test(r.content[0].text), "export with no frames is an error");
  r = await w.request("gif_creator", { action: "start_recording", tabId: 2 });
  ok(r.content[0].text === "Tab 2 is not in the MCP group.", "gif_creator refuses a tab outside the group");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
done();
process.exit(process.exitCode || 0);
