// firefox/build.sh gives the Firefox build its own build id: the build
// changes manifest.json, and a copied Chromium id made the running extension
// report its own files as changed (a Version row that was always red).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { localBuild, readStamp } from "../../host/build-list.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

section("the Firefox build's stamp matches its own files");
{
  // Build from a copy so the test never touches the checkout's dist/.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-ffbuild-"));
  for (const d of ["extension", "firefox", "host"]) {
    fs.cpSync(path.join(ROOT, d), path.join(tmp, d), { recursive: true, filter: (p) => !p.includes("node_modules") });
  }
  execFileSync("sh", [path.join(tmp, "firefox", "build.sh")], { stdio: "ignore" });
  const ff = path.join(tmp, "dist", "firefox");
  const stamp = readStamp(ff);
  const files = await localBuild(ff);
  ok(stamp && stamp === files, `stamp ${stamp} = files ${files}`);
  ok(stamp !== readStamp(path.join(tmp, "extension")), "it differs from the Chromium build's id");
  ok(JSON.parse(fs.readFileSync(path.join(ff, "manifest.json"), "utf-8")).key === undefined, "the built Firefox manifest has no Chromium key");
  fs.rmSync(tmp, { recursive: true, force: true });
}

done();
process.exit(process.exitCode || 0);
