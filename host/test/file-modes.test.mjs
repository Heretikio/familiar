#!/usr/bin/env node
// What the native host writes is for this account only.
//
// Recordings (screen frames, narration audio, trace.json), audits (the DOM of
// every page an agent opened), kept screenshots, staged uploads, the exit log
// and state.json can show account details. They used to be written with the
// default umask (files 0644, folders 0755), readable by every other account
// that can enter the home folder. Checked here, with a host started under
// umask 022 and a config folder an older build left at 0755:
//
//   - the config folder and the folders the host writes into become 0700,
//     including ones that already existed;
//   - every file the host writes is 0600, every folder it makes 0700.
//
// Real host/native-host.js with a fake extension. Run: node host/test/file-modes.test.mjs

import fs from "node:fs";
import path from "node:path";

if (process.platform === "win32") {
  console.log("POSIX modes only; skipped on Windows");
  process.exit(0);
}

// The host inherits this: the old behavior came from it.
process.umask(0o022);

const { ok, section, finish, until, newPipe, newHome, fakeExtension } = await import("./sessions/_bridge.mjs");

const home = newHome("modes");
const cfg = home.config;
// An older build's leftovers: everything world-readable.
fs.mkdirSync(path.join(cfg, "recordings", "rec_old"), { recursive: true, mode: 0o755 });
fs.chmodSync(cfg, 0o755);
fs.chmodSync(path.join(cfg, "recordings"), 0o755);
fs.writeFileSync(path.join(cfg, "recordings", "rec_old", "trace.json"), "{}", { mode: 0o644 });
fs.mkdirSync(path.join(cfg, "screenshots"), { mode: 0o755 });
fs.chmodSync(path.join(cfg, "screenshots"), 0o755);

const mode = (p) => fs.statSync(p).mode & 0o777;
const isPrivateFile = (p) => mode(p) === 0o600;
const isPrivateDir = (p) => mode(p) === 0o700;

const ext = fakeExtension(newPipe(), { home });
await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
const reply = (pred) => until(() => ext.received.find(pred));

section("folders an older build left open are tightened at start");
ok(isPrivateDir(cfg), `the config folder is 0700 (${mode(cfg).toString(8)})`);
ok(isPrivateDir(path.join(cfg, "recordings")), "recordings/ is 0700, so the old 0644 files in it cannot be reached");
ok(isPrivateDir(path.join(cfg, "screenshots")), "screenshots/ is 0700");

section("recordings: trace, schema, audio, frames");
{
  const b64 = (s) => Buffer.from(s).toString("base64");
  ext.send({ type: "save_recording", recording_id: "rec_m1", schema: "v0", schema_md: "# schema", trace: { typed: "secret" } });
  const r = await reply((m) => m.type === "recording_saved" && m.recording_id === "rec_m1");
  const dir = path.join(cfg, "recordings", "rec_m1");
  ok(!!r && r.ok && isPrivateDir(dir), "the recording folder is 0700");
  ok(isPrivateFile(path.join(dir, "trace.json")) && isPrivateFile(path.join(dir, "SCHEMA_v0.md")), "trace.json and the schema are 0600");
  ext.send({ type: "save_audio", recording_id: "rec_m1", name: "audio/000.webm", b64: b64("one"), append: false });
  ext.send({ type: "save_audio", recording_id: "rec_m1", name: "audio/001.webm", b64: b64("two"), append: true });
  const a0 = path.join(dir, "audio", "000.webm");
  const a1 = path.join(dir, "audio", "001.webm");
  await until(() => fs.existsSync(a0) && fs.existsSync(a1));
  ok(isPrivateDir(path.join(dir, "audio")) && isPrivateFile(a0) && isPrivateFile(a1), "narration audio: folder 0700, slices 0600 (written and appended)");
  ext.send({ type: "save_screenshot", recording_id: "rec_m1", name: "00001.jpg", dataUrl: "data:image/jpeg;base64," + b64("jpg") });
  const frame = path.join(dir, "images", "00001.jpg");
  await until(() => fs.existsSync(frame));
  ok(isPrivateDir(path.join(dir, "images")) && isPrivateFile(frame), "screen frames: folder 0700, files 0600");
}

section("kept screenshots and staged uploads");
{
  ext.send({ type: "save_screenshot_to_disk", id: "s1", dataUrl: "data:image/jpeg;base64," + Buffer.from("full").toString("base64") });
  const r = await reply((m) => m.type === "screenshot_saved" && m.id === "s1");
  ok(!!r && r.ok && isPrivateFile(r.path), "a kept screenshot is 0600");
  ext.send({ type: "write_temp_file", id: "nr_1_1", filename: "id-card.png", dataUrl: "data:image/png;base64," + Buffer.from("png").toString("base64") });
  const t = await reply((m) => m.type === "temp_file_written" && m.id === "nr_1_1");
  ok(!!t && t.ok && isPrivateFile(t.result) && isPrivateDir(path.dirname(t.result)) && isPrivateDir(path.join(cfg, "tmp")), "a staged upload is 0600, in 0700 folders");
}

section("audits");
{
  ext.send({ type: "save_audit", session_id: "sess-1", payload: { dom: "page text" } });
  const f = path.join(cfg, "audits", "sess-1", "audit.json");
  await until(() => fs.existsSync(f));
  ok(isPrivateDir(path.join(cfg, "audits")) && isPrivateDir(path.dirname(f)) && isPrivateFile(f), "save_audit: folders 0700, audit.json 0600");
  ext.send({ type: "save_audit_chunk", session_id: "sess-2", save_id: "a1", index: 0, data: '{"dom":', last: false });
  ext.send({ type: "save_audit_chunk", session_id: "sess-2", save_id: "a1", index: 1, data: '"x"}', last: true });
  const g = path.join(cfg, "audits", "sess-2", "audit.json");
  await until(() => fs.existsSync(g));
  ok(isPrivateDir(path.dirname(g)) && isPrivateFile(g), "chunked audit saves: folder 0700, audit.json 0600");
}

section("the host's own files");
{
  ext.send({ type: "browser_hello", deviceId: "dev-modes", displayName: "Chrome" });
  ext.disconnect();
  await until(() => ext.proc.exitCode !== null || ext.proc.signalCode !== null);
  const log = path.join(cfg, "host-exits.log");
  await until(() => fs.existsSync(log));
  ok(isPrivateFile(log), "host-exits.log is 0600");
}

finish();
