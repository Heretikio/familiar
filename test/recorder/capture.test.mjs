// The recorder's capture script (extension/recorder/capture.js) against a
// very small fake DOM: what each gesture turns into, anchors, the on/off
// handshake and the load guard.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = fs.readFileSync(path.join(ROOT, "extension/recorder/capture.js"), "utf-8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class El {
  constructor(tag, attrs = {}, text = "") {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.children = [];
    this.parentElement = null;
    this.textContent = text;
    this.value = "";
    this.labels = null;
  }
  get id() {
    return this.attrs.id || "";
  }
  get className() {
    return this.attrs.class || "";
  }
  get innerText() {
    return this.textContent;
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  add(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
}

const listeners = {};
const html = new El("html");
const body = html.add(new El("body"));
const buy = body.add(new El("button", { id: "buy", "aria-label": "Buy now", class: "btn primary" }, "Buy"));
const list = body.add(new El("div", { role: "list" }));
list.add(new El("span", {}, "one"));
const second = list.add(new El("span", {}, "two"));
const pw = body.add(new El("input", { type: "password", name: "pw" }));
const otp = body.add(new El("input", { type: "text", autocomplete: "one-time-code", name: "code" }));
const plain = body.add(new El("input", { type: "text", name: "fullname", autocomplete: "name" }));
const tested = body.add(new El("a", { "data-testid": "go-link", href: "/go" }, "Go"));
pw.labels = [{ textContent: " Password " }];

const sent = [];
let helloReply = { on: true };
let onMessage = null;
const winListeners = {};
globalThis.window = {
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener(type, fn) {
    (winListeners[type] = winListeners[type] || []).push(fn);
  }
};
globalThis.location = { href: "https://shop.test/" };
globalThis.document = {
  body,
  documentElement: html,
  addEventListener(type, fn) {
    (listeners[type] = listeners[type] || []).push(fn);
  },
  getElementById: () => null,
  elementFromPoint: () => second
};
globalThis.MutationObserver = class {
  constructor(cb) {
    this.cb = cb;
    observers.push(this);
  }
  observe() {}
  disconnect() {
    this.off = true;
  }
};
const observers = [];
globalThis.chrome = {
  runtime: {
    id: "familiar-test-extension-id",
    lastError: undefined,
    sendMessage(msg, cb) {
      if (msg.__familiar === "recorder_hello") return cb && cb(helloReply);
      sent.push(msg);
      if (cb) cb();
    },
    onMessage: {
      addListener(fn) {
        onMessage = fn;
      }
    }
  }
};

const fire = (type, ev) => {
  const e = { clientX: 10, clientY: 20, detail: 1, target: buy, isPrimary: true, button: 0, buttons: 0, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...ev };
  for (const fn of listeners[type] || []) fn(e);
  return e;
};
const take = () => sent.splice(0, sent.length);

new Function(SRC)();
new Function(SRC)();

section("loading");
ok(window.__familiarRecorderLoaded === true, "load guard set");
ok((listeners.click || []).length === 1, "a second load registers nothing");
ok(typeof onMessage === "function", "listens for recording_state");

section("clicks");
fire("click", { ctrlKey: true, shiftKey: true });
ok(take().length === 0, "a normal click waits for its effect window");
await sleep(750);
let [ev] = take();
ok(ev && ev.__familiar === "behavior_event" && ev.action === "left_click" && ev.vw === 1280 && ev.vh === 800 && typeof ev.t === "number", "left_click sent after the window");
ok(JSON.stringify(ev.command) === JSON.stringify({ tool: "computer", input: { action: "left_click", coordinate: [10, 20], modifiers: "ctrl+shift" } }), "command with modifiers in order");
ok(ev.anchor.selector === "#buy" && ev.anchor.role === "button" && ev.anchor.name === "Buy now" && ev.anchor.tag === "button" && ev.anchor.attrs.class === "btn primary", "anchor from the element");
ok(Array.isArray(ev.anchor.path) && ev.anchor.path[0] === "<html>" && ev.anchor.path[1] === "<body>", "ancestor path, outermost first");

const alt = fire("click", { altKey: true });
[ev] = take();
ok(ev && ev.suppressed === true && ev.action === "left_click" && alt.prevented && alt.stopped && !ev.command.input.modifiers, "Alt click: suppressed, sent at once, kept from the page, Alt not listed");

fire("click", { detail: 2 });
fire("dblclick", {});
fire("click", { detail: 3 });
fire("contextmenu", {});
const burst = take().map((e) => e.action);
ok(JSON.stringify(burst) === JSON.stringify(["double_click", "triple_click", "right_click"]), `detail 2 skipped; dblclick, triple and right click sent (${burst})`);

section("keys and typing");
fire("keydown", { key: "Enter" });
fire("keydown", { key: "a" });
fire("keydown", { key: "A", metaKey: true, shiftKey: true });
fire("keydown", { key: "Control", ctrlKey: true });
await sleep(750);
const keys = take().map((e) => e.command.input.text);
ok(JSON.stringify(keys) === JSON.stringify(["Enter", "shift+cmd+a"]), `Enter and modifier combos only (${keys})`);
pw.value = "hunter2";
fire("change", { target: pw });
await sleep(750);
[ev] = take();
ok(ev && ev.action === "type" && ev.command.input.text === "(typed 7 characters, hidden)" && ev.secret === true && ev.anchor.attrs.type === "password" && ev.anchor.name === "Password", "change in a password field: only its length is sent, with the label");
ok(!JSON.stringify(ev).includes("hunter2"), "the password appears nowhere in the event");
otp.value = "123456";
fire("change", { target: otp });
await sleep(750);
[ev] = take();
ok(ev && ev.command.input.text === "(typed 6 characters, hidden)" && ev.anchor.attrs.autocomplete === "one-time-code", "a one-time-code field is hidden too");
plain.value = "Ada Lovelace";
fire("change", { target: plain });
await sleep(750);
[ev] = take();
ok(ev && ev.command.input.text === "Ada Lovelace" && ev.secret === undefined, "an ordinary field keeps its text");

section("scroll");
fire("wheel", { deltaY: 120, deltaX: 5, deltaMode: 0, clientX: 300, clientY: 400 });
fire("wheel", { deltaY: 180, deltaX: 0, deltaMode: 0, clientX: 310, clientY: 410 });
await sleep(350);
[ev] = take();
ok(ev && ev.action === "scroll" && JSON.stringify(ev.command.input) === JSON.stringify({ action: "scroll", coordinate: [300, 400], scroll_direction: "down", scroll_amount: 3 }), "one scroll per burst, first position, rounded ticks");

section("drag and cursor");
fire("pointerdown", { clientX: 5, clientY: 5 });
for (let i = 1; i <= 3; i++) {
  fire("pointermove", { clientX: 5 + i * 10, clientY: 5, buttons: 1 });
  await sleep(60);
}
fire("pointerup", { clientX: 35, clientY: 5 });
fire("click", { clientX: 35, clientY: 5 });
await sleep(800);
const afterDrag = take();
const drag = afterDrag.find((e) => e.action === "left_click_drag");
ok(drag && drag.inferred === true && JSON.stringify(drag.command.input.start_coordinate) === "[5,5]" && JSON.stringify(drag.command.input.coordinate) === "[35,5]" && drag.t_up >= drag.t_down, "drag recorded with both points and times");
ok(!afterDrag.some((e) => e.action === "left_click"), "the click right after a drag is not recorded");
const cursor = afterDrag.filter((e) => e.__familiar === "cursor_batch");
ok(cursor.length >= 1 && cursor[0].points.length >= 2 && cursor[0].vw === 1280, "cursor samples flushed in batches");

section("hover");
fire("pointermove", { clientX: 200, clientY: 200 });
await sleep(400);
[ev] = take().filter((e) => e.action === "hover");
ok(ev && ev.inferred === true && JSON.stringify(ev.command.input) === JSON.stringify({ action: "hover", coordinate: [200, 200] }), "a dwell emits a hover");
ok(ev && ev.anchor.selector === 'html > body > div[role="list"] > span:nth-of-type(2)', `selector path with role and nth-of-type (${ev && ev.anchor.selector})`);

section("test ids");
fire("contextmenu", { target: tested });
[ev] = take();
ok(ev.anchor.selector === 'a[data-testid="go-link"]' && ev.anchor.role === "link", "data-testid selector, implied role");

section("off");
onMessage({ __familiar: "recording_state", on: false });
fire("contextmenu", {});
fire("keydown", { key: "Enter" });
await sleep(750);
ok(take().every((e) => e.__familiar !== "behavior_event"), "nothing captured while off");
onMessage({ __familiar: "recording_state", on: true });
fire("contextmenu", {});
ok(take().length === 1, "captures again when turned on");
ok(onMessage({ type: "other" }) === undefined, "other messages get no answer");

section("a click that leaves the page is still sent");
{
  // A link to another document: the page unloads inside the effect window,
  // so the click goes out as the page goes (pagehide), marked leftPage.
  take();
  fire("click", { target: tested });
  ok(take().length === 0, "still waiting for its effect window");
  for (const fn of winListeners.pagehide || []) fn({});
  const [ev] = take();
  ok(ev && ev.action === "left_click" && ev.anchor.attrs.href === "/go" && ev.effect && ev.effect.leftPage === true, `sent at once, with the link and leftPage (${JSON.stringify(ev && ev.effect)})`);
  await sleep(800);
  ok(take().length === 0, "and not sent a second time when its window ends");
}

section("a copy orphaned by an extension reload does not block a fresh one");
{
  // After a reload the old copy's chrome.runtime has no id any more; the
  // recorder then injects a new copy into the open page.
  const before = (listeners.click || []).length;
  delete globalThis.chrome.runtime.id;
  new Function(SRC)();
  ok((listeners.click || []).length === before + 1, "the fresh copy registers its listeners");
  globalThis.chrome.runtime.id = "familiar-test-extension-id";
  new Function(SRC)();
  ok((listeners.click || []).length === before + 1, "while it is alive, a further load registers nothing");
}

done();
process.exit();
