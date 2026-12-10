// form_input never claims a value it did not leave behind: the real
// extension/content.js sets the value, reads it back and says applied: false
// with what it read when the two differ. Rich text editors (contenteditable)
// are prepared for the worker's text insertion (focus, everything selected)
// and checked afterwards.
import { ok, section, done } from "../_harness.mjs";
import { el, text, makeDocument, loadContentScript } from "./_fakedom.mjs";

function load(body, opts = {}) {
  const doc = makeDocument(body, { title: "Form", url: "https://page.test/" });
  Object.assign(doc, opts);
  const env = loadContentScript(doc);
  const refOf = async (pattern) => {
    const tree = await env.send({ type: "generateAccessibilityTree", options: { filter: "all" } });
    return (tree.result.match(pattern) || [])[1];
  };
  return { doc, env, refOf };
}

section("a plain text field: set, read back, applied");
{
  const input = el("input", { id: "title", "aria-label": "Title" });
  const { env, refOf } = load(el("body", {}, [input]));
  const ref = await refOf(/textbox "Title" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "setFormValue", ref, value: "Hello there" })).result;
  ok(r.applied === true && r.success === true && r.value === "Hello there", `applied with the value read back (${JSON.stringify(r)})`);
}

section("a field whose page throws the value away reports applied: false and what it holds");
{
  const input = el("input", { id: "title", "aria-label": "Title" });
  // A controlled field that refuses anything but digits, as a framework would.
  input.addEventListener("input", () => {
    if (!/^\d*$/.test(input.value)) input.value = "";
  });
  const { env, refOf } = load(el("body", {}, [input]));
  const ref = await refOf(/textbox "Title" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "setFormValue", ref, value: "abc" })).result;
  ok(r.applied === false && r.success === false && r.value === "" && r.expectedLength === 3, `not applied, reads back "" (${JSON.stringify(r)})`);
}

section("whitespace and line endings the browser normalizes still count as applied");
{
  const area = el("textarea", { id: "body", "aria-label": "Body" });
  area.addEventListener("input", () => {
    area.value = area.value.replace(/\r\n/g, "\n");
  });
  const { env, refOf } = load(el("body", {}, [area]));
  const ref = await refOf(/textbox "Body" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "setFormValue", ref, value: "one\r\ntwo " })).result;
  ok(r.applied === true, `normalized text matches (${JSON.stringify(r)})`);
}

section("a password field never has its value echoed");
{
  const pw = el("input", { id: "pw", type: "password", "aria-label": "Password" });
  const { env, refOf } = load(el("body", {}, [pw]));
  const ref = await refOf(/textbox "Password" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "setFormValue", ref, value: "hunter2" })).result;
  ok(r.applied === true && !("value" in r) && r.length === 7 && r.secret === true, `length only (${JSON.stringify(r)})`);
}

section("a select reads back the option it chose; a checkbox its state");
{
  const sel = el("select", { id: "s", "aria-label": "Size" }, [el("option", { value: "s" }, [text("Small")]), el("option", { value: "l" }, [text("Large")])]);
  const box = el("input", { id: "c", type: "checkbox", "aria-label": "Agree" });
  const { env, refOf } = load(el("body", {}, [sel, box]));
  const sref = await refOf(/combobox "Size" \[(ref_\d+)\]/);
  const s = (await env.send({ type: "setFormValue", ref: sref, value: "Large" })).result;
  ok(s.applied === true && s.value === "l", `select by visible text (${JSON.stringify(s)})`);
  const cref = await refOf(/checkbox "Agree" \[(ref_\d+)\]/);
  const c = (await env.send({ type: "setFormValue", ref: cref, value: true })).result;
  ok(c.applied === true && c.checked === true, `checkbox checked (${JSON.stringify(c)})`);
  // A checkbox whose click handler undoes the click.
  box.click = () => {};
  const c2 = (await env.send({ type: "setFormValue", ref: cref, value: false })).result;
  ok(c2.applied === false && c2.checked === true, `a click the page ignored is reported (${JSON.stringify(c2)})`);
}

section("an element with no value and nothing editable inside is refused, not faked");
{
  const p = el("div", { id: "plain", role: "group", "aria-label": "Plain box" }, [text("Just text")]);
  const { env, refOf } = load(el("body", {}, [p]));
  const ref = await refOf(/group "Plain box" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "setFormValue", ref, value: "x" })).result;
  ok(typeof r.error === "string" && /neither a form control nor editable/.test(r.error), `error (${JSON.stringify(r)})`);
  ok(!("value" in p) || p.value === "", "no expando value property was left on the element");
}

