// Get started: one row per thing Familiar needs, each green or with one button
// that fixes it. Opened on first install and from the settings overview.
// Extension pages may not use inline scripts, hence this module.

import { mountNav, askWorker } from "./common.js";
import { loadLlmConfig, saveLlmConfig, normalizeLlmConfig } from "../sidepanel/llm-config.js";
import { createLlmClient } from "../sidepanel/llm-client.js";
import { TRANSCRIBE_KEY, normalizeTranscribeConfig } from "../recorder/transcribe.js";
import { exportPayload, exportFileName, importPlan, REOPEN_KEY } from "./transfer.js";

// Ports of common local OpenAI-compatible servers. Ollama (11434) and LM
// Studio (1234) are documented defaults; the rest are common defaults to
// verify: 8080 (llama.cpp, LocalAI),
// 8000 (vLLM), 1337 (Jan), 5001 (KoboldCpp), 5000 (text-generation-webui).
export const CHAT_PORTS = [11434, 1234, 8080, 8000, 1337, 5001, 5000];
// Speech-to-text servers: 8000 (faster-whisper-server, speaches), 9000
// (whisper-asr-webservice), 8080 (whisper.cpp server).
export const STT_PORTS = [8000, 9000, 8080];
export const PROBE_MS = 700;
const NOTIFY_SEEN_KEY = "familiar_notify_seen";
const NOTIFY_FAILED_KEY = "familiar_notify_failed";
const STT_SKIPPED_KEY = "familiar_stt_skipped";
// The speech key the recorder sends (saved on the Recorder settings page).
const STT_API_KEY = "openai_api_key";
const SETUP_COMMAND = "./familiar setup";

// ---- pure helpers -------------------------------------------------------------

const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":");
const isLocalName = (h) => h === "localhost" || h.endsWith(".localhost");

/**
 * Turn what a person typed into a base URL: "speech.example.com" becomes
 * "https://speech.example.com/v1", "10.0.0.50:9000" becomes
 * "http://10.0.0.50:9000/v1". A name without a port gets https; an IP
 * address, localhost or an explicit port gets http. A path is kept; no path
 * means /v1. Returns null for something that is not an http(s) address.
 */
export function normalizeAddress(raw) {
  let text = String(raw || "").trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const hostPort = text.split("/")[0];
    const host = hostPort.replace(/:\d+$/, "");
    const plain = isIp(host) || isLocalName(host) || /:\d+$/.test(hostPort);
    text = `${plain ? "http" : "https"}://${text}`;
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname) return null;
  const path = url.pathname.replace(/\/+$/, "") || "/v1";
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * The base URLs to probe, kept short: the addresses used before exactly as
 * saved, this computer on the given ports, then each host used before (an IP
 * address on the given ports, a name over https on its default port).
 */
export function probeUrls(usedBefore, ports) {
  const out = [];
  const add = (u) => {
    if (u && !out.includes(u)) out.push(u);
  };
  const used = (usedBefore || []).map(normalizeAddress).filter(Boolean);
  for (const u of used) add(u);
  for (const host of ["localhost", "127.0.0.1"]) for (const port of ports) add(`http://${host}:${port}/v1`);
  for (const u of used) {
    const host = new URL(u).hostname;
    if (isLocalName(host) || host === "127.0.0.1") continue;
    if (isIp(host)) for (const port of ports) add(`http://${host}:${port}/v1`);
    else add(`https://${host}/v1`);
  }
  return out;
}

/** The host names in a probe list, for a one-line summary. */
export function probedHosts(urls) {
  const out = [];
  for (const u of urls) {
    try {
      const h = new URL(u).hostname;
      if (!out.includes(h)) out.push(h);
    } catch {}
  }
  return out.join(", ");
}

/**
 * GET <baseUrl>/models on every base URL at once, each cut off after ms.
 * Resolves to [{ baseUrl, models }] for the ones that answered with a model
 * list, in the order given. apiKey, when given, is sent as a bearer token
 * (only to addresses the person saved or typed, never to a probe list), and
 * then a redirect is refused, so the key goes nowhere else.
 */
