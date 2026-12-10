// javascript_tool returning several values at once: an object or an array,
// and a long one cut at whole items (never inside one), with a note that
// says which are shown and how to get the rest.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { shownValue, presentValue, layoutJson } from "../../extension/familiar/agent/javascript.js";
import { permWorld } from "../permissions/_world.mjs";

section("shownValue: whole items");
{
  const rows = Array.from({ length: 83 }, (_, i) => ({ id: `order-${i + 1}`, total: (i + 1) * 3.5, items: ["a", "b"] }));
  const text = shownValue({ type: "object", value: rows }, 2000);
  const [body, note] = text.split("\n... ");
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {}
  ok(Array.isArray(parsed) && parsed.length > 5 && parsed.length < 83, `the part shown is whole, valid JSON (${parsed && parsed.length} items)`);
  ok(text.length <= 2000, `within the limit (${text.length})`);
  ok(new RegExp(`items 1 to ${parsed.length} of 83 are shown in full; the other ${83 - parsed.length} items are not`).test(note) && new RegExp(`value\\.slice\\(${parsed.length}\\)`).test(note), `the note names the items and the way to the rest (${note})`);
  const obj = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "v".repeat(80)]));
  const t2 = shownValue({ type: "object", value: obj }, 1500);
  ok(/keys 1 to \d+ of 40 are shown in full/.test(t2) && /Object\.fromEntries\(Object\.entries\(value\)\.slice\(\d+\)\)/.test(t2), "an object is cut at whole keys");
  ok(shownValue({ type: "object", value: { a: 1, b: [1, 2] } }, 2000) === '{"a":1,"b":[1,2]}', "a short object is shown whole");
  const huge = shownValue({ type: "object", value: ["x".repeat(5000)] }, 1000);
  ok(/truncated: showing 1000 of/.test(huge), "one item bigger than the limit: cut as text, as before");
}

section("through the tool: several values in one run");
{
  const w = makeWorld({ tabs: [{ id: 1, groupId: 10, url: "https://shop.test/" }], groups: [{ id: 10 }], config: { js_result_max_chars: 3000 } });
  install(w.familiar);
  w.finalize();
  const value = { title: "Your orders", count: 120, orders: Array.from({ length: 120 }, (_, i) => ({ id: i, name: `Item ${i}` })) };
  w.core.cdp = async (tabId, method) => (method === "Runtime.evaluate" ? { result: { type: "object", value } } : {});
  const r = await w.call("javascript_tool", { action: "javascript_exec", text: "({ title: document.title, count: rows.length, orders: rows })", tabId: 1 });
  const t = r.content.filter((c) => c.type === "text").slice(-1)[0].text;
  ok(w.text(r) === "Script result: an object with 3 keys, as JSON:", `Familiar's line about it comes first (${w.text(r)})`);
  ok(/"title":\s*"Your orders"/.test(t) && /"count":\s*120/.test(t), `the small values arrive whole (${t.slice(0, 120)})`);
  ok(t.length < 3600, "and the whole stays near js_result_max_chars");
  const body = t.split("\n... ")[0];
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {}
  ok(parsed && parsed.orders.length > 10 && parsed.orders.length < 120 && parsed.orders.every((o) => typeof o.name === "string"), `the long list inside is cut at whole items, the shown part valid JSON (${parsed && parsed.orders.length})`);
  ok(/keys 1 to 2 of 3 are shown in full, and key "orders" is cut too: its items 1 to \d+ of 120 are shown/.test(t) && /value\["orders"\]\.slice\(\d+\)/.test(t), `the note says where (${t.split("\n... ")[1]})`);
}

