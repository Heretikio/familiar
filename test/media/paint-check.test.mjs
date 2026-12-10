// Flat (all black or blank) screenshots of a page that has visible text: one
// quiet recovery, then a note that the page is not painting. Pages that are
// really dark or empty, or show a canvas or video in the middle, never get it.
import { ok, section, done } from "../_harness.mjs";
import { statsOf, flatKind, pageHasVisibleContent, checkPainting, VIEWPORT_CONTENT_EXPR } from "../../extension/familiar/media/paint-check.js";

const px = (r, g, b, n = 16) => {
  const d = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) d.set([r, g, b, 255], i * 4);
  return d;
};

section("flat or not");
ok(flatKind(statsOf(px(0, 0, 0))) === "black" && flatKind(statsOf(px(255, 255, 255))) === "blank", "all black, all white");
ok(flatKind(statsOf(px(40, 40, 40))) === null, "a flat dark grey is not called black");
const mixed = px(0, 0, 0);
mixed.set([255, 255, 255, 255], 0);
ok(flatKind(statsOf(mixed)) === null, "one bright pixel in black is content");
ok(flatKind(null) === null, "no stats, no verdict");

section("what the page shows");
ok(pageHasVisibleContent({ text: 120, media: false }), "readable text");
ok(!pageHasVisibleContent({ text: 5, media: false }), "almost nothing to read");
ok(!pageHasVisibleContent({ text: 500, media: true }), "a canvas or video in the middle");
ok(!pageHasVisibleContent(null), "no answer from the page");
ok(/createTreeWalker/.test(VIEWPORT_CONTENT_EXPR) && /closest\("canvas, video/.test(VIEWPORT_CONTENT_EXPR), "the page script reads text contrast and media");

/** A run of checkPainting with fake parts; images are names here. */
async function run({ first, again, page }) {
  const calls = [];
  const stats = async (b) => (b === "BLACK" ? { mean: 1, sd: 0 } : b === "WHITE" ? { mean: 254, sd: 0 } : { mean: 120, sd: 40 });
  const r = await checkPainting(first, {
    stats,
    pageContent: async () => (calls.push("page"), page),
    nudge: async () => calls.push("nudge"),
    recapture: async () => (calls.push("capture"), again)
  });
  return { ...r, calls };
}

section("checkPainting");
{
  let r = await run({ first: "PHOTO", again: "PHOTO", page: { text: 300 } });
  ok(r.base64 === "PHOTO" && !r.note && r.calls.length === 0, "a normal capture is left alone, the page is not even asked");
  r = await run({ first: "BLACK", again: "PHOTO", page: { text: 300, media: false } });
  ok(r.recovered && r.base64 === "PHOTO" && !r.note && r.calls.join() === "page,nudge,capture", "black with text: nudged once, the new capture is used");
  r = await run({ first: "BLACK", again: "BLACK", page: { text: 300, media: false } });
  ok(!r.recovered && /all black/.test(r.note) && /stopped painting/.test(r.note) && /not a capture fault/.test(r.note) && /reload of the tab usually fixes it/.test(r.note), `still black: the note says why (${r.note.trim()})`);
  r = await run({ first: "WHITE", again: "WHITE", page: { text: 300, media: false } });
  ok(/blank/.test(r.note), "a blank capture of a page with text gets the note too");
  r = await run({ first: "BLACK", again: "BLACK", page: { text: 0, media: false } });
  ok(!r.note && r.calls.join() === "page", "a really dark or empty page: no nudge, no note");
  r = await run({ first: "BLACK", again: "BLACK", page: { text: 400, media: true } });
  ok(!r.note && !r.calls.includes("nudge"), "a black canvas or video in the middle: no nudge, no note");
}

done();
