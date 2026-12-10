// The real extension/content.js against a small fake DOM: every core
// message still answers with the same shape, scrollToRef now works, and the
// extended familiar* messages do what the agent package needs.
import { ok, section, done } from "../_harness.mjs";
import { el, text, makeDocument, loadContentScript } from "./_fakedom.mjs";

function page() {
  const loginBtn = el("button", { id: "login" }, [el("span", {}, [text("Log in")])]);
  const body = el("body", {}, [
    el("nav", {}, [el("a", { href: "/home" }, [text("Home")]), el("a", { href: "/help" }, [text("Help")])]),
    el("main", {}, [
      el("h1", {}, [text("Welcome back")]),
      el("form", { id: "f" }, [
        el("input", { id: "email", placeholder: "Email address" }),
        el("input", { id: "pw", type: "password", placeholder: "Password" }),
        el("div", { class: "wrap" }, [loginBtn])
      ]),
      el("div", { role: "button", "aria-label": "Open menu" }),
      el("div", { contenteditable: "true", "aria-label": "Notes" }, []),
      el("div", { class: "card" }, [text("Clickable card")], { style: { cursor: "pointer" } }),
      el("div", { "aria-hidden": "true" }, [el("button", {}, [text("Ghost")])]),
      el("p", {}, [text("Visible paragraph.")]),
      el("p", {}, [text("Hidden by display.")], { style: { display: "none" } }),
      el("p", {}, [text("Faded out.")], { style: { opacity: "0" } }),
      el("p", { "aria-hidden": "true" }, [text("Aria hidden.")]),
      el("p", {}, [text("Invisible.")], { style: { visibility: "hidden" } }),
      el("span", { class: "sr-only" }, [text("Screen reader text.")], { rect: { x: 0, y: 0, width: 1, height: 1 } }),
      el("a", { href: "/far" }, [text("Far away link")], { rect: { x: 10, y: 5000, width: 80, height: 20 } })
    ])
  ]);
  const zero = text("Zero size.");
  zero.rect = { width: 0, height: 0 };
  body.childNodes[1].appendChild(el("p", {}, [zero]));
  const doc = makeDocument(body, { title: "Sign in", url: "https://page.test/login" });
  return { doc, env: loadContentScript(doc), loginBtn, body };
}

section("core messages keep their response shapes");
{
  const { env } = page();
  const tree = await env.send({ type: "generateAccessibilityTree", options: {} });
  ok(typeof tree.result === "string" && /link "Home" \[ref_\d+\] href="https:\/\/page\.test\/home"/.test(tree.result), "generateAccessibilityTree -> { result: string } in the read_page line format");
  const txt = await env.send({ type: "getPageText" });
  const parsed = JSON.parse(txt.result);
  ok(parsed.title === "Sign in" && parsed.sourceTag === "main" && typeof parsed.text === "string" && parsed.url === "https://page.test/login", "getPageText -> { result: JSON {title,url,sourceTag,text} }");
  const found = await env.send({ type: "findElements", query: "home" });
  const f0 = found.result[0];
  ok(Array.isArray(found.result) && f0 && typeof f0.ref === "string" && Array.isArray(f0.coordinates) && "offViewport" in f0 && "role" in f0 && "name" in f0, "findElements -> { result: [{ref, role, name, coordinates, offViewport}] }");
  const emailRef = (tree.result.match(/textbox "Email address" \[(ref_\d+)\]/) || [])[1];
  const set = await env.send({ type: "setFormValue", ref: emailRef, value: "a@b.test" });
  ok(set.result && set.result.success === true && set.result.value === "a@b.test", "setFormValue -> { result: { success, value } }");
  const bad = await env.send({ type: "setFormValue", ref: "ref_9999", value: "x" });
  ok(bad.result && typeof bad.result.error === "string", "setFormValue on a missing ref -> { result: { error } }");
  const point = await env.send({ type: "pointInfo", x: 5, y: 5 });
  ok(point.result && "hit" in point.result && Array.isArray(point.result.viewport), "pointInfo -> { result: { hit, ..., viewport } }");
  const coords = await env.send({ type: "getRefCoordinates", ref: emailRef });
  ok(coords.result && "x" in coords.result && "reachable" in coords.result && "covering" in coords.result && "scrolledFrom" in coords.result, "getRefCoordinates -> { result: { x, y, reachable, covering, scrolledFrom } }");
  const mark = await env.send({ type: "tagUploadTarget", ref: emailRef });
  ok(mark.ok === true && mark.isFileInput === false && mark.tag === "input", "tagUploadTarget -> { ok, isFileInput, tag }");
  const unmark = await env.send({ type: "unmarkElementForUpload" });
  ok(unmark.ok === true, "unmarkElementForUpload -> { ok: true }");
  ok(typeof env.api.generateAccessibilityTree === "function" && typeof env.api.resolveRef === "function", "window.__unblockedChrome still exposes the helpers");
}

