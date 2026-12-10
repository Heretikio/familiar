// Headless shortcut runs: the shortcuts package opens
//   panel.html?run=<shortcutId>&runId=<id>&tabId=<n>&headless=1&inputs=<url-encoded JSON>&session=<id>&sessionName=<name>
// in a small window. This file holds the logic (no DOM), so it is tested in
// node; panel.js only wires it to the page.
//
// A headless run never adopts a tab: tabId must already be usable by the
// session it was given, or the run ends ok: false. There is nobody to answer
// a permission prompt, so one ends the run with "needs permission: <host>".

import { createLlmClient } from "./llm-client.js";
import { runTurn } from "./agent-loop.js";
import { runModelTool, openAiTools, toolsAsText, modelToolNames, parseTabContext } from "./tools.js";
import { buildSystemPrompt } from "./prompt.js";
import { maxCharsFor } from "./history.js";
import { loadShortcuts, substituteInputs } from "./store.js";

export const SUMMARY_MAX = 2000;

/** Read the run parameters from a location.search string. */
export function parseRunParams(search) {
  const q = new URLSearchParams(String(search || ""));
  let inputs = {};
  const raw = q.get("inputs");
  if (raw) {
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === "object" && !Array.isArray(v)) inputs = v;
    } catch {}
  }
  // Number(null) is 0, so a missing tabId must not turn into tab 0.
  const rawTab = q.get("tabId");
  const tabId = rawTab === null || rawTab.trim() === "" ? NaN : Number(rawTab);
  return {
    headless: q.get("headless") === "1",
    run: q.get("run") || "",
    runId: q.get("runId") || "",
    tabId: Number.isInteger(tabId) ? tabId : null,
    inputs,
    session: q.get("session") || "",
    sessionName: q.get("sessionName") || ""
  };
}

function textOf(result) {
  return ((result && result.content) || [])
    .filter((c) => c && c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

/**
 * runHeadless(deps) -> Promise<{ ok, summary, error }>
 * deps: { params, storage, config, fetch, connect, sendMessage, close, onEvent, sleep }
 *   connect(hello) -> bridge ({ ready, call, close }), see bridge-client.js
 *   sendMessage(msg) sends the run_finished message (chrome.runtime.sendMessage)
 *   close() closes the window
 * Always reports, whatever happens.
 */
export async function runHeadless(deps) {
  const { params, storage, config, fetch: fetchFn, connect, sendMessage, close, onEvent = () => {}, sleep } = deps;
  let outcome = { ok: false, summary: "", error: "The run did not start." };
  let bridge = null;
  try {
    outcome = await (async () => {
      if (!params.run) return { ok: false, summary: "", error: "No shortcut id in the run URL." };
      const shortcut = (await loadShortcuts(storage)).find((s) => s.id === params.run);
      if (!shortcut) return { ok: false, summary: "", error: `Shortcut ${params.run} not found.` };
      const prompt = substituteInputs(shortcut.prompt || "", params.inputs, shortcut.inputs).trim();
      if (!prompt) return { ok: false, summary: "", error: `Shortcut /${shortcut.command} has an empty prompt.` };
      if (!Number.isInteger(params.tabId)) return { ok: false, summary: "", error: "No tabId in the run URL." };
      if (!params.session) return { ok: false, summary: "", error: "No session in the run URL." };

      bridge = connect({ type: "hello", session: params.session, sessionName: params.sessionName || "Shortcut run" });
      const ack = await bridge.ready();
      if (!ack) return { ok: false, summary: "", error: "The extension's background worker did not answer." };

      // The tab must already belong to this session: ask the worker which tabs it has.
      const listed = await bridge.call("tabs_context_mcp", {});
      const tabs = parseTabContext(textOf(listed)) || [];
      const tab = tabs.find((t) => t.tabId === params.tabId);
      if (!tab) {
        return { ok: false, summary: "", error: `Tab ${params.tabId} is not usable by session ${params.session}.` };
      }

      const ctx = { tabId: params.tabId, config, maxChars: maxCharsFor(config), viewport: null };
      const llm = createLlmClient({ fetch: fetchFn, config });
      const turn = await runTurn({
        llm,
        callTool: (name, args) => runModelTool({ name, args, ctx, callWorker: (t, a) => bridge.call(t, a) }),
        history: [],
        userText: prompt,
        config,
        signal: null,
        onEvent,
        interactive: false,
        systemPrompt: (jsonMode) =>
          buildSystemPrompt({ tab: { id: ctx.tabId, title: tab.title, url: tab.url }, config, jsonMode, toolsText: toolsAsText(config) }),
        tools: openAiTools(config),
        toolNames: modelToolNames(config),
        getHost: () => {
          try {
            return new URL(tab.url).host;
          } catch {
            return null;
          }
        },
        sleep
      });
      const summary = String(turn.text || "").slice(0, SUMMARY_MAX);
      if (turn.status === "done") return { ok: true, summary, error: null };
      return { ok: false, summary, error: summary || turn.status };
    })();
  } catch (e) {
    outcome = { ok: false, summary: "", error: `The run failed: ${e && e.message ? e.message : String(e)}` };
  } finally {
    try {
      await sendMessage({
        familiar: "shortcuts:run_finished",
        runId: params && params.runId,
        shortcutId: params && params.run,
        ok: !!outcome.ok,
        summary: outcome.summary || "",
        error: outcome.ok ? null : outcome.error || "failed"
      });
    } catch {}
    try {
      if (bridge) bridge.close();
    } catch {}
    try {
      if (typeof close === "function") close();
    } catch {}
  }
  return outcome;
}
