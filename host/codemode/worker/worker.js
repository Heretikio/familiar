// Sandbox Worker for execute_code.
//
// Started by host/codemode/sidecar.mjs (no inspector) with two bindings:
// EXEC_TOKEN, which every request must carry in x-familiar-token, and
// CALLBACK_PORT, the MCP server's loopback callback port. A request with a
// browser Origin header is refused, and tool calls go only to
// http://127.0.0.1:<CALLBACK_PORT>/run/<runId>, never to an address a
// request names.
//
// The MCP server posts a program here. The program runs in a fresh isolate
// created through the Worker Loader binding (via @cloudflare/codemode), with
// no network of its own. Each browser tool appears inside the isolate as
// `<namespace>.<tool>(args)`; the function behind it runs here, in this
// Worker, and forwards the call over loopback HTTP to the MCP server, which
// owns the browser connection.

import { DynamicWorkerExecutor, generateTypesFromJsonSchema } from "@cloudflare/codemode";

const DEFAULT_BUDGET_MS = 180000;
const LIBRARY_NAMESPACE = "codemode";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readJson(request) {
  const text = await request.text();
  if (!text) return {};
  return JSON.parse(text);
}

// One forwarding function per tool. Every call, good or bad, is logged with
// its duration in the order it finishes.
function makeToolFunctions(toolNames, base, callLog) {
  const fns = {};
  for (const tool of toolNames) {
    fns[tool] = async (args) => {
      const started = Date.now();
      try {
        const res = await fetch(`${base}/tool/${encodeURIComponent(tool)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(args === undefined || args === null ? {} : args),
        });
        const raw = await res.text();
        let body = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          body = raw;
        }
        if (!res.ok) {
          const message =
            body && typeof body === "object" && typeof body.error === "string" && body.error
              ? body.error
              : `chrome.${tool} failed (HTTP ${res.status})`;
          throw new Error(message);
        }
        return body;
      } finally {
        callLog.push({ tool, latencyMs: Date.now() - started });
      }
    };
  }
  return fns;
}

/** The run's callback address, built from the binding and a checked run id. */
export function callbackBase(env, runId) {
  const port = String((env && env.CALLBACK_PORT) || "");
  if (!/^\d{1,5}$/.test(port)) throw new Error("the sandbox has no callback port");
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(runId)) throw new Error("runId is missing or not a run id");
  return `http://127.0.0.1:${port}/run/${runId}`;
}

/** Does this request come from the MCP server that started the sidecar? */
export function authorized(request, env) {
  const want = String((env && env.EXEC_TOKEN) || "");
  if (want.length < 20) return false;
  if (request.headers.get("origin")) return false;
  const got = String(request.headers.get("x-familiar-token") || "");
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

async function handleExecute(request, env) {
  const body = await readJson(request);
  const base = callbackBase(env, body.runId);
  const code = typeof body.code === "string" ? body.code : "";
  const toolNames = Array.isArray(body.toolNames) ? body.toolNames.filter((n) => typeof n === "string") : [];
  const namespace = typeof body.namespace === "string" && body.namespace ? body.namespace : "chrome";
  const budget = Number.isFinite(body.timeoutMs) && body.timeoutMs > 0 ? body.timeoutMs : DEFAULT_BUDGET_MS;

  const calls = [];
  const executor = new DynamicWorkerExecutor({
    loader: env.LOADER,
    timeout: budget,
    globalOutbound: null, // the isolate gets no network; tool calls go through the functions above
  });
  const fns = makeToolFunctions(toolNames, base, calls);

  const started = Date.now();
  let outcome;
  try {
    outcome = await executor.execute(code, [{ name: namespace, fns }]);
  } catch (e) {
    outcome = { result: undefined, error: (e && e.message) || String(e) };
  }
  const latencyMs = Date.now() - started;
  return json({ ...outcome, latencyMs, calls });
}

async function handleGenerate(request) {
  const body = await readJson(request);
  const namespace = typeof body.namespace === "string" && body.namespace ? body.namespace : LIBRARY_NAMESPACE;
  const map = {};
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || typeof t.name !== "string") continue;
    map[t.name] = { description: t.description || "", inputSchema: t.inputSchema || { type: "object" } };
  }
  let apiBlock = generateTypesFromJsonSchema(map);
  if (namespace !== LIBRARY_NAMESPACE) {
    apiBlock = apiBlock.replace(
      new RegExp(`\\bdeclare const ${LIBRARY_NAMESPACE}\\b`, "g"),
      `declare const ${namespace}`
    );
  }
  return json({ apiBlock });
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("POST only", { status: 405 });
    if (!authorized(request, env)) return new Response("forbidden", { status: 403 });
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/execute") return await handleExecute(request, env);
      if (pathname === "/generate") return await handleGenerate(request);
    } catch (e) {
      return json({ error: (e && e.message) || String(e) }, 400);
    }
    return new Response("not found", { status: 404 });
  },
};
