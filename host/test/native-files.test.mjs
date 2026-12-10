#!/usr/bin/env node
// Files the native host writes for its own extension: recording bundles,
// audio slices, recorder frames, full screenshots, upload staging, audits.
// Every path stays under FAMILIAR_CONFIG_DIR, whatever ids and names arrive.
//
// Real host/native-host.js with a fake extension. Run: node host/test/native-files.test.mjs

import fs from "node:fs";
import path from "node:path";

const { ok, section, finish, until, sleep, newPipe, newHome, fakeExtension, filesUnder } = await import("./sessions/_bridge.mjs");

const home = newHome("files");
const ext = fakeExtension(newPipe(), { home });
await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
const cfg = home.config;
const reply = (pred) => until(() => ext.received.find(pred));

section("save_recording");
{
  ext.send({ type: "save_recording", recording_id: "rec_ab12", schema: "v0", schema_md: "# schema", trace: { a: 1 } });
  const r = await reply((m) => m.type === "recording_saved" && m.recording_id === "rec_ab12");
  const dir = path.join(cfg, "recordings", "rec_ab12");
  ok(!!r && r.ok === true && r.path === dir, `answered with the bundle folder (${r && r.path})`);
  ok(JSON.parse(fs.readFileSync(path.join(dir, "trace.json"), "utf-8")).a === 1, "trace.json written");
  ok(fs.readFileSync(path.join(dir, "SCHEMA_v0.md"), "utf-8") === "# schema", "schema document written");
  ext.send({ type: "save_recording", recording_id: "../../escape", schema: "../x", schema_md: "s", trace: null });
  const r2 = await reply((m) => m.type === "recording_saved" && m.recording_id === "../../escape");
  ok(!!r2 && r2.ok && r2.path.startsWith(path.join(cfg, "recordings") + path.sep) && !r2.path.slice(cfg.length).includes(".." + path.sep), `a hostile id stays one folder (${r2 && r2.path})`);
}

