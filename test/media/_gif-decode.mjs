// A minimal GIF reader for tests: walks the block structure and decodes the
// LZW image data, so encoder tests check real pixels, not just the layout.

function lzwDecode(data, minCodeSize, pixelCount) {
  const out = new Uint8Array(pixelCount);
  let outLen = 0;
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let codeSize = minCodeSize + 1;
  let dict = [];
  const reset = () => {
    dict = [];
    for (let i = 0; i < clear; i++) dict[i] = [i];
    dict[clear] = null;
    dict[eoi] = null;
    codeSize = minCodeSize + 1;
  };
  reset();
  let bitPos = 0;
  const read = () => {
    let code = 0;
    for (let i = 0; i < codeSize; i++) {
      const byte = data[(bitPos + i) >> 3];
      if (byte === undefined) return -1;
      code |= ((byte >> ((bitPos + i) & 7)) & 1) << i;
    }
    bitPos += codeSize;
    return code;
  };
  let prev = null;
  for (;;) {
    const code = read();
    if (code === -1) throw new Error("ran out of LZW data");
    if (code === clear) {
      reset();
      prev = null;
      continue;
    }
    if (code === eoi) break;
    let entry;
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (code === dict.length && prev) entry = prev.concat(prev[0]);
    else throw new Error(`bad LZW code ${code} (table ${dict.length})`);
    for (const v of entry) out[outLen++] = v;
    if (prev) {
      dict.push(prev.concat(entry[0]));
      if (dict.length === 1 << codeSize && codeSize < 12) codeSize++;
    }
    prev = entry;
  }
  return { indices: out, length: outLen };
}

/** Parse a GIF. Returns { header, width, height, loop, frames: [{ delayCs, w, h, rgb(i) }], trailer }. */
export function readGif(bytes) {
  let p = 0;
  const u8 = () => bytes[p++];
  const u16 = () => {
    const v = bytes[p] | (bytes[p + 1] << 8);
    p += 2;
    return v;
  };
  const ascii = (n) => {
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[p++]);
    return s;
  };
  const subBlocks = () => {
    const parts = [];
    for (;;) {
      const n = u8();
      if (n === 0) break;
      parts.push(bytes.subarray(p, p + n));
      p += n;
    }
    const total = parts.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const part of parts) {
      out.set(part, o);
      o += part.length;
    }
    return out;
  };

  const header = ascii(6);
  const width = u16();
  const height = u16();
  const packed = u8();
  u8();
  u8();
  if (packed & 0x80) p += 3 * (1 << ((packed & 7) + 1));
  let loop = null;
  let pendingDelay = null;
  const frames = [];
  let trailer = false;
  while (p < bytes.length) {
    const b = u8();
    if (b === 0x3b) {
      trailer = true;
      break;
    }
    if (b === 0x21) {
      const label = u8();
      if (label === 0xff) {
        const n = u8();
        const id = ascii(n);
        const data = subBlocks();
        if (id === "NETSCAPE2.0" && data[0] === 1) loop = data[1] | (data[2] << 8);
      } else if (label === 0xf9) {
        const data = subBlocks();
        pendingDelay = data[1] | (data[2] << 8);
      } else {
        subBlocks();
      }
      continue;
    }
    if (b === 0x2c) {
      const x = u16();
      const y = u16();
      const w = u16();
      const h = u16();
      const ipacked = u8();
      let table = null;
      if (ipacked & 0x80) {
        const n = 1 << ((ipacked & 7) + 1);
        table = bytes.subarray(p, p + 3 * n);
        p += 3 * n;
      }
      const minCode = u8();
      const data = subBlocks();
      const { indices, length } = lzwDecode(data, minCode, w * h);
      frames.push({
        x,
        y,
        w,
        h,
        delayCs: pendingDelay,
        decodedLength: length,
        rgb: (i) => [table[indices[i] * 3], table[indices[i] * 3 + 1], table[indices[i] * 3 + 2]]
      });
      pendingDelay = null;
      continue;
    }
    throw new Error(`unexpected block 0x${b.toString(16)} at ${p - 1}`);
  }
  return { header, width, height, loop, frames, trailer };
}
