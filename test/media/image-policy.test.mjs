// image_results: inline, path, omit (wrapper order 650).
import { ok, section, done } from "../_harness.mjs";
import { mediaWorld, IN } from "./_world.mjs";
import { applyImagePolicy } from "../../extension/familiar/media/image-policy.js";

section("inline (default) leaves results alone");
let w = mediaWorld();
let r = await w.call("computer", { action: "screenshot", tabId: IN });
ok(r.content.length === 2 && r.content[1].type === "image" && r.content[1].data === "AAAA", "the image is inline");

section("path saves each image and returns the path");
w = mediaWorld({ config: { image_results: "path" } });
const saved = [];
w.core.saveShotFile = async (b64) => {
  saved.push(b64);
  return `/tmp/familiar-test/shot-${saved.length}.jpg`;
};
r = await w.call("computer", { action: "screenshot", tabId: IN });
ok(r.content.length === 2 && r.content.every((c) => c.type === "text"), "no image left");
ok(r.content[1].text === "Image saved: /tmp/familiar-test/shot-1.jpg" && saved[0] === "AAAA", "the image was saved and replaced by its path");
ok(/screenshot_test/.test(r.content[0].text), "the other text is kept");
r = await w.call("navigate", { tabId: IN, url: "https://b.test/" });
ok(w.text(r) === "Navigated to https://b.test/." && saved.length === 1, "results without images are untouched");

section("path keeps the image when saving fails");
w = mediaWorld({ config: { image_results: "path" } });
w.core.saveShotFile = async () => {
  throw new Error("native host not connected");
};
r = await w.call("computer", { action: "screenshot", tabId: IN });
ok(r.content.some((c) => c.type === "image") && r.content.some((c) => c.type === "text" && /saving failed: native host not connected/.test(c.text)), "kept, with the reason");

section("omit drops images");
w = mediaWorld({ config: { image_results: "omit" } });
r = await w.call("computer", { action: "screenshot", tabId: IN });
ok(r.content.length === 2 && r.content[1].text === "[image omitted: image_results is omit]", "replaced by a note");

section("an invalid mode means inline");
w = mediaWorld({ config: { image_results: "base64" } });
r = await w.call("computer", { action: "screenshot", tabId: IN });
ok(r.content[1].type === "image", "unknown mode falls back to inline");

section("composite tools are not wrapped");
// markComposite before finalize, as the agent package does for browser_batch.
const { makeWorld } = await import("../_harness.mjs");
const { install } = await import("../../extension/familiar/media/index.js");
const w2 = makeWorld({ tabs: [{ id: 1, groupId: 10 }], groups: [{ id: 10, title: "MCP" }], config: { image_results: "omit" } });
w2.familiar.markComposite("browser_batch");
w2.familiar.defineTool("browser_batch", async () => ({ content: [{ type: "image", data: "BBBB", mimeType: "image/jpeg" }] }), "test");
install(w2.familiar);
w2.finalize();
r = await w2.call("browser_batch", { tabId: 1 });
ok(r.content[0].type === "image", "a composite result is left to its inner calls");

section("pure function");
const res = await applyImagePolicy({ content: [{ type: "image", data: "X" }, { type: "image", data: "Y" }] }, "path", async (d) => `/p/${d}`);
ok(res.content.map((c) => c.text).join(",") === "Image saved: /p/X,Image saved: /p/Y", "every image block is handled");

done();