section("save_audio");
{
  const b64 = (s) => Buffer.from(s).toString("base64");
  ext.send({ type: "save_audio", recording_id: "rec_ab12", name: "audio/seg_0.webm", b64: b64("one"), append: false });
  ext.send({ type: "save_audio", recording_id: "rec_ab12", name: "audio\\seg_0.webm", b64: b64("two"), append: true });
  ext.send({ type: "save_audio", recording_id: "rec_ab12", name: "../evil.webm", b64: b64("x") });
  ext.send({ type: "save_audio", recording_id: "rec_ab12", name: "/tmp/evil.webm", b64: b64("x") });
  const file = path.join(cfg, "recordings", "rec_ab12", "audio", "seg_0.webm");
  ok(!!(await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf-8") === "onetwo")), "slices written and appended (backslashes as folders)");
  await sleep(200);
  ok(!fs.existsSync(path.join(cfg, "recordings", "evil.webm")) && !fs.existsSync("/tmp/evil.webm"), "a name with .. or an absolute name is refused");
}

section("save_screenshot (recorder frames)");
{
  ext.send({ type: "save_screenshot", recording_id: "rec_ab12", name: "00001.jpg", dataUrl: "data:image/jpeg;base64," + Buffer.from("jpg").toString("base64") });
  const f = path.join(cfg, "recordings", "rec_ab12", "images", "00001.jpg");
  ok(!!(await until(() => fs.existsSync(f))) && fs.readFileSync(f, "utf-8") === "jpg", "frame written without its data-URL prefix");
}

section("save_screenshot_to_disk");
{
  ext.send({ type: "save_screenshot_to_disk", id: "s1", dataUrl: "data:image/jpeg;base64," + Buffer.from("full").toString("base64") });
  const r = await reply((m) => m.type === "screenshot_saved" && m.id === "s1");
  ok(!!r && r.ok && r.path.startsWith(path.join(cfg, "screenshots")) && r.path.endsWith(".jpg") && !/[:]/.test(path.basename(r.path)), `saved (${r && r.path})`);
  ok(!!r && fs.readFileSync(r.path, "utf-8") === "full", "with the decoded bytes");
  ext.send({ type: "save_screenshot_to_disk", id: "s2", dataUrl: "data:image/jpeg;base64,***" });
  const bad = await reply((m) => m.type === "screenshot_saved" && m.id === "s2");
  ok(!!bad && bad.ok === false && typeof bad.error === "string", "data that is not base64 is refused");
}

section("write_temp_file");
{
  const tmp = path.join(cfg, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const old = path.join(tmp, "1000_old.png");
  fs.writeFileSync(old, "x");
  const longAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  fs.utimesSync(old, longAgo, longAgo);
  fs.writeFileSync(path.join(tmp, "keep-me.txt"), "not ours");
  ext.send({ type: "write_temp_file", id: "nr_1_1", filename: "my photo?.png", dataUrl: "data:image/png;base64," + Buffer.from("png").toString("base64") });
  const r = await reply((m) => m.type === "temp_file_written" && m.id === "nr_1_1");
  ok(!!r && r.ok && path.isAbsolute(r.result) && path.basename(r.result) === "my_photo_.png" && /^\d+(_\d+)?$/.test(path.basename(path.dirname(r.result))), `staged under a safe name, in a folder of its own (${r && r.result})`);
  ok(!!r && fs.readFileSync(r.result, "utf-8") === "png", "with the decoded bytes");
  ok(!fs.existsSync(old) && fs.existsSync(path.join(tmp, "keep-me.txt")), "staged files older than a day are pruned, other files are not");
  ext.send({ type: "write_temp_file", id: "nr_1_4", filename: "my photo?.png", dataUrl: "data:image/png;base64," + Buffer.from("png2").toString("base64") });
  const again = await reply((m) => m.type === "temp_file_written" && m.id === "nr_1_4");
  ok(!!again && again.ok && again.result !== r.result && path.basename(again.result) === "my_photo_.png" && fs.readFileSync(r.result, "utf-8") === "png", "the same name twice gets two folders; the first file is kept");
  const oldDir = path.join(tmp, "2000");
  fs.mkdirSync(oldDir);
  fs.writeFileSync(path.join(oldDir, "a.png"), "x");
  fs.utimesSync(oldDir, longAgo, longAgo);
  ext.send({ type: "write_temp_file", id: "nr_1_5", filename: "z.png", dataUrl: "data:image/png;base64,AAAA" });
  await reply((m) => m.type === "temp_file_written" && m.id === "nr_1_5");
  ok(!fs.existsSync(oldDir), "an old staging folder is pruned with its file");
  ext.send({ type: "write_temp_file", id: "nr_1_2", dataUrl: "" });
  const e = await reply((m) => m.type === "temp_file_written" && m.id === "nr_1_2");
  ok(!!e && e.ok === false, "empty data is an error");
  ext.send({ type: "write_temp_file", id: "nr_1_3", dataUrl: Buffer.from("raw").toString("base64") });
  const raw = await reply((m) => m.type === "temp_file_written" && m.id === "nr_1_3");
  ok(!!raw && raw.ok && path.basename(raw.result) === "upload.png", "raw base64 is accepted; the default name is upload.png");
}

section("save_audit");
{
  ext.send({ type: "save_audit", session_id: "sess/../1", payload: { actions: [1, 2] } });
  const f = path.join(cfg, "audits", "sess_.._1", "audit.json");
  ok(!!(await until(() => fs.existsSync(f))), "written under audits/<one segment>/audit.json");
  ok(JSON.parse(fs.readFileSync(f, "utf-8")).actions.length === 2, "the payload as JSON");
}

ext.kill();
await until(() => ext.proc.exitCode !== null || ext.proc.signalCode !== null);
ok(filesUnder(home.home).every((f) => f.startsWith("cfg")), "nothing was written outside the config folder");
finish();
