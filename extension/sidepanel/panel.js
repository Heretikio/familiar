// The chat side panel page. Wires the DOM to the pure modules next to it.
//
// Security: this page has the extension's full rights and shows text from web
// pages and from a model. Such text is only ever set with textContent or
// value, never parsed as HTML.

import { loadLlmConfig, keyWarning, LLM_KEY } from "./llm-config.js";
import { createLlmClient } from "./llm-client.js";
import { runTurn, STOPPED_TEXT } from "./agent-loop.js";
import { runModelTool, openAiTools, toolsAsText, modelToolNames } from "./tools.js";
import { buildSystemPrompt, oneLine, TITLE_MAX, URL_MAX } from "./prompt.js";
import { restrictedReason } from "./restricted.js";
import { maxCharsFor } from "./history.js";
import { extractToolCalls } from "./json-repair.js";
import { connectBridge } from "./bridge-client.js";
import { parseRunParams, runHeadless } from "./headless.js";
import {
  loadConversations,
  saveConversation,
  clearConversations,
  loadShortcuts,
  saveAsShortcut,
  filterShortcuts,
  substituteInputs,
  SHORTCUTS_KEY
} from "./store.js";

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

function hostOf(url) {
  try {
    const u = new URL(url);
    return u.host || u.protocol;
  } catch {
    return "";
  }
}

function firstLine(text, max = 140) {
  const line = String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^<\/?untrusted_page_content/.test(l));
  return oneLine(line || "", max);
}

function summarizeArgs(args) {
  const parts = [];
  for (const [k, v] of Object.entries(args || {})) {
    const s = typeof v === "string" ? `"${oneLine(v, 50)}"` : oneLine(JSON.stringify(v), 30);
    parts.push(`${oneLine(k, 30)}=${s}`);
  }
  const out = parts.join(", ");
  return out.length > 120 ? out.slice(0, 117) + "..." : out;
}

