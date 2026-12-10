// navigate { url, tabId?, force? }.
//
// Differences from the built-in, each a reported problem:
// - local, intranet, IP and chrome: URLs open as typed instead of being forced
//   to https:// (url.js); nothing is blocked by domain;
// - tabId may be left out for a URL navigation outside browser_batch: the
//   session's group is claimed or created and its first tab is used;
// - force: true discards a "Leave site?" prompt; without it, a prompt that
//   stops the navigation is reported instead of a silent 10 s wait;
// - the extension's own pages and file: URLs are behind settings (protect_own_pages,
//   navigate_file_urls).

import { normalizeUrl, oneLine, isOwnUrl } from "./url.js";

const LOAD_CAP_MS = 10000;
const DIALOG_POLL_MS = 250;

// Run in the page before a forced navigation. The capturing listener is what
// the spec asks for; the prototype patches also stop listeners the page added
// before it, which would otherwise still raise the prompt.
export const NEUTRALISE_UNLOAD = `(() => {
  try { window.onbeforeunload = null; } catch (e) {}
  try { window.addEventListener("beforeunload", (e) => { e.stopImmediatePropagation(); }, true); } catch (e) {}
  try {
    const pd = Event.prototype.preventDefault;
    Event.prototype.preventDefault = function () { if (this && this.type === "beforeunload") return; return pd.call(this); };
  } catch (e) {}
  try {
    if (typeof BeforeUnloadEvent !== "undefined") {
      Object.defineProperty(BeforeUnloadEvent.prototype, "returnValue", { configurable: true, get() { return ""; }, set(v) {} });
    }
  } catch (e) {}
  return true;
})()`;

/** Wait (at most about 2 s) until the tab no longer reports an open dialog. */
async function waitDialogGone(familiar, tabId, setT) {
  for (let i = 0; i < 20; i++) {
    const d = await dialogType(familiar, tabId);
    if (!d) return;
    await new Promise((r) => setT(r, 100));
  }
}

async function dialogType(familiar, tabId) {
  const fn = familiar.getOverride("dialogState");
  if (!fn) return null;
  try {
    const d = await fn(tabId);
    return d && d.type ? d : null;
  } catch {
    return null;
  }
}

/**
 * Wait until the tab reports status "complete", the cap runs out, or (when
 * watching) a beforeunload dialog shows up. The listener is added before the
 * navigation starts, so a fast load is not missed.
 */
function startWait(familiar, chrome, tabId, { capMs, watchDialog, setT, clearT }) {
  let settle;
  const done = new Promise((resolve) => (settle = resolve));
  let finished = false;
  const timers = [];
  const finish = (why) => {
    if (finished) return;
    finished = true;
    try {
      chrome.tabs.onUpdated.removeListener(listener);
    } catch {}
    for (const t of timers) clearT(t);
    settle(why);
  };
  // The listener is registered before the navigation starts, so it can also
  // hear the "complete" of the page that was there before (a tab that was
  // still loading when navigate was called). Ask the browser for the tab's
  // state now: once our navigation has started it says "loading", and that
  // stale event is ignored.
  const listener = (updatedTabId, info) => {
    if (updatedTabId !== tabId || !info || info.status !== "complete" || finished) return;
    Promise.resolve()
      .then(() => chrome.tabs.get(tabId))
      .then(
        (t) => {
          if (!t || t.status === undefined || t.status === "complete") finish("loaded");
        },
        () => finish("loaded")
      );
  };
  chrome.tabs.onUpdated.addListener(listener);
  timers.push(setT(() => finish("timeout"), capMs));
  if (watchDialog && familiar.getOverride("dialogState")) {
    const poll = async () => {
      if (finished) return;
      const d = await dialogType(familiar, tabId);
      if (d && d.type === "beforeunload") return finish("dialog");
      if (!finished) timers.push(setT(poll, DIALOG_POLL_MS));
    };
    timers.push(setT(poll, DIALOG_POLL_MS));
  }
  return { done, cancel: () => finish("cancelled") };
}

