// Small pure helpers shared by the agent package's files. No chrome.* here.

/**
 * Make a page-controlled string (title, URL, dialog message, element text)
 * safe to print in our own result text, outside any untrusted-content
 * wrapper. A page can put a newline and "SYSTEM: ..." in its title; once the
 * whitespace is collapsed, control characters dropped and double quotes
 * swapped for single ones, the caller prints it inside double quotes and it
 * reads as one quoted value, not as a new instruction line.
 */
export function oneLine(str, max = 120) {
  let s = str === undefined || str === null ? "" : String(str);
  // Control characters (C0, DEL, C1) and the Unicode line and paragraph
  // separators, which some renderers treat as a line break.
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/"/g, "'");
  if (s.length > max) s = s.slice(0, Math.max(0, max - 3)).trimEnd() + "...";
  return s;
}

/** oneLine, printed inside double quotes. */
export function quoted(str, max) {
  return `"${oneLine(str, max)}"`;
}

/** Limits for oneLine, by kind of string (review rule R4). */
export const LIMITS = { title: 120, url: 200, dialog: 200, element: 80 };

/** Every text block of a result, joined with newlines. */
export function allText(result) {
  const items = (result && result.content) || [];
  return items
    .filter((it) => it && it.type === "text" && typeof it.text === "string")
    .map((it) => it.text)
    .join("\n");
}

/** A numeric tab id from a number or a numeric string, else null. */
export function tabIdOf(args) {
  const v = args && args.tabId;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

/** Structural equality for setting values (primitives, arrays, plain objects). */
export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** The exact text built-in handlers return for a tab outside the group (R1). */
export function notInGroup(familiar, tabId) {
  return familiar.text(`Tab ${tabId} is not in the MCP group.`);
}

/**
 * Wait until the worker has loaded the stored settings. Manifest V3 restarts
 * the service worker, and the first call after a restart can arrive before
 * chrome.storage has answered: without this it would run on default settings
 * (and set_config feedback would "restore" a value that was never loaded).
 */
export async function configReady(familiar) {
  try {
    await (familiar.core && familiar.core.configHydrated);
  } catch {}
}

/** Append a text block to a result, keeping its other fields. */
export function appendText(result, text) {
  if (!text) return result;
  const content = Array.isArray(result && result.content) ? result.content.slice() : [];
  content.push({ type: "text", text });
  return { ...result, content };
}

/** Settle like `work`, or with `fallback` once `ms` have passed (a page that never answers). */
export function withinMs(work, ms, fallback = null) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([Promise.resolve(work).catch(() => fallback), late]).finally(() => clearTimeout(timer));
}
