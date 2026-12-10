// The seam: the registry every feature package builds on, and the edits to
// background.js that hand tool dispatch to it.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done, makeWorld } from "./_harness.mjs";
import { ROOT } from "./_extract.mjs";
import { createRegistry, isErrorResult, error, text } from "../extension/familiar/registry.js";

section("tools: define, replace, keep the original reachable");
{
  const w = makeWorld();
  w.familiar.defineTool("hello", async (args) => text(`hello ${args.name}`), "test");
  w.familiar.defineTool("navigate", async (args, meta) => {
    const inner = await w.familiar.original("navigate")(args, meta);
    return text(`[fork] ${inner.content[0].text}`);
  }, "test");
  w.finalize();
  ok(w.text(await w.call("hello", { name: "pi" })) === "hello pi", "a new tool is callable");
  ok(w.text(await w.call("navigate", { url: "https://a.test" })) === "[fork] Navigated to https://a.test.", "a replaced built-in can still call the original");
  ok(isErrorResult(await w.call("nope")), "an unknown tool is an error result, not a throw");
}

section("wrappers: order, filter, and meta pass-through");
{
  const w = makeWorld();
  const trace = [];
  const mk = (id, order, filter) =>
    w.familiar.wrapTools({
      id, order, filter,
      wrap: (name, next) => async (args, meta) => {
        trace.push(`${id}>`);
        const r = await next(args, meta);
        trace.push(`<${id}`);
        return r;
      }
    });
  mk("outer", 900);
  mk("inner", 100);
  mk("only-computer", 500, (name) => name === "computer");
  w.finalize();
  await w.call("navigate", { url: "x" }, { source: "panel", session: "s1" });
  ok(trace.join(" ") === "outer> inner> <inner <outer", `higher order runs outside lower order (${trace.join(" ")})`);
  ok(w.log.tools.at(-1).meta.session === "s1" && w.log.tools.at(-1).meta.source === "panel", "meta reaches the built-in handler through every wrapper");
  trace.length = 0;
  await w.call("computer", { action: "left_click" });
  ok(trace.join(" ") === "outer> only-computer> inner> <inner <only-computer <outer", "a filtered wrapper applies only to the tools it names");
}

section("wrappers can stop a call before it reaches the browser");
{
  const w = makeWorld();
  w.familiar.wrapTools({
    id: "gate", order: 800,
    wrap: (name, next) => async (args, meta) => (name === "navigate" ? error("permission_required", "blocked for the test") : next(args, meta))
  });
  w.finalize();
  const r = await w.call("navigate", { url: "https://a.test" });
  ok(r.isError === true && /^Error \[permission_required\]/.test(w.text(r)), "the gate's structured error is returned");
  ok(!w.reached().includes("navigate"), "the built-in was never reached");
}

section("a throwing handler becomes one error shape");
{
  const w = makeWorld({ builtins: { find: async () => { throw new Error("boom"); } } });
  w.finalize();
  const r = await w.call("find", {});
  ok(isErrorResult(r) && /find failed: boom/.test(w.text(r)), "call() never rejects");
}

section("isErrorResult recognises built-in failure text");
{
  ok(isErrorResult(text("Tab 5 is not in the MCP group.")), "not-in-group");
  ok(isErrorResult(text("Error: Could not extract page text")), "Error: prefix");
  ok(isErrorResult(text("coordinate is required for left_click")), "missing argument");
  ok(isErrorResult(text('Invalid URL: "x y". Could not parse as a valid URL.')), "invalid url");
  ok(!isErrorResult(text("Clicked at (10, 20)")), "a normal result is not an error");
  ok(!isErrorResult(text('Typed "Error handling in Rust"')), "the word Error inside a result is not an error");
  ok(!isErrorResult({ content: [{ type: "image", data: "AAAA", mimeType: "image/jpeg" }] }), "an image-only result is not an error");
}