function newConversation() {
  return { id: `cv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, createdAt: Date.now(), messages: [], toolMode: null };
}

// ===========================================================================
// Headless shortcut run
// ===========================================================================

async function startHeadless(params) {
  document.body.classList.add("headless");
  const msgs = $("messages");
  const note = (t) => msgs.appendChild(el("p", "notice info", t));
  note(`Running shortcut ${oneLine(params.run, 40)}...`);
  const config = await loadLlmConfig();
  await runHeadless({
    params,
    storage: chrome.storage.local,
    config,
    fetch: (...a) => fetch(...a),
    connect: (hello) => connectBridge({ runtime: chrome.runtime, hello }),
    sendMessage: (m) => chrome.runtime.sendMessage(m),
    close: () => window.close(),
    onEvent: (ev) => {
      if (ev.type === "tool_start") note(`${ev.name} ${summarizeArgs(ev.args)}`);
      if (ev.type === "error" || ev.type === "done") note(ev.message || ev.text || "");
    }
  });
}

// ===========================================================================
// Interactive panel
// ===========================================================================

const state = {
  config: null,
  windowId: null,
  bridge: null,
  tab: null, // { id, title, url } the chat is attached to
  offerTabId: null,
  conv: newConversation(),
  running: null, // AbortController of the turn in progress
  ctx: { tabId: null, viewport: null, config: null, maxChars: 20000, onTabChange: null },
  toolRows: new Map(),
  elapsedTimer: null,
  firstRunNote: "",
  slash: { items: [], index: 0, open: false },
  pendingShortcut: null
};

function messagesEl() {
  return $("messages");
}

function scrollDown() {
  const m = messagesEl();
  m.scrollTop = m.scrollHeight;
}

function clearEmptyHint() {
  const h = $("empty-hint");
  if (h) h.remove();
}

function addUser(text) {
  clearEmptyHint();
  const box = el("div", "msg user");
  box.appendChild(el("div", "msg-text", text));
  const actions = el("div", "msg-actions");
  const save = el("button", "sec", "Save as shortcut");
  save.type = "button";
  save.addEventListener("click", async () => {
    const r = await saveAsShortcut(chrome.storage.local, text);
    if (r.error) addNotice(`Could not save the shortcut: ${r.error}`, "err");
    else addNotice(`Saved as /${r.shortcut.command}. Type / to use it.`, "info");
  });
  actions.appendChild(save);
  box.appendChild(actions);
  messagesEl().appendChild(box);
  scrollDown();
}

function addAssistant(text) {
  clearEmptyHint();
  messagesEl().appendChild(el("div", "msg assistant", text));
  scrollDown();
}

function addReasoning(text) {
  const d = el("details", "reasoning");
  d.appendChild(el("summary", null, "Reasoning"));
  d.appendChild(el("pre", null, String(text).slice(0, 20000)));
  messagesEl().appendChild(d);
  scrollDown();
}

function addNotice(text, kind = "info") {
  clearEmptyHint();
  const n = el("div", `notice ${kind}`, text);
  messagesEl().appendChild(n);
  scrollDown();
  return n;
}

function addToolRow(id, name, args) {
  const d = el("details", "tool");
  const s = el("summary");
  s.appendChild(el("span", "tool-name", name));
  s.appendChild(document.createTextNode(" "));
  s.appendChild(el("span", "tool-args", summarizeArgs(args)));
  s.appendChild(document.createTextNode(" "));
  const first = el("span", "tool-first", "running...");
  s.appendChild(first);
  d.appendChild(s);
  const pre = el("pre", null, "");
  d.appendChild(pre);
  messagesEl().appendChild(d);
  state.toolRows.set(id, { d, first, pre });
  scrollDown();
  return { d, first, pre };
}

function setToolResult(id, name, text, isError) {
  let row = state.toolRows.get(id);
  if (!row) row = addToolRow(id, name, {});
  row.first.textContent = `: ${firstLine(text, 100) || "(no output)"}`;
  row.pre.textContent = String(text || "").slice(0, 8000);
  if (isError) row.d.classList.add("err");
}

function startElapsed(label) {
  stopElapsed();
  const t0 = Date.now();
  const out = $("elapsed");
  const tick = () => {
    out.textContent = `${label} ${Math.round((Date.now() - t0) / 1000)} s`;
  };
  tick();
  state.elapsedTimer = setInterval(tick, 1000);
}

function stopElapsed() {
  if (state.elapsedTimer) clearInterval(state.elapsedTimer);
  state.elapsedTimer = null;
  $("elapsed").textContent = "";
}

// --- header -----------------------------------------------------------------

function renderTab() {
  if (state.tab) {
    $("tab-title").textContent = oneLine(state.tab.title || "Untitled", TITLE_MAX);
    $("tab-host").textContent = oneLine(hostOf(state.tab.url) || state.tab.url || "", URL_MAX);
  } else {
    $("tab-title").textContent = "No tab attached";
    $("tab-host").textContent = "";
  }
}

function renderKeyWarning() {
  const w = keyWarning(state.config);
  const box = $("key-warning");
  box.textContent = w || "";
  box.hidden = !w;
}

function setDot(kind, label) {
  const d = $("status-dot");
  d.className = `dot ${kind}`;
  d.setAttribute("aria-label", label);
  d.title = label;
}

function showEndpointNote(text) {
  $("endpoint-text").textContent = text;
  $("endpoint-note").hidden = !text;
}

async function checkEndpoint() {
  const cfg = state.config;
  setDot("busy", `Checking ${cfg.baseUrl}`);
  const client = createLlmClient({ fetch: (...a) => fetch(...a), config: { ...cfg, requestTimeoutS: 6 } });
  const r = await client.listModels();
  if (r.error) {
    if (r.error.code === "llm_http_401" || r.error.code === "llm_http_403") {
      setDot("bad", `Model endpoint needs a key: ${cfg.baseUrl}`);
      showEndpointNote(r.error.message);
      return false;
    }
    setDot("bad", `Model endpoint not reachable: ${cfg.baseUrl}`);
    showEndpointNote(`Could not reach the model at ${cfg.baseUrl} (${r.error.code}). Start the server, or change the base URL.`);
    return false;
  }
  const listed = r.models.includes(cfg.model);
  setDot("ok", `Model endpoint ${cfg.baseUrl}: ${r.models.length} model(s)${listed ? "" : `, ${cfg.model} not listed`}`);
  if (!listed && r.models.length) {
    showEndpointNote(`The server at ${cfg.baseUrl} does not list model "${oneLine(cfg.model, 60)}". It lists: ${oneLine(r.models.slice(0, 6).join(", "), 200)}.`);
  } else showEndpointNote(state.firstRunNote || "");
  return true;
}

// --- tabs -------------------------------------------------------------------

async function describeTab(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    return { id: t.id, title: t.title || "", url: t.url || t.pendingUrl || "" };
  } catch {
    return null;
  }
}

/** A person's action: hand this tab to the chat. */
async function adopt(tabId) {
  const r = await state.bridge.adopt(tabId);
  const text = ((r && r.content) || []).map((c) => c.text || "").join("\n");
  if (r && r.isError) {
    addNotice(`Cannot use this tab: ${text.replace(/^Error \[[^\]]+\]:\s*/, "")}`, "warn");
    return false;
  }
  state.tab = await describeTab(tabId);
  state.ctx.tabId = state.tab ? state.tab.id : null;
  state.offerTabId = null;
  $("tab-offer").hidden = true;
  renderTab();
  return true;
}

/** Why the chat cannot take this tab (browser pages, Familiar's own pages), or null. */
function tabRefusal(tab) {
  let base = "";
  try {
    base = chrome.runtime.getURL("");
  } catch {}
  return tab ? restrictedReason(tab.url || tab.pendingUrl || "", base) : null;
}

async function attachActiveTab() {
  try {
    const [t] = await chrome.tabs.query({ active: true, windowId: state.windowId });
    if (!t) return;
    const why = tabRefusal(t);
    if (why) {
      addNotice(`Not using this tab: ${why}`, "warn");
      return;
    }
    await adopt(t.id);
  } catch (e) {
    addNotice(`Could not find this window's active tab: ${e && e.message}`, "warn");
  }
}

