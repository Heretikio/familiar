// The test/_extract.mjs helper (spec 09, section 11).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ok, section, done } from "./_harness.mjs";
import { ROOT, BACKGROUND, extractFunction, extractMethod, compile } from "./_extract.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-extract-"));
const file = path.join(dir, "fixture.js");
fs.writeFileSync(
  file,
  [
    "// function decoy( { in a comment",
    "const x = 1;",
    "function plain(a, b) {",
    "  if (a) { return a + b; }",
    "  return b;",
    "}",
    "async function later(n = {}) {",
    "  const s = \"} not a brace {\";",
    "  const t = `${n.k ?? \"{\"} and } ${`nested ${'}'}`}`;",
    "  const r = /[{}\"']+/g;",
    "  /* } */",
    "  return { s, t, r: r.source };",
    "}",
    "const handlers = {",
    "  async greet(args) {",
    "    return `hi ${args.name}`;",
    "  },",
    "  async other() { return 2; }",
    "};",
    "function broken() {",
    "  if (x) {",
    ""
  ].join("\n")
);

section("paths");
ok(fs.existsSync(path.join(ROOT, "test", "_extract.mjs")), "ROOT is the repository root");
ok(BACKGROUND === path.join(ROOT, "extension", "background.js"), "BACKGROUND points at the worker");

section("extractFunction");
{
  const src = extractFunction("plain", file);
  ok(src.startsWith("function plain(") && src.endsWith("return b;\n}"), "a plain declaration, whole body");
  ok(compile(src, {}, "plain")(2, 3) === 5, "compiles and runs");
  const later = extractFunction("later", file);
  ok(later.startsWith("async function later(") && later.endsWith("r: r.source };\n}"), "async declaration starts at async; braces in defaults, strings, templates, regex and comments are skipped");
  const out = await compile(later, {}, "later")({});
  ok(out.s === "} not a brace {" && out.t === "{ and } nested }", "the extracted async function behaves");
  let msg = "";
  try {
    extractFunction("missing", file);
  } catch (e) {
    msg = e.message;
  }
  ok(/missing/.test(msg) && msg.includes(file), "missing function: error names it and the file");
  msg = "";
  try {
    extractFunction("broken", file);
  } catch (e) {
    msg = e.message;
  }
  ok(/broken/.test(msg) && /balance/.test(msg), "unbalanced braces: error");
  ok(!/decoy/.test(extractFunction("plain", file)), "a name in a comment is not a declaration");
}

section("extractMethod");
{
  const m = extractMethod("greet", file);
  ok(m.startsWith("async greet(args) {") && m.endsWith("}"), "method text, trimmed");
  const obj = compile("", {}, `{ ${m} }`);
  ok(typeof obj.greet === "function", "pastes inside an object literal");
  ok(extractMethod("other", file) === "async other() { return 2; }", "one-line method");
}

section("compile");
{
  const got = compile("const y = a + b;", { a: 1, b: 2 }, "y * 10");
  ok(got === 30, "deps become parameters, returnExpr is returned");
}

fs.rmSync(dir, { recursive: true, force: true });
done();
