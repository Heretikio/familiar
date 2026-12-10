// A tiny fake DOM, just enough to run extension/content.js in node: elements
// with attributes, children, text nodes, a computed style and a box. Not a
// browser: layout is whatever the test says it is.
//
//   const { el, text, makeDocument, loadContentScript } = await import("./_fakedom.mjs");
//   const body = el("body", {}, [el("button", { id: "b" }, [text("Log in")])]);
//   const env = loadContentScript(makeDocument(body, { title: "T" }));
//   const r = await env.send({ type: "findElements", query: "log in" });

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CONTENT_JS = path.join(ROOT, "extension", "content.js");

const INTERACTIVE_TAGS = ["a", "button", "input", "textarea", "select", "summary"];

export class FakeText {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = String(value);
    this.parentNode = null;
    this.rect = null; // set to { width: 0, height: 0 } for zero-size text
  }
  get textContent() {
    return this.nodeValue;
  }
  cloneNode() {
    const t = new FakeText(this.nodeValue);
    t.rect = this.rect;
    return t;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

export class FakeElement {
  constructor(tag, attrs = {}, children = [], opts = {}) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.childNodes = [];
    this.parentNode = null;
    this.style = { display: "block", visibility: "visible", opacity: "1", position: "static", cursor: "auto", ...(opts.style || {}) };
    this.own = { ...(opts.style || {}) }; // what this element sets itself (for inherited properties)
    this.rect = opts.rect || { x: 10, y: 10, width: 100, height: 20 };
    this.value = opts.value !== undefined ? opts.value : attrs.value || "";
    this.checked = !!opts.checked;
    this.shadowRoot = null;
    this.onclick = null;
    this.scrolled = [];
    this.listeners = {};
    for (const c of children) this.appendChild(c);
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  focus() {
    FakeElement.focused = this;
  }
  blur() {
    if (FakeElement.focused === this) FakeElement.focused = null;
  }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  removeChild(c) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  replaceWith(other) {
    const p = this.parentNode;
    const i = p.childNodes.indexOf(this);
    if (other.parentNode) other.parentNode.removeChild(other);
    p.childNodes[i] = other;
    other.parentNode = p;
    this.parentNode = null;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get childElementCount() {
    return this.children.length;
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode || n.host) n = n.parentNode || n.host;
    return n === FakeElement.root;
  }
  // An open shadow root; hitAt(x, y) answers its elementFromPoint (default: nothing).
  // Firefox lets an extension see closed shadow roots through
  // openOrClosedShadowRoot; an element given a root here has it. Elements
  // without one do not, so a test can stand for a browser with no way to look
  // into a closed root (or set the property itself).
  attachShadow(opts = {}) {
    const root = new FakeShadowRoot(this, opts.hitAt);
    if (opts.mode !== "closed") this.shadowRoot = root;
    else this.closedRoot = root;
    if (!Object.prototype.hasOwnProperty.call(this, "openOrClosedShadowRoot")) {
      Object.defineProperty(this, "openOrClosedShadowRoot", {
        configurable: true,
        enumerable: false,
        get() {
          return this.shadowRoot || this.closedRoot || null;
        }
      });
    }
    return root;
  }
  // <label>.control and <input>.labels, as a browser works them out.
  get control() {
    if (this.tagName !== "LABEL") return undefined;
    const top = FakeElement.root;
    if (this.attrs.for) return (top && top.querySelectorAll("*").find((e) => e.id === this.attrs.for)) || null;
    return this.querySelectorAll("*").find((e) => ["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(e.tagName)) || null;
  }
  get labels() {
    if (!["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(this.tagName)) return undefined;
    const top = FakeElement.root;
    return top ? top.querySelectorAll("*").filter((e) => e.tagName === "LABEL" && e.control === this) : [];
  }
  getAttribute(n) {
    return Object.prototype.hasOwnProperty.call(this.attrs, n) ? String(this.attrs[n]) : null;
  }
  setAttribute(n, v) {
    this.attrs[n] = String(v);
  }
  removeAttribute(n) {
    delete this.attrs[n];
  }
  hasAttribute(n) {
    return Object.prototype.hasOwnProperty.call(this.attrs, n);
  }
  get id() {
    return this.attrs.id || "";
  }
  get className() {
    return this.attrs.class || "";
  }
  get placeholder() {
    return this.attrs.placeholder || "";
  }
  get title() {
    return this.attrs.title || "";
  }
  get alt() {
    return this.attrs.alt || "";
  }
  get type() {
    return this.tagName === "INPUT" ? (this.attrs.type || "text").toLowerCase() : this.attrs.type || "";
  }
  get href() {
    return this.attrs.href ? new URL(this.attrs.href, "https://page.test/").href : "";
  }
  get src() {
    return this.attrs.src || "";
  }
  get disabled() {
    return this.hasAttribute("disabled");
  }
  get tabIndex() {
    if (this.hasAttribute("tabindex")) return Number(this.attrs.tabindex);
    return INTERACTIVE_TAGS.includes(this.tagName.toLowerCase()) ? 0 : -1;
  }
  get contentEditable() {
    return this.attrs.contenteditable === "true" || this.attrs.contenteditable === "" ? "true" : "inherit";
  }
  get isContentEditable() {
    let n = this;
    while (n && n.nodeType === 1) {
      if (n.attrs.contenteditable === "true" || n.attrs.contenteditable === "") return true;
      if (n.attrs.contenteditable === "false") return false;
      n = n.parentNode;
    }
    return false;
  }
  get options() {
    return this.children.filter((c) => c.tagName === "OPTION").map((o) => Object.assign(o, { selected: !!o.attrs.selected }));
  }
  get offsetParent() {
    if (this.style.display === "none") return null;
    let n = this.parentNode;
    while (n && n.nodeType === 1) {
      if (n.style.display === "none") return null;
      n = n.parentNode;
    }
    return this.parentNode || null;
  }
  get textContent() {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(v) {
    this.childNodes = [];
    this.appendChild(new FakeText(v));
  }
  get innerText() {
    if (this.style.display === "none") return "";
    return this.childNodes
      .map((n) => (n.nodeType === 3 ? (this.style.visibility === "hidden" ? "" : n.nodeValue) : n.innerText))
      .join("");
  }
  getBoundingClientRect() {
    const r = this.rect;
    return { x: r.x, y: r.y, width: r.width, height: r.height, left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height };
  }
  scrollIntoView(opts) {
    this.scrolled.push(opts);
  }
  // Listeners on the element and its ancestors run (bubbling); the return
  // value says whether no listener called preventDefault, as in a browser.
  dispatchEvent(e) {
    if (e && typeof e === "object") {
      if (!e.target) e.target = this;
      if (typeof e.preventDefault !== "function") e.preventDefault = () => (e.defaultPrevented = true);
    }
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) {
      for (const fn of (n.listeners && n.listeners[e && e.type]) || []) fn(e);
    }
    return !(e && e.defaultPrevented);
  }
  click() {
    this.checked = !this.checked;
  }
  matches(sel) {
    return String(sel)
      .split(",")
      .some((part) => matchSimple(this, part.trim()));
  }
  contains(other) {
    let n = other;
    while (n) {
      if (n === this) return true;
      n = n.parentNode;
    }
    return false;
  }
  closest(sel) {
    let n = this;
    while (n && n.nodeType === 1) {
      if (n.matches(sel)) return n;
      n = n.parentNode;
    }
    return null;
  }
  *descendants() {
    for (const c of this.children) {
      yield c;
      yield* c.descendants();
    }
  }
  querySelectorAll(sel) {
    const out = [];
    for (const d of this.descendants()) if (d.matches(sel)) out.push(d);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  cloneNode(deep) {
    const c = new FakeElement(this.tagName.toLowerCase(), this.attrs, [], { style: this.own, rect: this.rect, value: this.value });
    if (deep) for (const n of this.childNodes) c.appendChild(n.cloneNode(true));
    return c;
  }
}

// A shadow root: a node holding children, with its own elementFromPoint.
export class FakeShadowRoot extends FakeElement {
  constructor(host, hitAt) {
    super("#shadow-root");
    this.nodeType = 11;
    this.host = host;
    this.hitAt = hitAt || (() => null);
  }
  elementFromPoint(x, y) {
    return this.hitAt(x, y);
  }
}

// Selectors content.js uses: tag, *, #id, .class, [attr], [attr="v"], [attr*="v"].
function matchSimple(el, sel) {
  if (sel === "*") return true;
  let m;
  if ((m = sel.match(/^([a-z0-9]+)$/i))) return el.tagName.toLowerCase() === m[1].toLowerCase();
  if ((m = sel.match(/^#([\w-]+)$/))) return el.id === m[1];
  if ((m = sel.match(/^\.([\w-]+)$/))) return el.className.split(/\s+/).includes(m[1]);
  if ((m = sel.match(/^([a-z0-9]*)\[([\w-]+)\]$/i))) return (!m[1] || el.tagName.toLowerCase() === m[1].toLowerCase()) && el.hasAttribute(m[2]);
  if ((m = sel.match(/^\[([\w-]+)="([^"]*)"\]$/))) return el.getAttribute(m[1]) === m[2];
  if ((m = sel.match(/^\[([\w-]+)\*="([^"]*)"\]$/))) return (el.getAttribute(m[1]) || "").includes(m[2]);
  if ((m = sel.match(/^label\[for="([^"]*)"\]$/))) return el.tagName === "LABEL" && el.getAttribute("for") === m[1];
  return false; // pseudo-classes and other complex selectors: never match
}

export const el = (tag, attrs, children, opts) => new FakeElement(tag, attrs, children, opts);
export const text = (v) => new FakeText(v);

/** A document around a <body>. options: title, url, viewport [w, h]. */
export function makeDocument(body, options = {}) {
  const html = el("html", {}, [el("head"), body]);
  FakeElement.root = html;
  FakeElement.focused = null;
  return {
    html,
    body,
    title: options.title || "",
    url: options.url || "https://page.test/",
    viewport: options.viewport || [1280, 800]
  };
}

/** Load the real content.js against a fake document. */
// opts.dom stands in for chrome.dom (openOrClosedShadowRoot) when a test
// supplies it; without it the script has no way to read closed shadow roots.
export function loadContentScript(doc, opts = {}) {
  const listeners = [];
  const window = { innerWidth: doc.viewport[0], innerHeight: doc.viewport[1] };
  const document = {
    body: doc.body,
    documentElement: doc.html,
    get title() {
      return doc.title;
    },
    get activeElement() {
      return doc.activeElement || FakeElement.focused || doc.body;
    },
    hasFocus: () => doc.hasFocus !== false,
    // doc.execCommand(command, value, document) stands in for the browser's
    // editing commands when a test supplies one; otherwise nothing happens.
    execCommand: (command, _ui, value) => (typeof doc.execCommand === "function" ? doc.execCommand(command, value, document) : false),
    getSelection: () => selection,
    querySelector: (s) => doc.html.querySelector(s),
    querySelectorAll: (s) => doc.html.querySelectorAll(s),
    getElementById: (id) => doc.html.querySelectorAll("*").find((e) => e.id === id) || null,
    // doc.hitAt(x, y) decides what is under a point; <body> when a test does not say.
    elementFromPoint: (x, y) => (doc.hitAt ? doc.hitAt(x, y) : doc.body),
    createRange: () => ({
      node: null,
      selectNodeContents(n) {
        this.node = n;
      },
      getBoundingClientRect() {
        return (this.node && this.node.rect) || { width: 50, height: 10 };
      }
    })
  };
  // One selection for the page: the ranges a script added, nothing more.
  const selection = {
    ranges: [],
    get rangeCount() {
      return this.ranges.length;
    },
    removeAllRanges() {
      this.ranges = [];
    },
    addRange(r) {
      this.ranges.push(r);
    },
    getRangeAt(i) {
      return this.ranges[i];
    }
  };
  window.getSelection = () => selection;
  doc.selection = selection;
  // opts.sendMessage(message) answers chrome.runtime.sendMessage (the
  // worker); without it a message gets no answer.
  const runtime = {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    lastError: undefined,
    sendMessage(message, callback) {
      const answer = Promise.resolve(typeof opts.sendMessage === "function" ? opts.sendMessage(message) : undefined);
      if (typeof callback !== "function") return answer;
      answer.then(
        (r) => callback(r),
        () => {
          runtime.lastError = { message: "no answer" };
          callback(undefined);
          runtime.lastError = undefined;
        }
      );
      return undefined;
    }
  };
  const chrome = { runtime, ...(opts.dom ? { dom: opts.dom } : {}) };
  // DOM events on the document (what a page script dispatches).
  const docListeners = new Map();
  document.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  };
  document.removeEventListener = (type, fn) => {
    if (docListeners.has(type)) docListeners.get(type).delete(fn);
  };
  document.dispatchEvent = (event) => {
    for (const fn of Array.from(docListeners.get(event.type) || [])) fn(event);
    return true;
  };
  // cursor and visibility are inherited in a browser: a <span> inside a
  // cursor:pointer button computes to pointer too. Model that, or the tests
  // cannot see what a real page does to the "clickable div" rule.
  const getComputedStyle = (e) => {
    const s = { ...e.style };
    for (const prop of ["cursor", "visibility"]) {
      let n = e;
      while (n && n.nodeType === 1 && !(n.own && prop in n.own)) n = n.parentNode;
      if (n && n.nodeType === 1) s[prop] = n.own[prop];
    }
    return s;
  };
  const CSS = { escape: (s) => String(s) };
  const location = { href: doc.url };
  class HTMLInputElement {}
  class HTMLTextAreaElement {}
  class Event {
    constructor(type, init = {}) {
      Object.assign(this, init);
      this.type = type;
      this.defaultPrevented = false;
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
  }
  class InputEvent extends Event {}
  const src = fs.readFileSync(CONTENT_JS, "utf8");
  const fn = new Function("window", "document", "chrome", "getComputedStyle", "CSS", "location", "HTMLInputElement", "HTMLTextAreaElement", "Event", "InputEvent", src);
  fn(window, document, chrome, getComputedStyle, CSS, location, HTMLInputElement, HTMLTextAreaElement, Event, InputEvent);
  return {
    window,
    document,
    api: window.__unblockedChrome,
    /** Deliver a message as chrome.tabs.sendMessage would; resolves with the response. */
    send(message, sender = { id: "familiar-test-extension-id" }) {
      return new Promise((resolve) => {
        let answered = false;
        const reply = (r) => {
          answered = true;
          resolve(r);
        };
        for (const l of listeners) {
          const keep = l(message, sender, reply);
          if (answered) return;
          if (keep !== true) continue;
        }
        if (!answered) resolve(undefined);
      });
    }
  };
}
