// Input that checks itself, through the REAL worker against a simulated page
// (chrome mock, content script answered here): form_input reads the field
// back and says applied: false when it does not hold the value; a rich text
// editor gets the text through Input.insertText and, when that does not
// land, from the page. Clicks report what has focus afterwards; type refuses
// when nothing that takes text has focus, and says where its text went.
// insert_text puts text in without the clipboard; clipboard shortcuts say
// that they use the system clipboard.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";

// The simulated page. Plain fields answer setFormValue themselves; editors
// wait for the worker's insertion. `focused` is the ref that has focus.
// `focus` is what has focus as focusInfo describes it; for a field, `held` is
// its text, `selected` how many of its last characters are selected,
// `maxLength` how much it keeps. `typedLands: false` drops every insertion;
// `focusAfter` replaces the answer once text was sent.
const page = { fields: {}, focused: null, fills: 0, focus: null, typedLands: true, focusAfter: undefined, sentText: false };
const squeeze = (v) => String(v).replace(/\s+/g, "");
const focusAnswer = (m) => {
  if (page.sentText && page.focusAfter !== undefined) return page.focusAfter;
  const f = page.focus;
  if (!f) return null;
  const { held, maxLength, ...meta } = f;
  if (held === undefined) return { ...meta };
  const out = { ...meta, length: [...held].length, selected: f.selected === undefined ? 0 : f.selected };
  if (typeof m.probe === "string") {
    const needle = squeeze(m.probe);
    out.count = needle ? squeeze(held).split(needle).length - 1 : null;
  }
  return out;
};
const insertIntoFocus = (text) => {
  const f = page.focus;
  page.sentText = true;
  if (!f || !f.editable || f.held === undefined || !page.typedLands) return;
  const chars = [...f.held];
  const kept = chars.slice(0, chars.length - (f.selected || 0)).join("") + text;
  f.held = [...kept].slice(0, f.maxLength === undefined ? Infinity : f.maxLength).join("");
  f.selected = 0;
};
const focusOn = (focus) => {
  page.focus = focus;
  page.focusAfter = undefined;
  page.sentText = false;
};
// Compared the way content.js does: line by line, blank lines and runs of
// spaces set aside; lineBreaksDiffer when only the line breaks differ.
const lines = (v) =>
  String(v)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
const verdict = (f, value) => {
  const held = String(f.value);
  const [a, b] = [lines(held), lines(value)];
  const applied = a.join("\n") === b.join("\n");
  const runTogether = !applied && a.join(" ") === b.join(" ") ? { lineBreaksDiffer: true, linesSent: b.length, linesHeld: a.length } : {};
  return { success: applied, applied, kind: f.kind, value: held, length: held.length, expectedLength: String(value).length, ...runTogether, ...(f.before !== undefined ? { changed: held !== f.before } : {}) };
};

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }],
  groups: [{ id: 10, title: "Familiar" }],
  onTabMessage: (tabId, m) => {
    const f = page.fields[m.ref];
    if (m.type === "setFormValue") {
      if (!f) return { result: { error: `${m.ref} was not found on the page` } };
      if (f.kind === "editable") {
        f.before = f.value;
        page.focused = m.ref;
        return { result: { editable: true, selected: true, kind: "editable", beforeLength: f.value.length } };
      }
      f.value = f.accept ? f.accept(String(m.value)) : String(m.value);
      return { result: verdict(f, m.value) };
    }
    if (m.type === "readFieldValue") {
      if (f && f.later) f.value = f.later(f.value);
      return { result: verdict(f, m.value) };
    }
    if (m.type === "focusInfo") {
      const answer = focusAnswer(m);
      return answer ? { result: answer } : undefined;
    }
    if (m.type === "pointInfo") return { result: { hit: { tag: "div", attrs: {}, cls: "", text: "", ref: null }, viewport: [1000, 600] } };
    if (m.type === "fieldSecrecy") return { result: { secret: false, known: true } };
    if (m.type === "fillEditable") {
      page.fills++;
      if (f.pageFill) f.value = String(m.value);
      return { result: { ...verdict(f, m.value), method: f.pageFill ? "execCommand" : "none" } };
    }
    return undefined;
  },
  cdp: (tabId, method, params) => {
    if (method === "Input.insertText") {
      const f = page.fields[page.focused];
      if (f && f.cdpInsert) f.value = params.text;
      insertIntoFocus(params.text);
    }
    if (method === "Runtime.evaluate") return { result: { type: "string", value: "[1000,600,1,0,0]" } };
    return {};
  }
});
const text = (r) => (r && r.content ? r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : JSON.stringify(r));
const inserts = () => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === "Input.insertText").map((c) => c.args[2].text);
const fill = (ref, value) => w.request("form_input", { tabId: 1, ref, value });

