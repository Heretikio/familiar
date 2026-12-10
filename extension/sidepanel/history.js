// Context budget for the side panel's conversation. Pure functions.
//
// Tokens are estimated as characters / 3.5: no tokenizer ships with the
// extension, and an estimate that errs a little high is what keeps a request
// from overflowing a small model's window. The budget is 75% of contextTokens
// minus the reply's maxTokens.
//
// Message conventions (also used by agent-loop.js):
//   tool result, native mode:  { role: "tool", tool_call_id, content, _tool }
//   tool result, JSON mode:    { role: "user", content: "Tool result (name):\n...", _tool }
//   screenshot follow-up:      { role: "user", content: [text part, image_url part], _image: true, _tool }
// Fields starting with "_" are the panel's own and are removed by toWire().

export const CHARS_PER_TOKEN = 3.5;
export const IMAGE_TOKENS = 1000;
export const MESSAGE_OVERHEAD_TOKENS = 4;

export function estimateTokensText(s) {
  return Math.ceil(String(s || "").length / CHARS_PER_TOKEN);
}

export function messageTokens(m) {
  if (!m) return 0;
  let t = MESSAGE_OVERHEAD_TOKENS;
  if (typeof m.content === "string") t += estimateTokensText(m.content);
  else if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (!p) continue;
      if (p.type === "image_url" || p.type === "image") t += IMAGE_TOKENS;
      else t += estimateTokensText(p.text || "");
    }
  }
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) t += estimateTokensText(((tc.function && tc.function.name) || "") + ((tc.function && tc.function.arguments) || "")) + 4;
  }
  return t;
}

export function estimateTokens(messages) {
  return (messages || []).reduce((a, m) => a + messageTokens(m), 0);
}

/** Tokens the request may use: 75% of the window minus the reply. */
export function budgetTokens(config = {}) {
  const ctx = Number(config.contextTokens) || 32768;
  const reply = Number(config.maxTokens) || 2048;
  return Math.max(1000, Math.floor(ctx * 0.75) - reply);
}

/** max_chars for read_page and get_text: at most 20% of the window. */
export function maxCharsFor(config = {}) {
  const ctx = Number(config.contextTokens) || 32768;
  return Math.max(2000, Math.floor(ctx * 0.2 * CHARS_PER_TOKEN));
}

export function isToolResult(m) {
  return !!m && !m._image && (m.role === "tool" || (m.role === "user" && typeof m._tool === "string"));
}

function hasImage(m) {
  return !!m && Array.isArray(m.content) && m.content.some((p) => p && (p.type === "image_url" || p.type === "image"));
}

function removedNote(tool) {
  return `[earlier ${tool || "tool"} result removed to save context]`;
}

function isRemoved(m) {
  const s = typeof m.content === "string" ? m.content : "";
  return /^(Tool result \([^)]*\):\n)?\[earlier .* result removed to save context\]$/.test(s);
}

/** Replace every image but the `keep` newest with a short text note. */
export function limitImages(messages, keep = 2) {
  const out = messages.slice();
  let seen = 0;
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (!hasImage(m)) continue;
    const parts = [];
    for (const p of m.content) {
      if (p && (p.type === "image_url" || p.type === "image")) {
        if (seen < keep) parts.push(p);
        else parts.push({ type: "text", text: "[earlier screenshot removed]" });
        seen++;
      } else parts.push(p);
    }
    out[i] = { ...m, content: parts };
  }
  return out;
}

/** Group the messages after `from` into units that must be dropped together. */
function unitsOf(messages, from, to) {
  const units = [];
  let i = from;
  while (i < to) {
    let j = i + 1;
    if (messages[i].role === "assistant") {
      while (j < to && (messages[j].role === "tool" || messages[j]._image || (messages[j].role === "user" && typeof messages[j]._tool === "string"))) j++;
    } else {
      // A tool result or image without its assistant (should not happen) goes with what follows it.
      while (j < to && (messages[j].role === "tool" || messages[j]._image)) j++;
    }
    units.push([i, j]);
    i = j;
  }
  return units;
}

