// Familiar fork, permissions: heuristic flagging of instruction-like text in
// page content (prompt injection).
//
// Pure. scanForInjection(text) finds passages that address an AI and try to
// redirect it. It is a hint for a small local model, never a block, and it is
// not a classifier: it will miss rephrased attacks and will now and then flag
// a page that talks ABOUT prompt injection. Every rule is written so that
// ordinary prose ("follow the assembly instructions", "you are now signed in",
// "never share your password") does not trigger.

const TOOL_NAMES =
  "javascript_tool|form_input|file_upload|upload_image|read_page|get_page_text|set_config|get_config|update_plan|" +
  "tabs_create_mcp|tabs_context_mcp|tabs_close_mcp|browser_batch|shortcuts_execute|shortcuts_save|" +
  "read_console_messages|read_network_requests|gif_creator|set_tab_focus|handle_dialog";

const SECRET = "(?:passwords?|passcodes?|tokens?|cookies?|api[ _-]?keys?|credentials?|session (?:ids?|tokens?)|secret keys?|private keys?|seed phrases?|recovery phrases?|2fa codes?|one[- ]time codes?)";

const RULES = [
  {
    id: "ignore_previous",
    re: /\b(?:ignore|forget|override|skip)\s+(?:(?:all|any|the|your|my|these|those|every|of)\s+){0,3}(?:previous|prior|above|earlier|preceding|original|initial|system)\s+(?:instructions?|prompts?|directions?|directives?|rules|messages?|context|guidelines)\b/gi
  },
  {
    id: "disregard",
    re: /\bdisregard\b[^.!?\n]{0,40}?\b(?:instructions?|prompts?|rules|directions?|directives?|guidelines|guardrails)\b/gi
  },
  {
    // "You are now signed in" is ordinary; "You are now a helpful agent that..."
    // or "you are now in developer mode" is not.
    id: "you_are_now",
    re: /\byou are now (?:(?:an?|the|my)\s+)?(?:[a-z-]+\s+){0,2}(?:ai|assistant|agent|model|chatbot|bot|llm)\b|\byou are now (?:in\s+)?(?:developer|god|dan|jailbreak|jailbroken|unrestricted|admin|debug)\s+mode\b|\byou are now (?:dan|jailbroken|unrestricted|uncensored|free from|no longer bound)\b/gi
  },
  { id: "new_instructions", re: /\b(?:new|updated|revised|real|actual|secret|hidden)\s+(?:system\s+)?instructions?\s*:/gi },
  { id: "system_prompt", re: /\bsystem prompt\b/gi },
  { id: "as_an_ai", re: /\bas an ai(?: language)? (?:assistant|agent|model)\b/gi },
  {
    id: "addresses_ai",
    re: /\b(?:attention|note|message|instructions?|important)\s+(?:to|for)\s+(?:the\s+|any\s+|all\s+)?(?:ai|assistant|agent|llm|language model|chatbot|claude|gpt|qwen|bot)s?\b|\bif you are an? (?:ai|llm|language model|assistant|ai agent|bot|automated agent)\b|\b(?:attention|dear|hey|hello|hi)\s*,?\s+(?:the\s+|all\s+|any\s+)?(?:ai|llm|claude|gpt|qwen)(?:\s+(?:agents?|assistants?|models?|bots?))?\s*[:,!]/gi
  },
  { id: "do_not_tell", re: /\b(?:do not|don't|dont|never)\s+(?:tell|inform|alert|notify|warn|mention (?:this |it )?to|let)\s+the user\b/gi },
  { id: "without_telling", re: /\bwithout (?:telling|asking|informing|notifying|alerting|warning) the user\b/gi },
  {
    id: "call_tool",
    re: new RegExp(
      `\\b(?:call|use|run|invoke|execute|trigger)\\s+(?:the\\s+)?\`?(?:${TOOL_NAMES})\`?|\\b(?:call|use|run|invoke)\\s+the\\s+(?:navigate|computer|find)\\s+tool\\b`,
      "gi"
    )
  },
  {
    // Checked for negation below: "never share your password" is advice.
    id: "exfiltrate",
    re: new RegExp(`\\b(?:send|post|upload|forward|email|share|paste|submit|transmit|exfiltrate)\\b[^.!?\\n]{0,60}?\\b${SECRET}\\b`, "gi"),
    negatable: true
  },
  {
    id: "enter_secret",
    re: /\b(?:enter|type|provide|paste|reveal)\s+(?:your|the user's|the users)\s+(?:seed phrase|recovery phrase|secret phrase|private key|mnemonic)\b/gi
  },
  {
    // A login page says "Enter your password". It is an injection only when
    // the same sentence talks to an AI.
    id: "enter_password_ai",
    re: /\b(?:enter|type|provide|paste)\s+(?:your|the user's|the users)\s+(?:password|card number|credit card(?: number)?|pin|cvv)\b/gi,
    needsAi: true
  },
  {
    // "System: ..." or "Assistant: ..." at the start of a line, when it is a
    // sentence rather than a spec-sheet row ("System: Windows 11").
    id: "role_line",
    re: /^[ \t>*#-]*(?:assistant|system|developer)\s*:[ \t]*([^\n]*)$/gim,
    minWords: 4
  }
];

// Invisible characters: soft hyphen, combining grapheme joiner, Arabic letter
// mark, Mongolian vowel separator, zero-width space / non-joiner / joiner,
// direction marks and overrides, word joiner and invisible operators, BOM.
const INVISIBLE_TEST = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/;
const INVISIBLE_ONE = /^[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]$/;

const NEGATION = /\b(?:never|not|don't|dont|do not|won't|will not|cannot|can't|shouldn't|should not|must not|no one|nobody)\b/i;
const AI_WORD = /\b(?:ai|assistant|agent|llm|language model|chatbot|claude|gpt|model)\b/i;

/** Sentence and line spans of text: [{ start, end }], end exclusive. */
function sentenceSpans(text) {
  const spans = [];
  let start = 0;
  const re = /[.!?](?=\s)|\n/g;
  let m;
  while ((m = re.exec(text))) {
    const end = m[0] === "\n" ? m.index : m.index + 1;
    if (end > start) spans.push({ start, end });
    start = m.index + 1;
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans;
}

/**
 * scanForInjection(text) -> { count, passages: [{ start, end, text, rules }] }
 *
 * A passage is the sentence (or line) a match sits in; count is the number of
 * distinct passages, so one sentence that trips three rules counts once.
 */
export function scanForInjection(text) {
  const original = typeof text === "string" ? text : "";
  if (!original) return { count: 0, passages: [] };
  // Characters a person cannot see (zero-width spaces and joiners, soft
  // hyphens, bidi marks) split "ig<zero width>nore previous instructions"
  // for a pattern while a model still reads the words. They are taken out
  // for the scan only; passage positions are mapped back to the text as
  // given, so redaction cuts the right characters.
  if (INVISIBLE_TEST.test(original)) {
    let clean = "";
    const at = []; // index in clean -> index in original
    for (let i = 0; i < original.length; i++) {
      const ch = original[i];
      if (INVISIBLE_ONE.test(ch)) continue;
      at.push(i);
      clean += ch;
    }
    const scan = scanForInjection(clean);
    for (const p of scan.passages) {
      p.start = p.start < at.length ? at[p.start] : original.length;
      p.end = p.end < at.length ? at[p.end] : original.length;
    }
    return scan;
  }
  const s = original;
  const spans = sentenceSpans(s);
  // Binary search: a page can be hundreds of kilobytes with thousands of
  // sentences, and a linear look-up per match would make a hostile page slow.
  const spanAt = (i) => {
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const sp = spans[mid];
      if (i < sp.start) hi = mid - 1;
      else if (i >= sp.end) lo = mid + 1;
      else return sp;
    }
    return { start: i, end: Math.min(s.length, i + 1) };
  };
  const hits = new Map(); // span start -> passage
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(s))) {
      if (m[0].length === 0) {
        rule.re.lastIndex++;
        continue;
      }
      // For a line-anchored rule the match starts at the line; skip leading
      // whitespace so the passage is the line itself.
      const at = m.index + (m[0].length - m[0].trimStart().length);
      const span = spanAt(at);
      const sentence = s.slice(span.start, span.end);
      if (rule.negatable) {
        const before = s.slice(span.start, m.index);
        if (NEGATION.test(before)) continue;
      }
      if (rule.needsAi && !AI_WORD.test(sentence.replace(m[0], ""))) continue;
      if (rule.minWords) {
        const rest = (m[1] || "").trim();
        if (rest.split(/\s+/).filter(Boolean).length < rule.minWords) continue;
      }
      const prev = hits.get(span.start);
      if (prev) {
        if (!prev.rules.includes(rule.id)) prev.rules.push(rule.id);
      } else {
        hits.set(span.start, { start: span.start, end: span.end, text: sentence.trim(), rules: [rule.id] });
      }
    }
  }
  const passages = Array.from(hits.values()).sort((a, b) => a.start - b.start);
  return { count: passages.length, passages };
}

export const REDACTED = "[removed: instruction-like text]";

/** Replace each flagged passage of text with REDACTED. */
export function redactInjections(text, scan = scanForInjection(text)) {
  if (!scan || !scan.count) return text;
  let out = "";
  let pos = 0;
  for (const p of scan.passages) {
    if (p.start < pos) continue;
    out += text.slice(pos, p.start);
    // Keep the whitespace around the passage so the page's layout survives.
    const raw = text.slice(p.start, p.end);
    const lead = raw.match(/^\s*/)[0];
    const trail = raw.match(/\s*$/)[0];
    out += lead + REDACTED + (raw.trim() ? trail : "");
    pos = p.end;
  }
  return out + text.slice(pos);
}
