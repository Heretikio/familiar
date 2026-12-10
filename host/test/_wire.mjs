// Wire helpers for the host tests.
//
// A native host talks to its browser in frames (4-byte little-endian length,
// then UTF-8 JSON) and to everything on the bridge socket in JSON lines.
// These helpers speak both from the test's side.

import readline from "node:readline";

/** One browser-to-host frame holding `msg`. */
export function encodeNative(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

/** Call `deliver` with every JSON frame a host writes to `stream`. */
export function onNativeFrames(stream, deliver) {
  let pending = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let at = 0;
    for (;;) {
      if (pending.length - at < 4) break;
      const size = pending.readUInt32LE(at);
      const end = at + 4 + size;
      if (end > pending.length) break;
      deliver(JSON.parse(pending.toString("utf8", at + 4, end)));
      at = end;
    }
    pending = pending.subarray(at);
  });
}

/**
 * Call `deliver` with every JSON line read from `stream`. Blank lines are
 * skipped; with `lenient`, lines that are not JSON are skipped too.
 */
export function onJsonLines(stream, deliver, { lenient = false } = {}) {
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  lines.on("line", (raw) => {
    const line = raw.trim();
    if (line === "") return;
    let value;
    try {
      value = JSON.parse(line);
    } catch (e) {
      if (lenient) return;
      throw e;
    }
    deliver(value);
  });
}

/** `msg` as one line for the bridge socket. */
export const jsonLine = (msg) => `${JSON.stringify(msg)}\n`;
