// computer clicks check that the page received them: a click that reached
// nothing is sent once more with gaps between the events, and a click that
// still reached nothing, or a press with no click after it, is reported
// instead of claimed. Double and triple clicks are sent as press/release pairs
// with rising click counts, as a real mouse does. Real worker, chrome mock.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";

// What the simulated page has seen: the probe counters, and whether mouse
// events reach it at all.
const page = { deliver: true, pressOnly: false, frame: false, counts: null, token: null };
const presses = () => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === "Input.dispatchMouseEvent" && c.args[2].type !== "mouseMoved");

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }],
  groups: [{ id: 10, title: "Familiar" }],
  onTabMessage: (tabId, m) => (m.type === "pointInfo" ? { result: { hit: { tag: "button", attrs: { id: "go" }, cls: "", text: "Go", ref: null }, viewport: [1000, 600] } } : { ok: true }),
  cdp: (tabId, method, params) => {
    if (method === "Runtime.evaluate" && /familiar\.clickProbe/.test(params.expression)) {
      if (/Object\.assign/.test(params.expression)) {
        page.token = /token: "([^"]+)"/.exec(params.expression)[1];
        page.counts = { mousedown: 0, click: 0, contextmenu: 0, auxclick: 0 };
        return { result: { type: "string", value: page.frame ? "frame" : "ok" } };
      }
      return { result: { type: "string", value: JSON.stringify(page.counts) } };
    }
    if (method === "Input.dispatchMouseEvent" && page.deliver && page.counts) {
      if (params.type === "mousePressed") page.counts.mousedown++;
      if (params.type === "mouseReleased" && !page.pressOnly) {
        if (params.button === "right") page.counts.contextmenu++;
        else page.counts.click++;
      }
    }
    if (method === "Runtime.evaluate") return { result: { type: "string", value: "[1000,600,1,0,0]" } };
    return {};
  }
});

const click = (args) => w.request("computer", { tabId: 1, coordinate: [100, 100], ...args });
const text = (r) => r.content[0].text;

section("a delivered click is not repeated");
w.chrome._reset();
let r = await click({ action: "left_click" });
ok(/^Clicked at \(100, 100\) on <button#go> "Go"$/.test(text(r)) && presses().length === 2, `one press and release, no note (${text(r)})`);

section("a click that reached nothing is sent once more");
page.deliver = false;
w.chrome._reset();
r = await click({ action: "left_click" });
ok(presses().length === 4 && /did not receive this click/.test(text(r)) && /dialog of its own/.test(text(r)), `retried once, then reported (${text(r)})`);

section("the retry that gets through is not reported");
let calls = 0;
page.deliver = true;
const original = w.chrome.debugger.sendCommand;
w.chrome.debugger.sendCommand = async (target, method, params) => {
  if (method === "Input.dispatchMouseEvent" && params.type !== "mouseMoved") calls++;
  // The first press and release are lost, the second pair arrives.
  if (method === "Input.dispatchMouseEvent" && calls <= 2) return {};
  return original(target, method, params);
};
w.chrome._reset();
r = await click({ action: "left_click" });
ok(calls === 4 && !/Note/.test(text(r)), `delivered on the second try, no note (${text(r)})`);
w.chrome.debugger.sendCommand = original;

section("a press with no click after it is reported, not repeated");
page.pressOnly = true;
w.chrome._reset();
r = await click({ action: "left_click" });
ok(presses().length === 2 && /saw the mouse press but no click/.test(text(r)), text(r));
page.pressOnly = false;

section("a frame at the point: nothing can be told, nothing is repeated");
page.frame = true;
page.deliver = false;
w.chrome._reset();
r = await click({ action: "left_click" });
ok(presses().length === 2 && !/Note/.test(text(r)), "no retry, no note");
page.frame = false;
page.deliver = true;

section("Firefox: one click, no probe, no note (its DOM events are never trusted)");
page.deliver = false;
w.chrome.debugger.firefox = true;
w.chrome._reset();
r = await click({ action: "left_click" });
const probes = w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === "Runtime.evaluate" && /familiar\.clickProbe/.test(c.args[2].expression));
ok(presses().length === 2 && probes.length === 0 && !/Note/.test(text(r)), `one press and release, no probe, no note (${text(r)})`);
delete w.chrome.debugger.firefox;
page.deliver = true;

section("double, triple and right clicks");
w.chrome._reset();
r = await click({ action: "double_click" });
let p = presses().map((c) => `${c.args[2].type}:${c.args[2].clickCount}`);
ok(p.join(",") === "mousePressed:1,mouseReleased:1,mousePressed:2,mouseReleased:2" && !/Note/.test(text(r)), `double: two pairs (${p.join(",")})`);
w.chrome._reset();
r = await click({ action: "triple_click" });
p = presses().map((c) => c.args[2].clickCount);
ok(p.join(",") === "1,1,2,2,3,3" && !/Note/.test(text(r)), `triple: three pairs (${p.join(",")})`);
w.chrome._reset();
r = await click({ action: "right_click" });
ok(presses().every((c) => c.args[2].button === "right") && presses().length === 2 && !/Note/.test(text(r)), `right: counted by contextmenu (${text(r)})`);
w.chrome._reset();
r = await click({ action: "left_click", modifiers: "shift" });
ok(presses().every((c) => c.args[2].modifiers === 8) && !/Note/.test(text(r)), "a modifier click carries the modifier on every event");

done();
process.exit(process.exitCode || 0);
