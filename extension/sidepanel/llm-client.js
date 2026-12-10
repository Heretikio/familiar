// A minimal OpenAI-compatible chat client for the side panel.
//
// One request, one reply (no streaming in this version). Every failure comes
// back as { error: { code, message } } instead of a throw, so the agent loop has
// one shape to handle. The key only ever goes into the Authorization header of
// a request to the configured base URL: credentials are omitted, no referrer
// is sent, and redirects are refused so the header cannot follow one to
// another host.

/** Join a base URL and a path with exactly one slash between them. */
export function joinUrl(base, path) {
  return String(base || "").replace(/\/+$/, "") + "/" + String(path || "").replace(/^\/+/, "");
}

/** Split a leading <think>...</think> block off a reply. */
export function splitThink(content) {
  const s = typeof content === "string" ? content : "";
  const lead = s.match(/^\s*<think>([\s\S]*?)<\/think>\s*/i);
  if (lead) return { reasoning: lead[1].trim(), content: s.slice(lead[0].length) };
  // Some servers drop the opening tag and send only the closing one.
  const close = s.match(/^([\s\S]*?)<\/think>\s*/i);
  if (close && !/<think>/i.test(close[1])) return { reasoning: close[1].trim(), content: s.slice(close[0].length) };
  // A reply cut off while still thinking: all of it is reasoning.
  const open = s.match(/^\s*<think>([\s\S]*)$/i);
  if (open) return { reasoning: open[1].trim(), content: "" };
  return { reasoning: "", content: s };
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : ""))
      .join("");
  }
  return "";
}

function err(code, message) {
  return { error: { code, message } };
}

/**
 * Heuristic: did the server refuse the request because of the tools field?
 * Used by the loop to fall back to JSON tool mode once.
 */
export function looksLikeToolsRejected(error) {
  if (!error || typeof error.code !== "string") return false;
  const m = error.code.match(/^llm_http_(\d+)$/);
  if (!m) return false;
  const status = Number(m[1]);
  if ([401, 403, 404, 408, 429].includes(status)) return false;
  return /\btools?\b|tool_choice|function[ _]?call|functions?\b/i.test(error.message || "");
}

/**
 * createLlmClient({ fetch, config, keyLabel }) -> { chat, listModels }
 * keyLabel names the key in a refusal ("the saved key" unless the caller
 * used another one, such as a key typed but not saved yet).
 *
 * fetch is injected (the page passes window.fetch bound to window, tests pass
 * a fake). config is the normalized familiar_llm_v1 object.
 */
