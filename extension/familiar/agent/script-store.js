// javascript_tool: what a tab keeps outside the page.
//
// Two kinds of record per tab, both in the extension's session storage
// (chrome.storage.session), never in the page, so a page load, a redirect or
// a reload of the page does not wipe them:
//
//   runs     A script that outlives its wait (script_timeout) keeps running in
//            the page. Familiar goes on following it, and when it ends its
//            value (or its error) is kept under the run id the timeout message
//            gave; javascript_tool run_id reads it. A run whose page went away
//            first is recorded as lost.
//   values   What scripts save on purpose with familiar.store.set(key, value),
//            from inside the page, to outlive a page load: partial results of
//            a long extraction, say. javascript_tool read_store reads them.
//            Reading goes to the agent only: values one site's page wrote are
//            never handed to another page.
//
// Bounds (STORE_LIMITS): the size of one value, of everything one tab keeps,
// and of everything together; the number of keys and runs per tab; and an age
// after which a value or a finished run is dropped. A tab's records go when
// the tab closes, and all of them when the browser quits (session storage).
//
// Writes from the page come through the content script, which forwards a DOM
// event to the worker (see content.js, "familiar:store"). Each script that
// uses familiar.store gets a token for its tab; a write without a token the
// tab was given is refused. The page runs the script, so a page could still
// write under a token it watched go by: values are page data and are always
// shown as untrusted page content.

export const STORE_AREA_KEY = "familiar_script_store_v1";

export const STORE_LIMITS = {
  /** One value, as JSON text. */
  valueChars: 256 * 1024,
  /** One run's result, as JSON text. Longer ones keep their first part. */
  resultChars: 1024 * 1024,
  /** Everything one tab keeps (values and run results). */
  tabChars: 2 * 1024 * 1024,
  /** Every tab together (Chrome's session storage holds about 10 MB). */
  allChars: 6 * 1024 * 1024,
  /** Values per tab. */
  keys: 200,
  /** Longest key, in characters. */
  keyChars: 200,
  /** Run records per tab (the oldest finished ones go first). */
  runs: 20,
  /** A value, or a finished run, is dropped this long after it was written. */
  maxAgeMs: 2 * 60 * 60 * 1000,
  /** Tokens remembered per tab. */
  tokens: 40
};

/** How long Familiar follows a script that outlived its wait. */
export const RUN_FOLLOW_MS = 30 * 60 * 1000;

const RUN_ID = /^js-[a-z0-9]{6,16}$/;

/** A run id: "js-" and ten characters a page cannot guess. */
export function newRunId() {
  return `js-${randomChars(10)}`;
}

/** A token for familiar.store writes from one script. */
export function newToken() {
  return `fs-${randomChars(20)}`;
}

export function isRunId(v) {
  return typeof v === "string" && RUN_ID.test(v);
}

