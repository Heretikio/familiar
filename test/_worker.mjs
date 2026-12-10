// Boot the REAL service worker (extension/background.js) inside node, against
// the chrome mock, and talk to it the way the native host does.
//
// This is the closest thing to a browser test this repository can run: the
// shipped dispatcher, the shipped built-in handlers and every installed fork
// module, with only chrome.* faked. Use it for end-to-end checks of a package
// (its slot line included); use makeWorld() from _harness.mjs for unit tests.
//
//   import { bootWorker } from "../_worker.mjs";
//   const w = await bootWorker({ tabs: [{ id: 1, url: "https://a.test/", groupId: 10 }],
//                                groups: [{ id: 10, title: "MCP" }] });
//   const r = await w.request("tabs_context_mcp", {});
//
// ES modules are cached, so a process gets ONE worker: bootWorker() returns
// the same instance on every call and ignores later options. Put tests that
// need a differently configured worker in separate files.
//
// Shared by every work package. Do not edit it from a package branch.

import { mockChrome } from "./_mock-chrome.mjs";

let booted = null;

export async function bootWorker(options = {}) {
  if (booted) return booted;

  const chrome = mockChrome(options);
  const ports = [];
  const waiters = new Map(); // request id -> resolve
  const connectNative = chrome.runtime.connectNative;
  chrome.runtime.connectNative = (name) => {
    const port = connectNative(name);
    const post = port.postMessage;
    port.postMessage = (m) => {
      post(m);
      if (m && m.id && waiters.has(m.id)) {
        const resolve = waiters.get(m.id);
        waiters.delete(m.id);
        resolve(m);
      }
    };
    ports.push(port);
    return port;
  };

  globalThis.chrome = chrome;
  globalThis.self = globalThis;
  if (typeof globalThis.addEventListener !== "function") globalThis.addEventListener = () => {};

  await import("../extension/background.js");
  // Let the worker's start-up promises (config hydration, group recovery) settle.
  await new Promise((r) => setTimeout(r, 20));

  let seq = 0;
  booted = {
    chrome,
    /** The native port the worker opened (messages it posted are in port._posted). */
    get port() {
      return ports[ports.length - 1];
    },
    /**
     * Send a tool request as the native host would and wait for the reply.
     * Resolves to the tool result; a tool_error reply resolves to
     * { error: "..." } so a test can assert on it.
     */
    request(tool, args = {}, { clientId = "1", session = "test-session", sessionName = null, timeoutMs = 5000 } = {}) {
      const id = `h${clientId}_${++seq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`no reply to ${tool} within ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.set(id, (m) => {
          clearTimeout(timer);
          resolve(m.type === "tool_error" ? { error: m.error } : m.result);
        });
        booted.port.onMessage._emit({ type: "tool_request", id, tool, args, session, sessionName });
      });
    },
    /** Deliver any other host-originated message to the worker. */
    fromHost(message) {
      booted.port.onMessage._emit(message);
    }
  };
  return booted;
}
