// A small animated GIF encoder (GIF89a), written for this package so the
// extension needs no dependency. Pure: no DOM, no chrome.*.
//
// It is a writer, so a caller can add one frame, drop it, and add the next:
// a service worker cannot hold 120 decoded frames at once.
//
//   const w = createGifWriter({ width, height, quality: 10 });
//   w.addFrame(rgba, 500);   // Uint8ClampedArray or Uint8Array, width*height*4
//   const bytes = w.finish(); // Uint8Array
//
// Each frame gets its own 256-colour palette (median cut over a sample of its
// pixels: quality 1 to 30 is the sampling step, 1 looks at every pixel) and is
// LZW-compressed. The file loops forever (NETSCAPE2.0 extension).

export const MIN_DELAY_MS = 300;
export const MAX_DELAY_MS = 2500;
export const LAST_DELAY_MS = 2500;

/** Frame delays from capture times: the gap to the next frame, clamped; the last frame holds 2.5 s. */
export function delaysFromTimes(times, { min = MIN_DELAY_MS, max = MAX_DELAY_MS, last = LAST_DELAY_MS } = {}) {
  return times.map((t, i) => {
    if (i === times.length - 1) return last;
    const gap = Number(times[i + 1]) - Number(t);
    if (!Number.isFinite(gap)) return min;
    return Math.min(max, Math.max(min, gap));
  });
}

class ByteWriter {
  constructor(size = 4096) {
    this.buf = new Uint8Array(size);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  byte(b) {
    this.ensure(1);
    this.buf[this.len++] = b & 0xff;
  }
  u16(v) {
    this.byte(v & 0xff);
    this.byte((v >> 8) & 0xff);
  }
  bytes(arr) {
    this.ensure(arr.length);
    this.buf.set(arr, this.len);
    this.len += arr.length;
  }
  ascii(s) {
    for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i));
  }
  result() {
    return this.buf.slice(0, this.len);
  }
}

// --- palette: median cut ------------------------------------------------------

/**
 * Up to 256 colours for one frame. Returns a Uint8Array of 768 bytes (r, g, b
 * per entry, unused entries black) and the number of colours used.
 */
export function buildPalette(rgba, pixelCount, step = 10) {
  const st = Math.max(1, Math.min(30, Math.round(step) || 10));
  const count = Math.ceil(pixelCount / st);
  const samples = new Uint32Array(count);
  let n = 0;
  for (let p = 0; p < pixelCount; p += st) {
    const i = p * 4;
    samples[n++] = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
  }

  const boxes = [makeBox(samples, 0, n)];
  while (boxes.length < 256) {
    let best = -1;
    let bestRange = 0;
    for (let b = 0; b < boxes.length; b++) {
      const box = boxes[b];
      if (box.end - box.start < 2) continue;
      if (box.range > bestRange) {
        bestRange = box.range;
        best = b;
      }
    }
    if (best === -1) break;
    const box = boxes[best];
    const shift = box.shift;
    const sub = samples.subarray(box.start, box.end);
    sub.sort((a, c) => ((a >> shift) & 255) - ((c >> shift) & 255));
    // Split at the median, moved off a run of equal values so both halves differ.
    let mid = box.start + ((box.end - box.start) >> 1);
    const key = (v) => (v >> shift) & 255;
    const midKey = key(samples[mid]);
    let lo = mid;
    while (lo > box.start && key(samples[lo - 1]) === midKey) lo--;
    let hi = mid;
    while (hi < box.end && key(samples[hi]) === midKey) hi++;
    mid = lo > box.start ? lo : hi;
    if (mid <= box.start || mid >= box.end) {
      box.range = 0; // cannot split along its widest channel: leave it
      continue;
    }
    boxes.splice(best, 1, makeBox(samples, box.start, mid), makeBox(samples, mid, box.end));
  }

  const palette = new Uint8Array(768);
  let used = 0;
  for (const box of boxes) {
    if (box.end <= box.start) continue;
    let r = 0;
    let g = 0;
    let b = 0;
    for (let i = box.start; i < box.end; i++) {
      const v = samples[i];
      r += (v >> 16) & 255;
      g += (v >> 8) & 255;
      b += v & 255;
    }
    const k = box.end - box.start;
    palette[used * 3] = Math.round(r / k);
    palette[used * 3 + 1] = Math.round(g / k);
    palette[used * 3 + 2] = Math.round(b / k);
    used++;
  }
  if (used === 0) used = 1; // an empty frame: one black entry
  return { palette, used };
}

function makeBox(samples, start, end) {
  let rmin = 255, gmin = 255, bmin = 255, rmax = 0, gmax = 0, bmax = 0;
  for (let i = start; i < end; i++) {
    const v = samples[i];
    const r = (v >> 16) & 255;
    const g = (v >> 8) & 255;
    const b = v & 255;
    if (r < rmin) rmin = r;
    if (r > rmax) rmax = r;
    if (g < gmin) gmin = g;
    if (g > gmax) gmax = g;
    if (b < bmin) bmin = b;
    if (b > bmax) bmax = b;
  }
  const rr = rmax - rmin;
  const gr = gmax - gmin;
  const br = bmax - bmin;
  let shift = 8;
  let range = gr;
  if (rr >= gr && rr >= br) {
    shift = 16;
    range = rr;
  } else if (br > gr) {
    shift = 0;
    range = br;
  }
  return { start, end, shift, range: end > start ? range : 0 };
}

