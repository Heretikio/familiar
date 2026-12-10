// The side panel's agent loop. Pure: no DOM, no chrome.*. The model client,
// the tool runner and the clock are injected, so node tests drive it with a
// scripted model and fake tools.
//
// One call to runTurn() handles one message from the user: ask the model, run
// the tool calls it makes one at a time, feed the results back, and repeat
// until it answers without a tool call or a limit ends the turn. Every way a
// turn can end produces a clear message; nothing here throws or hangs.

import { parseToolArguments, extractToolCalls } from "./json-repair.js";
import { fitHistory, limitImages, toWire } from "./history.js";
import { looksLikeToolsRejected } from "./llm-client.js";

export const VISION_OFF_NOTE = "[screenshot taken, not shown: vision is off. Use read_page or find.]";
export const MALFORMED_LIMIT = 3;
export const PERMISSION_RETRIES = 3;
export const WAITING_PERMISSION_TEXT = "Waiting for your answer in the Familiar permission prompt";
export const STOPPED_TEXT = "Stopped. A tool call already sent to the page may still complete.";
export const STOP_UNKNOWN_TEXT = "[stopped by the user before this call answered: it may still complete, its result is unknown]";
export const CUT_OFF_CALL_TEXT =
  "Error [invalid_args]: Your reply reached the reply token limit in the middle of this tool call, so it was not run. Send the call again with shorter arguments.";
// After Stop, how long the turn still waits for a tool call that is already
// running before it ends without the result.
export const STOP_GRACE_MS = 3000;

// The same call with the same arguments this many times in a row ends the
// turn. Scrolling and key presses legitimately repeat (reading a long page,
// tabbing through a form), so they get more room.
export const REPEAT_LIMITS = { default: 3, scroll: 8, press_key: 8, wait: 5 };

