// javascript_tool runs each script in a scope of its own: checked against a
// real V8 through node's own inspector (the same Runtime.evaluate with
// replMode that Chrome answers), and through the tool with a recording cdp.
import inspector from "node:inspector/promises";
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { scopedSource, formatException } from "../../extension/familiar/agent/javascript.js";

const session = new inspector.Session();
session.connect();
/** Evaluate as javascript_tool does (replMode, awaitPromise), by value. */
async function run(code) {
  const { source } = scopedSource(code);
  const r = await session.post("Runtime.evaluate", { expression: source, replMode: true, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) return { error: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text };
  return { value: r.result.value };
}

section("a real V8: const and let do not outlive the call");
{
  let r = await run("let x = 1; const items = [1, 2]; items.length + x");
  ok(r.value === 3, `the final expression is the value (${JSON.stringify(r)})`);
  r = await run("const x = 'again'; let items = 'fine'; x + ' ' + items");
  ok(r.value === "again fine", `the same names declared again, as other kinds (${JSON.stringify(r)})`);
  r = await run("typeof x + ',' + typeof items");
  ok(r.value === "undefined,undefined", `nothing left behind (${JSON.stringify(r)})`);
  r = await run("class Row {}; typeof Row");
  ok(r.value === "function" && (await run("typeof Row")).value === "undefined", "a class is scoped too");
}

section("a real V8: top-level await, a trailing comment, and window on purpose");
{
  let r = await run("const a = await Promise.resolve(20);\nlet t = 0; for (const n of [1, 2]) t += await Promise.resolve(n);\na + t");
  ok(r.value === 23, `await at the top, in a loop too (${JSON.stringify(r)})`);
  r = await run("21 * 2 // the answer");
  ok(r.value === 42, `a script ending in a line comment (${JSON.stringify(r)})`);
  await run("globalThis.kept = { n: 7 }");
  r = await run("kept.n");
  ok(r.value === 7, "what a script puts on window (globalThis here) is there for the next call");
  r = await run("({ a: 1, b: [2, 3] })");
  ok(JSON.stringify(r.value) === '{"a":1,"b":[2,3]}', "an object literal in parentheses still comes back");
  r = await run("if (true) { 'from a branch' }");
  ok(r.value === "from a branch", "the completion value of a statement is kept, as at the top level");
  delete globalThis.kept;
}

section("errors: the line is true, the column on line 1 does not count the scope");
{
  const { shift } = scopedSource("x");
  ok(shift === 1, "one character in front of the code");
  const r = await session.post("Runtime.evaluate", { expression: scopedSource("null.f").source, replMode: true });
  const shown = formatException(r.exceptionDetails, shift);
  // V8 points at the property read: "f" is the 6th character of "null.f".
  ok(/TypeError/.test(shown) && /\(line 1, column 6\)$/.test(shown), `position of an error on the first line (${shown})`);
  ok(/\(line 1, column 7\)$/.test(formatException(r.exceptionDetails)), "without the shift it would be one too far");
  const r2 = await session.post("Runtime.evaluate", { expression: scopedSource("1;\n  null.g").source, replMode: true });
  ok(/\(line 2, column 8\)$/.test(formatException(r2.exceptionDetails, shift)), `the second line is untouched (${formatException(r2.exceptionDetails, shift)})`);
}
session.disconnect();

section("through the tool: the code reaches the page inside its block");
{
  const w = makeWorld({ tabs: [{ id: 1, groupId: 10, url: "https://shop.test/" }], groups: [{ id: 10 }], cdp: (t, m) => (m === "Runtime.evaluate" ? { result: { type: "number", value: 1 } } : {}) });
  install(w.familiar);
  w.finalize();
  await w.call("javascript_tool", { action: "javascript_exec", text: "const x = 1; x", tabId: 1 });
  const ev = w.chrome._calls.find((c) => c.name === "debugger.sendCommand" && c.args[1] === "Runtime.evaluate");
  ok(ev && ev.args[2].expression === "{const x = 1; x\n}", `wrapped (${ev && JSON.stringify(ev.args[2].expression)})`);
}

done();
process.exit(process.exitCode || 0);
