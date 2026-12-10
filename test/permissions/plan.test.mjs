// update_plan: echo in skip mode, approval in ask and plan mode, approved
// domains for that session only, deny rules still win, over-broad domains
// refused.
import { ok, section, done } from "../_harness.mjs";
import { permWorld, sendDecide, waitForPrompts, reachedCount } from "./_world.mjs";
import { validatePlanDomains } from "../../extension/familiar/permissions/plan.js";
import { RULES_KEY } from "../../extension/familiar/permissions/store.js";

section("domain validation (P10)");
const refused = ["com", "co.uk", "github.io", "vercel.app", "https://x.test", "x.test/path", "*.x.test", "a b.test", "Example.com", "", "x.test:443", "user@x.test", "0.1", "168.0.1", "example.123"];
for (const d of refused) {
  const v = validatePlanDomains([d]);
  ok(v.ok === false, `refuses ${JSON.stringify(d)}${v.reason ? ": " + v.reason : ""}`);
}
const good = validatePlanDomains(["example.com", "docs.example.co.uk", "my-site.github.io", "example.com"]);
ok(good.ok && good.domains.join(",") === "example.com,docs.example.co.uk,my-site.github.io", "accepts host names (and drops duplicates)");
ok(validatePlanDomains([]).ok === false && validatePlanDomains("x.test").ok === false, "needs a non-empty list");
ok(validatePlanDomains(["10.0.0.10", "localhost.lan"]).ok, "a full IP address and a LAN name are fine");
ok(validatePlanDomains(Array.from({ length: 31 }, (_, i) => `site${i}.test`)).ok === false && validatePlanDomains(Array.from({ length: 30 }, (_, i) => `site${i}.test`)).ok, "at most 30 domains: the user has to read the list");

section("skip mode: echo, no prompt");
{
  const w = permWorld();
  const r = await w.call("update_plan", { domains: ["x.test"], approach: ["Read the page", "Summarise it"] });
  const t = w.text(r);
  ok(t.includes("Domains: x.test") && t.includes("- Read the page") && t.endsWith("No approval needed: permission_mode is skip."), `lists the plan (${t.replace(/\n/g, " | ")})`);
  ok(w.parts.prompts.count() === 0, "no prompt");
  const bad = await w.call("update_plan", { domains: ["com"], approach: ["x"] });
  ok(w.text(bad).startsWith('Error [invalid_args]: The domain "com" is not accepted'), "over-broad domain refused in skip mode too");
  const badUrl = await w.call("update_plan", { domains: ["https://x.test/a"], approach: ["x"] });
  ok(/invalid_args/.test(w.text(badUrl)) && /scheme/.test(w.text(badUrl)), "a URL is refused with the reason");
  const badWild = await w.call("update_plan", { domains: ["*.x.test"], approach: ["x"] });
  ok(/invalid_args/.test(w.text(badWild)) && /wildcard/.test(w.text(badWild)), "a wildcard is refused");
  const badSuffix = await w.call("update_plan", { domains: ["co.uk"], approach: ["x"] });
  ok(/invalid_args/.test(w.text(badSuffix)) && /public suffix/.test(w.text(badSuffix)), "a public suffix is refused");
  const badApproach = await w.call("update_plan", { domains: ["x.test"], approach: "do it" });
  ok(/invalid_args/.test(w.text(badApproach)), "approach must be a list");
}

for (const mode of ["ask", "plan"]) {
  section(`${mode} mode: approval, session scope, deny wins`);
  const w = permWorld({
    config: { permission_mode: mode },
    timeoutMs: 3000,
    local: { [RULES_KEY]: { version: 1, sites: { "blocked.test": { decision: "deny" } }, history: [] } }
  });
  await w.parts.store.ready;
  const call = w.call("update_plan", { domains: ["x.test", "blocked.test"], approach: ["Open the docs", "Fill the form"] }, w.meta("s1"));
  const [p] = await waitForPrompts(w, 1);
  ok(p && p.kind === "plan" && p.offers.join(",") === "approve,decline", "a plan prompt with Approve / Decline");
  ok(p.plan.domains.join(",") === "x.test,blocked.test" && p.plan.approach.length === 2, "the prompt carries domains and approach");
  await sendDecide(w, p.id, "approve");
  const r = await call;
  ok(w.text(r).startsWith("Plan approved for this session."), "approved");
  ok(/blocked.test/.test(w.text(r)) && /stay blocked/.test(w.text(r)), "the result says a blocked domain stays blocked");

  const nav = await w.call("navigate", { url: "https://docs.x.test/a", tabId: 1 }, w.meta("s1"));
  ok(/Navigated/.test(w.text(nav)) && w.parts.prompts.count() === 0, "an approved domain (and its subdomain) needs no prompt in that session");
  const other = await w.call("navigate", { url: "https://x.test/", tabId: 1 }, w.meta("s2"));
  ok(/permission_required/.test(w.text(other)), "another session is still asked");
  const blocked = await w.call("navigate", { url: "https://blocked.test/", tabId: 1 }, w.meta("s1"));
  ok(/site_blocked/.test(w.text(blocked)) && reachedCount(w, "navigate") === 1, "a deny rule still wins over the approved plan");
  const again = await w.call("update_plan", { domains: ["x.test"], approach: ["more"] }, w.meta("s1"));
  ok(/Already approved/.test(w.text(again)), "re-sending an approved plan does not prompt again");
}

section("plan: decline and timeout");
{
  const w = permWorld({ config: { permission_mode: "plan" }, timeoutMs: 3000 });
  const call = w.call("update_plan", { domains: ["y.test"], approach: ["x"] });
  const [p] = await waitForPrompts(w, 1);
  await sendDecide(w, p.id, "decline");
  const r = await call;
  ok(w.text(r).startsWith("Error [permission_denied]: The user declined the plan."), "declined");
  const r2 = await w.call("update_plan", { domains: ["y.test"], approach: ["x"] });
  ok(/permission_denied/.test(w.text(r2)) && w.parts.prompts.count() === 0, "the same plan is not re-prompted in the cool-down");
  const refusedAlways = await (async () => {
    const c = w.call("update_plan", { domains: ["z.test"], approach: ["x"] });
    const [p2] = await waitForPrompts(w, 1);
    const res = await sendDecide(w, p2.id, "always");
    await sendDecide(w, p2.id, "decline");
    await c;
    return res;
  })();
  ok(refusedAlways.ok === false, "a plan prompt does not accept 'always'");
}
{
  const w = permWorld({ config: { permission_mode: "ask" }, timeoutMs: 30 });
  const r = await w.call("update_plan", { domains: ["w.test"], approach: ["x"] });
  ok(w.text(r).startsWith("Error [permission_required]: Waiting for the user to approve the plan in the browser."), "no answer in time: permission_required");
  const [p] = w.parts.prompts.list();
  await sendDecide(w, p.id, "approve");
  const nav = await w.call("navigate", { url: "https://w.test/", tabId: 1 });
  ok(/Navigated/.test(w.text(nav)), "an approval after the timeout still approves the domains");
}

section("panel: plan acts like ask");
{
  const w = permWorld({ config: { permission_mode: "skip", permission_mode_panel: "plan" } });
  const r = await w.call("navigate", { url: "https://pp.test/", tabId: 1 }, { source: "panel", session: "panel-1" });
  ok(/permission_required/.test(w.text(r)) && !/update_plan/.test(w.text(r)), "panel prompts, without the update_plan hint");
}

done();
