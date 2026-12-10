// Stretch: a configurable transcription endpoint. fetch is mocked; nothing
// leaves the process.
import path from "node:path";
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { extractFunction, compile, ROOT } from "../_extract.mjs";
import {
  validateOpenAiKey,
  transcribe,
  normalizeTranscribeConfig,
  validateTranscribeConfig,
  setTranscribeConfig,
  getTranscribeConfig,
  transcriptionsUrl,
  describeFailure,
  DEFAULT_TRANSCRIBE,
  TRANSCRIBE_KEY
} from "../../extension/recorder/transcribe.js";
import { plainHttpWarning } from "../../extension/recorder/transcribe-settings.js";
import { install } from "../../extension/familiar/shortcuts/index.js";

const calls = [];
let reply = { status: 200, body: { text: "hello", duration: 1, words: [], segments: [] } };
globalThis.fetch = async (url, init) => {
  calls.push({ url, init, model: init.body.get("model") });
  return {
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    json: async () => reply.body,
    text: async () => JSON.stringify(reply.body)
  };
};

section("config");
ok(JSON.stringify(normalizeTranscribeConfig(undefined)) === JSON.stringify(DEFAULT_TRANSCRIBE), "nothing stored: OpenAI, whisper-1, key required");
const local = normalizeTranscribeConfig({ baseUrl: "http://127.0.0.1:9000/v1/", model: "large-v3", requireKey: false });
ok(local.baseUrl === "http://127.0.0.1:9000/v1" && local.model === "large-v3" && local.requireKey === false, "a local config is kept, trailing slash dropped");
ok(normalizeTranscribeConfig({ baseUrl: "file:///x", model: "", requireKey: "no" }).baseUrl === DEFAULT_TRANSCRIBE.baseUrl, "a bad URL falls back to the default");
ok(normalizeTranscribeConfig({ requireKey: "false" }).requireKey === true, "only a real false turns the key requirement off");
ok(validateTranscribeConfig({ baseUrl: "ftp://x", model: "", requireKey: 1 }).length === 3, "the options page validation catches all three");
ok(validateTranscribeConfig({ baseUrl: "https://user:pw@x.test/v1", model: "m", requireKey: true }).length === 1, "credentials in the URL are refused");
ok(transcriptionsUrl(local) === "http://127.0.0.1:9000/v1/audio/transcriptions", "the endpoint path");

section("the key probe");
calls.length = 0;
let v = await validateOpenAiKey("sk-test");
ok(v.ok && calls[0].url === "https://api.openai.com/v1/audio/transcriptions" && calls[0].init.headers.Authorization === "Bearer sk-test" && calls[0].model === "whisper-1", "default: OpenAI with the key and whisper-1");
calls.length = 0;
v = await validateOpenAiKey("", DEFAULT_TRANSCRIBE);
ok(!v.ok && calls.length === 0, "no key while one is required: refused without a request");
v = await validateOpenAiKey("", local);
ok(v.ok && calls[0].url === "http://127.0.0.1:9000/v1/audio/transcriptions" && !("Authorization" in calls[0].init.headers) && calls[0].model === "large-v3", "a local server with no key: no Authorization header, its model");
ok(calls[0].init.credentials === "omit" && calls[0].init.referrerPolicy === "no-referrer" && !("redirect" in calls[0].init), "no cookies, no referrer; without a key a redirect is followed as before");
calls.length = 0;
await validateOpenAiKey("sk-test", local);
ok(calls[0].init.redirect === "error" && calls[0].init.headers.Authorization === "Bearer sk-test", "a request that holds the key refuses redirects");
reply = { status: 401, body: { error: "bad key" } };
v = await validateOpenAiKey("x", local);
ok(!v.ok && v.error === "the transcription API key is invalid", `errors name the server, not OpenAI (${v.error})`);
ok(describeFailure(401, "") === "the OpenAI API key is invalid", "the OpenAI wording for a bad key");
reply = { status: 200, body: { text: "hello", duration: 1, words: [], segments: [] } };

section("transcription");
calls.length = 0;
const blob = new Blob([new Uint8Array(10)], { type: "audio/webm" });
let out = await transcribe(blob, "", { config: local });
ok(out.text === "hello" && calls[0].url.startsWith("http://127.0.0.1:9000/") && calls[0].model === "large-v3", "transcribe uses the given config");
calls.length = 0;
await transcribe(blob, "sk-test", { config: local });
ok(calls[0].init.redirect === "error" && calls[0].init.credentials === "omit", "transcribe with a key refuses redirects too");
setTranscribeConfig({ baseUrl: "http://localhost:8000/v1", model: "small", requireKey: false });
calls.length = 0;
out = await transcribe(blob, "");
ok(calls[0].url === "http://localhost:8000/v1/audio/transcriptions" && calls[0].model === "small" && getTranscribeConfig().model === "small", "setTranscribeConfig changes what this document uses");
setTranscribeConfig(null);