export async function findServers(fetchFn, baseUrls, ms = PROBE_MS, apiKey = "") {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  const answers = await Promise.all(
    baseUrls.map(async (baseUrl) => {
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      const timer = setTimeout(() => ctrl && ctrl.abort(), ms);
      try {
        const init = { credentials: "omit", cache: "no-store", signal: ctrl ? ctrl.signal : undefined };
        if (key) Object.assign(init, { headers: { Authorization: `Bearer ${key}` }, redirect: "error" });
        const res = await fetchFn(`${baseUrl}/models`, init);
        if (!res || !res.ok) return null;
        const json = await res.json();
        const models = Array.isArray(json && json.data) ? json.data.map((m) => m && m.id).filter(Boolean) : [];
        return models.length ? { baseUrl, models } : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    })
  );
  return answers.filter(Boolean);
}

/** The model to use for speech to text from a /models list. */
export function sttModel(models, { strict = false } = {}) {
  const list = Array.isArray(models) ? models : [];
  // While probing, only a server listing a speech model counts (a chat server
  // on the same host must not be taken for one); an address the person typed
  // is taken at its word.
  return list.find((m) => /whisper|stt|transcri|speech/i.test(m)) || (strict ? null : list[0]) || null;
}

/** "N of M ready": optional rows count only when they are green. */
export function readyLine(states) {
  const required = states.filter((s) => !s.optional);
  const ready = required.filter((s) => s.state === "ok").length;
  return `${ready} of ${required.length} ready${ready === required.length ? ": you are set" : ""}.`;
}

// ---- the page --------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const states = new Map(); // row id -> { state, optional }

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "text") node.textContent = v;
    else if (k === "className") node.className = v;
    else if (k === "onClick") node.addEventListener("click", v);
    else node.setAttribute(k, v);
  }
  for (const kid of kids) if (kid) node.appendChild(kid);
  return node;
}

function rowNode(id) {
  let row = $(`row-${id}`);
  if (!row) {
    row = el("div", { className: "gs-row", id: `row-${id}` });
    $("rows").appendChild(row);
  }
  return row;
}

/**
 * Show one row: state "ok" (green), "todo" (one fix button), "optional"
 * (grey, does not count) or "checking". buttons: [{ label, onClick }].
 */
