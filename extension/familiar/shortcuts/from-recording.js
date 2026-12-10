// Turn a recorder trace (extension/recorder/SCHEMA_v0.md) into a shortcut
// draft. Pure: no chrome.*, no storage. The draft is only ever shown to the
// owner on the settings page; nothing is saved without that review.
//
// Each behaviour event carries `command: { tool, input }`, the tool call that
// reproduces it. The draft keeps those calls in time order and makes them
// replayable in any tab of the run: recorded tab ids become {{tabId}}, and
// every typed text becomes an input ({{text_1}}, ...) whose default is what
// was typed, so a recorded search can be replayed with another term.

import { oneLine } from "./history.js";
import { isSecretField as isSecretAttrs } from "../secret-field.js";

// Tools that reproduce a recorded action in the run's tab. tab_opened and
// tab_closed (tabs_create_mcp / tabs_close_mcp) are left out on purpose: a
// shortcut runs in one tab, and replaying tabs_close_mcp on {{tabId}} would
// close the very tab the rest of the steps need.
const REPLAYABLE = new Set(["computer", "navigate"]);
const BURST = new Set(["double_click", "triple_click"]);

function sameCoord(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];
}

// The recorder keeps only a placeholder for text typed into a password or
// one-time-code field (secret-field.js). A draft travels in a page address
// and ends up in storage as an input default, so such a field gets no
// default at all, not even the placeholder (older recordings may still hold
// the real text).
function isSecretField(e) {
  return !!e && (e.secret === true || isSecretAttrs((e.anchor && e.anchor.attrs) || {}));
}

function commandFrom(url) {
  let base = "recording";
  try {
    base = "rec-" + new URL(url).hostname.replace(/^www\./, "");
  } catch {}
  const cleaned = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "recording").slice(0, 40).replace(/-+$/, "") || "recording";
}

