// The operator's reload path in the real worker: a reload_extension message
// from the native host is answered with reload_ack (version and build) and
// then chrome.runtime.reload() runs. It is not a tool: a tool_request of that
// name is an unknown tool, and get_config reports the build.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { localBuild, EXTENSION_DIR } from "../../host/build-list.js";

// The worker hashes its own files with fetch(chrome.runtime.getURL(...)):
// serve them from the extension folder, so its build id can be compared with
// the one doctor computes from disk.
globalThis.fetch = async (url) => {
  const rel = String(url).replace(/^[a-z-]+:\/\/[^/]+\//, "");
  const bytes = fs.readFileSync(path.join(EXTENSION_DIR, rel));
  return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
};

const w = await bootWorker({ tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }], groups: [{ id: 10, title: "MCP" }] });
let reloads = 0;
w.chrome.runtime.reload = () => {
  reloads += 1;
};

section("reload_extension from the host");
{
  const acked = new Promise((resolve) => {
    const post = w.port.postMessage;
    w.port.postMessage = (m) => {
      post(m);
      if (m && m.type === "reload_ack") resolve(m);
    };
  });
  w.port.onMessage._emit({ type: "reload_extension", id: "h3_doctor-reload" });
  const ack = await acked;
  ok(ack.id === "h3_doctor-reload" && ack.result && ack.result.reloading === true && "build" in ack.result && "version" in ack.result, `answered with reload_ack (${JSON.stringify(ack.result)})`);
  ok(reloads === 0, "the reload waits until the answer is out");
  await new Promise((r) => setTimeout(r, 400));
  ok(reloads === 1, "then chrome.runtime.reload() runs");
}

section("not reachable as a tool");
{
  const r = await w.request("reload_extension", {});
  ok(!!r.error && /Unknown tool/.test(r.error) && reloads === 1, `a tool_request of that name is refused (${r.error})`);
}

section("get_config reports the build");
{
  const r = await w.request("get_config", {});
  const j = JSON.parse(r.content[0].text);
  const disk = await localBuild();
  ok(j.build && j.build.build === disk && j.build.files > 100, `the worker's build id is the one computed from disk (${JSON.stringify(j.build)} vs ${disk})`);
  ok(j.build.onDisk === disk && j.build.stale === false, "the files on disk are the code it runs: not stale");
}

section("settings stored by a build from before the rename are copied once");
{
  await w.chrome.storage.local.set({ ocic_config_v1: { humanize_speed: "relaxed" }, ocic_device_v1: { deviceId: "old-device" } });
  const before = reloads;
  w.chrome._events.runtimeInstalled._emit({ reason: "update" });
  await new Promise((r) => setTimeout(r, 50));
  const got = await w.chrome.storage.local.get(null);
  ok(got.familiar_config_v1 && got.familiar_config_v1.humanize_speed === "relaxed" && got.familiar_device_v1.deviceId === "old-device", "copied to the new keys");
  ok(got.familiar_migrated_v1 && reloads === before + 1, "marked done, then the extension reloads");
  w.chrome._events.runtimeInstalled._emit({ reason: "update" });
  await new Promise((r) => setTimeout(r, 50));
  ok(reloads === before + 1, "only once");
}

done();
process.exit(process.exitCode || 0);
