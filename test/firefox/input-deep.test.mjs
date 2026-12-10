// The Firefox page-side input (extension/firefox-input.js) sends a click to
// the element a real click would reach: inside shadow trees (closed ones too,
// through openOrClosedShadowRoot) and same-origin frames, not to the shadow
// host or the <iframe> that document.elementFromPoint stops at. The pressed
// element (or the focusable element around it) gets the focus, and typing
// then goes to the field inside the shadow tree. Runs the real file in a vm
// against a small fake page.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";

const SRC = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "extension", "firefox-input.js"),
  "utf-8"
);

class FakeEvent {
  constructor(type, init = {}) {
    Object.assign(this, init);
    this.type = type;
    this.defaultPrevented = false;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
}

/** A fake element that records the events it gets. */
function node(tagName, log, extra = {}) {
  const n = {
    nodeType: 1,
    tagName,
    parentNode: null,
    isContentEditable: false,
    attrs: {},
    hasAttribute(a) {
      return Object.hasOwn(n.attrs, a);
    },
    dispatchEvent(e) {
      (log[n.name] = log[n.name] || []).push({ type: e.type, x: e.clientX, y: e.clientY });
      return !e.defaultPrevented;
    },
    ...extra
  };
  return n;
}

function load(doc) {
  let listener = null;
  const sandbox = {
    document: doc,
    getComputedStyle: () => ({ overflowY: "visible", paddingLeft: "0px", paddingTop: "0px" }),
    chrome: { runtime: { onMessage: { addListener: (fn) => (listener = fn) }, sendMessage() {} } },
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    WheelEvent: FakeEvent,
    InputEvent: FakeEvent,
    Event: FakeEvent,
    DragEvent: FakeEvent,
    HTMLInputElement: function () {},
    HTMLTextAreaElement: function () {}
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return (method, params) => {
    let out;
    listener({ __familiarFirefoxInput: true, method, params }, {}, (r) => (out = r));
    return out;
  };
}

function click(send, x, y) {
  send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

const types = (list) => (list || []).map((e) => e.type).join(",");

/** A page whose body holds one custom element with a closed shadow root. */
function shadowPage(innerTag) {
  const log = {};
  const body = node("BODY", log, { name: "body" });
  const doc = { body, documentElement: body, addEventListener() {}, execCommand() {}, querySelectorAll: () => [] };
  const root = { nodeType: 11, activeElement: null };
  // Closed: shadowRoot is null, only the extension-only property sees it.
  const host = node("X-POST-BUTTON", log, { name: "host", shadowRoot: null, openOrClosedShadowRoot: root, parentNode: body });
  root.host = host;
  const inner = node(innerTag, log, {
    name: "inner",
    parentNode: root,
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    type: "text",
    focus() {
      root.activeElement = inner;
      doc.activeElement = host; // the document sees the host, as a browser reports it
    },
    setSelectionRange(a, b) {
      inner.selectionStart = a;
      inner.selectionEnd = b;
    }
  });
  const label = node("SPAN", log, { name: "label", parentNode: inner });
  root.elementFromPoint = () => label;
  doc.elementFromPoint = () => host;
  doc.activeElement = body;
  return { log, doc, root, host, inner };
}

section("a click on a button inside a closed shadow root reaches the button, not the host");
{
  const { log, doc, root, inner } = shadowPage("BUTTON");
  const send = load(doc);
  click(send, 40, 20);
  ok(types(log.label) === "pointerdown,mousedown,pointerup,mouseup,click", `the innermost element got the click (${types(log.label)})`);
  ok(!log.host, `the host got nothing of its own (${types(log.host)})`);
  ok(root.activeElement === inner, "the button around the pressed text took the focus");
}

section("typing after a click goes into a field inside a closed shadow root");
{
  const { doc, inner } = shadowPage("INPUT");
  const send = load(doc);
  click(send, 40, 20);
  send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, text: "a" });
  send("Input.insertText", { text: "bc" });
  ok(inner.value === "abc", `typed into the inner field (${JSON.stringify(inner.value)})`);
}

section("a click on a same-origin frame reaches the element inside it, at the frame's own point");
{
  const log = {};
  const frameBody = node("BODY", log, { name: "frameBody" });
  const frameDoc = { body: frameBody, documentElement: frameBody, activeElement: frameBody, defaultView: null };
  const btn = node("BUTTON", log, {
    name: "frameButton",
    parentNode: frameBody,
    ownerDocument: frameDoc,
    focus() {
      frameDoc.activeElement = btn;
    }
  });
  let asked = null;
  frameDoc.elementFromPoint = (x, y) => {
    asked = [x, y];
    return btn;
  };
  const body = node("BODY", log, { name: "body" });
  const iframe = node("IFRAME", log, {
    name: "iframe",
    parentNode: body,
    contentDocument: frameDoc,
    clientLeft: 2,
    clientTop: 2,
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 300 })
  });
  const doc = { body, documentElement: body, activeElement: body, addEventListener() {}, execCommand() {}, querySelectorAll: () => [], elementFromPoint: () => iframe };
  const send = load(doc);
  click(send, 150, 80);
  ok(types(log.frameButton) === "pointerdown,mousedown,pointerup,mouseup,click", `the button in the frame got the click (${types(log.frameButton)})`);
  ok(!log.iframe, "the <iframe> element got nothing");
  ok(asked && asked[0] === 48 && asked[1] === 28, `the frame was asked at its own point (${asked})`);
  ok(log.frameButton[4].x === 48 && log.frameButton[4].y === 28, "the event carries the frame's coordinates");
  ok(frameDoc.activeElement === btn, "the button in the frame took the focus");
}

section("a press on empty space outside a frame takes the focus out of the frame too");
{
  const log = {};
  const frameBody = node("BODY", log, { name: "frameBody" });
  const frameDoc = { body: frameBody, documentElement: frameBody, activeElement: frameBody, defaultView: null };
  const field = node("INPUT", log, {
    name: "frameField",
    parentNode: frameBody,
    ownerDocument: frameDoc,
    blur() {
      if (frameDoc.activeElement === field) frameDoc.activeElement = frameBody;
    }
  });
  frameDoc.activeElement = field;
  const body = node("BODY", log, { name: "body" });
  const doc = { body, documentElement: body, addEventListener() {}, execCommand() {}, querySelectorAll: () => [] };
  const iframe = node("IFRAME", log, {
    name: "iframe",
    parentNode: body,
    ownerDocument: doc,
    contentDocument: frameDoc,
    blur() {
      if (doc.activeElement === iframe) doc.activeElement = body;
    },
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 300 })
  });
  body.ownerDocument = doc;
  doc.activeElement = iframe;
  doc.elementFromPoint = () => body;
  const send = load(doc);
  click(send, 600, 500);
  ok(frameDoc.activeElement === frameBody, "the field in the frame lost the focus");
  ok(doc.activeElement === body, `the page's body has it, not the <iframe> (${doc.activeElement && doc.activeElement.tagName})`);
}

done();
process.exit(process.exitCode || 0);
