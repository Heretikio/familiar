// Saved conversations (chrome.storage.local["familiar_panel_v1"]) and the panel's
// side of the shared shortcut store (chrome.storage.local["familiar_shortcuts_v1"]).
//
// The storage area is passed in, so node tests use the chrome mock's area or
// a plain object with get/set/remove. Nothing here ever sees the API key.

import { toSavedForm } from "./history.js";

export const PANEL_KEY = "familiar_panel_v1";
export const SHORTCUTS_KEY = "familiar_shortcuts_v1";
export const MAX_CONVERSATIONS = 20;

function area(storage) {
  if (storage) return storage;
  return globalThis.chrome && globalThis.chrome.storage ? globalThis.chrome.storage.local : null;
}

async function read(storage, key, fallback) {
  const a = area(storage);
  if (!a) return fallback;
  try {
    const got = await a.get(key);
    return got && got[key] !== undefined ? got[key] : fallback;
  } catch {
    return fallback;
  }
}

// --- conversations ---------------------------------------------------------

export async function loadConversations(storage) {
  const v = await read(storage, PANEL_KEY, null);
  return v && Array.isArray(v.conversations) ? v.conversations : [];
}

function titleOf(messages) {
  const first = (messages || []).find((m) => m.role === "user" && !m._tool && typeof m.content === "string");
  const t = first ? first.content.replace(/\s+/g, " ").trim() : "Chat";
  return t.length > 80 ? t.slice(0, 77) + "..." : t || "Chat";
}

/**
 * Save (insert or replace) one conversation, newest first, at most 20. Does
 * nothing when saveHistory is false. conv: { id, createdAt, messages }.
 */
export async function saveConversation(storage, conv, { saveHistory = true, now = Date.now() } = {}) {
  if (!saveHistory || !conv || !conv.id) return false;
  const a = area(storage);
  if (!a) return false;
  const list = (await loadConversations(a)).filter((c) => c && c.id !== conv.id);
  const saved = {
    id: String(conv.id),
    title: titleOf(conv.messages),
    createdAt: conv.createdAt || now,
    updatedAt: now,
    toolMode: conv.toolMode || null,
    messages: toSavedForm(conv.messages)
  };
  list.unshift(saved);
  await a.set({ [PANEL_KEY]: { version: 1, conversations: list.slice(0, MAX_CONVERSATIONS) } });
  return true;
}

export async function clearConversations(storage) {
  const a = area(storage);
  if (!a) return;
  await a.remove(PANEL_KEY);
}

// --- shortcuts -------------------------------------------------------------

export const COMMAND_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export async function loadShortcuts(storage) {
  const v = await read(storage, SHORTCUTS_KEY, null);
  const list = v && Array.isArray(v.shortcuts) ? v.shortcuts : [];
  return list.filter((s) => s && typeof s.id === "string" && typeof s.command === "string");
}

/** "sc_" + 8 base36 characters. */
export function newShortcutId(random = Math.random) {
  let s = "";
  while (s.length < 8) s += Math.floor(random() * 36).toString(36);
  return `sc_${s.slice(0, 8)}`;
}

/** A command from the first words of a prompt, made unique among `taken`. */
export function commandFrom(text, taken = []) {
  const used = new Set(taken);
  const words = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4);
  let base = words.join("-").replace(/^[-_]+/, "").slice(0, 32).replace(/[-_]+$/, "");
  if (!base || !COMMAND_RE.test(base)) base = "shortcut";
  if (!used.has(base)) return base;
  for (let n = 2; n < 10000; n++) {
    const c = `${base.slice(0, 36)}-${n}`;
    if (!used.has(c)) return c;
  }
  return `${base.slice(0, 30)}-${Date.now().toString(36).slice(-8)}`;
}

/** Input names used as {{name}} in a prompt, in order of first use. */
export function inputNamesIn(prompt) {
  const out = [];
  const re = /\{\{\s*([A-Za-z_][\w-]{0,39})\s*\}\}/g;
  let m;
  while ((m = re.exec(String(prompt || "")))) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** Replace {{name}} with values (falling back to each input's default). */
export function substituteInputs(prompt, values = {}, inputs = []) {
  const defaults = {};
  for (const i of inputs || []) if (i && i.name) defaults[i.name] = i.default ?? "";
  return String(prompt || "").replace(/\{\{\s*([A-Za-z_][\w-]{0,39})\s*\}\}/g, (all, name) => {
    if (values && values[name] !== undefined && values[name] !== null) return String(values[name]);
    if (defaults[name] !== undefined) return String(defaults[name]);
    return all;
  });
}

/** Build a shortcut in the shared shape (see docs/guide/ARCHITECTURE.md). */
export function buildShortcut(promptText, existing = [], { now = Date.now(), random = Math.random } = {}) {
  const prompt = String(promptText || "").trim().slice(0, 8000);
  const ids = new Set(existing.map((s) => s.id));
  let id = newShortcutId(random);
  for (let k = 0; ids.has(id) && k < 50; k++) id = newShortcutId(random);
  const firstLine = prompt.split("\n")[0].replace(/\s+/g, " ").trim();
  return {
    id,
    command: commandFrom(prompt, existing.map((s) => s.command)),
    description: firstLine.length > 80 ? firstLine.slice(0, 77) + "..." : firstLine,
    prompt,
    steps: null,
    isWorkflow: false,
    inputs: inputNamesIn(prompt).map((name) => ({ name, description: "", default: "" })),
    url: null,
    schedule: null,
    source: "manual",
    createdAt: now,
    updatedAt: now
  };
}

/** Append a shortcut made from a user message. Returns the new shortcut. */
export async function saveAsShortcut(storage, promptText, opts = {}) {
  const a = area(storage);
  if (!a) return { error: "Storage is not available." };
  if (!String(promptText || "").trim()) return { error: "The message is empty." };
  const current = await read(a, SHORTCUTS_KEY, null);
  const list = current && Array.isArray(current.shortcuts) ? current.shortcuts.slice() : [];
  const sc = buildShortcut(promptText, list, opts);
  list.push(sc);
  await a.set({ [SHORTCUTS_KEY]: { ...(current && typeof current === "object" ? current : {}), version: 1, shortcuts: list } });
  return { shortcut: sc };
}

/** Shortcuts whose command or description match what follows the slash. */
export function filterShortcuts(shortcuts, query) {
  const q = String(query || "").toLowerCase().trim();
  const usable = (shortcuts || []).filter((s) => typeof s.prompt === "string" && s.prompt.trim());
  if (!q) return usable;
  return usable.filter((s) => s.command.toLowerCase().startsWith(q) || String(s.description || "").toLowerCase().includes(q));
}
