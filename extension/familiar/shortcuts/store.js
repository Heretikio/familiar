// Saved shortcuts: chrome.storage.local["familiar_shortcuts_v1"].
//
// The stored shape is a contract with the side panel package (it reads the
// list and may append to it), so every write goes through normalizeShortcut()
// and validateShortcut() here, and every read tolerates entries another
// writer left half filled: missing fields get defaults, nothing throws.
//
// No chrome.* at import time: the settings page and node tests import this
// file too. makeStore() takes the storage area and the clock.

import { validateSchedule } from "./schedule.js";

export const STORE_KEY = "familiar_shortcuts_v1";
export const COMMAND_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const INPUT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
export const SOURCES = ["manual", "recording", "agent"];
export const LIMITS = { prompt: 20000, steps: 200, inputs: 20, description: 500 };

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v, def = "") => (typeof v === "string" ? v : def);

/** "sc_" + 8 base36 characters. */
export function newShortcutId(random = Math.random) {
  let s = "";
  while (s.length < 8) s += Math.floor(random() * 36).toString(36);
  return "sc_" + s;
}

// A stored entry without an id still needs a stable one (the settings page
// edits by id), so derive it from the command instead of a random value.
function derivedId(seed) {
  let h = 2166136261;
  for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return "sc_" + h.toString(36).padStart(8, "0").slice(-8);
}

/** "/Summarize " -> "summarize". Leading slashes and outer spaces are dropped. */
export function cleanCommand(command) {
  return str(command).trim().replace(/^\/+/, "").toLowerCase();
}

function normalizeInputs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const i of raw) {
    if (typeof i === "string") out.push({ name: i, description: "", default: null });
    else if (isObj(i)) {
      out.push({
        name: str(i.name),
        description: str(i.description),
        default: i.default === undefined || i.default === null ? null : String(i.default)
      });
    }
  }
  return out;
}

function normalizeSteps(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return raw.map((s) => ({
    name: isObj(s) ? str(s.name) : "",
    input: isObj(s) && isObj(s.input) ? s.input : {}
  }));
}

/**
 * Fill every field of the contract shape, tolerating missing or odd values.
 * Never throws. Returns null only for something that is not an object.
 */
export function normalizeShortcut(raw, index = 0) {
  if (!isObj(raw)) return null;
  const command = cleanCommand(raw.command);
  const steps = normalizeSteps(raw.steps);
  const source = SOURCES.includes(raw.source) ? raw.source : "manual";
  const created = Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : derivedId(`${command}#${index}`),
    command,
    description: str(raw.description),
    prompt: str(raw.prompt),
    steps,
    isWorkflow: raw.isWorkflow === true || !!steps || source === "recording",
    inputs: normalizeInputs(raw.inputs),
    url: typeof raw.url === "string" && raw.url.trim() ? raw.url.trim() : null,
    schedule: isObj(raw.schedule) ? { ...raw.schedule } : null,
    source,
    createdAt: created,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : created
  };
}

/** Read the stored list from whatever is in storage, without throwing. */
export function readList(stored) {
  const list = isObj(stored) && Array.isArray(stored.shortcuts) ? stored.shortcuts : Array.isArray(stored) ? stored : [];
  const out = [];
  list.forEach((raw, i) => {
    const sc = normalizeShortcut(raw, i);
    if (sc) out.push(sc);
  });
  return out;
}

