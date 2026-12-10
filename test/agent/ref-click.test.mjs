// Where a click on a ref lands (content.js getRefCoordinates): the element
// that will receive it, a visible stand-in when the ref's own element cannot
// take a click, and a reason when nothing can. Fake DOM: each test says what
// lies under every point.
import { ok, section, done } from "../_harness.mjs";
import { el, text, makeDocument, loadContentScript } from "./_fakedom.mjs";

const inside = (node, x, y) => {
  const r = node.rect;
  return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
};

/** Give an element a ref the way read_page would, and return the ref. */
function refFor(env, node, name) {
  env.api.elementMap.set(name, { weak: new WeakRef(node), print: null });
  return name;
}

async function coords(env, ref) {
  const r = await env.send({ type: "getRefCoordinates", ref });
  return r && r.result;
}

section("a plain button: its centre, and the button named as what gets the click");
{
  const btn = el("button", { id: "post" }, [text("Post")], { rect: { x: 100, y: 100, width: 80, height: 30 } });
  const body = el("body", {}, [btn]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(btn, x, y) ? btn : body);
  const env = loadContentScript(doc);
  const ref = refFor(env, btn, "ref_t1");
  const c = await coords(env, ref);
  ok(c.x === 140 && c.y === 115 && c.reachable === true, `centre (${c.x}, ${c.y})`);
  ok(!c.blocked && !c.standIn && c.covering === null, "nothing blocks it");
  ok(c.hit && c.hit.tag === "button" && c.hit.attrs.id === "post", `hit names the button (${JSON.stringify(c.hit)})`);
  ok(c.target && c.target.tag === "button", "target names the ref's own element");
}

section("a button inside a shadow tree is not reported as covered by its own host");
{
  const host = el("rte-toolbar", { class: "toolbar-top" }, [], { rect: { x: 0, y: 0, width: 600, height: 40 } });
  const inner = el("button", { "aria-label": "Switch to Markdown" }, [], { rect: { x: 500, y: 5, width: 90, height: 30 } });
  const root = host.attachShadow({ hitAt: (x, y) => (inside(inner, x, y) ? inner : null) });
  root.appendChild(inner);
  const body = el("body", {}, [host]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(host, x, y) ? host : body);
  const env = loadContentScript(doc);
  const ref = refFor(env, inner, "ref_t2");
  const c = await coords(env, ref);
  ok(!c.blocked && !c.standIn && !c.covering, `no false "lies over" note (${JSON.stringify({ blocked: c.blocked, covering: c.covering })})`);
  ok(c.hit && c.hit.tag === "button" && c.hit.attrs["aria-label"] === "Switch to Markdown", "the inner button is what gets the click");
  const p = await env.send({ type: "pointInfo", x: 545, y: 20 });
  ok(p.result.hit && p.result.hit.tag === "button", "pointInfo looks inside the shadow tree too");
}

section("a closed shadow tree is entered where the browser lets the extension see it");
{
  const host = el("x-post-button", {}, [], { rect: { x: 10, y: 10, width: 100, height: 30 } });
  const inner = el("button", { id: "inner" }, [text("Save draft")], { rect: { x: 10, y: 10, width: 100, height: 30 } });
  const root = host.attachShadow({ mode: "closed", hitAt: (x, y) => (inside(inner, x, y) ? inner : null) });
  root.appendChild(inner);
  const body = el("body", {}, [host]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(host, x, y) ? host : body);
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, host, "ref_t3"));
  ok(!c.blocked && c.hit && c.hit.attrs.id === "inner", `a ref to the host lands on the button inside it (${JSON.stringify(c.hit)})`);
}

section("centre covered, an edge visible: the click moves to the visible part");
{
  const btn = el("button", { id: "save" }, [text("Save")], { rect: { x: 100, y: 100, width: 200, height: 40 } });
  const badge = el("div", { class: "badge" }, [text("3")], { rect: { x: 170, y: 100, width: 60, height: 40 } });
  const body = el("body", {}, [btn, badge]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(badge, x, y) ? badge : inside(btn, x, y) ? btn : body);
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, btn, "ref_t4"));
  ok(!c.blocked, "not refused");
  ok(!inside(badge, c.x, c.y) && inside(btn, c.x, c.y), `moved to (${c.x}, ${c.y}), on the button and off the badge`);
  ok(c.standIn && c.standIn.why === "visible-part" && c.standIn.cover && c.standIn.cover.cls === "badge", "says what covered the centre");
  ok(c.hit && c.hit.attrs.id === "save", "and that the button gets the click");
}

section("fully covered by an overlay: blocked, with the overlay named and given a ref");
{
  const btn = el("button", { id: "submit" }, [text("Submit")], { rect: { x: 100, y: 100, width: 80, height: 30 } });
  const backdrop = el("div", { class: "modal-backdrop" }, [], { rect: { x: 0, y: 0, width: 1280, height: 800 } });
  const body = el("body", {}, [btn, backdrop]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(backdrop, x, y) ? backdrop : body);
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, btn, "ref_t5"));
  ok(c.blocked && c.blocked.why === "covered", `blocked as covered (${JSON.stringify(c.blocked)})`);
  ok(c.blocked.cover && c.blocked.cover.cls === "modal-backdrop" && /^ref_\d+$/.test(c.blocked.cover.ref), "the overlay is named, with a ref to act on");
  ok(typeof c.covering === "string" && /modal-backdrop/.test(c.covering), "covering still says it, for older workers");
}

