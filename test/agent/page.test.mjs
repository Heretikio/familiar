// read_page and get_page_text: budgets, boundary truncation, diff, stale refs,
// defaults from settings, the hidden-text note, R1.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { truncateAtLine, truncateAtWord, diffLines, formatDiff } from "../../extension/familiar/agent/page.js";

section("truncateAtLine never cuts a line");
{
  const text = 'button "A" [ref_1]\nlink "B" [ref_2]\ntextbox "C" [ref_3]\n';
  const t = truncateAtLine(text, 30);
  ok(t.truncated && t.text === 'button "A" [ref_1]', `cut at the last whole line (${JSON.stringify(t.text)})`);
  ok(t.shown === t.text.length && t.total === text.length, "shown and total");
  ok(!truncateAtLine(text, 1000).truncated, "under budget: untouched");
  ok(truncateAtLine("x".repeat(50), 10).text === "", "a single line over budget is dropped, not halved");
  const w = truncateAtWord("alpha beta gamma delta", 12);
  ok(w.text === "alpha beta" && w.truncated, `truncateAtWord cuts at a space (${w.text})`);
}

section("diffLines");
{
  const a = 'button "Save" [ref_1]\nlink "Home" [ref_2]\ntextbox "Q" [ref_3] value="a"\n';
  const b = 'button "Save" [ref_1]\ntextbox "Q" [ref_3] value="ab"\nlink "New" [ref_4]\n';
  const d = diffLines(a, b);
  ok(d.unchanged === 1 && d.removed.length === 2 && d.added.length === 2, "one kept, two gone, two new");
  const out = formatDiff(d);
  ok(out.includes('- link "Home" [ref_2]') && out.includes('+ link "New" [ref_4]') && out.includes("1 lines unchanged."), "formatted with + and - lines");
  ok(formatDiff(diffLines(a, a)).startsWith("No changes since the last read_page"), "no change");
}

function world(tree, opts = {}) {
  let current = tree;
  const w = makeWorld({
    tabs: [{ id: 1, groupId: 10, url: "https://a.test/" }, { id: 2, groupId: -1 }],
    groups: [{ id: 10 }],
    config: opts.config || {},
    content: (tabId, m) => {
      if (m.type === "familiarReadPage") {
        if (m.options.ref_id === "ref_gone") return { result: { staleRef: true, viewport: [800, 600] } };
        const t = typeof current === "function" ? current(m.options) : current;
        return { result: { tree: t, total: t.length, capped: false, viewport: [800, 600] } };
      }
      if (m.type === "familiarPageText") return { result: opts.text };
    }
  });
  install(w.familiar);
  w.finalize();
  w.setTree = (t) => (current = t);
  // The human-check probe after each read (human-check.test.mjs) is not what these tests count.
  const push = w.log.content.push.bind(w.log.content);
  w.log.content.push = (...items) => push(...items.filter((c) => !(c && c.message && c.message.type === "familiarHumanCheck")));
  return w;
}