function resultText(result) {
  return ((result && result.content) || [])
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

function resultImages(result) {
  return ((result && result.content) || []).filter((c) => c && c.type === "image" && typeof c.data === "string");
}

function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

function isPermissionRequired(result) {
  return /^Error \[permission_required\]/.test(resultText(result).trim());
}

function hostFrom(text) {
  const m = String(text || "").match(/\b(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?\b/i);
  return m ? m[1] : null;
}

function sleepAbortable(ms, signal, sleep) {
  if (typeof sleep === "function") return sleep(ms, signal);
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      if (signal) signal.removeEventListener("abort", done);
      resolve();
    }
    if (signal) signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Wait for a tool call, but not for ever once the person pressed Stop: a call
 * the worker is still running (a slow page, an open permission prompt) cannot
 * be cancelled from here, so after a short grace the turn ends without it.
 */
function withStopGrace(promise, signal, graceMs) {
  if (!signal) return promise;
  return new Promise((resolve) => {
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    function onAbort() {
      timer = setTimeout(() => {
        cleanup();
        resolve({ content: [{ type: "text", text: STOP_UNKNOWN_TEXT }], stoppedEarly: true });
      }, Math.max(0, graceMs));
    }
    promise.then((r) => {
      cleanup();
      resolve(r);
    });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Where the visible prose of a reply ends and a call written into it starts. */
function proseBeforeCall(content) {
  const s = String(content || "");
  const marks = ["<tool_call>", "```", "<function="].map((m) => s.indexOf(m)).filter((i) => i >= 0);
  if (!marks.length) {
    const brace = s.indexOf("{");
    if (brace >= 0) marks.push(brace);
  }
  return (marks.length ? s.slice(0, Math.min(...marks)) : s).trim();
}

/**
 * runTurn(options) -> Promise<{ history, status, text, steps, toolMode, error }>
 *
 * options:
 *   llm          { chat({ messages, tools, signal }) } (see llm-client.js)
 *   callTool     async (name, args) -> { content, isError, invalidArgs }
 *   history      messages so far, without the system prompt
 *   userText     the user's message
 *   config       normalized familiar_llm_v1 (vision, maxSteps, contextTokens, ...)
 *   signal       AbortSignal (Stop)
 *   onEvent      ({ type, ... }) => void
 *   interactive  true in the panel; false in a headless shortcut run
 *   systemPrompt string, or (jsonMode) => string
 *   tools        OpenAI tool schemas (sent unless in JSON mode)
 *   toolNames    model tool names (calls to other names are malformed)
 *   toolMode     the conversation's current mode (after a JSON fallback)
 *   getHost      () => host of the attached tab, for "needs permission"
 *   sleep        (ms, signal) => Promise, injectable for tests
 *   permissionRetryDelayMs  pause before re-sending a call waiting on a prompt
 *   stopGraceMs  after Stop, how long to wait for a call that is still running
 *
 * status: done | stopped | error | step_limit | malformed | repeat | needs_permission
 */
export async function runTurn(options) {
  const {
    llm,
    callTool,
    history = [],
    userText,
    config = {},
    signal = null,
    onEvent = () => {},
    interactive = true,
    systemPrompt = "",
    tools = [],
    toolNames = null,
    getHost = null,
    sleep = null,
    permissionRetryDelayMs = 1000,
    stopGraceMs = STOP_GRACE_MS
  } = options || {};

  const emit = (ev) => {
    try {
      onEvent(ev);
    } catch {}
  };
  let mode = options.toolMode || config.toolMode || "auto";
  let hist = history.slice();
  // Vision may have been switched off since an earlier turn of this
  // conversation: with it off no image is sent, old ones included.
  if (config.vision !== true) hist = limitImages(hist, 0);
  if (typeof userText === "string" && userText.length) hist.push({ role: "user", content: userText });
  // 0 in the settings means no limit at all; anything unset keeps the old 30.
  const stepCfg = Number(config.maxSteps);
  const maxSteps = stepCfg === 0 ? Infinity : Math.max(1, stepCfg || 30);
  const names = toolNames ? Array.from(toolNames) : (tools || []).map((t) => t && t.function && t.function.name).filter(Boolean);
  const aborted = () => !!(signal && signal.aborted);

  let steps = 0;
  let malformed = 0;
  let lastKey = null;
  let repeatCount = 0;
  let lastResultLine = "";
  let fallbackUsed = false;
  let textCallSeq = 0;

  const finish = (status, text, error = null) => {
    if (error) emit({ type: "error", code: error.code, message: error.message });
    emit({ type: "done", status, text, steps });
    return { history: hist, status, text, steps, toolMode: mode, error };
  };

  try {
    for (;;) {
      if (aborted()) return finish("stopped", STOPPED_TEXT);
      const jsonMode = mode === "json";
      const sys = typeof systemPrompt === "function" ? systemPrompt(jsonMode) : String(systemPrompt || "");
      const fit = fitHistory([{ role: "system", content: sys }, ...hist], config);
      hist = fit.messages.slice(1);
      if (fit.steps.length) emit({ type: "context_trimmed", steps: fit.steps, tokens: fit.tokens, budget: fit.budget });

      const sendTools = jsonMode ? undefined : tools;
      emit({ type: "thinking" });
      const reply = await llm.chat({ messages: toWire(fit.messages, { flattenTools: jsonMode }), tools: sendTools, signal });

      if (!reply || reply.error) {
        const e = (reply && reply.error) || { code: "llm_bad_response", message: "The model client returned nothing." };
        if (aborted() || e.code === "aborted") return finish("stopped", STOPPED_TEXT);
        if (mode === "auto" && !fallbackUsed && sendTools && sendTools.length && looksLikeToolsRejected(e)) {
          // The server does not take a tools field: describe the tools in the
          // prompt instead, and stay that way for this conversation.
          mode = "json";
          fallbackUsed = true;
          emit({ type: "mode_changed", toolMode: "json", reason: e.message });
          continue;
        }
        const endpoint = String(llm && llm.baseUrl ? llm.baseUrl : config.baseUrl || "");
        const msg = endpoint && !e.message.includes(endpoint) ? `${e.message} (endpoint: ${endpoint})` : e.message;
        return finish("error", msg, { code: e.code, message: msg });
      }

      if (reply.reasoning) emit({ type: "reasoning", text: reply.reasoning });
      const content = typeof reply.content === "string" ? reply.content : "";
      let calls = (reply.toolCalls || []).map((c) => ({ ...c, via: "native" }));
      if (!calls.length && mode !== "native") {
        calls = extractToolCalls(content, names.length ? names : null).map((c) => ({ ...c, id: `text_${++textCallSeq}`, via: "text" }));
      }

      if (!calls.length) {
        hist.push({ role: "assistant", content });
        let text = content.trim();
        if (!text) {
          text =
            reply.finishReason === "length"
              ? "The model ran out of reply tokens before answering. Raise Max tokens in the chat model settings."
              : "(The model sent an empty reply.)";
        }
        emit({ type: "assistant_text", text, final: true });
        return finish("done", text);
      }

      const prose = calls[0].via === "text" ? proseBeforeCall(content) : content.trim();
      if (prose) emit({ type: "assistant_text", text: prose, final: false });

      if (calls[0].via === "native") {
        hist.push({
          role: "assistant",
          content,
          tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }))
        });
      } else {
        hist.push({ role: "assistant", content });
      }

      const pendingImages = [];
      const answer = (call, text) => {
        if (call.via === "native") hist.push({ role: "tool", tool_call_id: call.id, content: text, _tool: call.name });
        else hist.push({ role: "user", content: `Tool result (${call.name}):\n${text}`, _tool: call.name });
      };
      // Every native call must get an answer, or the next request is invalid.
      const answerRest = (from, text) => {
        for (let k = from; k < calls.length; k++) if (calls[k].via === "native") answer(calls[k], text);
      };
      const flushImages = () => {
        for (const m of pendingImages) hist.push(m);
        pendingImages.length = 0;
        hist = limitImages(hist, 2);
      };

      for (let ci = 0; ci < calls.length; ci++) {
        const call = calls[ci];
        if (aborted()) {
          answerRest(ci, "[not run: stopped by the user]");
          flushImages();
          return finish("stopped", STOPPED_TEXT);
        }
        if (steps >= maxSteps) {
          answerRest(ci, "[not run: step limit reached]");
          flushImages();
          return finish("step_limit", `Stopped after ${steps} steps (the step limit).${lastResultLine ? ` Last result: ${lastResultLine}` : ""}`);
        }

        const known = !names.length || names.includes(call.name);
        const parsed = known ? parseToolArguments(call.arguments) : null;
        // A reply that ran out of tokens inside a call: the repaired arguments
        // are only the first part of a URL, a text or a script. Never run that.
        const cutOff = known && parsed.ok && reply.finishReason === "length" && (parsed.truncated || call.truncated === true);
        if (!known || !parsed.ok || cutOff) {
          malformed++;
          const why = !known
            ? `Error [invalid_args]: Unknown tool "${String(call.name).slice(0, 40)}". Use one of: ${names.join(", ")}.`
            : cutOff
              ? CUT_OFF_CALL_TEXT
              : `Error [invalid_args]: ${parsed.error}`;
          answer(call, why);
          emit({ type: "tool_result", id: call.id, name: call.name, text: why, isError: true, malformed: true });
          if (malformed >= MALFORMED_LIMIT) {
            answerRest(ci + 1, "[not run]");
            flushImages();
            return finish("malformed", `Stopped: the model sent ${MALFORMED_LIMIT} malformed tool calls in a row. Try rephrasing the request, or switch the tool mode in the chat model settings.`);
          }
          continue;
        }
        const args = parsed.value;

        const key = `${call.name}:${stableJson(args)}`;
        if (key === lastKey) repeatCount++;
        else {
          lastKey = key;
          repeatCount = 1;
        }
        const limit = REPEAT_LIMITS[call.name] || REPEAT_LIMITS.default;
        if (repeatCount >= limit) {
          answer(call, "[not run: the same call was repeated]");
          answerRest(ci + 1, "[not run]");
          flushImages();
          return finish("repeat", `Stopped: the model made the same ${call.name} call ${limit} times in a row without progress.`);
        }

        steps++;
        emit({ type: "tool_start", id: call.id, name: call.name, args, step: steps });
        const runNow = async () => {
          try {
            const r = await callTool(call.name, args);
            return r && Array.isArray(r.content) ? r : { content: [{ type: "text", text: String(r) }] };
          } catch (e) {
            return { content: [{ type: "text", text: `Error [tool_threw]: ${e && e.message ? e.message : String(e)}` }], isError: true };
          }
        };
        const run = () => withStopGrace(runNow(), signal, stopGraceMs);
        let result = await run();

        if (isPermissionRequired(result)) {
          if (!interactive) {
            const host = hostFrom(resultText(result)) || (typeof getHost === "function" && getHost()) || "this site";
            const text = resultText(result);
            answer(call, text);
            answerRest(ci + 1, "[not run]");
            flushImages();
            emit({ type: "tool_result", id: call.id, name: call.name, text, isError: true });
            return finish("needs_permission", `needs permission: ${host}`);
          }
          // Someone can answer the prompt: re-send the same call while they decide.
          for (let attempt = 1; attempt <= PERMISSION_RETRIES && isPermissionRequired(result); attempt++) {
            if (aborted()) break;
            emit({ type: "waiting_permission", id: call.id, name: call.name, attempt, text: WAITING_PERMISSION_TEXT });
            await sleepAbortable(permissionRetryDelayMs, signal, sleep);
            if (aborted()) break;
            result = await run();
          }
          if (aborted()) {
            answer(call, "[stopped while waiting for permission]");
            answerRest(ci + 1, "[not run: stopped by the user]");
            flushImages();
            return finish("stopped", STOPPED_TEXT);
          }
        }

        if (result.invalidArgs) malformed++;
        else malformed = 0;

        let text = resultText(result);
        const images = resultImages(result);
        if (images.length) {
          if (config.vision === true) {
            for (const im of images) {
              pendingImages.push({
                role: "user",
                content: [
                  { type: "text", text: `Screenshot from ${call.name}:` },
                  { type: "image_url", image_url: { url: `data:${im.mimeType || "image/jpeg"};base64,${im.data}` } }
                ],
                _image: true,
                _tool: call.name
              });
            }
          } else {
            text = `${text}\n${VISION_OFF_NOTE}`.trim();
          }
        }
        lastResultLine = text.split("\n").find((l) => l.trim() && !l.startsWith("<untrusted")) || "";
        lastResultLine = lastResultLine.slice(0, 200);
        answer(call, text || "(no output)");
        emit({ type: "tool_result", id: call.id, name: call.name, text, isError: !!result.isError, images: images.length });

        if (result.invalidArgs && malformed >= MALFORMED_LIMIT) {
          answerRest(ci + 1, "[not run]");
          flushImages();
          return finish("malformed", `Stopped: the model sent ${MALFORMED_LIMIT} malformed tool calls in a row. Try rephrasing the request, or switch the tool mode in the chat model settings.`);
        }
      }
      flushImages();
    }
  } catch (e) {
    const message = `The chat loop failed: ${e && e.message ? e.message : String(e)}`;
    return finish("error", message, { code: "loop_failed", message });
  }
}
