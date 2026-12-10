// Shared helpers for the permissions tests: a world with the module
// installed, and a way to answer prompts the way the prompt page does.
import { makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/permissions/index.js";

export const TABS = [
  { id: 1, windowId: 1, url: "https://a.test/page?q=1#f", groupId: 10 },
  { id: 2, windowId: 1, url: "https://b.test/", groupId: 10 },
  { id: 3, windowId: 1, url: "about:blank", groupId: 10 },
  { id: 9, windowId: 1, url: "https://outside.test/", groupId: -1 }
];

/**
 * A world with the permissions module installed and finalized.
 * opts: config, local, session, content, timeoutMs, builtins, before(w)
 */
export function permWorld(opts = {}) {
  const w = makeWorld({
    tabs: opts.tabs || TABS,
    groups: [{ id: 10, title: "MCP" }],
    // The rules here were written for the standard profile (what Familiar
    // shipped before profiles); profile.test.mjs covers open and strict.
    config: { safety_profile: "standard", ...(opts.config || {}) },
    local: opts.local,
    session: opts.session,
    content: opts.content,
    builtins: opts.builtins
  });
  if (opts.before) opts.before(w);
  w.parts = install(w.familiar, { timeoutMs: opts.timeoutMs ?? 40, ...(opts.installOptions || {}) });
  if (opts.beforeFinalize) opts.beforeFinalize(w);
  w.finalize();
  w.meta = (session = "test-session", extra = {}) => ({ source: "mcp", session, clientId: "1", ...extra });
  return w;
}

export const PROMPT_SENDER = (w) => ({ id: w.chrome.runtime.id, url: w.chrome.runtime.getURL("permissions/prompt.html") });

/** Deliver a permissions:decide message as a page would; resolves to the reply. */
export function sendDecide(w, promptId, decision, sender = PROMPT_SENDER(w)) {
  return new Promise((resolve) => {
    const rets = w.chrome._events.runtimeMessage._emit({ familiar: "permissions:decide", promptId, decision }, sender, resolve);
    if (!rets.includes(true)) setTimeout(() => resolve(undefined), 0);
  });
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Wait until at least n prompts are pending (or give up after ~1 s). */
export async function waitForPrompts(w, n = 1) {
  for (let i = 0; i < 100; i++) {
    if (w.parts.prompts.list().length >= n) return w.parts.prompts.list();
    await tick(10);
  }
  return w.parts.prompts.list();
}

export const count = (w, name) => w.chrome._calls.filter((c) => c.name === name).length;
export const reachedCount = (w, tool) => w.reached().filter((t) => t === tool).length;
