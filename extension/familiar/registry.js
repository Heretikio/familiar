// Familiar: the seam between background.js and the feature modules.
//
// background.js is a large service worker that every feature module needs to
// reach into. Instead of each feature editing it (and each other), features live
// in their own folder under extension/familiar/<slot>/ and talk to the worker only
// through this file:
//
//   - defineTool()   add a tool, or replace a built-in one
//   - wrapTools()    run code before/after tools (permission checks, output
//                    post-processing, frame capture) without touching them
//   - call()         invoke any tool from inside the extension (batch, side
//                    panel, shortcuts) through the same wrappers MCP calls get
//   - core           the worker's own helpers (cdp, takeScreenshot, config...)
//
// Pure JavaScript on purpose: nothing here touches chrome.*, so node tests can
// build a registry, hand it a mock core, and exercise the shipped modules.

import { activeProfile, gateDefault, isGateKey } from "./profile.js";
import { applyBypass } from "./bypass.js";

/** A plain text tool result. */
export function text(str) {
  return { content: [{ type: "text", text: String(str) }] };
}

// Text blocks a tool wrote itself, from facts it established and nothing a
// page supplied (a value's type and size, say). The untrusted-content wrapper
// (permissions/output.js) leaves them outside its markers, so a result can say
// in Familiar's own voice what the wrapped page data is. Tracked by block
// object, never by how a text reads, so page text cannot pass for one.
const ownBlocks = new WeakSet();

/** A text block of Familiar's own words. Never put page-derived text in one. */
export function ownText(str) {
  const block = { type: "text", text: String(str) };
  ownBlocks.add(block);
  return block;
}

/** Whether a block came from ownText(). */
export function isOwnText(block) {
  return !!block && typeof block === "object" && ownBlocks.has(block);
}

/**
 * A structured error result. The fixed "Error [code]: message" first line is
 * the project-wide convention: a weak local model can match on the code, and
 * isErrorResult() below recognises it so batches and workflows stop on it.
 */
export function error(code, message, hint) {
  let out = `Error [${code}]: ${message}`;
  if (hint) out += `\nNext step: ${hint}`;
  return { content: [{ type: "text", text: out }], isError: true };
}

// Failure phrasings the built-in handlers return as ordinary text results.
// They predate the isError convention, so they are recognised by shape.
const BUILTIN_FAILURE = [
  /^Error\b/,
  /^Unknown (tool|computer action)\b/,
  /is not in the MCP group\.?$/,
  /^Tab \d+ is not in /,
  /^Could not /,
  /^No element found for ref=/,
  /^No tab to close:/,
  /^Nothing closed: none of the tabs /,
  /^Invalid URL:/,
  /^Failed to /,
  /^Image \S+ not found/,
  /^Target ref=\S+ is a </,
  /\bis required for\b/,
  /\brequires '(ref|paths|key)'/,
  /^(coordinate|text|region|start_coordinate)\b.* (is|are) required/
];

/** First text block of a tool result, or "". */
export function firstText(result) {
  const items = (result && result.content) || [];
  for (const it of items) {
    if (it && it.type === "text" && typeof it.text === "string") return it.text;
  }
  return "";
}

/** True when a tool result reports a failure (new convention or built-in). */
export function isErrorResult(result) {
  if (!result) return true;
  if (result.isError === true) return true;
  const t = firstText(result).trim();
  if (!t) return false;
  const head = t.split("\n", 1)[0];
  return BUILTIN_FAILURE.some((re) => re.test(head));
}

/** Coerce whatever a handler returned into { content: [...] }. */
export function normalizeResult(result) {
  if (typeof result === "string") return text(result);
  if (result && Array.isArray(result.content)) return result;
  return text(result === undefined ? "undefined" : JSON.stringify(result, null, 2));
}