function isFollower(m) {
  return !!m && (m.role === "tool" || !!m._image || (m.role === "user" && typeof m._tool === "string"));
}

/**
 * Where the protected tail of `keep` messages starts, moved back so a tool
 * result in the tail stays with the assistant message that asked for it.
 */
function tailStartFor(messages, headEnd, keep) {
  let t = Math.max(headEnd, messages.length - keep);
  while (t > headEnd && isFollower(messages[t])) t--;
  return t;
}

/**
 * Fit messages (system prompt first) into the budget.
 * Steps, in order, each only while still over budget:
 *   1. tool_results: replace old tool results (all but the 2 newest) with a note
 *   2. images: drop every screenshot but the newest
 *   3. exchanges: drop the oldest exchanges, keeping the system prompt, the
 *      first user message and the last 4 messages
 *   4. cut: shorten the longest remaining messages
 * Returns { messages, steps, tokens, budget }.
 */
export function fitHistory(input, config = {}) {
  const budget = budgetTokens(config);
  let messages = limitImages((input || []).slice(), 2);
  const steps = [];
  const over = () => estimateTokens(messages) > budget;

  if (over()) {
    const resultIdx = [];
    messages.forEach((m, i) => {
      if (isToolResult(m)) resultIdx.push(i);
    });
    const old = resultIdx.slice(0, Math.max(0, resultIdx.length - 2));
    let changed = false;
    for (const i of old) {
      const m = messages[i];
      if (isRemoved(m)) continue;
      const note = removedNote(m._tool);
      messages[i] = { ...m, content: m.role === "tool" ? note : `Tool result (${m._tool}):\n${note}` };
      changed = true;
    }
    if (changed) steps.push("tool_results");
  }

  if (over()) {
    const before = JSON.stringify(messages).length;
    messages = limitImages(messages, 1);
    if (JSON.stringify(messages).length !== before) steps.push("images");
  }

  if (over()) {
    const firstUser = messages.findIndex((m, i) => i > 0 && m.role === "user" && typeof m._tool !== "string" && !m._image);
    const headEnd = firstUser >= 0 ? firstUser + 1 : 1;
    const tailStart = tailStartFor(messages, headEnd, 4);
    const units = unitsOf(messages, headEnd, tailStart);
    let dropped = 0;
    const drop = new Set();
    for (const [a, b] of units) {
      if (!over()) break;
      for (let k = a; k < b; k++) drop.add(k);
      dropped++;
      const kept = messages.filter((_, k) => !drop.has(k));
      if (estimateTokens(kept) <= budget) break;
    }
    if (dropped) {
      messages = messages.filter((_, k) => !drop.has(k));
      steps.push("exchanges");
    }
  }

  if (over()) {
    // Last resort: shorten the longest text messages, never the system prompt
    // below 2000 characters.
    const order = messages
      .map((m, i) => ({ i, len: typeof m.content === "string" ? m.content.length : 0 }))
      .filter((x) => x.len > 0)
      .sort((a, b) => b.len - a.len);
    for (const { i } of order) {
      if (!over()) break;
      const m = messages[i];
      const excess = (estimateTokens(messages) - budget) * CHARS_PER_TOKEN;
      const floor = i === 0 ? 2000 : 400;
      const target = Math.max(floor, Math.floor(m.content.length - excess - 64));
      if (target < m.content.length) {
        messages[i] = { ...m, content: m.content.slice(0, target) + "\n[cut to save context]" };
      }
    }
    steps.push("cut");
  }

  return { messages, steps, tokens: estimateTokens(messages), budget };
}

function asParts(content) {
  if (Array.isArray(content)) return content;
  const text = content == null ? "" : String(content);
  return text ? [{ type: "text", text }] : [];
}

function mergeContent(a, b) {
  if (typeof a === "string" && typeof b === "string") return a && b ? `${a}\n\n${b}` : a || b;
  return asParts(a).concat(asParts(b));
}