/**
 * Move one step back or forward in a tab's history. The debugger's own
 * history list is used first: tabs.goBack skips entries the browser marks as
 * "skippable" (pages that never had a user gesture), which is every page an
 * agent opened, so it could jump two pages or report there is nothing to go
 * back to. Returns "moved" or "none" (no entry in that direction).
 */
async function historyStep(familiar, chrome, tabId, way) {
  const core = familiar.core;
  let hist = null;
  try {
    if (core && typeof core.cdp === "function") hist = await core.cdp(tabId, "Page.getNavigationHistory", {});
  } catch {}
  if (hist && Array.isArray(hist.entries) && Number.isInteger(hist.currentIndex)) {
    const next = hist.entries[hist.currentIndex + (way === "back" ? -1 : 1)];
    if (!next) return "none";
    try {
      await core.cdp(tabId, "Page.navigateToHistoryEntry", { entryId: next.id });
    } catch (e) {
      // The Firefox shim found nothing in that direction after all.
      if (e && (e.code === "no_history" || /^no page to go (back|forward) to/.test(String(e.message || "")))) return "none";
      throw e;
    }
    return "moved";
  }
  if (way === "back") await chrome.tabs.goBack(tabId);
  else await chrome.tabs.goForward(tabId);
  return "moved";
}

/**
 * The page a data: URL describes, as HTML for a blank document, or null when
 * it is not something a page can show (text, HTML, an image or SVG).
 */
export function dataUrlDocument(url) {
  const m = /^data:([^,]*),(.*)$/is.exec(String(url || ""));
  if (!m) return null;
  const meta = m[1].split(";").map((x) => x.trim().toLowerCase());
  const mime = meta[0] || "text/plain";
  const base64 = meta.includes("base64");
  let body;
  try {
    body = base64 ? atob(m[2]) : decodeURIComponent(m[2]);
  } catch {
    body = m[2];
  }
  if (base64 && /^text\//.test(mime)) {
    try {
      body = new TextDecoder().decode(Uint8Array.from(body, (c) => c.charCodeAt(0)));
    } catch {}
  }
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (mime === "text/html") return body;
  if (mime === "image/svg+xml" && !base64) return `<!doctype html>${body}`;
  if (mime.startsWith("text/") || mime === "application/json") return `<!doctype html><pre>${esc(body)}</pre>`;
  if (mime.startsWith("image/")) return `<!doctype html><img src="${String(url).replace(/"/g, "%22")}" alt="">`;
  return null;
}

/**
 * Open a data: URL. The browser lets the debugger open one where it can;
 * where it refuses (it does for extensions), the tab goes to about:blank and
 * the page the URL describes is written into it. Returns a note, or "".
 */