export function createRegistry() {
  let core = null;
  let finalized = false;
  let handlers = null; // the worker's toolHandlers object, once finalized

  const defined = new Map(); // name -> { handler, owner }
  const originals = new Map(); // name -> the built-in handler it replaced
  const wrappers = []; // { id, order, wrap, filter }
  const composite = new Set(); // tools that only run other tools
  const listeners = new Map(); // event -> Set<fn>
  const nativeHandlers = new Map(); // host message type -> fn
  const overrides = new Map(); // name -> fn
  const configs = new Map(); // key -> { description, default, validate }
  const modules = []; // { name, ok, error } for every install() attempt

  function publishConfig(key) {
    if (core && core.SETTING_DEFS && configs.has(key)) {
      core.SETTING_DEFS[key] = configs.get(key).description;
    }
  }

  const api = {
    text,
    ownText,
    isOwnText,
    error,
    firstText,
    isErrorResult,
    normalizeResult,

    /** The worker's helpers. Null until background.js calls setCore(). */
    get core() {
      return core;
    },
    setCore(obj) {
      core = obj;
      for (const key of configs.keys()) publishConfig(key);
    },

    get finalized() {
      return finalized;
    },

    /**
     * Install a feature module: familiar.install("agent", installAgent). A module
     * that throws while installing is recorded and skipped, so one broken
     * feature cannot stop the service worker (and every other tool) from
     * starting.
     */
    install(name, fn) {
      try {
        fn(api);
        modules.push({ name: String(name), ok: true, error: null });
        return true;
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        modules.push({ name: String(name), ok: false, error: message });
        console.error(`[familiar] module ${name} failed to install: ${message}`);
        return false;
      }
    },
    /** Every module install attempt so far: [{ name, ok, error }]. */
    modules() {
      return modules.map((m) => ({ ...m }));
    },

    /**
     * Add a tool, or replace a built-in one of the same name. The handler is
     * called as handler(args, meta). Call before finalize(). A replaced
     * built-in stays reachable through original(name).
     */
    defineTool(name, handler, owner = "") {
      if (typeof handler !== "function") throw new Error(`defineTool(${name}): handler must be a function`);
      if (finalized) throw new Error(`defineTool(${name}): registry is already finalized`);
      if (defined.has(name)) {
        console.warn(`[familiar] tool ${name} defined twice (${defined.get(name).owner} then ${owner}); last one wins`);
      }
      defined.set(name, { handler, owner });
    },

    /** The built-in handler a fork tool replaced (null if there was none). */
    original(name) {
      return originals.get(name) || null;
    },

    /**
     * Wrap tools. wrap(name, next) returns the handler to use in place of
     * next; return next itself (or nothing) to leave that tool alone.
     * Lower order sits closer to the tool, higher order sees the call first
     * and the result last. filter(name) limits which tools are wrapped.
     */
    wrapTools({ id, order = 500, wrap, filter = null }) {
      if (typeof wrap !== "function") throw new Error(`wrapTools(${id}): wrap must be a function`);
      if (finalized) throw new Error(`wrapTools(${id}): registry is already finalized`);
      wrappers.push({ id: String(id), order, wrap, filter });
    },

    /** Mark a tool as one that only runs other tools (browser_batch...). */
    markComposite(name) {
      composite.add(name);
    },
    isComposite(name) {
      return composite.has(name);
    },

    /**
     * Apply every definition and wrapper to the worker's toolHandlers object,
     * in place. Called once, at the end of background.js.
     */
    finalize(toolHandlers) {
      if (finalized) return toolHandlers;
      handlers = toolHandlers;
      for (const [name, def] of defined) {
        if (typeof toolHandlers[name] === "function") originals.set(name, toolHandlers[name]);
        toolHandlers[name] = def.handler;
      }
      const sorted = wrappers.slice().sort((a, b) => a.order - b.order);
      for (const name of Object.keys(toolHandlers)) {
        let h = toolHandlers[name];
        if (typeof h !== "function") continue;
        for (const w of sorted) {
          try {
            if (w.filter && !w.filter(name)) continue;
            const wrapped = w.wrap(name, h);
            if (typeof wrapped === "function") h = wrapped;
          } catch (e) {
            // A wrapper that cannot be built is left out; the tool still works.
            console.error(`[familiar] wrapper ${w.id} failed on ${name}: ${e && e.message}`);
          }
        }
        toolHandlers[name] = h;
      }
      finalized = true;
      return toolHandlers;
    },

    toolNames() {
      return handlers ? Object.keys(handlers) : Array.from(defined.keys());
    },
    hasTool(name) {
      // Own properties only: "constructor" and "toString" are not tools.
      return !!(handlers && typeof name === "string" && Object.prototype.hasOwnProperty.call(handlers, name) && typeof handlers[name] === "function");
    },

    /**
     * Run a tool from inside the extension, through the same wrappers an MCP
     * call goes through. Always resolves to { content: [...] }; a handler
     * that throws becomes an Error [tool_threw] result, so callers have one
     * shape to check (use isErrorResult).
     */
    async call(tool, args = {}, meta = {}) {
      const h = api.hasTool(tool) ? handlers[tool] : null;
      if (typeof h !== "function") return error("unknown_tool", `Unknown tool: ${tool}`);
      try {
        return normalizeResult(await h(args || {}, meta || {}));
      } catch (e) {
        return error("tool_threw", `${tool} failed: ${e && e.message ? e.message : String(e)}`);
      }
    },

    /** meta for a request that arrived from the native host. */
    metaFromRequest(id, msg) {
      const clientId = (String(id).match(/^h(\d+)_/) || [])[1] ?? null;
      return {
        source: "mcp",
        requestId: id,
        clientId,
        session: (msg && msg.session) || (clientId ? `client-${clientId}` : null),
        sessionName: (msg && msg.sessionName) || null,
        // Set by the native host from the MCP server's launch flag.
        bypass: !!(msg && msg.bypass === true),
        // What kind of bridge client asked, stamped by the native host from
        // its client_hello ("familiar-mac" for Familiar for Mac), else null.
        client: msg && typeof msg.client === "string" && /^[a-z0-9-]{1,40}$/.test(msg.client) ? msg.client : null
      };
    },

    /**
     * Is this call in dangerous bypass mode? Its session was started with
     * --dangerously-bypass and the person allowed such sessions on the
     * Permissions page (the bypassFlagAllowed override; without it the flag
     * counts for nothing), or the person turned bypass on for everyone.
     */
    isBypass(meta) {
      if (meta && meta.bypass === true) {
        const allowed = overrides.get("bypassFlagAllowed");
        try {
          if (typeof allowed === "function" && allowed() === true) return true;
        } catch {}
      }
      const g = overrides.get("bypassActive");
      try {
        return typeof g === "function" && g() === true;
      } catch {
        return false;
      }
    },

    // --- events (native:connect, native:disconnect, and whatever modules add)
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    emit(event, payload) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try {
          const r = fn(payload);
          if (r && typeof r.catch === "function") r.catch(() => {});
        } catch {
          // A listener must never break the worker path that emitted.
        }
      }
    },

    // --- messages the native host sends that are not tool requests
    onNativeMessage(type, fn) {
      nativeHandlers.set(type, fn);
    },
    handleNativeMessage(msg) {
      const fn = msg && nativeHandlers.get(msg.type);
      if (!fn) return false;
      try {
        const r = fn(msg);
        if (r && typeof r.catch === "function") r.catch(() => {});
      } catch {}
      return true;
    },

    // --- named behaviour overrides (isInGroup, adoptTab)
    setOverride(name, fn) {
      overrides.set(name, fn);
    },
    getOverride(name) {
      return overrides.get(name) || null;
    },

    /**
     * Declare a setting. It appears in get_config's catalog, and config()
     * returns its default until a valid value is set with set_config.
     */
    registerConfig(key, { description, default: def = null, validate = null }) {
      configs.set(key, { description: String(description), default: def, validate });
      publishConfig(key);
    },
    configKeys() {
      return Array.from(configs.keys());
    },

    /**
     * Effective config for a tab (or the defaults when tabId is omitted). A
     * gate key with no valid value of its own takes its default from the
     * safety profile in force (profile.js).
     */
    config(tabId, meta) {
      if (meta && api.isBypass(meta)) return applyBypass(api.config(tabId));
      let eff = {};
      try {
        eff = (core && core.resolvedSettings && core.resolvedSettings(tabId)) || {};
      } catch {}
      const profile = api.safetyProfile();
      const out = { ...eff };
      for (const [key, c] of configs) {
        const v = eff[key];
        const bad = v === undefined || v === null || (c.validate && !safeValidate(c.validate, v));
        if (bad) out[key] = defaultFor(key, c, profile);
      }
      if (configs.has("safety_profile")) out.safety_profile = profile;
      return out;
    },

    /** The safety profile in force: the value stored for all tabs, else the default. */
    safetyProfile() {
      let stored = null;
      try {
        stored = core && core.settingsStore && core.settingsStore.default;
        if (!stored && core && core.resolvedSettings) stored = core.resolvedSettings();
      } catch {}
      return activeProfile(stored);
    },

    /** A setting's default under the profile in force (or the one given). */
    configDefault(key, profile) {
      const c = configs.get(key);
      if (!c) return undefined;
      return defaultFor(key, c, profile || api.safetyProfile());
    }
  };

  return api;
}

function defaultFor(key, c, profile) {
  return isGateKey(key) ? gateDefault(key, profile) : c.default;
}

function safeValidate(validate, v) {
  try {
    return !!validate(v);
  } catch {
    return false;
  }
}

/** The one registry the service worker uses. Tests build their own. */
export const familiar = createRegistry();
