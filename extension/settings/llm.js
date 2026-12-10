// Settings page for the side panel's model (chrome.storage.local["familiar_llm_v1"]).
//
// The key field is never filled with the saved key: it shows only whether a
// key is set. Text from the server (model ids, errors) is shown with
// textContent only.

import { mountNav, setStatus } from "./common.js";
import {
  DEFAULT_LLM_CONFIG,
  loadLlmConfig,
  saveLlmConfig,
  normalizeLlmConfig,
  validateBaseUrl,
  keyWarning,
  LLM_KEY
} from "../sidepanel/llm-config.js";
import { createLlmClient } from "../sidepanel/llm-client.js";
import { clearConversations } from "../sidepanel/store.js";

mountNav("llm.html");

const $ = (id) => document.getElementById(id);
const NUMBERS = ["temperature", "maxTokens", "contextTokens", "maxSteps", "requestTimeoutS"];
const BOOLS = ["vision", "allowJavascript", "saveHistory"];

let current = { ...DEFAULT_LLM_CONFIG };
let windowId = null;

function fill(cfg) {
  $("baseUrl").value = cfg.baseUrl;
  $("model").value = cfg.model;
  $("apiKey").value = "";
  for (const k of NUMBERS) $(k).value = String(cfg[k]);
  syncSteps();
  for (const k of BOOLS) $(k).checked = cfg[k] === true;
  $("toolMode").value = cfg.toolMode;
  $("systemPromptExtra").value = cfg.systemPromptExtra || "";
  $("key-state").textContent = cfg.apiKey ? "set" : "not set";
  $("remove-key").disabled = !cfg.apiKey;
  renderWarning();
  renderUnsaved();
}

/** The form's values; apiKey only when a new one was typed. */
function readForm() {
  const out = {
    baseUrl: $("baseUrl").value.trim(),
    model: $("model").value.trim(),
    toolMode: $("toolMode").value,
    systemPromptExtra: $("systemPromptExtra").value
  };
  for (const k of NUMBERS) out[k] = $(k).value;
  for (const k of BOOLS) out[k] = $(k).checked;
  const typed = $("apiKey").value.trim();
  if (typed) out.apiKey = typed;
  return out;
}

/** Does the form hold anything the saved config does not (a typed key counts)? */
function unsavedChanges() {
  const form = readForm();
  if (form.apiKey) return true;
  const merged = normalizeLlmConfig({ ...current, ...form });
  return Object.keys(DEFAULT_LLM_CONFIG).some((k) => k !== "apiKey" && JSON.stringify(merged[k]) !== JSON.stringify(current[k]));
}

/** Show or hide the "Unsaved changes" notes next to Test connection and Save. */
const UNSAVED_NOTE = "Unsaved changes: press Save to use them in the chat.";
function renderUnsaved() {
  const dirty = unsavedChanges();
  for (const id of ["unsaved", "unsaved-top"]) {
    $(id).textContent = dirty ? UNSAVED_NOTE : "";
    $(id).hidden = !dirty;
  }
  return dirty;
}

/** "no limit" at 0, and the number next to the slider. */
function syncSteps() {
  const n = Number($("maxSteps").value);
  $("maxSteps-out").textContent = n === 0 ? "no limit" : `${n} tool call${n === 1 ? "" : "s"} per message`;
}

let stepsSaveTimer = null;

/** A slider reads as live, so it saves itself when the drag ends. */
function scheduleStepsSave() {
  syncSteps();
  renderUnsaved();
  clearTimeout(stepsSaveTimer);
  stepsSaveTimer = setTimeout(async () => {
    const r = await saveLlmConfig({ maxSteps: Number($("maxSteps").value) });
    if (!r.ok) {
      setStatus($("save-status"), r.error, "err");
      return;
    }
    current = r.config;
    syncSteps();
    renderUnsaved();
    setStatus($("save-status"), current.maxSteps === 0 ? "Saved: no step limit." : `Saved: ${current.maxSteps} steps per message.`, "ok");
  }, 250);
}

function renderWarning() {
  const typed = $("apiKey").value.trim();
  const w = keyWarning({ baseUrl: $("baseUrl").value.trim(), apiKey: typed || current.apiKey });
  $("key-warning").textContent = w || "";
  $("key-warning").hidden = !w;
}

async function save(e) {
  if (e) e.preventDefault();
  const form = readForm();
  const v = validateBaseUrl(form.baseUrl);
  if (!v.ok) {
    setStatus($("save-status"), v.error, "err");
    $("baseUrl").focus();
    return;
  }
  const r = await saveLlmConfig(form);
  if (!r.ok) {
    setStatus($("save-status"), r.error, "err");
    return;
  }
  current = r.config;
  fill(current);
  setStatus($("save-status"), "Saved.", "ok");
}