function isHttp(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Pure. trace -> draft: the stored shortcut shape minus id and timestamps.
 * What was left out is said at the end of the description, so the owner sees
 * it while reviewing.
 */
export function traceToShortcut(trace) {
  return convertTrace(trace).draft;
}

/** Pure. trace -> { draft, notes } (notes: what was left out and why). */
export function convertTrace(trace) {
  const t = trace && typeof trace === "object" ? trace : {};
  const behavior = (Array.isArray(t.behavior) ? t.behavior : [])
    .filter((e) => e && typeof e === "object")
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (Number(a.e.t) || 0) - (Number(b.e.t) || 0) || a.i - b.i)
    .map((x) => x.e);

  const steps = [];
  const meta = []; // per step: { action, tab, selector }
  const inputs = [];
  const notes = [];
  const tabs = new Set();
  let skippedTabs = 0;
  let skippedSuppressed = 0;
  let secrets = 0;
  let firstUrl = null;

  for (const e of behavior) {
    if (e.action === "tab_activated") continue;
    const cmd = e.command;
    if (!cmd || typeof cmd.tool !== "string" || !cmd.input || typeof cmd.input !== "object") continue;
    if (e.suppressed) {
      // Recorded intent that was never fired (the alt override key).
      skippedSuppressed++;
      continue;
    }
    if (!REPLAYABLE.has(cmd.tool)) {
      if (cmd.tool === "tabs_create_mcp" || cmd.tool === "tabs_close_mcp") skippedTabs++;
      continue;
    }
    if (e.tab !== undefined && e.tab !== null) tabs.add(e.tab);
    const input = JSON.parse(JSON.stringify(cmd.input));
    delete input.tabId;
    input.tabId = "{{tabId}}";
    if (cmd.tool === "navigate" && !firstUrl && isHttp(input.url)) firstUrl = input.url;
    const info = { action: input.action || cmd.tool, tab: e.tab, selector: (e.anchor && e.anchor.selector) || null, name: (e.anchor && e.anchor.name) || "", secret: isSecretField(e) };
    const prev = steps.length ? steps[steps.length - 1] : null;
    const prevInfo = meta.length ? meta[meta.length - 1] : null;

    // The recorder logs every click of a multi-click separately (single,
    // then double, then triple, at one spot). Replaying them all would click
    // too often, so a burst at the same point collapses into its final entry.
    if (
      prev &&
      cmd.tool === "computer" &&
      prev.name === "computer" &&
      BURST.has(input.action) &&
      (prev.input.action === "left_click" || prev.input.action === "double_click") &&
      sameCoord(prev.input.coordinate, input.coordinate)
    ) {
      steps[steps.length - 1] = { name: "computer", input };
      meta[meta.length - 1] = info;
      continue;
    }

    // `type` is the committed text of a field, so consecutive type events in
    // the same field merge: the later one already holds the whole value.
    if (
      prev &&
      cmd.tool === "computer" &&
      input.action === "type" &&
      prev.name === "computer" &&
      prev.input.action === "type" &&
      prevInfo.tab === info.tab &&
      prevInfo.selector === info.selector
    ) {
      const k = inputs.length;
      if (!prevInfo.secret) inputs[k - 1].default = String(input.text ?? "");
      steps[steps.length - 1] = { name: "computer", input: { ...input, text: `{{text_${k}}}` } };
      continue;
    }

    if (cmd.tool === "computer" && input.action === "type") {
      const k = inputs.length + 1;
      const field = info.name ? ` (typed into "${oneLine(info.name, 40)}")` : "";
      if (info.secret) secrets++;
      inputs.push({
        name: `text_${k}`,
        description: `Text ${k}${field}${info.secret ? " (password field: the typed text was not kept, give it when you run this)" : ""}`,
        default: info.secret ? null : String(input.text ?? "")
      });
      input.text = `{{text_${k}}}`;
    }
    steps.push({ name: cmd.tool, input });
    meta.push(info);
  }

  const url0 = isHttp(t.url0) ? t.url0 : null;
  const startUrl = steps.length && steps[0].name === "navigate" ? null : url0;
  const speech = (Array.isArray(t.cognitive) ? t.cognitive : [])
    .filter((u) => u && typeof u.text === "string" && u.text.trim())
    .sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
  const where = url0 || firstUrl;
  let description = speech.length ? oneLine(speech[0].text, 160) : where ? `Recorded on ${oneLine(where, 160)}` : "Recorded workflow";
  const hasCoords = steps.some((s) => Array.isArray(s.input.coordinate));
  if (hasCoords) description += ". Replays clicks at the recorded screen positions, so it needs the same window size and page layout.";

  if (skippedTabs) notes.push(`${skippedTabs} tab open or close action(s) were left out: a shortcut runs in one tab.`);
  if (skippedSuppressed) notes.push(`${skippedSuppressed} overridden action(s) (recorded with the alt key, never fired) were left out.`);
  if (tabs.size > 1) notes.push(`The recording used ${tabs.size} tabs; every step now runs in the one tab the shortcut is run on.`);
  if (secrets) notes.push(`${secrets} password field(s): the typed text was not kept, so it must be given as an input on each run (a schedule cannot run this).`);
  if (!steps.length) notes.push("The recording has no replayable actions.");
  if (notes.length) description += ` Note: ${notes.join(" ")}`;

  return {
    draft: {
      command: commandFrom(where || ""),
      description: description.slice(0, 500),
      prompt: "",
      steps: steps.length ? steps : null,
      isWorkflow: true,
      inputs,
      url: startUrl,
      schedule: null,
      source: "recording"
    },
    notes
  };
}

/** The settings page link that opens a draft for review (from recorder/). */
export function draftLink(draft, base = "../settings/shortcuts.html") {
  return `${base}#new=${encodeURIComponent(JSON.stringify(draft))}`;
}

/** Pure. Read a draft back from location.hash; null when there is none. */
export function draftFromHash(hash) {
  const m = /^#new=(.*)$/s.exec(String(hash || ""));
  if (!m) return null;
  try {
    const d = JSON.parse(decodeURIComponent(m[1]));
    return d && typeof d === "object" && !Array.isArray(d) ? d : null;
  } catch {
    return null;
  }
}