function offerTab(tab) {
  state.offerTabId = tab.id;
  $("tab-offer-text").textContent = `You switched to "${oneLine(tab.title || hostOf(tab.url) || "a tab", 60)}".`;
  $("tab-offer").hidden = false;
}

function onTabChangedByModel(tabId) {
  // The model opened a new tab or switched to one of the chat's own tabs.
  if (tabId === null || tabId === undefined) {
    state.tab = null;
    renderTab();
    return;
  }
  // Set the id at once: the next message must not go to the old tab while the
  // title and address are still being looked up.
  state.tab = { id: tabId, title: "", url: "" };
  renderTab();
  describeTab(tabId).then((t) => {
    if (!state.tab || state.tab.id !== tabId) return;
    if (t) state.tab = t;
    renderTab();
  });
}

// --- the turn -----------------------------------------------------------------

function setRunning(on) {
  $("send").disabled = on;
  $("stop").hidden = !on;
  $("new-chat").disabled = on;
  $("history-open").disabled = on;
}

function onEvent(ev) {
  switch (ev.type) {
    case "thinking":
      startElapsed("Waiting for the model:");
      break;
    case "reasoning":
      stopElapsed();
      addReasoning(ev.text);
      break;
    case "assistant_text":
      stopElapsed();
      addAssistant(ev.text);
      break;
    case "tool_start":
      stopElapsed();
      addToolRow(ev.id, ev.name, ev.args);
      startElapsed(`Running ${ev.name}:`);
      break;
    case "tool_result":
      stopElapsed();
      setToolResult(ev.id, ev.name, ev.text, ev.isError);
      break;
    case "waiting_permission":
      addNotice(`${ev.text} (attempt ${ev.attempt}).`, "warn");
      break;
    case "mode_changed":
      addNotice("The server refused the tools field, so this chat now describes the tools in the prompt (JSON tool mode).", "info");
      break;
    case "context_trimmed":
      break;
    case "error":
      stopElapsed();
      break;
    case "done":
      stopElapsed();
      break;
  }
}