section("a hidden checkbox: its visible label stands in");
{
  const box = el("input", { id: "agree", type: "checkbox" }, [], { style: { display: "none" }, rect: { x: 0, y: 0, width: 0, height: 0 } });
  const label = el("label", { for: "agree" }, [text("I agree")], { rect: { x: 20, y: 200, width: 120, height: 24 } });
  const body = el("body", {}, [box, label]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(label, x, y) ? label : body);
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, box, "ref_t6"));
  ok(!c.blocked, "not refused");
  ok(c.x === 80 && c.y === 212, `clicks the label's centre (${c.x}, ${c.y})`);
  ok(c.standIn && c.standIn.why === "label" && /display: none/.test(c.standIn.reason) && c.standIn.el.tag === "label", `stand-in is the label, with the reason (${JSON.stringify(c.standIn)})`);
}

section("an element with no box of its own: the visible element inside it stands in");
{
  const inner = el("button", { id: "real" }, [text("Add flair")], { rect: { x: 300, y: 300, width: 90, height: 30 } });
  const wrapper = el("flair-button", {}, [inner], { rect: { x: 0, y: 0, width: 0, height: 0 } });
  const body = el("body", {}, [wrapper]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(inner, x, y) ? inner : body);
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, wrapper, "ref_t7"));
  ok(!c.blocked && c.standIn && c.standIn.why === "inside" && /no size/.test(c.standIn.reason), `stand-in inside (${JSON.stringify(c.standIn)})`);
  ok(c.x === 345 && c.y === 315 && c.hit.attrs.id === "real", `clicks the inner button (${c.x}, ${c.y})`);
}

section("hidden with nothing to stand in: blocked with the reason");
{
  const btn = el("button", { id: "ghost" }, [text("Ghost")], { style: { visibility: "hidden" }, rect: { x: 50, y: 50, width: 60, height: 20 } });
  const body = el("body", {}, [btn]);
  const doc = makeDocument(body);
  doc.hitAt = () => body;
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, btn, "ref_t8"));
  ok(c.blocked && c.blocked.why === "hidden" && /visibility: hidden/.test(c.blocked.reason), `blocked: ${JSON.stringify(c.blocked)}`);
}

section("an icon that lets clicks through to its button: the button is named");
{
  const icon = el("svg", { class: "icon" }, [], { rect: { x: 12, y: 12, width: 16, height: 16 } });
  const btn = el("button", { "aria-label": "Close" }, [icon], { rect: { x: 10, y: 10, width: 20, height: 20 } });
  const body = el("body", {}, [btn]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(btn, x, y) ? btn : body);
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, icon, "ref_t9"));
  ok(!c.blocked && c.hit && c.hit.attrs["aria-label"] === "Close", "the click reaches the button around the icon");
}

section("a click that only reaches <body> does not count");
{
  const span = el("span", {}, [text("Phantom")], { rect: { x: 10, y: 10, width: 50, height: 20 } });
  const body = el("body", {}, [span]);
  const doc = makeDocument(body);
  doc.hitAt = () => body;
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, span, "ref_t10"));
  ok(c.blocked && c.blocked.why === "covered", "blocked");
}

section("slotted text in a closed shadow root is part of the button it is shown in");
{
  // <x-btn><span>Post</span></x-btn>, the span shown through a <slot> inside a
  // <button> of the closed root. The span's assignedSlot is null (the slot is
  // in a closed root), and the span fills the button, so every point hits it.
  const host = el("x-btn", {}, [], { rect: { x: 10, y: 10, width: 80, height: 30 } });
  const span = el("span", {}, [text("Post")], { rect: { x: 10, y: 10, width: 80, height: 30 } });
  host.appendChild(span);
  const slot = el("slot", {}, [], { rect: { x: 10, y: 10, width: 80, height: 30 } });
  slot.assignedNodes = () => [span];
  const button = el("button", { id: "inner-post" }, [slot], { rect: { x: 10, y: 10, width: 80, height: 30 } });
  const root = host.attachShadow({ mode: "closed", hitAt: (x, y) => (inside(button, x, y) ? span : null) });
  root.appendChild(button);
  const body = el("body", {}, [host]);
  const doc = makeDocument(body);
  doc.hitAt = (x, y) => (inside(host, x, y) ? host : body);
  const env = loadContentScript(doc);
  const c = await coords(env, refFor(env, button, "ref_t11"));
  ok(!c.blocked, `not refused as covered by its own label (${JSON.stringify(c.blocked)})`);
  ok(!c.standIn && c.x === 50 && c.y === 25, `the centre, with no stand-in note (${c.x}, ${c.y})`);
}

done();
