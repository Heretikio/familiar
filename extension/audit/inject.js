// Session audit: page side.
//
// Injected on demand by extension/audit/index.js (never listed in the
// manifest) into the ISOLATED world of a tab's top frame, right after the
// vendored rrweb bundle. The page cannot see this script or its globals; rrweb
// still observes the DOM because the DOM is shared between worlds. Being
// outside the page's world means no patching of page natives, so canvas
// content and closed shadow roots are not captured.
//
// Entry points for the worker's executeScript calls, on the isolated world's
// window:
//   __familiarAuditStart(streamId, { maskInputs })  begin recording this document
//   __familiarAuditStop()                            flush and stop
// The worker asks whether this document records with { type: "audit_ping" };
// the answer is { streamId } (null when not recording). Every other message is
// left alone, unanswered, so content.js's listener in the same world is not
// disturbed.

(() => {
  if (window.__familiarAuditReady) return;
  window.__familiarAuditReady = true;

  const BATCH_EVENTS = 40;
  const FLUSH_EVERY_MS = 1000;

  let streamId = null;
  let seq = 0;
  let pending = [];
  let stopRecorder = null;
  let flushTimer = null;

  function shutDown() {
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = null;
    if (stopRecorder) {
      try {
        stopRecorder();
      } catch {}
    }
    stopRecorder = null;
    pending = [];
  }

  function flush() {
    if (!streamId || pending.length === 0) return;
    const events = pending;
    pending = [];
    try {
      // Sending wakes an evicted worker; the reply is irrelevant.
      const p = chrome.runtime.sendMessage({ type: "audit_events", streamId, seq, events });
      if (p && typeof p.catch === "function") p.catch(() => {});
      seq++;
    } catch {
      // The extension was reloaded or updated: this context is dead for good.
      shutDown();
      streamId = null;
    }
  }

  // Same rule and placeholder as familiar/secret-field.js.
  const SECRET_AUTOCOMPLETE = /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i;
  function secretField(el) {
    if (!el || String(el.tagName || "").toUpperCase() !== "INPUT") return false;
    const type = String(el.type || (el.getAttribute && el.getAttribute("type")) || "").trim().toLowerCase();
    return type === "password" || SECRET_AUTOCOMPLETE.test(String((el.getAttribute && el.getAttribute("autocomplete")) || ""));
  }
  function maskInput(text, el, all) {
    const s = String(text ?? "");
    if (secretField(el)) {
      const n = Array.from(s).length;
      return `(typed ${n} character${n === 1 ? "" : "s"}, hidden)`;
    }
    return all ? "*".repeat(s.length) : s;
  }
  window.__familiarAuditMaskInput = maskInput;

  window.__familiarAuditStart = (id, options = {}) => {
    if (streamId) return { ok: true, already: true, streamId };
    const rr = window.rrweb;
    if (!rr || typeof rr.record !== "function") return { ok: false, error: "rrweb is not loaded" };
    streamId = id;
    seq = 0;
    pending = [];
    try {
      stopRecorder =
        rr.record({
          emit(event) {
            pending.push(event);
            if (pending.length >= BATCH_EVENTS) flush();
          },
          recordCanvas: false,
          collectFonts: false,
          inlineStylesheet: true,
          // Every input passes through maskInput: a password field, or one
          // whose autocomplete asks for a password or a one-time code, keeps
          // only the length of its text, the rest stays as typed unless the
          // audit masks every input.
          maskAllInputs: options.maskInputs === true,
          maskInputOptions: { input: true, textarea: true, select: true, password: true },
          maskInputFn: (text, el) => maskInput(text, el, options.maskInputs === true),
          sampling: {
            mousemove: 50,
            mouseInteraction: true,
            scroll: 100,
            media: 800,
            input: "last"
          }
        }) || null;
    } catch (e) {
      shutDown();
      streamId = null;
      return { ok: false, error: String((e && e.message) || e) };
    }
    flushTimer = setInterval(flush, FLUSH_EVERY_MS);
    return { ok: true, streamId };
  };

  // Send what is buffered, stop recording, and give back the id of the
  // stream that just ended (null if none was running).
  function endStream() {
    const finished = streamId;
    flush();
    shutDown();
    streamId = null;
    return finished;
  }
  window.__familiarAuditStop = () => ({ ok: true, streamId: endStream() });

  // The worker asks which stream, if any, this page is recording.
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg && msg.type === "audit_ping") reply({ streamId: streamId ? streamId : null });
  });

  addEventListener("pagehide", flush, true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
})();