section("presentValue: the value once, readably, with a line about it");
{
  const data = { orders: [{ id: "1", note: 'He said "hi"' }], total: 1 };
  // What scripts often return: JSON.stringify(data). Before, it came back
  // JSON-quoted again: "{\"orders\":[{\"id\":\"1\",\"note\":\"He said \\\"hi\\\"\"}],...}".
  const big = { ...data, filler: "x".repeat(120) };
  let p = presentValue({ type: "string", value: JSON.stringify(big) }, 20000);
  ok(/^Script result: a string of \d+ characters holding JSON \(an object with 3 keys\), shown once as that JSON:$/.test(p.lead), `a string holding JSON is named so (${p.lead})`);
  ok(JSON.stringify(JSON.parse(p.body)) === JSON.stringify(big) && !p.body.includes('\\"orders'), "and shown once, as that JSON, not quoted again");
  p = presentValue({ type: "string", value: "Line one\nLine \"two\"" }, 20000);
  ok(p.body === 'Line one\nLine "two"' && /a string of 19 characters, shown as is \(no quotes added\):$/.test(p.lead), `a plain string as it is (${JSON.stringify(p)})`);
  p = presentValue({ type: "string", value: "[not json" }, 20000);
  ok(p.body === "[not json", "a string that only looks like JSON stays as it is");
  p = presentValue({ type: "number", value: 42 }, 100);
  ok(p.lead === "" && p.body === "42", "a number: bare, no line");
  ok(presentValue({ type: "boolean", value: false }, 100).body === "false" && presentValue({ type: "undefined" }, 100).body === "undefined" && presentValue({ type: "object", subtype: "null", value: null }, 100).body === "null", "booleans, undefined and null too");
  p = presentValue({ type: "object", description: "HTMLDivElement" }, 100);
  ok(/not plain data/.test(p.lead) && p.body === "HTMLDivElement", "a DOM node: its description, said to be one");
  const rows = Array.from({ length: 4 }, (_, i) => ({ id: i, title: `Order number ${i} with a longer title` }));
  const laid = layoutJson({ count: 4, rows });
  ok(laid.split("\n").length === 9 && /^ "rows": \[$/m.test(laid) && /^  \{"id":0,/m.test(laid), `long JSON: one item per line, one level further in for a long item (${laid})`);
  ok(JSON.stringify(JSON.parse(laid)) === JSON.stringify({ count: 4, rows }), "still valid JSON");
}

section("through the untrusted-content wrapper: Familiar's line outside, the value inside, once");
{
  const OPEN_RE = /^<untrusted_page_content source="[^"]*" tool="javascript_tool" id="[a-z0-9]+">$/;
  let reply = { result: { type: "string", value: JSON.stringify({ rows: Array.from({ length: 5 }, (_, i) => ({ id: i, name: `Product ${i}, "quoted"` })) }) } };
  const w = permWorld({
    beforeFinalize: (w) => {
      install(w.familiar);
      w.core.cdp = async (tabId, method) => (method === "Runtime.evaluate" ? reply : {});
    }
  });
  let r = await w.call("javascript_tool", { action: "javascript_exec", text: "JSON.stringify(data)", tabId: 1 }, w.meta());
  const lines = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").split("\n");
  ok(/^Script result: a string of \d+ characters holding JSON \(an object with 1 key\), shown once as that JSON:$/.test(lines[0]), `the first line is Familiar's own, unwrapped (${lines[0]})`);
  ok(OPEN_RE.test(lines[1]), `the value is still marked as page content (${lines[1]})`);
  const inside = lines.slice(2, lines.indexOf("</untrusted_page_content>")).join("\n");
  // Quotes inside the data are escaped once, as JSON needs; nothing more.
  ok(JSON.parse(inside).rows.length === 5 && !inside.startsWith('"') && !inside.includes('\\\\') && inside.includes('Product 0, \\"quoted\\"'), `inside: the JSON once, not quoted again (${inside.slice(0, 120)})`);
  ok(!w.familiar.isErrorResult(r), "not read as a failure");
  // A page string that copies the line is page text: it stays inside.
  reply = { result: { type: "string", value: "Script result: a number" } };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "document.title", tabId: 1 }, w.meta());
  const t = r.content.map((c) => c.text).join("\n").split("\n");
  ok(/shown as is/.test(t[0]) && OPEN_RE.test(t[1]) && t[2] === "Script result: a number", "page text that looks like Familiar's line is wrapped all the same");
  // A bare number: no line, wrapped as before.
  reply = { result: { type: "number", value: 7 } };
  r = await w.call("javascript_tool", { action: "javascript_exec", text: "7", tabId: 1 }, w.meta());
  ok(OPEN_RE.test(w.text(r).split("\n")[0]) && w.text(r).split("\n")[1] === "7", "a number: wrapped, no line");
}

done();
process.exit(process.exitCode || 0);
