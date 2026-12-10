// gif-encoder: valid GIF89a, real pixels after an LZW round trip, delays.
import { ok, section, done } from "../_harness.mjs";
import { readGif } from "./_gif-decode.mjs";
import { createGifWriter, encodeGif, delaysFromTimes, buildPalette, lzwEncode } from "../../extension/familiar/media/gif-encoder.js";

function solid(w, h, [r, g, b]) {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) a.set([r, g, b, 255], i * 4);
  return a;
}
function gradient(w, h, seed = 0) {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      a[i] = (x * 255) / (w - 1);
      a[i + 1] = (y * 255) / (h - 1);
      a[i + 2] = (x * 7 + y * 13 + seed) & 255;
      a[i + 3] = 255;
    }
  }
  return a;
}

section("structure");
const W = 64;
const H = 40;
const bytes = encodeGif({
  width: W,
  height: H,
  frames: [
    { rgba: solid(W, H, [255, 0, 0]), delayMs: 500 },
    { rgba: gradient(W, H), delayMs: 1200 },
    { rgba: solid(W, H, [0, 0, 255]), delayMs: 2500 }
  ]
});
const gif = readGif(bytes);
ok(gif.header === "GIF89a", "header GIF89a");
ok(gif.width === W && gif.height === H, "logical screen size");
ok(gif.loop === 0, "NETSCAPE2.0 loop forever");
ok(gif.frames.length === 3, "one image descriptor per frame");
ok(gif.trailer && bytes[bytes.length - 1] === 0x3b, "trailer");
ok(gif.frames.map((f) => f.delayCs).join(",") === "50,120,250", "delays in centiseconds");
ok(gif.frames.every((f) => f.w === W && f.h === H && f.decodedLength === W * H), "every frame decodes to the full size");

section("pixels survive the round trip");
const red = gif.frames[0].rgb(0);
ok(red[0] === 255 && red[1] === 0 && red[2] === 0, `solid red stays red (${red})`);
const blue = gif.frames[2].rgb(W * H - 1);
ok(blue[2] === 255 && blue[0] === 0, "solid blue stays blue");
const src = gradient(W, H);
let maxErr = 0;
for (let i = 0; i < W * H; i++) {
  const [r, g, b] = gif.frames[1].rgb(i);
  maxErr = Math.max(maxErr, Math.abs(r - src[i * 4]), Math.abs(g - src[i * 4 + 1]), Math.abs(b - src[i * 4 + 2]));
}
ok(maxErr < 64, `a 2560-colour gradient quantises to 256 colours within tolerance (max error ${maxErr})`);

section("large frame (forces LZW table resets)");
const BW = 400;
const BH = 250;
const big = readGif(encodeGif({ width: BW, height: BH, quality: 1, frames: [{ rgba: gradient(BW, BH, 99), delayMs: 300 }] }));
ok(big.frames.length === 1 && big.frames[0].decodedLength === BW * BH, "100k pixels decode completely");
const bsrc = gradient(BW, BH, 99);
let bad = 0;
for (let i = 0; i < BW * BH; i += 97) {
  const [r, g, b] = big.frames[0].rgb(i);
  if (Math.abs(r - bsrc[i * 4]) > 64 || Math.abs(g - bsrc[i * 4 + 1]) > 64 || Math.abs(b - bsrc[i * 4 + 2]) > 64) bad++;
}
ok(bad === 0, "sampled pixels match");

section("writer adds frames one at a time");
const writer = createGifWriter({ width: 8, height: 8, quality: 10 });
writer.addFrame(solid(8, 8, [10, 20, 30]), 300);
ok(writer.frameCount === 1, "one frame added");
writer.addFrame(solid(8, 8, [200, 100, 0]), 400);
const out = writer.finish();
ok(readGif(out).frames.length === 2, "two frames in the file");
let threw = false;
try {
  writer.addFrame(solid(8, 8, [0, 0, 0]), 300);
} catch {
  threw = true;
}
ok(threw, "no frames after finish");
threw = false;
try {
  createGifWriter({ width: 8, height: 8 }).finish();
} catch {
  threw = true;
}
ok(threw, "a GIF needs a frame");
threw = false;
try {
  createGifWriter({ width: 8, height: 8 }).addFrame(new Uint8ClampedArray(10), 300);
} catch {
  threw = true;
}
ok(threw, "a short frame is refused");

section("delays");
ok(delaysFromTimes([0, 100, 1000, 10000, 12000]).join(",") === "300,900,2500,2000,2500", "clamped to 300..2500, last 2500");
ok(delaysFromTimes([5]).join(",") === "2500", "a single frame holds 2.5 s");

section("palette and LZW edge cases");
const pal = buildPalette(solid(4, 4, [1, 2, 3]), 16, 1);
ok(pal.used === 1 && pal.palette[0] === 1 && pal.palette[2] === 3, "one colour, one palette entry");
const lz = lzwEncode(new Uint8Array([0]), 8);
ok(lz[lz.length - 1] === 0 && lz[0] > 0, "a one-pixel image is still a valid block");

done();
