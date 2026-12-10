// R3: the settings page never builds HTML from strings, and follows the
// extension page rules (no inline script, shared stylesheet, nav bar).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf-8");

const FORBIDDEN = ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "DOMParser", "createContextualFragment"];

section("page and module scripts do not build HTML from strings");
const scripts = ["extension/settings/sessions.js", ...fs.readdirSync(path.join(ROOT, "extension/familiar/sessions")).map((f) => `extension/familiar/sessions/${f}`)];
for (const file of scripts) {
  const src = read(file);
  const hits = FORBIDDEN.filter((name) => src.includes(name));
  ok(hits.length === 0, `${file}: none of ${FORBIDDEN.length} forbidden names${hits.length ? ` (found ${hits.join(", ")})` : ""}`);
}

section("sessions.html follows the extension page rules");
const html = read("extension/settings/sessions.html");
ok(/<link rel="stylesheet" href="settings\.css">/.test(html), "links settings.css");
ok(/<script type="module" src="sessions\.js"><\/script>/.test(html), "loads sessions.js");
ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), "no inline script");
ok(!/\son[a-z]+\s*=/.test(html), "no inline event handlers");
ok(/mountNav\("sessions\.html"\)/.test(read("extension/settings/sessions.js")), "calls mountNav('sessions.html')");
ok(/#connect=/.test(read("extension/settings/sessions.js")), "handles the #connect=<requestId> view");
ok(/id="connect-this"/.test(read("extension/settings/sessions.html")) && /This is: \$\{r\.request\.thisBrowser/.test(read("extension/settings/sessions.js")), "the picker says which browser it is (\"This is: <name>\")");
ok(/document\.title = "Use this browser\?"/.test(read("extension/settings/sessions.js")) && /<h1>Use this browser\?<\/h1>/.test(read("extension/settings/sessions.html")), "the popup window is titled \"Use this browser?\" (as the switch_browser result says)");

section("no em dash in anything this package wrote");
const mine = [
  ...scripts,
  "extension/settings/sessions.html",
  "host/native/sessions.js",
  "host/tools/sessions.js",
  "host/doctor.js",
  ...fs.readdirSync(path.join(ROOT, "test/sessions")).map((f) => `test/sessions/${f}`),
  ...fs.readdirSync(path.join(ROOT, "host/test/sessions")).map((f) => `host/test/sessions/${f}`),
  ...["docs/guide/sessions.md", "docs/guide/setup.md"].filter((f) => fs.existsSync(path.join(ROOT, f)))
];
const EM_DASH = String.fromCharCode(0x2014);
for (const f of mine) ok(!read(f).includes(EM_DASH), `${f}`);

done();
