// Test world for the session audit: a fake chrome for the worker side whose
// tabs run the real extension/audit/inject.js in a node vm context, with a
// fake rrweb whose recorder the test drives by hand.
//
//   const w = auditWorld();
//   w.addTab(1, { url: "https://a.test/x", title: "A" });
//   w.addTab(2, { restricted: true });
//   ... worker calls ...
//   w.tab(1).emit(40)      rrweb emits 40 events (a flush follows at 40)
//   w.tab(1).tickFlush()   the page's 1 s flush interval fires
//   await w.deliver()      page messages reach the worker (claimRuntimeMessage)
//   w.tab(1).navigate()    fresh document, nothing injected

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INJECT_SRC = fs.readFileSync(path.join(ROOT, "extension/audit/inject.js"), "utf8");

function makeDocument(tab) {
  let visibility = "visible";
  const listeners = {};
  return {
    get visibilityState() {
      return visibility;
    },
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    _hide() {
      visibility = "hidden";
      for (const fn of listeners.visibilitychange || []) fn({ type: "visibilitychange" });
    },
    _tab: tab
  };
}

export function auditWorld({ onPageMessage } = {}) {
  const tabs = new Map();
  const outbox = []; // messages pages sent with chrome.runtime.sendMessage
  const calls = { executeScript: [], sendMessage: [] };
  let sendThrows = false;

  function newDocument(tab) {
    const intervals = new Map();
    let nextInterval = 1;
    const winListeners = {};
    const runtimeListeners = [];
    const recorder = { emit: null, options: null, stopped: 0 };
    const document = makeDocument(tab);
    const sandbox = {
      document,
      console,
      setInterval(fn, ms) {
        const id = nextInterval++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
      addEventListener(type, fn) {
        (winListeners[type] ||= []).push(fn);
      },
      chrome: {
        runtime: {
          sendMessage(msg) {
            if (sendThrows) throw new Error("Extension context invalidated.");
            outbox.push({ tabId: tab.id, msg: structuredClone(msg) });
            return Promise.resolve(undefined);
          },
          onMessage: {
            addListener(fn) {
              runtimeListeners.push(fn);
            }
          }
        }
      }
    };
    sandbox.window = sandbox;
    const ctx = vm.createContext(sandbox);
    return {
      ctx,
      sandbox,
      intervals,
      winListeners,
      runtimeListeners,
      recorder,
      loaded: { rrweb: false, inject: false },
      eventSeq: 0
    };
  }

  function addTab(id, { url = `https://site${id}.test/`, title = `Site ${id}`, restricted = false } = {}) {
    const tab = { id, url, title, restricted };
    tab.doc = newDocument(tab);
    tabs.set(id, tab);
    return tab;
  }

  function loadRrweb(doc) {
    doc.sandbox.rrweb = {
      record(options) {
        doc.recorder.emit = options.emit;
        doc.recorder.options = options;
        return () => {
          doc.recorder.stopped++;
          doc.recorder.emit = null;
        };
      }
    };
    doc.loaded.rrweb = true;
  }

  const chrome = {
    tabs: {
      async sendMessage(tabId, msg, opts) {
        calls.sendMessage.push({ tabId, msg, opts });
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("No tab with id: " + tabId);
        let answer;
        let answered = false;
        for (const fn of tab.doc.runtimeListeners) {
          fn(msg, { id: "ext" }, (r) => {
            if (!answered) {
              answered = true;
              answer = r;
            }
          });
        }
        if (!answered) throw new Error("Could not establish connection. Receiving end does not exist.");
        return answer;
      },
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("No tab with id: " + tabId);
        return { id: tabId, url: tab.url, title: tab.title };
      }
    },
    scripting: {
      async executeScript({ target, files, func, args = [] }) {
        calls.executeScript.push({ tabId: target.tabId, files: files || null, func: func ? func.name : null, args });
        const tab = tabs.get(target.tabId);
        if (!tab) throw new Error("No tab with id: " + target.tabId);
        if (tab.restricted) throw new Error("Cannot access contents of the page.");
        const doc = tab.doc;
        if (files) {
          for (const f of files) {
            if (f === "vendor/rrweb.umd.min.js") loadRrweb(doc);
            else if (f === "audit/inject.js") {
              vm.runInContext(INJECT_SRC, doc.ctx, { filename: "inject.js" });
              doc.loaded.inject = true;
            } else throw new Error("Could not load file: " + f);
          }
          return [{ frameId: 0, result: undefined }];
        }
        const result = vm.runInContext(`(${func.toString()})(...${JSON.stringify(args)})`, doc.ctx);
        return [{ frameId: 0, result: result === undefined ? undefined : JSON.parse(JSON.stringify(result)) }];
      }
    }
  };

  return {
    chrome,
    calls,
    outbox,
    addTab,
    tab(id) {
      const tab = tabs.get(id);
      const doc = tab.doc;
      return {
        raw: tab,
        doc,
        /** rrweb emits n events. */
        emit(n = 1, size = 10) {
          for (let i = 0; i < n; i++) {
            if (!doc.recorder.emit) throw new Error("not recording");
            doc.recorder.emit({ type: 3, timestamp: 1000 + doc.eventSeq, data: { n: doc.eventSeq++, pad: "x".repeat(size) } });
          }
        },
        tickFlush() {
          for (const { fn } of doc.intervals.values()) fn();
        },
        pagehide() {
          for (const fn of doc.winListeners.pagehide || []) fn({ type: "pagehide" });
        },
        hide() {
          doc.sandbox.document._hide();
        },
        navigate(url = tab.url, title = tab.title) {
          tab.url = url;
          tab.title = title;
          tab.doc = newDocument(tab);
        },
        get isRecording() {
          return !!doc.recorder.emit;
        }
      };
    },
    /** Hand every queued page message to the worker module and wait for the ingests. */
    async deliver(audit) {
      const batch = outbox.splice(0);
      const results = [];
      for (const { msg } of batch) {
        if (onPageMessage) onPageMessage(msg);
        results.push(await audit.ingest(msg));
      }
      return results;
    },
    setSendThrows(v) {
      sendThrows = v;
    }
  };
}
