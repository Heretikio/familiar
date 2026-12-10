// The page side of the panel bridge: one port to the service worker, with
// request ids so several calls can be in flight.
//
// Manifest V3 stops an idle service worker after about 30 seconds, and an open
// port alone does not keep it running: only events do. A model request or a
// permission prompt easily lasts longer, and a stopped worker forgets what it
// keeps in memory (the session, a call in flight). So while the port is open
// the page sends a small ping every 20 seconds; the worker ignores it, but
// receiving it counts as activity. If the worker stops anyway, the next call
// opens a new port and says hello again.

export const PORT_NAME = "familiar-panel";

function errorResult(code, message) {
  return { content: [{ type: "text", text: `Error [${code}]: ${message}` }], isError: true };
}

/**
 * connectBridge({ runtime, hello, callTimeoutMs, helloTimeoutMs, pingMs })
 *   runtime: chrome.runtime (or a fake with connect())
 *   hello:   { type: "hello", windowId } or, headless, { type: "hello", session, sessionName }
 * -> { ready(), call(tool, args), adopt(tabId), close() }
 * call() and adopt() always resolve to a tool result; they never reject.
 */
export const PING_MS = 20000;

export function connectBridge({ runtime, hello, callTimeoutMs = 180000, helloTimeoutMs = 10000, pingMs = PING_MS, retryMs = 500, onDisconnect = null }) {
  let port = null;
  let ready = null;
  let seq = 0;
  let pingTimer = null;
  const pending = new Map();

  function stopPing() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
  }

  let lastFailure = "";

  function open() {
    let p;
    try {
      p = runtime.connect({ name: PORT_NAME });
    } catch (e) {
      // The extension was reloaded or removed under this page.
      lastFailure = e && e.message ? e.message : String(e);
      port = null;
      ready = Promise.resolve(null);
      return;
    }
    port = p;
    let resolveReady;
    ready = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const helloTimer = setTimeout(() => resolveReady(null), helloTimeoutMs);
    stopPing();
    if (pingMs > 0) {
      pingTimer = setInterval(() => {
        try {
          p.postMessage({ type: "ping" });
        } catch {}
      }, pingMs);
      // In node (tests) the timer must not keep the process alive.
      if (pingTimer && typeof pingTimer.unref === "function") pingTimer.unref();
    }
    p.onMessage.addListener((m) => {
      if (!m || typeof m !== "object") return;
      if (m.type === "hello_ack") {
        clearTimeout(helloTimer);
        resolveReady(m);
        return;
      }
      if (m.type === "result") {
        const w = pending.get(m.callId);
        if (!w) return;
        pending.delete(m.callId);
        clearTimeout(w.timer);
        w.resolve(m.result && Array.isArray(m.result.content) ? m.result : errorResult("tool_threw", "The worker sent an empty result."));
      }
    });
    p.onDisconnect.addListener(() => {
      // Read lastError here, or Chrome logs it as unchecked. "Receiving end
      // does not exist" means the worker did not take the connection (it was
      // not running and did not start in time); the next call tries again.
      try {
        const err = runtime.lastError;
        lastFailure = err && err.message ? err.message : "";
      } catch {}
      clearTimeout(helloTimer);
      resolveReady(null);
      if (port === p) {
        port = null;
        ready = null;
        stopPing();
      }
      for (const [id, w] of pending) {
        clearTimeout(w.timer);
        w.resolve(errorResult("tool_threw", "The connection to the extension's background worker closed. The call may or may not have run; check the page."));
        pending.delete(id);
      }
      if (typeof onDisconnect === "function") {
        try {
          onDisconnect();
        } catch {}
      }
    });
    p.postMessage(hello);
  }

  async function ensure() {
    if (!port) open();
    return ready;
  }

  async function send(type, payload) {
    let ack = await ensure();
    if (!ack || !port) {
      // A connection attempt is also what starts a stopped worker: try once
      // more after a moment before giving up.
      close();
      await new Promise((r) => setTimeout(r, retryMs));
      ack = await ensure();
    }
    if (!ack || !port) {
      const why = lastFailure ? ` (${lastFailure})` : "";
      return errorResult(
        "tool_threw",
        `The extension's background worker did not answer${why}. If this keeps happening, reload Familiar on the extensions page (the reload arrow on its card), then reopen the side panel.`
      );
    }
    const callId = `c${++seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(callId);
        resolve(errorResult("tool_threw", `No answer from the worker within ${Math.round(callTimeoutMs / 1000)} s. The call may still complete.`));
      }, callTimeoutMs);
      pending.set(callId, { resolve, timer });
      try {
        port.postMessage({ type, callId, ...payload });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(callId);
        resolve(errorResult("tool_threw", `Could not reach the worker: ${e && e.message ? e.message : String(e)}`));
      }
    });
  }

  function close() {
    stopPing();
    if (port) {
      try {
        port.disconnect();
      } catch {}
    }
    port = null;
    ready = null;
  }

  return {
    ready: ensure,
    call: (tool, args) => send("call", { tool, args: args || {} }),
    adopt: (tabId) => send("adopt", { tabId }),
    close
  };
}
