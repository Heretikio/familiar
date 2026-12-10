// javascript_tool at its deadline: a page still busy running code is stopped
// (Runtime.terminateExecution), a waiting script is not, and a script that
// opened a JavaScript dialog is never stopped, because a stop armed while the
// dialog waits would kill the page's own code once the dialog is answered.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/agent/index.js";
import { evaluateSettled, stopIfBusy, scriptFailure } from "../../extension/familiar/agent/javascript.js";

const TABS = { tabs: [{ id: 1, groupId: 10, url: "https://shop.test/" }], groups: [{ id: 10 }] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise(() => {});

/**
 * A fake cdp. evaluate(params, opts) answers the script's Runtime.evaluate;
 * probe answers the busy probe; terminate answers Runtime.terminateExecution.
 */
function fakeCdp({ evaluate, probe, terminate }) {
  const calls = [];
  const cdp = async (tabId, method, params = {}, opts = {}) => {
    calls.push({ method, params, opts });
    if (method === "Runtime.evaluate" && params.expression === "0") return probe(opts);
    if (method === "Runtime.evaluate") return evaluate(params, opts);
    if (method === "Runtime.terminateExecution") return terminate();
    return {};
  };
  return { cdp, calls };
}
const limitHit = (opts) => sleep(opts.limitMs).then(() => Promise.reject(new Error(`CDP Runtime.evaluate timed out after ${opts.limitMs} ms without an answer`)));
const named = (calls, method) => calls.filter((c) => c.method === method);
const probes = (calls) => calls.filter((c) => c.method === "Runtime.evaluate" && c.params.expression === "0");

async function outcome(p) {
  try {
    return { value: await p };
  } catch (e) {
    return { error: e };
  }
}

section("the script's Runtime.evaluate carries no browser-side timeout");
{
  const { cdp, calls } = fakeCdp({ evaluate: async () => ({ result: { type: "number", value: 3 } }), probe: async () => ({}), terminate: async () => ({}) });
  const r = await evaluateSettled(cdp, 1, "3", 5000);
  const ev = named(calls, "Runtime.evaluate")[0];
  ok(r.result.value === 3 && !("timeout" in ev.params), "no timeout param: the browser arms no stop of its own");
  ok(ev.opts.limitMs === 7000, "Familiar's own wait: the budget plus the grace");
  ok(probes(calls).length === 0 && named(calls, "Runtime.terminateExecution").length === 0, "answered in time: no probe, no stop");
}

section("a confirm() opened by the script, answered after the deadline: the page's code is not stopped");
{
  // The script clicks a delete button whose handler asks confirm(); the page
  // is blocked until handle_dialog answers, long after the 80 ms budget.
  let dialogAt = null;
  let deleteRan = false;
  const { cdp, calls } = fakeCdp({
    evaluate: async () => {
      dialogAt = Date.now();
      await sleep(250); // the dialog waits for an answer
      deleteRan = true; // the handler goes on after confirm() returns
      return { result: { type: "string", value: "deleted" } };
    },
    probe: never, // a page blocked by a dialog answers nothing
    terminate: async () => ({})
  });
  const dialogSeen = (since) => dialogAt !== null && dialogAt >= since;
  const r = await evaluateSettled(cdp, 1, "document.querySelector('.delete').click()", 80, { dialogSeen, probeMs: 40 });
  ok(named(calls, "Runtime.terminateExecution").length === 0, "no stop requested while or after a dialog");
  ok(probes(calls).length === 0, "not even a probe: the dialog decides it");
  ok(deleteRan && r.result.value === "deleted", "the page's own code after confirm() ran to the end");
}

section("a dialog that opens while the probe waits also prevents the stop");
{
  let opened = false;
  const { cdp, calls } = fakeCdp({
    evaluate: (params, opts) => limitHit(opts),
    probe: async () => {
      opened = true; // the alert appears just as the deadline passes
      return never();
    },
    terminate: async () => ({})
  });
  const r = await outcome(evaluateSettled(cdp, 1, "x", 60, { dialogSeen: () => opened, probeMs: 40 }));
  ok(named(calls, "Runtime.terminateExecution").length === 0, "checked again after the probe: no stop");
  ok(r.error && !r.error.familiarStopRequested && /timed out after/.test(r.error.message), "the plain timeout comes back");
}

section("a waiting script (the page answers the probe) is not stopped");
{
  const { cdp, calls } = fakeCdp({ evaluate: (params, opts) => limitHit(opts), probe: async () => ({ result: { type: "number", value: 0 } }), terminate: async () => ({}) });
  const r = await outcome(evaluateSettled(cdp, 1, "await new Promise(() => {})", 60, { probeMs: 40 }));
  ok(probes(calls).length === 1 && probes(calls)[0].opts.limitMs === 40, "one probe, bounded");
  ok(named(calls, "Runtime.terminateExecution").length === 0, "no stop: nothing is running to stop");
  ok(r.error && !r.error.familiarStopRequested, "a plain timeout");
}

section("a page still busy at the deadline is stopped");
{
  let release;
  const { cdp, calls } = fakeCdp({
    evaluate: () => new Promise((_, reject) => (release = () => reject(new Error("CDP Runtime.evaluate: Execution was terminated")))),
    probe: (opts) => limitHit(opts),
    terminate: async () => {
      release();
      return {};
    }
  });
  const r = await outcome(evaluateSettled(cdp, 1, "while (true) {}", 60, { probeMs: 40 }));
  ok(named(calls, "Runtime.terminateExecution").length === 1, "Runtime.terminateExecution sent once");
  ok(r.error && /Execution was terminated/.test(r.error.message) && r.error.familiarStopRequested === true, "the browser's answer comes back, marked");
  const fam = { error: (code, what, next) => ({ code, what, next }) };
  const f = scriptFailure(fam, r.error, 60000);
  ok(f.code === "script_stopped" && /still busy running the script after 60 s/.test(f.what) && /had the browser stop it part way/.test(f.what), `reported as script_stopped (${f.what})`);
}

section("a stop the browser did not confirm, and one it refused");
{
  const { cdp } = fakeCdp({ evaluate: (params, opts) => limitHit(opts), probe: (opts) => limitHit(opts), terminate: async () => ({}) });
  const r = await outcome(evaluateSettled(cdp, 1, "while (true) {}", 60, { probeMs: 40 }));
  ok(r.error && r.error.familiarStopRequested === true, "asked, no answer: marked");
  const fam = { error: (code, what, next) => ({ code, what, next }) };
  const f = scriptFailure(fam, r.error, 60000);
  ok(f.code === "script_stopped" && /did not confirm in time/.test(f.what), `says the stop is not confirmed (${f.what})`);

  // Firefox: the shim has no Runtime.terminateExecution.
  const ff = fakeCdp({
    evaluate: (params, opts) => limitHit(opts),
    probe: (opts) => limitHit(opts),
    terminate: async () => {
      throw new Error("Runtime.terminateExecution is not supported on Firefox");
    }
  });
  const r2 = await outcome(evaluateSettled(ff.cdp, 1, "while (true) {}", 60, { probeMs: 40 }));
  ok(r2.error && !r2.error.familiarStopRequested, "refused: not marked");
  const f2 = scriptFailure(fam, r2.error, 60000);
  ok(f2.code === "script_timeout" && /NOT stopped/.test(f2.what), "so it is the usual script_timeout, which says the script was not stopped");
}

section("javascript_tool: a busy page whose browser refuses the stop says the tab is held, and how to get out");
{
  // Chrome answers an extension's Runtime.terminateExecution with "not
  // allowed for untrusted clients": a while (true) cannot be stopped.
  const w = makeWorld(TABS);
  install(w.familiar);
  w.finalize();
  w.core.cdp = async (tabId, method, params = {}, opts = {}) => {
    if (method === "Runtime.evaluate" && params.expression === "0") return limitHit(opts);
    if (method === "Runtime.evaluate") return never();
    if (method === "Runtime.terminateExecution") throw new Error('{"code":-32000,"message":"Runtime.terminateExecution is not allowed for untrusted clients"}');
    return {};
  };
  const r = await w.call("javascript_tool", { action: "javascript_exec", text: "while (true) {}", tabId: 1, timeout_s: 1 });
  const text = w.text(r);
  ok(r.isError === true && /^Error \[script_timeout\]: The script did not finish .* within 1 s .*the page is still busy running code/.test(text), `script_timeout that says the page is busy (${text.split("\n")[0].slice(0, 200)})`);
  ok(/does not let Familiar stop a running script, so it was NOT stopped/.test(text) && /navigate does not get through/.test(text), "says it could not be stopped and that the tab is held");
  ok(/close it with tabs_close_mcp and open a new one with tabs_create_mcp/.test(text) && /run_id: "js-[a-z0-9]+"/.test(text), "names the way out and the run id");
}

section("stopIfBusy: a probe that fails for another reason does not stop anything");
{
  const { cdp, calls } = fakeCdp({ evaluate: never, probe: async () => Promise.reject(new Error("Cannot find context")), terminate: async () => ({}) });
  const found = await stopIfBusy(cdp, 1, () => false, never(), 40);
  ok(found === "unknown" && named(calls, "Runtime.terminateExecution").length === 0, `unknown, no stop (${found})`);
}

section("javascript_tool: Page.javascriptDialogOpening during the call, answered after the deadline");
{
  const w = makeWorld(TABS);
  install(w.familiar);
  w.finalize();
  const calls = [];
  let answerDialog;
  w.core.cdp = async (tabId, method, params = {}, opts = {}) => {
    calls.push({ method, params, opts });
    if (method === "Runtime.evaluate" && params.expression === "0") return limitHit(opts); // the page is blocked
    if (method === "Runtime.evaluate") {
      // The click handler calls confirm(): the dialog opens, the page waits.
      setTimeout(() => w.chrome._events.debuggerEvent._emit({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "confirm", message: "Delete this comment?" }), 20);
      await new Promise((r) => (answerDialog = r));
      return { result: { type: "string", value: "deleted" } };
    }
    if (method === "Page.handleJavaScriptDialog") {
      w.chrome._events.debuggerEvent._emit({ tabId: 1 }, "Page.javascriptDialogClosed", { result: true });
      answerDialog();
      return {};
    }
    return {};
  };
  const r = await w.call("javascript_tool", { action: "javascript_exec", text: "document.querySelector('.delete').click()", tabId: 1, timeout_s: 1 });
  ok(/^Error \[dialog_open\]: A JavaScript confirm dialog opened on tab 1 while javascript_tool javascript_exec was running/.test(w.text(r)), `the call ends with dialog_open (${w.text(r).split("\n")[0]})`);
  // The agent takes longer than timeout_s to answer.
  await sleep(1400);
  ok(named(calls, "Runtime.terminateExecution").length === 0, "past the deadline with the dialog open: no stop requested");
  const h = await w.call("handle_dialog", { tabId: 1, accept: true });
  ok(/accepted/.test(w.text(h)), "handle_dialog accepts it");
  await sleep(50);
  ok(named(calls, "Runtime.terminateExecution").length === 0, "and nothing stops the page's code after the answer");
}

done();
