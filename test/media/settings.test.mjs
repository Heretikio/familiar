// Settings: validators accept only the natural type (R8), the display copy of
// the credential rules matches the host's, the settings page parses its form.
import { ok, section, done } from "../_harness.mjs";
import { mediaWorld, IN } from "./_world.mjs";
import { SETTINGS, CREDENTIAL_RULES, credentialRuleLines, folderListProblems, globalSettings } from "../../extension/familiar/media/upload-policy.js";
import * as host from "../../host/native/media.js";
import { parseFormValues } from "../../extension/settings/media.js";

section("every setting is registered with its default");
const w = mediaWorld();
const cfg = w.familiar.config();
const expected = {
  upload_block_credentials: true,
  upload_roots: "",
  upload_blocked_dirs: "",
  upload_max_mb: 10,
  upload_allow_hardlinks: false,
  screenshot_ttl_s: 300,
  screenshot_scale: 1,
  screenshot_quality: 45,
  screenshot_scroll_offset: true,
  image_results: "inline",
  gif_max_frames: 120,
  gif_max_width: 800
};
for (const [k, v] of Object.entries(expected)) ok(cfg[k] === v, `${k} defaults to ${JSON.stringify(v)}`);
ok(Object.keys(SETTINGS).length === Object.keys(expected).length, "no other settings");
ok(Object.keys(expected).every((k) => typeof w.core.SETTING_DEFS[k] === "string"), "get_config lists them all");
ok(/without the user's approval/.test(w.core.SETTING_DEFS.upload_block_credentials), "the catalog says an agent needs approval for upload settings");

section("the standard profile is the default; open turns the upload checks off");
{
  const fresh = mediaWorld({ config: { safety_profile: null } });
  const f = fresh.familiar.config();
  ok(f.upload_block_credentials === true && f.upload_allow_hardlinks === false && f.upload_max_mb === 10, `nothing stored: standard's upload checks (${JSON.stringify([f.upload_block_credentials, f.upload_allow_hardlinks, f.upload_max_mb])})`);
  const open = mediaWorld({ config: { safety_profile: "open" } });
  const c = open.familiar.config();
  ok(c.upload_block_credentials === false && c.upload_allow_hardlinks === true && c.upload_max_mb === 200, `open: no credential check, hard links allowed, 200 MB (${JSON.stringify([c.upload_block_credentials, c.upload_allow_hardlinks, c.upload_max_mb])})`);
  const g = globalSettings(open.familiar);
  ok(g.upload_block_credentials === false && g.upload_max_mb === 200, "the policy sent to the host follows the profile");
  open.core.settingsStore.default.upload_block_credentials = true;
  ok(open.familiar.config().upload_block_credentials === true && globalSettings(open.familiar).upload_block_credentials === true, "a value the user set wins over the profile");
  const strict = mediaWorld({ config: { safety_profile: "strict" } });
  ok(strict.familiar.config().upload_max_mb === 10 && strict.familiar.config().upload_block_credentials === true, "strict keeps the standard upload checks");
}

section("validators accept only the natural type");
const wrong = {
  upload_block_credentials: ["false", 0, null],
  upload_allow_hardlinks: ["true", 1],
  upload_max_mb: ["10", 0, 201, NaN],
  screenshot_ttl_s: [29, 3601, "300"],
  screenshot_scale: [0, 1.5, "0.5"],
  screenshot_quality: [5, 95, "45"],
  image_results: ["PATH", true, ""],
  gif_max_frames: [1, 120.5, "120"],
  gif_max_width: [100, 2000, "800"],
  upload_roots: [5, true]
};
for (const [k, vals] of Object.entries(wrong)) {
  ok(vals.every((v) => !SETTINGS[k].validate(v)), `${k} refuses ${JSON.stringify(vals)}`);
  ok(SETTINGS[k].validate(expected[k]), `${k} accepts its default`);
}
const w2 = mediaWorld({ config: { upload_max_mb: "999", screenshot_scale: 0.5 } });
ok(w2.familiar.config().upload_max_mb === 10 && w2.familiar.config(IN).screenshot_scale === 0.5, "an invalid stored value falls back to the default");

section("the display copy of the credential rules matches the host");
ok(JSON.stringify(CREDENTIAL_RULES.names) === JSON.stringify(host.CREDENTIAL_NAMES), "names");
ok(JSON.stringify(CREDENTIAL_RULES.envAllowed) === JSON.stringify(host.ENV_ALLOWED), ".env templates");
ok(JSON.stringify(CREDENTIAL_RULES.extensions) === JSON.stringify(host.CREDENTIAL_EXTENSIONS), "extensions");
ok(JSON.stringify(CREDENTIAL_RULES.prefixes) === JSON.stringify(host.CREDENTIAL_PREFIXES), "prefixes");
ok(JSON.stringify(CREDENTIAL_RULES.suffixes) === JSON.stringify(host.CREDENTIAL_SUFFIXES), "suffixes");
ok(JSON.stringify(CREDENTIAL_RULES.folders) === JSON.stringify(host.CREDENTIAL_FOLDERS), "folders");
ok(JSON.stringify(CREDENTIAL_RULES.fragments) === JSON.stringify(host.CREDENTIAL_FRAGMENTS), "fragments");
ok(JSON.stringify(CREDENTIAL_RULES.inFolder) === JSON.stringify(host.CREDENTIAL_IN_FOLDER), "files inside folders");
ok(
  JSON.stringify(CREDENTIAL_RULES.extensionExempt) === JSON.stringify(host.CREDENTIAL_EXTENSION_EXEMPT.map(({ ext, what }) => ({ ext, what }))),
  "the exemption (a zip .key is a Keynote deck)"
);
const lines = credentialRuleLines();
ok(lines.some((l) => /Not refused: a \*\.key file that is a Keynote/.test(l)), "the page lines state the exemption");
ok(lines.some((l) => l.includes("*.pem")) && lines.some((l) => /PRIVATE KEY/.test(l)) && lines.some((l) => /PuTTY/.test(l)), "the page lines include names and the content check");

section("settings page form parsing");
let p = parseFormValues({ upload_block_credentials: false, upload_max_mb: "25", screenshot_scale: "0.5", image_results: "path", gif_max_width: "640.4", upload_roots: "/a\n/b" });
ok(p.errors.length === 0 && p.values.upload_block_credentials === false && p.values.upload_max_mb === 25 && p.values.screenshot_scale === 0.5 && p.values.gif_max_width === 640 && p.values.upload_roots === "/a\n/b", "values become their natural types");
p = parseFormValues({ upload_max_mb: "500", screenshot_scale: "abc", image_results: "x" });
ok(p.errors.join(",") === "upload_max_mb,screenshot_scale,image_results" && Object.keys(p.values).length === 0, "out-of-range values are reported, not saved");
p = parseFormValues({ screenshot_ttl_s: "" });
ok(p.values.screenshot_ttl_s === 300, "an empty number field means the default");

p = parseFormValues({ upload_blocked_dirs: "/a\nrelative/dir", upload_roots: "~/ok, /b, C:\\x" });
ok(p.errors.join(",") === "upload_blocked_dirs" && p.values.upload_roots === "~/ok, /b, C:\\x", "a folder that is not absolute is reported, not saved");
ok(folderListProblems("~\n~/x\n/abs").length === 0 && folderListProblems("~user/x, ./y").join("|") === "~user/x|./y", "folderListProblems names the bad entries");

section("upload settings are the stored defaults, never a per-tab entry");
const w3 = mediaWorld({ config: { upload_max_mb: 5, screenshot_scale: 0.5 } });
w3.core.settingsStore.byTab["undefined"] = { upload_block_credentials: false, upload_max_mb: 200, upload_blocked_dirs: "", upload_roots: "", upload_allow_hardlinks: true };
const g = globalSettings(w3.familiar);
ok(g.upload_block_credentials === true && g.upload_max_mb === 5 && g.upload_allow_hardlinks === false, "a per-tab entry stored under the key 'undefined' cannot reach them");
ok(g.screenshot_scale === 0.5 && g.image_results === "inline", "other settings come through as usual");
w3.core.settingsStore.default.upload_allow_hardlinks = "yes";
ok(globalSettings(w3.familiar).upload_allow_hardlinks === false, "a stored value of the wrong type means the default");

done();