section("scrollToRef answers and scrolls");
{
  const { env, loginBtn } = page();
  const tree = await env.send({ type: "generateAccessibilityTree", options: {} });
  const ref = (tree.result.match(/button "Log in" \[(ref_\d+)\]/) || [])[1];
  const r = await env.send({ type: "scrollToRef", ref });
  ok(r && r.ok === true, "answers { ok: true }");
  ok(loginBtn.scrolled.length === 1 && loginBtn.scrolled[0].block === "center", "the element was scrolled to the centre");
  const stale = await env.send({ type: "scrollToRef", ref: "ref_9999" });
  ok(stale && stale.ok === false, "unknown ref -> { ok: false }");
}

section("familiarReadPage: same lines as generateAccessibilityTree with filter all");
{
  const { env } = page();
  const up = await env.send({ type: "generateAccessibilityTree", options: {} });
  const ext = await env.send({ type: "familiarReadPage", options: { filter: "all" } });
  ok(ext.result.tree === up.result, "identical tree text (same refs, same format)");
  ok(ext.result.total === up.result.length && ext.result.capped === false, "total counts every character");
  ok(ext.result.viewport[0] === 1280 && ext.result.viewport[1] === 800, "viewport reported");
}

section("familiarReadPage: interactive filter, aria-hidden, viewport_only, store cap");
{
  const { env } = page();
  const r = (await env.send({ type: "familiarReadPage", options: { filter: "interactive" } })).result.tree;
  ok(/button "Open menu"/.test(r), "role=button div is interactive");
  ok(/"Notes"/.test(r), "contenteditable is interactive");
  ok(/Clickable card/.test(r), "cursor:pointer leaf is interactive");
  ok(!/Ghost/.test(r), "aria-hidden subtree skipped");
  ok(/textbox "Email address"/.test(r) && /button "Log in"/.test(r), "core interactive elements still there");
  ok(/generic "Clickable card" \[ref_\d+\]/.test(r), "a clickable div without role or name prints its short text");
  const vp = (await env.send({ type: "familiarReadPage", options: { filter: "all", viewport_only: true } })).result.tree;
  ok(!/Far away link/.test(vp) && /Welcome back/.test(vp), "viewport_only drops an element below the fold");
  const small = (await env.send({ type: "familiarReadPage", options: { filter: "all", store: 120 } })).result;
  ok(small.capped === true && small.tree.length <= 120 && small.tree.endsWith("\n"), "store cap keeps whole lines only");
  ok(small.total > small.tree.length, `total still counts the rest (${small.total})`);
}

section("interactive filter on a page styled like a real one (cursor is inherited)");
{
  // button { cursor: pointer } is in almost every stylesheet, and every node
  // inside such a button inherits the pointer cursor.
  const save = el("button", { id: "save" }, [el("span", { class: "icon" }), el("span", {}, [text("Save")])], { style: { cursor: "pointer" } });
  const card = el("div", { class: "card" }, [el("h3", {}, [text("Blue kettle")]), el("span", {}, [text("19.99")])], { style: { cursor: "pointer" } });
  const editor = el("div", { contenteditable: "true", "aria-label": "Message" }, [el("p", {}, [text("First line")]), el("p", {}, [text("Second line")])]);
  const body = el("body", {}, [el("main", {}, [save, card, editor])]);
  const env = loadContentScript(makeDocument(body, { title: "T" }));
  const tree = (await env.send({ type: "familiarReadPage", options: { filter: "interactive" } })).result.tree;
  const lines = tree.split("\n").filter(Boolean);
  ok(lines.filter((l) => /Save/.test(l)).length === 1 && /^button "Save" \[ref_\d+\]/.test(lines.find((l) => /Save/.test(l))), `the button is listed once, not once more per inner span (${JSON.stringify(lines.filter((l) => /Save/.test(l)))})`);
  ok(lines.filter((l) => /kettle/.test(l)).length === 1 && /generic "Blue kettle19\.99"/.test(tree), "a clickable card is one line for the card itself");
  ok(lines.filter((l) => /line/.test(l)).length === 0 && /"Message"/.test(tree), "an editor is one line for the editing host, not one per paragraph");
  ok(lines.length === 3, `three interactive things, three lines (${lines.length})`);
  const found = (await env.send({ type: "familiarFind", query: "save button" })).result;
  ok(found.results.length === 1 && found.results[0].role === "button", `find keeps the button, not its inner span (${JSON.stringify(found.results)})`);
}
{
  // body { cursor: pointer } (an old touch-device workaround) makes every
  // element compute to pointer. That must not turn the whole page interactive.
  const body = el("body", {}, [el("main", {}, [el("p", {}, [text("Just text")]), el("div", {}, [el("span", {}, [text("More text")])]), el("a", { href: "/x" }, [text("A link")])])], { style: { cursor: "pointer" } });
  const env = loadContentScript(makeDocument(body, { title: "T" }));
  const lines = (await env.send({ type: "familiarReadPage", options: { filter: "interactive" } })).result.tree.split("\n").filter(Boolean);
  ok(lines.length === 1 && /^link "A link"/.test(lines[0]), `a pointer cursor on <body> adds nothing (${JSON.stringify(lines)})`);
}