/** Palette index of every pixel (nearest colour, cached per 15-bit colour bucket). */
export function mapToPalette(rgba, pixelCount, palette, used) {
  const out = new Uint8Array(pixelCount);
  const cache = new Int16Array(32768).fill(-1);
  for (let p = 0; p < pixelCount; p++) {
    const i = p * 4;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = cache[key];
    if (idx === -1) {
      let bestD = Infinity;
      idx = 0;
      for (let c = 0; c < used; c++) {
        const dr = palette[c * 3] - r;
        const dg = palette[c * 3 + 1] - g;
        const db = palette[c * 3 + 2] - b;
        const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
        if (d < bestD) {
          bestD = d;
          idx = c;
          if (d === 0) break;
        }
      }
      cache[key] = idx;
    }
    out[p] = idx;
  }
  return out;
}

// --- LZW --------------------------------------------------------------------------

/** GIF LZW of 8-bit palette indices, already split into sub-blocks and terminated. */
export function lzwEncode(indices, minCodeSize = 8) {
  const out = new ByteWriter(Math.max(1024, indices.length >> 1));
  const block = new Uint8Array(255);
  let blockLen = 0;
  let cur = 0;
  let curBits = 0;
  const flushBlock = () => {
    if (blockLen === 0) return;
    out.byte(blockLen);
    out.bytes(block.subarray(0, blockLen));
    blockLen = 0;
  };
  const pushByte = (b) => {
    block[blockLen++] = b;
    if (blockLen === 255) flushBlock();
  };

  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let nextCode = eoiCode + 1;
  let codeSize = minCodeSize + 1;
  let table = new Map();

  const emit = (code) => {
    cur |= code << curBits;
    curBits += codeSize;
    while (curBits >= 8) {
      pushByte(cur & 0xff);
      cur >>>= 8;
      curBits -= 8;
    }
  };

  emit(clearCode);
  if (indices.length === 0) {
    emit(eoiCode);
  } else {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const found = table.get(key);
      if (found !== undefined) {
        prefix = found;
        continue;
      }
      emit(prefix);
      if (nextCode === 4096) {
        emit(clearCode);
        nextCode = eoiCode + 1;
        codeSize = minCodeSize + 1;
        table = new Map();
      } else {
        if (nextCode >= 1 << codeSize) codeSize++;
        table.set(key, nextCode++);
      }
      prefix = k;
    }
    emit(prefix);
    emit(eoiCode);
  }
  if (curBits > 0) pushByte(cur & 0xff);
  flushBlock();
  out.byte(0); // block terminator
  return out.result();
}

// --- the writer --------------------------------------------------------------------

export function createGifWriter({ width, height, quality = 10 } = {}) {
  const w = Math.round(width);
  const h = Math.round(height);
  if (!(w >= 1 && w <= 65535 && h >= 1 && h <= 65535)) throw new Error(`bad GIF size ${width}x${height}`);
  const step = Math.max(1, Math.min(30, Math.round(Number(quality)) || 10));
  const pixels = w * h;
  const out = new ByteWriter(64 * 1024);
  let frames = 0;
  let finished = false;

  out.ascii("GIF89a");
  out.u16(w);
  out.u16(h);
  out.byte(0x70); // no global colour table, 8-bit colour resolution
  out.byte(0); // background colour index
  out.byte(0); // pixel aspect ratio
  // NETSCAPE2.0 application extension: loop forever.
  out.byte(0x21);
  out.byte(0xff);
  out.byte(11);
  out.ascii("NETSCAPE2.0");
  out.byte(3);
  out.byte(1);
  out.u16(0);
  out.byte(0);

  return {
    width: w,
    height: h,
    get frameCount() {
      return frames;
    },
    /** Encode one frame now; the caller may drop rgba as soon as this returns. */
    addFrame(rgba, delayMs = 500) {
      if (finished) throw new Error("the GIF is already finished");
      if (!rgba || rgba.length < pixels * 4) throw new Error(`frame needs ${pixels * 4} RGBA bytes, got ${rgba ? rgba.length : 0}`);
      const { palette, used } = buildPalette(rgba, pixels, step);
      const indices = mapToPalette(rgba, pixels, palette, used);
      const cs = Math.max(0, Math.min(65535, Math.round(Number(delayMs) / 10) || 0));
      // Graphic control extension: delay, disposal "do not dispose", no transparency.
      out.byte(0x21);
      out.byte(0xf9);
      out.byte(4);
      out.byte(0x04);
      out.u16(cs);
      out.byte(0);
      out.byte(0);
      // Image descriptor with a 256-entry local colour table.
      out.byte(0x2c);
      out.u16(0);
      out.u16(0);
      out.u16(w);
      out.u16(h);
      out.byte(0x87);
      out.bytes(palette);
      out.byte(8); // LZW minimum code size
      out.bytes(lzwEncode(indices, 8));
      frames++;
    },
    finish() {
      if (finished) throw new Error("the GIF is already finished");
      if (frames === 0) throw new Error("a GIF needs at least one frame");
      finished = true;
      out.byte(0x3b);
      return out.result();
    }
  };
}

/** Whole-recording convenience: { width, height, frames: [{ rgba, delayMs }], quality }. */
export function encodeGif({ width, height, frames, quality = 10 }) {
  const w = createGifWriter({ width, height, quality });
  for (const f of frames) w.addFrame(f.rgba, f.delayMs);
  return w.finish();
}
