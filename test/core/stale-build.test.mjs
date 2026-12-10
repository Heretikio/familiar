// The files of an unpacked extension changed on disk after the worker was
// loaded: Chrome keeps running the registered worker, so the worker must
// report the build of the code it runs (the stamp in familiar/build-id.js),
// not a hash of the files it can read now. The bench and doctor --reload
// compare that with the checkout, and stale tells the operator to reload.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { EXTENSION_DIR, readStamp } from "../../host/build-list.js";

// Serve the extension folder, except that background.js reads as edited.
globalThis.fetch = async (url) => {
  const rel = String(url).replace(/^[a-z-]+:\/\/[^/]+\//, "");
  let bytes = fs.readFileSync(path.join(EXTENSION_DIR, rel));
  if (rel === "background.js") bytes = Buffer.concat([bytes, Buffer.from("\n// edited after the worker was loaded\n")]);
  return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
};

const w = await bootWorker({ tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }], groups: [{ id: 10, title: "MCP" }] });

section("files changed on disk after the worker loaded");
{
  const j = JSON.parse((await w.request("get_config", {})).content[0].text);
  const stamp = readStamp();
  ok(j.build.build === stamp, `the build reported is the stamp in the running code (${j.build.build} vs ${stamp})`);
  ok(j.build.onDisk !== stamp && /^[0-9a-f]{12}$/.test(j.build.onDisk), `the files on disk hash differently (${j.build.onDisk})`);
  ok(j.build.stale === true, "and the build says it is stale");
}

section("the person and the agent are told once");
{
  const st = await w.chrome.storage.session.get("familiar_build_stale");
  ok(st.familiar_build_stale && st.familiar_build_stale.build === readStamp() && st.familiar_build_stale.onDisk !== readStamp(), "noted for the settings overview (storage.session)");
  const doc = await w.request("debug", { limit: 1 }, { session: "familiar-doctor" });
  ok(!JSON.stringify(doc).includes("files changed on disk"), "doctor's own calls do not get the note");
  const first = await w.request("debug", { limit: 1 }, { session: "agent-a" });
  const texts = first.content.map((c) => c.text);
  ok(texts[texts.length - 1] === "Note: Familiar's files changed on disk; the running code is older. Ask the user to reload the extension (the reload arrow on the Familiar card in the extensions page, or node host/doctor.js --reload). Restarting the browser is not enough.", `the first agent result ends with the note (${texts[texts.length - 1]})`);
  ok(texts.length >= 2, "as a block of its own, after the tool's own text");
  const second = await w.request("debug", { limit: 1 }, { session: "agent-b" });
  ok(!JSON.stringify(second).includes("files changed on disk"), "only once per worker start");
}

done();
process.exit(process.exitCode || 0);