async function send() {
  const input = $("input");
  const text = input.value.trim();
  if (!text || state.running) return;
  closeSlash();
  input.value = "";
  addUser(text);
  state.config = await loadLlmConfig();
  renderKeyWarning();
  const config = state.config;
  if (!state.tab) addNotice("No tab is attached. The model can open one, or click 'Use this tab' after switching to a page.", "info");

  const ctx = state.ctx;
  ctx.config = config;
  ctx.maxChars = maxCharsFor(config);
  ctx.tabId = state.tab ? state.tab.id : null;
  ctx.onTabChange = onTabChangedByModel;

  const ctrl = new AbortController();
  state.running = ctrl;
  setRunning(true);
  const llm = createLlmClient({ fetch: (...a) => fetch(...a), config });
  let turn;
  try {
    turn = await runTurn({
      llm,
      callTool: (name, args) => runModelTool({ name, args, ctx, callWorker: (t, a) => state.bridge.call(t, a) }),
      history: state.conv.messages,
      userText: text,
      config,
      signal: ctrl.signal,
      onEvent,
      interactive: true,
      systemPrompt: (jsonMode) => buildSystemPrompt({ tab: state.tab, config, jsonMode, toolsText: toolsAsText(config) }),
      tools: openAiTools(config),
      toolNames: modelToolNames(config),
      toolMode: state.conv.toolMode || config.toolMode,
      getHost: () => (state.tab ? hostOf(state.tab.url) : null)
    });
  } finally {
    state.running = null;
    setRunning(false);
    stopElapsed();
  }
  if (!turn) {
    addNotice("The chat loop ended without a result.", "err");
    return;
  }
  state.conv.messages = turn.history;
  if (turn.toolMode === "json" && config.toolMode === "auto") state.conv.toolMode = "json";
  if (turn.status === "error") {
    addNotice(turn.text, "err");
    if (turn.error && /^llm_(unreachable|timeout|http_)/.test(turn.error.code)) {
      setDot("bad", `Model endpoint problem: ${config.baseUrl}`);
      showEndpointNote(`The model at ${config.baseUrl} failed: ${oneLine(turn.text, 240)}`);
    }
  } else if (turn.status === "stopped") {
    addNotice(STOPPED_TEXT, "warn");
  } else if (turn.status !== "done") {
    addNotice(turn.text, "warn");
  }
  try {
    await saveConversation(chrome.storage.local, state.conv, { saveHistory: config.saveHistory !== false });
    refreshHistoryList();
  } catch (e) {
    // A full storage quota must not look like a failed turn.
    addNotice(`The conversation could not be saved: ${oneLine(e && e.message, 200)}`, "warn");
  }
  input.focus();
}

function stop() {
  if (!state.running) return;
  state.running.abort();
  stopElapsed();
  // A tool call already sent to the page finishes on its own; the turn ends
  // when it returns, or a few seconds from now without its result.
  $("elapsed").textContent = "Stopping...";
}

// --- saved conversations -------------------------------------------------------

async function refreshHistoryList() {
  const sel = $("history-select");
  const list = await loadConversations(chrome.storage.local);
  while (sel.firstChild) sel.removeChild(sel.firstChild);
  if (!list.length) {
    const o = el("option", null, "No saved conversations");
    o.value = "";
    sel.appendChild(o);
    return;
  }
  for (const c of list) {
    const o = el("option", null, `${new Date(c.updatedAt || c.createdAt || 0).toLocaleString()}: ${oneLine(c.title || "Chat", 60)}`);
    o.value = c.id;
    sel.appendChild(o);
  }
}