/**
 * The messages as sent to the server.
 * - The panel's own "_" fields are removed.
 * - Two user messages in a row become one (a tool result followed by its
 *   screenshot, or what is left after old exchanges were dropped): several
 *   chat templates refuse a conversation whose roles do not alternate.
 * - flattenTools (JSON tool mode): native tool calls and role "tool" messages
 *   left in the history from before the mode changed are rewritten as text,
 *   because a server without tool calling refuses them.
 */
export function toWire(messages, { flattenTools = false } = {}) {
  const out = [];
  for (const m of messages || []) {
    if (!m) continue;
    let o = {};
    for (const [k, v] of Object.entries(m)) if (!k.startsWith("_")) o[k] = v;
    if (flattenTools) {
      if (o.role === "tool") {
        o = { role: "user", content: `Tool result (${m._tool || "tool"}):\n${typeof o.content === "string" ? o.content : ""}` };
      } else if (o.role === "assistant" && Array.isArray(o.tool_calls)) {
        const calls = o.tool_calls.map((tc) => {
          const fn = (tc && tc.function) || {};
          return `<tool_call>{"name": ${JSON.stringify(fn.name || "")}, "arguments": ${typeof fn.arguments === "string" && fn.arguments.trim() ? fn.arguments : "{}"}}</tool_call>`;
        });
        const text = typeof o.content === "string" ? o.content.trim() : "";
        o = { role: "assistant", content: [text, ...calls].filter(Boolean).join("\n") };
      }
    }
    const prev = out[out.length - 1];
    if (prev && prev.role === "user" && o.role === "user") {
      prev.content = mergeContent(prev.content, o.content);
      continue;
    }
    out.push(o);
  }
  return out;
}

export const SAVED_RESULT_MAX = 2000;
export const SAVED_CONVERSATION_MAX = 200 * 1024;

function cutTo(s, n) {
  return s.length > n ? s.slice(0, n) + "\n[cut]" : s;
}

/**
 * The form a conversation is saved in: images removed, each tool result cut
 * to 2000 characters, the whole conversation cut to 200 KB (oldest exchanges
 * dropped first, keeping the first user message).
 */
export function toSavedForm(messages) {
  let out = (messages || [])
    .filter((m) => m && m.role !== "system")
    .map((m) => {
      let content = m.content;
      if (Array.isArray(content)) {
        content = content
          .map((p) => (p && (p.type === "image_url" || p.type === "image") ? "[screenshot not saved]" : p && typeof p.text === "string" ? p.text : ""))
          .join("\n");
      }
      if (typeof content !== "string") content = content == null ? "" : String(content);
      if (isToolResult(m) || m._image) content = cutTo(content, SAVED_RESULT_MAX);
      const o = { role: m.role, content };
      if (m.tool_calls) o.tool_calls = m.tool_calls;
      if (m.tool_call_id) o.tool_call_id = m.tool_call_id;
      if (m._tool) o._tool = m._tool;
      if (m._image) o._image = true;
      return o;
    });
  const size = () => JSON.stringify(out).length;
  if (size() > SAVED_CONVERSATION_MAX) {
    const firstUser = out.findIndex((m) => m.role === "user" && !m._tool);
    const headEnd = firstUser >= 0 ? firstUser + 1 : 0;
    const units = unitsOf(out, headEnd, tailStartFor(out, headEnd, 2));
    const drop = new Set();
    for (const [a, b] of units) {
      for (let k = a; k < b; k++) drop.add(k);
      if (JSON.stringify(out.filter((_, k) => !drop.has(k))).length <= SAVED_CONVERSATION_MAX) break;
    }
    out = out.filter((_, k) => !drop.has(k));
  }
  // Still too big (one enormous message): cut every message.
  for (let per = 20000; size() > SAVED_CONVERSATION_MAX && per >= 200; per = Math.floor(per / 2)) {
    out = out.map((m) => ({ ...m, content: cutTo(m.content, per) }));
  }
  return out;
}
