// Shared setup for the sessions package's tests: a makeWorld() with the
// sessions module installed and a fake clock for grace periods and the
// activity indicator. Not a test file itself (run-all only runs *.test.mjs).

import { makeWorld } from "../_harness.mjs";
import { createSessions } from "../../extension/familiar/sessions/index.js";

export const flush = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

export function fakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const q = [];
  return {
    now: () => t,
    setTimeout(fn, ms) {
      const id = ++seq;
      q.push({ id, at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      const i = q.findIndex((x) => x.id === id);
      if (i >= 0) q.splice(i, 1);
    },
    pending: () => q.length,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await flush();
        q.sort((a, b) => a.at - b.at);
        const n = q[0];
        if (!n || n.at > end) break;
        q.shift();
        t = n.at;
        n.fn();
      }
      t = end;
      await flush();
    }
  };
}

/**
 * A world with the sessions module installed.
 * options: makeWorld options; deps: createSessions deps overrides.
 */
export function world(options = {}, deps = {}) {
  const clock = fakeClock();
  const { alsoInstall, ...makeOptions } = options;
  const w = makeWorld(makeOptions);
  const s = createSessions(w.familiar, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    loadCapMs: 60,
    ...deps
  });
  // Other modules that must be installed before the registry is finalized.
  if (typeof alsoInstall === "function") alsoInstall(w);
  w.finalize();
  const as = (session, name = null, extra = {}) => ({ source: "mcp", session, sessionName: name, clientId: "1", ...extra });
  return {
    ...w,
    s,
    mgr: s.mgr,
    clock,
    as,
    callAs: (tool, args, session, name = null, extra = {}) => w.call(tool, args, as(session, name, extra)),
    /** Deliver a host message through the registry, as background.js does. */
    host: (msg) => w.familiar.handleNativeMessage(msg),
    calls: (name) => w.chrome._calls.filter((c) => c.name === name),
    group: (id) => w.chrome._state.groups.get(id),
    tab: (id) => w.chrome._state.tabs.get(id)
  };
}

/** The JSON line tabs_context_mcp starts with. */
export function contextJson(text) {
  try {
    return JSON.parse(String(text).split("\n", 1)[0]);
  } catch {
    return null;
  }
}