section("plain-http warning");
ok(plainHttpWarning("http://10.0.0.42:9000/v1", true) === "The API key is sent unencrypted to 10.0.0.42.", "a key over http to another machine is warned about");
ok(plainHttpWarning("http://127.0.0.1:9000/v1", true) === "" && plainHttpWarning("http://localhost/v1", true) === "", "loopback is fine");
ok(plainHttpWarning("http://10.0.0.42/v1", false) === "" && plainHttpWarning("https://x.test/v1", true) === "", "no key, or https: no warning");

section("the worker answers the offscreen document");
const w = makeWorld({ local: { [TRANSCRIBE_KEY]: { baseUrl: "http://127.0.0.1:9000/v1", model: "large-v3", requireKey: false } } });
install(w.familiar);
w.finalize();
const ask = (sender) =>
  new Promise((resolve) => {
    const r = w.chrome._events.runtimeMessage._emit({ familiar: "shortcuts:transcribe_config" }, sender, resolve);
    if (!r.some((x) => x === true)) resolve("(not handled)");
  });
const fromOffscreen = await ask({ id: w.chrome.runtime.id, url: "chrome-extension://familiar-test-extension-id/recorder/offscreen.html" });
ok(fromOffscreen.ok && fromOffscreen.config.model === "large-v3" && fromOffscreen.config.requireKey === false, "the offscreen document gets the stored config");
ok((await ask({ id: w.chrome.runtime.id, url: "https://evil.test/" })) === "(not handled)", "a web page does not");

section("offscreen.js refreshes the config before using it");
let applied = null;
const refresh = compile(extractFunction("refreshTranscribeConfig", path.join(ROOT, "extension/recorder/offscreen.js")), {
  chrome: { runtime: { sendMessage: async (m) => (m.familiar === "shortcuts:transcribe_config" ? { ok: true, config: { model: "m2" } } : null) } },
  setTranscribeConfig: (c) => (applied = c)
}, "refreshTranscribeConfig");
await refresh();
ok(applied && applied.model === "m2", "it asks the worker and applies the answer");
const refreshDown = compile(extractFunction("refreshTranscribeConfig", path.join(ROOT, "extension/recorder/offscreen.js")), {
  chrome: { runtime: { sendMessage: async () => { throw new Error("no receiver"); } } },
  setTranscribeConfig: () => { throw new Error("must not be called"); }
}, "refreshTranscribeConfig");
await refreshDown();
ok(true, "no answer leaves the defaults and does not throw");

section("offscreen.js takes the config the probe carries");
let fromProbe = "untouched";
const applyProbe = compile(extractFunction("applyProbeConfig", path.join(ROOT, "extension/recorder/offscreen.js")), { setTranscribeConfig: (c) => (fromProbe = c) }, "applyProbeConfig");
applyProbe({ cmd: "probe_key", apiKey: "" });
applyProbe({ cmd: "probe_key", transcribe: null });
applyProbe({ cmd: "event", transcribe: { model: "nope" } });
ok(fromProbe === "untouched", "no config in the probe, or another command: nothing changes");
applyProbe({ cmd: "probe_key", transcribe: { baseUrl: "http://127.0.0.1:9000/v1", model: "m3", requireKey: false } });
ok(fromProbe && fromProbe.model === "m3", "a config in the probe is applied");

section("background.js checkTranscribeKey honours requireKey");
const sent = [];
const makeValidate = (stored) =>
  compile(extractFunction("checkTranscribeKey"), {
    chrome: {
      storage: { local: { get: async () => stored } },
      runtime: { sendMessage: async (m) => (sent.push(m), { ok: true }) }
    },
    ensureOffscreen: async () => {},
    normalizeTranscribeConfig
  }, "checkTranscribeKey");
let r = await makeValidate({})("");
ok(!r.ok && /no transcription key is set/.test(r.error) && sent.length === 0, "no config (OpenAI) and no key: transcription is not available");
r = await makeValidate({ [TRANSCRIBE_KEY]: { requireKey: false } })("");
ok(r.ok && sent.length === 1 && sent[0].cmd === "probe_key" && sent[0].apiKey === "", "requireKey false: no key needed, the endpoint is still probed");
ok(sent[0].transcribe && sent[0].transcribe.requireKey === false, "and the probe carries the stored config to the offscreen document");
r = await makeValidate({ [TRANSCRIBE_KEY]: { requireKey: true } })("");
ok(!r.ok, "requireKey true: still refused");
sent.length = 0;
r = await makeValidate({ [TRANSCRIBE_KEY]: { baseUrl: "http://127.0.0.1:8789/v1", model: "whisper" } })("");
ok(r.ok && sent.length === 1, "a custom endpoint with requireKey unset needs no key (a local server may need none)");

section("requireKey defaults by endpoint");
ok(normalizeTranscribeConfig({}).requireKey === true, "OpenAI (the default endpoint): a key is required");
ok(normalizeTranscribeConfig({ baseUrl: "http://127.0.0.1:8789/v1" }).requireKey === false, "a custom endpoint: not required unless set");
ok(normalizeTranscribeConfig({ baseUrl: "http://127.0.0.1:8789/v1", requireKey: true }).requireKey === true, "an explicit true is kept");
ok(normalizeTranscribeConfig({ baseUrl: "https://api.openai.com/v1", requireKey: false }).requireKey === false, "an explicit false is kept");

done();