section("a plain field that keeps the value is confirmed");
page.fields.ref_1 = { kind: "input", value: "" };
let r = await fill("ref_1", "Title text");
ok(/^Set ref_1 to "Title text", and reading the field back confirms it \(applied: true\)/.test(text(r)), text(r));

section("a field that drops the value at once is an error with what it holds");
page.fields.ref_2 = { kind: "input", value: "", accept: () => "" };
r = await fill("ref_2", "abc");
ok(/^Error: form_input did not take effect on ref_2 \(applied: false\): it is empty/.test(text(r)) && /"applied":false/.test(text(r)), text(r));

section("a field the page resets a moment later is caught by the second look");
page.fields.ref_3 = { kind: "input", value: "", later: () => "" };
r = await fill("ref_3", "abc");
ok(/^Error: .*applied: false.*changed it back/.test(text(r)), text(r));

section("a rich text editor: the text goes in through Input.insertText, then is read back");
page.fields.ref_4 = { kind: "editable", value: "", cdpInsert: true };
w.chrome._reset();
page.fills = 0;
r = await fill("ref_4", "A long post body");
ok(inserts().length === 1 && inserts()[0] === "A long post body", `one insertion with the whole text (${JSON.stringify(inserts())})`);
ok(/applied: true/.test(text(r)) && /"method":"Input.insertText"/.test(text(r)) && page.fills === 0, text(r));

section("an editor that ignores the insertion gets the page's own insertion");
page.fields.ref_5 = { kind: "editable", value: "", cdpInsert: false, pageFill: true };
page.fills = 0;
r = await fill("ref_5", "Hello");
ok(page.fills === 1 && /applied: true/.test(text(r)) && /page execCommand/.test(text(r)), text(r));