export function isHttpUrl(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Pure. Returns a list of problems (plain sentences); empty means valid.
 * `others` are the other stored shortcuts, for the unique-command check.
 */
export function validateShortcut(sc, others = [], limits = LIMITS) {
  const problems = [];
  if (!isObj(sc)) return ["A shortcut must be an object."];
  const command = str(sc.command);
  if (!COMMAND_RE.test(command)) {
    problems.push("command must be 1 to 40 characters: lower-case letters, digits, - and _, starting with a letter or digit (no leading slash).");
  } else if (others.some((o) => o && o.command === command && o.id !== sc.id)) {
    problems.push(`command /${command} is already used by another shortcut.`);
  }
  if (typeof sc.description !== "string") problems.push("description must be text.");
  else if (sc.description.length > limits.description) problems.push(`description is longer than ${limits.description} characters.`);
  const prompt = str(sc.prompt);
  if (prompt.length > limits.prompt) problems.push(`prompt is longer than ${limits.prompt} characters.`);
  const steps = sc.steps;
  if (steps !== null && steps !== undefined && !Array.isArray(steps)) problems.push("steps must be a list or null.");
  const hasSteps = Array.isArray(steps) && steps.length > 0;
  if (!prompt.trim() && !hasSteps) problems.push("A shortcut needs a prompt or at least one step.");
  if (Array.isArray(steps)) {
    if (steps.length > limits.steps) problems.push(`at most ${limits.steps} steps are allowed (got ${steps.length}).`);
    steps.forEach((s, i) => {
      if (!isObj(s) || typeof s.name !== "string" || !/^[a-z][a-z0-9_]*$/.test(s.name)) {
        problems.push(`step ${i + 1} needs a tool name (for example "navigate").`);
      } else if (s.input !== undefined && s.input !== null && !isObj(s.input)) {
        problems.push(`step ${i + 1} (${s.name}): input must be an object.`);
      }
    });
  }
  if (!Array.isArray(sc.inputs)) problems.push("inputs must be a list.");
  else {
    if (sc.inputs.length > limits.inputs) problems.push(`at most ${limits.inputs} inputs are allowed.`);
    const seen = new Set();
    sc.inputs.forEach((inp, i) => {
      const name = isObj(inp) ? inp.name : undefined;
      if (typeof name !== "string" || !INPUT_NAME_RE.test(name)) {
        problems.push(`input ${i + 1} needs a name of letters, digits and _ (used as {{name}}).`);
      } else if (name === "tabId") {
        problems.push("tabId is filled in automatically; do not declare it as an input.");
      } else if (seen.has(name)) {
        problems.push(`input ${name} is declared twice.`);
      } else seen.add(name);
      if (isObj(inp) && inp.default !== undefined && inp.default !== null && typeof inp.default !== "string") {
        problems.push(`input ${name}: default must be text.`);
      }
    });
  }
  if (sc.url !== null && sc.url !== undefined && !isHttpUrl(sc.url)) problems.push("url must start with http:// or https://.");
  if (sc.schedule !== null && sc.schedule !== undefined) {
    for (const p of validateSchedule(sc.schedule)) problems.push(`schedule: ${p}`);
  }
  if (!SOURCES.includes(sc.source)) problems.push(`source must be one of ${SOURCES.join(", ")}.`);
  return problems;
}

/**
 * Prepare entries from an exported file for import. Every entry is validated;
 * a schedule arrives switched off (the owner turns it on after looking at it).
 * Returns { accepted: [shortcut], rejected: [{ command, problems }], notes: [text] }.
 */
export function prepareImport(data, existing = [], { now = Date.now(), random = Math.random } = {}) {
  const entries = Array.isArray(data) ? data : isObj(data) && Array.isArray(data.shortcuts) ? data.shortcuts : null;
  if (!entries) return { accepted: [], rejected: [{ command: "", problems: ["The file does not hold a shortcuts list."] }], notes: [] };
  const accepted = [];
  const rejected = [];
  const notes = [];
  for (let i = 0; i < entries.length; i++) {
    const sc = normalizeShortcut(entries[i], i);
    if (!sc) {
      rejected.push({ command: "", problems: [`entry ${i + 1} is not an object.`] });
      continue;
    }
    sc.id = newShortcutId(random);
    sc.createdAt = now;
    sc.updatedAt = now;
    if (sc.schedule) {
      if (sc.schedule.enabled) notes.push(`/${sc.command}: its schedule was imported switched off. Switch it on in the editor when you have checked it.`);
      sc.schedule = { ...sc.schedule, enabled: false };
    }
    const problems = validateShortcut(sc, [...existing, ...accepted]);
    if (problems.length) rejected.push({ command: sc.command, problems });
    else accepted.push(sc);
  }
  return { accepted, rejected, notes };
}

/**
 * The store over a chrome.storage area. Writes are queued so two saves in the
 * same worker never read the same old list and drop each other's change.
 */
export function makeStore({ area, now = () => Date.now(), random = Math.random } = {}) {
  const getArea = () => area || globalThis.chrome.storage.local;
  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  async function readRaw() {
    try {
      const got = await getArea().get(STORE_KEY);
      return got ? got[STORE_KEY] : undefined;
    } catch {
      return undefined;
    }
  }
  async function write(list) {
    await getArea().set({ [STORE_KEY]: { version: 1, shortcuts: list } });
  }

  async function listShortcuts() {
    return readList(await readRaw());
  }

  async function getShortcut(idOrCommand) {
    if (typeof idOrCommand !== "string" || !idOrCommand.trim()) return null;
    const list = await listShortcuts();
    const key = idOrCommand.trim();
    return list.find((s) => s.id === key) || list.find((s) => s.command === cleanCommand(key)) || null;
  }

  /**
   * Create (no id, or an id not stored yet) or update (a stored id).
   * Returns { ok: true, shortcut, created } or { ok: false, problems }.
   */
  function saveShortcut(input, { limits = LIMITS } = {}) {
    return serial(async () => {
      const list = await listShortcuts();
      const idx = isObj(input) && typeof input.id === "string" ? list.findIndex((s) => s.id === input.id) : -1;
      const prev = idx >= 0 ? list[idx] : null;
      const merged = { ...(prev || {}), ...(isObj(input) ? input : {}) };
      // A save that sends steps: [] means "no steps".
      if (Array.isArray(merged.steps) && merged.steps.length === 0) merged.steps = null;
      const sc = normalizeShortcut(merged);
      if (!prev) {
        // A new shortcut keeps an id the caller chose only when it has the
        // contract's form (the panel package may pick its own).
        const wanted = isObj(input) ? input.id : null;
        sc.id = typeof wanted === "string" && /^sc_[a-z0-9]{8}$/.test(wanted) ? wanted : newShortcutId(random);
      }
      const problems = validateShortcut(sc, list, limits);
      if (problems.length) return { ok: false, problems };
      const t = now();
      sc.createdAt = prev ? prev.createdAt || t : t;
      sc.updatedAt = t;
      if (prev) list[idx] = sc;
      else list.push(sc);
      await write(list);
      return { ok: true, shortcut: sc, created: !prev };
    });
  }

  function deleteShortcut(idOrCommand) {
    return serial(async () => {
      const list = await listShortcuts();
      const target = list.find((s) => s.id === idOrCommand) || list.find((s) => s.command === cleanCommand(idOrCommand));
      if (!target) return false;
      await write(list.filter((s) => s.id !== target.id));
      return true;
    });
  }

  /** Change one stored shortcut in place (used to switch off a finished "once"). */
  function patchShortcut(id, patch) {
    return serial(async () => {
      const list = await listShortcuts();
      const idx = list.findIndex((s) => s.id === id);
      if (idx < 0) return null;
      list[idx] = { ...list[idx], ...patch, updatedAt: now() };
      await write(list);
      return list[idx];
    });
  }

  /** Add already validated shortcuts (import). */
  function addMany(shortcuts) {
    return serial(async () => {
      const list = await listShortcuts();
      for (const sc of shortcuts) list.push(sc);
      await write(list);
      return list.length;
    });
  }

  return { listShortcuts, getShortcut, saveShortcut, deleteShortcut, patchShortcut, addMany, readRaw };
}

let defaultStore = null;
const store = () => (defaultStore ||= makeStore());
export const listShortcuts = (...a) => store().listShortcuts(...a);
export const getShortcut = (...a) => store().getShortcut(...a);
export const saveShortcut = (...a) => store().saveShortcut(...a);
export const deleteShortcut = (...a) => store().deleteShortcut(...a);

/**
 * Pure. Parse the settings page's JSON text fields. Returns { value, error }.
 * kind "steps": empty text means null; otherwise a list of { name, input }.
 * kind "inputs": empty text means []; otherwise a list of { name, description, default }.
 */
export function parseJsonField(text, kind) {
  const raw = String(text || "").trim();
  if (!raw) return { value: kind === "steps" ? null : [], error: null };
  let v;
  try {
    v = JSON.parse(raw);
  } catch (e) {
    return { value: null, error: `Not valid JSON: ${e && e.message ? e.message : e}` };
  }
  if (!Array.isArray(v)) return { value: null, error: "Must be a JSON list: [ ... ]." };
  if (kind === "steps") {
    for (let i = 0; i < v.length; i++) {
      const s = v[i];
      if (!isObj(s) || typeof s.name !== "string" || !s.name) return { value: null, error: `Item ${i + 1} needs "name" (a tool name), e.g. {"name": "navigate", "input": {"url": "https://..."}}.` };
      if (s.input !== undefined && !isObj(s.input)) return { value: null, error: `Item ${i + 1}: "input" must be an object.` };
    }
    const steps = v.map((s) => ({ name: s.name, input: isObj(s.input) ? s.input : {} }));
    return { value: steps.length ? steps : null, error: null };
  }
  for (let i = 0; i < v.length; i++) {
    if (!isObj(v[i]) || typeof v[i].name !== "string") return { value: null, error: `Item ${i + 1} needs "name", e.g. {"name": "term", "description": "what to search", "default": "shoes"}.` };
  }
  return {
    value: v.map((i) => ({
      name: i.name,
      description: typeof i.description === "string" ? i.description : "",
      default: i.default === undefined || i.default === null ? null : String(i.default)
    })),
    error: null
  };
}