section("refs: a ref is never rebound to an element the caller already knows");
{
  const row = (n) => el("li", {}, [text(`Row ${n} `), el("button", {}, [text("Delete")])]);
  const list = el("ul", { id: "rows" }, [row(1), row(2)]);
  const env = loadContentScript(makeDocument(el("body", {}, [list]), { title: "T" }));
  const tree = (await env.send({ type: "familiarReadPage", options: {} })).result.tree;
  const refs = [...tree.matchAll(/button "Delete" \[(ref_\d+)\]/g)].map((m) => m[1]);
  ok(refs.length === 2 && refs[0] !== refs[1], "two Delete buttons, two refs");
  // The first row is deleted. Its ref must not start meaning the other row's
  // button, or a repeated click deletes the wrong row.
  list.children[0].remove();
  const first = await env.send({ type: "scrollToRef", ref: refs[0] });
  ok(first.ok === false, "the removed button's ref is stale, not rebound to the remaining Delete");
  const second = await env.send({ type: "scrollToRef", ref: refs[1] });
  ok(second.ok === true, "the remaining button keeps its own ref");
  const again = (await env.send({ type: "familiarReadPage", options: {} })).result.tree;
  ok(again.includes(`button "Delete" [${refs[1]}]`) && !again.includes(`[${refs[0]}]`), "read_page still shows the remaining button under its own ref");
}

section("refs: stale ref_id, and rebinding a replaced element");
{
  const { env, body } = page();
  const tree = (await env.send({ type: "familiarReadPage", options: {} })).result.tree;
  const ref = (tree.match(/heading "Welcome back" \[(ref_\d+)\]/) || [])[1];
  const main = body.children[1];
  const h1 = main.children[0];
  // A framework re-renders the heading: same tag, role, name, anchor.
  h1.replaceWith(el("h1", {}, [text("Welcome back")]));
  const again = (await env.send({ type: "familiarReadPage", options: { ref_id: ref } })).result;
  ok(!again.staleRef && /heading "Welcome back"/.test(again.tree), "ref rebound to the single matching replacement");
  const help = (tree.match(/link "Help" \[(ref_\d+)\]/) || [])[1];
  body.children[0].children[1].remove();
  const gone = (await env.send({ type: "familiarReadPage", options: { ref_id: help } })).result;
  ok(gone.staleRef === true, "a removed element with no match is a stale ref");
  const unknown = (await env.send({ type: "familiarReadPage", options: { ref_id: "ref_424242" } })).result;
  ok(unknown.staleRef === true, "an unknown ref is stale");
}

section("familiarPageText: hidden text left out and counted");
{
  const { env } = page();
  const r = (await env.send({ type: "familiarPageText", includeHidden: false, store: 100000 })).result;
  ok(r.title === "Sign in" && r.sourceTag === "main" && r.url === "https://page.test/login", "header fields");
  ok(r.text.includes("Visible paragraph.") && r.text.includes("Welcome back"), "visible text kept");
  ok(r.text.includes("Screen reader text."), "1x1 screen-reader text kept");
  for (const hidden of ["Hidden by display.", "Faded out.", "Aria hidden.", "Invisible.", "Zero size.", "Ghost"]) {
    ok(!r.text.includes(hidden), `left out: ${hidden}`);
  }
  const expectHidden = ["Hidden by display.", "Faded out.", "Aria hidden.", "Invisible.", "Zero size.", "Ghost"].reduce((n, s) => n + s.length, 0);
  ok(r.hiddenChars === expectHidden, `hidden characters counted (${r.hiddenChars} of ${expectHidden})`);
  const all = (await env.send({ type: "familiarPageText", includeHidden: true })).result;
  const up = JSON.parse((await env.send({ type: "getPageText" })).result);
  ok(all.text === up.text && all.hiddenChars === 0, "includeHidden is exactly the getPageText extraction");
  const cut = (await env.send({ type: "familiarPageText", includeHidden: false, store: 10 })).result;
  ok(cut.text.length === 10 && cut.total === r.text.length, "store cuts, total is the full length");
}

