// The OpenAI-compatible client and the model settings. fetch is always fake.
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { blockNetwork, fakeFetch, response, completion } from "./_util.mjs";
import { createLlmClient, joinUrl, splitThink, looksLikeToolsRejected } from "../../extension/sidepanel/llm-client.js";
import {
  DEFAULT_LLM_CONFIG,
  loadLlmConfig,
  saveLlmConfig,
  validateBaseUrl,
  keyWarning,
  isLoopbackHost,
  normalizeLlmConfig,
  LLM_KEY
} from "../../extension/sidepanel/llm-config.js";

blockNetwork();
const KEY = "sk-test-SECRET-123";

section("URL join");
ok(joinUrl("http://127.0.0.1:8080/v1", "chat/completions") === "http://127.0.0.1:8080/v1/chat/completions", "no trailing slash");
ok(joinUrl("http://127.0.0.1:8080/v1/", "chat/completions") === "http://127.0.0.1:8080/v1/chat/completions", "trailing slash is not doubled");
ok(joinUrl("http://h/v1//", "/models") === "http://h/v1/models", "several slashes collapse to one");

section("defaults post to the local endpoint with local-model");
{
  const f = fakeFetch(() => response(200, completion({ content: "hi" })));
  const c = createLlmClient({ fetch: f, config: normalizeLlmConfig({}) });
  const r = await c.chat({ messages: [{ role: "user", content: "x" }] });
  ok(r.content === "hi", "reply content returned");
  ok(f.requests[0].url === "http://127.0.0.1:8080/v1/chat/completions", `posts to the default URL (${f.requests[0].url})`);
  ok(f.requests[0].init.method === "POST", "POST");
  ok(f.requests[0].body.model === "local-model", "model local-model");
  ok(f.requests[0].body.stream === false && f.requests[0].body.max_tokens === 2048 && f.requests[0].body.temperature === 0.2, "stream false, max_tokens and temperature from config");
  ok(!("Authorization" in f.requests[0].init.headers), "no Authorization header without a key");
  ok(f.requests[0].init.headers["Content-Type"] === "application/json", "JSON content type");
  ok(f.requests[0].init.credentials === "omit", "credentials omit");
  ok(f.requests[0].init.referrerPolicy === "no-referrer", "no referrer");
  ok(f.requests[0].init.redirect === "error", "redirects are errors");
  ok(!("tools" in f.requests[0].body) && !("tool_choice" in f.requests[0].body), "no tools field when none are given (JSON mode)");
}

section("key and tools");
{
  const f = fakeFetch(() => response(200, completion({ content: "ok" })));
  const c = createLlmClient({ fetch: f, config: normalizeLlmConfig({ baseUrl: "http://127.0.0.1:8080/v1/", apiKey: KEY }) });
  const tools = [{ type: "function", function: { name: "click", description: "d", parameters: { type: "object", properties: {} } } }];
  await c.chat({ messages: [], tools });
  ok(f.requests[0].init.headers.Authorization === `Bearer ${KEY}`, "Bearer header with a key");
  ok(f.requests[0].url === "http://127.0.0.1:8080/v1/chat/completions", "trailing slash base joins cleanly");
  ok(Array.isArray(f.requests[0].body.tools) && f.requests[0].body.tool_choice === "auto", "native mode sends tools and tool_choice auto");
  ok(!f.requests[0].url.includes(KEY), "the key is not in the URL");
}

section("tool calls and think blocks");
{
  const f = fakeFetch(() =>
    response(200, completion({ content: "<think>plan the click</think>Clicking now.", toolCalls: [{ id: "a1", name: "click", arguments: { ref: "ref_1" } }] }))
  );
  const r = await createLlmClient({ fetch: f, config: DEFAULT_LLM_CONFIG }).chat({ messages: [] });
  ok(r.reasoning === "plan the click", "leading think block becomes reasoning");
  ok(r.content === "Clicking now.", "content without the think block");
  ok(r.toolCalls.length === 1 && r.toolCalls[0].id === "a1" && r.toolCalls[0].name === "click" && JSON.parse(r.toolCalls[0].arguments).ref === "ref_1", "tool calls normalized");
  ok(r.finishReason === "tool_calls" && r.usage && r.usage.prompt_tokens === 1, "finish reason and usage");
  const f2 = fakeFetch(() => response(200, completion({ content: "Answer", reasoning: "server-side reasoning" })));
  const r2 = await createLlmClient({ fetch: f2, config: DEFAULT_LLM_CONFIG }).chat({ messages: [] });
  ok(r2.reasoning === "server-side reasoning" && r2.content === "Answer", "reasoning_content accepted");
  ok(splitThink("only closing</think> rest").reasoning === "only closing", "a lone closing tag splits too");
  ok(splitThink("<think>cut off").content === "" && splitThink("<think>cut off").reasoning === "cut off", "an unclosed think block is all reasoning");
  ok(splitThink("plain").content === "plain" && splitThink("plain").reasoning === "", "plain text untouched");
  const f3 = fakeFetch(() => response(200, { choices: [{ message: { content: null, tool_calls: [{ id: "z", function: { name: "find", arguments: { query: "x" } } }] } }] }));
  const r3 = await createLlmClient({ fetch: f3, config: DEFAULT_LLM_CONFIG }).chat({ messages: [] });
  ok(r3.content === "" && JSON.parse(r3.toolCalls[0].arguments).query === "x", "null content and object arguments are tolerated");
}

