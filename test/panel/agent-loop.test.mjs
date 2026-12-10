// The agent loop with a scripted model and fake tools.
import { ok, section, done } from "../_harness.mjs";
import { blockNetwork, scriptedLlm, say, call } from "./_util.mjs";
import { runTurn, VISION_OFF_NOTE, WAITING_PERMISSION_TEXT, STOPPED_TEXT, STOP_UNKNOWN_TEXT, CUT_OFF_CALL_TEXT } from "../../extension/sidepanel/agent-loop.js";
import { openAiTools, modelToolNames, toolsAsText } from "../../extension/sidepanel/tools.js";
import { buildSystemPrompt } from "../../extension/sidepanel/prompt.js";
import { normalizeLlmConfig } from "../../extension/sidepanel/llm-config.js";
import { estimateTokens, budgetTokens } from "../../extension/sidepanel/history.js";

blockNetwork();

const KEY = "sk-loop-SECRET-999";
const baseConfig = normalizeLlmConfig({ apiKey: KEY });

function fakeTools(handlers = {}) {
  const log = [];
  const fn = async (name, args) => {
    log.push({ name, args });
    if (handlers[name]) return handlers[name](args, log.length);
    return { content: [{ type: "text", text: `${name} ok` }] };
  };
  fn.log = log;
  return fn;
}

async function turn(llm, callTool, extra = {}) {
  const events = [];
  const config = extra.config || baseConfig;
  const r = await runTurn({
    llm,
    callTool,
    history: extra.history || [],
    userText: extra.userText ?? "do the task",
    config,
    signal: extra.signal || null,
    onEvent: (e) => events.push(e),
    interactive: extra.interactive ?? true,
    systemPrompt: (json) => buildSystemPrompt({ tab: { id: 1, title: "T", url: "https://a.test/" }, config, jsonMode: json, toolsText: toolsAsText(config) }),
    tools: openAiTools(config),
    toolNames: modelToolNames(config),
    toolMode: extra.toolMode,
    getHost: () => "a.test",
    sleep: async () => {},
    permissionRetryDelayMs: 0,
    stopGraceMs: extra.stopGraceMs ?? 20
  });
  return { ...r, events };
}

const types = (events) => events.map((e) => e.type);

section("a plain reply ends the turn");
{
  const llm = scriptedLlm([say("Hello there.")]);
  const tools = fakeTools();
  const r = await turn(llm, tools);
  ok(r.status === "done" && r.text === "Hello there." && r.steps === 0, "done with the reply");
  ok(tools.log.length === 0, "no tool ran");
  ok(r.history.length === 2 && r.history[0].role === "user" && r.history[1].role === "assistant", "history has the exchange");
  ok(llm.requests[0].messages[0].role === "system" && /operate a web browser tab/.test(llm.requests[0].messages[0].content), "system prompt sent first");
  ok(Array.isArray(llm.requests[0].tools) && llm.requests[0].tools.length === 11, "tools sent in auto mode");
  ok(types(r.events).includes("assistant_text") && r.events.at(-1).type === "done", "events: assistant_text then done");
}

section("a two-step task");
{
  const llm = scriptedLlm([call("read_page", {}, "c1"), call("click", { ref: "ref_1" }, "c2"), say("Clicked Save.")]);
  const tools = fakeTools({ read_page: () => ({ content: [{ type: "text", text: 'button "Save" [ref_1]' }] }) });
  const r = await turn(llm, tools);
  ok(r.status === "done" && r.steps === 2 && r.text === "Clicked Save.", "done after two steps");
  ok(tools.log.map((t) => t.name).join(",") === "read_page,click" && tools.log[1].args.ref === "ref_1", "tools ran in order with parsed arguments");
  const third = llm.requests[2].messages;
  const toolMsgs = third.filter((m) => m.role === "tool");
  ok(toolMsgs.length === 2 && toolMsgs[0].tool_call_id === "c1" && toolMsgs[1].tool_call_id === "c2", "results go back as role tool with their call ids");
  ok(third.some((m) => m.role === "assistant" && m.tool_calls && m.tool_calls[0].function.name === "read_page"), "assistant tool_calls kept in history");
  ok(third.every((m) => Object.keys(m).every((k) => !k.startsWith("_"))), "panel-only fields are not sent");
  const ts = r.events.filter((e) => e.type === "tool_start").map((e) => e.name);
  ok(ts.join(",") === "read_page,click" && r.events.filter((e) => e.type === "tool_result").length === 2, "tool_start and tool_result events");
}

