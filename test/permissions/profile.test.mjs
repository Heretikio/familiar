// Safety profiles: the defaults each profile gives the gates, which changes
// loosen, the protection rule per profile (open asks nothing, standard keeps
// the classic rules for loosening, strict asks for any loosening, tightening
// never asks, a session may undo its own tightening), get_config's report and
// the settings-page helpers.
import { ok, section, done } from "../_harness.mjs";
import { permWorld, reachedCount, sendDecide } from "./_world.mjs";
import {
  PROFILES,
  DEFAULT_PROFILE,
  PROFILE_GATES,
  gateDefault,
  activeProfile,
  isLoosening,
  shownValue,
  mergeFollowingProfile
} from "../../extension/familiar/profile.js";

section("the table");
{
  ok(DEFAULT_PROFILE === "standard" && PROFILES.join(",") === "open,standard,strict", "standard is the default");
  ok(Object.values(PROFILE_GATES).every((g) => PROFILES.every((p) => p in g)), "every gate has a value in every profile");
  ok(gateDefault("upload_block_credentials", "open") === false && gateDefault("upload_block_credentials", "standard") === true, "credentials: off in open, on in standard");
  ok(gateDefault("upload_max_mb", "open") === 200 && gateDefault("upload_max_mb", "strict") === 10, "upload size");
  ok(gateDefault("navigate_javascript_urls", "open") === true && gateDefault("navigate_javascript_urls", "standard") === false, "javascript: URLs");
  ok(gateDefault("permission_mode", "strict") === "ask" && gateDefault("permission_mode", "standard") === "skip", "strict asks before acting");
  ok(gateDefault("injection_flagging", "open") === "off" && gateDefault("injection_flagging", "standard") === "warn" && gateDefault("injection_flagging", "strict") === "redact", "injection flagging per profile");
  ok(gateDefault("site_policy", "strict") === "open", "strict leaves the site policy open");
  ok(gateDefault("humanize", "open") === undefined, "other keys have no profile default");
  ok(activeProfile({ safety_profile: "strict" }) === "strict" && activeProfile({ safety_profile: "loud" }) === "standard" && activeProfile(null) === "standard", "an unknown or missing profile means standard");
}

section("which changes loosen");
{
  const loosen = [
    ["safety_profile", "standard", "open"],
    ["safety_profile", "strict", "standard"],
    ["upload_block_credentials", true, false],
    ["upload_allow_hardlinks", false, true],
    ["upload_max_mb", 10, 50],
    ["navigate_file_urls", false, true],
    ["permission_mode", "ask", "skip"],
    ["permission_mode", "ask", "plan"],
    ["domain_change_check", "ask", "warn"],
    ["injection_flagging", "warn", "off"],
    ["site_policy", "allowlist", "open"],
    ["upload_roots", "/home/me", ""],
    ["upload_roots", "/home/me", "/home/me,/etc"],
    ["upload_blocked_dirs", "/a,/b", "/a"],
    ["sensitive_words", "buy, pay", "buy"],
    ["session_isolation", "per_session", "shared"],
    ["js_dialogs", "manual", "accept"],
    ["permission_prompt_timeout_s", 30, 40]
  ];
  for (const [k, a, b] of loosen) ok(isLoosening(k, a, b), `${k}: ${JSON.stringify(a)} -> ${JSON.stringify(b)} loosens`);
  const tighten = [
    ["safety_profile", "open", "strict"],
    ["upload_block_credentials", false, true],
    ["upload_max_mb", 200, 10],
    ["navigate_file_urls", true, false],
    ["permission_mode", "skip", "ask"],
    ["injection_flagging", "off", "redact"],
    ["upload_roots", "", "/home/me"],
    ["upload_roots", "/a,/b", "/a"],
    ["upload_blocked_dirs", "/a", "/a,/b"],
    ["js_dialogs", "accept", "manual"],
    ["upload_max_mb", 10, 10]
  ];
  for (const [k, a, b] of tighten) ok(!isLoosening(k, a, b), `${k}: ${JSON.stringify(a)} -> ${JSON.stringify(b)} does not loosen`);
}

section("open profile: nothing asks");
{
  const w = permWorld({ config: { safety_profile: "open" } });
  for (const [key, value] of [["upload_block_credentials", false], ["navigate_file_urls", true], ["permission_mode", "skip"], ["injection_flagging", "off"], ["upload_max_mb", 200]]) {
    const r = await w.call("set_config", { key, value });
    ok(!/permission_required/.test(w.text(r)) && w.parts.prompts.count() === 0, `${key} -> ${JSON.stringify(value)} without a prompt`);
  }
  const c = w.familiar.config();
  ok(c.safety_profile === "open" && c.injection_flagging === "off" && c.permission_sensitive_actions === false, "open defaults in force");
}

