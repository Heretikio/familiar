// Speech-to-text client for the recorder's narration track.
//
// Pure module: no chrome.* calls, only fetch, FormData and Blob, so the
// offscreen document, the options page and node tests can all load it.
// It talks to any OpenAI-compatible /audio/transcriptions endpoint.

// Fork: the endpoint is configurable, so narration can be transcribed by a
// local OpenAI-compatible server (whisper.cpp server, faster-whisper, ...)
// instead of OpenAI. chrome.storage.local["familiar_transcribe_v1"] holds
// { baseUrl, model, requireKey }. This module runs in the offscreen document,
// which has no chrome.storage: the document asks the worker for the config
// (shortcuts:transcribe_config) and hands it over with setTranscribeConfig().
export const TRANSCRIBE_KEY = "familiar_transcribe_v1";
export const DEFAULT_TRANSCRIBE = Object.freeze({
  baseUrl: "https://api.openai.com/v1",
  model: "whisper-1",
  requireKey: true
});

function httpUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

/** Pure. Problems with a config the options page is about to save. */
export function validateTranscribeConfig(cfg) {
  const problems = [];
  if (!cfg || typeof cfg !== "object") return ["The settings must be an object."];
  if (!httpUrl(cfg.baseUrl)) problems.push("The base URL must start with http:// or https:// and hold no user name or password.");
  if (typeof cfg.model !== "string" || !cfg.model.trim() || cfg.model.length > 200) problems.push("The model name is required.");
  if (typeof cfg.requireKey !== "boolean") problems.push("requireKey must be true or false.");
  return problems;
}

/** Pure. Stored value -> a usable config; bad or missing parts fall back to the defaults. */
export function normalizeTranscribeConfig(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const baseUrl = httpUrl(r.baseUrl) ? String(r.baseUrl).trim().replace(/\/+$/, "") : DEFAULT_TRANSCRIBE.baseUrl;
  // Unless set either way, a key is required by OpenAI only: a custom,
  // OpenAI-compatible endpoint (a local server) may need none.
  const openai = (httpUrl(baseUrl) || {}).hostname === "api.openai.com";
  return {
    baseUrl,
    model: typeof r.model === "string" && r.model.trim() ? r.model.trim() : DEFAULT_TRANSCRIBE.model,
    requireKey: r.requireKey === false ? false : r.requireKey === true ? true : openai
  };
}

let currentConfig = normalizeTranscribeConfig(null);

/** Set the config this document uses from now on. Returns the normalized one. */
export function setTranscribeConfig(raw) {
  currentConfig = normalizeTranscribeConfig(raw);
  return { ...currentConfig };
}

export function getTranscribeConfig() {
  return { ...currentConfig };
}

export function transcriptionsUrl(cfg = currentConfig) {
  return `${normalizeTranscribeConfig(cfg).baseUrl}/audio/transcriptions`;
}

function serverName(cfg) {
  const u = httpUrl(cfg.baseUrl);
  return u && u.hostname === "api.openai.com" ? "OpenAI" : "the transcription server";
}

// No key, no header: a local server that needs none must not get "Bearer ".
function authHeaders(apiKey) {
  const k = typeof apiKey === "string" ? apiKey.trim() : "";
  return k ? { Authorization: `Bearer ${k}` } : {};
}

// The endpoint is the owner's choice now, so the request carries nothing it
// does not need (no cookies, no referrer), and a request that holds the key
// refuses redirects: the key must not follow one to another host.
function requestInit(apiKey, body) {
  const headers = authHeaders(apiKey);
  return {
    method: "POST",
    headers,
    body,
    credentials: "omit",
    referrerPolicy: "no-referrer",
    ...(headers.Authorization ? { redirect: "error" } : {})
  };
}

/** Largest audio file the OpenAI endpoint accepts in one request. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// Statuses worth another try: the server was busy, slow or briefly broken.
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504]);
const ATTEMPTS = 3;
const BACKOFF_MS = 1500;

function bodyText(body) {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}

/**
 * Pure. One short clause saying why a speech-to-text request failed, for
 * badge tooltips, trace statuses and tool replies.
 */
