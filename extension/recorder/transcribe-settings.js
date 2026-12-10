// Recorder options: the transcription endpoint (familiar_transcribe_v1).
//
// Lets narration be transcribed by a local OpenAI-compatible server instead
// of OpenAI. With "requires a key" off, a recording starts without a key.
// Text is set with textContent only.

import { TRANSCRIBE_KEY, DEFAULT_TRANSCRIBE, normalizeTranscribeConfig, validateTranscribeConfig } from "./transcribe.js";

export async function loadTranscribeConfig() {
  const got = await chrome.storage.local.get(TRANSCRIBE_KEY);
  return normalizeTranscribeConfig(got[TRANSCRIBE_KEY]);
}

function isLoopback(host) {
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Pure. A warning when a key would go unencrypted to another machine, else "". */
export function plainHttpWarning(baseUrl, hasKey) {
  try {
    const u = new URL(baseUrl);
    if (hasKey && u.protocol === "http:" && !isLoopback(u.hostname)) return `The API key is sent unencrypted to ${u.hostname}.`;
  } catch {}
  return "";
}

export function wireTranscribeSettings() {
  const base = document.getElementById("tBase");
  const model = document.getElementById("tModel");
  const requireKey = document.getElementById("tRequireKey");
  const status = document.getElementById("tStatus");
  const warn = document.getElementById("tWarn");
  if (!base || !model || !requireKey) return;

  const say = (text, kind = "") => {
    status.textContent = text;
    status.className = `status ${kind}`.trim();
  };
  const fill = (cfg) => {
    base.value = cfg.baseUrl;
    model.value = cfg.model;
    requireKey.checked = cfg.requireKey;
  };
  async function refreshWarning() {
    const { openai_api_key } = await chrome.storage.local.get("openai_api_key");
    warn.textContent = plainHttpWarning(base.value.trim(), !!openai_api_key);
    warn.hidden = !warn.textContent;
  }

  loadTranscribeConfig().then((cfg) => {
    fill(cfg);
    refreshWarning();
  });
  base.addEventListener("input", refreshWarning);

  document.getElementById("tSave").addEventListener("click", async () => {
    const cfg = { baseUrl: base.value.trim().replace(/\/+$/, ""), model: model.value.trim(), requireKey: requireKey.checked };
    const problems = validateTranscribeConfig(cfg);
    if (problems.length) {
      say(problems.join(" "), "err");
      return;
    }
    await chrome.storage.local.set({ [TRANSCRIBE_KEY]: cfg });
    say("Saved. The next recording uses it.", "ok");
    refreshWarning();
  });
  document.getElementById("tReset").addEventListener("click", async () => {
    await chrome.storage.local.set({ [TRANSCRIBE_KEY]: { ...DEFAULT_TRANSCRIBE } });
    fill({ ...DEFAULT_TRANSCRIBE });
    say("Back to OpenAI.", "ok");
    refreshWarning();
  });
}