section("contenteditable: the editor root is focused and selected for the worker to insert into");
{
  const para = el("p", {}, [text("old text")]);
  const editor = el("div", { contenteditable: "true", role: "textbox", "aria-label": "Post body" }, [para]);
  const hidden = el("input", { type: "hidden", name: "body" });
  const wrap = el("div", { id: "composer", role: "group", "aria-label": "Composer" }, [hidden, editor]);
  const { doc, env, refOf } = load(el("body", {}, [wrap]));
  // The ref is on the wrapper: the hidden input inside must not be the target.
  const ref = await refOf(/group "Composer" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "setFormValue", ref, value: "New post" })).result;
  ok(r.editable === true && r.applied === undefined && !r.success, `handed to the worker, not claimed (${JSON.stringify(r)})`);
  ok(env.document.activeElement === editor, "the editor root has focus");
  ok(doc.selection.rangeCount === 1 && doc.selection.getRangeAt(0).node === editor, "its whole content is selected");
  ok(hidden.value === "", "the hidden input was left alone");

  // Nothing was inserted yet: the read back says so.
  const before = (await env.send({ type: "readFieldValue", ref, value: "New post" })).result;
  ok(before.applied === false && before.value === "old text" && before.changed === false, `read back before insertion (${JSON.stringify(before)})`);
  // The worker's insertion lands (stand-in: the editor's text changes).
  editor.textContent = "New post";
  const after = (await env.send({ type: "readFieldValue", ref, value: "New post" })).result;
  ok(after.applied === true && after.kind === "editable", `read back after insertion (${JSON.stringify(after)})`);
}

section("an editor that runs the paragraphs of a post together is not applied");
{
  const editor = el("div", { contenteditable: "true", role: "textbox", "aria-label": "Post body" }, [text("")]);
  const { env, refOf } = load(el("body", {}, [editor]));
  const ref = await refOf(/textbox "Post body" \[(ref_\d+)\]/);
  const post = "Para one.\n\nPara two.\n\n- item";
  editor.textContent = "Para one. Para two. - item";
  let r = (await env.send({ type: "readFieldValue", ref, value: post })).result;
  ok(r.applied === false && r.lineBreaksDiffer === true && r.linesSent === 3 && r.linesHeld === 1, `paragraphs lost (${JSON.stringify(r)})`);
  // One line break where the post had a blank line, a non-breaking space and
  // a zero-width mark: what editors do on their own, still applied.
  editor.textContent = "Para\u00a0one.\u200b\nPara two.\r\n- item ";
  r = (await env.send({ type: "readFieldValue", ref, value: post })).result;
  ok(r.applied === true && !r.lineBreaksDiffer, `same lines, applied (${JSON.stringify(r)})`);
  // Different words are a plain mismatch, not a line break note.
  editor.textContent = "Para one.";
  r = (await env.send({ type: "readFieldValue", ref, value: post })).result;
  ok(r.applied === false && !r.lineBreaksDiffer, `part of the post (${JSON.stringify(r)})`);
}

section("a ref on a paragraph inside an editor targets the editor root");
{
  const para = el("p", { role: "paragraph", "aria-label": "First line" }, [text("x")]);
  const editor = el("div", { contenteditable: "true", "aria-label": "Body" }, [para]);
  const { env, refOf } = load(el("body", {}, [editor]));
  const ref = await refOf(/paragraph "First line" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "setFormValue", ref, value: "y" })).result;
  ok(r.editable === true && env.document.activeElement === editor, `editor root focused (${JSON.stringify(r)})`);
}

section("fillEditable (fallback in the page): execCommand insertText, then verify");
{
  const editor = el("div", { contenteditable: "true", role: "textbox", "aria-label": "Body" }, [text("old")]);
  const commands = [];
  const { env, refOf } = load(el("body", {}, [editor]), {
    execCommand(command, value) {
      commands.push(command);
      if (command === "insertText") editor.textContent = value;
      return true;
    }
  });
  const ref = await refOf(/textbox "Body" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "fillEditable", ref, value: "Line one\nLine two" })).result;
  ok(commands.includes("insertText") && r.applied === true && r.method === "execCommand", `inserted and confirmed (${JSON.stringify(r)})`);
}

section("fillEditable: an editor that keeps nothing is reported, with what it holds");
{
  const editor = el("div", { contenteditable: "true", role: "textbox", "aria-label": "Body" }, [text("")]);
  let beforeInputs = 0;
  editor.addEventListener("beforeinput", () => beforeInputs++);
  const { env, refOf } = load(el("body", {}, [editor]), { execCommand: () => false });
  const ref = await refOf(/textbox "Body" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "fillEditable", ref, value: "Hello" })).result;
  ok(r.applied === false && r.value === "" && r.length === 0 && r.expectedLength === 5, `applied: false (${JSON.stringify(r)})`);
  ok(beforeInputs === 1, "a beforeinput event was offered to the editor once");
}

section("fillEditable: an editor that takes text from beforeinput (Lexical, Slate) gets it once");
{
  const editor = el("div", { contenteditable: "true", role: "textbox", "aria-label": "Body" }, [text("")]);
  editor.addEventListener("beforeinput", (e) => {
    e.preventDefault();
    editor.textContent = e.data;
  });
  const { env, refOf } = load(el("body", {}, [editor]), { execCommand: () => false });
  const ref = await refOf(/textbox "Body" \[(ref_\d+)\]/);
  const r = (await env.send({ type: "fillEditable", ref, value: "Hello" })).result;
  ok(r.applied === true && r.method === "beforeinput", `applied through beforeinput (${JSON.stringify(r)})`);
}

done();