export function showRow(id, { title, why, state, detail = "", buttons = [], optional = false, extra = null }) {
  const row = rowNode(id);
  row.setAttribute("data-state", state);
  while (row.firstChild) row.removeChild(row.firstChild);
  row.appendChild(el("div", { className: "gs-dot" }));
  row.appendChild(el("div", {}, el("div", { className: "gs-title", text: title }), el("div", { className: "gs-why", text: why }), detail ? el("div", { className: "gs-detail", text: detail }) : null));
  const actions = el("div", { className: "gs-actions" });
  for (const b of state === "ok" ? [] : buttons) actions.appendChild(el("button", { type: "button", className: b.secondary ? "sec" : "", text: b.label, onClick: b.onClick }));
  row.appendChild(actions);
  if (extra) row.appendChild(el("div", { className: "gs-extra" }, extra));
  states.set(id, { state, optional });
  $("summary").textContent = readyLine(Array.from(states.values()));
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** "Enter an address" + Test, under an endpoint row. onTest gets the typed text. */
function addressForm(id, current, onTest) {
  const input = el("input", { type: "text", id: `${id}-address`, placeholder: "e.g. https://my-server.lan/v1 or 10.0.0.50:8000", "aria-label": "Server address" });
  input.value = current || "";
  const test = el("button", { type: "button", className: "sec", text: "Test", onClick: () => onTest(input.value) });
  return el("div", { className: "row" }, el("label", { for: `${id}-address`, text: "Enter an address " }), input, test);
}

// --- rows ----------------------------------------------------------------------------

async function checkHost() {
  const s = await askWorker({ familiar: "sessions:setup_status" });
  const connected = !!(s && s.connected);
  showRow("host", {
    title: "Native host",
    why: "Connects this browser to the agents on this computer.",
    state: connected ? "ok" : "todo",
    detail: connected ? "Connected." : `Not connected. Run ${SETUP_COMMAND} in the Familiar folder, then reload this page.`,
    buttons: [{ label: "Copy setup command", onClick: async () => (await copy(SETUP_COMMAND)) && checkHost() }]
  });
  const clients = (s && s.mcpClients) || 0;
  showRow("mcp", {
    title: "Agent connection",
    why: "A coding agent (Claude Code, pi, ...) uses Familiar through its MCP server.",
    state: clients > 0 ? "ok" : "todo",
    detail:
      clients > 0
        ? `${clients} agent connection(s) right now.`
        : `No agent is connected right now: this turns green while a Claude Code or pi session that uses Familiar is running. ${SETUP_COMMAND} registers Familiar with them; if one is running and this stays red, run ./familiar doctor: it lists the registered agents and checks that Familiar's MCP server starts.`,
    buttons: [{ label: "Copy setup command", onClick: () => copy(SETUP_COMMAND) }]
  });
  const build = s && s.build;
  const stale = !!(build && build.stale === true);
  showRow("version", {
    title: "Version",
    why: "The code running in the browser is the code on disk.",
    state: stale ? "todo" : "ok",
    detail: build ? (stale ? `Running build ${build.build}, files are ${build.onDisk}: reload to use the new files.` : `Build ${build.build}.`) : "",
    buttons: [{ label: "Reload extension", onClick: () => chrome.runtime.reload() }]
  });
}

async function checkChat(message = "") {
  const cfg = await loadLlmConfig();
  showRow("chat", { title: "Chat model", why: "The side panel chat talks to an OpenAI-compatible server.", state: "checking", detail: "Checking..." });
  const r = await createLlmClient({ fetch: (...a) => fetch(...a), config: { ...cfg, requestTimeoutS: 5 } }).listModels();
  const okNow = !r.error && r.models.includes(cfg.model);
  const findBtn = { label: "Find my server", onClick: () => findChat() };
  showRow("chat", {
    title: "Chat model",
    why: "The side panel chat talks to an OpenAI-compatible server.",
    state: okNow ? "ok" : "todo",
    detail: message || (okNow ? `${cfg.model} at ${cfg.baseUrl}.` : r.error ? r.error.message : `${cfg.baseUrl} answers, but does not list ${cfg.model}.`),
    buttons: [findBtn, { label: "Chat model settings", secondary: true, onClick: () => (location.href = "llm.html") }],
    extra: addressForm("chat", cfg.baseUrl, (typed) => testChatAddress(typed))
  });
}

/** The address a person typed for the chat model: tested, saved on success. */
export async function testChatAddress(typed) {
  const baseUrl = normalizeAddress(typed);
  if (!baseUrl) return checkChat(`"${String(typed || "").trim()}" is not a server address. Enter something like https://my-server.lan/v1.`);
  return useChat({ baseUrl, models: [] });
}

async function findChat() {
  const cfg = await loadLlmConfig();
  showRow("chat", { title: "Chat model", why: "Looking for servers on this computer and the hosts you used before...", state: "checking" });
  const urls = probeUrls([cfg.baseUrl], CHAT_PORTS);
  const found = await findServers((...a) => fetch(...a), urls);
  if (!found.length) return checkChat(`No server answered at ${probedHosts(urls)}. Enter its address below.`);
  const list = el("ul");
  for (const f of found) {
    list.appendChild(
      el("li", {}, el("span", { text: `${f.baseUrl}: ${f.models.length} model(s) ` }), el("button", { type: "button", className: "sec", text: "Use", onClick: () => useChat(f) }))
    );
  }
  showRow("chat", { title: "Chat model", why: "Pick the server to use. It is tested, then saved.", state: "todo", extra: el("div", {}, list, addressForm("chat", cfg.baseUrl, (typed) => testChatAddress(typed))) });
}

/** Test, and save on success only (no Save button to forget). */
export async function useChat(found) {
  const cfg = await loadLlmConfig();
  const next = normalizeLlmConfig({ ...cfg, baseUrl: found.baseUrl });
  const r = await createLlmClient({ fetch: (...a) => fetch(...a), config: { ...next, requestTimeoutS: 10 } }).listModels();
  if (r.error) return checkChat(`Not saved: ${found.baseUrl}: ${r.error.message}`);
  const models = r.models && r.models.length ? r.models : found.models || [];
  if (!models.length) return checkChat(`Not saved: ${found.baseUrl} answers but lists no models.`);
  const model = models.includes(cfg.model) ? cfg.model : models[0];
  await saveLlmConfig({ baseUrl: next.baseUrl, model });
  return checkChat(`Saved: ${model} at ${next.baseUrl}.`);
}

async function checkSites() {
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ origins: ["<all_urls>"] });
  } catch {}
  showRow("sites", {
    title: "Site access",
    why: "Familiar reads and acts on the pages you send it to.",
    state: granted ? "ok" : "todo",
    buttons: [{ label: "Grant", onClick: async () => { try { await chrome.permissions.request({ origins: ["<all_urls>"] }); } catch {} checkSites(); } }]
  });
}

