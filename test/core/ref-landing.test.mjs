// Clicks on a ref through the REAL worker: the result names the element the
// click reached, says when a stand-in took it, and refuses (sending nothing)
// when the content script reports that nothing can take it.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";

let answer = null;
const w = await bootWorker({
  tabs: [{ id: 1, windowId: 7, url: "https://a.test/", title: "A", groupId: 10, active: true }],
  groups: [{ id: 10, title: "MCP", windowId: 7 }],
  cdp: (tabId, method, params) => {
    if (method === "Runtime.evaluate" && /innerWidth/.test(params.expression || "")) return { result: { type: "string", value: "[1000,600,1,0,0]" } };
    return {};
  },
  onTabMessage: (tabId, m) => {
    if (m.type === "getRefCoordinates") return { result: answer };
    if (m.type === "fieldSecrecy") return { result: { secret: false, known: true } };
    return undefined;
  }
});
const chrome = w.chrome;
const text = (r) => (r && r.content ? r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : JSON.stringify(r));
const presses = () =>
  chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === "Input.dispatchMouseEvent" && c.args[2].type === "mousePressed").map((c) => c.args[2]);

const button = { tag: "button", attrs: { id: "post" }, cls: "", text: "Post", ref: "ref_4" };

section("the result names the element the click reached");
answer = { x: 40, y: 50, reachable: true, covering: null, scrolledFrom: null, target: { ...button, ref: null }, hit: button };
chrome._reset();
let r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_4" });
ok(/^Clicked at \(40, 50\) on <button#post> "Post" \(ref_4\)$/.test(text(r)), text(r));
ok(presses().length === 1 && presses()[0].x === 40, "one click, at the point given");

section("a label standing in for a hidden checkbox is named");
answer = {
  x: 80,
  y: 212,
  reachable: true,
  covering: null,
  scrolledFrom: null,
  target: { tag: "input", attrs: { id: "agree", type: "checkbox" }, cls: "", text: "", ref: null },
  hit: { tag: "label", attrs: {}, cls: "", text: "I agree", ref: "ref_9" },
  standIn: { why: "label", reason: "it is not rendered (display: none on it or on an element around it)", el: { tag: "label", attrs: {}, cls: "", text: "I agree", ref: "ref_9" } }
};
chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_8" });
ok(/on <label> "I agree" \(ref_9\) - Note: ref_8 itself cannot take a click \(it is not rendered.*\); its label .* took it instead\./.test(text(r)), text(r));
ok(presses().length === 1 && presses()[0].x === 80 && presses()[0].y === 212, "clicked the label");

section("a covered centre: the visible part, and what covered it");
answer = {
  x: 150,
  y: 120,
  reachable: true,
  covering: null,
  scrolledFrom: null,
  hit: button,
  standIn: { why: "visible-part", cover: { tag: "div", attrs: {}, cls: "badge", text: "3", ref: "ref_11" } }
};
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_4" });
ok(/the middle of ref_4 is covered by <div\.badge> "3" \(ref_11\), so the action went to a visible part of ref_4 instead/.test(text(r)), text(r));

section("fully covered: refused before anything is sent");
answer = {
  x: 140,
  y: 115,
  reachable: true,
  covering: '<div.modal-backdrop>',
  scrolledFrom: null,
  target: { tag: "button", attrs: { id: "submit" }, cls: "", text: "Submit", ref: null },
  blocked: { why: "covered", cover: { tag: "div", attrs: {}, cls: "modal-backdrop", text: "", ref: "ref_12" } }
};
chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_5" });
ok(/^Error \[not_clickable\]: Ref ref_5 \(<button#submit> "Submit"\) is covered by <div\.modal-backdrop> \(ref_12\) at every point/.test(text(r)) && /Nothing was sent/.test(text(r)), text(r));
ok(r.isError === true, "the refusal is an error result");
ok(presses().length === 0, "no click was sent");

section("hover on a covered ref still goes ahead, with a note");
chrome._reset();
r = await w.request("computer", { action: "hover", tabId: 1, ref: "ref_5" });
ok(/^Hovered at \(140, 115\) - Note: <div\.modal-backdrop> \(ref_12\) lies over ref_5 there and took the action instead\./.test(text(r)), text(r));

section("hidden with no stand-in: refused, with the reason and what to do");
answer = {
  x: 0,
  y: 0,
  reachable: true,
  covering: null,
  scrolledFrom: null,
  target: { tag: "button", attrs: { id: "ghost" }, cls: "", text: "Ghost", ref: null },
  blocked: { why: "hidden", reason: "it has visibility: hidden" }
};
chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_6" });
ok(/^Error \[not_clickable\]: Ref ref_6 \(<button#ghost> "Ghost"\) cannot take a click: it has visibility: hidden, and no visible element clearly stands in for it/.test(text(r)), text(r));
ok(r.isError === true, "an error result");
ok(presses().length === 0, "no click was sent");

section("only the page background answers: refused, said plainly");
answer = { x: 10, y: 10, reachable: true, covering: "<body>", scrolledFrom: null, blocked: { why: "covered", cover: { tag: "body", attrs: {}, cls: "", text: "", ref: "ref_1" } } };
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_7" });
ok(/^Error \[not_clickable\]: .*does not answer to the pointer/.test(text(r)) && !/covered by <body>/.test(text(r)), text(r));
ok(r.isError === true, "an error result");

section("an older content script (covering only) keeps the old note");
answer = { x: 50, y: 60, reachable: true, covering: '<div#cookie.banner> "Accept"', scrolledFrom: null };
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_4" });
ok(/^Clicked at \(50, 60\) - Note: <div#cookie\.banner> "Accept" lies over the element there and took the action instead\./.test(text(r)), text(r));

section("still off screen after scrolling: refused as an error");
answer = { x: 0, y: 900, reachable: false, covering: null, scrolledFrom: [0, 2000] };
chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_13" });
ok(/^Error \[off_screen\]: ref "ref_13" is still off screen/.test(text(r)) && r.isError === true, text(r));
ok(presses().length === 0, "no click was sent");

section("a stale ref: an error result with its code");
answer = null;
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_14" });
ok(/^Error \[stale_ref\]: ref "ref_14" was not found/.test(text(r)) && r.isError === true, text(r));

section("browser_batch stops at a refused ref click: the typing after it never runs");
answer = {
  x: 140,
  y: 115,
  reachable: true,
  covering: "<div.modal-backdrop>",
  scrolledFrom: null,
  target: { tag: "div", attrs: { role: "textbox" }, cls: "", text: "", ref: null },
  blocked: { why: "covered", cover: { tag: "div", attrs: {}, cls: "modal-backdrop", text: "", ref: "ref_12" } }
};
chrome._reset();
r = await w.request("browser_batch", {
  actions: [
    { name: "computer", input: { action: "left_click", tabId: 1, ref: "ref_15" } },
    { name: "computer", input: { action: "type", tabId: 1, text: "a long post body" } },
    { name: "computer", input: { action: "key", tabId: 1, text: "Enter" } }
  ]
});
const sentInput = chrome._calls.filter((c) => c.name === "debugger.sendCommand" && /^Input\./.test(c.args[1]));
ok(sentInput.length === 0, `nothing was sent to the page (${sentInput.map((c) => c.args[1]).join(", ")})`);
ok(!/Batch finished: 3 of 3/.test(text(r)) && /not_clickable/.test(text(r)), text(r));
ok(r.isError === true, "the batch result is an error");

section("browser_batch with continueOnError: a refused ref click holds back the typing after it");
// The batch goes on (the person asked for that), but the type and key that
// followed were meant for the field the refused click would have focused:
// sent now, they would land in whatever has the focus. They are skipped,
// with the reason; a later click on the tab lets input through again, and
// the other actions run.
chrome._reset();
r = await w.request("browser_batch", {
  continueOnError: true,
  actions: [
    { name: "computer", input: { action: "left_click", tabId: 1, ref: "ref_15" } },
    { name: "computer", input: { action: "type", tabId: 1, text: "a long post body" } },
    { name: "computer", input: { action: "key", tabId: 1, text: "Enter" } },
    { name: "computer", input: { action: "left_click", tabId: 1, coordinate: [300, 40] } },
    { name: "computer", input: { action: "key", tabId: 1, text: "Escape" } }
  ]
});
const keysSent = chrome._calls.filter((c) => c.name === "debugger.sendCommand" && (c.args[1] === "Input.dispatchKeyEvent" || c.args[1] === "Input.insertText"));
const status = text(r).split("Status per action:\n")[1] || "";
ok(/^1\. computer left_click: refused, nothing sent: Error \[not_clickable\]/.test(status), `the refused click is marked refused (${status.split("\n")[0]})`);
ok(/2\. computer type: skipped \(not run: action 1 was refused, so this type would go to whatever has the focus on tab 1\)/.test(status), `the type after it is skipped, with the reason (${status})`);
ok(/3\. computer key: skipped \(not run: action 1 was refused/.test(status), "so is the key");
ok(/4\. computer left_click: ok/.test(status) && /5\. computer key: ok/.test(status), "a new click lets input through again");
ok(keysSent.length > 0 && keysSent.every((c) => !/a long post body|Enter/.test(JSON.stringify(c.args[2]))), "neither the text nor Enter reached the page; Escape did");
ok(/Batch finished: 3 of 5 actions ran, 2 ok and 1 failed; 2 skipped after a refused action \(continueOnError\)\./.test(text(r)), text(r).split("\n").slice(-2).join(" | "));
ok(!r.isError, "some actions ran: not an error result");

done();
process.exit(process.exitCode || 0);