section("errors are one shape, never a throw");
{
  const cfg = { ...DEFAULT_LLM_CONFIG, apiKey: KEY };
  const net = await createLlmClient({ fetch: fakeFetch(() => new TypeError("Failed to fetch")), config: cfg }).chat({ messages: [] });
  ok(net.error && net.error.code === "llm_unreachable" && net.error.message.includes("http://127.0.0.1:8080/v1"), `unreachable names the base URL (${net.error && net.error.message})`);
  ok(/redirect/.test(net.error.message), "and says a refused redirect looks the same (a browser does not tell them apart)");
  const http = await createLlmClient({ fetch: fakeFetch(() => response(500, "x".repeat(1000) + "TAIL")), config: cfg }).chat({ messages: [] });
  ok(http.error.code === "llm_http_500" && !http.error.message.includes("TAIL") && http.error.message.length < 420, "HTTP error keeps the first 300 characters of the body");
  const echo = await createLlmClient({ fetch: fakeFetch(() => response(500, `bad key ${KEY}`)), config: cfg }).chat({ messages: [] });
  ok(echo.error.code === "llm_http_500" && !echo.error.message.includes(KEY) && echo.error.message.includes("<SET>"), "a key echoed by the server is scrubbed from the error");
  const echo401 = await createLlmClient({ fetch: fakeFetch(() => response(401, JSON.stringify({ error: `bad key ${KEY}` }))), config: cfg }).chat({ messages: [] });
  ok(echo401.error.code === "llm_http_401" && !echo401.error.message.includes(KEY), "and from the server's reason on a 401");
  const notJson = await createLlmClient({ fetch: fakeFetch(() => response(200, "<html>")), config: cfg }).chat({ messages: [] });
  ok(notJson.error.code === "llm_bad_response", "non-JSON reply is llm_bad_response");
  const noChoices = await createLlmClient({ fetch: fakeFetch(() => response(200, { choices: [] })), config: cfg }).chat({ messages: [] });
  ok(noChoices.error.code === "llm_bad_response", "no choices is llm_bad_response");
  const redirect = await createLlmClient({ fetch: fakeFetch(() => response(302, "", { ok: false })), config: cfg }).chat({ messages: [] });
  ok(redirect.error.code === "llm_bad_response" && /redirected/.test(redirect.error.message), "a redirect status becomes llm_bad_response");
  const opaque = await createLlmClient({ fetch: fakeFetch(() => response(0, "", { ok: false, type: "opaqueredirect" })), config: cfg }).chat({ messages: [] });
  ok(opaque.error.code === "llm_bad_response" && /redirected/.test(opaque.error.message), "an opaque redirect becomes llm_bad_response");
  const thrown = await createLlmClient({ fetch: fakeFetch(() => Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect") })), config: cfg }).chat({ messages: [] });
  ok(thrown.error.code === "llm_bad_response" && /redirected/.test(thrown.error.message), "a fetch that refuses a redirect becomes llm_bad_response");
  for (const e of [net, http, notJson, noChoices, redirect, thrown]) ok(!JSON.stringify(e).includes(KEY), `no key in ${e.error.code}`);
}

section("timeout and abort");
{
  const hanging = (req) =>
    new Promise((_, reject) => {
      req.init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  const t = await createLlmClient({ fetch: fakeFetch(hanging), config: { ...DEFAULT_LLM_CONFIG, requestTimeoutS: 0.05 } }).chat({ messages: [] });
  ok(t.error && t.error.code === "llm_timeout", "the request timeout gives llm_timeout");
  const ctrl = new AbortController();
  const p = createLlmClient({ fetch: fakeFetch(hanging), config: DEFAULT_LLM_CONFIG }).chat({ messages: [], signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 10);
  const a = await p;
  ok(a.error && a.error.code === "aborted", "the caller's signal gives aborted");
  const pre = new AbortController();
  pre.abort();
  const f = fakeFetch(() => response(200, completion({ content: "x" })));
  const b = await createLlmClient({ fetch: f, config: DEFAULT_LLM_CONFIG }).chat({ messages: [], signal: pre.signal });
  ok(b.error.code === "aborted" && f.requests.length === 0, "an already aborted signal sends nothing");
}

section("listModels");
{
  const f = fakeFetch(() => response(200, { data: [{ id: "local-model" }, { id: "other" }] }));
  const r = await createLlmClient({ fetch: f, config: { ...DEFAULT_LLM_CONFIG, apiKey: KEY } }).listModels();
  ok(r.models.join(",") === "local-model,other", "model ids listed");
  ok(f.requests[0].url === "http://127.0.0.1:8080/v1/models" && f.requests[0].init.method === "GET", "GET {base}/models");
  ok(f.requests[0].init.headers.Authorization === `Bearer ${KEY}` && f.requests[0].init.redirect === "error", "same header rules");
  const bad = await createLlmClient({ fetch: fakeFetch(() => response(200, { nope: 1 })), config: DEFAULT_LLM_CONFIG }).listModels();
  ok(bad.error.code === "llm_bad_response", "no list is an error");
}

section("tools-rejected heuristic");
ok(looksLikeToolsRejected({ code: "llm_http_400", message: "HTTP 400: 'tools' is not supported" }), "400 about tools");
ok(looksLikeToolsRejected({ code: "llm_http_500", message: "HTTP 500: tool_choice auto requires --jinja" }), "500 about tool_choice");
ok(!looksLikeToolsRejected({ code: "llm_http_401", message: "tools" }), "401 is not about tools");
ok(!looksLikeToolsRejected({ code: "llm_unreachable", message: "tools" }), "network errors are not");
ok(!looksLikeToolsRejected({ code: "llm_http_400", message: "context too long" }), "other 400s are not");

section("settings: load, save, refuse bad URLs");
{
  const chrome = mockChrome();
  const area = chrome.storage.local;
  const d = await loadLlmConfig(area);
  ok(d.baseUrl === "http://127.0.0.1:8080/v1" && d.model === "local-model" && d.apiKey === "" && d.toolMode === "auto" && d.maxSteps === 30 && d.saveHistory === true, "defaults when nothing is stored");
  const s = await saveLlmConfig({ baseUrl: "https://llm.example.test/v1/", model: "m2", apiKey: KEY, maxSteps: "12", vision: true }, area);
  ok(s.ok && s.config.baseUrl === "https://llm.example.test/v1" && s.config.maxSteps === 12 && s.config.vision === true, "saved and normalized");
  const stored = area._data[LLM_KEY];
  ok(stored.apiKey === KEY && stored.model === "m2", "stored under familiar_llm_v1");
  const keep = await saveLlmConfig({ model: "m3" }, area);
  ok(keep.config.apiKey === KEY, "saving without apiKey keeps the stored key");
  const rm = await saveLlmConfig({ apiKey: "" }, area);
  ok(rm.config.apiKey === "", "apiKey '' removes the key");
  for (const badUrl of ["ftp://h/v1", "javascript:alert(1)", "file:///etc/passwd", "http://user:pw@h/v1", "https://user@h/v1", "not a url", ""]) {
    const r = await saveLlmConfig({ baseUrl: badUrl }, area);
    ok(!r.ok && typeof r.error === "string", `refused: ${JSON.stringify(badUrl)} (${r.error})`);
  }
  ok((await loadLlmConfig(area)).baseUrl === "https://llm.example.test/v1", "a refused save changes nothing");
  ok(!validateBaseUrl("http://h/v1?x=1").ok, "a query string is refused");
  const clamped = normalizeLlmConfig({ temperature: 9, maxSteps: -3, toolMode: "weird", contextTokens: "abc" });
  ok(clamped.temperature === 2 && clamped.maxSteps === 30 && clamped.toolMode === "auto" && clamped.contextTokens === 32768, "out of range values are clamped or defaulted (a negative step limit falls back to 30, not to no limit)");
  for (const [stored, want] of [[0, 0], ["0", 0], [-1, 30], [0.4, 30], ["junk", 30], [null, 30], [1, 1], [12.6, 13], [5000, 1000]]) {
    ok(normalizeLlmConfig({ maxSteps: stored }).maxSteps === want, `maxSteps ${JSON.stringify(stored)} -> ${want}`);
  }
}

section("key warning");
ok(keyWarning({ baseUrl: "http://10.0.0.23:8080/v1", apiKey: KEY }) === "The key is sent unencrypted to 10.0.0.23:8080.", "http to a LAN host warns");
ok(keyWarning({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: KEY }) === null, "loopback does not warn");
ok(keyWarning({ baseUrl: "http://localhost:8080/v1", apiKey: KEY }) === null, "localhost does not warn");
ok(keyWarning({ baseUrl: "http://[::1]:8080/v1", apiKey: KEY }) === null, "::1 does not warn");
ok(keyWarning({ baseUrl: "https://x.test/v1", apiKey: KEY }) === null, "https does not warn");
ok(keyWarning({ baseUrl: "http://x.test/v1", apiKey: "" }) === null, "no key, no warning");
ok(!String(keyWarning({ baseUrl: "http://x.test/v1", apiKey: KEY })).includes(KEY), "the warning never contains the key");
ok(isLoopbackHost("127.9.9.9") && !isLoopbackHost("128.0.0.1") && !isLoopbackHost("127.0.0.1.evil.test"), "loopback range");

done();
