// find with scored, multi-word matching.
//
// The built-in matched the whole query as one substring against a blob that
// included every ancestor's text, so "login button" found nothing and "login"
// returned <html> first. The scoring now runs in the content script
// (familiarParseQuery / familiarScoreCandidate / familiarRankCandidates in content.js,
// pure functions tested directly); this file asks for the ranked matches and
// prints them in the built-in's format, so existing prompts keep working.

import { notInGroup, oneLine, tabIdOf, LIMITS } from "./util.js";

export const FIND_LIMIT = 20;

/** The built-in find output, plus the "more than 20" line. */
export function formatFind(query, results, more, relaxed = false) {
  if (!results.length) return `No elements found matching "${query}"`;
  const anyOff = results.some((hit) => hit.offViewport);
  let text = results.reduce((out, hit) => {
    const [x, y] = hit.coordinates;
    const flag = hit.offViewport ? " [OFF-VIEWPORT]" : "";
    return `${out}[${hit.ref}] ${hit.role} "${oneLine(hit.name, LIMITS.element)}" at (${x}, ${y})${flag}\n`;
  }, `Found ${results.length} element(s) matching "${query}":\n\n`);
  if (more) text += `More than ${FIND_LIMIT} matches: showing the best ${FIND_LIMIT}. Use a more specific query.\n`;
  // Never let a partial match pass for a full one: the caller asked for every word.
  if (relaxed) text += `No element matches every word of the query: these match all but one word. Check the name before acting.\n`;
  if (anyOff) {
    text +=
      `\nNote: entries marked [OFF-VIEWPORT] sit outside the current view; their ` +
      `coordinates point at whatever is on screen there, usually the page background. ` +
      `Reveal the element with computer scroll_to and its ref (or scroll its container), ` +
      `then call find again for up-to-date coordinates.\n`;
  }
  return text;
}

export function installFind(familiar) {
  familiar.defineTool(
    "find",
    async (args = {}) => {
      const tabId = tabIdOf(args);
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);
      const query = typeof args.query === "string" ? args.query : String(args.query ?? "");
      if (!query.trim()) return familiar.error("invalid_args", "find needs a query.", 'Pass query, for example "login button".');
      const resp = await familiar.core.sendContentMessage(tabId, { type: "familiarFind", query, limit: FIND_LIMIT });
      const r = (resp && resp.result) || { results: [], more: false };
      return familiar.text(formatFind(query, r.results || [], !!r.more, !!r.relaxed));
    },
    "agent"
  );
}