section("malformed calls");
{
  const llm = scriptedLlm([call("click", "click here please", "m1"), call("click", { ref: "ref_2" }, "m2"), say("Done.")]);
  const tools = fakeTools();
  const r = await turn(llm, tools);
  ok(r.status === "done" && tools.log.length === 1 && tools.log[0].args.ref === "ref_2", "a malformed call is reported and the retry runs");
  const back = llm.requests[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "m1");
  ok(back && /^Error \[invalid_args\]: Could not parse the arguments/.test(back.content), "the model is told what was wrong");
}
{
  const llm = scriptedLlm([call("click", "%%%", "a"), call("nope_tool", {}, "b"), call("click", "!!", "c"), say("never")]);
  const tools = fakeTools();
  const r = await turn(llm, tools);
  ok(r.status === "malformed" && /3 malformed tool calls in a row/.test(r.text) && tools.log.length === 0, "three malformed calls in a row end the turn");
}
{
  const llm = scriptedLlm([call("click", { x: 1 }, "a"), call("click", { x: 2 }, "b"), call("click", { x: 3 }, "c"), say("never")]);
  const tools = fakeTools({ click: () => ({ content: [{ type: "text", text: "Error [invalid_args]: click needs ref" }], isError: true, invalidArgs: true }) });
  const r = await turn(llm, tools);
  ok(r.status === "malformed", "three calls with invalid arguments also end the turn");
}

section("a repeated identical call stops");
{
  const llm = scriptedLlm([call("click", { ref: "ref_1" }), call("click", { ref: "ref_1" }), call("click", { ref: "ref_1" }), say("never")]);
  const tools = fakeTools();
  const r = await turn(llm, tools);
  ok(r.status === "repeat" && /same click call 3 times in a row/.test(r.text), `stops with a reason (${r.text})`);
  ok(tools.log.length === 2, "the third identical call is not run");
  const last = r.history.at(-1);
  ok(last.role === "tool" && /repeated/.test(last.content), "the unanswered call still gets a tool message");
}
{
  const llm = scriptedLlm([call("click", { ref: "ref_1" }), call("click", { ref: "ref_2" }), call("click", { ref: "ref_1" }), say("ok")]);
  const r = await turn(llm, fakeTools());
  ok(r.status === "done", "the same call that is not in a row is fine");
}

