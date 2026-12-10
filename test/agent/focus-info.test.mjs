// What has focus, as the click and type results report it: the real
// extension/content.js against the small fake DOM. Follows shadow roots and
// readable frames, says when a frame cannot be looked into, and tells whether
// the element takes text.
import { ok, section, done } from "../_harness.mjs";
import { el, text, makeDocument, loadContentScript } from "./_fakedom.mjs";

function load(body, opts) {
  const doc = makeDocument(body, { title: "Focus", url: "https://page.test/" });
  return { doc, env: loadContentScript(doc, opts) };
}

section("focusInfo: what has focus, whether it takes text, and its length");
{
  const area = el("textarea", { id: "t", name: "title", "aria-label": "Title" }, [], { value: "abc" });
  const btn = el("button", { id: "go" }, [text("Go")]);
  const editor = el("div", { contenteditable: "true", role: "textbox", "aria-label": "Body" }, [text("hello")]);
  const host = el("my-editor", { id: "host" });
  const { env } = load(el("body", {}, [area, btn, editor, host]));
  let f = (await env.send({ type: "focusInfo" })).result;
  ok(f.known === true && f.none === true && f.editable === false, `nothing focused (${JSON.stringify(f)})`);
  area.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.editable === true && f.length === 3 && /^<textarea#t /.test(f.desc), `textarea (${JSON.stringify(f)})`);
  btn.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.editable === false && f.none === false && /^<button#go>/.test(f.desc), `button (${JSON.stringify(f)})`);
  editor.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.editable === true && f.length === 5 && /contenteditable/.test(f.desc), `editor (${JSON.stringify(f)})`);
  // Focus inside a shadow root: the element there, not its host.
  const inner = el("input", { id: "inner", "aria-label": "Inner" });
  host.shadowRoot = { activeElement: inner, querySelectorAll: () => [], querySelector: () => null };
  host.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.editable === true && /^<input#inner/.test(f.desc), `shadow root followed (${JSON.stringify(f)})`);
  // A frame the script cannot look into.
  const frame = el("iframe", { id: "f" });
  Object.defineProperty(frame, "contentDocument", { get: () => null });
  env.document.body.appendChild(frame);
  frame.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.known === false && /iframe/.test(f.desc), `cross-origin frame unknown (${JSON.stringify(f)})`);
}

section("a closed shadow root: followed where the browser lets an extension read it, else unknown");
{
  // A content script sees shadowRoot null for a closed root, and the
  // document's activeElement is the host.
  const inner = el("input", { id: "inner", "aria-label": "Inner" }, [], { value: "ab" });
  const host = el("x-field", { id: "h" });
  let { env } = load(el("body", {}, [host]));
  host.focus();
  let f = (await env.send({ type: "focusInfo" })).result;
  ok(f.known === false && /^<x-field#h> \(a closed shadow root/.test(f.desc), `unknown, not refused (${JSON.stringify(f)})`);
  let secrecy = (await env.send({ type: "fieldSecrecy" })).result;
  ok(secrecy.known === false && secrecy.secret === true, `treated like a frame for secrecy (${JSON.stringify(secrecy)})`);
  // Chromium: chrome.dom.openOrClosedShadowRoot opens it.
  const closedRoot = { activeElement: inner, querySelectorAll: () => [], querySelector: () => null };
  ({ env } = load(el("body", {}, [host]), { dom: { openOrClosedShadowRoot: (e) => (e === host ? closedRoot : null) } }));
  host.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.known === true && f.editable === true && f.length === 2 && /^<input#inner/.test(f.desc), `chrome.dom reads it (${JSON.stringify(f)})`);
  // Firefox: the element's own openOrClosedShadowRoot.
  ({ env } = load(el("body", {}, [host])));
  host.openOrClosedShadowRoot = closedRoot;
  host.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.known === true && f.editable === true && /^<input#inner/.test(f.desc), `openOrClosedShadowRoot reads it (${JSON.stringify(f)})`);
  // With a way to look and no root at all, a plain custom element is known.
  const plain = el("x-badge", { id: "b", tabindex: "0" });
  ({ env } = load(el("body", {}, [plain]), { dom: { openOrClosedShadowRoot: () => null } }));
  plain.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.known === true && f.editable === false, `no root, known (${JSON.stringify(f)})`);
}

section("the selection a field holds and how often it holds a text");
{
  const area = el("textarea", { id: "t" }, [], { value: "hello world" });
  area.selectionStart = 6;
  area.selectionEnd = 11;
  const { env } = load(el("body", {}, [area]));
  area.focus();
  let f = (await env.send({ type: "focusInfo", probe: "world" })).result;
  ok(f.selected === 5 && f.count === 1 && f.length === 11, `textarea selection and count (${JSON.stringify(f)})`);
  f = (await env.send({ type: "focusInfo", probe: "Hello\n\nWorld" })).result;
  ok(f.count === 0, `case matters (${JSON.stringify(f)})`);
  area.value = "Line one\nLine \u201ctwo\u201d";
  f = (await env.send({ type: "focusInfo", probe: 'Line one\n\nLine "two"' })).result;
  ok(f.count === 1, `white space and curly quotes set aside (${JSON.stringify(f)})`);
  f = (await env.send({ type: "focusInfo", probe: "\n" })).result;
  ok(f.count === null, `white space alone cannot be counted (${JSON.stringify(f)})`);
  f = (await env.send({ type: "focusInfo" })).result;
  ok(!("count" in f), "no probe, no count");
}

section("widgets that act on typed keys are flagged, still not taking text");
{
  const select = el("select", { id: "size" });
  const list = el("ul", { role: "listbox", tabindex: "0" });
  const btn = el("button", { id: "go" });
  const { env } = load(el("body", {}, [select, list, btn]));
  for (const [node, label] of [
    [select, "select"],
    [list, "listbox"]
  ]) {
    node.focus();
    const f = (await env.send({ type: "focusInfo" })).result;
    ok(f.editable === false && f.keys === true, `${label} takes keys (${JSON.stringify(f)})`);
  }
  btn.focus();
  const f = (await env.send({ type: "focusInfo" })).result;
  ok(!f.keys, `a button does not (${JSON.stringify(f)})`);
}

section("a widget with a text role takes text unless it says it is read-only");
{
  const box = el("div", { role: "combobox", tabindex: "0", "aria-label": "Pick" }, [text("ab")]);
  const ro = el("div", { role: "textbox", tabindex: "0", "aria-readonly": "true" });
  const { env } = load(el("body", {}, [box, ro]));
  box.focus();
  let f = (await env.send({ type: "focusInfo" })).result;
  ok(f.editable === true && f.length === 2, `combobox (${JSON.stringify(f)})`);
  ro.focus();
  f = (await env.send({ type: "focusInfo" })).result;
  ok(f.editable === false, `read-only textbox (${JSON.stringify(f)})`);
}

section("a readonly or disabled field does not take text");
{
  const ro = el("input", { id: "ro", readonly: "" });
  const { env } = load(el("body", {}, [ro]));
  ro.focus();
  const f = (await env.send({ type: "focusInfo" })).result;
  ok(f.editable === false && /readonly/.test(f.desc), `readonly (${JSON.stringify(f)})`);
}

done();
