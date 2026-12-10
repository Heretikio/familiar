// Screenshots name the dialogs open on the page: the content script's list
// (fake DOM), the note (pure), and the note on a real worker's screenshot.
import { ok, section, done } from "../_harness.mjs";
import { el, text, makeDocument, loadContentScript } from "./_fakedom.mjs";
import { dialogsNote } from "../../extension/familiar/agent/screen-dialogs.js";
import { bootWorker } from "../_worker.mjs";

section("content: open dialogs, inside shadow trees too, hidden ones left out");
{
  const flair = el("div", { role: "dialog", "aria-label": "Add flair and tags", "aria-modal": "true" }, [el("button", {}, [text("Apply")], { rect: { x: 40, y: 700, width: 60, height: 24 } })], {
    rect: { x: 16, y: 384, width: 600, height: 420 },
    style: { opacity: "0" }
  });
  const host = el("confirmation-modal", {}, [], { rect: { x: 0, y: 0, width: 0, height: 0 } });
  const md = el("dialog", { open: "", "aria-label": "Switch to Markdown" }, [text("Switch?")], { rect: { x: 300, y: 200, width: 300, height: 150 } });
  host.attachShadow().appendChild(md);
  const closed = el("dialog", { "aria-label": "Not open" }, [], { rect: { x: 0, y: 0, width: 100, height: 100 } });
  const hidden = el("div", { role: "dialog", "aria-label": "Hidden" }, [], { style: { display: "none" } });
  const inner = el("div", { role: "dialog", "aria-label": "Nested" }, [], { rect: { x: 20, y: 400, width: 100, height: 50 } });
  flair.appendChild(inner);
  const body = el("body", {}, [el("p", {}, [text("Feed")]), flair, host, closed, hidden]);
  const env = loadContentScript(makeDocument(body));
  env.document.visibilityState = "hidden";
  env.document.hasFocus = () => false;
  const r = (await env.send({ type: "familiarOpenDialogs", limit: 5 })).result;
  const labels = r.dialogs.map((d) => d.label);
  ok(labels.length === 2 && labels.includes("Add flair and tags") && labels.includes("Switch to Markdown"), `the two open ones (${JSON.stringify(labels)})`);
  const f = r.dialogs.find((d) => d.label === "Add flair and tags");
  ok(f.modal === true && f.opacity === 0 && f.rect.join() === "16,384,600,420" && /^ref_\d+$/.test(f.ref) && f.onScreen === true, `flair: ${JSON.stringify(f)}`);
  const m = r.dialogs.find((d) => d.label === "Switch to Markdown");
  ok(m.kind === "dialog" && m.opacity === 1, "the <dialog> in a shadow tree, opaque");
  ok(r.visibility === "hidden" && r.hasFocus === false && r.more === 0, "page state comes along");
  const again = (await env.send({ type: "familiarOpenDialogs", limit: 1 })).result;
  ok(again.dialogs.length === 1 && again.more === 1, "limit and the count beyond it");
  const resolved = env.api.resolveRef(f.ref);
  ok(resolved === flair, "the ref resolves to the dialog");
}

section("note (pure)");
{
  const n = dialogsNote({
    visibility: "visible",
    dialogs: [{ kind: "dialog", label: 'Add flair\n"x"', ref: "ref_3", rect: [16, 384, 600, 420], modal: true, opacity: 0, animating: true, onScreen: true }],
    more: 0
  });
  ok(/^Open on the page \(read from the DOM, whether or not the image shows it\):/.test(n), "lead line");
  ok(/- dialog "Add flair 'x'" \[ref_3\] at \(16, 384\), 600x420, modal, drawn fully transparent \(opacity 0\), so the image cannot show it yet, still animating/.test(n), n);
  ok(/find, or read_page with ref_id/.test(n), "says how to reach its controls");
  ok(dialogsNote({ visibility: "visible", dialogs: [], more: 0 }) === "", "nothing open, page showing: no note");
  ok(/document\.visibilityState is hidden/.test(dialogsNote({ visibility: "hidden", dialogs: [] })), "a hidden page gets a note");
  const shown = { kind: "dialog", label: "Drafts", ref: "ref_9", rect: [10, 20, 300, 200], modal: true, opacity: 1, animating: false, onScreen: true };
  ok(!/visibilityState/.test(dialogsNote({ visibility: "hidden", dialogs: [] }, { chromium: true })), "Chromium, hidden, nothing amiss: no hidden-page note");
  ok(!/visibilityState/.test(dialogsNote({ visibility: "hidden", dialogs: [shown] }, { chromium: true })), "Chromium, hidden, a dialog drawn in full: no hidden-page note");
  ok(/visibilityState is hidden/.test(dialogsNote({ visibility: "hidden", dialogs: [{ ...shown, opacity: 0 }] }, { chromium: true })), "Chromium, hidden, a transparent dialog: the note");
  ok(/visibilityState is hidden/.test(dialogsNote({ visibility: "hidden", dialogs: [{ ...shown, animating: true }] }, { chromium: true })), "Chromium, hidden, a dialog still animating: the note");
  ok(dialogsNote(null) === "" && dialogsNote(undefined) === "", "no answer: no note");
}

section("worker: the note follows the screenshot, scaled or not");
{
  let answer = { visibility: "visible", hasFocus: true, dialogs: [{ kind: "dialog", label: "Drafts", ref: "ref_9", rect: [10, 20, 300, 200], modal: true, opacity: 1, animating: false, onScreen: true }], more: 0 };
  const w = await bootWorker({
    tabs: [{ id: 1, windowId: 7, url: "https://a.test/", groupId: 10, active: true }],
    groups: [{ id: 10, title: "MCP", windowId: 7 }],
    cdp: (tabId, method, params) => {
      if (method === "Runtime.evaluate" && /innerWidth/.test(params.expression || "")) return { result: { type: "string", value: "[1000,600,1,0,0]" } };
      if (method === "Page.captureScreenshot") return { data: "/9j/SHOT" };
      return {};
    },
    onTabMessage: (tabId, m) => (m.type === "familiarOpenDialogs" ? { result: answer } : undefined)
  });
  const texts = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  let r = await w.request("computer", { action: "screenshot", tabId: 1 });
  ok(r.content.some((c) => c.type === "image") && /- dialog "Drafts" \[ref_9\] at \(10, 20\), 300x200, modal/.test(texts(r)), texts(r));
  r = await w.request("computer", { action: "screenshot", tabId: 1, scale: 0.5 });
  ok(/image scaled to 500x300/.test(texts(r)) && /"Drafts" \[ref_9\]/.test(texts(r)), "a scaled screenshot too");
  answer = { visibility: "visible", hasFocus: true, dialogs: [], more: 0 };
  r = await w.request("computer", { action: "screenshot", tabId: 1 });
  ok(!/Open on the page/.test(texts(r)), "nothing open: no note");
  r = await w.request("computer", { action: "zoom", tabId: 1, region: [0, 0, 100, 100] });
  ok(!/Open on the page/.test(texts(r)), "zoom is left alone");
  answer = { visibility: "hidden", hasFocus: true, dialogs: [], more: 0 };
  r = await w.request("computer", { action: "screenshot", tabId: 1 });
  ok(!/set_tab_focus/.test(texts(r)), `Chromium, a hidden page with nothing amiss: no set_tab_focus advice (${texts(r)})`);
}

done();
process.exit(process.exitCode || 0);