async function checkMic(message = "") {
  let state = "prompt";
  try {
    state = (await navigator.permissions.query({ name: "microphone" })).state;
  } catch {}
  showRow("mic", {
    title: "Microphone",
    why: "Records your narration with a demonstration. Optional: recording works without it.",
    state: state === "granted" ? "ok" : "optional",
    optional: true,
    detail: message || (state === "denied" ? "Chrome blocked the microphone for Familiar: allow it in Familiar's site settings." : ""),
    buttons: [{ label: "Allow microphone", onClick: () => allowMic() }]
  });
}

async function allowMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of stream.getTracks()) t.stop();
    return checkMic("Allowed.");
  } catch (e) {
    return checkMic(e && e.name === "NotFoundError" ? "No microphone found." : "Not allowed. If macOS blocks Chrome's microphone, allow it in System Settings, Privacy & Security, Microphone.");
  }
}

/** The saved speech key, or "". */
async function sttKey() {
  const got = await chrome.storage.local.get(STT_API_KEY);
  return got && typeof got[STT_API_KEY] === "string" ? got[STT_API_KEY].trim() : "";
}

async function checkStt(message = "") {
  const got = await chrome.storage.local.get([TRANSCRIBE_KEY, STT_SKIPPED_KEY]);
  const stored = got[TRANSCRIBE_KEY];
  const skipped = got[STT_SKIPPED_KEY] === true;
  const key = await sttKey();
  let reachable = false;
  if (stored) {
    const cfg = normalizeTranscribeConfig(stored);
    // The saved key goes along, as the recorder sends it: a gateway that
    // wants one answers 401 without it.
    reachable = /api\.openai\.com/.test(cfg.baseUrl) || (await findServers((...a) => fetch(...a), [cfg.baseUrl], 3000, key)).length > 0;
  }
  const silent = stored
    ? `${normalizeTranscribeConfig(stored).baseUrl} does not answer${key ? " (the saved speech key was sent)" : ". If it needs an API key, save the key on the Recorder settings page first"}.`
    : "Not set.";
  showRow("stt", {
    title: "Speech to text",
    why: "Turns recorded narration into text. Optional: recordings keep the sound either way.",
    state: reachable ? "ok" : "optional",
    optional: true,
    detail: message || (skipped ? "Not used." : silent),
    buttons: [
      { label: "Find a speech server", onClick: () => findStt() },
      { label: "Not now", secondary: true, onClick: async () => { await chrome.storage.local.set({ [STT_SKIPPED_KEY]: true }); checkStt("Not used: recordings keep the sound without a transcript."); } }
    ],
    extra: addressForm("stt", stored ? normalizeTranscribeConfig(stored).baseUrl : "", (typed) => testSttAddress(typed))
  });
}

/**
 * The address a person typed for speech to text: tested, saved on success.
 * Tried without a key first, then with the saved speech key.
 */
