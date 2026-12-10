// Put a file onto a page at a viewport point, the way a person dragging it
// from the desktop would. Used by upload_image (coordinate) and gif_creator
// (export with coordinate).
//
// Three ways, in order:
//   1. file_input: the element at the point is, contains or labels an
//      <input type=file>: attach with DOM.setFileInputFiles. Most reliable.
//   2. drag: Input.dispatchDragEvent dragEnter, dragOver, drop carrying the
//      file path. Real trusted drag events, what drop zones like Google Docs
//      listen for.
//   3. synthetic: if CDP rejects the drag, build a File and a DataTransfer in
//      the page and dispatch dragenter, dragover, drop on the element at the
//      point. Untrusted events: some sites ignore them.
// None of these can confirm the page accepted the file; callers say so.

import { cleanLine } from "./util.js";

const FIND_FILE_INPUT = `function () {
  var isFile = function (el) { return !!el && el.tagName === "INPUT" && String(el.type).toLowerCase() === "file"; };
  var el = this && this.nodeType === 1 ? this : (this && this.parentElement);
  if (!el) return null;
  if (isFile(el)) return el;
  var label = el.closest ? el.closest("label") : null;
  if (label && isFile(label.control)) return label.control;
  // "Contains" is for a drop zone wrapped around its own hidden input. The
  // page root contains every input on the page: taking one from there would
  // attach the file to an unrelated form instead of dropping it at the point.
  if (el === document.documentElement || el === document.body) return null;
  var inner = el.querySelector ? el.querySelector("input[type=file]") : null;
  return inner || null;
}`;

/** The function run on the node at the point to find its file input. Exported for tests. */
export const FIND_FILE_INPUT_SOURCE = FIND_FILE_INPUT;

/** The page script for the synthetic fallback. Pure, so tests can read it. */
export function syntheticDropExpression(x, y, bytesBase64, filename, mimeType) {
  return `(function () {
  var b = atob(${JSON.stringify(String(bytesBase64))});
  var u = new Uint8Array(b.length);
  for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  var f = new File([u], ${JSON.stringify(String(filename))}, { type: ${JSON.stringify(String(mimeType))} });
  var dt = new DataTransfer();
  dt.items.add(f);
  var el = document.elementFromPoint(${Number(x)}, ${Number(y)});
  if (!el) return "no element at the point";
  ["dragenter", "dragover", "drop"].forEach(function (t) {
    el.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: ${Number(x)}, clientY: ${Number(y)} }));
  });
  return "ok " + el.tagName.toLowerCase();
})()`;
}

async function findFileInputAt(core, tabId, x, y) {
  let loc;
  try {
    await core.ensureDomain(tabId, "DOM");
    await core.cdp(tabId, "DOM.getDocument", { depth: 0 });
    loc = await core.cdp(tabId, "DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: true });
  } catch {
    return null;
  }
  if (!loc || (!loc.backendNodeId && !loc.nodeId)) return null;
  try {
    const resolved = await core.cdp(tabId, "DOM.resolveNode", loc.backendNodeId ? { backendNodeId: loc.backendNodeId } : { nodeId: loc.nodeId });
    const objectId = resolved && resolved.object && resolved.object.objectId;
    if (!objectId) return null;
    const found = await core.cdp(tabId, "Runtime.callFunctionOn", { objectId, functionDeclaration: FIND_FILE_INPUT, returnByValue: false });
    const r = found && found.result;
    if (r && r.objectId && r.subtype === "node") return r.objectId;
    return null;
  } catch {
    return null;
  }
}

/**
 * Drop the file at `path` on the page at viewport point (x, y).
 * options: { bytesBase64, filename, mimeType, core } (bytesBase64 enables the
 * synthetic fallback; core is the worker's familiar.core).
 * Resolves to { method: "file_input" | "drag" | "synthetic", detail }.
 * Throws when every way failed.
 */
export async function dropFileAt(tabId, x, y, path, { bytesBase64 = null, filename = "file", mimeType = "application/octet-stream", core } = {}) {
  if (!core) throw new Error("dropFileAt needs the worker core");
  await core.ensureAttached(tabId);

  const inputObject = await findFileInputAt(core, tabId, x, y);
  if (inputObject) {
    await core.cdp(tabId, "DOM.setFileInputFiles", { files: [path], objectId: inputObject });
    return { method: "file_input", detail: "attached to the file input under the point" };
  }

  let dragError = null;
  try {
    const data = { items: [], files: [path], dragOperationsMask: 1 };
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await core.cdp(tabId, "Input.dispatchDragEvent", { type, x, y, data, modifiers: 0 });
    }
    return { method: "drag", detail: "sent dragEnter, dragOver and drop with the file" };
  } catch (e) {
    dragError = String((e && e.message) || e);
  }

  if (!bytesBase64) throw new Error(`the drag was refused (${dragError}) and no file bytes were given for the fallback`);
  const res = await core.cdp(tabId, "Runtime.evaluate", {
    expression: syntheticDropExpression(x, y, bytesBase64, filename, mimeType),
    returnByValue: true
  });
  const value = res && res.result ? res.result.value : undefined;
  if (typeof value !== "string" || !value.startsWith("ok")) {
    // `value` comes back from the page: one clean line of it at most.
    throw new Error(`the drag was refused (${dragError}) and the page drop failed (${typeof value === "string" && value ? cleanLine(value, 80) : "no result"})`);
  }
  return { method: "synthetic", detail: `the drag was refused (${dragError}); dispatched page drag events instead` };
}
