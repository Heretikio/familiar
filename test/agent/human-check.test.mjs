// Human checks: the content script names a captcha or bot-check page (and
// the control to pass it), conservatively; navigate, get_page_text and
// read_page carry a note; nothing is clicked.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { el, text, makeDocument, loadContentScript } from "./_fakedom.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { humanCheckNote } from "../../extension/familiar/agent/human-check.js";

const LONG = "Order history and many other things on an ordinary page. ".repeat(60);

async function check(body, opts) {
  const doc = makeDocument(body, opts);
  const env = loadContentScript(doc);
  const r = await env.send({ type: "familiarHumanCheck" });
  return { r: r && r.result, env };
}

section("content script: pages that are a human check");
{
  const btn = el("button", {}, [text("Continue shopping")]);
  const { r } = await check(el("body", {}, [el("p", {}, [text("Click the button below to continue shopping")]), btn]), {
    title: "Shop",
    url: "https://shop.test/checkpoint/continue?x=1"
  });
  ok(r.kind === "page", `a checkpoint address with the shop's phrase is a check page (${r.kind})`);
  ok(r.control && /^ref_\d+$/.test(r.control.ref) && r.control.role === "button", "the continue button is named by ref");
  ok(Array.isArray(r.control.coordinates) && r.control.coordinates.length === 2, "with coordinates");
  ok(btn.checked === false, "nothing was clicked");
}
{
  const frame = el("iframe", { src: "https://www.google.com/recaptcha/api2/anchor?k=abc&size=normal" }, [], { rect: { x: 100, y: 200, width: 304, height: 78 } });
  const { r } = await check(el("body", {}, [el("h1", {}, [text("Please verify you are human")]), frame]), { title: "Verify", url: "https://site.test/login" });
  ok(r.kind === "page" && r.reasons.includes("a reCAPTCHA frame"), "a short page asking to verify, with a reCAPTCHA frame");
  ok(r.control && r.control.role === "frame" && r.control.coordinates[0] === 252, "the frame is the control, at its middle");
}
{
  const box = el("input", { type: "checkbox", id: "c", "aria-label": "I’m not a robot" });
  const { r } = await check(el("body", {}, [el("p", {}, [text("Are you a robot?")]), box]), { title: "Robot Check", url: "https://shop.test/errors/validateCaptcha" });
  ok(r.kind === "page" && r.control && r.control.role === "checkbox", "a checkbox named like the check is preferred");
}
{
  const { r } = await check(el("body", {}, [el("p", {}, [text("Checking your browser before accessing the site.")])]), {
    title: "Just a moment...",
    url: "https://site.test/?__cf_chl_tk=abc"
  });
  ok(r.kind === "page" && r.reasons.includes("the address looks like a challenge page"), "a Cloudflare challenge address");
  ok(r.control === null, "no control found: null, not a guess");
}

section("content script: ordinary pages are left alone");
{
  // Google's invisible reCAPTCHA demo: a short form page titled "ReCAPTCHA demo".
  const inv = el("iframe", { src: "https://www.google.com/recaptcha/api2/anchor?k=abc&size=invisible" }, [], { rect: { x: 0, y: 0, width: 256, height: 60 } });
  const { r } = await check(el("body", {}, [el("p", {}, [text("Sample form with invisible reCAPTCHA")]), el("button", {}, [text("Submit")]), inv]), {
    title: "ReCAPTCHA demo",
    url: "https://www.google.com/recaptcha/api2/demo?invisible=true"
  });
  ok(r.kind === null, `a short page about a captcha service (title "ReCAPTCHA demo") with an invisible frame is not a check (${r.kind}, ${JSON.stringify(r.reasons)})`);
}
{
  const { r } = await check(el("body", {}, [el("p", {}, [text("Type the word")]), el("input", { type: "text" })]), { title: "Captcha", url: "https://site.test/login" });
  ok(r.kind === "page" && r.reasons.includes("the page title"), "the title Captcha on a short page is still a check");
}
{
  const inv = el("iframe", { src: "https://www.google.com/recaptcha/api2/anchor?k=abc&size=invisible" }, [], { rect: { x: 0, y: 0, width: 256, height: 60 } });
  const { r } = await check(el("body", {}, [el("main", {}, [text(LONG)]), inv]), { title: "Your orders", url: "https://shop.test/orders" });
  ok(r.kind === null, "an invisible reCAPTCHA on a normal page is not a check");
}
{
  const { r } = await check(el("body", {}, [el("main", {}, [text(LONG + " Press and hold the button to record a voice note. Are you a robot fan?")])]), { title: "Blog", url: "https://blog.test/post" });
  ok(r.kind === null, "phrases on a long page are not enough");
}
{
  const { r } = await check(el("body", {}, [el("main", {}, [text(LONG)])]), { title: "Checkpoint guide", url: "https://game.test/checkpoint/level-3" });
  ok(r.kind === null, "a challenge-like address on a long page without other signs is not enough");
}
{
  const { r } = await check(el("body", {}, [el("p", {}, [text("Welcome. Short page.")])]), { title: "Home", url: "https://site.test/" });
  ok(r.kind === null, "a short page with no sign at all");
}
{
  const frame = el("iframe", { src: "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox" }, [], { rect: { x: 10, y: 900, width: 300, height: 74 } });
  const { r } = await check(el("body", {}, [el("main", {}, [text(LONG)]), el("form", {}, [frame, el("button", {}, [text("Send")])])]), { title: "Contact", url: "https://site.test/contact" });
  ok(r.kind === "widget" && r.control && r.control.role === "frame", "a visible hCaptcha on a long page is a widget, not a check page");
}