function renderConversation(messages) {
  const box = messagesEl();
  while (box.firstChild) box.removeChild(box.firstChild);
  state.toolRows.clear();
  const pendingText = [];
  for (const m of messages) {
    if (m.role === "user" && !m._tool && !m._image) addUser(String(m.content || ""));
    else if (m.role === "assistant") {
      const content = String(m.content || "");
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        if (content.trim()) addAssistant(content.trim());
        for (const tc of m.tool_calls) {
          let args = {};
          try {
            args = JSON.parse((tc.function && tc.function.arguments) || "{}");
          } catch {}
          addToolRow(tc.id, (tc.function && tc.function.name) || "tool", args);
        }
      } else {
        const calls = extractToolCalls(content);
        if (calls.length) {
          const prose = content.split(/<tool_call>|```|<function=/)[0].trim();
          if (prose) addAssistant(prose);
          calls.forEach((c, i) => {
            const id = `saved_${pendingText.length}_${i}`;
            pendingText.push({ id, name: c.name });
            let args = {};
            try {
              args = JSON.parse(c.arguments || "{}");
            } catch {}
            addToolRow(id, c.name, args);
          });
        } else if (content.trim()) addAssistant(content.trim());
      }
    } else if (m.role === "tool") {
      setToolResult(m.tool_call_id, m._tool || "tool", String(m.content || ""), /^Error\b/.test(String(m.content || "")));
    } else if (m.role === "user" && m._tool && !m._image) {
      const p = pendingText.shift();
      const body = String(m.content || "").replace(/^Tool result \([^)]*\):\n/, "");
      if (p) setToolResult(p.id, p.name, body, /^Error\b/.test(body));
      else addNotice(`${m._tool}: ${firstLine(body)}`, "info");
    }
  }
  if (!messages.length) messagesEl().appendChild(el("p", "empty-hint", "Empty conversation."));
}

async function openSaved() {
  const id = $("history-select").value;
  if (!id || state.running) return;
  const list = await loadConversations(chrome.storage.local);
  const c = list.find((x) => x.id === id);
  if (!c) return;
  state.conv = { id: c.id, createdAt: c.createdAt, messages: c.messages || [], toolMode: c.toolMode || null };
  renderConversation(state.conv.messages);
  addNotice("Saved conversation opened. Screenshots and long tool results were not saved.", "info");
}

function newChat() {
  if (state.running) return;
  state.conv = newConversation();
  const box = messagesEl();
  while (box.firstChild) box.removeChild(box.firstChild);
  state.toolRows.clear();
  box.appendChild(el("p", "empty-hint", "New chat. Ask something about the attached tab, or give it a task."));
  $("input").focus();
}

// --- slash shortcuts -------------------------------------------------------------

function closeSlash() {
  state.slash.open = false;
  $("slash").hidden = true;
  $("input").removeAttribute("aria-activedescendant");
}

function renderSlash() {
  const list = $("slash-list");
  while (list.firstChild) list.removeChild(list.firstChild);
  const { items, index } = state.slash;
  if (!items.length) {
    list.appendChild(el("div", "slash-empty", state.slash.none ? "No shortcuts saved yet. Use 'Save as shortcut' on one of your messages." : "No shortcut matches."));
  }
  items.forEach((sc, i) => {
    const b = el("button", "slash-item");
    b.type = "button";
    b.id = `slash-${i}`;
    b.setAttribute("role", "option");
    b.setAttribute("aria-selected", i === index ? "true" : "false");
    b.appendChild(el("span", "cmd", `/${sc.command}`));
    if (sc.description) b.appendChild(el("span", "desc", oneLine(sc.description, 80)));
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => pickShortcut(sc));
    list.appendChild(b);
  });
  if (items.length) $("input").setAttribute("aria-activedescendant", `slash-${index}`);
  $("slash").hidden = false;
  state.slash.open = true;
}

async function updateSlash() {
  const v = $("input").value;
  if (!v.startsWith("/") || v.includes("\n") || v.includes(" ")) {
    closeSlash();
    return;
  }
  const all = await loadShortcuts(chrome.storage.local);
  state.slash.none = all.length === 0;
  state.slash.items = filterShortcuts(all, v.slice(1)).slice(0, 30);
  state.slash.index = 0;
  renderSlash();
}

function pickShortcut(sc) {
  closeSlash();
  const inputs = Array.isArray(sc.inputs) ? sc.inputs.filter((i) => i && i.name) : [];
  if (!inputs.length) {
    $("input").value = sc.prompt;
    $("input").focus();
    return;
  }
  state.pendingShortcut = sc;
  $("inputs-title").textContent = `/${sc.command} needs:`;
  const fields = $("inputs-fields");
  while (fields.firstChild) fields.removeChild(fields.firstChild);
  inputs.forEach((inp, i) => {
    const id = `sc-input-${i}`;
    const label = el("label", null, inp.description ? `${inp.name}: ${oneLine(inp.description, 80)}` : inp.name);
    label.htmlFor = id;
    const field = el("input");
    field.type = "text";
    field.id = id;
    field.dataset.name = inp.name;
    field.value = inp.default == null ? "" : String(inp.default);
    fields.appendChild(label);
    fields.appendChild(field);
  });
  $("inputs-form").hidden = false;
  const first = fields.querySelector("input");
  if (first) first.focus();
}

function insertShortcut(e) {
  e.preventDefault();
  const sc = state.pendingShortcut;
  if (!sc) return;
  const values = {};
  for (const f of $("inputs-fields").querySelectorAll("input")) values[f.dataset.name] = f.value;
  $("input").value = substituteInputs(sc.prompt, values, sc.inputs);
  state.pendingShortcut = null;
  $("inputs-form").hidden = true;
  $("input").focus();
}

// --- start-up ------------------------------------------------------------------------

async function startPanel() {
  state.config = await loadLlmConfig();
  renderKeyWarning();
  const stored = await chrome.storage.local.get(LLM_KEY);
  if (!stored || stored[LLM_KEY] === undefined) {
    // Stays up until the settings are saved once, so the person knows which
    // URL the chat is using.
    state.firstRunNote = `First run: the chat uses ${state.config.baseUrl} with model ${state.config.model}. Change it in the settings if your server is elsewhere.`;
    showEndpointNote(state.firstRunNote);
  }

  try {
    state.windowId = (await chrome.windows.getCurrent()).id;
  } catch {
    state.windowId = null;
  }
  state.bridge = connectBridge({ runtime: chrome.runtime, hello: { type: "hello", windowId: state.windowId } });

  $("composer-form").addEventListener("submit", (e) => {
    e.preventDefault();
    send();
  });
  $("stop").addEventListener("click", stop);
  $("new-chat").addEventListener("click", newChat);
  $("use-tab").addEventListener("click", () => {
    if (state.offerTabId !== null) adopt(state.offerTabId);
  });
  $("history-open").addEventListener("click", openSaved);
  $("clear-history").addEventListener("click", async () => {
    await clearConversations(chrome.storage.local);
    await refreshHistoryList();
    addNotice("Saved conversations cleared.", "info");
  });
  $("inputs-form").addEventListener("submit", insertShortcut);
  $("inputs-cancel").addEventListener("click", () => {
    state.pendingShortcut = null;
    $("inputs-form").hidden = true;
    $("input").focus();
  });

  const input = $("input");
  input.addEventListener("input", () => {
    updateSlash();
  });
  input.addEventListener("keydown", (e) => {
    if (state.slash.open && state.slash.items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const n = state.slash.items.length;
        state.slash.index = (state.slash.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        renderSlash();
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickShortcut(state.slash.items[state.slash.index]);
        return;
      }
    }
    if (state.slash.open && e.key === "Escape") {
      e.preventDefault();
      closeSlash();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });

  chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
    if (windowId !== state.windowId) return;
    if (state.tab && tabId === state.tab.id) {
      $("tab-offer").hidden = true;
      state.offerTabId = null;
      return;
    }
    const t = await describeTab(tabId);
    if (!t) return;
    // Never offer a tab the chat may not use (a browser page, one of
    // Familiar's own pages, another extension's page).
    if (tabRefusal(t)) {
      $("tab-offer").hidden = true;
      state.offerTabId = null;
      return;
    }
    offerTab(t);
  });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (state.tab && tabId === state.tab.id && (info.title || info.url)) {
      state.tab = { id: tabId, title: tab.title || state.tab.title, url: tab.url || state.tab.url };
      renderTab();
    }
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (state.tab && tabId === state.tab.id) {
      state.tab = null;
      state.ctx.tabId = null;
      renderTab();
      addNotice("The attached tab was closed.", "info");
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[LLM_KEY]) {
      state.firstRunNote = "";
      loadLlmConfig().then((c) => {
        state.config = c;
        renderKeyWarning();
        checkEndpoint();
      });
    }
    if (changes[SHORTCUTS_KEY] && state.slash.open) updateSlash();
  });

  renderTab();
  await attachActiveTab();
  refreshHistoryList();
  checkEndpoint();
  input.focus();
}

const params = parseRunParams(location.search);
if (params.headless) startHeadless(params);
else startPanel();
