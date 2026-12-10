// Page-side input for the Firefox port.
//
// Firefox has no debugger/CDP API, so the mouse and keyboard events Familiar
// sends as Input.dispatchMouseEvent / Input.dispatchKeyEvent / Input.insertText
// are replayed here as ordinary DOM events at the same coordinates. Clicks
// land on the element at the point and type into the focused control, so the
// tools behave as they do in Chromium for the great majority of pages. The
// events are untrusted (isTrusted is false); pages that check it can tell.

(function () {
  const FLAG = "__familiarFirefoxInputLoaded";
  if (window[FLAG]) return;
  window[FLAG] = true;

  // Dialogs: the page-side wrapper (installed by fireshim.js in a tab an
  // agent is driving) reports what it answered through a DOM event; pass it to
  // the worker so Familiar's own dialog state and handle_dialog still work.
  // Nothing is wrapped here, so a tab the person browses keeps its dialogs.
  document.addEventListener(
    "familiar:dialog",
    (event) => {
      const d = (event && event.detail) || {};
      try {
        chrome.runtime.sendMessage({
          __familiarFirefoxDialog: true,
          type: String(d.type || "alert"),
          message: String(d.message || ""),
          defaultPrompt: String(d.defaultPrompt || ""),
          pageGot: String(d.pageGot || "")
        });
      } catch {}
    },
    true
  );

  const MODS = (mask) => ({
    altKey: !!(mask & 1),
    ctrlKey: !!(mask & 2),
    metaKey: !!(mask & 4),
    shiftKey: !!(mask & 8)
  });

  const FOCUSABLE =
    'a[href],button,input,textarea,select,summary,[contenteditable=""],[contenteditable="true"],[tabindex]';

  function isEditable(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "textarea") return true;
    if (tag === "input") {
      const type = (el.type || "text").toLowerCase();
      return !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color", "image"].includes(type);
    }
    return !!el.isContentEditable;
  }

  function focusable(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      tag === "button" ||
      (tag === "a" && el.hasAttribute("href")) ||
      el.isContentEditable ||
      el.hasAttribute("tabindex")
    );
  }

  // An element's shadow root, closed ones too: Firefox lets an extension see
  // them through openOrClosedShadowRoot.
  function shadowRootOf(el) {
    if (!el) return null;
    if (el.shadowRoot) return el.shadowRoot;
    try {
      return el.openOrClosedShadowRoot || null;
    } catch {
      return null;
    }
  }

  // A same-origin frame's document, or null.
  function frameDocument(el) {
    const tag = el && el.tagName && el.tagName.toLowerCase();
    if (tag !== "iframe" && tag !== "frame") return null;
    try {
      return el.contentDocument || null;
    } catch {
      return null;
    }
  }

  /**
   * The element a real click at (x, y) would reach, with the point in that
   * element's own viewport. document.elementFromPoint stops at a shadow host
   * or an <iframe>, and an event dispatched there never enters the shadow
   * tree or the frame, so the hit test goes down through shadow roots (closed
   * ones too) and same-origin frames, as the content script's ref check does.
   * Returns { el, x, y, win }.
   */
  function pointHit(x, y) {
    let doc = document;
    let win = window;
    let lx = x;
    let ly = y;
    let el = null;
    for (let depth = 0; depth < 8; depth++) {
      let top = null;
      try {
        top = doc.elementFromPoint(lx, ly);
      } catch {}
      if (!top) break;
      for (let level = 0; level < 8; level++) {
        const root = shadowRootOf(top);
        if (!root || typeof root.elementFromPoint !== "function") break;
        let inner = null;
        try {
          inner = root.elementFromPoint(lx, ly);
        } catch {}
        if (!inner || inner === top) break;
        top = inner;
      }
      el = top;
      const inner = frameDocument(top);
      if (!inner) break;
      let box;
      try {
        box = top.getBoundingClientRect();
      } catch {
        break;
      }
      let padX = 0;
      let padY = 0;
      try {
        const cs = (win.getComputedStyle || getComputedStyle)(top);
        padX = parseFloat(cs.paddingLeft) || 0;
        padY = parseFloat(cs.paddingTop) || 0;
      } catch {}
      lx = lx - box.left - (top.clientLeft || 0) - padX;
      ly = ly - box.top - (top.clientTop || 0) - padY;
      doc = inner;
      win = inner.defaultView || win;
    }
    // Outside the viewport: fall back to the body so keys still work.
    if (!el) return { el: document.body || document.documentElement, x, y, win: window };
    return { el, x: lx, y: ly, win };
  }

  // The parent in the flat tree: a slotted node's slot, else its parent, else
  // the host of the shadow root it sits at the top of.
  function flatParent(n) {
    if (!n) return null;
    let slot = null;
    try {
      slot = n.assignedSlot || n.openOrClosedAssignedSlot || null;
    } catch {}
    if (slot) return slot;
    const p = n.parentNode;
    if (p && p.nodeType === 11) return p.host || null;
    return p || null;
  }

  // What a press on el focuses: el or the nearest focusable element around it
  // (a <span> inside a <button> focuses the button), shadow trees included.
  function focusTargetFor(el) {
    for (let n = el, guard = 0; n && n.tagName && guard < 200; n = flatParent(n), guard++) {
      const tag = n.tagName.toLowerCase();
      if (tag === "body" || tag === "html") return null;
      if (focusable(n)) return n;
    }
    return null;
  }

  // The element that has the keyboard focus, inside shadow trees and
  // same-origin frames (document.activeElement stops at the host or frame).
  function deepActive() {
    let el = document.activeElement;
    for (let guard = 0; el && guard < 16; guard++) {
      const root = shadowRootOf(el);
      if (root && root.activeElement) {
        el = root.activeElement;
        continue;
      }
      const inner = frameDocument(el);
      if (inner && inner.activeElement) {
        el = inner.activeElement;
        continue;
      }
      break;
    }
    return el;
  }

  const docOf = (el) => (el && el.ownerDocument) || document;

  // What a real press does after mousedown, unless the page prevented it:
  // focus el or the nearest focusable element around it (shadow trees
  // included; an editor's root for a click inside a contenteditable area, with
  // the caret put at the point), or take focus away from the field that had it
  // when nothing there can take focus. hit is pointHit's answer, so the caret
  // is placed with the point in the element's own frame.
  function focusFromPress(el, hit) {
    let target = focusTargetFor(el);
    if (!target) {
      // Every element on the focus path loses it, innermost first: the field,
      // then the <iframe> or shadow host around it, so a press outside a
      // frame leaves the page's own body with the focus, as a real one does.
      const path = [];
      let was = document.activeElement;
      for (let guard = 0; was && guard < 16; guard++) {
        path.push(was);
        const root = shadowRootOf(was);
        if (root && root.activeElement) {
          was = root.activeElement;
          continue;
        }
        const inner = frameDocument(was);
        if (inner && inner.activeElement) {
          was = inner.activeElement;
          continue;
        }
        break;
      }
      for (const one of path.reverse()) {
        const d = docOf(one);
        if (one === d.body || one === d.documentElement || typeof one.blur !== "function") continue;
        try {
          one.blur();
        } catch {}
      }
      return;
    }
    if (target.isContentEditable) {
      while (target.parentElement && target.parentElement.isContentEditable) target = target.parentElement;
    }
    if (deepActive() !== target) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        try {
          target.focus();
        } catch {}
      }
    }
    const d = docOf(target);
    if (!target.isContentEditable || typeof d.caretPositionFromPoint !== "function") return;
    try {
      const pos = d.caretPositionFromPoint(hit.x, hit.y);
      if (!pos || !pos.offsetNode || !target.contains(pos.offsetNode)) return;
      const range = d.createRange();
      range.setStart(pos.offsetNode, pos.offset);
      range.collapse(true);
      const sel = (d.defaultView || window).getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {}
  }

  function mouseInit(params, extra = {}) {
    const buttons = params.buttons !== undefined ? params.buttons : params.type === "mouseReleased" ? 0 : params.type === "mousePressed" ? 1 : 0;
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: params.view || window,
      clientX: params.x,
      clientY: params.y,
      screenX: (params.screenX !== undefined ? params.screenX : params.x || 0) + (window.screenX || 0),
      screenY: (params.screenY !== undefined ? params.screenY : params.y || 0) + (window.screenY || 0),
      button: params.button === "right" ? 2 : params.button === "middle" ? 1 : 0,
      buttons,
      detail: params.clickCount || 1,
      ...MODS(params.modifiers || 0),
      ...extra
    };
  }

  function fireMouse(given) {
    const type = String(given.type || "");
    // The events go to the innermost element at the point, with the point in
    // that element's own frame.
    const hit = pointHit(given.x, given.y);
    const params = { ...given, x: hit.x, y: hit.y, screenX: given.x, screenY: given.y, view: hit.win };
    if (type === "mouseWheel") {
      const el = hit.el;
      const wheel = new WheelEvent("wheel", {
        ...mouseInit(params),
        deltaX: Number(params.deltaX) || 0,
        deltaY: Number(params.deltaY) || 0,
        deltaMode: 0
      });
      el.dispatchEvent(wheel);
      if (!wheel.defaultPrevented) {
        // Scroll the nearest scrollable ancestor (or the page).
        const d = docOf(el);
        let node = el;
        while (node && node !== d.body && node !== d.documentElement) {
          const style = getComputedStyle(node);
          if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) break;
          node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
        }
        const scroller = node && node !== d.body && node !== d.documentElement ? node : null;
        if (scroller) {
          scroller.scrollBy({ left: Number(params.deltaX) || 0, top: Number(params.deltaY) || 0, behavior: "instant" });
        } else {
          (hit.win || window).scrollBy({ left: Number(params.deltaX) || 0, top: Number(params.deltaY) || 0, behavior: "instant" });
        }
      }
      return;
    }

    if (type === "mouseMoved") {
      const el = hit.el;
      el.dispatchEvent(new PointerEvent("pointermove", mouseInit(params, { pointerId: 1, pointerType: "mouse", isPrimary: true })));
      el.dispatchEvent(new MouseEvent("mousemove", mouseInit(params)));
      return;
    }

    if (type === "mousePressed") {
      const el = hit.el;
      el.dispatchEvent(new PointerEvent("pointerdown", mouseInit(params, { pointerId: 1, pointerType: "mouse", isPrimary: true })));
      const down = new MouseEvent("mousedown", mouseInit(params));
      // As in a browser, focus moves after mousedown, and not at all when the
      // page prevented it (editor toolbars do, to keep the caret).
      if (el.dispatchEvent(down)) focusFromPress(el, hit);
      return;
    }

    if (type === "mouseReleased") {
      const el = hit.el;
      el.dispatchEvent(new PointerEvent("pointerup", mouseInit(params, { pointerId: 1, pointerType: "mouse", isPrimary: true })));
      el.dispatchEvent(new MouseEvent("mouseup", mouseInit(params)));
      const count = params.clickCount || 1;
      el.dispatchEvent(new MouseEvent("click", mouseInit(params, { detail: count })));
      if (count === 2) el.dispatchEvent(new MouseEvent("dblclick", mouseInit(params, { detail: 2 })));
      if (count >= 3) {
        for (let i = 2; i <= count; i++) el.dispatchEvent(new MouseEvent("click", mouseInit(params, { detail: i })));
      }
      // A real triple click selects; an untrusted one does not, so do it here:
      // typing after a triple click then replaces the text, as it should.
      if (count >= 3 && params.button !== "right") selectAllByClick(el);
      if (params.button === "right") el.dispatchEvent(new MouseEvent("contextmenu", mouseInit(params)));
      return;
    }
  }

  /**
   * Select what a triple click would: the whole field, or the block clicked.
   * (A double click's word would need the caret at the click point, which an
   * untrusted click does not move, so it is left alone.)
   */
  function selectAllByClick(el) {
    const tag = el && el.tagName && el.tagName.toLowerCase();
    try {
      if ((tag === "input" || tag === "textarea") && isEditable(el)) {
        el.select();
        return;
      }
      const d = docOf(el);
      const range = d.createRange();
      range.selectNodeContents(el);
      const sel = (d.defaultView || window).getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {}
  }

  // Insert text the way typing does: into the focused control, with the
  // events frameworks listen for.
  function insertText(text) {
    const el = deepActive();
    const d = docOf(el);
    if (text === "" || text === undefined || text === null) return;
    if (!el || el === d.body || el === d.documentElement) {
      try {
        d.execCommand("insertText", false, text);
      } catch {}
      return;
    }
    if (el.isContentEditable) {
      try {
        d.execCommand("insertText", false, text);
        return;
      } catch {}
    }
    const tag = el.tagName && el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      const start = el.selectionStart === null ? el.value.length : el.selectionStart;
      const end = el.selectionEnd === null ? start : el.selectionEnd;
      // A maxlength stops typing at the limit, as the browser does for keys
      // a person types: only what fits goes in, whole characters only.
      const limit = typeof el.maxLength === "number" && el.maxLength >= 0 ? el.maxLength : -1;
      if (limit >= 0) {
        const room = limit - (el.value.length - (end - start));
        let fits = "";
        for (const ch of Array.from(text)) {
          if (fits.length + ch.length > room) break;
          fits += ch;
        }
        if (!fits) return;
        text = fits;
      }
      const next = el.value.slice(0, start) + text + el.value.slice(end);
      // The field's own realm (it may sit in a same-origin frame).
      const realm = (d.defaultView && d.defaultView.HTMLInputElement ? d.defaultView : null) || globalThis;
      const proto = tag === "input" ? realm.HTMLInputElement.prototype : realm.HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, next);
      else el.value = next;
      const at = start + text.length;
      try {
        el.setSelectionRange(at, at);
      } catch {}
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: text, inputType: "insertText" }));
      return;
    }
    try {
      d.execCommand("insertText", false, text);
    } catch {}
  }

  function deleteBackward(forward) {
    const el = deepActive();
    if (!isEditable(el)) return;
    if (el.isContentEditable) {
      try {
        docOf(el).execCommand(forward ? "forwardDelete" : "delete", false, null);
      } catch {}
      return;
    }
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    if (start === end) {
      if (forward) {
        if (start >= el.value.length) return;
        el.setSelectionRange(start, start + 1);
      } else {
        if (start <= 0) return;
        el.setSelectionRange(start - 1, start);
      }
    }
    insertText("");
    // insertText("") returns early; replace the selection by hand.
    const a = el.selectionStart;
    const b = el.selectionEnd;
    if (a !== b) {
      const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, "value")?.set;
      const next = el.value.slice(0, a) + el.value.slice(b);
      if (setter) setter.call(el, next);
      else el.value = next;
      el.setSelectionRange(a, a);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: forward ? "deleteContentForward" : "deleteContentBackward" }));
    }
  }

  function submitOrNewline(el) {
    const tag = el && el.tagName && el.tagName.toLowerCase();
    if (tag === "textarea" || (el && el.isContentEditable)) {
      insertText("\n");
      return;
    }
    const form = el && el.form;
    if (form) {
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.submit();
      return;
    }
    if (el && tag === "input") {
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function moveFocus(backwards) {
    const all = [...document.querySelectorAll(FOCUSABLE)].filter((el) => {
      if (el.disabled || el.hidden) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!all.length) return;
    const at = all.indexOf(document.activeElement);
    const next = at === -1 ? all[0] : all[(at + (backwards ? -1 : 1) + all.length) % all.length];
    try {
      next.focus();
    } catch {}
  }

  function fireKey(params) {
    const type = String(params.type || "");
    const active = deepActive();
    const target = active && active !== document.body ? active : document.body;
    const key = params.key || "";
    const init = {
      key,
      code: params.code || "",
      keyCode: params.windowsVirtualKeyCode || 0,
      which: params.windowsVirtualKeyCode || 0,
      location: 0,
      repeat: false,
      isComposing: false,
      bubbles: true,
      cancelable: true,
      composed: true,
      ...MODS(params.modifiers || 0)
    };
    if (type === "keyUp") {
      target.dispatchEvent(new KeyboardEvent("keyup", init));
      return;
    }
    if (type === "char") {
      insertText(params.text || key);
      return;
    }
    const down = new KeyboardEvent("keydown", init);
    const notPrevented = target.dispatchEvent(down);
    if (type === "keyDown" && (params.text || key.length === 1)) {
      target.dispatchEvent(new KeyboardEvent("keypress", init));
    }
    if (!notPrevented) return;
    // Enter comes with the text "\r" (as Chromium wants it): it is a key with a
    // default action (submit, or a new line), not text to insert.
    if (type === "keyDown" && params.text && params.text !== "\r") {
      insertText(params.text);
      return;
    }
    if (key === "Enter") submitOrNewline(target);
    else if (key === "Tab") moveFocus(!!(params.modifiers & 8));
    else if (key === "Backspace") deleteBackward(false);
    else if (key === "Delete") deleteBackward(true);
  }

  function handle(message) {
    const method = message.method;
    const params = message.params || {};
    switch (method) {
      case "Input.dispatchMouseEvent":
        fireMouse(params);
        return {};
      case "Input.dispatchKeyEvent":
        fireKey(params);
        return {};
      case "Input.insertText":
        insertText(params.text || "");
        return {};
      case "Input.dispatchTouchEvent": {
        const point = (params.touchPoints && params.touchPoints[0]) || {};
        if (params.type === "touchStart") fireMouse({ type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1, buttons: 1 });
        else if (params.type === "touchEnd") fireMouse({ type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1, buttons: 0 });
        return {};
      }
      case "Input.synthesizeTapGesture":
        fireMouse({ type: "mousePressed", x: params.x, y: params.y, button: "left", clickCount: 1, buttons: 1 });
        fireMouse({ type: "mouseReleased", x: params.x, y: params.y, button: "left", clickCount: 1, buttons: 0 });
        return {};
      case "Input.synthesizeScrollGesture":
        fireMouse({ type: "mouseWheel", x: params.x, y: params.y, deltaX: -(params.xDistance || 0), deltaY: -(params.yDistance || 0) });
        return {};
      case "Input.dispatchDragEvent": {
        const hit = pointHit(params.x, params.y);
        const el = hit.el;
        const dt = new DataTransfer();
        const items = (params.data && params.data.items) || [];
        for (const item of items) {
          if (item.mimeType && item.data) dt.setData(item.mimeType, item.data);
        }
        const type = params.type === "dragEnter" ? "dragenter" : params.type === "dragOver" ? "dragover" : params.type === "drop" ? "drop" : "drag";
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: hit.x, clientY: hit.y }));
        return {};
      }
      case "SetDocumentContent": {
        if (typeof params.html === "string") document.documentElement.innerHTML = params.html;
        return {};
      }
      case "QuerySelector": {
        const el = document.querySelector(params.selector || "");
        return el ? { nodeId: 1, ok: true } : { nodeId: 0, ok: false };
      }
      case "SetFileInputFiles":
        return { ok: false, error: "Attaching files by path is not available in the Firefox port; set the file input from the page instead." };
      case "HandleJavaScriptDialog":
        return {};
      default:
        return {};
    }
  }

  chrome.runtime.onMessage.addListener((msg, _from, reply) => {
    if (!msg || msg.__familiarFirefoxInput !== true) return false;
    let result;
    try {
      result = handle(msg);
    } catch (e) {
      result = { ok: false, error: String((e && e.message) || e) };
    }
    reply(result);
    return true;
  });
})();