section("open profile: the checks it keeps on still ask");
{
  // An agent that read a hostile page must not switch protect_own_pages off
  // unasked: that opened Familiar's own pages (and the bypass toggle stored
  // behind them) to javascript_tool.
  const w = permWorld({ config: { safety_profile: null } });
  let r = await w.call("set_config", { key: "protect_own_pages", value: false });
  ok(/permission_required/.test(w.text(r)) && reachedCount(w, "set_config") === 0, `protect_own_pages -> false asks in the open profile (${w.text(r).split("\n")[0]})`);
  ok(w.familiar.config().protect_own_pages !== false, "and stays on");
  const [p] = w.parts.prompts.list();
  ok(p && p.kind === "settings" && p.setting.key === "protect_own_pages" && p.setting.always === true, "the protected-setting prompt names it");
  await sendDecide(w, p.id, "once");
  r = await w.call("set_config", { key: "protect_own_pages", value: false });
  ok(/^Set protect_own_pages/.test(w.text(r)) && w.familiar.config().protect_own_pages === false, "approved by the person: it goes through");

  // A check the person turned on in the open profile is theirs to turn off.
  const v = permWorld({ config: { safety_profile: null, upload_block_credentials: true } });
  r = await v.call("set_config", { key: "upload_block_credentials", value: false });
  ok(/permission_required/.test(v.text(r)) && reachedCount(v, "set_config") === 0, "loosening a check the person turned on asks too");
  // Settings that are not always protected still never ask in open.
  r = await v.call("set_config", { key: "injection_flagging", value: "off" });
  ok(!/permission_required/.test(v.text(r)), "other settings: no prompt, as before");
}

section("strict profile: every loosening asks, tightening does not");
{
  const w = permWorld({ config: { safety_profile: "strict" } });
  const c = w.familiar.config();
  ok(c.permission_mode === "ask" && c.domain_change_check === "ask" && c.injection_flagging === "redact" && c.permission_sensitive_actions === true, `strict defaults in force (${JSON.stringify([c.permission_mode, c.domain_change_check, c.injection_flagging])})`);
  for (const [key, value] of [["injection_flagging", "warn"], ["untrusted_reminder", false], ["safety_profile", "standard"], ["permission_mode", "skip"]]) {
    const r = await w.call("set_config", { key, value });
    ok(/permission_required/.test(w.text(r)) && reachedCount(w, "set_config") === 0, `${key} -> ${JSON.stringify(value)} asks`);
  }
  const r = await w.call("set_config", { key: "upload_max_mb", value: 2 });
  ok(/^Set upload_max_mb/.test(w.text(r)), "lowering a limit goes through");
}

section("a session may undo its own tightening, but nobody else's");
{
  const w = permWorld();
  let r = await w.call("set_config", { key: "safety_profile", value: "strict" }, w.meta("bench"));
  ok(/^Set safety_profile/.test(w.text(r)), "standard -> strict without a prompt");
  r = await w.call("set_config", { key: "safety_profile", value: "standard" }, w.meta("other"));
  ok(/permission_required/.test(w.text(r)), "another session cannot put it back");
  r = await w.call("set_config", { key: "safety_profile", value: "standard" }, w.meta("bench"));
  ok(/^Set safety_profile/.test(w.text(r)) && w.core.settingsStore.default.safety_profile === "standard", "the session that tightened it can");
  r = await w.call("set_config", { key: "safety_profile", value: "open" }, w.meta("bench"));
  ok(/permission_required/.test(w.text(r)), "but not loosen past where it started");
}

section("get_config reports the profile and every gate");
{
  const w = permWorld({
    config: { safety_profile: "standard", upload_max_mb: 50 },
    builtins: { get_config: async () => ({ content: [{ type: "text", text: JSON.stringify({ default: {}, recognizedKeys: {} }) }] }) }
  });
  const r = await w.call("get_config", {});
  const j = JSON.parse(w.text(r));
  const sp = j.safetyProfile;
  ok(sp && sp.profile === "standard" && sp.setBy === "set" && /classic checks/.test(sp.summary), `profile and summary (${sp && sp.profile})`);
  ok(sp.gates.upload_max_mb.value === 50 && sp.gates.upload_max_mb.from === "set", "a gate set by hand says so");
  ok(sp.gates.upload_block_credentials.value === true && sp.gates.upload_block_credentials.from === "profile", "a gate from the profile says so");
  ok(Object.keys(PROFILE_GATES).every((k) => k in sp.gates) && sp.gates.untrusted_content_markers.value === true, "every gate is listed, and the markers");
}

section("settings pages: shown values and saves that keep following the profile");
{
  const spec = { default: false, validate: (v) => typeof v === "boolean" };
  ok(shownValue({}, "upload_block_credentials", spec) === true && shownValue({ safety_profile: "open" }, "upload_block_credentials", spec) === false, "the profile default is shown when nothing is stored");
  ok(shownValue({ upload_block_credentials: true }, "upload_block_credentials", spec) === true, "a stored value is shown");
  const saved = mergeFollowingProfile({ safety_profile: "standard", humanize: true }, { upload_block_credentials: true, upload_max_mb: 50, injection_llm_check: false });
  ok(!("upload_block_credentials" in saved) && saved.upload_max_mb === 50 && saved.injection_llm_check === false && saved.humanize === true, `a gate equal to the profile default is left unset (${JSON.stringify(saved)})`);
}

done();
