// javascript_tool (replMode, cap, error position) and the console / network
// readers (redaction, caps, both lists emptied on a site change so only the
// current site is returned), each with its R1 check.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { capResult, formatException } from "../../extension/familiar/agent/javascript.js";
import { redactUrl, isSecretParam, capLines, siteChanged } from "../../extension/familiar/agent/logs.js";

const TABS = { tabs: [{ id: 1, groupId: 10, url: "https://shop.test/cart" }, { id: 2, groupId: -1, url: "https://mail.test/" }], groups: [{ id: 10 }] };

function world(opts = {}) {
  const w = makeWorld({ ...TABS, ...opts });
  install(w.familiar);
  w.finalize();
  return w;
}
// The value block of a result (after Familiar's own line about it, if any).
const valueOf = (r) => r.content.filter((c) => c.type === "text").slice(-1)[0].text;
const sent = (w, method) => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === method);

section("javascript_tool: replMode, value, cap, errors");
{
  let reply = { result: { type: "number", value: 42 } };
  const w = world({ cdp: (tabId, method) => (method === "Runtime.evaluate" ? reply : {}) });
  let r = await w.call("javascript_tool", { action: "javascript_exec", text: "await Promise.resolve(42)", tabId: 1 });
  const ev = sent(w, "Runtime.evaluate")[0];
  ok(ev && ev.args[2].replMode === true && ev.args[2].awaitPromise === true, "replMode and awaitPromise reach CDP");
  ok(w.text(r) === "42", "value printed as JSON");
  reply = { result: { type: "string", value: "x".repeat(30000) } };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "big", tabId: 1 });
  // A string is shown as is (no JSON quotes), under a line that says so.
  ok(/^Script result: a string of 30000 characters, shown as is/.test(w.text(r)) && valueOf(r).length < 20200 && /\.\.\. \(truncated: showing 20000 of 30000 characters/.test(valueOf(r)), "capped at js_result_max_chars (default 20000)");
  reply = { exceptionDetails: { text: "Uncaught", lineNumber: 2, columnNumber: 4, exception: { description: "ReferenceError: foo is not defined\n    at <anonymous>:3:5" } } };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "1\n2\nfoo", tabId: 1 });
  ok(w.text(r) === "Error: ReferenceError: foo is not defined (line 3, column 5)" && r.isError === true, `error with line and column, flagged isError (${w.text(r)})`);
  reply = { exceptionDetails: { text: "Uncaught", lineNumber: 0, columnNumber: 0, stackTrace: { callFrames: [{ url: "https://shop.test/lib.js", lineNumber: 40, columnNumber: 2 }, { url: "", lineNumber: 2, columnNumber: 0 }] }, exception: { description: "ReferenceError: bar is not defined" } } };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "1\n2\nbar", tabId: 1 });
  ok(w.text(r) === "Error: ReferenceError: bar is not defined (line 3, column 1)", `the frame in the evaluated code gives the line (${w.text(r)})`);
  reply = { result: { type: "undefined" } };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "void 0", tabId: 1 });
  ok(w.text(r) === "undefined", "undefined is shown as text");
  w.chrome._reset();
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "1", tabId: 2 });
  ok(w.text(r) === "Tab 2 is not in the MCP group." && !w.chrome._names().some((n) => n.startsWith("debugger.")), "R1: no debugger call for a tab outside the group");
  ok(capResult("abc", 10) === "abc" && formatException({ text: "x" }) === "Error: x", "pure helpers");
  ok(formatException({ exception: { description: "Error: BENCH-THROW\n    at <anonymous>:1:7" } }) === "Error: BENCH-THROW (line 1, column 7)", "a plain Error is not shown as Error: Error:");
}
section("javascript_tool: Familiar's own failures are structured errors");
{
  let fail = null;
  const w = world({
    cdp: (tabId, method) => {
      if (method === "Runtime.evaluate") {
        if (fail === "evaluate") throw new Error("CDP Runtime.evaluate timed out after 20000 ms without an answer");
        return { result: { type: "object", subtype: "promise", className: "Promise", objectId: "p1" } };
      }
      if (method === "Runtime.awaitPromise") {
        if (fail === "await") throw new Error("CDP Runtime.awaitPromise timed out after 20000 ms without an answer");
        if (fail === "gone") throw new Error("CDP Runtime.awaitPromise: Cannot find context with specified id");
        return { result: { type: "string", value: "ok" } };
      }
      return {};
    }
  });
  fail = "await";
  let r = await w.call("javascript_tool", { action: "javascript_exec", text: "new Promise(() => {})", tabId: 1 });
  ok(
    r.isError === true &&
      w.text(r).startsWith("Error [script_timeout]: The script's promise did not settle within 20 s (timed out after 20000 ms), so Familiar stopped waiting. The script itself was NOT stopped: it may still be running in the page and changing it") &&
      /Check the page's current state before running anything again, and do not simply rerun the same script\./.test(w.text(r)) &&
      /Next step: Give a slow script more time with timeout_s \(up to 120 s\), or split the work into smaller batches\./.test(w.text(r)) &&
      /window\.__progress/.test(w.text(r)) &&
      /Pages in a hidden or background tab run timers slowly/.test(w.text(r)),
    `a promise that does not settle: says the script may still be running, and the way forward (${w.text(r)})`
  );
  ok(!/Runtime\.awaitPromise|CDP/.test(w.text(r)), "no protocol jargon");
  ok(/timed out after 20000 ?ms/.test(w.text(r)), "the exact limit is named (the bench's js.eval_cap reads it)");
  fail = "evaluate";
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "while (true) {}", tabId: 1 });
  ok(/^Error \[script_timeout\]: The script did not finish \(or its promise did not settle\) within 20 s \(timed out after 20000 ms\)/.test(w.text(r)), `a script that never returns: the same, worded for it (${w.text(r).split("\n")[0]})`);
  fail = "gone";
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "p", tabId: 1 });
  ok(/^Error \[script_not_run\]: Familiar could not run the script: /.test(w.text(r)) && r.isError === true, "another CDP failure: a structured error too");
}

