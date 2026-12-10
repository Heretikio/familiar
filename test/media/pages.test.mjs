// R3: page scripts of this package never build HTML from strings; the page
// loads a script file and has no inline script or handlers.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, done } from "../_harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FORBIDDEN = ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "DOMParser", "createContextualFragment"];
const scripts = ["extension/settings/media.js", ...fs.readdirSync(path.join(ROOT, "extension/familiar/media")).map((f) => `extension/familiar/media/${f}`)];

for (const rel of scripts) {
  const src = fs.readFileSync(path.join(ROOT, rel), "utf-8");
  const hits = FORBIDDEN.filter((name) => src.includes(name));
  ok(hits.length === 0, `${rel} uses none of ${FORBIDDEN.join(", ")}${hits.length ? ` (found ${hits.join(", ")})` : ""}`);
}

const html = fs.readFileSync(path.join(ROOT, "extension/settings/media.html"), "utf-8");
ok(/<script type="module" src="media\.js"><\/script>/.test(html), "media.html loads media.js");
ok(!/<script>(?!<)/.test(html) && !/<script(?![^>]*\bsrc=)[^>]*>/.test(html), "no inline script");
ok(!/\son[a-z]+\s*=/.test(html), "no inline event handlers");
ok(/href="settings\.css"/.test(html), "links settings.css");
ok(/mountNav\("media\.html"\)/.test(fs.readFileSync(path.join(ROOT, "extension/settings/media.js"), "utf-8")), "calls mountNav('media.html')");
ok(/cannot loosen these upload settings without your approval/.test(html) && /safety profile/.test(html), "the page says loosening upload settings needs approval outside the open profile");

// No em dash anywhere in this package's files.
const mine = [
  ...scripts,
  "extension/settings/media.html",
  "host/native/media.js",
  "host/tools/media.js",
  "docs/guide/media.md",
  ...fs.readdirSync(path.join(ROOT, "test/media")).map((f) => `test/media/${f}`),
  ...fs.readdirSync(path.join(ROOT, "host/test/media")).map((f) => `host/test/media/${f}`)
];
const dash = String.fromCharCode(0x2014);
for (const rel of mine) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) continue;
  ok(!fs.readFileSync(p, "utf-8").includes(dash), `${rel} has no em dash`);
}

done();