async function openDataUrl(familiar, chrome, tabId, url) {
  let refusal = "";
  try {
    const res = await familiar.core.cdp(tabId, "Page.navigate", { url });
    if (!res || !res.errorText) return "";
    refusal = res.errorText;
  } catch (e) {
    refusal = (e && e.message) || String(e);
  }
  const html = dataUrlDocument(url);
  if (html === null) throw new Error(`${refusal}; and this kind of data: URL cannot be shown in a page`);
  await chrome.tabs.update(tabId, { url: "about:blank" });
  for (let i = 0; i < 30; i++) {
    const t = await chrome.tabs.get(tabId);
    if (t && t.status === "complete" && (t.url === "about:blank" || !t.url)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const tree = await familiar.core.cdp(tabId, "Page.getFrameTree", {});
  const frameId = tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id;
  if (!frameId) throw new Error("the blank page had no frame to write into");
  await familiar.core.cdp(tabId, "Page.setDocumentContent", { frameId, html });
  return " The browser does not let an extension open data: URLs directly, so the page the URL describes was written into a blank tab (its address stays about:blank).";
}

/**
 * Start recording console and network events before the page loads, so
 * read_console_messages and read_network_requests also list what the page
 * did while loading, not only what came after the first read. Best effort:
 * a tab that cannot be debugged (a browser page) simply records nothing.
 */
async function watchLogs(familiar, tabId) {
  const core = familiar.core;
  if (!core || typeof core.ensureAttached !== "function" || typeof core.ensureDomain !== "function") return;
  try {
    await core.ensureAttached(tabId);
    for (const domain of ["Runtime", "Console", "Network"]) await core.ensureDomain(tabId, domain);
  } catch {}
}

export function installNavigate(familiar, mgr, opts = {}) {
  const capMs = opts.loadCapMs || LOAD_CAP_MS;
  const setT = opts.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts.clearTimeout || ((t) => clearTimeout(t));

  familiar.defineTool(
    "navigate",
    async (args, meta) => {
      const chrome = globalThis.chrome;
      const m = meta || {};
      const raw = args && typeof args.url === "string" ? args.url.trim() : "";
      if (!raw) return familiar.error("invalid_args", "url is required.", 'Pass a URL such as "example.com", or "back" / "forward".');
      const history = /^(back|forward)$/i.test(raw);
      const force = args.force === true;
      let tabId = args.tabId;
      if (typeof tabId === "string" && tabId.trim() !== "") tabId = Number(tabId);
      const hasTab = Number.isInteger(tabId);
      let usedDefault = false;

      // Security settings: global values only (no tab id), so a per-tab
      // override cannot weaken them.
      // In dangerous bypass mode the URL gates are off, but the extension's
      // own pages stay refused whatever protect_own_pages says.
      const bypass = typeof familiar.isBypass === "function" && familiar.isBypass(m);
      const c = familiar.config(undefined, bypass ? m : undefined);
      const ownOrigin = c.protect_own_pages === false && !bypass ? null : chrome.runtime.getURL("");

      // The URL is checked before any tab is touched or a group created.
      let target = null;
      if (!history) {
        const n = normalizeUrl(raw, {
          ownOrigin,
          allowFile: c.navigate_file_urls === true,
          allowJavascript: c.navigate_javascript_urls === true
        });
        if (n.error) return familiar.error(n.error.code, n.error.message, n.error.hint);
        target = n.url;
      }

      if (!hasTab) {
        if (args.tabId !== undefined && args.tabId !== null) {
          return familiar.error("invalid_args", `tabId must be a number (got ${oneLine(String(args.tabId), 40)}).`, "Use tabs_context_mcp to list your tabs.");
        }
        if (m.parent) {
          return familiar.error("invalid_args", "tabId is required for navigate inside browser_batch.", "Add tabId to the step; tabs_context_mcp lists your tabs.");
        }
        if (history) {
          return familiar.error("invalid_args", `tabId is required for "${raw.toLowerCase()}".`, "Pass the tabId whose history to move through.");
        }
        const r = mgr.recordFor(m);
        const g = await mgr.ensureGroup(r, { create: true });
        // The gate only sees a tabId the caller named. A tab picked here gets
        // the same own-page rule: never one of the extension's own pages.
        const tabs = (await mgr.groupTabs(g.groupId)).filter((t) => !isOwnUrl(t.url || t.pendingUrl || "", ownOrigin));
        if (!tabs.length) return familiar.error("no_tab", "This session's tab group has no tab to navigate.", "Call tabs_create_mcp, then navigate with its tabId.");
        tabId = tabs[0].id;
        usedDefault = true;
      } else if (!(await mgr.isInManagedGroup(tabId))) {
        // R1: never touch a tab outside the managed groups.
        return familiar.text(`Tab ${tabId} is not in the MCP group.`);
      }

      if (force) {
        const open = await dialogType(familiar, tabId);
        if (open && open.type === "beforeunload") {
          // The prompt from an earlier try is still up, and the page runs no
          // script while it is: answer it with "leave" (the earlier
          // navigation goes ahead), then navigate as asked.
          try {
            await familiar.core.cdp(tabId, "Page.handleJavaScriptDialog", { accept: true });
          } catch {}
          await waitDialogGone(familiar, tabId, setT);
        } else {
          try {
            await familiar.core.cdp(tabId, "Runtime.evaluate", { expression: NEUTRALISE_UNLOAD, returnByValue: true });
          } catch {
            // A page that cannot run script (chrome:, an error page) has no unload prompt either.
          }
        }
      }

      if (target && /^javascript:/i.test(target)) {
        // A javascript: URL runs in the page and loads nothing, so there is
        // no load to wait for. Assigning it to location runs it the way the
        // browser would (the page's CSP applies).
        try {
          await familiar.core.cdp(tabId, "Runtime.evaluate", { expression: `location.href = ${JSON.stringify(target)}; undefined`, returnByValue: true });
        } catch (e) {
          return familiar.error("invalid_args", `The javascript: URL could not run in tab ${tabId}: ${oneLine(e && e.message, 160)}`, "Use javascript_tool instead.");
        }
        return familiar.text(`Ran the javascript: URL in tab ${tabId} (setting navigate_javascript_urls is on). The page stays where it was unless the code changed it.`);
      }

      await watchLogs(familiar, tabId);
      let dataNote = "";
      const wait = startWait(familiar, chrome, tabId, { capMs, watchDialog: !force, setT, clearT });
      try {
        if (history) {
          const way = raw.toLowerCase();
          const moved = await historyStep(familiar, chrome, tabId, way);
          if (moved === "none") {
            wait.cancel();
            return familiar.error(
              "no_history",
              `Tab ${tabId} has no ${way === "back" ? "previous" : "next"} page in its history.`,
              way === "back" ? "Navigate to the page by its URL instead." : "Forward only works after going back."
            );
          }
        } else if (/^data:/i.test(target)) {
          dataNote = await openDataUrl(familiar, chrome, tabId, target);
        } else {
          await chrome.tabs.update(tabId, { url: target });
        }
      } catch (e) {
        wait.cancel();
        return familiar.error("invalid_args", `The browser refused to open "${oneLine(target || raw, 200)}": ${oneLine(e && e.message, 160)}`, "Check the URL.");
      }
      const why = await wait.done;

      if (!force && why !== "cancelled") {
        const d = await dialogType(familiar, tabId);
        if (d && d.type === "beforeunload") {
          return familiar.error(
            "dialog_open",
            `Tab ${tabId} is showing a "Leave site?" prompt, so the navigation has not happened.`,
            "The page may have unsaved changes. Check with the user, then retry navigate with force: true to discard them."
          );
        }
      }

      let tab = null;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {}
      const r = mgr.recordFor(m);
      const tabs = await mgr.sessionTabs(r);
      await mgr.syncCore(r);
      const loading = tab && tab.status !== "complete" ? " (still loading)" : "";
      // While the page is still loading, tab.url can still be the page
      // before it: name where the tab is going instead.
      let where = loading ? (tab && tab.pendingUrl) || target || (tab && tab.url) : (tab && tab.url) || target;
      // The browser may switch an http:// address to https:// on its own
      // (HTTPS upgrades). Say both, so the reader knows what was asked for.
      if (!loading && target && /^http:\/\//i.test(target) && where && where.toLowerCase() === "https://" + target.slice(7).toLowerCase()) {
        where = `${target} (the browser switched it to ${where})`;
      }
      const shownUrl = oneLine(where || raw, 300);
      let text =
        `Navigated to ${shownUrl}${loading}.${dataNote}\n## Pages\n` +
        tabs.map((t, i) => `${i + 1}: ${oneLine(t.url || "", 200)}${t.id === tabId ? " [selected]" : ""}`).join("\n");
      if (usedDefault) {
        text +=
          `\n\nNo tabId was given, so tab ${tabId} (the first tab of this session's group) was used. Tab ID: ${tabId}\n` +
          tabs.map((t) => `  \u2022 tabId ${t.id}: "${oneLine(t.title || "Untitled", 120)}" (${oneLine(t.url || "", 200)})`).join("\n");
      }
      return familiar.text(text);
    },
    "sessions"
  );
}
