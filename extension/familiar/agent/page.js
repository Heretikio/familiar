// read_page and get_page_text with budgets a small model can live with.
//
// A read_page cut in the middle of a line ("... [ref_" is worse than a
// missing line) helps nobody, and get_page_text needs a budget too. Both now take
// max_chars (default from settings), cut at a boundary, and say how much was
// left out and how to get the rest. read_page also gains viewport_only and
// diff, and get_page_text skips text a person cannot see.

import { configReady, notInGroup, tabIdOf } from "./util.js";

/**
 * Cut text at the last line break that fits in max characters. Returns
 * { text, truncated, shown, total }. total may be larger than text.length when
 * the producer already stopped early (it counts what it did not keep).
 */
export function truncateAtLine(text, max, total = text.length) {
  if (text.length <= max && total <= max) return { text, truncated: false, shown: text.length, total };
  let cut = text.lastIndexOf("\n", max);
  // A single line longer than the whole budget: keep nothing rather than half a ref.
  if (cut < 0) cut = 0;
  const kept = text.slice(0, cut);
  return { text: kept, truncated: true, shown: kept.length, total: Math.max(total, text.length) };
}

/** Cut text at the last space that fits in max characters. */
export function truncateAtWord(text, max, total = text.length) {
  if (text.length <= max && total <= max) return { text, truncated: false, shown: text.length, total };
  let cut = text.lastIndexOf(" ", max);
  if (cut < max * 0.8) cut = max; // one enormous "word" (a URL, base64): cut it
  const kept = text.slice(0, cut).trimEnd();
  return { text: kept, truncated: true, shown: kept.length, total: Math.max(total, text.length) };
}

export function readPageTruncationNote(shown, total) {
  return `... (truncated: showing ${shown} of ${total} characters. Pass a larger max_chars, a smaller depth, filter "interactive", viewport_only, or ref_id to read one part.)`;
}

/**
 * Line diff between two snapshots of a tree. Lines are compared as a
 * multiset: refs are stable per element, so a changed element shows up as a
 * "- old" line and a "+ new" line, and moved but identical lines count as
 * unchanged. Returns { removed, added, unchanged }.
 */
export function diffLines(oldText, newText) {
  const split = (t) => t.split("\n").filter((l) => l.trim() !== "");
  const oldLines = split(oldText);
  const newLines = split(newText);
  const pool = new Map();
  for (const l of oldLines) pool.set(l, (pool.get(l) || 0) + 1);
  const added = [];
  let unchanged = 0;
  for (const l of newLines) {
    const c = pool.get(l) || 0;
    if (c > 0) {
      pool.set(l, c - 1);
      unchanged++;
    } else added.push(l);
  }
  const removed = [];
  for (const l of oldLines) {
    const c = pool.get(l) || 0;
    if (c > 0) {
      removed.push(l);
      pool.set(l, c - 1);
    }
  }
  return { removed, added, unchanged };
}

export function formatDiff({ removed, added, unchanged }) {
  if (!removed.length && !added.length) return `No changes since the last read_page with these options (${unchanged} lines unchanged).`;
  const lines = ["Changes since the last read_page of this tab with these options:"];
  for (const l of removed) lines.push(`- ${l}`);
  for (const l of added) lines.push(`+ ${l}`);
  lines.push(`${unchanged} lines unchanged.`);
  return lines.join("\n");
}

const MAX_SNAPSHOTS = 30;

