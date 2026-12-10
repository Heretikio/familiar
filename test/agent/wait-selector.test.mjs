// wait_for_selector: the content script's answer (fake DOM) and the tool's
// polling, results and errors (fake world).
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { el, text, makeDocument, loadContentScript } from "./_fakedom.mjs";
import { registerSettings } from "../../extension/familiar/agent/settings.js";
import { installWait, selectorMetText } from "../../extension/familiar/agent/wait.js";
import { classify } from "../../extension/familiar/permissions/classify.js";

section("content: matches in the page and in shadow trees, text and visibility");
{
  const submit = el("button", { class: "submit" }, [text("Post")], { rect: { x: 100, y: 500, width: 80, height: 30 } });
  const ghost = el("button", { class: "submit" }, [text("Save draft")], { style: { display: "none" } });
  const host = el("post-composer", {}, [], { rect: { x: 0, y: 0, width: 800, height: 600 } });
  const inner = el("div", { role: "dialog" }, [text("Add tags")], { rect: { x: 50, y: 50, width: 300, height: 200 } });
  host.attachShadow().appendChild(inner);
  const env = loadContentScript(makeDocument(el("body", {}, [submit, ghost, host])));
  const ask = async (selector, extra = {}) => (await env.send({ type: "familiarSelectorState", selector, visible: true, ...extra })).result;

  let r = await ask(".submit");
  ok(r.count === 1 && r.matched === 2 && r.first && r.first.label === "Post" && r.first.x === 140 && r.first.y === 515 && /^ref_\d+$/.test(r.first.ref), `visible only (${JSON.stringify(r)})`);
  ok(env.api.resolveRef(r.first.ref) === submit, "the ref names the element");
  r = await ask(".submit", { visible: false });
  ok(r.count === 2, "visible: false counts the hidden one");
  r = await ask(".submit", { text: "POST" });
  ok(r.count === 1 && r.matched === 1 && r.first.label === "Post", "text narrows, case-insensitive");
  r = await ask(".submit", { text: "publish" });
  ok(r.count === 0 && r.matched === 0, "text that is not there: no match");
  r = await ask('[role="dialog"]');
  ok(r.count === 1 && r.first.label === "Add tags", "found inside a shadow tree");
  r = await ask("#nothing");
  ok(r.count === 0 && r.matched === 0 && r.first === null, "no match");
  r = await ask("   ");
  ok(typeof r.error === "string", "an empty selector is an error");
}

section("tool: polls until met, answers with the first match");
{
  let t = 0;
  let calls = 0;
  let reply = () => ({ count: 0, matched: 0, first: null });
  const w = makeWorld({
    tabs: [{ id: 1, groupId: 10, url: "https://a.test/" }, { id: 2, groupId: -1, url: "https://mail.test/" }],
    groups: [{ id: 10 }],
    content: (tabId, m) => {
      if (m.type === "familiarSelectorState") {
        calls++;
        return { result: reply(m) };
      }
    }
  });
  registerSettings(w.familiar);
  installWait(w.familiar, { now: () => t, sleep: async (ms) => { t += ms; } });
  w.finalize();

  let seen = null;
  reply = (m) => {
    seen = m;
    return calls >= 3 ? { count: 2, matched: 2, first: { ref: "ref_7", tag: "div", role: "dialog", label: "Add tags", x: 200, y: 150, offViewport: false } } : { count: 0, matched: 0, first: null };
  };
  let r = await w.call("wait_for_selector", { tabId: 1, selector: "div[role=dialog]" });
  ok(w.text(r) === 'Found 2 visible elements matching "div[role=dialog]" after 500 ms. First: dialog "Add tags" [ref_7] at (200, 150).', w.text(r));
  ok(seen.visible === true && seen.text === "", "visible by default, no text");

  t = 0;
  calls = 0;
  reply = () => ({ count: 0, matched: 3, first: null });
  r = await w.call("wait_for_selector", { tabId: 1, selector: ".spinner", text: "Loading", timeout_s: 2 });
  ok(r.isError && w.text(r).startsWith('Error [timeout]: 3 elements match ".spinner" holding the text "Loading", but none is visible after 2 s'), w.text(r).split("\n")[0]);

  t = 0;
  reply = () => ({ count: 0, matched: 0, first: null });
  r = await w.call("wait_for_selector", { tabId: 1, selector: ".x", timeout_s: 99 });
  ok(/No element matches "\.x" after 30 s\./.test(w.text(r)), "timeout capped at 30 s");

  t = 0;
  calls = 0;
  reply = () => (calls >= 2 ? { count: 0, matched: 0, first: null } : { count: 1, matched: 1, first: { ref: "ref_1", tag: "div", role: "", label: "", x: 1, y: 1 } });
  r = await w.call("wait_for_selector", { tabId: 1, selector: ".spinner", gone: true });
  ok(w.text(r) === 'No visible element matches ".spinner" any more (after 250 ms).', w.text(r));
  t = 0;
  reply = () => ({ count: 1, matched: 1, first: null });
  r = await w.call("wait_for_selector", { tabId: 1, selector: ".spinner", gone: "true", timeout_s: 1 });
  ok(/^Error \[timeout\]: 1 visible element still matches "\.spinner" after 1 s\./.test(w.text(r)), w.text(r).split("\n")[0]);

  t = 0;
  reply = () => {
    throw new Error("Could not establish connection. Receiving end does not exist.");
  };
  r = await w.call("wait_for_selector", { tabId: 1, selector: "div[role=dialog]", timeout_s: 2 });
  ok(r.isError && /^Error \[timeout\]: The page in tab 1 did not answer the check for "div\[role=dialog\]" in 2 s/.test(w.text(r)) && !/No element matches/.test(w.text(r)), w.text(r).split("\n")[0]);
  t = 0;
  r = await w.call("wait_for_selector", { tabId: 1, selector: ".spinner", gone: true, timeout_s: 2 });
  ok(r.isError && /did not answer/.test(w.text(r)) && !/still match/.test(w.text(r)), `gone, never answered: no match count claimed (${w.text(r).split("\n")[0]})`);

  reply = () => ({ error: "'a[' is not a valid selector" });
  calls = 0;
  r = await w.call("wait_for_selector", { tabId: 1, selector: "a[" });
  ok(r.isError && /^Error \[invalid_args\]: wait_for_selector: the browser|^Error \[invalid_args\]: wait_for_selector: 'a\[' is not a valid selector/.test(w.text(r)) && calls === 1, `bad selector: at once (${w.text(r).split("\n")[0]})`);

  r = await w.call("wait_for_selector", { tabId: 1 });
  ok(/^Error \[invalid_args\]: wait_for_selector needs selector/.test(w.text(r)), "no selector: invalid_args");
  calls = 0;
  r = await w.call("wait_for_selector", { tabId: 2, selector: "p" });
  ok(w.text(r) === "Tab 2 is not in the MCP group." && calls === 0, "a tab outside the group: no content message");
}

section("pure bits");
ok(
  selectorMetText('a"\nb', { count: 1, first: { ref: "ref_2", tag: "a", role: "link", label: "Home", x: 5, y: 6, offViewport: true } }, 0, false) ===
    `Found 1 visible element matching "a' b" after 0 ms. First: link "Home" [ref_2] at (5, 6) [OFF-VIEWPORT].`,
  "selector flattened, off-viewport marked"
);
ok(classify("wait_for_selector", { tabId: 3, selector: "p" }).type === "read", "a read action for the permission rules");

done();
