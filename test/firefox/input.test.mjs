// The Firefox page-side input (extension/firefox-input.js) does what the
// browser would do for a trusted event: Enter submits the form (it arrives
// with the text "\r", which is not text to type), and a triple click selects
// the field so typing replaces it. A press focuses what a real one would
// (inside shadow roots too, an editor's root, nothing when the page prevented
// it), and keys and text go to the element inside a shadow root that has
// focus. Runs the real file against small fake pages.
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

/** A page with one text field (value "old") inside a form; returns the handler and what happened. */
function page() {
  const seen = { events: [], submits: 0, selected: false };
  const form = {
    requestSubmit() {
      seen.submits++;
    }
  };
  const input = {
    tagName: "INPUT",
    type: "text",
    value: "old",
    selectionStart: 3,
    selectionEnd: 3,
    form,
    isContentEditable: false,
    hasAttribute: () => false,
    focus() {
      doc.activeElement = input;
    },
    select() {
      input.selectionStart = 0;
      input.selectionEnd = input.value.length;
      seen.selected = true;
    },
    setSelectionRange(a, b) {
      input.selectionStart = a;
      input.selectionEnd = b;
    },
    dispatchEvent(e) {
      seen.events.push(e.type);
      return !e.defaultPrevented;
    }
  };
  const body = { tagName: "BODY", dispatchEvent: () => true, hasAttribute: () => false };
  const doc = {
    activeElement: body,
    body,
    documentElement: body,
    elementFromPoint: () => input,
    addEventListener() {},
    execCommand() {},
    querySelectorAll: () => []
  };
  let listener = null;
  const sandbox = {
    document: doc,
    getComputedStyle: () => ({ overflowY: "visible" }),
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
  const send = (method, params) => {
    let out;
    listener({ __familiarFirefoxInput: true, method, params }, {}, (r) => (out = r));
    return out;
  };
  return { send, input, seen };
}

section("Enter (sent with the text \\r) submits the form instead of typing nothing");
{
  const { send, input, seen } = page();
  input.focus();
  send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  ok(seen.submits === 1, `the form was submitted (${seen.submits})`);
  ok(input.value === "old", "nothing was typed into the field");
}

section("a letter key still types");
{
  const { send, input } = page();
  input.focus();
  send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, text: "a" });
  ok(input.value === "olda", `typed at the caret (${input.value})`);
}

section("a triple click selects the field, so typing replaces it");
{
  const { send, input, seen } = page();
  for (let n = 1; n <= 3; n++) {
    send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5, button: "left", clickCount: n });
    send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 5, button: "left", clickCount: n });
  }
  ok(seen.selected, "the field's text is selected");
  send("Input.insertText", { text: "new" });
  ok(input.value === "new", `typing replaced the text (${input.value})`);
}

section("a maxlength stops typing at the limit, as a browser does");
{
  const { send, input, seen } = page();
  input.maxLength = 5;
  input.focus();
  send("Input.insertText", { text: "abcdefghij" });
  ok(input.value === "oldab", `only what fits went in (${input.value})`);
  const before = seen.events.length;
  send("Input.dispatchKeyEvent", { type: "keyDown", key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, text: "z" });
  ok(input.value === "oldab" && !seen.events.slice(before).includes("input"), `a full field takes nothing more and fires no input event (${input.value})`);
  input.value = "";
  input.selectionStart = input.selectionEnd = 0;
  input.maxLength = 3;
  send("Input.insertText", { text: "a\u{1F44D}b" });
  ok(input.value === "a\u{1F44D}", `never half a character (${JSON.stringify(input.value)})`);
  input.maxLength = -1;
  send("Input.insertText", { text: "xyz" });
  ok(input.value === "a\u{1F44D}xyz", "no limit (maxLength -1): everything goes in");
}

section("single and double clicks leave the selection alone");
{
  const { send, seen } = page();
  for (let n = 1; n <= 2; n++) {
    send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5, button: "left", clickCount: n });
    send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 5, button: "left", clickCount: n });
  }
  ok(!seen.selected, "nothing selected");
}