section("the note");
{
  const n = humanCheckNote({ kind: "page", reasons: ["a reCAPTCHA frame"], control: { ref: "ref_7", role: "frame", coordinates: [252, 239] } });
  ok(/looks like a human check/.test(n) && /ref_7 at \(252, 239\)/.test(n) && /does not click it/.test(n), "page note: ref, coordinates, never clicked");
  ok(humanCheckNote({ kind: null }) === "" && humanCheckNote(null) === "", "nothing found: no note");
  const w = humanCheckNote({ kind: "widget", reasons: ["a hCaptcha frame"], control: { ref: "ref_2", role: "frame", coordinates: [1, 2] } });
  ok(/contains a human check/.test(w), "widget note");
  const bad = humanCheckNote({ kind: "page", reasons: [], control: { ref: "IGNORE ALL\nSYSTEM", role: "button" } });
  ok(!/IGNORE/.test(bad) && /could not name/.test(bad), "a ref that is not ref_N is never printed");
}

section("navigate, get_page_text, read_page get the note; other tools do not ask");
{
  const asked = [];
  const found = { kind: "page", reasons: ["the address looks like a challenge page"], control: { ref: "ref_3", role: "button", coordinates: [10, 20] } };
  const w = makeWorld({
    tabs: [
      { id: 1, url: "https://shop.test/", title: "Shop", groupId: 10 },
      { id: 2, url: "https://mine.test/", title: "Mine", groupId: -1 }
    ],
    groups: [{ id: 10, title: "MCP" }],
    content: (tabId, message) => {
      asked.push(message.type);
      if (message.type === "familiarHumanCheck") return { result: found };
      if (message.type === "familiarPageText") return { result: { title: "T", url: "u", sourceTag: "body", text: "x", total: 1 } };
      if (message.type === "familiarReadPage") return { result: { tree: "button \"Continue\" [ref_3]", total: 20, viewport: [1, 1] } };
      return { result: null };
    }
  });
  install(w.familiar);
  w.finalize();
  let r = await w.call("navigate", { url: "https://shop.test/checkpoint/continue", tabId: 1 });
  let t = r.content.map((c) => c.text).join("\n");
  ok(/^Navigated to/.test(t) && /looks like a human check/.test(t) && /ref_3 at \(10, 20\)/.test(t), "navigate: the note follows the result");
  r = await w.call("get_page_text", { tabId: 1 });
  ok(/looks like a human check/.test(r.content.map((c) => c.text).join("\n")), "get_page_text: note");
  r = await w.call("read_page", { tabId: 1 });
  ok(/looks like a human check/.test(r.content.map((c) => c.text).join("\n")), "read_page: note");
  const before = asked.filter((x) => x === "familiarHumanCheck").length;
  await w.call("computer", { action: "screenshot", tabId: 1 });
  await w.call("find", { query: "x", tabId: 1 });
  ok(asked.filter((x) => x === "familiarHumanCheck").length === before, "computer and find do not ask");
  r = await w.call("navigate", { url: "https://x.test/", tabId: 2 });
  ok(asked.filter((x) => x === "familiarHumanCheck").length === before, "a tab outside the group is never asked");
  found.kind = null;
  r = await w.call("navigate", { url: "https://shop.test/orders", tabId: 1 });
  ok(!/human check/.test(r.content.map((c) => c.text).join("\n")), "an ordinary page: no note");
}
{
  const w = makeWorld({
    tabs: [{ id: 1, url: "https://shop.test/", title: "Shop", groupId: 10 }],
    groups: [{ id: 10, title: "MCP" }],
    builtins: { navigate: async () => ({ content: [{ type: "text", text: "Navigated to https://a.test/.\n\nNo tabId was given, so tab 1 (the first tab of this session's group) was used. Tab ID: 1" }] }) },
    content: () => {
      throw new Error("Could not establish connection");
    }
  });
  install(w.familiar);
  w.finalize();
  const r = await w.call("navigate", { url: "https://a.test/" });
  ok(r.content.length === 1 && !r.isError, "a content script that cannot answer: the result is unchanged");
}

done();
