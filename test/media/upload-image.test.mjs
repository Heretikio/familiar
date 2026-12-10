// upload_image: ref or coordinate, id expiry, the three drop paths.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { mediaWorld, fakeHost, tempDir, cdpCalls, untouched, IN, OUT } from "./_world.mjs";
import { imageIdProblem, screenshotIdTime } from "../../extension/familiar/media/upload-image.js";
import { syntheticDropExpression, FIND_FILE_INPUT_SOURCE } from "../../extension/familiar/media/drop.js";

const tmp = tempDir("familiar-media-ui-");
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD";

// cdp: a page where the point (100, 200) is a drop zone and (300, 400) is a
// label for a file input. dragFails makes Input.dispatchDragEvent reject.
function world({ dragFails = false, config = {} } = {}) {
  return mediaWorld({
    config,
    native: fakeHost(tmp),
    cdp: (tabId, method, params) => {
      if (method === "DOM.getNodeForLocation") return { backendNodeId: params.x === 300 ? 55 : 44, frameId: "f" };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${params.backendNodeId}` } };
      if (method === "Runtime.callFunctionOn") {
        return params.objectId === "obj-55" ? { result: { type: "object", subtype: "node", objectId: "input-obj" } } : { result: { type: "object", subtype: "null", value: null } };
      }
      if (method === "Input.dispatchDragEvent" && dragFails) throw new Error("Drag is not supported here");
      if (method === "Runtime.evaluate") return { result: { type: "string", value: "ok div" } };
      return {};
    }
  });
}
function freshId(w, ageMs = 0) {
  const id = `screenshot_${Date.now() - ageMs}`;
  w.core.screenshotStore.set(id, JPEG);
  return id;
}

try {
  section("exactly one of ref and coordinate");
  let w = world();
  let id = freshId(w);
  let r = await w.call("upload_image", { tabId: IN, imageId: id, ref: "ref_1", coordinate: [1, 2] });
  ok(r.isError && w.text(r).startsWith("Error [invalid_args]"), "both is refused");
  r = await w.call("upload_image", { tabId: IN, imageId: id });
  ok(r.isError && w.text(r).startsWith("Error [invalid_args]"), "neither is refused");
  r = await w.call("upload_image", { tabId: IN, imageId: id, coordinate: [1] });
  ok(r.isError && /coordinate must be/.test(w.text(r)), "a bad coordinate is refused");
  ok(w.log.native.length === 0 && cdpCalls(w.chrome).length === 0, "nothing was staged or sent");

  section("expired and missing ids");
  w = world();
  id = freshId(w, 301 * 1000);
  r = await w.call("upload_image", { tabId: IN, imageId: id, ref: "ref_1" });
  ok(r.isError && w.text(r).startsWith("Error [image_expired]") && /screenshot_ttl_s/.test(w.text(r)) && /Next step: Take a new screenshot/.test(w.text(r)), "older than 300 s is expired");
  w = world({ config: { screenshot_ttl_s: 600 } });
  id = freshId(w, 301 * 1000);
  r = await w.call("upload_image", { tabId: IN, imageId: id, ref: "ref_1" });
  ok(!r.isError, "screenshot_ttl_s 600 keeps it usable");
  r = await w.call("upload_image", { tabId: IN, imageId: `screenshot_${Date.now()}9`, ref: "ref_1" });
  ok(r.isError && /image_expired/.test(w.text(r)) && /no longer available/.test(w.text(r)), "an id not in the store is expired");
  ok(screenshotIdTime("screenshot_1733300000000") === 1733300000000 && screenshotIdTime("user_img_1") === null, "id time parsing");
  ok(imageIdProblem("screenshot_1000000000000", new Map([["screenshot_1000000000000", "x"]]), 300, 1000000000000 + 299999) === null, "just inside the ttl is fine");

  section("ref delegates to the built-in");
  w = world();
  id = freshId(w);
  r = await w.call("upload_image", { tabId: IN, imageId: id, ref: "ref_9", filename: "a.png" });
  const call = w.log.tools.find((t) => t.tool === "upload_image");
  ok(call && call.args.ref === "ref_9" && call.args.imageId === id && !("coordinate" in call.args), "the built-in got the ref call");

  section("coordinate: drag events with the staged path");
  w = world();
  id = freshId(w);
  r = await w.call("upload_image", { tabId: IN, imageId: id, coordinate: [100, 200], filename: "shot.jpg" });
  const staged = w.log.native.find((m) => m.type === "write_temp_file");
  ok(staged && staged.dataUrl === JPEG && staged.filename === "shot.jpg", "the image was staged through write_temp_file");
  const drags = cdpCalls(w.chrome).filter(([m]) => m === "Input.dispatchDragEvent");
  ok(drags.map(([, p]) => p.type).join(",") === "dragEnter,dragOver,drop", "three drag events in order");
  const tempPath = drags[0] && drags[0][1].data.files[0];
  ok(tempPath && tempPath.startsWith(path.join(tmp, "tmp")) && fs.existsSync(tempPath), "they carry the staged file path");
  ok(drags.every(([, p]) => p.x === 100 && p.y === 200 && p.data.dragOperationsMask === 1 && p.data.items.length === 0), "at the point, with the right data");
  ok(/via drag/.test(w.text(r)) && /take a screenshot to confirm it landed\.$/.test(w.text(r)), `result: ${w.text(r)}`);

  section("coordinate: a file input under the point");
  w = world();
  id = freshId(w);
  r = await w.call("upload_image", { tabId: IN, imageId: id, coordinate: [300, 400] });
  const sfi = cdpCalls(w.chrome).filter(([m]) => m === "DOM.setFileInputFiles");
  ok(sfi.length === 1 && sfi[0][1].objectId === "input-obj" && sfi[0][1].files[0].endsWith("image.png"), "DOM.setFileInputFiles on the input found at the point");
  ok(!cdpCalls(w.chrome).some(([m]) => m === "Input.dispatchDragEvent"), "no drag events then");
  ok(/via file_input/.test(w.text(r)), "the result says which path was used");

  section("the file-input lookup, run against small fake elements");
  {
    // The function CDP runs on the node at the point. `document` is the only global it reads.
    const find = (el, doc) => new Function("document", `return (${FIND_FILE_INPUT_SOURCE});`)(doc).call(el);
    const input = { nodeType: 1, tagName: "INPUT", type: "file" };
    const textInput = { nodeType: 1, tagName: "INPUT", type: "text", closest: () => null, querySelector: () => null };
    const zone = { nodeType: 1, tagName: "DIV", closest: () => null, querySelector: () => input };
    const labelChild = { nodeType: 1, tagName: "SPAN", closest: () => ({ control: input }), querySelector: () => null };
    const body = { nodeType: 1, tagName: "BODY", closest: () => null, querySelector: () => input };
    const html = { nodeType: 1, tagName: "HTML", closest: () => null, querySelector: () => input };
    const doc = { body, documentElement: html };
    const textNode = { nodeType: 3, parentElement: zone };
    ok(find(input, doc) === input, "the element is the file input");
    ok(find(zone, doc) === input, "a drop zone that contains its file input");
    ok(find(labelChild, doc) === input, "an element inside the input's label");
    ok(find(textNode, doc) === input, "a text node counts as its parent element");
    ok(find(textInput, doc) === null, "another kind of input is not a target");
    ok(find(body, doc) === null && find(html, doc) === null, "the page root is never taken as 'contains a file input'");
  }

  section("coordinate: synthetic fallback when CDP refuses the drag");
  w = world({ dragFails: true });
  id = freshId(w);
  r = await w.call("upload_image", { tabId: IN, imageId: id, coordinate: [100, 200] });
  const ev = cdpCalls(w.chrome).filter(([m]) => m === "Runtime.evaluate");
  ok(ev.length === 1 && ev[0][1].expression.includes(JSON.stringify(JPEG)) && ev[0][1].expression.includes("elementFromPoint(100, 200)"), "a page drop with the bytes at the point");
  ok(/via synthetic/.test(w.text(r)) && /confirm it landed/.test(w.text(r)), `result: ${w.text(r)}`);
  const expr = syntheticDropExpression(1, 2, "AAAA", 'x"y.png', "image/png");
  ok(expr.includes('"x\\"y.png"') && expr.includes('"dragenter", "dragover", "drop"'), "the page script quotes the file name");

  section("a tab outside the group is never touched");
  w = world();
  id = freshId(w);
  r = await w.call("upload_image", { tabId: OUT, imageId: id, coordinate: [100, 200] });
  ok(w.text(r) === `Tab ${OUT} is not in the MCP group.`, "the group check text");
  ok(untouched(w.chrome, OUT) && w.log.native.length === 0 && !w.reached().includes("upload_image"), "no debugger, no staging, no built-in");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
done();