section("config: catalog entry, default, validation");
{
  const w = makeWorld({ config: { permission_mode: "nonsense" } });
  w.familiar.registerConfig("permission_mode", {
    description: "skip, ask or plan",
    default: "skip",
    validate: (v) => ["skip", "ask", "plan"].includes(v)
  });
  ok(w.core.SETTING_DEFS.permission_mode === "skip, ask or plan", "the setting appears in get_config's catalog");
  ok(w.familiar.config(1).permission_mode === "skip", "an invalid stored value falls back to the default");
  await w.core.storeSetting("permission_mode", "ask", 1);
  ok(w.familiar.config(1).permission_mode === "ask" && w.familiar.config(2).permission_mode === "skip", "a per-tab value wins for that tab only");
}

section("events, native messages, overrides, composite tools");
{
  const r = createRegistry();
  let seen = 0;
  r.on("native:connect", () => { seen++; });
  r.on("native:connect", () => { throw new Error("a bad listener"); });
  r.emit("native:connect");
  ok(seen === 1, "an event reaches its listeners, and a throwing listener is contained");
  let got = null;
  r.onNativeMessage("client_gone", (m) => { got = m.session; });
  ok(r.handleNativeMessage({ type: "client_gone", session: "s9" }) === true && got === "s9", "a claimed native message is consumed");
  ok(r.handleNativeMessage({ type: "tool_request" }) === false, "an unclaimed native message falls through to the worker");
  r.setOverride("isInGroup", async () => true);
  ok(typeof r.getOverride("isInGroup") === "function" && r.getOverride("adoptTab") === null, "overrides are looked up by name");
  r.markComposite("browser_batch");
  ok(r.isComposite("browser_batch") && !r.isComposite("navigate"), "composite tools are marked");
  const m = r.metaFromRequest("h3_17", { session: "abc", sessionName: "research" });
  ok(m.clientId === "3" && m.session === "abc" && m.sessionName === "research" && m.source === "mcp", "request meta carries the client and its stable session");
  ok(r.metaFromRequest("h4_1", {}).session === "client-4", "a host that sends no session still yields a per-client one");
}

section("a module that throws while installing is contained");
{
  const r = createRegistry();
  const quiet = console.error;
  console.error = () => {};
  const good = r.install("good", (o) => o.defineTool("good_tool", async () => text("ok"), "good"));
  const bad = r.install("bad", () => { throw new Error("broken module"); });
  r.wrapTools({ id: "bad-wrapper", order: 1, wrap: () => { throw new Error("broken wrapper"); } });
  const handlers = {};
  r.finalize(handlers);
  console.error = quiet;
  ok(good === true && bad === false, "install reports which modules came up");
  ok(r.modules().find((m) => m.name === "bad").error === "broken module", "the failure is recorded with its reason");
  ok(text("ok").content[0].text === (await r.call("good_tool")).content[0].text, "the healthy module's tool works, despite a broken module and a broken wrapper");
}

section("background.js is wired to the registry");
{
  const src = fs.readFileSync(path.join(ROOT, "extension", "background.js"), "utf8");
  ok(src.includes('import { familiar } from "./familiar/registry.js";'), "imports the registry");
  ok(src.includes("await handler(args, familiar.metaFromRequest(id, msg))"), "passes meta to every handler");
  ok(src.indexOf("familiar.setCore({") < src.indexOf("familiar.finalize(toolHandlers);"), "sets the core before finalizing");
  ok(src.indexOf("familiar.finalize(toolHandlers);") < src.lastIndexOf("connectNativeHost();"), "finalizes before the native host can deliver a request");
  const slots = ["agent", "permissions", "media", "panel", "shortcuts", "sessions"];
  ok(slots.every((s) => src.includes(`// ---- slot: ${s} (`)), "has one slot per work package");
  const a = src.indexOf("// ---- slot: agent (");
  const z = src.indexOf("// ---- end of slots");
  ok(a > src.indexOf("familiar.setCore({") && z < src.indexOf("familiar.finalize(toolHandlers);"), "the slots sit between setCore and finalize");
}

done();
