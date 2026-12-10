// set_config feedback: never say "Set" for a value that is not in effect.
//
// The built-in set_config stores any value, and the registry quietly uses the
// default when a module's validator rejects the stored one. A model that sent
// read_page_max_chars="12000" (a string) was told "Set" while nothing changed.
// This wrapper checks the effective value after the call: a string that is
// clearly a boolean or a number is stored once more as that type; anything
// still rejected is put back to the old value and reported as invalid_args.
// Keys no module registered pass through untouched.

import { configReady, deepEqual } from "./util.js";

/** "true" / "false" / numeric strings to their natural type, else undefined. */
export function coerceSetting(value) {
  if (typeof value !== "string") return undefined;
  const s = value.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * The value set_config would overwrite: the global one without a tabId, the
 * tab's own override with one (undefined when there is none). Falls back to
 * the effective value when the worker's raw config is not reachable.
 */
export function storedValue(core, key, tabId) {
  const state = core.settingsStore;
  if (state && state.default && state.byTab) {
    if (tabId === undefined || tabId === null) return state.default[key];
    return (state.byTab[String(tabId)] || {})[key];
  }
  return core.resolvedSettings(tabId)[key];
}

export function installConfigFeedback(familiar) {
  familiar.wrapTools({
    id: "agent-config-feedback",
    order: 200,
    filter: (name) => name === "set_config",
    wrap: (name, next) => async (args, meta) => {
      const a = args || {};
      const { key, value } = a;
      if (value === null || value === undefined) return next(args, meta);
      if (typeof key !== "string" || !familiar.configKeys().includes(key)) return next(args, meta);
      const tabId = a.tabId === undefined || a.tabId === null ? undefined : a.tabId;
      const core = familiar.core;
      // The stored settings must be loaded before "the old value" is read:
      // right after a worker restart it would otherwise read as unset, and a
      // refused value would end with the real stored value deleted.
      await configReady(familiar);

      // What is stored in the scope this call writes to. For a per-tab call
      // that is the tab's own override, not the merged value: putting the
      // merged value back would pin the tab to today's global value.
      let prev;
      try {
        prev = storedValue(core, key, tabId);
      } catch {}

      const result = await next(args, meta);
      if (familiar.isErrorResult(result)) return result;
      if (deepEqual(familiar.config(tabId)[key], value)) return result;

      const coerced = coerceSetting(value);
      if (coerced !== undefined) {
        const again = await next({ ...a, value: coerced }, meta);
        if (!familiar.isErrorResult(again) && deepEqual(familiar.config(tabId)[key], coerced)) return again;
      }

      // Still rejected: put the old value back, so the failed call changed nothing.
      await next({ key, value: prev === undefined ? null : prev, tabId: a.tabId }, meta);
      const description = (core.SETTING_DEFS && core.SETTING_DEFS[key]) || "";
      return familiar.error("invalid_args", `${JSON.stringify(value)} is not a valid value for ${key}. ${description}`.trim(), `Call set_config again with a valid value for ${key}, or call get_config to see every setting.`);
    }
  });
}