function randomChars(n) {
  const bytes = new Uint8Array(n);
  try {
    globalThis.crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

const sizeOfValue = (v) => (v && typeof v.json === "string" ? v.json.length : 0);
const sizeOfRun = (r) => (r && typeof r.json === "string" ? r.json.length : 0) + (r && typeof r.error === "string" ? r.error.length : 0);

function tabSize(t) {
  let n = 0;
  for (const v of Object.values(t.values || {})) n += sizeOfValue(v);
  for (const r of Object.values(t.runs || {})) n += sizeOfRun(r);
  return n;
}

function allSize(data) {
  let n = 0;
  for (const t of Object.values(data.tabs || {})) n += tabSize(t);
  return n;
}

/** Drop what is too old; keep at most STORE_LIMITS.runs runs per tab. Mutates data. */
export function prune(data, now, limits = STORE_LIMITS) {
  for (const [id, t] of Object.entries(data.tabs || {})) {
    for (const [k, v] of Object.entries(t.values || {})) if (!v || now - v.at > limits.maxAgeMs) delete t.values[k];
    for (const [k, r] of Object.entries(t.runs || {})) {
      if (!r) delete t.runs[k];
      else if (r.state !== "running" && now - (r.ended || r.started) > limits.maxAgeMs) delete t.runs[k];
      // A run nobody can be following any more.
      else if (r.state === "running" && now - r.started > RUN_FOLLOW_MS + limits.maxAgeMs) delete t.runs[k];
    }
    const runs = Object.entries(t.runs || {});
    if (runs.length > limits.runs) {
      runs.sort((a, b) => (a[1].state === "running") - (b[1].state === "running") || (a[1].ended || a[1].started) - (b[1].ended || b[1].started));
      for (const [k] of runs.slice(0, runs.length - limits.runs)) delete t.runs[k];
    }
    t.tokens = (t.tokens || []).filter((x) => x && now - x.at <= limits.maxAgeMs).slice(-limits.tokens);
    if (!Object.keys(t.values || {}).length && !Object.keys(t.runs || {}).length && !t.tokens.length) delete data.tabs[id];
  }
  return data;
}

/**
 * The store over a storage area with get/set (chrome.storage.session).
 * Every change is read, changed and written in turn, so two writes never
 * lose each other. deps.now() for tests.
 */
export function createScriptStore(storage, deps = {}) {
  const now = deps.now || (() => Date.now());
  const limits = deps.limits || STORE_LIMITS;
  let chain = Promise.resolve();

  async function load() {
    try {
      const got = await storage.get(STORE_AREA_KEY);
      const data = got && got[STORE_AREA_KEY];
      return data && typeof data === "object" && data.tabs && typeof data.tabs === "object" ? data : { tabs: {} };
    } catch {
      return { tabs: {} };
    }
  }

  /** Run fn(data, tab) on fresh data and save it; resolves with fn's answer. */
  function change(tabId, fn) {
    const step = chain.then(async () => {
      const data = prune(await load(), now(), limits);
      const key = String(tabId);
      const tab = data.tabs[key] || { values: {}, runs: {}, tokens: [] };
      tab.values = tab.values || {};
      tab.runs = tab.runs || {};
      tab.tokens = tab.tokens || [];
      const answer = await fn(data, tab);
      if (Object.keys(tab.values).length || Object.keys(tab.runs).length || tab.tokens.length) data.tabs[key] = tab;
      else delete data.tabs[key];
      await storage.set({ [STORE_AREA_KEY]: data });
      return answer;
    });
    chain = step.catch(() => {});
    return step;
  }

  async function peek(tabId) {
    await chain;
    const data = prune(await load(), now(), limits);
    return data.tabs[String(tabId)] || null;
  }

  return {
    limits,

    /** Let one script write to its tab's values. */
    addToken(tabId, token) {
      return change(tabId, (data, tab) => {
        tab.tokens.push({ t: token, at: now() });
        tab.tokens = tab.tokens.slice(-limits.tokens);
      });
    },

    /**
     * A write from the page: { token, op: "set" | "delete" | "clear", key,
     * json }. Resolves { ok: true } or { ok: false, error }.
     */
    write(tabId, msg) {
      const m = msg || {};
      return change(tabId, (data, tab) => {
        if (typeof m.token !== "string" || !tab.tokens.some((x) => x.t === m.token)) {
          return { ok: false, error: "this script was not started by Familiar on this tab, so it cannot write here" };
        }
        if (m.op === "clear") {
          tab.values = {};
          return { ok: true };
        }
        const key = typeof m.key === "string" ? m.key : "";
        if (!key || key.length > limits.keyChars) return { ok: false, error: `a key is 1 to ${limits.keyChars} characters` };
        if (m.op === "delete") {
          delete tab.values[key];
          return { ok: true };
        }
        if (m.op !== "set") return { ok: false, error: "unknown operation" };
        const json = m.json;
        if (typeof json !== "string") return { ok: false, error: "the value did not arrive as JSON" };
        if (json.length > limits.valueChars) return { ok: false, error: `the value is ${json.length} characters as JSON; at most ${limits.valueChars} fit` };
        try {
          JSON.parse(json);
        } catch {
          return { ok: false, error: "the value did not arrive as JSON" };
        }
        const before = tab.values[key];
        if (!before && Object.keys(tab.values).length >= limits.keys) return { ok: false, error: `this tab already keeps ${limits.keys} values; delete some first` };
        const grow = json.length - sizeOfValue(before);
        if (tabSize(tab) + grow > limits.tabChars) return { ok: false, error: `this tab's store is full (${limits.tabChars} characters); delete or clear values first` };
        if (allSize(data) + grow > limits.allChars) return { ok: false, error: "Familiar's script store is full for now; delete or clear values first" };
        tab.values[key] = { json, at: now() };
        return { ok: true };
      });
    },

    /** A script outlived its wait: record it as running. */
    startRun(tabId, runId, started) {
      return change(tabId, (data, tab) => {
        tab.runs[runId] = { state: "running", started: started || now() };
      });
    },

    /**
     * The run ended. outcome: { result } (a Runtime.evaluate-shaped value),
     * { error } (the script threw; its text) or { lost } (why its value is gone).
     */
    endRun(tabId, runId, outcome) {
      return change(tabId, (data, tab) => {
        const run = tab.runs[runId] || { started: now() };
        const o = outcome || {};
        const ended = now();
        if (o.lost) {
          tab.runs[runId] = { state: "lost", started: run.started, ended, why: String(o.lost).slice(0, 500) };
          return;
        }
        if (o.error !== undefined) {
          tab.runs[runId] = { state: "error", started: run.started, ended, error: String(o.error).slice(0, limits.valueChars) };
          return;
        }
        let json;
        try {
          json = JSON.stringify(o.result === undefined ? { type: "undefined" } : o.result);
        } catch {
          json = JSON.stringify({ type: "string", value: "(a value Familiar could not keep)" });
        }
        let cut = 0;
        if (json.length > limits.resultChars) {
          // Keep the start of the value as text; say how long it was.
          cut = json.length;
          json = JSON.stringify({ type: "string", value: json.slice(0, limits.resultChars) });
        }
        const room = limits.tabChars - (tabSize(tab) - sizeOfRun(tab.runs[runId]));
        if (json.length > room || allSize(data) + json.length > limits.allChars) {
          tab.runs[runId] = { state: "lost", started: run.started, ended, why: `its value was ${json.length} characters as JSON, more than this tab's store had room for` };
          return;
        }
        tab.runs[runId] = { state: "done", started: run.started, ended, json, ...(cut ? { cut } : {}) };
      });
    },

    /** One run's record, or null. */
    async run(tabId, runId) {
      const tab = await peek(tabId);
      return (tab && tab.runs && tab.runs[runId]) || null;
    },

    /** The tab's values as { key: { json, at } } (may be empty). */
    async values(tabId) {
      const tab = await peek(tabId);
      return (tab && tab.values) || {};
    },

    /** The tab closed: everything it kept goes. */
    forgetTab(tabId) {
      return change(tabId, (data, tab) => {
        tab.values = {};
        tab.runs = {};
        tab.tokens = [];
      });
    }
  };
}

/**
 * The text that goes in front of a script that uses familiar.store: a
 * `familiar` object in the script's own scope (never on window) whose
 * store.set, store.delete and store.clear send the write to the content
 * script as a DOM event and resolve true once Familiar kept it (false when
 * it refused or did not answer within 5 s). set throws at once for a value
 * that is not JSON or is too large, so the script finds out where it is.
 * One line, so the script's own line numbers stay true.
 */
export function storePrelude(token, limits = STORE_LIMITS) {
  const T = JSON.stringify(token);
  return (
    `const familiar=(()=>{const T=${T},M=${limits.valueChars};let n=0;` +
    `const send=(op,key,value)=>{let json;if(op==="set"){try{json=JSON.stringify(value)}catch(e){throw new TypeError("familiar.store.set: the value cannot be saved as JSON ("+(e&&e.message)+")")}` +
    `if(json===undefined)throw new TypeError("familiar.store.set: the value cannot be saved as JSON");` +
    `if(json.length>M)throw new RangeError("familiar.store.set: the value is "+json.length+" characters as JSON; at most "+M+" fit")}` +
    `const id=T.slice(-6)+":"+(++n);const d=document;return new Promise((resolve)=>{let timer;` +
    `const done=(e)=>{let r;try{r=JSON.parse(e.detail)}catch(x){return}if(!r||r.id!==id)return;d.removeEventListener("familiar:store-reply",done);clearTimeout(timer);resolve(r.ok===true)};` +
    `timer=setTimeout(()=>{d.removeEventListener("familiar:store-reply",done);resolve(false)},5000);d.addEventListener("familiar:store-reply",done);` +
    `d.dispatchEvent(new CustomEvent("familiar:store",{detail:JSON.stringify({token:T,id,op,key:String(key),json})}))})};` +
    `return Object.freeze({store:Object.freeze({set:(key,value)=>send("set",key,value),delete:(key)=>send("delete",key),clear:()=>send("clear","")})})})();`
  );
}

/** Whether a script uses familiar.store (only then does it get the prelude). */
export function usesStore(code) {
  return /\bfamiliar\s*\??\.\s*store\b/.test(String(code || ""));
}
