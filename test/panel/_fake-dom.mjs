// A very small fake DOM, just enough to run panel.js and llm.js in node and
// see that they wire up, render and react without throwing. It knows nothing
// about HTML parsing on purpose: elements with an id are created from the
// page's markup by a regex, everything else through createElement.

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
    this.defaultPrevented = false;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
}

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _list() {
    return String(this.el.className || "").split(/\s+/).filter(Boolean);
  }
  add(...c) {
    this.el.className = Array.from(new Set([...this._list(), ...c])).join(" ");
  }
  remove(...c) {
    this.el.className = this._list().filter((x) => !c.includes(x)).join(" ");
  }
  contains(c) {
    return this._list().includes(c);
  }
}

export class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.dataset = {};
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this._text = "";
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.classList = new FakeClassList(this);
  }
  get id() {
    return this.attributes.id || "";
  }
  set id(v) {
    this.attributes.id = String(v);
    if (this.ownerDocument) this.ownerDocument._ids.set(String(v), this);
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  get firstChild() {
    return this.children[0] || null;
  }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c, ref) {
    c.parentNode = this;
    const i = this.children.indexOf(ref);
    if (i < 0) this.children.push(c);
    else this.children.splice(i, 0, c);
    return c;
  }
  removeChild(c) {
    this.children = this.children.filter((x) => x !== c);
    c.parentNode = null;
    return c;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  click() {
    this.clicked = (this.clicked || 0) + 1;
    return this.dispatch("click");
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "id") this.id = v;
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type, init = {}) {
    const ev = new FakeEvent(type, init);
    for (const fn of this.listeners[type] || []) fn(ev);
    return ev;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  querySelectorAll(sel) {
    const tag = String(sel).toUpperCase();
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c.tagName === tag) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  /** Every descendant's text, for assertions. */
  allText() {
    return this.textContent;
  }
}

export function fakeDocument(html) {
  const doc = {
    _ids: new Map(),
    activeElement: null,
    createElement: (tag) => new FakeElement(tag, doc),
    createTextNode: (t) => {
      const n = new FakeElement("#text", doc);
      n._text = String(t);
      return n;
    },
    getElementById: (id) => doc._ids.get(id) || null,
    querySelector: (sel) => (sel === ".wrap" ? doc._ids.get("__wrap") || null : null),
    body: null
  };
  doc.body = new FakeElement("body", doc);
  const re = /<([a-z0-9]+)\b([^>]*?)\bid="([^"]+)"([^>]*)>/gi;
  let m;
  while ((m = re.exec(html))) {
    const el = new FakeElement(m[1], doc);
    el.id = m[3];
    const attrs = `${m[2]} ${m[4]}`;
    if (/\shidden(\s|$|>)/.test(` ${attrs} `)) el.hidden = true;
    const type = attrs.match(/type="([^"]+)"/);
    if (type) el.type = type[1];
    doc.body.appendChild(el);
  }
  return doc;
}