export function createLlmClient({ fetch: fetchFn, config, keyLabel = "the saved key" }) {
  const cfg = config || {};
  const baseUrl = String(cfg.baseUrl || "");
  const key = typeof cfg.apiKey === "string" ? cfg.apiKey : "";
  const timeoutMs = Math.max(1, Number(cfg.requestTimeoutS) || 300) * 1000;

  // Belt and braces: whatever a server or a network stack puts into an error
  // message, the key never leaves this function inside one.
  const scrub = (s) => {
    let out = String(s == null ? "" : s);
    if (key) out = out.split(key).join("<SET>");
    return out;
  };

  function headers(withBody) {
    const h = { Accept: "application/json" };
    if (withBody) h["Content-Type"] = "application/json";
    if (key) h.Authorization = `Bearer ${key}`;
    return h;
  }

  /**
   * The endpoint refused the request for want of a (valid) key. Said in
   * plain words, pointing at the settings; the server's own reason, when it
   * gives one, follows on the same line, never the raw body.
   */
  function keyRefusedText(status, body) {
    const head = key
      ? `The model endpoint at ${baseUrl} did not accept ${keyLabel} (HTTP ${status}). Check the key in the chat model settings.`
      : `The model endpoint at ${baseUrl} wants a key (HTTP ${status}). Enter it in the chat model settings.`;
    let said = "";
    try {
      const j = JSON.parse(body);
      const e = j && (j.error !== undefined ? j.error : j.message !== undefined ? j : null);
      said = typeof e === "string" ? e : e && typeof e.message === "string" ? e.message : "";
    } catch {}
    said = String(said || "").replace(/\s+/g, " ").trim().slice(0, 120);
    return said ? `${head} The server said: "${said.replace(/"/g, "'")}".` : head;
  }

  async function request(path, init, signal) {
    if (typeof fetchFn !== "function") return { error: err("llm_unreachable", `No fetch available to reach ${baseUrl}.`).error };
    const url = joinUrl(baseUrl, path);
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        return { error: { code: "aborted", message: "Stopped." } };
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    let res;
    try {
      res = await fetchFn(url, {
        ...init,
        headers: headers(init.method === "POST"),
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-store",
        signal: ctrl.signal
      });
    } catch (e) {
      done();
      if (signal && signal.aborted) return { error: { code: "aborted", message: "Stopped." } };
      if (timedOut) return { error: { code: "llm_timeout", message: `The model at ${baseUrl} did not answer within ${Math.round(timeoutMs / 1000)} s.` } };
      const detail = scrub([e && e.message, e && e.cause && e.cause.message].filter(Boolean).join(": "));
      if (/redirect/i.test(detail)) {
        return { error: { code: "llm_bad_response", message: `The endpoint ${baseUrl} redirected. Redirects are refused so the key cannot follow them; use the final URL as the base URL.` } };
      }
      return {
        error: {
          code: "llm_unreachable",
          // A browser reports a refused redirect as the same bare network
          // error as a server that is down, so the message names both.
          message: `Could not reach the model endpoint at ${baseUrl}${detail ? ` (${detail})` : ""}. Is the server running? If it answers with a redirect, use the final URL: redirects are refused.`
        }
      };
    }
    // Also catches a fake or a runtime that hands back the redirect instead of throwing.
    if (res && (res.type === "opaqueredirect" || res.redirected || (res.status >= 300 && res.status < 400))) {
      done();
      return { error: { code: "llm_bad_response", message: `The endpoint ${baseUrl} redirected. Redirects are refused so the key cannot follow them; use the final URL as the base URL.` } };
    }
    let body = "";
    try {
      body = await res.text();
    } catch (e) {
      done();
      if (signal && signal.aborted) return { error: { code: "aborted", message: "Stopped." } };
      if (timedOut) return { error: { code: "llm_timeout", message: `The model at ${baseUrl} did not answer within ${Math.round(timeoutMs / 1000)} s.` } };
      return { error: { code: "llm_bad_response", message: `Reading the reply from ${baseUrl} failed: ${scrub(e && e.message)}` } };
    }
    done();
    if (res.status === 401 || res.status === 403) {
      return { error: { code: `llm_http_${res.status}`, message: scrub(keyRefusedText(res.status, body)) } };
    }
    if (!res.ok) {
      return { error: { code: `llm_http_${res.status}`, message: scrub(`HTTP ${res.status} from ${url}: ${body.slice(0, 300)}`) } };
    }
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      return { error: { code: "llm_bad_response", message: scrub(`The reply from ${url} is not JSON: ${body.slice(0, 120)}`) } };
    }
    return { json };
  }

  async function chat({ messages, tools, signal } = {}) {
    const body = {
      model: cfg.model,
      messages: Array.isArray(messages) ? messages : [],
      temperature: cfg.temperature,
      max_tokens: cfg.maxTokens,
      stream: false
    };
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }
    const r = await request("chat/completions", { method: "POST", body: JSON.stringify(body) }, signal);
    if (r.error) return { error: r.error };
    const json = r.json;
    const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
    if (!choice || !choice.message) {
      const apiErr = json && json.error ? `: ${scrub(typeof json.error === "string" ? json.error : json.error.message || JSON.stringify(json.error)).slice(0, 300)}` : "";
      return { error: { code: "llm_bad_response", message: `The reply from ${baseUrl} has no choices${apiErr}.` } };
    }
    const msg = choice.message;
    const split = splitThink(contentText(msg.content));
    let reasoning = split.reasoning;
    const extra = typeof msg.reasoning_content === "string" ? msg.reasoning_content : typeof msg.reasoning === "string" ? msg.reasoning : "";
    if (extra.trim()) reasoning = reasoning ? `${extra.trim()}\n${reasoning}` : extra.trim();
    const toolCalls = [];
    const raw = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    raw.forEach((tc, i) => {
      const fn = (tc && tc.function) || {};
      const name = typeof fn.name === "string" ? fn.name : typeof tc.name === "string" ? tc.name : "";
      let args = fn.arguments !== undefined ? fn.arguments : tc.arguments;
      if (args && typeof args === "object") args = JSON.stringify(args);
      if (args === undefined || args === null) args = "";
      toolCalls.push({ id: tc.id ? String(tc.id) : `call_${Date.now().toString(36)}_${i}`, name, arguments: String(args) });
    });
    return {
      content: split.content,
      reasoning,
      toolCalls,
      finishReason: choice.finish_reason || null,
      usage: json.usage || null
    };
  }

  async function listModels({ signal } = {}) {
    const r = await request("models", { method: "GET" }, signal);
    if (r.error) return { error: r.error };
    const data = r.json && (Array.isArray(r.json.data) ? r.json.data : Array.isArray(r.json.models) ? r.json.models : null);
    if (!data) return { error: { code: "llm_bad_response", message: `The reply from ${joinUrl(baseUrl, "models")} has no model list.` } };
    return { models: data.map((m) => (typeof m === "string" ? m : m && (m.id || m.name || m.model))).filter(Boolean).map(String) };
  }

  return { chat, listModels, baseUrl };
}