export function describeFailure(status, body, cfg = DEFAULT_TRANSCRIBE) {
  const text = bodyText(body);
  const who = serverName(cfg);
  const model = normalizeTranscribeConfig(cfg).model;
  // Out of credit: OpenAI answers insufficient_quota (or a billing code that
  // says the balance is used up), whatever the HTTP status.
  if (/insufficient_quota|credit_balance_exhausted|\bquota\b/i.test(text))
    return `the ${who === "OpenAI" ? "OpenAI account" : "transcription account"} has no credits left`;
  // The model name is unknown here, or this key is not allowed to use it.
  if (/model_not_found|does not have access to model|model\b[^"]{0,80}\bdoes not exist/i.test(text))
    return `this ${who === "OpenAI" ? "OpenAI key" : "server"} cannot use the model ${model}`;
  if (status === 401) return `the ${who === "OpenAI" ? "OpenAI " : "transcription "}API key is invalid`;
  if (status === 429) return `${who === "OpenAI" ? "OpenAI" : "The transcription server"} rate-limited the request`;
  if (status === 413) return "the audio segment was larger than the server accepts";
  if (status >= 500) return `${who === "OpenAI" ? "OpenAI" : "The transcription server"} had a server error (${status})`;
  if (status) return `${who === "OpenAI" ? "OpenAI" : "The transcription server"} returned ${status}`;
  return `the request to ${who} failed`;
}

async function readBody(res) {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

// The probe clip: 0.3 s of silence as a WAV file (PCM, one channel, 16 bits,
// 8000 samples a second). The header layout is fixed by the WAV format.
function probeClip() {
  const sampleRate = 8000;
  const pcmBytes = Math.round(sampleRate * 0.3) * 2;
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const tag = (offset, word) => header.set(Array.from(word, (c) => c.charCodeAt(0)), offset);
  const u32 = (offset, n) => view.setUint32(offset, n, true);
  const u16 = (offset, n) => view.setUint16(offset, n, true);
  tag(0, "RIFF");
  u32(4, 36 + pcmBytes);
  tag(8, "WAVE");
  tag(12, "fmt ");
  u32(16, 16); // size of the fmt chunk
  u16(20, 1); // format: PCM
  u16(22, 1); // channels
  u32(24, sampleRate);
  u32(28, sampleRate * 2); // byte rate
  u16(32, 2); // block align
  u16(34, 16); // bits per sample
  tag(36, "data");
  u32(40, pcmBytes);
  return new Blob([header, new Uint8Array(pcmBytes)], { type: "audio/wav" });
}

/**
 * Check that recording can be transcribed before it starts: send a real,
 * tiny transcription. A plain authentication call is not enough, because an
 * account with no credit still authenticates and only fails on real work.
 * Resolves { ok: true } or { ok: false, error }.
 */
export async function validateOpenAiKey(apiKey, config = currentConfig) {
  const cfg = normalizeTranscribeConfig(config);
  const hasKey = typeof apiKey === "string" && !!apiKey.trim();
  if (!hasKey && cfg.requireKey) {
    return { ok: false, error: "No API key provided." };
  }
  const form = new FormData();
  form.append("file", probeClip(), "probe.wav");
  form.append("model", cfg.model);
  form.append("response_format", "json");
  let res;
  try {
    res = await fetch(transcriptionsUrl(cfg), requestInit(apiKey, form));
  } catch (e) {
    return { ok: false, error: `could not reach ${serverName(cfg)} (${e && e.message ? e.message : e})` };
  }
  if (res.status >= 200 && res.status < 300) return { ok: true };
  const body = await readBody(res);
  return { ok: false, error: describeFailure(res.status, body, cfg) };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Transcribe one audio segment. Resolves { text, duration, words, segments }
 * (segment start and end in seconds from the start of this audio). Throws an
 * Error whose message is a short reason.
 */
export async function transcribe(audio, apiKey, { filename = "audio.webm", config = currentConfig } = {}) {
  const cfg = normalizeTranscribeConfig(config);
  const blob = audio instanceof Blob ? audio : new Blob([audio], { type: "audio/webm" });
  if (blob.size > MAX_UPLOAD_BYTES) {
    const mb = (blob.size / (1024 * 1024)).toFixed(1);
    throw new Error(`the audio segment is ${mb} MB, over the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB upload limit`);
  }
  // One request. Resolves { value } on success, otherwise { error, again }
  // where `again` says whether the failure is worth another try.
  const tryOnce = async () => {
    const form = new FormData();
    form.append("model", cfg.model);
    form.append("response_format", "verbose_json");
    for (const grain of ["segment", "word"]) form.append("timestamp_granularities[]", grain);
    form.append("file", blob, filename);
    let res;
    try {
      res = await fetch(transcriptionsUrl(cfg), requestInit(apiKey, form));
    } catch (e) {
      return { again: true, error: new Error(`could not reach ${serverName(cfg)} (${e && e.message ? e.message : e})`) };
    }
    if (res.status < 200 || res.status >= 300) {
      const body = await readBody(res);
      return { again: TRANSIENT.has(res.status), error: new Error(describeFailure(res.status, body, cfg)) };
    }
    let data;
    try {
      data = (await res.json()) || {};
    } catch {
      data = {};
    }
    const list = (v) => (Array.isArray(v) ? v : []);
    return {
      value: {
        text: typeof data.text === "string" ? data.text : "",
        duration: typeof data.duration === "number" ? data.duration : 0,
        words: list(data.words),
        segments: list(data.segments)
      }
    };
  };

  let outcome = null;
  for (let tries = 1; tries <= ATTEMPTS; tries++) {
    outcome = await tryOnce();
    if (outcome.value) return outcome.value;
    if (!outcome.again || tries === ATTEMPTS) break;
    await wait(BACKOFF_MS * tries);
  }
  throw (outcome && outcome.error) || new Error(describeFailure(0, "", cfg));
}