section("familiarFind: multi-word query, deepest interactive match");
{
  const { env } = page();
  const r = (await env.send({ type: "familiarFind", query: "log in button", limit: 20 })).result;
  ok(r.results.length >= 1 && r.results[0].role === "button" && r.results[0].name === "Log in", `best match is the button (${JSON.stringify(r.results[0])})`);
  ok(!r.results.some((x) => x.role === "form" || x.role === "main"), "no ancestor containers");
  const email = (await env.send({ type: "familiarFind", query: "email field" })).result;
  ok(email.results[0] && email.results[0].name === "Email address", "placeholder matches, field is a role word");
  const far = (await env.send({ type: "familiarFind", query: "far away" })).result;
  ok(far.results[0] && far.results[0].offViewport === true, "off-viewport flag kept");
  const none = (await env.send({ type: "familiarFind", query: "checkout" })).result;
  ok(none.results.length === 0 && none.more === false, "no match");
}

section("familiarHasText");
{
  const { env } = page();
  ok((await env.send({ type: "familiarHasText", text: "visible   PARAGRAPH" })).result.found === true, "case and whitespace insensitive");
  ok((await env.send({ type: "familiarHasText", text: "Hidden by display" })).result.found === false, "display:none text is not visible");
}

section("unknown message types are left alone");
{
  const { env } = page();
  ok((await env.send({ type: "somethingElse" })) === undefined, "no answer");
}


section("fieldSecrecy: is typing going into a password or one-time-code field");
{
  const pw = el("input", { id: "pw2", type: "password" });
  const otp = el("input", { id: "otp", autocomplete: "one-time-code" });
  const name = el("input", { id: "nm", autocomplete: "name" });
  const body = el("body", {}, [pw, otp, name]);
  const doc = makeDocument(body, { title: "Login" });
  const env = loadContentScript(doc);
  doc.activeElement = pw;
  ok((await env.send({ type: "fieldSecrecy" })).result.secret === true, "focused password field");
  doc.activeElement = otp;
  ok((await env.send({ type: "fieldSecrecy" })).result.secret === true, "focused one-time-code field");
  doc.activeElement = name;
  ok((await env.send({ type: "fieldSecrecy" })).result.secret === false, "focused ordinary field");
  const tree = await env.send({ type: "generateAccessibilityTree", options: { filter: "all" } });
  const ref = (String(tree.pageContent || "").match(/textbox[^\n]*\[(ref_\d+)\]/) || [])[1];
  if (ref) ok(typeof (await env.send({ type: "fieldSecrecy", ref })).result.secret === "boolean", "by ref: answers for the ref's element");
}


section("pointInfo: the label is the name or the shown text, never style or script content");
{
  const body = el("body", {}, [
    el("style", {}, [text("html{color-scheme:light dark;background:light-dark(#fff,#000)}")]),
    el("script", {}, [text("window.secretThing = 1;")]),
    el("h1", {}, [text("Example   Domain")]),
    el("p", {}, [text("This domain is for use in documentation examples without needing permission. " + "More words. ".repeat(20))])
  ]);
  const doc = makeDocument(body, { title: "Example Domain" });
  const env = loadContentScript(doc);
  const hit = (await env.send({ type: "pointInfo", x: 5, y: 5 })).result.hit;
  ok(hit && /^Example Domain This domain/.test(hit.text), `starts with what the page shows (${hit && hit.text})`);
  ok(!/color-scheme|background|secretThing|\{/.test(hit.text), "no CSS or script text");
  ok(hit.text.length <= 80 && hit.text === hit.text.trim(), `trimmed, at most 80 characters (${hit.text.length})`);
  const btnBody = el("body", {}, [el("button", { "aria-label": "Close the dialog" }, [el("style", {}, [text(".x{}")]), text("X")])]);
  const doc2 = makeDocument(btnBody);
  const env2 = loadContentScript(doc2);
  const { elementLabel } = await import("../../extension/familiar/permissions/gate.js");
  const h2 = { tag: "button", attrs: {}, text: "Close the dialog" };
  ok(elementLabel({ hit: h2 }) === 'button "Close the dialog"', "the prompt's Target reads tag and name");
  void env2;
}

done();