section("an editor that keeps nothing at all: applied false, never success");
page.fields.ref_6 = { kind: "editable", value: "", cdpInsert: false, pageFill: false };
r = await fill("ref_6", "x".repeat(3003));
ok(/^Error: form_input did not take effect on ref_6 \(applied: false\): it is empty/.test(text(r)), text(r).slice(0, 200));
ok(/rich text editor/.test(text(r)) && /insert_text/.test(text(r)) && !/success":true/.test(text(r)), "says what to do instead, and claims nothing");

section("no answer from the page is not a success either");
r = await fill("ref_404", "x");
ok(/^Error: /.test(text(r)), text(r));

section("a click reports what has focus afterwards");
const click = () => w.request("computer", { tabId: 1, action: "left_click", coordinate: [200, 291] });
page.focus = { known: true, none: false, editable: true, desc: '<div role="textbox" contenteditable>', length: 0 };
r = await click();
ok(/^Clicked at \(200, 291\)/.test(text(r)) && /\nFocus: <div role="textbox" contenteditable>, which takes text\.(\n|$)/.test(text(r)), text(r));
page.focus = { known: true, none: true, editable: false, desc: "" };
r = await click();
ok(/Focus: nothing on the page has focus/.test(text(r)), text(r));
page.focus = { known: true, none: false, editable: false, desc: "<p>" };
r = await click();
ok(/Focus: <p>, which does not take text\./.test(text(r)), text(r));
page.focus = { known: false, none: false, editable: false, desc: "<iframe#x> (a frame Familiar cannot look into)" };
r = await click();
ok(/Focus: inside <iframe#x>.*cannot be told/.test(text(r)), text(r));
page.focus = null;
r = await click();
ok(!/Focus/.test(text(r)), `no line when the page cannot be asked (${text(r)})`);
page.focus = { known: true, none: true, editable: false, desc: "" };
r = await w.request("computer", { tabId: 1, action: "right_click", coordinate: [5, 5] });
ok(!/Focus/.test(text(r)), "a right click does not report focus");

section("type refuses when nothing that takes text has focus, and sends nothing");
const typeIt = (t) => w.request("computer", { tabId: 1, action: "type", text: t });
const insertIt = (t) => w.request("computer", { tabId: 1, action: "insert_text", text: t });
const keyEvents = () => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && /^Input\./.test(c.args[1]));
w.chrome._reset();
focusOn({ known: true, none: true, editable: false, desc: "" });
r = await typeIt("hello");
ok(/^Error: nothing was entered: nothing on the page has focus\. Click the field first/.test(text(r)) && keyEvents().length === 0, text(r));
focusOn({ known: true, none: false, editable: false, desc: "<button#go>" });
r = await typeIt("hello");
ok(/^Error: nothing was entered: the focused element is <button#go>, which does not take text/.test(text(r)) && /key action/.test(text(r)), text(r));

section("type says where its text went once the field holds it");
focusOn({ known: true, none: false, editable: true, desc: "<textarea#title>", held: "" });
r = await typeIt("Hi");
ok(/^Typed "Hi" into <textarea#title>$/.test(text(r)), text(r));

section("type into a field that did not change is an error, applied: false");
focusOn({ known: true, none: false, editable: true, desc: "<textarea#title>", held: "abcd" });
page.typedLands = false;
r = await typeIt("Hi");
ok(/^Error: the text did not land \(applied: false\): typed 2 characters into <textarea#title>, and the field still holds 4 characters/.test(text(r)), text(r));
ok(!/^Typed/.test(text(r)), "does not open as if it typed");
page.typedLands = true;

section("type into a frame it cannot look into still types, and says it is not verified");
focusOn({ known: false, none: false, editable: false, desc: "<iframe#doc> (a frame Familiar cannot look into)" });
w.chrome._reset();
r = await typeIt("Hi");
ok(/^Sent the keys for "Hi" into <iframe#doc>.*; not verified: /.test(text(r)) && keyEvents().length > 0, text(r));

section("type into a closed shadow root it cannot see into still types (no refusal)");
focusOn({ known: false, none: false, editable: false, desc: "<x-field#h> (a closed shadow root Familiar cannot look into)" });
w.chrome._reset();
r = await typeIt("Hi");
ok(!/^Error/.test(text(r)) && /not verified/.test(text(r)) && keyEvents().length > 0, text(r));

section("type reaches widgets that act on typed keys; insert_text still refuses them");
focusOn({ known: true, none: false, editable: false, keys: true, desc: "<select#size>" });
w.chrome._reset();
r = await typeIt("la");
ok(/^Typed "la" to <select#size>\. It holds no text/.test(text(r)) && keyEvents().length > 0, text(r));
focusOn({ known: true, none: false, editable: false, keys: true, desc: '<ul role="listbox">' });
r = await typeIt("b");
ok(/^Typed "b" to <ul role="listbox">/.test(text(r)), text(r));
w.chrome._reset();
r = await insertIt("la");
ok(/^Error: nothing was entered: the focused element is <select#size>|^Error: nothing was entered: the focused element is <ul/.test(text(r)) && /type works on it/.test(text(r)) && keyEvents().length === 0, text(r));

section("insert_text: one insertion of the whole text, no clipboard, no key events, confirmed");
focusOn({ known: true, none: false, editable: true, desc: '<div role="textbox" contenteditable>', held: "" });
w.chrome._reset();
const long = "First paragraph.\n\nSecond one, with emoji \u{1F600} and more.";
r = await insertIt(long);
const sent = keyEvents();
ok(sent.length === 1 && sent[0].args[1] === "Input.insertText" && sent[0].args[2].text === long, `one Input.insertText (${sent.map((c) => c.args[1]).join(", ")})`);
ok(text(r) === `Inserted ${[...long].length} characters into <div role="textbox" contenteditable>, without the system clipboard.`, text(r));

section("insert_text refuses when nothing that takes text has focus");
focusOn({ known: true, none: false, editable: false, desc: "<button#go>" });
w.chrome._reset();
r = await insertIt("x");
ok(/^Error: nothing was entered: the focused element is <button#go>/.test(text(r)) && /insert_text again/.test(text(r)) && keyEvents().length === 0, text(r));
r = await w.request("computer", { tabId: 1, action: "insert_text" });
ok(/is required for the insert_text action/.test(text(r)), text(r));

section("insert_text into a field that did not change is an error, applied: false");
focusOn({ known: true, none: false, editable: true, desc: "<textarea#t>", held: "ab" });
page.typedLands = false;
r = await insertIt("abc");
ok(/^Error: the text did not land \(applied: false\): inserted 3 characters into <textarea#t>, and the field still holds 2 characters/.test(text(r)), text(r));
ok(!/^Inserted/.test(text(r)), "does not open with Inserted");
page.typedLands = true;

section("insert_text into a field that kept only part is an error with the counts");
focusOn({ known: true, none: false, editable: true, desc: "<textarea#body>", held: "", maxLength: 300 });
r = await insertIt("x".repeat(3003));
ok(
  /^Error: only part of the text landed \(applied: false\): inserted 3003 characters into <textarea#body>; the field went from 0 to 300 characters, where all of it would make 3003/.test(text(r)),
  text(r)
);

section("insert_text over a selection of the same length is confirmed");
focusOn({ known: true, none: false, editable: true, desc: "<input#q>", held: "abc", selected: 3 });
r = await insertIt("xyz");
ok(text(r) === "Inserted 3 characters into <input#q>, without the system clipboard.", text(r));

section("insert_text over a selection of the same text is confirmed, a no-op on the same text is not");
focusOn({ known: true, none: false, editable: true, desc: "<input#q>", held: "abc", selected: 3 });
r = await insertIt("abc");
ok(/^Inserted 3 characters/.test(text(r)), text(r));
focusOn({ known: true, none: false, editable: true, desc: "<input#q>", held: "abc abc" });
page.typedLands = false;
r = await insertIt("abc");
ok(/^Error: the text did not land/.test(text(r)), text(r));
page.typedLands = true;

section("insert_text adds to what a field holds: the field already holding the text is no proof");
focusOn({ known: true, none: false, editable: true, desc: "<textarea#t>", held: "hello " });
r = await insertIt("hello");
ok(/^Inserted 5 characters into <textarea#t>/.test(text(r)), text(r));

section("insert_text says not verified when focus cannot be read before or after");
focusOn({ known: false, none: false, editable: false, desc: "<iframe#doc> (a frame Familiar cannot look into)" });
r = await insertIt("abc");
ok(/^Sent 3 characters into <iframe#doc>.*without the system clipboard; not verified: Familiar cannot look inside what has focus/.test(text(r)), text(r));
focusOn({ known: true, none: false, editable: true, desc: "<textarea#t>", held: "" });
page.focusAfter = null;
r = await insertIt("abc");
ok(/^Sent 3 characters into <textarea#t>, without the system clipboard; not verified: the page did not answer afterwards/.test(text(r)), text(r));
focusOn(null);
r = await insertIt("abc");
ok(/^Sent 3 characters, without the system clipboard; not verified: the page did not say what had focus/.test(text(r)), text(r));
focusOn({ known: true, none: false, editable: true, desc: "<textarea#t>", held: "" });
page.focusAfter = { known: true, none: false, editable: false, desc: "<button#send>" };
r = await insertIt("abc");
ok(/^Sent 3 characters into <textarea#t>.*not verified: focus is now on <button#send>/.test(text(r)), text(r));

section("insert_text: a field that grew by the right amount but reads differently gets a note, not a claim");
focusOn({ known: true, none: false, editable: true, desc: "<div contenteditable>", held: "" });
page.focusAfter = { known: true, none: false, editable: true, desc: "<div contenteditable>", length: 3, selected: 0, count: 0 };
r = await insertIt("abc");
ok(/^Inserted 3 characters .*\. Note: the field grew from 0 to 3 characters, but does not hold the text exactly as sent/.test(text(r)), text(r));

section("form_input: words kept but paragraphs run together is applied: false, saying so");
page.fields.ref_9 = { kind: "input", value: "", accept: (v) => v.replace(/\s+/g, " ") };
r = await fill("ref_9", "Para one.\n\nPara two.");
ok(/^Error: form_input did not take effect on ref_9 \(applied: false\): it holds the words sent, but in 1 line\(s\) where 2 were sent/.test(text(r)), text(r));
focusOn(null);

section("clipboard shortcuts say they use the system clipboard");
const key = (k) => w.request("computer", { tabId: 1, action: "key", text: k });
r = await key("cmd+v");
ok(/^Pressed 1 key: cmd\+v/.test(text(r)) && /system clipboard holds/.test(text(r)) && /insert_text/.test(text(r)), text(r));
r = await key("ctrl+shift+v");
ok(/system clipboard holds/.test(text(r)), text(r));
r = await key("ctrl+c");
ok(/copy and cut write to the system clipboard/.test(text(r)) && !/holds/.test(text(r)), text(r));
r = await key("cmd+a Backspace v");
ok(!/clipboard/.test(text(r)), `no note without a clipboard shortcut (${text(r)})`);

done();
process.exit(process.exitCode || 0);
