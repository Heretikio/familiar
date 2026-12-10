// Helpers for the panel package's tests. Not a test file itself (run-all only
// picks *.test.mjs).

import { makeEvent } from "../_mock-chrome.mjs";

/** No test may open a network connection: any real fetch throws. */
export function blockNetwork() {
  globalThis.fetch = () => {
    throw new Error("network access is disabled in tests");
  };
}

/** A fake fetch that answers from a function and records every request. */
export function fakeFetch(answer) {
  const requests = [];
  const fn = async (url, init = {}) => {
    const req = { url, init, body: init.body ? JSON.parse(init.body) : null };
    requests.push(req);
    const r = await answer(req, requests.length);
    if (r instanceof Error) throw r;
    return r;
  };
  fn.requests = requests;
  return fn;
}

/** A minimal Response stand-in. */
export function response(status, body, extra = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, type: "basic", redirected: false, text: async () => text, ...extra };
}

/** An OpenAI chat completion body. */
export function completion({ content = "", toolCalls = null, reasoning = null, finish = "stop" } = {}) {
  const message = { role: "assistant", content };
  if (toolCalls) {
    message.tool_calls = toolCalls.map((c, i) => ({
      id: c.id || `call_${i}`,
      type: "function",
      function: { name: c.name, arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments || {}) }
    }));
  }
  if (reasoning) message.reasoning_content = reasoning;
  return { id: "x", object: "chat.completion", choices: [{ index: 0, message, finish_reason: toolCalls ? "tool_calls" : finish }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
}

/**
 * A scripted model for runTurn: each chat() returns the next reply (an object
 * in llm-client's result shape, or a function of the request).
 */
export function scriptedLlm(replies, baseUrl = "http://127.0.0.1:8080/v1") {
  const requests = [];
  return {
    baseUrl,
    requests,
    async chat(req) {
      requests.push(JSON.parse(JSON.stringify({ messages: req.messages, tools: req.tools || null })));
      const next = replies.shift();
      if (next === undefined) return { content: "(script ended)", reasoning: "", toolCalls: [], finishReason: "stop" };
      const r = typeof next === "function" ? await next(req, requests.length) : next;
      return { content: "", reasoning: "", toolCalls: [], finishReason: "stop", ...r };
    }
  };
}

export const say = (content) => ({ content });
export const call = (name, args, id) => ({ toolCalls: [{ id: id || `c_${name}_${Math.random().toString(36).slice(2, 7)}`, name, arguments: typeof args === "string" ? args : JSON.stringify(args || {}) }] });

/**
 * Open a port to the worker's onConnect listeners the way an extension page
 * (or, with another url, a content script) would.
 */
export function openPort(chrome, { name = "familiar-panel", url = null, id = null } = {}) {
  const sender = { id: id ?? chrome.runtime.id, url: url ?? chrome.runtime.getURL("sidepanel/panel.html") };
  const mk = () => ({ name, onMessage: makeEvent(), onDisconnect: makeEvent(), sender });
  const page = mk();
  const worker = mk();
  const received = [];
  page.postMessage = (m) => queueMicrotask(() => worker.onMessage._emit(m, worker));
  worker.postMessage = (m) => {
    received.push(m);
    queueMicrotask(() => page.onMessage._emit(m, page));
  };
  page.disconnect = () => queueMicrotask(() => worker.onDisconnect._emit(worker));
  worker.disconnect = () => queueMicrotask(() => page.onDisconnect._emit(page));
  chrome._events.runtimeConnect._emit(worker);
  return { page, worker, received };
}

/** A runtime whose connect() hands out openPort() pairs (for bridge-client). */
export function pageRuntime(chrome, opts = {}) {
  return {
    connect: ({ name }) => openPort(chrome, { name, ...opts }).page
  };
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
