// find: the pure scoring functions from content.js over hand-built
// descriptors, and the find tool's output format.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { extractFunction, compile } from "../_extract.mjs";
import { CONTENT_JS } from "./_fakedom.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { formatFind } from "../../extension/familiar/agent/find.js";

const src = ["familiarParseQuery", "familiarScoreCandidate", "familiarRankCandidates"].map((n) => extractFunction(n, CONTENT_JS)).join("\n");
const { parse, score, rank } = compile(src, {}, "{ parse: familiarParseQuery, score: familiarScoreCandidate, rank: familiarRankCandidates }");

const D = (o) => ({ tag: "div", role: "", name: "", placeholder: "", ariaLabel: "", title: "", type: "", text: "", interactive: false, parent: -1, ...o });

section("query parsing");
{
  const q = parse("the Login button");
  ok(q.words.join(",") === "login" && q.roles.map((r) => r.word).join(",") === "button", "filler dropped, role word split out");
  const q2 = parse("search box");
  ok(q2.words.length === 0 && q2.roles.length === 2, "search and box are role words");
  const q3 = parse("organic mango");
  ok(q3.words.join(",") === "organic,mango" && !q3.roles.length, "plain words");
}

section("scoring");
{
  const q = parse("login button");
  const btn = D({ tag: "button", role: "button", name: "Login", text: "Login", interactive: true });
  const link = D({ tag: "a", role: "link", name: "Login", text: "Login", interactive: true });
  const para = D({ tag: "p", text: "Please login to continue" });
  ok(score(q, btn) > score(q, link), "role word prefers the button over a link with the same name");
  ok(score(q, link) > 0, "a link still matches (role words add score, they do not filter)");
  ok(score(q, btn) > score(q, para), "interactive exact name beats text in a paragraph");
  ok(score(parse("login help"), btn) === 0, "every non-role word must match");
  ok(score(parse("search"), D({ tag: "button", role: "button", name: "Search", interactive: true })) > 0, "a role word that is also the name matches by name");
  ok(score(parse("button"), D({ tag: "span", name: "" })) === 0, "role-only query needs the role");
  ok(score(parse("email field"), D({ tag: "input", role: "textbox", placeholder: "Email address", interactive: true })) > 0, "placeholder counts, field maps to textbox");
  ok(score(parse("submit"), D({ tag: "input", role: "button", type: "submit", interactive: true })) > 0, "type counts");
  ok(score(parse("sign in"), D({ tag: "button", role: "button", name: "Sign in", interactive: true })) > score(parse("sign in"), D({ tag: "button", role: "button", name: "Sign in with Google", interactive: true })), "exact name beats a longer name");
  // "in" and "up" are handled differently by the word match ("in" is filler),
  // so the phrase as typed has to decide between these two.
  const signIn = D({ tag: "a", role: "link", name: "Sign in", interactive: true });
  const signUp = D({ tag: "a", role: "link", name: "Sign up", interactive: true });
  ok(parse("sign in button").literal === "sign in", "literal: the query without its role words, filler kept");
  ok(score(parse("sign in"), signIn) > score(parse("sign in"), signUp), '"sign in" prefers "Sign in" over "Sign up"');
  ok(score(parse("sign in button"), signIn) > score(parse("sign in button"), signUp), "also with a role word in the query");
  ok(score(parse("sign in"), signUp) > 0, "the other one still matches on its word");
  ok(parse("the sign in button").literal === "sign in", "literal: a leading article is dropped");
  ok(score(parse("the Sign in button"), signIn) > score(parse("the Sign in button"), signUp), "a leading filler word does not change the ranking");
}

section("ranking: deepest match, interactive ancestor, cap at 20");
{
  const q = parse("login");
  const descs = [
    D({ tag: "html", text: "" }), // 0, does not match (its text is too long)
    D({ tag: "form", text: "Login", parent: 0 }), // 1
    D({ tag: "div", text: "Login", parent: 1 }), // 2
    D({ tag: "button", role: "button", name: "Login", text: "Login", interactive: true, parent: 2 }), // 3
    D({ tag: "span", text: "Login", parent: 3 }) // 4
  ];
  const r = rank(q, descs, 20);
  ok(r.picked.length === 1 && r.picked[0] === 3, `only the button survives (${r.picked})`);
  const many = Array.from({ length: 30 }, (_, i) => D({ tag: "a", role: "link", name: `Item ${i}`, interactive: true }));
  const r2 = rank(parse("item"), many, 20);
  ok(r2.picked.length === 20 && r2.more === true, "capped at 20 with more=true");
  ok(r2.picked[0] === 0, "ties keep document order");
  const r3 = rank(parse("organic mango smoothie"), [D({ tag: "h2", role: "heading", name: "Organic mango" })], 20);
  ok(r3.picked.length === 1 && r3.relaxed === true, "no full match: a one-word-short match is offered, marked relaxed");
}

section("find tool output (built-in format)");
{
  const out = formatFind("log in", [{ ref: "ref_3", role: "button", name: 'Log\nin "now"', coordinates: [5, 6], offViewport: true }], true);
  ok(out.startsWith('Found 1 element(s) matching "log in":\n\n[ref_3] button "Log in \'now\'" at (5, 6) [OFF-VIEWPORT]'), "line format, name on one line");
  ok(out.includes("More than 20 matches: showing the best 20. Use a more specific query."), "more-than-20 note");
  ok(out.includes("Note: entries marked [OFF-VIEWPORT]"), "off-viewport note");
  ok(formatFind("x", [], false) === 'No elements found matching "x"', "no match text");
  const one = [{ ref: "ref_1", role: "heading", name: "Organic mango", coordinates: [1, 1], offViewport: false }];
  ok(!formatFind("organic mango", one, false).includes("all but one word"), "a full match carries no partial-match line");
  ok(formatFind("organic mango smoothie", one, false, true).includes("No element matches every word of the query: these match all but one word."), "a relaxed match says it is partial");
}

section("find tool: content message, R1");
{
  const w = makeWorld({
    tabs: [{ id: 1, groupId: 10 }, { id: 2, groupId: -1 }],
    groups: [{ id: 10 }],
    content: (tabId, m) =>
      m.type === "familiarFind" ? { result: { results: [{ ref: "ref_1", role: "button", name: "Go", coordinates: [1, 2], offViewport: false }], more: false, relaxed: m.query.includes("now") } } : undefined
  });
  install(w.familiar);
  w.finalize();
  const r = await w.call("find", { tabId: 1, query: "go button" });
  ok(w.text(r).includes('[ref_1] button "Go" at (1, 2)'), "formats the content result");
  ok(!w.text(r).includes("all but one word"), "full match: no partial-match line");
  const partial = await w.call("find", { tabId: 1, query: "go now" });
  ok(w.text(partial).includes("these match all but one word"), "the relaxed flag from the content script reaches the output");
  ok(w.log.content[0].message.type === "familiarFind" && w.log.content[0].message.query === "go button", "sends familiarFind with the query");
  w.chrome._reset();
  const n = w.log.content.length;
  const out = await w.call("find", { tabId: 2, query: "go" });
  ok(w.text(out) === "Tab 2 is not in the MCP group.", "R1: tab outside the group");
  ok(w.log.content.length === n && !w.chrome._names().some((x) => x.startsWith("debugger.")), "R1: no content message, no debugger call");
}

done();
