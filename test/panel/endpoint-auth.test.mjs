// Every request Familiar makes to a chat model endpoint (the panel's model
// list and chat, the settings page test, the second opinion, and the
// recorder's transcription endpoint) omits browser credentials, so a 401 with
// WWW-Authenticate: Basic can never raise the browser's login box, and sends
// the saved key as a Bearer token when one is set. A 401 is reported in
// plain words that point at the chat model settings.
import { ok, section, done } from "../_harness.mjs";
import { blockNetwork, fakeFetch, response, completion } from "./_util.mjs";
import { createLlmClient } from "../../extension/sidepanel/llm-client.js";
import { normalizeLlmConfig } from "../../extension/sidepanel/llm-config.js";
import { llmFilterScan } from "../../extension/familiar/permissions/output.js";
import { scanForInjection } from "../../extension/familiar/permissions/flagger.js";
import { transcribe, validateOpenAiKey } from "../../extension/recorder/transcribe.js";

blockNetwork();
const KEY = "sk-endpoint-KEY-9";
const BASE = "http://127.0.0.1:8099/v1";
const challenge = () => response(401, { error: { message: "Missing bearer token", type: "auth" } }, { headers: { get: (h) => (/www-authenticate/i.test(h) ? 'Basic realm="mlx-serve"' : null) } });

section("every request: credentials omitted, the saved key as Bearer");
{
  const f = fakeFetch((req) => (req.url.endsWith("/models") ? response(200, { data: [{ id: "m" }] }) : req.url.includes("chat/completions") ? response(200, completion({ content: "NO" })) : response(200, { text: "hello" })));
  const cfg = normalizeLlmConfig({ baseUrl: BASE, model: "m", apiKey: KEY });
  const client = createLlmClient({ fetch: f, config: cfg });
  await client.listModels();
  await client.chat({ messages: [{ role: "user", content: "x" }] });
  await llmFilterScan(scanForInjection("This article explains what a system prompt is."), { fetchImpl: f, settings: { baseUrl: BASE, model: "m", apiKey: KEY } });
  // The transcription requests send a form, not JSON: recorded as they are.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    f.requests.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ text: "hello" }), text: async () => '{"text":"hello"}' };
  };
  try {
    await transcribe(new Blob([new Uint8Array(10)], { type: "audio/webm" }), KEY, { config: { baseUrl: BASE, model: "whisper", requireKey: true } });
    await validateOpenAiKey(KEY, { baseUrl: BASE, model: "whisper", requireKey: true });
  } finally {
    globalThis.fetch = realFetch;
  }
  const names = ["models list", "chat", "second opinion", "transcription", "transcription key check"];
  ok(f.requests.length === 5, `${f.requests.length} requests made`);
  f.requests.forEach((r, i) => {
    const h = r.init.headers || {};
    const auth = typeof h.get === "function" ? h.get("Authorization") : h.Authorization;
    ok(r.init.credentials === "omit", `${names[i] || r.url}: credentials "omit" (no browser login box on a 401)`);
    ok(auth === `Bearer ${KEY}`, `${names[i] || r.url}: Authorization: Bearer <saved key>`);
  });
}

section("a 401 says the endpoint wants a key, in plain words");
{
  const noKey = createLlmClient({ fetch: fakeFetch(challenge), config: normalizeLlmConfig({ baseUrl: BASE, model: "m" }) });
  const a = await noKey.listModels();
  ok(a.error.code === "llm_http_401", "the code still names the status");
  ok(a.error.message.startsWith(`The model endpoint at ${BASE} wants a key (HTTP 401). Enter it in the chat model settings.`), `no key: says it wants one (${a.error.message})`);
  ok(!/\{|"type"/.test(a.error.message), "the raw JSON body is not the message");
  ok(/The server said: "Missing bearer token"/.test(a.error.message), "the server's own reason, on the same line");
  const withKey = createLlmClient({ fetch: fakeFetch(() => response(401, "")), config: normalizeLlmConfig({ baseUrl: BASE, model: "m", apiKey: KEY }) });
  const b = await withKey.chat({ messages: [{ role: "user", content: "x" }] });
  ok(b.error.message === `The model endpoint at ${BASE} did not accept the saved key (HTTP 401). Check the key in the chat model settings.`, `with a key: the key was refused (${b.error.message})`);
  ok(!b.error.message.includes(KEY), "the key itself is never in the message");
  const forbidden = await createLlmClient({ fetch: fakeFetch(() => response(403, "<html>nope</html>")), config: normalizeLlmConfig({ baseUrl: BASE, model: "m" }) }).listModels();
  ok(/wants a key \(HTTP 403\)/.test(forbidden.error.message) && !/html/.test(forbidden.error.message), "403 the same, and an HTML body is left out");
}

done();
