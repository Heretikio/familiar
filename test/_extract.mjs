// Test helper: pull a single function (or object-literal method) out of a
// source file as text, and run such text with injected collaborators.
//
//   import { ROOT, extractFunction, compile } from "./_extract.mjs";
//   const src = extractFunction("checkTranscribeKey");            // from background.js
//   const checkTranscribeKey = compile(src, { chrome, ensureOffscreen }, "checkTranscribeKey");
//
// The extracted code must have balanced braces. Strings, template literals,
// comments and (heuristically) regular expression literals are skipped while
// matching, so braces inside them do not count.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The repository root (this file lives in test/) and the worker's source.
export const ROOT = path.normalize(fileURLToPath(new URL("..", import.meta.url))).replace(/[\\/]+$/, "");
export const BACKGROUND = path.join(ROOT, "extension/background.js");

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Characters after which a "/" starts a regular expression, not a division.
const REGEX_AFTER = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;

/**
 * Index just past the bracket that closes the one at `open` (one of "{" or
 * "("), or -1 when it never closes. Skips strings, templates, comments and
 * regex literals.
 */
function matchClose(src, open) {
  const pairs = { "{": "}", "(": ")", "[": "]" };
  const stack = [];
  let lastSig = "";
  let i = open;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      i++;
      while (i < src.length && src[i] !== ch) {
        if (src[i] === "\\") i++;
        else if (src[i] === "\n") break;
        i++;
      }
      i++;
      lastSig = "a";
      continue;
    }
    if (ch === "`") {
      // A template literal; "${" opens a nested expression closed by "}".
      stack.push("`");
      i++;
      i = scanTemplate(src, i, stack);
      if (i === -1) return -1;
      lastSig = "a";
      if (stack.length === 0) return i;
      continue;
    }
    if (ch === "/") {
      const before = src.slice(Math.max(0, i - 12), i).trimEnd();
      const prev = before.slice(-1);
      if (REGEX_AFTER.has(prev) || REGEX_KEYWORDS.test(before)) {
        i = skipRegex(src, i);
        if (i === -1) return -1;
        lastSig = "a";
        continue;
      }
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      stack.push(pairs[ch]);
    } else if (ch === "}" || ch === ")" || ch === "]") {
      const want = stack.pop();
      if (want === "${") {
        // Back inside a template literal.
        i = scanTemplate(src, i + 1, stack);
        if (i === -1) return -1;
        continue;
      }
      if (want !== ch) return -1;
      if (stack.length === 0) return i + 1;
    }
    if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }
  return -1;
}

// Scan template text from `i` (just inside a backtick or just after a closing
// "}" of an expression). Returns the index after the closing backtick (and
// pops it), or the index after "${" (and pushes a marker).
function scanTemplate(src, i, stack) {
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      stack.pop();
      return i + 1;
    }
    if (ch === "$" && src[i + 1] === "{") {
      stack.push("${");
      return i + 2;
    }
    i++;
  }
  return -1;
}

function skipRegex(src, i) {
  let inClass = false;
  i++;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
    } else if (ch === "[") inClass = true;
    else if (ch === "/") {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i])) i++;
      return i;
    }
    i++;
  }
  return -1;
}

// Naive fallback: count braces from the first "{" at or after `from`.
function naiveClose(src, from) {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

// From `start` (the keyword) find the parameter list, then the body's "{",
// then its matching "}". Returns the end index or -1.
function bodyEnd(src, paren) {
  const afterParams = matchClose(src, paren);
  if (afterParams !== -1) {
    const brace = src.indexOf("{", afterParams);
    if (brace !== -1) {
      const end = matchClose(src, brace);
      if (end !== -1) return end;
    }
  }
  const brace = src.indexOf("{", paren);
  return brace === -1 ? -1 : naiveClose(src, brace);
}

function read(file) {
  return fs.readFileSync(file, "utf8");
}

/**
 * Source of `function <name>(...) { ... }` in `file`, from "function" (or
 * "async" for an async declaration) to the closing brace of the body.
 */
export function extractFunction(name, file = BACKGROUND) {
  const src = read(file);
  const re = new RegExp(`(^|[^\\w$.])((?:async\\s+)?function\\s*\\*?\\s*${escapeRe(name)}\\s*\\()`, "m");
  const m = re.exec(src);
  if (!m) throw new Error(`extractFunction: no function ${name}( found in ${file}`);
  const start = m.index + m[1].length;
  const paren = start + m[2].length - 1;
  const end = bodyEnd(src, paren);
  if (end === -1) throw new Error(`extractFunction: braces of ${name} never balance in ${file}`);
  return src.slice(start, end);
}

/**
 * Source of an object-literal method `async <name>(...) { ... }` (async
 * optional), trimmed, ready to paste inside `{ ... }`.
 */
export function extractMethod(name, file = BACKGROUND) {
  const src = read(file);
  const re = new RegExp(`(^|[\\s,{])((?:async\\s+)?${escapeRe(name)}\\s*\\()`, "m");
  let m;
  const global = new RegExp(re.source, "gm");
  while ((m = global.exec(src))) {
    const start = m.index + m[1].length;
    // Skip calls such as "foo.name(" or "await name(": a method head starts a line.
    const lineStart = src.lastIndexOf("\n", start) + 1;
    if (src.slice(lineStart, start).trim() !== "") continue;
    const paren = start + m[2].length - 1;
    const end = bodyEnd(src, paren);
    if (end === -1) throw new Error(`extractMethod: braces of ${name} never balance in ${file}`);
    const brace = src.slice(matchClose(src, paren) === -1 ? paren : matchClose(src, paren), end).trimStart();
    if (!brace.startsWith("{")) continue;
    return src.slice(start, end).trim();
  }
  throw new Error(`extractMethod: no method ${name}( found in ${file}`);
}

/**
 * Evaluate `source` with each key of `deps` in scope as a variable bound to
 * its value, then give back what `returnExpr` evaluates to at that point.
 */
export function compile(source, deps = {}, returnExpr = "undefined") {
  const entries = Object.entries(deps);
  const body = [source, `return (${returnExpr});`].join("\n");
  const factory = Function(...entries.map(([name]) => name), body);
  return Reflect.apply(factory, undefined, entries.map(([, value]) => value));
}
