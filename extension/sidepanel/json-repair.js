// Tolerant parsing of tool calls from a small model.
//
// Small local models write almost-JSON: code fences around it, single quotes,
// bare keys, trailing commas, Python literals, a reply cut off mid-object. And
// a model or server without native tool calling writes the call into its text.
// Everything here is pure, so it is tested directly.

function stripFences(s) {
  const m = s.match(/^\s*```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?\s*```\s*$/);
  if (m) return m[1];
  // An opening fence with no closing one (truncated reply).
  const open = s.match(/^\s*```[a-zA-Z0-9_-]*\s*\n?([\s\S]*)$/);
  if (open) return open[1];
  return s;
}

const WORD_VALUES = { true: "true", True: "true", TRUE: "true", false: "false", False: "false", FALSE: "false", null: "null", None: "null", none: "null", undefined: "null", NaN: "null" };

/**
 * Rewrite almost-JSON into JSON. Handles single-quoted strings, unquoted keys,
 * bare word values, Python literals, trailing commas, raw newlines in strings
 * and a truncated tail (open strings and brackets are closed).
 */
export function repairJson(src) {
  return repairJsonInfo(src).text;
}

/**
 * repairJson plus whether the input stopped early: { text, truncated }.
 * truncated is true when a string or a bracket was still open at the end, so
 * the last value may be only part of what the model meant to send.
 */
export function repairJsonInfo(src) {
  const s = String(src);
  let openString = false;
  const n = s.length;
  const stack = []; // expected closers
  let out = "";
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const q = c;
      let str = "";
      let closed = false;
      i++;
      while (i < n) {
        const d = s[i];
        if (d === "\\") {
          if (i + 1 >= n) {
            i++;
            break;
          }
          const e = s[i + 1];
          if (q === "'" && e === "'") str += "'";
          else str += "\\" + e;
          i += 2;
          continue;
        }
        if (d === q) {
          i++;
          closed = true;
          break;
        }
        if (d === '"') str += '\\"';
        else if (d === "\n") str += "\\n";
        else if (d === "\r") str += "\\r";
        else if (d === "\t") str += "\\t";
        else if (d < " ") str += " ";
        else str += d;
        i++;
      }
      if (!closed) openString = true;
      out += '"' + str + '"';
      continue;
    }
    if (c === "{" || c === "[") {
      stack.push(c === "{" ? "}" : "]");
      out += c;
      i++;
      continue;
    }
    if (c === "}" || c === "]") {
      out = out.replace(/,\s*$/, "");
      if (stack.length) stack.pop();
      out += c;
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "-" && /[0-9]/.test(s[i + 1] || ""))) {
      // A number as one unit, so the "e" of an exponent is not read as a word.
      let j = i + 1;
      while (j < n && /[0-9.eE+-]/.test(s[j])) j++;
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[\w$.-]/.test(s[j])) j++;
      const word = s.slice(i, j);
      let k = j;
      while (k < n && /\s/.test(s[k])) k++;
      const isKey = s[k] === ":" && stack[stack.length - 1] === "}";
      if (isKey) out += JSON.stringify(word);
      else if (Object.prototype.hasOwnProperty.call(WORD_VALUES, word)) out += WORD_VALUES[word];
      else out += JSON.stringify(word);
      i = j;
      continue;
    }
    if (c === "/" && s[i + 1] === "/") {
      // A line comment some models add after a value.
      while (i < n && s[i] !== "\n") i++;
      continue;
    }
    out += c;
    i++;
  }
  // Truncated tail: drop a dangling comma, give a dangling key a null value,
  // drop a key with no colon, then close what is still open.
  const truncated = openString || stack.length > 0;
  out = out.replace(/\s+$/, "");
  for (let guard = 0; guard < 4; guard++) {
    const before = out;
    out = out.replace(/,\s*$/, "");
    if (/:\s*$/.test(out)) out += "null";
    if (stack[stack.length - 1] === "}" && /[{,]\s*"(?:[^"\\]|\\.)*"\s*$/.test(out)) out = out.replace(/,?\s*"(?:[^"\\]|\\.)*"\s*$/, "");
    // A number cut off after its dot, exponent or sign ("1.", "2e-", "-").
    // Only after a digit or a separator: "true" and "false" also end in "e".
    out = out.replace(/(\d)[-+.eE]+$/, "$1").replace(/([:,[]\s*)[-+.]+$/, "$1");
    if (out === before) break;
  }
  while (stack.length) out += stack.pop();
  return { text: out, truncated };
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * parseToolArguments(str) -> { ok, value, error, truncated }
 * value is always a plain object when ok is true. An empty string is {}.
 * truncated is true when the text stopped in the middle of the object and was
 * closed here: the caller decides whether a cut-off call is safe to run.
 */
export function parseToolArguments(input) {
  if (isPlainObject(input)) return { ok: true, value: input };
  if (input === undefined || input === null) return { ok: true, value: {} };
  if (typeof input !== "string") return { ok: false, error: "The arguments must be a JSON object." };
  let s = stripFences(input).trim();
  if (!s) return { ok: true, value: {} };
  const tryParse = (t) => {
    try {
      return { ok: true, value: JSON.parse(t) };
    } catch (e) {
      return { ok: false, error: e && e.message };
    }
  };
  let r = tryParse(s);
  // Some models double-encode: the arguments are a JSON string holding JSON.
  if (r.ok && typeof r.value === "string") {
    const inner = parseToolArguments(r.value);
    if (inner.ok) return inner;
  }
  if (!r.ok) {
    // Prose before the object: start at the first brace.
    const brace = s.indexOf("{");
    if (brace > 0) s = s.slice(brace);
    r = tryParse(s);
    if (!r.ok) {
      const fixed = repairJsonInfo(s);
      r = tryParse(fixed.text);
      if (r.ok && fixed.truncated) r.truncated = true;
    }
  }
  if (!r.ok) return { ok: false, error: `Could not parse the arguments as JSON (${r.error}). Send a JSON object such as {"ref": "ref_3"}.` };
  if (!isPlainObject(r.value)) return { ok: false, error: "The arguments must be a JSON object such as {\"ref\": \"ref_3\"}, not a list or a single value." };
  return r.truncated ? { ok: true, value: r.value, truncated: true } : { ok: true, value: r.value };
}

// --- tool calls written into the text -------------------------------------

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const NAME_KEYS = new Set(["tool", "name", "tool_name", "function_name", "function"]);

function normalizeCall(obj) {
  if (!isPlainObject(obj)) return null;
  let name = obj.tool ?? obj.name ?? obj.tool_name ?? obj.function_name;
  let args = obj.arguments ?? obj.args ?? obj.parameters ?? obj.input ?? obj.params;
  if (isPlainObject(obj.function)) {
    name = name ?? obj.function.name;
    args = args ?? obj.function.arguments;
  }
  if (typeof name !== "string" || !NAME_RE.test(name)) return null;
  if (args === undefined || args === null) {
    // Small models often flatten the call: {"tool": "click", "ref": "ref_3"}.
    // Everything that is not the name is then the arguments.
    args = {};
    for (const [k, v] of Object.entries(obj)) if (!NAME_KEYS.has(k)) args[k] = v;
  }
  return { name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
}

/** Balanced {...} spans of a string (outermost only), aware of strings. */
function objectSpans(s) {
  const spans = [];
  let depth = 0;
  let start = -1;
  let inStr = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"') inStr = c;
    else if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0) spans.push(s.slice(start, i + 1));
    }
  }
  // An object still open at the end (truncated reply).
  if (depth > 0 && start >= 0) spans.push(s.slice(start));
  return spans;
}

function callsFromJsonText(text) {
  const out = [];
  const trimmed = text.trim();
  // An array of calls.
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(repairJson(trimmed));
      if (Array.isArray(arr)) {
        for (const o of arr) {
          const c = normalizeCall(o);
          if (c) out.push(c);
        }
        if (out.length) return out;
      }
    } catch {}
  }
  for (const span of objectSpans(text)) {
    const p = parseToolArguments(span);
    if (!p.ok) continue;
    const c = normalizeCall(p.value);
    if (!c) continue;
    if (p.truncated) c.truncated = true;
    out.push(c);
  }
  return out;
}

// Qwen3-Coder style: <function=name><parameter=key>value</parameter></function>
function xmlFunctionCalls(text) {
  const out = [];
  const re = /<function=([A-Za-z_][\w.-]*)>([\s\S]*?)(?:<\/function>|$)/g;
  let m;
  while ((m = re.exec(text))) {
    const args = {};
    const pre = /<parameter=([A-Za-z_][\w.-]*)>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$)/g;
    let p;
    while ((p = pre.exec(m[2]))) {
      const raw = p[2].trim();
      let v = raw;
      if (/^(true|false|null|-?\d+(\.\d+)?)$/.test(raw) || /^[[{]/.test(raw)) {
        try {
          v = JSON.parse(raw);
        } catch {}
      }
      args[p[1]] = v;
    }
    const call = { name: m[1], arguments: JSON.stringify(args) };
    if (!/<\/function>$/.test(m[0])) call.truncated = true;
    out.push(call);
  }
  return out;
}

/**
 * extractToolCalls(content, knownNames?) -> [{ name, arguments, truncated? }]
 * arguments is a string, as with native tool calls. truncated marks a call
 * whose object was still open where the text ended. When knownNames (an array
 * or Set) is given, calls to other names are ignored, so a JSON example in
 * ordinary prose is not mistaken for a call.
 */
export function extractToolCalls(content, knownNames) {
  const text = typeof content === "string" ? content : "";
  if (!text.trim()) return [];
  const known = knownNames ? new Set(knownNames) : null;
  const keep = (calls) => (known ? calls.filter((c) => known.has(c.name)) : calls);

  // 1. <tool_call>...</tool_call> (the closing tag may be missing at the end).
  const tagged = [];
  const tagRe = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi;
  let m;
  while ((m = tagRe.exec(text))) {
    const inner = stripFences(m[1]);
    if (/<function=/.test(inner)) tagged.push(...xmlFunctionCalls(inner));
    else tagged.push(...callsFromJsonText(inner));
  }
  if (tagged.length) return keep(tagged);

  // 2. Qwen3-Coder XML outside a tool_call tag.
  if (/<function=/.test(text)) {
    const x = keep(xmlFunctionCalls(text));
    if (x.length) return x;
  }

  // 3. Fenced blocks.
  const fenced = [];
  const fenceRe = /```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)(?:```|$)/g;
  while ((m = fenceRe.exec(text))) fenced.push(...callsFromJsonText(m[1]));
  if (fenced.length) return keep(fenced);

  // 4. A bare object anywhere in the text.
  return keep(callsFromJsonText(text));
}