// A page whose focusable parts are given by the test; elements are plain
// objects with just what firefox-input.js reads.
function shadowPage() {
  const seen = { inserted: [], keys: [] };
  const node = (tag, extra = {}) => ({
    tagName: tag.toUpperCase(),
    parentElement: null,
    shadowRoot: null,
    isContentEditable: false,
    hasAttribute: () => false,
    getRootNode: () => doc,
    contains(other) {
      for (let n = other; n; n = n.parentElement) if (n === this) return true;
      return false;
    },
    focus() {
      doc.activeElement = this.inShadowOf || this;
      if (this.inShadowOf) this.inShadowOf.shadowRoot.activeElement = this;
    },
    blur() {
      doc.activeElement = body;
    },
    dispatchEvent(e) {
      if (e.type === "keydown") seen.keys.push(this.tagName);
      if (e.type === "mousedown" && this.preventMouseDown) e.defaultPrevented = true;
      return !e.defaultPrevented;
    },
    ...extra
  });
  const body = node("body");
  const field = node("textarea", { value: "", selectionStart: 0, selectionEnd: 0, setSelectionRange() {} });
  const host = node("my-composer");
  field.inShadowOf = host;
  host.shadowRoot = { activeElement: null, elementFromPoint: () => field };
  const editor = node("div", { isContentEditable: true });
  const para = node("p", { isContentEditable: true, parentElement: editor });
  const button = node("span", { parentElement: body });
  const doc = {
    activeElement: body,
    body,
    documentElement: body,
    at: host,
    elementFromPoint: () => doc.at,
    addEventListener() {},
    execCommand(cmd, _ui, value) {
      if (cmd === "insertText") seen.inserted.push(value);
      return true;
    },
    querySelectorAll: () => []
  };
  let listener = null;
  const sandbox = {
    document: doc,
    getComputedStyle: () => ({ overflowY: "visible" }),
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
  const send = (method, params) => {
    let out;
    listener({ __familiarFirefoxInput: true, method, params }, {}, (r) => (out = r));
    return out;
  };
  const press = (x = 5, y = 5) => {
    send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };
  return { send, press, doc, seen, field, host, editor, para, button, body };
}

section("a click on a field inside a shadow root focuses that field, and text goes into it");
{
  const { send, press, doc, field, host } = shadowPage();
  press();
  ok(doc.activeElement === host && host.shadowRoot.activeElement === field, "the field inside the shadow root has focus");
  send("Input.insertText", { text: "hello" });
  ok(field.value === "hello", `text went into the shadow field (${field.value})`);
}

section("keys go to the focused element inside the shadow root, not its host");
{
  const { send, press, seen } = shadowPage();
  press();
  send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowLeft", code: "ArrowLeft" });
  ok(seen.keys.at(-1) === "TEXTAREA", `keydown on ${seen.keys.at(-1)}`);
}

section("text and keys reach a field inside a closed shadow root (openOrClosedShadowRoot)");
{
  const { send, seen, doc, field, host } = shadowPage();
  // A closed root: the page sees no shadowRoot, an extension script sees it
  // through openOrClosedShadowRoot.
  const root = host.shadowRoot;
  host.shadowRoot = null;
  host.openOrClosedShadowRoot = root;
  root.activeElement = field;
  doc.activeElement = host;
  send("Input.insertText", { text: "closed" });
  ok(field.value === "closed", `text went into the field (${JSON.stringify(field.value)})`);
  send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowLeft", code: "ArrowLeft" });
  ok(seen.keys.at(-1) === "TEXTAREA", `keydown on ${seen.keys.at(-1)}`);
}

section("a click on a paragraph inside an editor focuses the editor root");
{
  const { press, doc, editor, para } = shadowPage();
  doc.at = para;
  press();
  ok(doc.activeElement === editor, "the contenteditable root has focus");
}

section("a mousedown the page prevented moves no focus");
{
  const { press, doc, para, body } = shadowPage();
  doc.at = para;
  para.preventMouseDown = true;
  press();
  ok(doc.activeElement === body, "the editor did not get focus");
}

section("a click on something that cannot take focus takes focus away from the field");
{
  const { press, doc, button, body, editor, para } = shadowPage();
  doc.at = para;
  press();
  ok(doc.activeElement === editor, "editor focused first");
  doc.at = button;
  press();
  ok(doc.activeElement === body, "then focus went back to the page body");
}

done();
process.exit(process.exitCode || 0);
