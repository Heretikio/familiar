// Recorder capture script: runs in every frame at document_start (classic
// content script, isolated world).
//
// While the service worker says a recording is on, it turns what the person
// does into behavior events, each carrying the tool call that would replay
// it, plus a sampled cursor track. Times are epoch ms; the offscreen
// document moves them to the recording's shared clock.
//
// It never reads chrome.storage and answers no messages except its own
// recording_state notice.

(() => {
  // One live copy per frame. A copy left from before the extension was
  // reloaded is orphaned (its chrome.runtime is gone) and must not stop a
  // fresh one from running: the recorder injects one into pages that were
  // already open when it starts.
  const alive = () => {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  };
  if (window.__familiarRecorderLoaded && typeof window.__familiarRecorderAlive === "function" && window.__familiarRecorderAlive()) return;
  window.__familiarRecorderLoaded = true;
  window.__familiarRecorderAlive = alive;

  let on = false;

  const CURSOR_EVERY_MS = 50;
  const CURSOR_BATCH = 40;
  const CURSOR_FLUSH_MS = 700;
  const EFFECT_WINDOW_MS = 700;
  const WHEEL_QUIET_MS = 300;
  const DRAG_PX = 8;
  const HOVER_PX = 8;
  const HOVER_DWELL_MS = 350;
  const CLICK_AFTER_DRAG_MS = 200;

  // ---- messaging -----------------------------------------------------------

  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg, () => void chrome.runtime.lastError);
    } catch {
      // The extension was reloaded; this frame's script is orphaned.
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.__familiar === "recording_state") setOn(!!msg.on);
    return undefined;
  });

  try {
    chrome.runtime.sendMessage({ __familiar: "recorder_hello" }, (reply) => {
      if (chrome.runtime.lastError) return;
      if (reply && typeof reply.on === "boolean") setOn(reply.on);
    });
  } catch {}

  let flushTimer = null;
  function setOn(value) {
    if (value === on) return;
    on = value;
    if (on) {
      flushTimer = setInterval(sendCursorBatch, CURSOR_FLUSH_MS);
    } else {
      clearInterval(flushTimer);
      flushTimer = null;
      sendCursorBatch();
      cursorBuf = [];
      clearTimeout(hoverTimer);
      clearTimeout(wheelTimer);
      wheel = null;
      press = null;
    }
  }

  const viewport = () => ({ vw: window.innerWidth, vh: window.innerHeight });

  // ---- element anchors -----------------------------------------------------

  const IMPLIED_ROLE = { a: "link", button: "button", input: "textbox", textarea: "textbox", select: "combobox", img: "img" };
  // Attributes copied into an anchor's attrs, by what they tell a reader.
  const KEPT_ATTRS = [].concat(
    ["id", "class", "name", "type"], // identity of the element
    ["role", "aria-label", "aria-labelledby"], // accessibility
    ["href", "placeholder", "autocomplete"], // what it points to or asks for
    ["data-testid", "data-test"] // hooks left for test tools
  );

  // Text typed into a password field, or a field whose autocomplete asks for
  // a password or a one-time code, is never sent: only its length. Same rule
  // and placeholder as familiar/secret-field.js.
  const SECRET_AUTOCOMPLETE = /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i;
  function secretField(el) {
    const type = String((el && (el.type || el.getAttribute("type"))) || "").trim().toLowerCase();
    return type === "password" || SECRET_AUTOCOMPLETE.test(String((el && el.getAttribute("autocomplete")) || ""));
  }
  function hiddenText(text) {
    const n = Array.from(String(text ?? "")).length;
    return `(typed ${n} character${n === 1 ? "" : "s"}, hidden)`;
  }

  const cut = (s, n) => (s.length > n ? s.slice(0, n) : s);
  const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();

  function cssEscape(v) {
    if (window.CSS && typeof CSS.escape === "function") return CSS.escape(v);
    return String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
  }

  function attrQuote(v) {
    return '"' + String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }

  function selectorFor(el) {
    if (el.id) return "#" + cssEscape(el.id);
    for (const a of ["data-testid", "data-test"]) {
      const v = el.getAttribute(a);
      if (v) return `${el.tagName.toLowerCase()}[${a}=${attrQuote(v)}]`;
    }
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth++) {
      if (depth > 0 && node.id) {
        parts.unshift("#" + cssEscape(node.id));
        break;
      }
      const tag = node.tagName.toLowerCase();
      let part = tag;
      const role = node.getAttribute("role");
      if (role) part += `[role=${attrQuote(role)}]`;
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  }

  function accessibleName(el) {
    const label = el.getAttribute("aria-label");
    if (label && label.trim()) return squash(label);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const text = by
        .split(/\s+/)
        .map((id) => {
          const ref = document.getElementById(id);
          return ref ? squash(ref.textContent) : "";
        })
        .filter(Boolean)
        .join(" ");
      if (text) return text;
    }
    for (const a of ["title", "alt"]) {
      const v = el.getAttribute(a);
      if (v && v.trim()) return squash(v);
    }
    if (el.tagName === "INPUT" && el.labels && el.labels.length) {
      const t = squash(el.labels[0].textContent);
      if (t) return t;
    }
    const own = squash(el.innerText !== undefined ? el.innerText : el.textContent);
    return own ? cut(own, 80) : "";
  }

  function openingTag(el) {
    let s = "<" + el.tagName.toLowerCase();
    if (el.id) s += ` id="${el.id}"`;
    const role = el.getAttribute("role");
    if (role) s += ` role="${role}"`;
    const cls = typeof el.className === "string" ? el.className.trim() : "";
    if (cls) s += ` class="${cut(cls, 40)}"`;
    return s + ">";
  }

  function anchorFor(target) {
    let el = target;
    if (el && el.nodeType !== 1) el = el.parentElement;
    if (!el || el.nodeType !== 1) return undefined;
    const a = {};
    try {
      a.selector = selectorFor(el);
    } catch {}
    const role = el.getAttribute("role") || IMPLIED_ROLE[el.tagName.toLowerCase()];
    if (role) a.role = role;
    const name = accessibleName(el);
    if (name) a.name = name;
    const text = squash(el.innerText !== undefined ? el.innerText : el.textContent);
    if (text) a.text = cut(text, 120);
    a.tag = el.tagName.toLowerCase();
    const kept = KEPT_ATTRS.map((k) => [k, el.getAttribute(k)]).filter(([, v]) => v);
    if (kept.length) a.attrs = Object.fromEntries(kept.map(([k, v]) => [k, cut(v, 80)]));
    const path = [];
    for (let p = el.parentElement; p && path.length < 6; p = p.parentElement) path.unshift(openingTag(p));
    if (path.length) a.path = path;
    return a;
  }

  // ---- event plumbing ------------------------------------------------------

  function modifierString(ev, { withAlt }) {
    const names = [];
    if (ev.ctrlKey) names.push("ctrl");
    if (withAlt && ev.altKey) names.push("alt");
    if (ev.shiftKey) names.push("shift");
    if (ev.metaKey) names.push("cmd");
    return names.join("+");
  }

  function emit(fields) {
    send({ __familiar: "behavior_event", ...viewport(), ...fields });
  }

  // Short text form of an element for the effect lists: tag, role, label.
  function elementSummary(el) {
    const parts = [el.tagName.toLowerCase()];
    const role = el.getAttribute("role");
    if (role) parts[0] += `[role=${role}]`;
    const label = el.getAttribute("aria-label") || cut(squash(el.textContent), 40);
    if (label) parts.push(label);
    return parts.join(" ");
  }

  const EFFECT_LIST_MAX = 8;

  // Keep at most EFFECT_LIST_MAX element summaries from a node list.
  function takeElements(nodes, into) {
    for (const node of nodes) {
      if (into.length >= EFFECT_LIST_MAX) return;
      if (node.nodeType === 1 /* element */) into.push(elementSummary(node));
    }
  }

  // Send `fields` once a short window after the action has passed, with an
  // `effect` describing what the page did in that window (elements that
  // appeared or went away, a new URL), when it did anything.
  // Events waiting out their effect window, each a function that sends it
  // now. A click that leaves the page (a link to another document) would
  // otherwise be lost with the page: they are all sent as the page goes.
  const waiting = new Set();
  function sendWaiting() {
    for (const send of Array.from(waiting)) send(true);
  }
  try {
    if (typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", sendWaiting, true);
      window.addEventListener("beforeunload", sendWaiting, true);
    }
  } catch {}

  function emitWithEffect(fields) {
    const startUrl = location.href;
    const seen = { added: [], removed: [] };
    const absorb = (batch) => {
      for (const rec of batch) {
        takeElements(rec.addedNodes, seen.added);
        takeElements(rec.removedNodes, seen.removed);
      }
    };
    let watcher;
    try {
      watcher = new MutationObserver(absorb);
      watcher.observe(document, { childList: true, subtree: true });
    } catch {
      watcher = undefined;
    }
    let sent = false;
    const send = (leaving = false) => {
      if (sent) return;
      sent = true;
      waiting.delete(send);
      clearTimeout(timer);
      if (watcher) {
        try {
          if (typeof watcher.takeRecords === "function") absorb(watcher.takeRecords());
          watcher.disconnect();
        } catch {}
      }
      const effect = {};
      for (const key of ["added", "removed"]) if (seen[key].length > 0) effect[key] = seen[key];
      if (startUrl !== location.href) effect.urlChanged = location.href;
      // The page is going away (it navigated, or the tab is closing).
      if (leaving) effect.leftPage = true;
      emit(Object.keys(effect).length === 0 ? fields : { ...fields, effect });
    };
    const timer = setTimeout(() => send(false), EFFECT_WINDOW_MS);
    waiting.add(send);
  }

  function clickEvent(action, ev, extra = {}) {
    const input = { action, coordinate: [Math.round(ev.clientX), Math.round(ev.clientY)] };
    const mods = modifierString(ev, { withAlt: false });
    if (mods) input.modifiers = mods;
    return { t: Date.now(), action, anchor: anchorFor(ev.target), command: { tool: "computer", input }, ...extra };
  }

  // ---- clicks ----------------------------------------------------------------

  let lastDragEnd = 0;

  document.addEventListener(
    "click",
    (ev) => {
      if (!on) return;
      if (ev.altKey) {
        // Alt is the "show, do not do" key: record the intent and keep the
        // click away from the page.
        ev.preventDefault();
        ev.stopImmediatePropagation();
        const input = { action: "left_click", coordinate: [Math.round(ev.clientX), Math.round(ev.clientY)] };
        const mods = modifierString(ev, { withAlt: false });
        if (mods) input.modifiers = mods;
        emit({ t: Date.now(), action: "left_click", anchor: anchorFor(ev.target), suppressed: true, command: { tool: "computer", input } });
        return;
      }
      if (ev.detail >= 3) {
        emit(clickEvent("triple_click", ev));
        return;
      }
      if (ev.detail === 2) return; // the dblclick listener records it
      if (Date.now() - lastDragEnd < CLICK_AFTER_DRAG_MS) return;
      emitWithEffect(clickEvent("left_click", ev));
    },
    true
  );

  document.addEventListener(
    "contextmenu",
    (ev) => {
      if (on) emit(clickEvent("right_click", ev));
    },
    true
  );

  document.addEventListener(
    "dblclick",
    (ev) => {
      if (on) emit(clickEvent("double_click", ev));
    },
    true
  );

  // ---- keys and typing -------------------------------------------------------

  document.addEventListener(
    "keydown",
    (ev) => {
      if (!on || ev.isComposing) return;
      const special = ev.key === "Enter" || ev.key === "Tab" || ev.key === "Escape";
      if (!special && !ev.ctrlKey && !ev.metaKey) return;
      if (["Control", "Meta", "Shift", "Alt"].includes(ev.key)) return;
      const key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
      const mods = modifierString(ev, { withAlt: true });
      const text = mods ? `${mods}+${key}` : key;
      emitWithEffect({ t: Date.now(), action: "key", anchor: anchorFor(ev.target), command: { tool: "computer", input: { action: "key", text } } });
    },
    true
  );

  document.addEventListener(
    "change",
    (ev) => {
      if (!on) return;
      const el = ev.target;
      if (!el || !["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) return;
      const secret = el.tagName === "INPUT" && secretField(el);
      const value = secret ? hiddenText(el.value) : cut(String(el.value ?? ""), 200);
      const fields = { t: Date.now(), action: "type", anchor: anchorFor(el), command: { tool: "computer", input: { action: "type", text: value } } };
      if (secret) fields.secret = true;
      emitWithEffect(fields);
    },
    true
  );

  // ---- scrolling -------------------------------------------------------------

  let wheel = null;
  let wheelTimer = null;

  function finishWheel() {
    const w = wheel;
    wheel = null;
    if (!w || !on) return;
    const vertical = Math.abs(w.dy) >= Math.abs(w.dx);
    const delta = vertical ? w.dy : w.dx;
    if (!delta) return;
    const direction = vertical ? (delta > 0 ? "down" : "up") : delta > 0 ? "right" : "left";
    const amount = Math.min(10, Math.max(1, Math.round(Math.abs(delta) / 100)));
    emit({
      t: w.t,
      vw: w.vw,
      vh: w.vh,
      action: "scroll",
      anchor: w.anchor,
      command: { tool: "computer", input: { action: "scroll", coordinate: [w.x, w.y], scroll_direction: direction, scroll_amount: amount } }
    });
  }

  document.addEventListener(
    "wheel",
    (ev) => {
      if (!on) return;
      // Lines and pages are turned into pixels so 100 px is one tick.
      const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? window.innerHeight : 1;
      if (!wheel) {
        wheel = { t: Date.now(), x: Math.round(ev.clientX), y: Math.round(ev.clientY), dx: 0, dy: 0, anchor: anchorFor(ev.target), ...viewport() };
      }
      wheel.dx += ev.deltaX * unit;
      wheel.dy += ev.deltaY * unit;
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(finishWheel, WHEEL_QUIET_MS);
    },
    { capture: true, passive: true }
  );

  // ---- pointer: cursor track, drags, hovers -----------------------------------

  let cursorBuf = [];
  let lastSample = 0;
  let press = null; // { x, y, t, target, dragging }
  let dwell = null; // { x, y, el }
  let hoverTimer = null;

  function sendCursorBatch() {
    if (!cursorBuf.length) return;
    const points = cursorBuf;
    cursorBuf = [];
    send({ __familiar: "cursor_batch", points, ...viewport() });
  }

  function sample(ev) {
    const now = Date.now();
    if (now - lastSample < CURSOR_EVERY_MS) return;
    lastSample = now;
    cursorBuf.push({ t: now, x: Math.round(ev.clientX), y: Math.round(ev.clientY) });
    if (cursorBuf.length >= CURSOR_BATCH) sendCursorBatch();
  }

  function hoverCheck(ev) {
    const x = ev.clientX;
    const y = ev.clientY;
    if (dwell && Math.hypot(x - dwell.x, y - dwell.y) <= HOVER_PX) return;
    dwell = { x, y, el: null };
    clearTimeout(hoverTimer);
    const here = dwell;
    hoverTimer = setTimeout(() => {
      if (!on || dwell !== here) return;
      const el = document.elementFromPoint(here.x, here.y);
      if (!el || el === document.body || el === document.documentElement) return;
      if (el === here.el) return;
      here.el = el;
      emit({
        t: Date.now(),
        action: "hover",
        inferred: true,
        anchor: anchorFor(el),
        command: { tool: "computer", input: { action: "hover", coordinate: [Math.round(here.x), Math.round(here.y)] } }
      });
    }, HOVER_DWELL_MS);
  }

  document.addEventListener(
    "pointerdown",
    (ev) => {
      if (!on || !ev.isPrimary || ev.button !== 0) return;
      press = { x: ev.clientX, y: ev.clientY, t: Date.now(), target: ev.target, dragging: false };
      clearTimeout(hoverTimer);
      dwell = null;
    },
    true
  );

  document.addEventListener(
    "pointermove",
    (ev) => {
      if (!on || !ev.isPrimary) return;
      sample(ev);
      if (press && ev.buttons & 1) {
        if (!press.dragging && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > DRAG_PX) press.dragging = true;
        return;
      }
      hoverCheck(ev);
    },
    { capture: true, passive: true }
  );

  document.addEventListener(
    "pointerup",
    (ev) => {
      if (!on || !ev.isPrimary) return;
      const p = press;
      press = null;
      if (!p || !p.dragging) return;
      const now = Date.now();
      lastDragEnd = now;
      emitWithEffect({
        t: p.t,
        action: "left_click_drag",
        inferred: true,
        anchor: anchorFor(ev.target),
        t_down: p.t,
        t_up: now,
        command: {
          tool: "computer",
          input: {
            action: "left_click_drag",
            start_coordinate: [Math.round(p.x), Math.round(p.y)],
            coordinate: [Math.round(ev.clientX), Math.round(ev.clientY)]
          }
        }
      });
    },
    true
  );

  document.addEventListener(
    "pointercancel",
    () => {
      press = null;
    },
    true
  );
})();