async function removeKey() {
  const r = await saveLlmConfig({ apiKey: "" });
  if (r.ok) {
    current = r.config;
    $("key-state").textContent = "not set";
    $("remove-key").disabled = true;
    $("apiKey").value = "";
    renderWarning();
    setStatus($("save-status"), "Key removed.", "ok");
  }
}

async function reset() {
  // Every setting back to its default. The key stays: remove it with its own button.
  const r = await saveLlmConfig({ ...DEFAULT_LLM_CONFIG, apiKey: current.apiKey });
  if (r.ok) {
    current = r.config;
    fill(current);
    setStatus($("save-status"), "Defaults restored (the key was kept).", "ok");
  }
}

async function testConnection() {
  const form = readForm();
  const v = validateBaseUrl(form.baseUrl);
  const list = $("test-models");
  while (list.firstChild) list.removeChild(list.firstChild);
  if (!v.ok) {
    setStatus($("test-status"), v.error, "err");
    return;
  }
  const cfg = normalizeLlmConfig({ ...current, ...form, apiKey: form.apiKey || current.apiKey, requestTimeoutS: 10 });
  setStatus($("test-status"), `Asking ${cfg.baseUrl}/models...`, "");
  $("test").disabled = true;
  try {
    const keyLabel = form.apiKey ? "the key you typed" : "the saved key";
    const r = await createLlmClient({ fetch: (...a) => fetch(...a), config: cfg, keyLabel }).listModels();
    if (r.error) {
      const refused = r.error.code === "llm_http_401" || r.error.code === "llm_http_403";
      // Without a key the request went out with none (and with credentials
      // omitted, so the browser asks for nothing): say what is missing.
      if (refused && !cfg.apiKey) setStatus($("test-status"), "Needs a key: the endpoint answered that it wants one. Enter the key above, press Save, then test again.", "err");
      else setStatus($("test-status"), refused ? r.error.message : `${r.error.code}: ${r.error.message}`, "err");
      return;
    }
    // Tested with the form's values: if they are not saved, the chat still
    // uses the saved ones, so say so.
    const pending = renderUnsaved() ? " (not saved yet: press Save to use this in the chat)" : "";
    setStatus(
      $("test-status"),
      `Reachable${pending}. ${r.models.length} model(s)${r.models.includes(cfg.model) ? `, including ${cfg.model}` : `; ${cfg.model} is not among them`}.`,
      r.models.includes(cfg.model) && !pending ? "ok" : "warn"
    );
    const dl = $("model-list");
    while (dl.firstChild) dl.removeChild(dl.firstChild);
    for (const id of r.models.slice(0, 100)) {
      const li = document.createElement("li");
      li.textContent = id;
      list.appendChild(li);
      const o = document.createElement("option");
      o.value = id;
      dl.appendChild(o);
    }
  } finally {
    $("test").disabled = false;
  }
}

function openPanel() {
  // sidePanel.open must run straight from the click, so the window id is
  // looked up when the page loads, not here.
  if (!chrome.sidePanel || typeof chrome.sidePanel.open !== "function") {
    setStatus($("save-status"), "This browser has no side panel API.", "err");
    return;
  }
  try {
    const p = chrome.sidePanel.open(windowId !== null ? { windowId } : {});
    if (p && typeof p.catch === "function") p.catch((e) => setStatus($("save-status"), `Could not open the side panel: ${e && e.message}`, "err"));
  } catch (e) {
    setStatus($("save-status"), `Could not open the side panel: ${e && e.message}`, "err");
  }
}

async function start() {
  current = await loadLlmConfig();
  fill(current);
  try {
    windowId = (await chrome.windows.getCurrent()).id;
  } catch {}
  $("llm-form").addEventListener("submit", save);
  $("remove-key").addEventListener("click", removeKey);
  $("reset").addEventListener("click", reset);
  $("test").addEventListener("click", testConnection);
  $("open-panel").addEventListener("click", openPanel);
  $("maxSteps").addEventListener("input", scheduleStepsSave);
  $("maxSteps").addEventListener("change", scheduleStepsSave);
  $("clear-history").addEventListener("click", async () => {
    await clearConversations();
    setStatus($("save-status"), "Saved conversations cleared.", "ok");
  });
  $("baseUrl").addEventListener("input", renderWarning);
  $("apiKey").addEventListener("input", renderWarning);
  $("llm-form").addEventListener("input", renderUnsaved);
  $("llm-form").addEventListener("change", renderUnsaved);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[LLM_KEY]) {
      loadLlmConfig().then((c) => {
        current = c;
        $("key-state").textContent = c.apiKey ? "set" : "not set";
        $("remove-key").disabled = !c.apiKey;
        renderWarning();
        renderUnsaved();
      });
    }
  });
}

start();