export async function testSttAddress(typed) {
  const baseUrl = normalizeAddress(typed);
  if (!baseUrl) return checkStt(`"${String(typed || "").trim()}" is not a server address. Enter something like https://my-server.lan/v1, or skip: this is optional.`);
  const speech = (list) => list.filter((f) => sttModel(f.models));
  let found = speech(await findServers((...a) => fetch(...a), [baseUrl], 5000));
  if (found.length) return useStt(found[0]);
  const key = await sttKey();
  if (key) {
    found = speech(await findServers((...a) => fetch(...a), [baseUrl], 5000, key));
    if (found.length) return useStt(found[0], { keyed: true });
  }
  return checkStt(`${baseUrl} did not answer with a model list (GET ${baseUrl}/models${key ? ", with and without the saved speech key" : ""}). Check the address${key ? "" : ", save its API key on the Recorder settings page if it needs one"}, or skip: this is optional.`);
}

async function findStt() {
  const chat = await loadLlmConfig();
  const got = await chrome.storage.local.get(TRANSCRIBE_KEY);
  const urls = probeUrls([got[TRANSCRIBE_KEY] && got[TRANSCRIBE_KEY].baseUrl, chat.baseUrl], STT_PORTS);
  const found = (await findServers((...a) => fetch(...a), urls)).filter((f) => sttModel(f.models, { strict: true }));
  if (!found.length) return checkStt(`No speech server answered at ${probedHosts(urls)}. Enter its address below, or skip: this is optional.`);
  return useStt(found[0]);
}

/**
 * Save an OpenAI-compatible speech endpoint that just answered: keyless, or
 * (keyed) one that answered only with the saved speech key.
 */
export async function useStt(found, { keyed = false } = {}) {
  const model = sttModel(found.models);
  await chrome.storage.local.set({ [TRANSCRIBE_KEY]: { baseUrl: found.baseUrl, model, requireKey: keyed }, [STT_SKIPPED_KEY]: false });
  return checkStt(`Saved: ${model} at ${found.baseUrl} (${keyed ? "with the saved speech key" : "no key"}).`);
}

async function checkNotify(message = "") {
  let level = "granted";
  try {
    level = await new Promise((resolve) => chrome.notifications.getPermissionLevel((l) => resolve(l)));
  } catch {}
  const got = await chrome.storage.local.get([NOTIFY_SEEN_KEY, NOTIFY_FAILED_KEY]);
  const seen = got[NOTIFY_SEEN_KEY] === true && level === "granted";
  showRow("notify", {
    title: "Notifications",
    why: "Tells you when a scheduled shortcut finishes. Optional: results always show on the Shortcuts page.",
    state: seen ? "ok" : "optional",
    optional: true,
    detail: message || (level === "denied" ? "Chrome's notifications are off for Familiar." : got[NOTIFY_FAILED_KEY] ? "A notification could not be shown." : "Send a test to check that macOS shows them."),
    buttons: [
      { label: "Send test", onClick: () => sendTest() },
      { label: "I saw it", secondary: true, onClick: async () => { await chrome.storage.local.set({ [NOTIFY_SEEN_KEY]: true }); await chrome.storage.local.remove(NOTIFY_FAILED_KEY); checkNotify(); } },
      {
        label: "I did not see it",
        secondary: true,
        onClick: async () => {
          await chrome.storage.local.set({ [NOTIFY_SEEN_KEY]: false, [NOTIFY_FAILED_KEY]: { at: Date.now(), error: "not seen" } });
          checkNotify("macOS is hiding them: in System Settings, Notifications, find Google Chrome, turn on Allow notifications, and check Focus.");
        }
      }
    ]
  });
}

async function sendTest() {
  try {
    await chrome.notifications.create(`familiar-test-${Date.now()}`, { type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title: "Familiar test", message: "If you can read this, notifications work." });
    return checkNotify("Sent. Did a notification appear?");
  } catch (e) {
    await chrome.storage.local.set({ [NOTIFY_FAILED_KEY]: { at: Date.now(), error: String((e && e.message) || e) } });
    return checkNotify("Chrome could not show it.");
  }
}

