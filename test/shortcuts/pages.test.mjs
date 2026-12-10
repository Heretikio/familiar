// The settings page and the recorder additions: no HTML built from strings
// (R3), no inline script, every element the script uses exists, the
// schedule limits are stated, and the JSON field parsing is right.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { parseJsonField } from "../../extension/familiar/shortcuts/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf-8");
const FORBIDDEN = ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "DOMParser", "createContextualFragment"];

section("R3: page scripts written for this package");
const mine = ["extension/settings/shortcuts.js", "extension/recorder/save-as-shortcut.js"];
if (fs.existsSync(path.join(ROOT, "extension/recorder/transcribe-settings.js"))) mine.push("extension/recorder/transcribe-settings.js");
for (const f of mine) {
  const src = read(f);
  const hits = FORBIDDEN.filter((n) => src.includes(n));
  ok(hits.length === 0, `${f} uses none of the forbidden names${hits.length ? ` (found ${hits.join(", ")})` : ""}`);
}

section("R3: lines added to recorder/options.js");
const opts = read("extension/recorder/options.js");
// options.js builds every element with createElement and
// textContent, so none of the HTML-injection names may appear in it.
const ALLOWED = {};
for (const n of FORBIDDEN) {
  const count = opts.split(n).length - 1;
  ok(count === (ALLOWED[n] || 0), `options.js has ${count} ${n} (allowed ${ALLOWED[n] || 0})`);
}
const added = opts.split("\n").filter((l) => /save-as-shortcut|addSaveAsShortcut|transcribe-settings|wireTranscribeSettings/.test(l));
ok(added.length >= 2, `the added lines are present (${added.length})`);
ok(added.every((l) => !FORBIDDEN.some((n) => l.includes(n))), "and use none of the forbidden names");

section("shortcuts.html");
const html = read("extension/settings/shortcuts.html");
ok(/<link rel="stylesheet" href="settings\.css">/.test(html), "links settings.css");
ok(/<script type="module" src="shortcuts\.js"><\/script>/.test(html), "loads shortcuts.js as a file");
ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), "no inline script");
ok(!/\son[a-z]+\s*=/.test(html), "no inline event handlers");
ok(/Schedules only run while the browser is open/.test(html) && /not made up/.test(html), "states that schedules only run while the browser is open and misses are not made up");
const js = read("extension/settings/shortcuts.js");
ok(/mountNav\("shortcuts\.html"\)/.test(js), "calls mountNav('shortcuts.html')");
const ids = [...js.matchAll(/\$\("([A-Za-z0-9_]+)"\)/g)].map((m) => m[1]);
const missing = [...new Set(ids)].filter((id) => !html.includes(`id="${id}"`));
ok(ids.length > 20 && missing.length === 0, `every element the script uses exists (${missing.join(", ") || "all found"})`);
ok(/familiar: "shortcuts:run", id: running\.id, inputs/.test(js), "Run now sends { familiar: 'shortcuts:run', id, inputs }");

section("recorder options.html");
const rhtml = read("extension/recorder/options.html");
ok(/\.save-sc\{/.test(rhtml), "the Save as shortcut button has a style");
const save = read("extension/recorder/save-as-shortcut.js");
ok(/draftLink\(traceToShortcut\(session\.trace\)\)/.test(save) && !/saveShortcut|storage/.test(save), "the button only opens a draft for review; it saves nothing");

section("parseJsonField");
ok(parseJsonField("", "steps").value === null && parseJsonField("  ", "inputs").value.length === 0, "empty fields");
let r = parseJsonField('[{"name":"navigate","input":{"url":"https://a.test/"}},{"name":"get_page_text"}]', "steps");
ok(!r.error && r.value.length === 2 && r.value[1].input && Object.keys(r.value[1].input).length === 0, "steps parse, a missing input becomes {}");
ok(/Not valid JSON/.test(parseJsonField("[{", "steps").error), "broken JSON is reported");
ok(/JSON list/.test(parseJsonField('{"name":"x"}', "steps").error), "an object instead of a list is reported");
ok(/needs "name"/.test(parseJsonField('[{"input":{}}]', "steps").error), "a step without a name is reported");
ok(/"input" must be an object/.test(parseJsonField('[{"name":"x","input":[1]}]', "steps").error), "a list input is reported");
ok(parseJsonField("[]", "steps").value === null, "an empty step list means no steps");
r = parseJsonField('[{"name":"term","default":5}]', "inputs");
ok(!r.error && r.value[0].default === "5" && r.value[0].description === "", "inputs parse, defaults become text");

done();