section("step limit");
{
  const replies = [];
  for (let i = 0; i < 10; i++) replies.push(call("find", { query: `q${i}` }));
  const llm = scriptedLlm(replies);
  const tools = fakeTools({ find: (a) => ({ content: [{ type: "text", text: `found ${a.query}` }] }) });
  const r = await turn(llm, tools, { config: { ...baseConfig, maxSteps: 3 } });
  ok(r.status === "step_limit" && /^Stopped after 3 steps/.test(r.text) && /found q2/.test(r.text), `ends with the step count and last state (${r.text})`);
  ok(tools.log.length === 3, "exactly maxSteps tools ran");
  const ids = new Set(r.history.filter((m) => m.role === "assistant" && m.tool_calls).flatMap((m) => m.tool_calls.map((t) => t.id)));
  const answered = new Set(r.history.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
  ok([...ids].every((id) => answered.has(id)), "every tool call in history has an answer, so the next request is valid");
}
{
  const replies = [];
  for (let i = 0; i < 40; i++) replies.push(call("find", { query: `q${i}` }));
  replies.push(say("done"));
  const tools = fakeTools({ find: (a) => ({ content: [{ type: "text", text: `found ${a.query}` }] }) });
  const r = await turn(scriptedLlm(replies), tools, { config: { ...baseConfig, maxSteps: 0 } });
  ok(r.status === "done" && tools.log.length === 40, `maxSteps 0 means no limit (${tools.log.length} steps, ${r.status})`);
}
{
  const llm = scriptedLlm([{ toolCalls: [{ id: "p1", name: "find", arguments: '{"query":"a"}' }, { id: "p2", name: "find", arguments: '{"query":"b"}' }] }]);
  const r = await turn(llm, fakeTools(), { config: { ...baseConfig, maxSteps: 1 } });
  const p2 = r.history.find((m) => m.tool_call_id === "p2");
  ok(r.status === "step_limit" && p2 && /step limit/.test(p2.content), "a parallel call past the limit is answered as not run");
}

section("abort mid-turn");
{
  const ctrl = new AbortController();
  const llm = scriptedLlm([call("read_page", {}), say("never")]);
  const tools = fakeTools({
    read_page: () => {
      ctrl.abort();
      return { content: [{ type: "text", text: "tree" }] };
    }
  });
  const r = await turn(llm, tools, { signal: ctrl.signal });
  ok(r.status === "stopped" && r.text === STOPPED_TEXT && llm.requests.length === 1, "Stop after a tool call ends before the next model request");
  ok(/may still complete/.test(r.text), "says a tool call already sent may still complete");
}
{
  const ctrl = new AbortController();
  const llm = scriptedLlm([
    (req) =>
      new Promise((resolve) => {
        req.signal.addEventListener("abort", () => resolve({ error: { code: "aborted", message: "Stopped." } }));
      })
  ]);
  const p = turn(llm, fakeTools(), { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 5);
  const r = await p;
  ok(r.status === "stopped", "Stop while waiting for the model ends the turn");
}

{
  // A tool call the worker never answers (a hung page, an open prompt): Stop
  // must still end the turn, after a short grace, without the result.
  const ctrl = new AbortController();
  const llm = scriptedLlm([call("click", { ref: "ref_1" }, "h1"), say("never")]);
  const tools = fakeTools({ click: () => new Promise(() => {}) });
  const t0 = Date.now();
  const p = turn(llm, tools, { signal: ctrl.signal, stopGraceMs: 30 });
  setTimeout(() => ctrl.abort(), 5);
  const r = await p;
  ok(r.status === "stopped" && Date.now() - t0 < 1500 && llm.requests.length === 1, "Stop ends the turn even when the running tool call never answers");
  const h1 = r.history.find((m) => m.tool_call_id === "h1");
  ok(h1 && h1.content === STOP_UNKNOWN_TEXT && /may still complete/.test(h1.content), "the unanswered call is recorded as result unknown, so the history stays valid");
}
{
  // A tool call that answers within the grace keeps its real result.
  const ctrl = new AbortController();
  const llm = scriptedLlm([call("click", { ref: "ref_1" }, "g1"), say("never")]);
  const tools = fakeTools({
    click: () =>
      new Promise((resolve) => {
        ctrl.abort();
        setTimeout(() => resolve({ content: [{ type: "text", text: "Clicked late" }] }), 5);
      })
  });
  const r = await turn(llm, tools, { signal: ctrl.signal, stopGraceMs: 500 });
  ok(r.status === "stopped" && r.history.find((m) => m.tool_call_id === "g1").content === "Clicked late", "a call that answers within the grace keeps its result");
}

section("a reply cut off inside a tool call is not run");
{
  const llm = scriptedLlm([
    { toolCalls: [{ id: "t1", name: "type_text", arguments: '{"ref": "ref_2", "text": "Dear Sir, I am writ' }], finishReason: "length" },
    call("type_text", { ref: "ref_2", text: "Hi" }, "t2"),
    say("Typed.")
  ]);
  const tools = fakeTools();
  const r = await turn(llm, tools);
  ok(r.status === "done" && tools.log.length === 1 && tools.log[0].args.text === "Hi", "the cut-off call does not run; the retry does");
  const back = llm.requests[1].messages.find((m) => m.tool_call_id === "t1");
  ok(back && back.content === CUT_OFF_CALL_TEXT && /token limit/.test(back.content), "the model is told the reply was cut off");
}
{
  const llm = scriptedLlm([{ content: '<tool_call>{"name": "open_url", "arguments": {"url": "https://shop.test/che', finishReason: "length" }, say("ok")]);
  const tools = fakeTools();
  await turn(llm, tools);
  ok(tools.log.length === 0, "a cut-off call written in the text does not run either");
}
{
  const llm = scriptedLlm([{ toolCalls: [{ id: "u1", name: "click", arguments: '{"ref": "ref_4"' }], finishReason: "tool_calls" }, say("ok")]);
  const tools = fakeTools();
  await turn(llm, tools);
  ok(tools.log.length === 1 && tools.log[0].args.ref === "ref_4", "a forgotten closing brace on a finished reply is still repaired and run");
}

section("images: vision off and on");
{
  const shot = () => ({ content: [{ type: "text", text: "Captured" }, { type: "image", data: "QUJD", mimeType: "image/jpeg" }] });
  const llm = scriptedLlm([call("scroll", { direction: "down" }), say("ok")]);
  const r = await turn(llm, fakeTools({ scroll: shot }));
  const sent = JSON.stringify(llm.requests[1].messages);
  ok(!sent.includes("image_url") && !sent.includes("QUJD") && sent.includes(VISION_OFF_NOTE.slice(0, 30)), "vision off: the image is replaced by the note and never sent");
  ok(r.history.every((m) => typeof m.content === "string"), "vision off: history holds text only");
}
{
  const config = { ...baseConfig, vision: true };
  const shot = (a, n) => ({ content: [{ type: "text", text: `Captured ${n}` }, { type: "image", data: `IMG${n}`, mimeType: "image/png" }] });
  const llm = scriptedLlm([
    { toolCalls: [{ id: "s1", name: "screenshot", arguments: "{}" }, { id: "s2", name: "find", arguments: '{"query":"x"}' }] },
    call("screenshot", {}, "s3"),
    call("scroll", { direction: "down" }, "s4"),
    say("ok")
  ]);
  await turn(llm, fakeTools({ screenshot: shot, scroll: shot }), { config });
  const second = llm.requests[1].messages;
  const iTool1 = second.findIndex((m) => m.tool_call_id === "s1");
  const iTool2 = second.findIndex((m) => m.tool_call_id === "s2");
  const iImg = second.findIndex((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
  ok(iImg > iTool2 && iTool2 === iTool1 + 1, "vision on: the image follows all tool results of the reply as a user message");
  ok(second[iImg].role === "user" && second[iImg].content[1].image_url.url === "data:image/png;base64,IMG1", "image sent as an image_url data URL");
  const last = llm.requests[3].messages;
  const imgs = last.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image_url");
  ok(imgs.length === 2 && !JSON.stringify(last).includes("IMG1"), "at most the 2 newest images are kept");
}

{
  // Vision was on earlier in this conversation and is off now: the old
  // screenshot must not go out with the next request.
  const history = [
    { role: "user", content: "look" },
    { role: "assistant", content: "", tool_calls: [{ id: "o1", type: "function", function: { name: "screenshot", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "o1", content: "Captured", _tool: "screenshot" },
    { role: "user", content: [{ type: "text", text: "Screenshot from screenshot:" }, { type: "image_url", image_url: { url: "data:image/png;base64,OLDIMAGE" } }], _image: true, _tool: "screenshot" },
    { role: "assistant", content: "I see it." }
  ];
  const llm = scriptedLlm([say("ok")]);
  const r = await turn(llm, fakeTools(), { history, userText: "and now?" });
  const sent = JSON.stringify(llm.requests[0].messages);
  ok(!sent.includes("OLDIMAGE") && !sent.includes("image_url"), "vision switched off: images from earlier turns are not sent");
  ok(!JSON.stringify(r.history).includes("OLDIMAGE"), "and they leave the history");
}
{
  // JSON mode with vision: the tool result and its screenshot are two user
  // messages in the history but one on the wire (roles must alternate).
  const config = { ...baseConfig, vision: true };
  const shot = () => ({ content: [{ type: "text", text: "Captured" }, { type: "image", data: "IMGJ", mimeType: "image/png" }] });
  const llm = scriptedLlm([say('<tool_call>{"name": "screenshot", "arguments": {}}</tool_call>'), say("ok")]);
  await turn(llm, fakeTools({ screenshot: shot }), { config, toolMode: "json" });
  const roles = llm.requests[1].messages.map((m) => m.role).join(",");
  ok(roles === "system,user,assistant,user", `roles alternate on the wire (${roles})`);
  const lastMsg = llm.requests[1].messages.at(-1);
  ok(Array.isArray(lastMsg.content) && lastMsg.content[0].text.startsWith("Tool result (screenshot):") && lastMsg.content.some((p) => p.type === "image_url"), "the result text and the image travel in one user message");
}
{
  // A conversation that began with native tool calls and is now in JSON mode
  // (the server stopped accepting tools): old tool messages go out as text.
  const history = [
    { role: "user", content: "find it" },
    { role: "assistant", content: "", tool_calls: [{ id: "n1", type: "function", function: { name: "find", arguments: '{"query":"x"}' } }] },
    { role: "tool", tool_call_id: "n1", content: "found ref_1", _tool: "find" },
    { role: "assistant", content: "Found." }
  ];
  const llm = scriptedLlm([say("ok")]);
  await turn(llm, fakeTools(), { history, userText: "again", toolMode: "json" });
  const m = llm.requests[0].messages;
  ok(m.every((x) => x.role !== "tool" && !x.tool_calls), "JSON mode sends no role tool message and no tool_calls field");
  ok(m.some((x) => x.role === "assistant" && x.content.includes('<tool_call>{"name": "find"')) && m.some((x) => x.role === "user" && x.content.startsWith("Tool result (find):\nfound ref_1")), "the earlier call and its result are kept as text");
}

section("tool calls written in text, and the JSON-mode fallback");
{
  const llm = scriptedLlm([say('I will search.\n<tool_call>{"name": "find", "arguments": {"query": "login"}}</tool_call>'), say("Found it.")]);
  const tools = fakeTools();
  const r = await turn(llm, tools);
  ok(r.status === "done" && tools.log[0].name === "find" && tools.log[0].args.query === "login", "auto mode runs a call found in the text");
  const back = llm.requests[1].messages.at(-1);
  ok(back.role === "user" && back.content.startsWith("Tool result (find):"), "its result goes back as a user message");
  ok(r.events.some((e) => e.type === "assistant_text" && e.text === "I will search."), "only the prose is shown as assistant text");
}
{
  const llm = scriptedLlm([
    { error: { code: "llm_http_400", message: "HTTP 400: tools param requires --jinja flag" } },
    say('<tool_call>{"name": "find", "arguments": {"query": "x"}}</tool_call>'),
    say("Done.")
  ]);
  const tools = fakeTools();
  const r = await turn(llm, tools);
  ok(r.status === "done" && r.toolMode === "json", "a server that rejects tools: retried in JSON mode, and the mode sticks");
  ok(llm.requests[1].tools === null && llm.requests[2].tools === null, "no tools field after the fallback");
  ok(/<tool_call>\{"name": "TOOL_NAME"/.test(llm.requests[1].messages[0].content) && llm.requests[1].messages[0].content.includes("- find(query: string)"), "the system prompt now lists the tools and the reply format");
  ok(r.events.some((e) => e.type === "mode_changed"), "the UI is told");
}
{
  const llm = scriptedLlm([say('<tool_call>{"name": "find", "arguments": {"query": "x"}}</tool_call>'), say("ok")]);
  const tools = fakeTools();
  await turn(llm, tools, { toolMode: "json" });
  ok(llm.requests[0].tools === null && tools.log.length === 1, "json mode sends no tools and runs text calls");
}
{
  const llm = scriptedLlm([say('{"name": "find", "arguments": {"query": "x"}}')]);
  const tools = fakeTools();
  const r = await turn(llm, tools, { toolMode: "native" });
  ok(tools.log.length === 0 && r.status === "done", "native mode does not read calls from text");
}

section("an LLM error ends the turn with the endpoint");
{
  const llm = scriptedLlm([{ error: { code: "llm_unreachable", message: "Could not reach the model endpoint at http://127.0.0.1:8080/v1. Is the server running?" } }]);
  const r = await turn(llm, fakeTools());
  ok(r.status === "error" && /127\.0\.0\.1:8080/.test(r.text), "unreachable names the endpoint");
  ok(r.events.some((e) => e.type === "error" && e.code === "llm_unreachable"), "an error event");
  const llm2 = scriptedLlm([{ error: { code: "llm_http_500", message: "HTTP 500: boom" } }]);
  const r2 = await turn(llm2, fakeTools());
  ok(r2.status === "error" && /endpoint: http:\/\/127\.0\.0\.1:8080\/v1/.test(r2.text), "other errors get the endpoint appended");
  const llm3 = scriptedLlm([say("")]);
  const r3 = await turn(llm3, fakeTools());
  ok(r3.status === "done" && /empty reply/.test(r3.text), "an empty reply says so");
}

section("permission prompts");
{
  let n = 0;
  const tools = fakeTools({
    click: () => {
      n++;
      if (n < 3) return { content: [{ type: "text", text: "Error [permission_required]: Allow actions on shop.test?" }], isError: true };
      return { content: [{ type: "text", text: "left_click ok" }] };
    }
  });
  const llm = scriptedLlm([call("click", { ref: "ref_1" }), say("Done.")]);
  const r = await turn(llm, tools);
  const waits = r.events.filter((e) => e.type === "waiting_permission");
  ok(r.status === "done" && tools.log.length === 3 && waits.length === 2, "interactive: re-sent while waiting, passes once the tool answers");
  ok(waits[0].text === WAITING_PERMISSION_TEXT, "the waiting message");
  ok(!JSON.stringify(llm.requests[1].messages).includes("permission_required"), "the model never saw the pending prompt");
}
{
  const tools = fakeTools({ click: () => ({ content: [{ type: "text", text: "Error [permission_required]: Allow actions on shop.test?" }], isError: true }) });
  const llm = scriptedLlm([call("click", { ref: "ref_1" }), say("I could not click.")]);
  const r = await turn(llm, tools);
  ok(tools.log.length === 4 && r.status === "done", "after 3 more attempts the error goes to the model");
  ok(JSON.stringify(llm.requests[1].messages).includes("permission_required"), "the model sees it then");
}
{
  const tools = fakeTools({ click: () => ({ content: [{ type: "text", text: "Error [permission_required]: Allow actions on shop.test?" }], isError: true }) });
  const llm = scriptedLlm([call("click", { ref: "ref_1" }), say("never")]);
  const r = await turn(llm, tools, { interactive: false });
  ok(r.status === "needs_permission" && r.text === "needs permission: shop.test" && tools.log.length === 1, "headless: no retry, the turn ends with needs permission: <host>");
}
{
  const ctrl = new AbortController();
  const tools = fakeTools({
    click: () => {
      ctrl.abort();
      return { content: [{ type: "text", text: "Error [permission_required]: Allow?" }], isError: true };
    }
  });
  const llm = scriptedLlm([call("click", { ref: "ref_1" }), say("never")]);
  const r = await turn(llm, tools, { signal: ctrl.signal });
  ok(r.status === "stopped" && tools.log.length === 1, "Stop also ends the permission retries");
}

section("context budget is applied to every request");
{
  const big = "x".repeat(30000);
  const replies = [];
  for (let i = 0; i < 5; i++) replies.push(call("get_text", { n: i }));
  replies.push(say("ok"));
  const llm = scriptedLlm(replies);
  const config = { ...baseConfig, contextTokens: 16384, maxTokens: 1024 };
  await turn(llm, fakeTools({ get_text: () => ({ content: [{ type: "text", text: big }] }) }), { config });
  const worst = Math.max(...llm.requests.map((r) => estimateTokens(r.messages)));
  ok(worst <= budgetTokens(config), `every request fits the budget (${worst} <= ${budgetTokens(config)})`);
  ok(llm.requests.some((r) => r.messages.some((m) => /earlier get_text result removed to save context|cut to save context/.test(m.content))), "old results were trimmed");
  ok(llm.requests.every((r) => r.messages[1].role === "user" && r.messages[1].content === "do the task"), "the first user message survives in every request");
}

section("the key never appears in events or history");
{
  const llm = scriptedLlm([call("read_page", {}), { error: { code: "llm_http_401", message: "HTTP 401: bad key <SET>" } }]);
  const r = await turn(llm, fakeTools());
  ok(!JSON.stringify(r.events).includes(KEY) && !JSON.stringify(r.history).includes(KEY) && !JSON.stringify(llm.requests).includes(KEY), "no key in events, history or messages");
}

done();