section("javascript_tool: timeout_s, a longer wait per call");
{
  const calls = [];
  const w = world();
  let answer = () => ({ result: { type: "number", value: 1 } });
  w.core.cdp = async (tabId, method, params, opts) => {
    calls.push({ method, params, opts });
    return method === "Runtime.evaluate" ? answer(params, opts) : {};
  };
  let r = await w.call("javascript_tool", { action: "javascript_exec", text: "1", tabId: 1 });
  let ev = calls.find((c) => c.method === "Runtime.evaluate");
  // The tool waits timeout_s itself (javascript-store.test.mjs); the debugger
  // call is followed in the background for up to 30 minutes, so a script that
  // outlives the wait still has its value kept.
  ok(w.text(r) === "1" && !("timeout" in ev.params) && ev.opts && ev.opts.limitMs === 1800000 && ev.opts.follow === true, `default: followed up to 30 min, no browser-side timeout (${JSON.stringify(ev.opts)})`);
  ok(ev.params.allowUnsafeEvalBlockedByCSP === true, "the debugger's evaluation is not held to the page's CSP");
  calls.length = 0;
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "1", tabId: 1, timeout_s: 90 });
  ev = calls.find((c) => c.method === "Runtime.evaluate");
  ok(w.text(r) === "1" && ev.opts.limitMs === 1800000, "timeout_s 90 is accepted");
  calls.length = 0;
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "1", tabId: 1, timeout_s: "45" });
  ev = calls.find((c) => c.method === "Runtime.evaluate");
  ok(ev && w.text(r) === "1", "a number sent as a string is accepted");
  for (const bad of [0, 121, -5, "soon", 1e9]) {
    calls.length = 0;
    r = await w.call("javascript_tool", { action: "javascript_exec", text: "1", tabId: 1, timeout_s: bad });
    ok(r.isError === true && /^Error \[invalid_args\]: timeout_s must be a number of seconds from 1 to 120\./.test(w.text(r)) && calls.length === 0, `timeout_s ${JSON.stringify(bad)} is refused and nothing runs`);
  }
  // The promise wait gets what is left of the budget.
  calls.length = 0;
  answer = () => ({ result: { type: "object", subtype: "promise", className: "Promise", objectId: "p9" } });
  w.core.cdp = async (tabId, method, params, opts) => {
    calls.push({ method, params, opts });
    if (method === "Runtime.evaluate") return answer();
    if (method === "Runtime.awaitPromise") throw new Error(`CDP Runtime.awaitPromise timed out after ${opts.limitMs} ms without an answer`);
    return {};
  };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "slowLoop()", tabId: 1, timeout_s: 60 });
  const aw = calls.find((c) => c.method === "Runtime.awaitPromise");
  ok(aw && aw.opts.follow === true && aw.opts.limitMs <= 1800000 && aw.opts.limitMs > 1790000, `the promise is followed for what is left of the 30 minutes (${aw && aw.opts.limitMs})`);
  ok(/^Error \[script_timeout\]: The script's promise did not settle within 60 s \(timed out after 60000 ms\)/.test(w.text(r)), `the message names the caller's limit, not the internal one (${w.text(r).split("\n")[0]})`);
  ok(/NOT stopped: it may still be running in the page/.test(w.text(r)), "and says the script may still be running");
  // The browser stopped a script that never paused.
  w.core.cdp = async (tabId, method) => {
    if (method === "Runtime.evaluate") throw new Error("Execution was terminated");
    return {};
  };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "while (true) {}", tabId: 1 });
  ok(
    r.isError === true && /^Error \[script_stopped\]: The page was still busy running the script after 20 s \(timed out after 20000 ms\), so Familiar had the browser stop it part way\./.test(w.text(r)) &&
      /Whatever it changed before that stays changed/.test(w.text(r)),
    `a runaway synchronous script: stopped, and said so (${w.text(r).split("\n")[0]})`
  );
}

section("javascript_tool: a page CSP refusing eval inside the script gets a note");
{
  const w = world({ cdp: (tabId, method) => (method === "Runtime.evaluate" ? { exceptionDetails: { text: "Uncaught", exception: { description: "EvalError: Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src 'self'\"." } } } : {}) });
  const r = await w.call("javascript_tool", { action: "javascript_exec", text: 'eval("1")', tabId: 1 });
  ok(r.isError === true && /^Error: EvalError: Refused to evaluate/.test(w.text(r)) && /\nNote: this page's Content Security Policy refuses code built from strings/.test(w.text(r)), "the page's error, then the note");
  const w2 = world({ cdp: (tabId, method) => (method === "Runtime.evaluate" ? { exceptionDetails: { text: "Uncaught", exception: { description: "EvalError: my own" } } } : {}) });
  const r2 = await w2.call("javascript_tool", { action: "javascript_exec", text: "x", tabId: 1 });
  ok(!/Note:/.test(w2.text(r2)), "an EvalError that is not about the policy gets no note");
}

{
  // A promise as the last expression is awaited; any other object is read by value.
  const seen = [];
  const w = world({
    cdp: (tabId, method, params) => {
      seen.push(method);
      if (method === "Runtime.evaluate") {
        return params.expression === "{p\n}" ? { result: { type: "object", subtype: "promise", className: "Promise", objectId: "o1" } } : { result: { type: "object", className: "Object", objectId: "o2" } };
      }
      if (method === "Runtime.awaitPromise") return { result: { type: "string", value: "late" } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { a: 1 } } };
      return {};
    }
  });
  let r = await w.call("javascript_tool", { action: "javascript_exec", text: "p", tabId: 1 });
  ok(valueOf(r) === "late" && seen.includes("Runtime.awaitPromise"), `a promise result is awaited (${valueOf(r)})`);
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "o", tabId: 1 });
  ok(valueOf(r) === '{"a":1}' && seen.includes("Runtime.callFunctionOn"), `an object comes back by value (${valueOf(r)})`);
  await new Promise((res) => setTimeout(res, 0));
  ok(seen.includes("Runtime.releaseObjectGroup"), "the remote objects are released");
}
{
  const w = world({ config: { js_result_max_chars: 500 }, cdp: () => ({ result: { type: "string", value: "y".repeat(800) } }) });
  const r = await w.call("javascript_tool", { action: "javascript_exec", text: "s", tabId: 1 });
  ok(/showing 500 of 800/.test(valueOf(r)), "cap from settings");
}

section("redaction");
{
  ok(redactUrl("https://a.test/cb?code=abc123&state=xyz") === "https://a.test/cb?code=REDACTED&state=xyz", "code= redacted, state kept");
  ok(redactUrl("https://user:pa55@a.test/x") === "https://REDACTED@a.test/x", "user:pass@ redacted");
  ok(redactUrl("https://a.test/?access_token=t&apiKey=k&X-Amz-Signature=s&page=2") === "https://a.test/?access_token=REDACTED&apiKey=REDACTED&X-Amz-Signature=REDACTED&page=2", "token, camelCase key, signature");
  ok(redactUrl("https://a.test/#id_token=abc&x=1") === "https://a.test/#id_token=REDACTED&x=1", "fragment tokens too");
  ok(redactUrl("https://a.test/?zipcode=12345&design=1") === "https://a.test/?zipcode=12345&design=1", "zipcode and design are not secrets");
  ok(isSecretParam("sessionId") && isSecretParam("PASSWORD") && isSecretParam("apikey") && !isSecretParam("keyword"), "isSecretParam");
  ok(redactUrl("not a url ?token=1") === "not a url ?token=REDACTED", "works on non-URLs without throwing");
}

section("caps");
{
  const c = capLines(["a".repeat(10), "b".repeat(10), "c".repeat(10)], 25);
  ok(c.lines.length === 2 && c.lines[0][0] === "b" && c.omitted === 1, "newest lines kept, count of the rest");
}

section("read_console_messages: current site only, caps, R1");
{
  const w = world();
  const fill = () =>
    w.core.consoleMessages.set(1, [
      { level: "log", text: "inline script", url: "https://shop.test/cart" },
      // The url of a console entry is the script or resource it came from.
      // A bundle on a CDN and a failed API call are this page's own messages.
      { level: "log", text: "app bundle on a cdn", url: "https://cdn.shopassets.test/app.js" },
      { level: "error", text: "Failed to load resource: 404", url: "https://api.shop-backend.test/v1/cart?token=SECRET9" },
      { level: "error", text: "no url", url: "" },
      { level: "log", text: "z".repeat(900), url: "" }
    ]);
  fill();
  let r = await w.call("read_console_messages", { tabId: 1 });
  let t = w.text(r);
  ok(t.includes("inline script") && t.includes("app bundle on a cdn") && t.includes("Failed to load resource") && t.includes("no url"), "messages from scripts and resources on other hosts are still this page's messages");
  ok(t.includes("token=REDACTED") && !t.includes("SECRET9"), "auth values in a console entry's URL are redacted");
  ok(t.split("\n").every((l) => l.length <= 500), "each entry capped at 500");
  ok(sent(w, "Console.enable").length === 1 && sent(w, "Runtime.enable").length === 1, "Console and Runtime domains enabled");
  r = await w.call("read_console_messages", { tabId: 1, onlyErrors: true, pattern: "no url" });
  ok(w.text(r) === "Console messages (1):\n[error] no url", "onlyErrors and pattern");
  // Same site: kept. Another site: emptied, so the new site never sees the old one's log.
  w.chrome._events.tabsUpdated._emit(1, { url: "https://shop.test/checkout" }, {});
  ok(w.core.consoleMessages.get(1).length === 5, "a navigation on the same host keeps the console list");
  w.chrome._events.tabsUpdated._emit(1, { status: "loading" }, {});
  ok(w.core.consoleMessages.get(1).length === 5, "an update without a URL changes nothing");
  w.chrome._events.tabsUpdated._emit(1, { url: "https://elsewhere.test/" }, {});
  ok(w.core.consoleMessages.get(1).length === 0, "a move to another host empties the console list");
  r = await w.call("read_console_messages", { tabId: 1 });
  ok(w.text(r) === "No console messages matching the pattern.", "nothing of the previous site is returned");
  const many = Array.from({ length: 300 }, (_, i) => ({ level: "log", text: `message ${i} ${"q".repeat(100)}`, url: "" }));
  w.core.consoleMessages.set(1, many);
  r = await w.call("read_console_messages", { tabId: 1, limit: 300 });
  ok(w.text(r).length < 20300 && /\(\d+ more entries not shown: narrow the pattern or lower the limit\)$/.test(w.text(r)), "total capped at log_max_chars with the note");
  ok(w.text(r).includes("message 299 ") && !w.text(r).includes("message 0 "), "the newest entries are the ones kept");
  w.chrome._reset();
  r = await w.call("read_console_messages", { tabId: 2 });
  ok(w.text(r) === "Tab 2 is not in the MCP group." && !w.chrome._names().some((n) => n.startsWith("debugger.")), "R1");
}
{
  // A worker that has not seen the tab's host yet (it restarted, or another
  // module turned the domain on): the first URL change counts as a move.
  const w = world();
  w.core.consoleMessages.set(1, [{ level: "log", text: "from before", url: "" }]);
  w.core.networkRequests.set(1, [{ method: "GET", url: "https://old.test/", status: 200 }]);
  w.chrome._events.tabsUpdated._emit(1, { url: "https://new.test/" }, {});
  ok(w.core.consoleMessages.get(1).length === 0 && w.core.networkRequests.get(1).length === 0, "unknown previous host: both lists emptied");
  ok(siteChanged(undefined, "a.test") && siteChanged("a.test", "b.test") && !siteChanged("a.test", "a.test"), "siteChanged pure helper");
}

section("read_network_requests: redaction, urlPattern on the redacted URL, site change, R1");
{
  const w = world();
  w.core.networkRequests.set(1, [
    { method: "GET", url: "https://shop.test/api?token=SECRET1", status: 200, mimeType: "application/json" },
    { method: "POST", url: "https://shop.test/login", status: 0 }
  ]);
  let r = await w.call("read_network_requests", { tabId: 1 });
  const t = w.text(r);
  ok(t.includes("GET https://shop.test/api?token=REDACTED \u2192 200 [application/json]") && !t.includes("SECRET1"), "token redacted, standard line format");
  ok(t.includes("POST https://shop.test/login (pending)"), "pending request line");
  r = await w.call("read_network_requests", { tabId: 1, urlPattern: "SECRET1" });
  ok(w.text(r) === "No network requests matching the pattern.", "urlPattern cannot match a redacted secret");
  r = await w.call("read_network_requests", { tabId: 1, urlPattern: "token=REDACTED" });
  ok(/Network requests \(1\)/.test(w.text(r)), "urlPattern matches the redacted URL");
  // Same site: kept. Other site: emptied.
  w.chrome._events.tabsUpdated._emit(1, { url: "https://shop.test/other" }, {});
  ok(w.core.networkRequests.get(1).length === 2, "same-host navigation keeps the list");
  w.chrome._events.tabsUpdated._emit(1, { url: "https://elsewhere.test/" }, {});
  ok(w.core.networkRequests.get(1).length === 0, "a move to another host empties the list");
  w.chrome._reset();
  r = await w.call("read_network_requests", { tabId: 2 });
  ok(w.text(r) === "Tab 2 is not in the MCP group." && !w.chrome._names().some((n) => n.startsWith("debugger.")), "R1");
}

done();