async function checkShortcut() {
  let key = "";
  try {
    const all = await chrome.commands.getAll();
    const c = (all || []).find((x) => x.name === "open-side-panel");
    key = (c && c.shortcut) || "";
  } catch {}
  showRow("shortcut", {
    title: "Keyboard shortcut",
    why: "Opens the chat panel from the keyboard (a click on the toolbar icon works too).",
    state: key ? "ok" : "optional",
    optional: true,
    detail: key ? `${key}` : "No key set.",
    buttons: [{ label: "Open shortcut settings", onClick: () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }) }]
  });
}

// --- moving settings ------------------------------------------------------------------

function transferStatus(message, kind = "") {
  const el = $("transferStatus");
  if (!el) return;
  el.textContent = message;
  el.className = `status ${kind}`.trim();
}

/** Export settings: every setting to one JSON file in the downloads folder. */
export async function exportSettings({ now = Date.now() } = {}) {
  const all = await chrome.storage.local.get(null);
  const payload = exportPayload(all, { now, from: chrome.runtime.id || "" });
  const name = exportFileName(now);
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2) + "\n"], { type: "application/json" }));
  const a = el("a", { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  transferStatus(`Saved ${Object.keys(payload.settings).length} settings to ${name} in your downloads. It contains your API keys: keep it private.`, "ok");
  return payload;
}

/** The confirm() of the page, or a refusal where there is none (nothing to show the review in). */
function pageConfirm(message) {
  return typeof globalThis.confirm === "function" ? globalThis.confirm(message) : false;
}

/**
 * Import settings from a file's text. On success Familiar reloads itself so
 * every part starts from the imported values, and the new worker opens this
 * page again (REOPEN_KEY). When the file changes what Familiar may do (see
 * transfer.js securityReview), the person confirms the list first; declined,
 * nothing is written. reload and confirm are injectable for tests.
 */
export async function importSettings(text, { reload = () => chrome.runtime.reload(), delayMs = 1500, confirm = pageConfirm } = {}) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(text || ""));
  } catch {
    transferStatus("Not imported: this file is not JSON. Pick the file Export settings saved.", "err");
    return { error: "not json" };
  }
  const plan = importPlan(await chrome.storage.local.get(null), parsed);
  if (plan.error) {
    transferStatus(`Not imported: ${plan.error}`, "err");
    return plan;
  }
  if (plan.review && plan.review.length) {
    const asked =
      "This settings file changes what Familiar may do. Import it only if you made it yourself or trust where it came from:\n\n" +
      plan.review.map((l) => `- ${l}`).join("\n") +
      (plan.notes && plan.notes.length ? `\n\n${plan.notes.join("\n")}` : "") +
      "\n\nImport these settings?";
    if (!(await confirm(asked))) {
      transferStatus("Not imported: you did not confirm the changes the file makes. Nothing was changed.", "err");
      return { ...plan, declined: true };
    }
  }
  await chrome.storage.local.set({ ...plan.set, [REOPEN_KEY]: Date.now() });
  const told = plan.notes && plan.notes.length ? ` ${plan.notes.join(" ")}` : "";
  transferStatus(`Imported ${plan.count} settings. Familiar restarts to use them; this page opens again by itself.${told}`, "ok");
  setTimeout(reload, delayMs);
  return plan;
}

function mountTransfer() {
  const exp = $("exportSettings");
  const imp = $("importSettings");
  const file = $("importFile");
  if (!exp || !imp || !file) return;
  exp.addEventListener("click", () => exportSettings().catch((e) => transferStatus(`Export failed: ${(e && e.message) || e}`, "err")));
  imp.addEventListener("click", () => file.click());
  file.addEventListener("change", async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    file.value = "";
    try {
      await importSettings(await f.text());
    } catch (e) {
      transferStatus(`Import failed: ${(e && e.message) || e}`, "err");
    }
  });
}

export async function checkAll() {
  await Promise.all([checkHost(), checkChat(), checkSites(), checkMic(), checkStt(), checkNotify(), checkShortcut()]);
}

if (typeof document !== "undefined" && document.getElementById && document.getElementById("rows")) {
  mountNav("get-started.html");
  mountTransfer();
  checkAll();
}
