// Page-side half of Familiar. The worker loads this into each tab's isolated
// world and talks to it with chrome.tabs.sendMessage. It owns everything that
// needs the live DOM:
//   refs          stable "ref_N" handles for elements, kept across calls
//   read_page     the indented role/name outline of the page
//   find          matching elements by words, roles and labels
//   form_input    writing a value into a control, firing its events, reading it back
//   focus         what has focus, and whether it takes text
//   page text     the readable text of the main content
//   probes        where a ref sits on screen and what is under a point
//   uploads       tagging the element the worker attaches files to

(function () {
  // The worker may inject this file again into a page that already has it.
  const LOADED_FLAG = "__unblockedChromeLoaded";
  if (window[LOADED_FLAG]) return;
  window[LOADED_FLAG] = true;

  // ---------------------------------------------------------------- refs ----
  //
  // refStore maps "ref_N" to { weak, print }: a WeakRef to the element, so a
  // removed node can still be garbage collected, and a small fingerprint
  // (tag, role, name, nearest id) used to find the node a framework swapped
  // in for it. refOf is the reverse direction.
  const refStore = new Map();
  const refOf = new WeakMap();
  let lastRefNumber = 0;

  const tagOf = (el) => el.tagName.toLowerCase();

  // The element a ref names right now, if the ref still names that exact node.
  function liveTarget(refId) {
    const entry = refStore.get(refId);
    return entry ? entry.weak.deref() : undefined;
  }

  // The ref an element already holds, or null. Never hands out a new one.
  function existingRef(el) {
    const ref = refOf.get(el);
    return ref && liveTarget(ref) === el ? ref : null;
  }

  function bindRef(refId, el, print) {
    refStore.set(refId, { weak: new WeakRef(el), print });
    refOf.set(el, refId);
  }

  // hint: { role, name } when the caller already computed them.
  function getOrAssignRef(el, hint) {
    const known = existingRef(el);
    if (known) return known;
    lastRefNumber += 1;
    const ref = "ref_" + lastRefNumber;
    let print = null;
    try {
      print = familiarFingerprint(el, hint);
    } catch {}
    bindRef(ref, el, print);
    return ref;
  }

  function resolveRef(id) {
    const entry = refStore.get(id);
    if (!entry) return null;
    const node = entry.weak.deref();
    if (node && node.isConnected !== false) return node;
    // Collected or taken out of the page: look for its replacement.
    const replacement = familiarRebindRef(id);
    if (replacement) return replacement;
    if (node) return node; // detached but still alive: the caller decides
    refStore.delete(id);
    return null;
  }

  function familiarFingerprint(el, hint) {
    const holder = el.closest ? el.closest("[id]") : null;
    const pick = (key, compute) => (hint && hint[key] !== undefined ? hint[key] : compute(el));
    return {
      tag: tagOf(el),
      role: pick("role", roleOf) || "",
      name: String(pick("name", accessibleName) || "").slice(0, 100),
      anchor: holder && holder !== el ? holder.id : el.id || ""
    };
  }

  // Pure: do two fingerprints describe the same element?
  function familiarFingerprintMatches(a, b) {
    return !!a && !!b && a.tag === b.tag && a.role === b.role && a.name === b.name && a.anchor === b.anchor;
  }

  function familiarRebindRef(refId) {
    const entry = refStore.get(refId);
    const fp = entry && entry.print;
    if (!fp || !fp.name) return null; // a nameless element is too easy to mistake
    let candidates;
    try {
      candidates = document.querySelectorAll(fp.tag);
    } catch {
      return null;
    }
    if (candidates.length > 5000) return null;
    let found = null;
    for (const c of candidates) {
      // An element that already answers to another live ref is a different
      // element the caller has seen (the second "Delete" button of a list
      // whose first row was just removed), never the replacement of this one.
      const other = refOf.get(c);
      if (other && other !== refId && liveTarget(other) === c) continue;
      if (!familiarFingerprintMatches(fp, familiarFingerprint(c))) continue;
      if (found) return null; // two or more: ambiguous, the ref is stale
      found = c;
    }
    if (!found) return null;
    bindRef(refId, found, fp);
    return found;
  }

  // --------------------------------------------------------------- roles ----
  //
  // Implicit ARIA roles, written role first and expanded into lookup maps.
  const ROLE_BY_TAG = new Map();
  const ROLE_BY_INPUT_TYPE = new Map();
  function spread(map, table) {
    for (const [role, keys] of Object.entries(table)) for (const k of keys.split(" ")) map.set(k, role);
  }
  spread(ROLE_BY_TAG, {
    link: "a",
    button: "button summary",
    textbox: "input textarea",
    combobox: "select",
    img: "img",
    heading: "h1 h2 h3 h4 h5 h6",
    navigation: "nav",
    main: "main",
    banner: "header",
    contentinfo: "footer",
    complementary: "aside",
    form: "form",
    table: "table",
    row: "tr",
    columnheader: "th",
    cell: "td",
    list: "ul ol",
    listitem: "li",
    dialog: "dialog",
    group: "details",
    progressbar: "progress",
    meter: "meter",
    video: "video",
    audio: "audio",
    region: "section",
    article: "article"
  });
  spread(ROLE_BY_INPUT_TYPE, {
    checkbox: "checkbox",
    radio: "radio",
    slider: "range",
    button: "button submit reset",
    searchbox: "search",
    spinbutton: "number"
  });

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = tagOf(el);
    if (tag !== "input") return ROLE_BY_TAG.get(tag) || null;
    return ROLE_BY_INPUT_TYPE.get((el.type || "text").toLowerCase()) || "textbox";
  }

  // A property that a form control named "title", "placeholder", "alt" or
  // "type" can shadow on a <form> or <fieldset>: only a real string counts.
  function stringProp(el, name) {
    const v = el[name];
    return typeof v === "string" ? v : "";
  }

  // --------------------------------------------------------------- names ----
  //
  // Each source below either settles the name (returns a string, even an
  // empty one) or passes (returns undefined) to the next source.
  const TEXT_NAMED_TAGS = new Set("span label summary button a li th td h6 h5 h4 h3 h2 h1".split(" "));
  const NAME_SOURCES = [
    (el) => {
      const own = el.getAttribute("aria-label");
      return own ? own.trim() : undefined;
    },
    (el) => {
      const ids = el.getAttribute("aria-labelledby");
      if (!ids) return undefined;
      const parts = [];
      for (const id of ids.split(/\s+/)) {
        const t = document.getElementById(id)?.textContent?.trim();
        if (t) parts.push(t);
      }
      return parts.length ? parts.join(" ") : undefined;
    },
    (el) => stringProp(el, "placeholder").trim() || undefined,
    (el) => stringProp(el, "title").trim() || undefined,
    (el) => stringProp(el, "alt").trim() || undefined,
    (el) => {
      if (!el.id) return undefined;
      const tied = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      return tied ? tied.textContent.trim() : undefined;
    },
    (el) => {
      const wrapper = el.closest("label");
      return (wrapper && wrapper.textContent.trim()) || undefined;
    },
    (el) => {
      if (!TEXT_NAMED_TAGS.has(tagOf(el))) return undefined;
      const t = el.textContent?.trim();
      return t && t.length < 200 ? t : undefined;
    }
  ];

  function accessibleName(el) {
    for (const source of NAME_SOURCES) {
      const name = source(el);
      if (name !== undefined) return name;
    }
    return "";
  }

  // ------------------------------------------------- interactive, visible ----
  const CONTROL_TAGS = new Set(["a", "button", "input", "textarea", "select", "summary", "details"]);
  const CONTROL_ROLES = new Set([
    "button", "link", "textbox", "checkbox", "radio", "tab", "menuitem",
    "switch", "combobox", "slider", "spinbutton", "searchbox", "option"
  ]);

  function isOperable(el) {
    return (
      CONTROL_TAGS.has(tagOf(el)) ||
      CONTROL_ROLES.has(el.getAttribute("role")) ||
      el.tabIndex >= 0 ||
      !!(el.onclick || el.getAttribute("onclick")) ||
      el.contentEditable === "true"
    );
  }

  function isShown(el) {
    const cs = getComputedStyle(el);
    // No offset parent means display:none somewhere above, except for <body>
    // and for fixed boxes, which never have one.
    const detachedBox = el.offsetParent === null && tagOf(el) !== "body" && cs.position !== "fixed";
    if (detachedBox) return false;
    return cs.display !== "none" && cs.visibility !== "hidden";
  }

  // ---------------------------------------------------------- tree lines ----
  //
  // One outline entry: indent, role, quoted name, [ref], then the extras.
  // Both generateAccessibilityTree and familiarReadPage print through this, so the
  // two always agree on the format.
  const ARIA_FLAGS = [
    ["aria-expanded", "expanded"],
    ["aria-checked", "checked"],
    ["aria-selected", "selected"]
  ];
  const clip = (s, n) => String(s).substring(0, n);

  function treeLine(el, tag, role, name, ref, indent) {
    const bits = [indent + (role || "")];
    if (name) bits.push(`"${clip(name, 100)}"`);
    bits.push(`[${ref}]`);
    if (tag === "a" && el.href) bits.push(`href="${el.href}"`);
    if (tag === "img" && el.src) bits.push(`src="${clip(el.src, 100)}"`);
    if ((tag === "input" || tag === "textarea") && el.value) bits.push(`value="${clip(el.value, 100)}"`);
    if (tag === "input") bits.push(`type="${el.type || "text"}"`);
    for (const [attr, label] of ARIA_FLAGS) {
      const v = el.getAttribute(attr);
      if (v) bits.push(`${label}=${v}`);
    }
    if (el.disabled) bits.push("disabled");
    if (tag === "select") {
      const choices = [];
      for (const o of Array.from(el.options)) choices.push(`${o.selected ? "*" : " "}${o.value}="${o.textContent.trim()}"`);
      if (choices.length) bits.push(`options=[${choices.join(", ")}]`);
    }
    return bits.join(" ");
  }

  // ---------------------------------------------------------- tree walk ----
  //
  // Pre-order walk with an explicit stack. Shadow children come before light
  // children. visit(el, indent) returns the indent for el's children, SKIP to
  // leave them out, or HALT to end the whole walk.
  const NEVER_WALKED = new Set(["script", "style", "noscript", "template"]);
  const SKIP = Symbol("skip");
  const HALT = Symbol("halt");

  // The document inside a same-origin <iframe> or <frame>, or null (cross
  // origin, not loaded yet, or no frame at all).
  function frameDocument(el) {
    const tag = el && el.tagName ? tagOf(el) : "";
    if (tag !== "iframe" && tag !== "frame") return null;
    try {
      const doc = el.contentDocument;
      return doc && doc.body ? doc : null;
    } catch {
      return null;
    }
  }

  // What a walk descends into from el: its open shadow tree first, then its
  // light children, and for a same-origin frame the frame's <body>.
  function childrenOf(el) {
    const doc = frameDocument(el);
    if (doc) return [doc.body];
    return [...(el.shadowRoot ? el.shadowRoot.children : []), ...el.children];
  }

  // Where el's own viewport sits in the top page's viewport: zero for the
  // top document, the frame's content box corner (summed up the chain) for an
  // element inside same-origin frames.
  function frameOffset(el) {
    let dx = 0;
    let dy = 0;
    let win = el && el.ownerDocument ? el.ownerDocument.defaultView : null;
    for (let guard = 0; win && win !== window && guard < 10; guard++) {
      let frame = null;
      try {
        frame = win.frameElement;
      } catch {}
      if (!frame) break;
      const r = frame.getBoundingClientRect();
      dx += r.left + frame.clientLeft;
      dy += r.top + frame.clientTop;
      win = frame.ownerDocument ? frame.ownerDocument.defaultView : null;
    }
    return [dx, dy];
  }

  function walkTree(root, maxDepth, visit) {
    const stack = [{ node: root, depth: 0, indent: "" }];
    while (stack.length) {
      const { node, depth, indent } = stack.pop();
      if (depth > maxDepth || !node || node.nodeType !== 1) continue;
      if (NEVER_WALKED.has(tagOf(node))) continue;
      const inner = visit(node, indent);
      if (inner === HALT) return;
      if (inner === SKIP) continue;
      const kids = childrenOf(node);
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], depth: depth + 1, indent: inner });
    }
  }

  // Would this element get a line of its own under the given filter?
  function listed(filter, interactive, role, name) {
    if (filter === "all") return !!(role || name);
    return filter === "interactive" && interactive;
  }

  const TRUNCATION_MARK = "\n... (truncated)";

  function generateAccessibilityTree(opts = {}) {
    const mode = opts.filter || "all";
    const limit = opts.max_chars || 50000;

    let start = document.body;
    if (opts.ref_id) {
      start = resolveRef(opts.ref_id);
      if (!start) return `Error: ref_id "${opts.ref_id}" does not point to a live element. Read the page again for new refs.`;
    }

    let out = "";
    // Adds text while it fits; on overflow keeps what fits, marks the cut
    // and reports false so the walk can stop.
    const write = (piece) => {
      const room = limit - out.length;
      if (piece.length <= room) {
        out += piece;
        return true;
      }
      out += piece.substring(0, room) + TRUNCATION_MARK;
      return false;
    };

    walkTree(start, opts.depth || 15, (el, indent) => {
      const [role, name] = [roleOf(el), accessibleName(el)];
      const operable = isOperable(el);
      if (mode === "interactive" && !operable && childrenOf(el).length === 0) return SKIP;
      if (!listed(mode, operable, role, name) || !isShown(el)) return indent;
      const ref = getOrAssignRef(el, { role, name });
      if (!write(treeLine(el, tagOf(el), role, name, ref, indent) + "\n")) return HALT;
      return indent + "  ";
    });
    return out;
  }

  // ------------------------------------------------------------ page text ----
  //
  // Where the readable text usually is, most specific first; <body> otherwise.
  const MAIN_TEXT_SELECTORS = ["article", "main", '[class*="articleBody"]', '[class*="post-content"]', '[class*="entry-content"]', '[role="main"]', ".content", "#content"];
  const NOT_TEXT = "script, style, noscript, template, svg";

  function mainTextSource() {
    for (const selector of MAIN_TEXT_SELECTORS) {
      const hit = document.querySelector(selector);
      if (hit) return hit;
    }
    return document.body;
  }

  // Every text node under node, code and markup-only elements removed, runs
  // of whitespace squeezed to one space.
  function flatText(node) {
    const parts = [];
    const skip = new Set(NOT_TEXT.split(", "));
    const visit = (n) => {
      for (const child of n.childNodes) {
        if (child.nodeType === 3) parts.push(child.nodeValue);
        else if (child.nodeType === 1 && !skip.has(tagOf(child))) {
          // A cloned node would lose its shadow tree; walk the live one instead.
          if (child.shadowRoot) visit(child.shadowRoot);
          visit(child);
        }
      }
    };
    if (node.shadowRoot) visit(node.shadowRoot);
    visit(node);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  function getPageText() {
    const source = mainTextSource();
    const report = { title: document.title || "", url: location.href, sourceTag: tagOf(source), text: "" };
    report.text = flatText(source).substring(0, 100000);
    return JSON.stringify(report);
  }

  // ----------------------------------------------------------------- find ----

  // Every element under root, each shadow tree (and same-origin frame
  // document) listed right after its host.
  function* everyElement(root) {
    for (const node of root.querySelectorAll("*")) {
      yield node;
      if (node.shadowRoot) yield* everyElement(node.shadowRoot);
      const doc = frameDocument(node);
      if (doc) yield* everyElement(doc);
    }
  }

  // True when a viewport point (CSS px) lies outside the visible viewport.
  function outsideViewport(x, y) {
    return x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight;
  }

  // The midpoint of an element's box, in whole viewport pixels.
  function midpointOf(el) {
    const { x, y, width, height } = el.getBoundingClientRect();
    const [dx, dy] = frameOffset(el);
    return [Math.round(dx + x + width / 2), Math.round(dy + y + height / 2)];
  }

  // One entry of a find answer: the element's ref, the label shown for it,
  // where to click it, and whether that point is currently off screen.
  function matchEntry(el, ref, role, name) {
    const point = midpointOf(el);
    return { ref, role, name, coordinates: point, offViewport: outsideViewport(point[0], point[1]) };
  }

  // The plain substring search: an element matches when the query appears in
  // its role, name, text or common attributes, all run together.
  function findElements(words) {
    const needle = String(words ?? "").toLowerCase();
    const hits = [];
    for (const el of everyElement(document)) {
      if (hits.length === 20) break;
      if (!isShown(el) || NEVER_WALKED.has(tagOf(el))) continue;
      const f = {
        tag: tagOf(el),
        role: roleOf(el) || "",
        name: accessibleName(el) || "",
        body: clip((el.textContent || "").trim(), 200)
      };
      const haystack = [f.role, f.name, f.body, stringProp(el, "placeholder"), el.getAttribute("aria-label") || "", stringProp(el, "title"), stringProp(el, "type"), f.tag];
      if (haystack.join(" ").toLowerCase().indexOf(needle) === -1) continue;
      hits.push(matchEntry(el, getOrAssignRef(el), f.role || f.tag, f.name || f.body.substring(0, 80)));
    }
    return hits;
  }

  // ----------------------------------------------------------- form input ----
  //
  // form_input never reports a value it did not leave behind: after setting,
  // the field is read again and the answer says applied: false, with what it
  // holds, when the two differ. A rich text editor (contenteditable, which is
  // what Lexical, ProseMirror, Draft.js, Quill and Slate render) ignores a
  // value written into its DOM, so for one the editor root is focused and its
  // content selected here, and the worker inserts the text the way typing
  // does (Input.insertText); readFieldValue then checks what the editor kept.
  const FILLABLE = "input, textarea, select, [contenteditable]";
  const isFormControl = (el) => ["input", "textarea", "select"].includes(tagOf(el));
  const isHiddenInput = (el) => tagOf(el) === "input" && String(el.type || "").toLowerCase() === "hidden";

  // The outermost element of the contenteditable region el is in.
  function editingHost(el) {
    let host = el;
    while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
    return host;
  }

  function firstFillable(scope) {
    for (const c of scope.querySelectorAll(FILLABLE)) {
      if (isFormControl(c) ? !isHiddenInput(c) : c.isContentEditable) return isFormControl(c) ? c : editingHost(c);
    }
    return null;
  }

  // The element that actually takes the value: el itself, the editor root it
  // sits in, or the first visible control or editor inside it (its own shadow
  // tree first), or one inside a nested shadow tree. Hidden inputs are never
  // picked from inside a wrapper: they hold what the page will submit, not
  // what the person sees.
  function innerControl(el) {
    if (isFormControl(el)) return el;
    if (el.isContentEditable) return editingHost(el);
    const scope = el.shadowRoot || el;
    const direct = firstFillable(scope);
    if (direct) return direct;
    for (const host of scope.querySelectorAll("*")) {
      const nested = host.shadowRoot && firstFillable(host.shadowRoot);
      if (nested) return nested;
    }
    return null;
  }

  // Whether el has a real value property (a custom element's accessor), as
  // opposed to nothing at all: assigning to a <div> only adds an expando that
  // reads back fine and changes nothing on screen.
  function hasValueAccessor(el) {
    for (let proto = Object.getPrototypeOf(el); proto; proto = Object.getPrototypeOf(proto)) {
      if (Object.getOwnPropertyDescriptor(proto, "value")) return true;
    }
    return false;
  }

  // Assign through the prototype's setter, so frameworks that wrap the
  // instance's value property still see the change.
  function writeNativeValue(control, text) {
    const proto = tagOf(control) === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) descriptor.set.call(control, text);
    else control.value = text;
  }

  // Pure: does the text a field holds match the text sent? Differences a
  // browser or editor makes on its own are set aside: line endings,
  // non-breaking spaces, zero-width marks, runs of spaces within a line, and
  // how many blank lines separate two paragraphs. The lines themselves are
  // still compared, so a post whose paragraphs were run together into one
  // line does not match. { same, linesDiffer, sentLines, heldLines }:
  // linesDiffer is true when the words all match and only the line breaks do not.
  function familiarSameText(held, sent) {
    const lines = (v) =>
      String(v === undefined || v === null ? "" : v)
        .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
        .replace(/\r\n?|[\u2028\u2029]/g, "\n")
        .split("\n")
        .map((line) => line.replace(/\s+/g, " ").trim())
        .filter(Boolean);
    const a = lines(held);
    const b = lines(sent);
    const same = a.join("\n") === b.join("\n");
    const linesDiffer = !same && a.join(" ") === b.join(" ");
    return { same, linesDiffer, sentLines: b.length, heldLines: a.length };
  }

  // The text an editor root shows.
  function editableText(host) {
    const t = typeof host.innerText === "string" ? host.innerText : host.textContent;
    return String(t || "");
  }

  // What a field holds, as a reply: applied when it matches what was sent.
  // Secret fields report only the length. Long text is cut to its start.
  const SHOWN_CHARS = 300;
  function fieldVerdict(control, sent, held, extra = {}) {
    const match = familiarSameText(held, sent);
    const applied = match.same;
    const out = { success: applied, applied, ...extra, expectedLength: Array.from(String(sent)).length, length: Array.from(held).length };
    if (match.linesDiffer) Object.assign(out, { lineBreaksDiffer: true, linesSent: match.sentLines, linesHeld: match.heldLines });
    if (secretInput(control)) out.secret = true;
    else out.value = held.length > SHOWN_CHARS ? held.slice(0, SHOWN_CHARS) + "..." : held;
    return out;
  }

  // Text an editor root held before form_input replaced it, by ref, so the
  // read back can tell "nothing happened" from "something else happened".
  const editBefore = new Map();

  // Focus an editor root and select everything in it, so inserted text
  // replaces its content. true when the selection ended up inside it.
  function selectAllIn(host) {
    try {
      host.focus({ preventScroll: true });
    } catch {
      try {
        host.focus();
      } catch {}
    }
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(host);
      sel.removeAllRanges();
      sel.addRange(range);
      return sel.rangeCount > 0;
    } catch {}
    try {
      return !!document.execCommand("selectAll", false, null);
    } catch {
      return false;
    }
  }

  function setFormValue(ref, value) {
    const picked = resolveRef(ref);
    if (!picked) return { error: `${ref} was not found on the page: it is stale or the element is gone. Read the page again for fresh refs.` };
    picked.scrollIntoView({ behavior: "instant", block: "center" });

    const control = innerControl(picked) || picked;
    const tag = tagOf(control);
    const kind = (control.type || "").toLowerCase();
    const asText = String(value);
    const fire = () => {
      // composed lets the events leave a shadow tree.
      for (const type of ["input", "change"]) control.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    };

    if (tag === "input" && (kind === "checkbox" || kind === "radio")) {
      const want = typeof value === "boolean" ? value : value === "true";
      if (control.checked !== want) control.click();
      const applied = control.checked === want;
      return { success: applied, applied, checked: control.checked };
    }

    if (tag === "select") {
      const options = Array.from(control.options);
      const match = options.find((o) => o.value === asText) || options.find((o) => o.textContent.trim() === asText);
      if (!match) {
        const listed = options
          .slice(0, 30)
          .map((o) => JSON.stringify(o.textContent.trim() || o.value))
          .join(", ");
        return { error: `No option "${asText}" in this select; nothing was changed. Options available: ${listed || "(none)"}${options.length > 30 ? ", ..." : ""}.` };
      }
      control.value = match.value;
      fire();
      return fieldVerdict(control, match.value, String(control.value), { kind: "select" });
    }

    if (control.isContentEditable) {
      const host = editingHost(control);
      editBefore.set(ref, editableText(host));
      const selected = selectAllIn(host);
      return { editable: true, selected, kind: "editable", beforeLength: editBefore.get(ref).length };
    }

    if (tag === "input" || tag === "textarea") {
      writeNativeValue(control, asText);
      fire();
      return fieldVerdict(control, asText, String(control.value), { kind: tag });
    }

    if (!hasValueAccessor(control)) {
      return {
        error:
          `${ref} is a <${tag}>, which is neither a form control nor editable, and has none inside it; nothing was changed. ` +
          "Pick the input, textarea, select or editable area itself (find can name it), or click the field and use computer insert_text."
      };
    }
    try {
      control.value = asText;
    } catch {
      return { error: `<${tag}> refused the value, and holds no form control; nothing was changed.` };
    }
    fire();
    return fieldVerdict(control, asText, String(control.value === undefined || control.value === null ? "" : control.value), { kind: tag });
  }

  // What the field of a ref holds now, checked against what was sent.
  function readFieldValue(ref, value) {
    const picked = resolveRef(ref);
    if (!picked) return { error: `${ref} is gone from the page, so its value cannot be read back.` };
    const control = innerControl(picked) || picked;
    const tag = tagOf(control);
    const kind = (control.type || "").toLowerCase();
    if (tag === "input" && (kind === "checkbox" || kind === "radio")) {
      const want = typeof value === "boolean" ? value : value === "true";
      return { success: control.checked === want, applied: control.checked === want, checked: control.checked };
    }
    if (control.isContentEditable) {
      const held = editableText(editingHost(control));
      const extra = { kind: "editable" };
      if (editBefore.has(ref)) extra.changed = held !== editBefore.get(ref);
      return fieldVerdict(control, String(value), held, extra);
    }
    if (tag === "select") {
      const options = Array.from(control.options);
      const match = options.find((o) => o.value === String(value)) || options.find((o) => o.textContent.trim() === String(value));
      return fieldVerdict(control, match ? match.value : String(value), String(control.value), { kind: "select" });
    }
    const held = control.value === undefined || control.value === null ? "" : String(control.value);
    return fieldVerdict(control, String(value), held, { kind: tag });
  }

  // The insertion done from the page, for when the worker's did not land:
  // select everything in the editor, then execCommand insertText (which runs
  // the browser's own editing, so editors that watch the DOM see it); when
  // that changes nothing, one cancelable beforeinput event, which editors
  // such as Lexical and Slate handle themselves. Then read back.
  function fillEditable(ref, value) {
    const picked = resolveRef(ref);
    if (!picked) return { error: `${ref} was not found on the page: it is stale or the element is gone.` };
    const control = innerControl(picked) || picked;
    if (!control.isContentEditable) return readFieldValue(ref, value);
    const host = editingHost(control);
    const sent = String(value);
    if (!editBefore.has(ref)) editBefore.set(ref, editableText(host));
    const start = editableText(host);
    let method = "";
    selectAllIn(host);
    try {
      if (document.execCommand(sent ? "insertText" : "delete", false, sent)) method = "execCommand";
    } catch {}
    if (editableText(host) === start && sent) {
      selectAllIn(host);
      try {
        const Ctor = typeof InputEvent === "function" ? InputEvent : Event;
        host.dispatchEvent(new Ctor("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data: sent }));
        if (editableText(host) !== start) method = "beforeinput";
      } catch {}
    }
    return { ...readFieldValue(ref, value), method: method || "none" };
  }

  // Bring an element to the middle of the viewport at once. Older engines
  // reject the options object; they get the plain boolean form instead.
  function centreInView(el) {
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {
      el.scrollIntoView(true);
    }
  }

  // Short label for an element, for notes the worker shows: <tag#id.class> "text".
  function shortLabel(el) {
    let s = "<" + el.tagName.toLowerCase();
    if (typeof el.id === "string" && el.id) s += "#" + el.id;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean) : [];
    if (cls.length) s += "." + cls[0];
    s += ">";
    const text = String(el.textContent || "").replace(/\s+/g, " ").trim();
    if (text) s += ` "${text.slice(0, 40)}"`;
    return s;
  }

  // --- Where a ref is on screen ---
  // Scrolls the element into view first (unless told not to), then works out
  // where a click on it would land. The centre is tried first; when the
  // element cannot take a click there (hidden, no size, covered by something
  // else), a visible part of it, its label or a visible element inside it
  // stands in, and when none does the answer says why (`blocked`), so the
  // worker can refuse before anything is sent. `hit` names the element the
  // click will actually reach.

  // The slot a light-DOM node is shown in, or null. assignedSlot is null when
  // the slot is in a closed shadow root, so for a host whose root the
  // extension can see, Firefox's openOrClosedAssignedSlot is tried, then the
  // root's slots are asked which nodes they hold.
  function slotOf(n) {
    if (n.assignedSlot) return n.assignedSlot;
    const p = n.parentNode;
    if (!p || p.nodeType !== 1) return null;
    try {
      if (n.openOrClosedAssignedSlot) return n.openOrClosedAssignedSlot;
    } catch {}
    const root = p.shadowRoot ? null : shadowOf(p);
    if (!root || typeof root.querySelectorAll !== "function") return null;
    try {
      for (const slot of root.querySelectorAll("slot")) {
        if (typeof slot.assignedNodes === "function" && Array.from(slot.assignedNodes()).includes(n)) return slot;
      }
    } catch {}
    return null;
  }

  // The flat-tree parent: a slotted node's slot, an element's parent, or the
  // host of the shadow root it sits at the top of.
  function flatParent(n) {
    if (!n) return null;
    const slot = slotOf(n);
    if (slot) return slot;
    const p = n.parentNode;
    if (p && p.nodeType === 11) return p.host || null;
    if (p) return p;
    return n.host || null;
  }

  // Is inner the same node as outer or inside it, shadow trees and slots included?
  function composedContains(outer, inner) {
    for (let n = inner, guard = 0; n && guard < 2000; n = flatParent(n), guard++) if (n === outer) return true;
    return false;
  }

  // An element's shadow root, closed ones too where the browser lets an
  // extension see them (chrome.dom in Chromium, openOrClosedShadowRoot in Firefox).
  function shadowOf(el) {
    if (!el) return null;
    if (el.shadowRoot) return el.shadowRoot;
    try {
      if (typeof chrome !== "undefined" && chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === "function") {
        const root = chrome.dom.openOrClosedShadowRoot(el);
        if (root) return root;
      }
    } catch {}
    try {
      return el.openOrClosedShadowRoot || null;
    } catch {
      return null;
    }
  }

  // The innermost element at a point of doc's viewport, inside shadow trees.
  function deepElementAt(doc, x, y) {
    let top = null;
    try {
      top = doc.elementFromPoint(x, y);
    } catch {}
    for (let level = 0; top && level < 8; level++) {
      const root = shadowOf(top);
      if (!root || typeof root.elementFromPoint !== "function") break;
      let inner = null;
      try {
        inner = root.elementFromPoint(x, y);
      } catch {}
      if (!inner || inner === top) break;
      top = inner;
    }
    return top;
  }

  // Why el cannot be seen at all, or null when it is rendered.
  function notRenderedReason(el) {
    try {
      if (typeof el.checkVisibility === "function") {
        if (!el.checkVisibility()) return "it is not rendered (display: none on it or on an element around it)";
        if (!el.checkVisibility({ visibilityProperty: true })) return "it has visibility: hidden";
        return null;
      }
    } catch {}
    for (let n = el, guard = 0; n && n.nodeType === 1 && guard < 200; n = flatParent(n), guard++) {
      try {
        if (getComputedStyle(n).display === "none") return "it is not rendered (display: none on it or on an element around it)";
      } catch {}
    }
    try {
      if (getComputedStyle(el).visibility === "hidden") return "it has visibility: hidden";
    } catch {}
    return null;
  }

  // Does a click whose target is `top` reach el? Its own box or anything
  // inside it does; so does a <label> of el (the browser forwards the click),
  // and an element around el when el lets clicks through to it (an icon
  // inside a button, say), which is where the click lands anyway.
  function reaches(el, top) {
    if (!top) return false;
    if (composedContains(el, top)) return true;
    // Not the page itself: a click that lands on <body> reaches nothing.
    if (composedContains(top, el) && !/^(html|body)$/.test(tagOf(top))) return true;
    const label = top.closest ? top.closest("label") : null;
    return !!label && label.control === el;
  }

  // Up to 25 points inside a box, the centre first, kept inside the viewport.
  function samplePoints(rect, vw, vh) {
    const fractions = [0.5, 0.25, 0.75, 0.1, 0.9];
    const out = [];
    for (const fy of fractions) {
      for (const fx of fractions) {
        const x = Math.round(rect.x + rect.width * fx);
        const y = Math.round(rect.y + rect.height * fy);
        if (x < 0 || y < 0 || x >= vw || y >= vh) continue;
        out.push([x, y]);
      }
    }
    return out;
  }

  // The first point of el (in its own document's viewport) where a click
  // reaches it: { x, y, top } or { cover } naming what lies over its centre.
  function clickablePoint(el) {
    const doc = el.ownerDocument || document;
    const view = (doc && doc.defaultView) || window;
    const box = el.getBoundingClientRect();
    if (!(box.width >= 1 && box.height >= 1)) return { cover: null };
    let cover = null;
    for (const [x, y] of samplePoints(box, view.innerWidth, view.innerHeight)) {
      const top = deepElementAt(doc, x, y);
      if (reaches(el, top)) return { x, y, top };
      if (!cover && top) cover = top;
    }
    return { cover };
  }

  // A visible element that clearly stands for el when el itself cannot take
  // a click: a <label> of a hidden control, or, for an element with no box
  // of its own (display: contents, zero size), the first visible element
  // inside it. Returns { el, why, x, y, top } or null.
  function standInFor(el) {
    const labels = el.labels ? Array.from(el.labels) : [];
    for (const label of labels) {
      if (notRenderedReason(label)) continue;
      const spot = clickablePoint(label);
      if (spot.top) return { el: label, why: "label", ...spot };
    }
    let seen = 0;
    const queue = [...(shadowOf(el) ? Array.from(shadowOf(el).children || []) : []), ...Array.from(el.children || [])];
    while (queue.length && seen < 300) {
      const child = queue.shift();
      seen++;
      if (!child || child.nodeType !== 1) continue;
      const r = child.getBoundingClientRect();
      if (r.width >= 4 && r.height >= 4 && !notRenderedReason(child)) {
        const spot = clickablePoint(child);
        if (spot.top) return { el: child, why: "inside", ...spot };
      }
      const root = shadowOf(child);
      if (root) queue.push(...Array.from(root.children || []));
      queue.push(...Array.from(child.children || []));
    }
    return null;
  }

  function getRefCoordinates(id, opts) {
    const el = resolveRef(id);
    if (!el) return null;
    // Taken out of the page: there is nothing to act on any more.
    if (el.isConnected === false) return { stale: true };
    const allowScroll = !(opts && opts.scrollIntoView === false);
    let rect = el.getBoundingClientRect();
    let scrolledFrom = null;
    if (allowScroll) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const clipped = rect.left < 0 || rect.top < 0 || rect.right > vw || rect.bottom > vh;
      if (clipped) {
        scrolledFrom = [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)];
        centreInView(el);
        rect = el.getBoundingClientRect();
      }
    }
    const [dx, dy] = frameOffset(el);
    const centre = [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)];
    const answer = (local, extra) => {
      const x = Math.round(dx + local[0]);
      const y = Math.round(dy + local[1]);
      return { x, y, reachable: !outsideViewport(x, y), covering: null, scrolledFrom, target: describeElement(el), ...extra };
    };
    const centreAnswer = answer(centre, {});
    // Off screen even after scrolling: the worker refuses on reachable alone.
    if (!centreAnswer.reachable) return centreAnswer;

    const hidden = notRenderedReason(el);
    const flat = !(rect.width >= 1 && rect.height >= 1);
    if (!hidden && !flat) {
      const spot = clickablePoint(el);
      if (spot.top) {
        const moved = spot.x !== centre[0] || spot.y !== centre[1];
        const extra = { hit: describeElement(spot.top) };
        if (moved) {
          const top = deepElementAt(el.ownerDocument || document, centre[0], centre[1]);
          extra.standIn = { why: "visible-part", cover: top ? describeElement(top, true) : null };
        }
        return answer([spot.x, spot.y], extra);
      }
      const cover = spot.cover ? describeElement(spot.cover, true) : null;
      return { ...centreAnswer, covering: cover ? shortLabel(spot.cover) : null, blocked: { why: "covered", cover } };
    }
    const reason = hidden || "it has no size on screen (zero width or height)";
    const sub = standInFor(el);
    if (sub) return answer([sub.x, sub.y], { hit: describeElement(sub.top), standIn: { why: sub.why, el: describeElement(sub.el, true), reason } });
    return { ...centreAnswer, blocked: { why: hidden ? "hidden" : "zero-size", reason } };
  }

  // --- What is under a viewport point ---
  const WIDGET_ROLES = [
    "button", "combobox", "link", "menuitem", "menuitemradio", "menuitemcheckbox", "option",
    "radio", "checkbox", "tab", "switch", "textbox", "spinbutton", "slider", "listbox", "treeitem",
  ];
  const PROBE_ATTRS = ["id", "name", "type", "role", "data-testid", "data-test", "aria-label"];

  function safeMatches(el, selector) {
    try {
      return !!(el.matches && el.matches(selector));
    } catch {
      return false;
    }
  }

  // Disabled in effect: its own flag, or a disabled fieldset around it.
  function effectivelyDisabled(el) {
    return !!el.disabled || safeMatches(el, ":disabled");
  }

  // Would a click on this element do something by itself?
  function isLiveInteractive(el) {
    const tag = tagOf(el);
    const has = (a) => el.hasAttribute && el.hasAttribute(a);
    if (tag === "a" && (has("href") || has("onclick"))) return true;
    if (["button", "input", "select", "textarea"].includes(tag)) return !effectivelyDisabled(el);
    if (tag === "summary") return true;
    if (has("onclick")) return true;
    if (has("tabindex") && !effectivelyDisabled(el)) return true;
    const ce = el.getAttribute("contenteditable");
    if (ce !== null && ce !== undefined && String(ce).toLowerCase() !== "false") return true;
    if ((tag === "audio" || tag === "video") && has("controls")) return true;
    const role = String(el.getAttribute("role") || "").toLowerCase();
    return WIDGET_ROLES.includes(role);
  }

  // What a person would call the element: its accessible name, else the text
  // it shows. Never the content of style, script or template elements (a
  // page's CSS is text too), trimmed and cut to 80 characters.
  const NOT_SHOWN_TEXT = new Set(["style", "script", "noscript", "template", "head", "title", "svg"]);
  function hiddenBox(n) {
    try {
      const cs = getComputedStyle(n);
      return cs.display === "none" || cs.visibility === "hidden";
    } catch {
      return false;
    }
  }
  function shownText(el) {
    let out = "";
    let seen = 0;
    const walk = (n) => {
      if (out.length > 200 || ++seen > 2000) return;
      if (n.nodeType === 3) out += " " + (n.textContent || "");
      else if (n.nodeType === 1 && !NOT_SHOWN_TEXT.has(tagOf(n)) && !hiddenBox(n)) for (const c of n.childNodes || []) walk(c);
    };
    walk(el);
    return out;
  }
  function labelText(el) {
    let name = "";
    try {
      name = accessibleName(el) || "";
    } catch {}
    if (!name) {
      try {
        name = shownText(el) || "";
      } catch {}
    }
    return String(name).replace(/\s+/g, " ").trim().slice(0, 80).trim();
  }

  // An element as the worker names it: tag, a few attributes, the first two
  // classes, its label, and its ref (a new ref when withRef, so the caller can
  // act on it; otherwise only one it already has).
  function describeElement(el, withRef) {
    const attrs = {};
    for (const name of PROBE_ATTRS) {
      const v = el.getAttribute(name);
      if (v === null || v === undefined || v === "") continue;
      const s = String(v);
      attrs[name] = s.length > 40 ? s.slice(0, 40) + "…" : s;
    }
    const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean) : [];
    return {
      tag: tagOf(el),
      attrs,
      cls: classes.slice(0, 2).join("."),
      text: labelText(el),
      ref: withRef ? getOrAssignRef(el) : existingRef(el),
    };
  }

  function pointInfo(x, y) {
    const viewport = [window.innerWidth, window.innerHeight];
    const outside = outsideViewport(x, y);
    const el = outside ? null : deepElementAt(document, x, y);
    if (!el) return { hit: null, outside, viewport };
    const hit = describeElement(el);
    const tag = hit.tag;
    const bare = tag === "html" || tag === "body";
    let deadLabel = false;
    const label = el.closest ? el.closest("label") : null;
    if (label) {
      const control = label.control || null;
      const working = !!control && !effectivelyDisabled(control);
      if (!working) {
        let live = false;
        for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
          if (isLiveInteractive(n)) {
            live = true;
            break;
          }
        }
        deadLabel = !live;
      }
    }
    return { hit, bare, deadLabel, viewport };
  }

  // --- Secret fields ---
  // Whether text typed now (into the focused field, or into the element of a
  // ref) would go into a password field or one whose autocomplete asks for a
  // password or a one-time code. Same rule as familiar/secret-field.js. A
  // focused frame this script cannot look into counts as secret: the caller
  // then keeps only the length of the text.
  const SECRET_AUTOCOMPLETE = /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i;
  function secretInput(el) {
    if (!el || el.nodeType !== 1 || tagOf(el) !== "input") return false;
    const type = String(el.type || el.getAttribute("type") || "").trim().toLowerCase();
    return type === "password" || SECRET_AUTOCOMPLETE.test(String(el.getAttribute("autocomplete") || ""));
  }
  // The shadow root of an element, closed ones included where the browser
  // lets an extension see them (chrome.dom.openOrClosedShadowRoot in
  // Chromium, element.openOrClosedShadowRoot in Firefox content scripts).
  // { root, looked }: looked is false when there is no such way here, so a
  // closed root cannot be told from no root at all.
  function shadowLook(el) {
    if (el.shadowRoot) return { root: el.shadowRoot, looked: true };
    try {
      if (typeof chrome !== "undefined" && chrome && chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === "function") {
        return { root: chrome.dom.openOrClosedShadowRoot(el) || null, looked: true };
      }
    } catch {}
    try {
      if ("openOrClosedShadowRoot" in el) return { root: el.openOrClosedShadowRoot || null, looked: true };
    } catch {}
    return { root: null, looked: false };
  }

  // The element that really has focus: down through shadow roots (closed
  // ones too, where shadowLook can read them) and frames this script can read.
  // { el, frame, closed }: frame is the <iframe> it could not look into
  // (focus is somewhere inside it), closed the custom element whose shadow
  // root it could not read (focus may be on a field inside it); else null.
  function deepFocus() {
    let el = document.activeElement;
    for (let level = 0; level < 8 && el; level++) {
      const { root, looked } = shadowLook(el);
      if (root && root.activeElement) {
        el = root.activeElement;
        continue;
      }
      if (tagOf(el) === "iframe" || tagOf(el) === "frame") {
        let inner = null;
        try {
          inner = el.contentDocument;
        } catch {}
        if (!inner) return { el, frame: el, closed: null };
        el = inner.activeElement;
        continue;
      }
      if (!root && !looked && tagOf(el).includes("-") && !takesText(el)) return { el, frame: null, closed: el };
      break;
    }
    return { el, frame: null, closed: null };
  }

  function fieldSecrecy(ref) {
    if (typeof ref === "string" && ref) return { secret: secretInput(resolveRef(ref)), known: !!resolveRef(ref) };
    const { el, frame, closed } = deepFocus();
    if (frame || closed) return { secret: true, known: false };
    return { secret: secretInput(el), known: true };
  }

  // --- What has focus ---
  // For the click result (did the click focus the field?) and for type and
  // insert_text (is there a field to take the text, and did it land?). The
  // element is named, never its content: `length` is how many characters the
  // field holds, `selected` how many of them are selected (what an insertion
  // replaces), and, given a probe text, `count` how many times the field holds
  // it, compared loosely. A count, never the text.
  const NOT_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "range", "color", "image", "hidden"]);
  function takesText(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = tagOf(el);
    if (tag === "input" || tag === "textarea") {
      if (el.disabled || el.readOnly || el.hasAttribute("readonly")) return false;
      return tag === "textarea" || !NOT_TEXT_INPUTS.has(String(el.type || "text").toLowerCase());
    }
    if (el.isContentEditable) return true;
    // A widget that handles keystrokes itself and says it takes text.
    const role = String(el.getAttribute("role") || "").toLowerCase();
    return TEXT_ROLES.has(role) && el.getAttribute("aria-readonly") !== "true" && el.getAttribute("aria-disabled") !== "true";
  }
  const TEXT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

  // Widgets that hold no text but act on typed characters: a select's
  // type-ahead, a listbox, tree or menu jumping to an item, a grid starting
  // to edit a cell. type sends them keys; insert_text has nothing to put text in.
  const KEY_ROLES = new Set([
    "listbox",
    "option",
    "grid",
    "gridcell",
    "treegrid",
    "tree",
    "treeitem",
    "menu",
    "menubar",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "application"
  ]);
  function takesKeys(el) {
    if (!el || el.nodeType !== 1) return false;
    if (tagOf(el) === "select") return !el.disabled;
    const role = String(el.getAttribute("role") || "").toLowerCase();
    return KEY_ROLES.has(role) && el.getAttribute("aria-disabled") !== "true";
  }

  function focusLabel(el) {
    let s = `<${tagOf(el)}`;
    if (el.id) s += `#${String(el.id).slice(0, 40)}`;
    s += ">";
    const bits = [];
    for (const name of ["name", "type", "role", "aria-label", "placeholder"]) {
      const v = el.getAttribute(name);
      if (v) bits.push(`${name}=${JSON.stringify(String(v).replace(/\s+/g, " ").trim().slice(0, 40))}`);
    }
    if (el.isContentEditable) bits.push("contenteditable");
    if (el.hasAttribute("readonly")) bits.push("readonly");
    if (el.disabled) bits.push("disabled");
    return bits.length ? `${s.slice(0, -1)} ${bits.join(" ")}>` : s;
  }

  // How many characters are selected in a field; null when it cannot be read.
  function selectedChars(el, host) {
    const tag = tagOf(el);
    if (tag === "input" || tag === "textarea") {
      try {
        const start = el.selectionStart;
        const end = el.selectionEnd;
        if (typeof start !== "number" || typeof end !== "number") return null;
        return Array.from(String(el.value || "").slice(Math.min(start, end), Math.max(start, end))).length;
      } catch {
        return null;
      }
    }
    try {
      const root = typeof host.getRootNode === "function" ? host.getRootNode() : null;
      const sel = (root && root !== document && typeof root.getSelection === "function" && root.getSelection()) || window.getSelection();
      if (!sel || !sel.rangeCount) return 0;
      const range = sel.getRangeAt(0);
      if (!range || typeof range.collapsed !== "boolean") return null;
      if (range.collapsed) return 0;
      const inside = range.commonAncestorContainer;
      if (inside && typeof host.contains === "function" && !host.contains(inside)) return 0;
      return Array.from(String(range.toString())).length;
    } catch {
      return null;
    }
  }

  // Loose text for "is the text in the field": no white space or zero-width
  // marks (editors turn line breaks into paragraphs), curly quotes as straight.
  function squeezeText(v) {
    return String(v || "")
      .replace(/[\s\u200b\u200c\u200d\ufeff]+/g, "")
      .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
      .replace(/[\u201c\u201d\u201e\u201f]/g, '"');
  }
  function occurrences(hay, needle) {
    let n = 0;
    for (let at = hay.indexOf(needle); at !== -1 && n < 1000; at = hay.indexOf(needle, at + needle.length)) n++;
    return n;
  }

  function focusInfo(probe) {
    const { el, frame, closed } = deepFocus();
    if (frame) return { known: false, none: false, editable: false, desc: `${focusLabel(frame)} (a frame Familiar cannot look into)` };
    if (closed) return { known: false, none: false, editable: false, desc: `${focusLabel(closed)} (a closed shadow root Familiar cannot look into)` };
    const none = !el || el === document.body || el === document.documentElement;
    if (none && !(el && el.isContentEditable)) return { known: true, none: true, editable: false, desc: "" };
    const editable = takesText(el);
    const out = { known: true, none: false, editable, desc: focusLabel(el), secret: secretInput(el) };
    if (!editable && takesKeys(el)) out.keys = true;
    if (editable) {
      const tag = tagOf(el);
      const host = el.isContentEditable ? editingHost(el) : el;
      const held = String((tag === "input" || tag === "textarea" ? el.value : editableText(host)) || "");
      out.length = Array.from(held).length;
      out.selected = selectedChars(el, host);
      if (typeof probe === "string") {
        const needle = squeezeText(probe);
        out.count = needle ? occurrences(squeezeText(held), needle) : null;
      }
    }
    return out;
  }

  // --- Upload target marking ---
  // CDP evaluation runs in the page's own world, which cannot see this
  // script's refs. The shared DOM can: mark the element with an attribute
  // the worker then finds with a selector.
  const UPLOAD_ATTR = "data-familiar-upload-target";

  function tagUploadTarget(id) {
    const el = resolveRef(id);
    if (!el) return { ok: false };
    try {
      el.setAttribute(UPLOAD_ATTR, "1");
    } catch {}
    try {
      centreInView(el);
    } catch {}
    const tag = tagOf(el);
    const type = typeof el.type === "string" ? el.type.toLowerCase() : String(el.getAttribute("type") || "").toLowerCase();
    return { ok: true, isFileInput: tag === "input" && type === "file", tag };
  }

  function unmarkElementForUpload() {
    try {
      for (const el of document.querySelectorAll(`[${UPLOAD_ATTR}]`)) {
        try {
          el.removeAttribute(UPLOAD_ATTR);
        } catch {}
      }
    } catch {}
    return { ok: true };
  }


  // -------------------------------------------------- extended handlers ----
  //
  // The richer read_page, page text, find and wait helpers answer their own
  // "familiar*" message types; the core messages above keep their reply shapes,
  // since the worker's core handlers and other packages depend on them. Pure
  // helpers are named function declarations so node tests can pull them out
  // with extractFunction().

  // Pure: an ARIA role that marks a widget a person can operate.
  function familiarInteractiveRole(role) {
    return [
      "button", "link", "textbox", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox",
      "menuitemradio", "switch", "combobox", "slider", "spinbutton", "searchbox", "option",
      "listbox", "treeitem", "gridcell"
    ].includes(String(role || "").toLowerCase());
  }

  // Pure: is this the element where a pointer cursor starts? cursor is
  // inherited, so every node inside a link, a button or a clickable card has
  // cursor:pointer too; only the outermost one is the thing to click.
  function familiarPointerStarts(cursor, parentCursor, tag) {
    if (cursor !== "pointer" || parentCursor === "pointer") return false;
    return tag !== "body" && tag !== "html";
  }

  // Interactive for filter "interactive": the core rule, plus widget ARIA
  // roles, a contenteditable host and the element a cursor:pointer starts on
  // (the usual shape of a div that a framework made clickable).
  function familiarIsInteractive(el) {
    if (isOperable(el)) return true;
    if (familiarInteractiveRole(el.getAttribute("role"))) return true;
    const parent = el.parentElement || (el.parentNode && el.parentNode.host) || null;
    // The editing host only: every node inside an editor is editable as well.
    if (el.isContentEditable && !(parent && parent.isContentEditable)) return true;
    try {
      const cursor = getComputedStyle(el).cursor;
      if (cursor !== "pointer") return false;
      const parentCursor = parent ? getComputedStyle(parent).cursor : "";
      return familiarPointerStarts(cursor, parentCursor, el.tagName.toLowerCase());
    } catch {}
    return false;
  }

  // Pure: does a rect overlap the viewport?
  function familiarIntersectsViewport(rect, vw, vh) {
    if (!rect) return false;
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < vw && rect.top < vh;
  }

  // read_page proper: the same line format as generateAccessibilityTree, plus
  // the wider interactive rule, viewport_only, aria-hidden subtrees dropped
  // under the interactive filter, and never a cut inside a line. Keeps up to
  // `store` characters of whole lines and counts the rest, so the worker can
  // say "showing X of Y".
  function familiarReadPage(options = {}) {
    const filter = options.filter === "interactive" ? "interactive" : "all";
    const wantInteractive = filter === "interactive";
    const store = options.store || 52000;
    const viewportOnly = options.viewport_only === true;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let start = document.body;
    if (options.ref_id) {
      start = resolveRef(options.ref_id);
      if (!start || start.isConnected === false) return { staleRef: true, viewport: [vw, vh] };
    }

    const kept = [];
    let keptChars = 0;
    let total = 0;
    let capped = false;

    walkTree(start, options.depth || 15, (el, indent) => {
      if (wantInteractive && el.getAttribute("aria-hidden") === "true") return SKIP;
      let role = roleOf(el);
      let name = accessibleName(el);
      const interactive = wantInteractive ? familiarIsInteractive(el) : isOperable(el);
      // A clickable div has neither role nor name; under the interactive
      // filter it would print as a bare ref. Give it its short text.
      if (wantInteractive && interactive && !role && !name) {
        role = "generic";
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (t) name = t.slice(0, 80);
      }
      const onScreen = isShown(el);
      if (wantInteractive && !interactive && childrenOf(el).length === 0) return SKIP;

      let show = listed(filter, interactive, role, name) && onScreen;
      if (show && viewportOnly) {
        try {
          const r = el.getBoundingClientRect();
          const [dx, dy] = frameOffset(el);
          show = familiarIntersectsViewport({ width: r.width, height: r.height, left: r.left + dx, top: r.top + dy, right: r.right + dx, bottom: r.bottom + dy }, vw, vh);
        } catch {}
      }
      if (!show) return indent;

      const tag = tagOf(el);
      if (capped) {
        // Over the limit: measure with a stand-in ref instead of minting one.
        // The count is then off by a few digits at most.
        total += treeLine(el, tag, role, name, "ref_0", indent).length + 1;
      } else {
        const line = treeLine(el, tag, role, name, getOrAssignRef(el, { role, name }), indent) + "\n";
        total += line.length;
        if (keptChars + line.length > store) capped = true;
        else {
          kept.push(line);
          keptChars += line.length;
        }
      }
      return indent + "  ";
    });
    return { tree: kept.join(""), total, capped, viewport: [vw, vh] };
  }

  // Pure: does this computed style (plus aria-hidden) hide an element and
  // everything inside it? visibility is left out on purpose: a child can set
  // visibility:visible inside a hidden parent, so it is checked per element.
  function familiarStyleHides(style, ariaHidden) {
    if (ariaHidden === "true") return true;
    if (!style) return false;
    if (style.display === "none") return true;
    if (style.opacity !== undefined && style.opacity !== "" && Number(style.opacity) === 0) return true;
    return false;
  }

  // Pure: is this text box too small to see? A 1x1 box (the screen-reader
  // "visually hidden" pattern) is kept: that text is meant to be read.
  function familiarZeroSize(rect) {
    return !!rect && rect.width === 0 && rect.height === 0;
  }


  // Page text without what a person cannot see, unless includeHidden. Same
  // source element and header fields as getPageText.
  function familiarPageText(opts = {}) {
    const source = mainTextSource();
    const store = opts.store || 52000;
    let hiddenChars = 0;
    let text;
    if (opts.includeHidden) {
      text = flatText(source);
    } else {
      const parts = [];
      const range = document.createRange ? document.createRange() : null;
      const isSkippedTag = (el) => el.tagName && ["script", "style", "noscript", "template", "svg"].includes(tagOf(el));
      // Text-node visibility: inherited hiding, visibility:hidden on the
      // parent, or a text box with no size at all.
      const textHidden = (node, invisible) => {
        if (invisible) return true;
        const v = node.nodeValue || "";
        if (!range || !v.trim()) return false;
        try {
          range.selectNodeContents(node);
          return familiarZeroSize(range.getBoundingClientRect());
        } catch {
          return false;
        }
      };
      const visit = (el, hiddenAbove) => {
        if (isSkippedTag(el)) return;
        let style = null;
        try {
          style = getComputedStyle(el);
        } catch {}
        const hidden = hiddenAbove || familiarStyleHides(style, el.getAttribute && el.getAttribute("aria-hidden"));
        const invisible = hidden || !!(style && (style.visibility === "hidden" || style.visibility === "collapse"));
        // An open shadow tree is part of what the person sees.
        const nodes = el.shadowRoot ? [...el.shadowRoot.childNodes, ...el.childNodes] : el.childNodes;
        for (const node of nodes) {
          if (node.nodeType === 1) {
            visit(node, hidden);
            continue;
          }
          if (node.nodeType !== 3) continue;
          const v = node.nodeValue || "";
          if (textHidden(node, invisible)) hiddenChars += v.replace(/\s+/g, " ").trim().length;
          else parts.push(v);
        }
      };
      visit(source, false);
      text = parts.join("").replace(/\s+/g, " ").trim();
    }
    return {
      title: document.title || "",
      url: location.href,
      sourceTag: tagOf(source),
      text: text.length > store ? text.slice(0, store) : text,
      total: text.length,
      hiddenChars
    };
  }

  // Pure: split a find query into words that must match and role words.
  function familiarParseQuery(query) {
    const ROLE_WORDS = {
      button: { roles: ["button"], tags: ["button"], types: ["submit", "button", "reset"] },
      btn: { roles: ["button"], tags: ["button"], types: ["submit", "button", "reset"] },
      link: { roles: ["link"], tags: ["a"], types: [] },
      input: { roles: ["textbox", "searchbox", "combobox", "spinbutton"], tags: ["input", "textarea"], types: [] },
      field: { roles: ["textbox", "searchbox", "combobox", "spinbutton"], tags: ["input", "textarea"], types: [] },
      box: { roles: ["textbox", "searchbox", "combobox", "spinbutton"], tags: ["input", "textarea"], types: [] },
      textbox: { roles: ["textbox", "searchbox"], tags: ["input", "textarea"], types: [] },
      textarea: { roles: ["textbox"], tags: ["textarea"], types: [] },
      search: { roles: ["searchbox"], tags: [], types: ["search"] },
      searchbox: { roles: ["searchbox"], tags: [], types: ["search"] },
      checkbox: { roles: ["checkbox", "switch"], tags: [], types: ["checkbox"] },
      radio: { roles: ["radio"], tags: [], types: ["radio"] },
      dropdown: { roles: ["combobox", "listbox", "menu", "menubar", "menuitem"], tags: ["select"], types: [] },
      select: { roles: ["combobox", "listbox"], tags: ["select"], types: [] },
      combobox: { roles: ["combobox"], tags: ["select"], types: [] },
      menu: { roles: ["menu", "menubar", "menuitem", "combobox", "listbox"], tags: ["select"], types: [] },
      tab: { roles: ["tab"], tags: [], types: [] },
      image: { roles: ["img", "image"], tags: ["img", "svg"], types: ["image"] },
      img: { roles: ["img", "image"], tags: ["img", "svg"], types: ["image"] },
      picture: { roles: ["img", "image"], tags: ["img", "svg"], types: ["image"] },
      icon: { roles: ["img", "image"], tags: ["img", "svg"], types: ["image"] },
      heading: { roles: ["heading"], tags: ["h1", "h2", "h3", "h4", "h5", "h6"], types: [] },
      headline: { roles: ["heading"], tags: ["h1", "h2", "h3", "h4", "h5", "h6"], types: [] }
    };
    const FILLER = ["the", "a", "an", "of", "for", "to", "on", "in", "with", "and", "or", "at", "by", "that", "this", "element", "called", "named", "labeled", "labelled", "which", "says", "saying", "containing", "contains"];
    const raw = String(query || "").toLowerCase();
    const tokens = raw.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const words = [];
    const roles = [];
    for (const t of tokens) {
      if (FILLER.includes(t)) continue;
      if (Object.prototype.hasOwnProperty.call(ROLE_WORDS, t)) roles.push({ word: t, ...ROLE_WORDS[t] });
      else if (!words.includes(t)) words.push(t);
    }
    // A query made only of filler ("the a") still means something literal.
    if (!words.length && !roles.length && tokens.length) words.push(...tokens);
    // The query as typed, without its role words: "sign in button" -> "sign in".
    // Filler is dropped from matching, so this is what tells "Sign in" from
    // "Sign up" when the query was "sign in".
    // Leading filler ("the sign in button") is dropped from it too, so an
    // article in front does not change the ranking. Later filler stays: in
    // "sign in" or "log in" it is part of the label.
    const kept = tokens.filter((t) => !Object.prototype.hasOwnProperty.call(ROLE_WORDS, t));
    while (kept.length > 1 && FILLER.includes(kept[0])) kept.shift();
    const literal = kept.join(" ");
    return { raw: raw.trim(), words, roles, literal };
  }

  // Pure: score one element descriptor against a parsed query. 0 = no match.
  // d = { tag, role, name, placeholder, ariaLabel, title, type, text, interactive }.
  // allowMiss: how many non-role words may be missing (0 for the strict pass).
  function familiarScoreCandidate(q, d, allowMiss = 0) {
    const low = (v) => String(v || "").toLowerCase();
    const name = low(d.name).trim();
    const labels = [name, low(d.ariaLabel), low(d.placeholder), low(d.title)].join(" | ");
    const text = low(d.text);
    const type = low(d.type);
    const role = low(d.role);
    const tag = low(d.tag);
    const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let score = 0;
    let missed = 0;
    for (const w of q.words) {
      const whole = new RegExp(`(^|[^\\p{L}\\p{N}])${esc(w)}($|[^\\p{L}\\p{N}])`, "u");
      if (whole.test(labels)) score += 10;
      else if (labels.includes(w)) score += 6;
      else if (whole.test(text)) score += 5;
      else if (text.includes(w)) score += 3;
      else if (type === w || role === w || tag === w) score += 3;
      else missed++;
    }
    if (missed > allowMiss || (q.words.length && missed >= q.words.length)) return 0;
    let roleHit = false;
    let roleNamed = false;
    for (const r of q.roles) {
      if (r.roles.includes(role) || r.tags.includes(tag) || r.types.includes(type)) {
        score += 15;
        roleHit = true;
      } else if (labels.includes(r.word)) {
        score += 4;
        roleNamed = true;
      }
    }
    if (!q.words.length && !roleHit && !roleNamed) return 0;
    if (d.interactive) score += 8;
    const phrase = q.words.join(" ");
    if (phrase && name === phrase) score += 20;
    else if (phrase && name.startsWith(phrase)) score += 5;
    const literal = String(q.literal || "");
    if (literal && literal !== phrase) {
      const flat = (v) => v.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      if (flat(name) === literal) score += 20;
      else if (flat(labels).includes(literal) || flat(text).includes(literal)) score += 6;
    }
    score -= Math.min(5, name.length / 40);
    score -= missed * 12;
    return score > 0 ? score : 0.01;
  }

  // Pure: rank descriptors (each with parent = index of its nearest candidate
  // ancestor, or -1). Keeps the deepest match: an ancestor is dropped when a
  // descendant matches too, unless the ancestor is interactive and the
  // descendant is not (the <span> inside a <button>). Returns
  // { picked: [index], more, relaxed }.
  function familiarRankCandidates(q, descs, limit = 20) {
    const pass = (allowMiss) => {
      const scores = descs.map((d) => familiarScoreCandidate(q, d, allowMiss));
      const matched = new Set();
      scores.forEach((s, i) => {
        if (s > 0) matched.add(i);
      });
      const drop = new Set();
      for (const i of matched) {
        let p = descs[i].parent;
        let guard = 0;
        while (typeof p === "number" && p >= 0 && guard++ < 1000) {
          if (matched.has(p)) {
            if (descs[p].interactive && !descs[i].interactive) drop.add(i);
            else drop.add(p);
          }
          p = descs[p].parent;
        }
      }
      const keep = Array.from(matched).filter((i) => !drop.has(i));
      keep.sort((a, b) => scores[b] - scores[a] || a - b);
      return keep;
    };
    let keep = pass(0);
    let relaxed = false;
    if (!keep.length && q.words.length >= 2) {
      keep = pass(1);
      relaxed = keep.length > 0;
    }
    return { picked: keep.slice(0, limit), more: keep.length > limit, relaxed };
  }

  function familiarDescribe(el) {
    const tag = tagOf(el);
    const str = (v) => (typeof v === "string" ? v : "");
    let text = "";
    if (el.children.length <= 20) {
      const tc = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (tc.length <= 200) text = tc;
    }
    if (!text) {
      for (const n of el.childNodes) if (n.nodeType === 3) text += n.nodeValue;
      text = text.replace(/\s+/g, " ").trim().slice(0, 200);
    }
    return {
      tag,
      role: roleOf(el) || "",
      name: accessibleName(el) || "",
      placeholder: str(el.placeholder),
      ariaLabel: el.getAttribute("aria-label") || "",
      title: str(el.title),
      type: str(el.type),
      text,
      interactive: familiarIsInteractive(el),
      parent: -1
    };
  }

  const FIND_IGNORES = new Set(["script", "style", "noscript", "template", "html", "head", "meta", "link", "title"]);

  // find proper: score every visible element on its own fields.
  function familiarFind(query, limit = 20) {
    const q = familiarParseQuery(query);
    const els = [];
    const index = new Map();
    for (const el of everyElement(document)) {
      if (FIND_IGNORES.has(tagOf(el)) || !isShown(el)) continue;
      index.set(el, els.length);
      els.push(el);
    }
    const descs = els.map((el) => {
      const d = familiarDescribe(el);
      let p = el.parentElement || (el.parentNode && el.parentNode.host) || null;
      while (p && !index.has(p)) p = p.parentElement || (p.parentNode && p.parentNode.host) || null;
      d.parent = p ? index.get(p) : -1;
      return d;
    });
    const ranked = familiarRankCandidates(q, descs, limit);
    const results = ranked.picked.map((i) => {
      const d = descs[i];
      const label = d.name || d.text.substring(0, 80);
      return matchEntry(els[i], getOrAssignRef(els[i], { role: d.role, name: d.name }), d.role || d.tag, label);
    });
    return { results, more: ranked.more, relaxed: ranked.relaxed };
  }

  // Pure: case-insensitive, whitespace-insensitive "does haystack contain needle".
  function familiarTextIncludes(haystack, needle) {
    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
    const n = norm(needle);
    return !!n && norm(haystack).includes(n);
  }

  // wait_for: is this text visible on the page? innerText leaves out
  // display:none and visibility:hidden text.
  function familiarHasText(text) {
    const body = document.body;
    if (!body) return { found: false };
    const visible = typeof body.innerText === "string" ? body.innerText : body.textContent;
    return { found: familiarTextIncludes(visible, text) };
  }

  // After type and key: is the page showing, and does its window have the
  // keyboard focus? (Chromium's focus emulation makes hasFocus true.)
  function familiarFocusState() {
    let hasFocus = null;
    try {
      hasFocus = typeof document.hasFocus === "function" ? !!document.hasFocus() : null;
    } catch {}
    return { visibility: document.visibilityState || "", hasFocus };
  }

  // Screenshots: the dialogs open on the page, from the DOM, so a result can
  // name them whether or not the image shows them (a dialog that is still
  // fading in, or one in a tab the browser is not drawing). An open <dialog>,
  // an element with a dialog role or aria-modal, and an open popover count,
  // inside shadow trees and same-origin frames too, when they are rendered and
  // have a size. One inside another counts once.
  const DIALOG_SELECTOR = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';

  // The opacity the element is drawn with: its own times every element around it.
  function drawnOpacity(el) {
    let value = 1;
    for (let n = el, guard = 0; n && n.nodeType === 1 && guard < 200; n = flatParent(n), guard++) {
      try {
        const o = parseFloat(getComputedStyle(n).opacity);
        if (Number.isFinite(o)) value *= o;
      } catch {}
    }
    return Math.round(value * 100) / 100;
  }

  function stillAnimating(el) {
    try {
      if (typeof el.getAnimations !== "function") return false;
      return el.getAnimations({ subtree: true }).some((a) => a.playState === "running" || a.pending);
    } catch {
      return false;
    }
  }

  function familiarOpenDialogs(limit) {
    const max = Math.max(1, Math.min(Number(limit) || 5, 20));
    const picked = [];
    let more = 0;
    for (const el of everyElement(document)) {
      const popover = safeMatches(el, ":popover-open");
      if (!popover && !safeMatches(el, DIALOG_SELECTOR)) continue;
      if (picked.some((p) => composedContains(p, el))) continue;
      if (notRenderedReason(el)) continue;
      const r = el.getBoundingClientRect();
      if (!(r.width >= 1 && r.height >= 1)) continue;
      if (picked.length >= max) {
        more++;
        continue;
      }
      picked.push(el);
    }
    const dialogs = picked.map((el) => {
      const r = el.getBoundingClientRect();
      const [dx, dy] = frameOffset(el);
      const x = Math.round(dx + r.x);
      const y = Math.round(dy + r.y);
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      return {
        kind: tagOf(el) === "dialog" ? "dialog" : safeMatches(el, ":popover-open") ? "popover" : el.getAttribute("role") || "dialog",
        tag: tagOf(el),
        label: labelText(el),
        ref: getOrAssignRef(el),
        rect: [x, y, w, h],
        modal: safeMatches(el, ":modal") || String(el.getAttribute("aria-modal")).toLowerCase() === "true",
        opacity: drawnOpacity(el),
        animating: stillAnimating(el),
        onScreen: x < vw && y < vh && x + w > 0 && y + h > 0
      };
    });
    let hasFocus = null;
    try {
      hasFocus = typeof document.hasFocus === "function" ? !!document.hasFocus() : null;
    } catch {}
    return { visibility: document.visibilityState || "", hasFocus, dialogs, more };
  }

  // wait_for_selector: the elements matching a CSS selector, in the page,
  // its open shadow trees and same-origin frames (a selector never crosses
  // into a shadow tree by itself, so each tree is asked on its own). text
  // narrows to elements whose visible text contains it; visible keeps only
  // rendered elements with a size that are not drawn fully transparent.
  // Answers { count, matched, first } (matched: before the visible check) or
  // { error } for a selector the browser cannot read.
  function familiarSelectorState(selector, text, visible) {
    const sel = String(selector || "").trim();
    if (!sel) return { error: "the selector is empty" };
    try {
      document.querySelector(sel);
    } catch (e) {
      return { error: `the browser cannot read this selector (${(e && e.message) || e})` };
    }
    const roots = [document];
    for (const el of everyElement(document)) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      const doc = frameDocument(el);
      if (doc) roots.push(doc);
    }
    const wanted = [];
    let matched = 0;
    for (const root of roots) {
      let found = [];
      try {
        found = Array.from(root.querySelectorAll(sel));
      } catch {
        continue;
      }
      for (const el of found) {
        if (text) {
          const shown = typeof el.innerText === "string" ? el.innerText : el.textContent;
          if (!familiarTextIncludes(shown, text) && !familiarTextIncludes(el.getAttribute("aria-label") || "", text)) continue;
        }
        matched++;
        if (visible) {
          if (notRenderedReason(el)) continue;
          const r = el.getBoundingClientRect();
          if (!(r.width >= 1 && r.height >= 1) || drawnOpacity(el) <= 0) continue;
        }
        wanted.push(el);
      }
    }
    let first = null;
    if (wanted.length) {
      const el = wanted[0];
      const [x, y] = midpointOf(el);
      first = { ref: getOrAssignRef(el), tag: tagOf(el), role: roleOf(el) || "", label: labelText(el), x, y, offViewport: outsideViewport(x, y) };
    }
    return { count: wanted.length, matched, first };
  }

  // computer scroll_to with a ref.
  function familiarScrollToRef(id) {
    const el = resolveRef(id);
    if (!el || el.isConnected === false) return { ok: false };
    centreInView(el);
    return { ok: true };
  }

  // -------------------------------------------------------- human checks ----
  //
  // Is this page a "prove you are human" interstitial (a captcha or bot
  // check) instead of the page that was asked for? Kept conservative: one
  // sign on its own (a word in the address, a phrase on a long page) is not
  // enough. Nothing here clicks anything; it only names the control.
  const HUMAN_CHECK_FRAMES = [
    [/^(?:[\w-]+\.)*(?:google\.com|recaptcha\.net)\/recaptcha\//i, "reCAPTCHA"],
    [/^(?:[\w-]+\.)*hcaptcha\.com\//i, "hCaptcha"],
    [/^challenges\.cloudflare\.com\//i, "Cloudflare Turnstile"],
    [/^(?:[\w-]+\.)*(?:arkoselabs\.com|funcaptcha\.com)\//i, "Arkose"],
    [/^(?:[\w-]+\.)*captcha-delivery\.com\//i, "DataDome"]
  ];
  const HUMAN_CHECK_PHRASES = [
    "verify you are human", "verify that you are human", "verify you're human", "confirm you are human",
    "confirm you're human", "confirm that you are human", "are you a robot", "i'm not a robot", "i am not a robot",
    "not a robot", "checking your browser", "checking if the site connection is secure", "press and hold",
    "complete the security check", "unusual traffic from your computer network", "enter the characters you see",
    "type the characters you see", "human verification", "click the button below to continue shopping",
    "solve this puzzle", "robot check", "bot check", "security challenge"
  ];
  const HUMAN_CHECK_TITLES = ["just a moment", "attention required", "robot check", "are you a robot", "human verification", "security check", "captcha", "bot check"];
  const SHORT_PAGE_CHARS = 1500;

  // Which captcha service a frame address belongs to, or "".
  function familiarCaptchaFrame(src) {
    let u;
    try {
      u = new URL(String(src || ""));
    } catch {
      return "";
    }
    const where = (u.hostname + u.pathname).toLowerCase();
    for (const [re, name] of HUMAN_CHECK_FRAMES) if (re.test(where)) return name;
    return "";
  }

  // Pure: the verdict from what the page shows.
  // signals: { url, title, text, frames: [service names of visible frames] }
  // -> { kind: "page" | "widget" | null, reasons: [...] }
  function familiarHumanCheckVerdict(signals) {
    const norm = (v) => String(v || "").replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
    const text = norm(signals.text);
    const title = norm(signals.title);
    const frames = Array.isArray(signals.frames) ? signals.frames : [];
    let path = "";
    let search = "";
    try {
      const u = new URL(String(signals.url || ""));
      path = u.pathname.toLowerCase();
      search = u.search.toLowerCase();
    } catch {}
    const reasons = [];
    const strongUrl = /\/cdn-cgi\/challenge-platform\//.test(path) || /[?&]__cf_chl_/.test(search);
    const urlHit = strongUrl || /(?:^|\/)(?:checkpoint|captcha|validatecaptcha|captcha-check)(?:\/|$|\.)/.test(path) || /^\/sorry\//.test(path);
    const phrase = HUMAN_CHECK_PHRASES.find((p) => text.includes(p)) || "";
    // Whole words only: "reCAPTCHA demo" or "hCaptcha docs" is a page about a
    // captcha service, not a check; "Captcha" or "Security check" is.
    const titleHit = HUMAN_CHECK_TITLES.some((p) => new RegExp(`(?:^|[^a-z0-9])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`).test(title));
    const short = text.length < SHORT_PAGE_CHARS;
    if (urlHit) reasons.push("the address looks like a challenge page");
    if (titleHit) reasons.push("the page title");
    if (phrase) reasons.push("the page text asks to prove you are human");
    for (const f of frames) if (!reasons.includes(`a ${f} frame`)) reasons.push(`a ${f} frame`);
    const any = !!phrase || frames.length > 0;
    let kind = null;
    if (strongUrl) kind = "page";
    else if (urlHit && (any || titleHit || short)) kind = "page";
    else if (titleHit && (any || short)) kind = "page";
    else if (phrase && short) kind = "page";
    else if (frames.length && short) kind = "page";
    else if (frames.length) kind = "widget";
    return { kind, reasons: kind ? reasons : [] };
  }

  // The control a person would use to pass the check: a captcha frame, a
  // checkbox, or a "continue" / "verify" button. { ref, role, coordinates } or null.
  function humanCheckControl(kind, frameEls) {
    const entry = (el, role) => {
      const e = matchEntry(el, getOrAssignRef(el), role, "");
      return { ref: e.ref, role, coordinates: e.coordinates, offViewport: e.offViewport };
    };
    const candidates = [];
    for (const el of everyElement(document)) {
      if (FIND_IGNORES.has(tagOf(el)) || !isShown(el)) continue;
      candidates.push(el);
    }
    const nameOf = (el) => String(accessibleName(el) || el.textContent || el.value || "").replace(/\s+/g, " ").trim().toLowerCase();
    const isCheckbox = (el) => (tagOf(el) === "input" && String(el.type).toLowerCase() === "checkbox") || el.getAttribute("role") === "checkbox";
    const checkboxes = candidates.filter(isCheckbox);
    const human = /robot|human|verif|captcha/;
    const named = checkboxes.find((el) => human.test(nameOf(el)));
    if (named) return entry(named, "checkbox");
    if (frameEls.length) return entry(frameEls[0].el, "frame");
    if (kind !== "page") return null;
    if (checkboxes.length === 1) return entry(checkboxes[0], "checkbox");
    const buttons = candidates.filter((el) => {
      const tag = tagOf(el);
      const type = String(el.type || "").toLowerCase();
      return tag === "button" || (tag === "input" && (type === "submit" || type === "button")) || el.getAttribute("role") === "button" || tag === "a";
    });
    for (const re of [/not a robot|i am human|i'm human|verify|human/, /continue|proceed/, /submit|confirm|try again|press and hold/]) {
      const hit = buttons.find((el) => re.test(nameOf(el)));
      if (hit) return entry(hit, "button");
    }
    return null;
  }

  function familiarHumanCheck() {
    const frameEls = [];
    for (const el of everyElement(document)) {
      if (tagOf(el) !== "iframe" || !isShown(el)) continue;
      const name = familiarCaptchaFrame(el.getAttribute("src") || el.src);
      if (!name) continue;
      const r = el.getBoundingClientRect();
      // Invisible reCAPTCHA (v3, size=invisible) sits on ordinary pages: not a check.
      if (r.width < 30 || r.height < 30 || /[?&#]size=invisible/i.test(el.getAttribute("src") || "")) continue;
      frameEls.push({ el, name });
    }
    const body = document.body;
    const text = body ? (typeof body.innerText === "string" ? body.innerText : body.textContent || "") : "";
    const verdict = familiarHumanCheckVerdict({ url: location.href, title: document.title, text: String(text).slice(0, 20000), frames: frameEls.map((f) => f.name) });
    if (!verdict.kind) return { kind: null };
    return { kind: verdict.kind, reasons: verdict.reasons, control: humanCheckControl(verdict.kind, frameEls) };
  }

  // ------------------------------------------------------------ messages ----
  //
  // One entry per message type this script answers; anything else (the
  // recorder's and the audit script's messages share this isolated world)
  // gets no reply at all. `wrap` entries reply { result: value }, the others
  // reply with the value itself.
  const handlers = new Map([
    ["generateAccessibilityTree", [true, (m) => generateAccessibilityTree(m.options || {})]],
    ["getPageText", [true, () => getPageText()]],
    ["findElements", [true, (m) => findElements(m.query)]],
    ["setFormValue", [true, (m) => setFormValue(m.ref, m.value)]],
    ["readFieldValue", [true, (m) => readFieldValue(m.ref, m.value)]],
    ["fillEditable", [true, (m) => fillEditable(m.ref, m.value)]],
    ["getRefCoordinates", [true, (m) => getRefCoordinates(m.ref, { scrollIntoView: m.scrollIntoView })]],
    ["pointInfo", [true, (m) => pointInfo(Number(m.x), Number(m.y))]],
    ["fieldSecrecy", [true, (m) => fieldSecrecy(m.ref)]],
    ["focusInfo", [true, (m) => focusInfo(m.probe)]],
    ["tagUploadTarget", [false, (m) => tagUploadTarget(m.ref)]],
    ["unmarkElementForUpload", [false, () => unmarkElementForUpload()]],
    ["scrollToRef", [false, (m) => familiarScrollToRef(m.ref)]],
    ["familiarReadPage", [true, (m) => familiarReadPage(m.options || {})]],
    ["familiarPageText", [true, (m) => familiarPageText({ includeHidden: !!m.includeHidden, store: m.store })]],
    ["familiarFind", [true, (m) => familiarFind(String(m.query || ""), m.limit || 20)]],
    ["familiarHasText", [true, (m) => familiarHasText(String(m.text || ""))]],
    ["familiarFocusState", [true, () => familiarFocusState()]],
    ["familiarOpenDialogs", [true, (m) => familiarOpenDialogs(m.limit)]],
    ["familiarSelectorState", [true, (m) => familiarSelectorState(m.selector, m.text ? String(m.text) : "", m.visible !== false)]],
    ["familiarHumanCheck", [true, () => familiarHumanCheck()]],
    ["familiarStoreReady", [true, () => ({ ready: true })]]
  ]);

  // --- familiar.store: writes from a javascript_tool script -------------------
  // A script that uses familiar.store.set runs in the page's own world and
  // cannot reach the extension; it dispatches a "familiar:store" event with
  // its write as JSON text, which this script passes to the worker (the store
  // lives in the extension's storage, not in the page, so it outlives a page
  // load). The answer goes back as "familiar:store-reply". The worker checks
  // the script's token, the size and the tab; nothing here reads the store.
  if (typeof document.addEventListener === "function") document.addEventListener(
    "familiar:store",
    (event) => {
      let d = null;
      try {
        d = JSON.parse(typeof event.detail === "string" ? event.detail : "");
      } catch {}
      if (!d || typeof d !== "object" || typeof d.token !== "string" || typeof d.id !== "string") return;
      const answer = (r) => {
        try {
          const detail = JSON.stringify({ id: d.id, ok: !!(r && r.ok === true), error: r && r.error ? String(r.error).slice(0, 300) : undefined });
          document.dispatchEvent(new CustomEvent("familiar:store-reply", { detail }));
        } catch {}
      };
      try {
        const msg = { type: "familiarScriptStore", token: d.token, op: String(d.op || ""), key: typeof d.key === "string" ? d.key : "", json: typeof d.json === "string" ? d.json : undefined };
        // The callback form: both browsers' chrome.* take it.
        chrome.runtime.sendMessage(msg, (r) => {
          const failed = chrome.runtime.lastError;
          answer(failed ? { ok: false, error: "Familiar did not answer" } : r);
        });
      } catch {
        answer({ ok: false, error: "Familiar did not answer" });
      }
    },
    true
  );

  chrome.runtime.onMessage.addListener((msg, _from, reply) => {
    const handler = msg && typeof msg === "object" ? handlers.get(msg.type) : undefined;
    if (!handler) return false;
    const [wrap, run] = handler;
    const value = run(msg);
    reply(wrap ? { result: value } : value);
    return true;
  });

  // The same helpers for code the worker runs in this world directly.
  window.__unblockedChrome = { findElements, generateAccessibilityTree, getPageText, getRefCoordinates, pointInfo, resolveRef, setFormValue, elementMap: refStore };
})();
