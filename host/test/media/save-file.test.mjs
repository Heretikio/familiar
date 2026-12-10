// familiar_save_file writes only under <configDir>/gifs/ of a temp config dir,
// refuses other folders and path separators, and never overwrites.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handlers, sanitizeSaveName, saveFile } from "../../native/media.js";

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) pass++;
  else fail++;
  console.log((cond ? "  PASS " : "  FAIL ") + msg);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "familiar-media-save-")));
const configDir = path.join(tmp, "config");
const replies = [];
const ctx = { configDir, reply: (msg, payload) => replies.push(payload) };
const b64 = Buffer.from("GIF89a-test-bytes").toString("base64");
const save = (msg) => {
  handlers.familiar_save_file({ id: "nr_x", type: "familiar_save_file", ...msg }, ctx);
  return replies[replies.length - 1];
};

try {
  let r = save({ folder: "gifs", filename: "demo.gif", b64 });
  const first = path.join(configDir, "gifs", "demo.gif");
  ok(r.ok && r.result === first, `writes under <configDir>/gifs (${r.result || r.error})`);
  ok(fs.readFileSync(first, "utf-8") === "GIF89a-test-bytes", "the bytes are the decoded base64");

  r = save({ folder: "gifs", filename: "demo.gif", b64: Buffer.from("GIF89a-second").toString("base64") });
  ok(r.ok && r.result === path.join(configDir, "gifs", "demo-2.gif"), "an existing name gets -2");
  ok(fs.readFileSync(first, "utf-8") === "GIF89a-test-bytes", "the first file is not overwritten");
  r = save({ folder: "gifs", filename: "demo.gif", b64 });
  ok(r.ok && r.result.endsWith("demo-3.gif"), "then -3");

  r = save({ folder: "screenshots", filename: "x.gif", b64 });
  ok(!r.ok && /folder/.test(r.error), "another folder is refused");
  r = save({ folder: "../gifs", filename: "x.gif", b64 });
  ok(!r.ok, "a traversal folder is refused");
  r = save({ folder: "gifs", filename: "../escape.gif", b64 });
  ok(!r.ok && /plain file name/.test(r.error), "a path separator in the name is refused");
  r = save({ folder: "gifs", filename: "sub\\escape.gif", b64 });
  ok(!r.ok, "a backslash in the name is refused");
  r = save({ folder: "gifs", filename: "..", b64 });
  ok(!r.ok, "'..' is refused");
  r = save({ folder: "gifs", filename: "my demo (1)", b64 });
  ok(r.ok && path.basename(r.result) === "my_demo__1_.gif", `other characters are replaced and .gif added (${r.result && path.basename(r.result)})`);
  r = save({ folder: "gifs", b64 });
  ok(r.ok && /^recording-\d{4}-\d\d-\d\dT[\d-]+Z\.gif$/.test(path.basename(r.result)), `default name recording-<timestamp>.gif (${r.result && path.basename(r.result)})`);
  r = save({ folder: "gifs", filename: "bad.gif", b64: "not base64 !!" });
  ok(!r.ok && /malformed/.test(r.error), "malformed data is refused");

  r = save({ folder: "gifs", filename: "script.gif", b64: Buffer.from("#!/bin/sh\necho hi\n").toString("base64") });
  ok(!r.ok && /not a GIF/.test(r.error) && !fs.existsSync(path.join(configDir, "gifs", "script.gif")), "data that is not a GIF is refused");
  const long = save({ folder: "gifs", filename: "x".repeat(300) + ".gif", b64 });
  ok(long.ok && path.basename(long.result).length === 120 && long.result.endsWith(".gif"), "a long name is cut but keeps its .gif ending");
  if (process.platform !== "win32") ok((fs.statSync(first).mode & 0o077) === 0, "the file is readable by its owner only");

  // A write that fails must not leave a half-written file under the final name.
  const cfg3 = path.join(tmp, "config3");
  const failing = { ...fs, writeSync: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); } };
  let writeErr = null;
  try {
    saveFile({ configDir: cfg3, folder: "gifs", filename: "half.gif", b64 }, failing);
  } catch (e) {
    writeErr = e;
  }
  ok(writeErr && /disk full/.test(writeErr.message) && fs.readdirSync(path.join(cfg3, "gifs")).length === 0, "a failed write removes the partial file");

  ok(sanitizeSaveName("a/b") === null && sanitizeSaveName(".hidden.gif") === "hidden.gif", "sanitizeSaveName refuses separators and strips leading dots");

  // A gifs folder replaced by a symlink must not be written through.
  const cfg2 = path.join(tmp, "config2");
  const elsewhere = path.join(tmp, "elsewhere");
  fs.mkdirSync(cfg2, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(cfg2, "gifs"));
  let threw = null;
  try {
    saveFile({ configDir: cfg2, folder: "gifs", filename: "x.gif", b64 });
  } catch (e) {
    threw = e;
  }
  ok(threw && /symbolic link/.test(threw.message) && fs.readdirSync(elsewhere).length === 0, "a symlinked gifs folder is refused");

  // Everything written stayed inside the temp config dir.
  const all = fs.readdirSync(path.join(configDir, "gifs"));
  ok(all.length === 6 && fs.readdirSync(configDir).join(",") === "gifs", "only <configDir>/gifs was written");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exitCode = 1;