export function installPage(familiar) {
  // Last read_page output per tab and option set, for diff. Worker memory
  // only: a restarted worker simply returns the full tree once more.
  const snapshots = new Map();

  try {
    chrome.tabs.onRemoved.addListener((tabId) => {
      for (const k of Array.from(snapshots.keys())) if (k.startsWith(`${tabId}|`)) snapshots.delete(k);
    });
  } catch {}

  familiar.defineTool(
    "read_page",
    async (args = {}, meta) => {
      const tabId = tabIdOf(args);
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);
      await configReady(familiar);
      const cfg = familiar.config(tabId, meta);
      const filter = args.filter === "interactive" || args.filter === "all" ? args.filter : cfg.read_page_default_filter;
      const maxChars = Number.isFinite(args.max_chars) && args.max_chars > 0 ? Math.floor(args.max_chars) : cfg.read_page_max_chars;
      const depth = Number.isFinite(args.depth) && args.depth > 0 ? Math.floor(args.depth) : 15;
      const viewportOnly = args.viewport_only === true;
      const wantDiff = args.diff === true;
      const refId = typeof args.ref_id === "string" && args.ref_id ? args.ref_id : null;

      const resp = await familiar.core.sendContentMessage(tabId, {
        type: "familiarReadPage",
        options: {
          filter,
          depth,
          ref_id: refId,
          viewport_only: viewportOnly,
          // A diff compares whole trees, so keep more than the budget.
          store: wantDiff ? 2000000 : maxChars + 2000
        }
      });
      const r = resp && resp.result;
      if (!r) return familiar.text("Error: Could not generate accessibility tree");
      if (r.staleRef) {
        return familiar.error(
          "stale_ref",
          `ref_id "${refId}" is not on the page any more (the element was removed or replaced).`,
          "Call read_page without ref_id, or find, to get fresh refs."
        );
      }

      const tree = String(r.tree || "");
      const viewport = r.viewport ? `\n\nViewport: ${r.viewport[0]}x${r.viewport[1]}` : "";
      const key = `${tabId}|${filter}|${depth}|${refId || ""}|${viewportOnly ? 1 : 0}`;
      const previous = snapshots.get(key);
      // Only a complete tree is a fair base for the next diff.
      if (!r.capped) {
        snapshots.delete(key);
        snapshots.set(key, tree);
        while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
      }

      if (wantDiff && previous !== undefined && !r.capped) {
        const body = formatDiff(diffLines(previous, tree));
        const t = truncateAtLine(body, maxChars);
        return familiar.text(t.text + (t.truncated ? `\n${readPageTruncationNote(t.shown, t.total)}` : "") + viewport);
      }

      let lead = "";
      if (wantDiff) lead = "(No earlier read_page of this tab with these options to compare with: this is the full tree.)\n";
      if (!tree.trim()) {
        return familiar.text(`${lead}No elements found${filter === "interactive" ? ' (filter "interactive")' : ""}${viewportOnly ? " in the viewport" : ""}.${viewport}`);
      }
      const t = truncateAtLine(tree, maxChars, r.total || tree.length);
      // Layout: tree, blank lines, "Viewport: WxH".
      const body = t.truncated ? `${t.text}\n${readPageTruncationNote(t.shown, t.total)}\n` : t.text;
      return familiar.text(lead + body + viewport);
    },
    "agent"
  );

  familiar.defineTool(
    "get_page_text",
    async (args = {}, meta) => {
      const tabId = tabIdOf(args);
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);
      await configReady(familiar);
      const cfg = familiar.config(tabId, meta);
      const maxChars = Number.isFinite(args.max_chars) && args.max_chars > 0 ? Math.floor(args.max_chars) : cfg.page_text_max_chars;
      const includeHidden = cfg.page_text_include_hidden === true;

      const resp = await familiar.core.sendContentMessage(tabId, { type: "familiarPageText", includeHidden, store: maxChars + 2000 });
      const d = resp && resp.result;
      if (!d) return familiar.text("Error: Could not extract page text");

      const t = truncateAtWord(String(d.text || ""), maxChars, d.total || 0);
      let text = `Title: ${d.title}\nURL: ${d.url}\nSource: <${d.sourceTag}>\n\n${t.text}`;
      if (t.truncated) text += `\n... (truncated: showing ${t.shown} of ${t.total} characters. Pass a larger max_chars.)`;
      if (!includeHidden && d.hiddenChars > 0) {
        text += `\n(${d.hiddenChars} characters of hidden text left out. Set page_text_include_hidden=true to include it.)`;
      }
      return familiar.text(text);
    },
    "agent"
  );
}
