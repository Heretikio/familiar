// Which tabs the chat may be handed, and plain names for the ones it may not.
// Shared by the worker (panel/index.js, which refuses an adopt) and the side
// panel page (which never offers such a tab).

import { oneLine } from "./prompt.js";

// Familiar's own pages, by path under the extension's base URL.
const OWN_PAGES = {
  "settings/index.html": "Familiar's settings overview",
  "settings/llm.html": "Familiar's chat model settings",
  "settings/permissions.html": "Familiar's permissions settings",
  "settings/media.html": "Familiar's upload and capture settings",
  "settings/shortcuts.html": "Familiar's shortcuts settings",
  "settings/sessions.html": "Familiar's sessions settings",
  "settings/agent.html": "Familiar's page reading settings",
  "recorder/options.html": "Familiar's recorder and audits page",
  "permissions/prompt.html": "a Familiar permission prompt",
  "sidepanel/panel.html": "Familiar's chat panel"
};

/** A plain name for one of Familiar's own pages (never the extension id). */
export function ownPageName(url, ownBase) {
  const u = String(url || "");
  const path = ownBase && u.startsWith(ownBase) ? u.slice(ownBase.length).replace(/[?#].*$/, "") : "";
  return OWN_PAGES[path] || "a Familiar page";
}

/**
 * Why a tab must not be handed to the agent, or null. Browser pages, the Web
 * Store, other extensions' pages and this extension's own pages (settings,
 * prompt window, this panel) are refused: on those a click or a script could
 * approve a prompt, read the saved key or change settings.
 */
export function restrictedReason(url, ownBase) {
  const u = String(url || "");
  if (!u) return "The tab has no address yet. Open a web page in it first.";
  if (ownBase && u.startsWith(ownBase)) return `This is one of Familiar's own pages (${ownPageName(u, ownBase)}). The chat never drives them.`;
  const scheme = (u.match(/^([a-z][a-z0-9+.-]*):/i) || [])[1];
  const s = scheme ? scheme.toLowerCase() : "";
  if (["chrome-extension", "moz-extension", "extension"].includes(s)) return "This is another extension's page. The chat cannot drive it.";
  if (["chrome", "edge", "brave", "opera", "vivaldi", "about", "devtools", "view-source", "chrome-untrusted", "chrome-search", "chrome-error"].includes(s)) {
    if (s === "about" && /^about:blank\b/i.test(u)) return null;
    return "This is a browser page. Open a web page in this tab first, then click 'Use this tab'.";
  }
  if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)(\/|$)/i.test(u)) {
    return "This is an extension store page. The browser does not let extensions drive it.";
  }
  if (s !== "http" && s !== "https" && s !== "file" && s !== "about") return `The chat cannot drive ${oneLine(s, 20)}: pages.`;
  return null;
}