section("read_page: standard shape, budgets from settings and args");
{
  const lines = Array.from({ length: 50 }, (_, i) => `link "Item number ${i}" [ref_${i + 1}] href="https://a.test/${i}"`).join("\n") + "\n";
  const w = world(lines);
  let r = await w.call("read_page", { tabId: 1 });
  ok(w.text(r) === lines + "\n\nViewport: 800x600", "under budget: tree, blank lines, Viewport line");
  ok(w.log.content[0].message.options.filter === "all", "default filter all");
  r = await w.call("read_page", { tabId: 1, max_chars: 200 });
  const t = w.text(r);
  ok(/\[ref_\d+\] href="https:\/\/a\.test\/\d+"\n\.\.\. \(truncated: showing \d+ of \d+ characters\. Pass a larger max_chars, a smaller depth, filter "interactive", viewport_only, or ref_id to read one part\.\)\n\n\nViewport: 800x600$/.test(t), "truncated at a line with the note, Viewport line kept");
  ok(!/\[ref_\d*$/m.test(t.split("\n... (")[0]), "no half ref");
  const w2 = world(lines, { config: { read_page_default_filter: "interactive", read_page_max_chars: 1000 } });
  r = await w2.call("read_page", { tabId: 1 });
  ok(w2.log.content[0].message.options.filter === "interactive", "default filter from settings");
  ok(/showing \d+ of \d+ characters/.test(w2.text(r)) && w2.text(r).split("\n... (")[0].length <= 1000, "default budget from settings");
  const w3 = world(lines, { config: { read_page_max_chars: "oops" } });
  r = await w3.call("read_page", { tabId: 1 });
  ok(!/truncated/.test(w3.text(r)), "an invalid stored setting falls back to the default (50000)");
  r = await w2.call("read_page", { tabId: 1, filter: "all", viewport_only: true, depth: 4 });
  const opt = w2.log.content[1].message.options;
  ok(opt.filter === "all" && opt.viewport_only === true && opt.depth === 4, "explicit args win and reach the content script");
}

section("read_page: stale ref_id");
{
  const w = world("x\n");
  const r = await w.call("read_page", { tabId: 1, ref_id: "ref_gone" });
  ok(/^Error \[stale_ref\]: ref_id "ref_gone"/.test(w.text(r)) && r.isError === true, "Error [stale_ref]");
  ok(/Next step: Call read_page without ref_id, or find/.test(w.text(r)), "hint");
}

section("read_page: diff");
{
  const w = world('button "Save" [ref_1]\nlink "Home" [ref_2]\n');
  let r = await w.call("read_page", { tabId: 1, diff: true });
  ok(w.text(r).startsWith("(No earlier read_page of this tab with these options to compare with: this is the full tree.)\nbutton"), "first diff: full tree and says so");
  w.setTree('button "Save" [ref_1]\nlink "Away" [ref_3]\n');
  r = await w.call("read_page", { tabId: 1, diff: true });
  const t = w.text(r);
  ok(t.includes('- link "Home" [ref_2]') && t.includes('+ link "Away" [ref_3]') && t.includes("1 lines unchanged."), "second diff: changes only");
  r = await w.call("read_page", { tabId: 1, diff: true, filter: "interactive" });
  ok(w.text(r).startsWith("(No earlier read_page"), "another option set has its own snapshot");
  r = await w.call("read_page", { tabId: 1, diff: true });
  ok(w.text(r).startsWith("No changes since the last read_page"), "nothing changed");
}

section("read_page: R1");
{
  const w = world("x\n");
  const r = await w.call("read_page", { tabId: 2 });
  ok(w.text(r) === "Tab 2 is not in the MCP group.", "exact text");
  ok(w.log.content.length === 0 && !w.chrome._names().some((n) => n.startsWith("debugger.")), "no content message, no debugger call");
}

section("get_page_text: max_chars, word boundary, hidden note");
{
  const body = "word ".repeat(200).trim();
  const w = world("", { text: { title: "T", url: "https://a.test/", sourceTag: "main", text: body, total: body.length, hiddenChars: 0 } });
  let r = await w.call("get_page_text", { tabId: 1 });
  ok(w.text(r) === `Title: T\nURL: https://a.test/\nSource: <main>\n\n${body}`, "under budget: exactly the standard layout");
  r = await w.call("get_page_text", { tabId: 1, max_chars: 1000 });
  ok(w.log.content.at(-1).message.includeHidden === false, "hidden text skipped by default");
  r = await w.call("get_page_text", { tabId: 1, max_chars: 52 });
  const t = w.text(r);
  ok(/\n\nword( word)*\n\.\.\. \(truncated: showing \d+ of 999 characters\. Pass a larger max_chars\.\)$/.test(t), `cut at a word with the note (${t.slice(-80)})`);
  const long = "word ".repeat(300).trim();
  const w2 = world("", { config: { page_text_max_chars: 1000 }, text: { title: "T", url: "u", sourceTag: "body", text: long, total: long.length, hiddenChars: 37 } });
  r = await w2.call("get_page_text", { tabId: 1 });
  ok(/showing \d+ of 1499/.test(w2.text(r)), "default budget from settings");
  ok(w2.text(r).endsWith("(37 characters of hidden text left out. Set page_text_include_hidden=true to include it.)"), "hidden-text note");
  const w3 = world("", { config: { page_text_include_hidden: true }, text: { title: "T", url: "u", sourceTag: "body", text: "hi", total: 2, hiddenChars: 0 } });
  r = await w3.call("get_page_text", { tabId: 1 });
  ok(w3.log.content[0].message.includeHidden === true && !/hidden text/.test(w3.text(r)), "include_hidden passes through, no note");
  r = await w3.call("get_page_text", { tabId: 2 });
  ok(w3.text(r) === "Tab 2 is not in the MCP group." && w3.log.content.length === 1, "R1");
}

done();
