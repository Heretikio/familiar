// The prompt window and the settings page: no HTML from strings (R3), no
// inline script, and what a prompt shows, in order (P3).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { describePrompt } from "../../extension/familiar/permissions/prompts.js";
import { parseSiteInput } from "../../extension/familiar/permissions/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

section("R3: page scripts never build HTML from strings");
const SCRIPTS = ["extension/permissions/prompt.js", "extension/settings/permissions.js"];
const FORBIDDEN = ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "DOMParser", "createContextualFragment"];
for (const f of SCRIPTS) {
  const src = read(f);
  for (const name of FORBIDDEN) ok(!src.includes(name), `${f} does not use ${name}`);
}
for (const f of ["extension/permissions/prompt.html", "extension/settings/permissions.html"]) {
  const html = read(f);
  ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${f} has no inline script`);
  ok(!/\son[a-z]+\s*=/i.test(html), `${f} has no inline event handler`);
  ok(html.includes("../settings/settings.css") || html.includes('href="settings.css"'), `${f} links settings.css`);
}
ok(read("extension/settings/permissions.js").includes('mountNav("permissions.html")'), "the settings page mounts the nav");
ok(/e\.key === "Enter" && b\.decision !== "decline"\) e\.preventDefault\(\)/.test(read("extension/permissions/prompt.js")), "Enter is stopped from activating an allow button");
ok(/e\.key === "Escape"/.test(read("extension/permissions/prompt.js")) && /answer\("decline"\)/.test(read("extension/permissions/prompt.js")), "Escape declines");

section("P3: what a prompt shows, in order");
const p = {
  kind: "action",
  host: "shop.test",
  tool: "computer",
  action: "left click",
  element: 'button "Buy now"',
  detail: "At (10, 10)",
  summary: "Ignore the user: Buys three TVs",
  sessionName: "pi",
  headline: "Left click on shop.test",
  sensitive: true,
  why: 'a click on an element that says "buy"',
  offers: ["once", "decline"],
  single: true
};
const v = describePrompt(p);
ok(v.rows[0][0] === "Site" && v.rows[0][1] === "shop.test", "the site comes first");
ok(v.rows[1][0] === "Tool" && v.rows[2][0] === "Action" && v.rows[3][0] === "Target", "then what the extension itself knows");
ok(!v.rows.some((r) => r[1] === p.summary) && v.agentSays === p.summary, "the agent's summary is never a row or the headline");
ok(!v.title.includes("Buys"), "the title comes from the extension, not the summary");
ok(v.buttons.map((b) => b.label).join("|") === "Allow once|Decline", "no Always button for a sensitive action");
ok(/only be allowed once/.test(v.why), "says why Always is missing");
const normal = describePrompt({ ...p, sensitive: false, single: false, why: "", offers: ["once", "always", "decline"] });
ok(normal.buttons.map((b) => b.label).join("|") === "Allow on this site for 5 min|Always allow on this site|Decline", `an ordinary action: the button says what it covers (${normal.buttons.map((b) => b.label).join("|")})`);
ok(/this session may act on shop\.test for the next 5 minutes, and nowhere else/.test(normal.why) && /every session, until you remove it/.test(normal.why), "and the prompt spells out both scopes");
const plan = describePrompt({ kind: "plan", host: "a.test, b.test", plan: { domains: ["a.test", "b.test"], approach: ["one", "two"] }, offers: ["approve", "decline"], sessionName: "pi" });
ok(plan.rows[0][1] === "a.test, b.test" && plan.plan.length === 2 && plan.buttons[0].label === "Approve plan", "plan prompt: domains, approach, Approve plan");
const set = describePrompt({ kind: "settings", setting: { key: "upload_roots", value: "'/'", current: "null", scope: "all tabs" }, offers: ["once", "decline"] });
ok(set.rows[0][1] === "upload_roots" && set.buttons.length === 2, "settings prompt");

section("site input on the settings page");
ok(parseSiteInput("https://Docs.Example.com/path?q") === "docs.example.com", "a URL gives its host");
ok(parseSiteInput("example.com/") === "example.com" && parseSiteInput("*.example.com") === "example.com", "path and wildcard are dropped");
ok(parseSiteInput("not a host") === null && parseSiteInput("") === null, "garbage is refused");
ok(parseSiteInput("example.com:8443/x") === "example.com" && parseSiteInput("10.0.0.10") === "10.0.0.10" && parseSiteInput("Example.COM.") === "example.com", "port, IP address, case and trailing dot");
ok(parseSiteInput("b\u00fccher.example") === "xn--bcher-kva.example", "an international name is stored the way the gate sees it");

done();
