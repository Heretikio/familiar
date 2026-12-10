// Runs humanize plans against the browser through injected collaborators,
// so the same code runs in the worker and in Node tests.
//
// Every step maps to a CDP input call the plain path already makes, so a
// humanized action can do nothing a plain one could not. This module holds
// no chrome.* references of its own.

const BUTTON_BITS = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

/**
 * deps:
 *   attach(tabId)                  make sure the debugger is attached (awaited once per plan)
 *   sleep(ms)                      wait
 *   cdp(tabId, method, params)     send a CDP command, resolves on acknowledgement
 *   pointerPosByTab                    Map<tabId, { x, y }>, updated after every move and up
 *   mouse(tabId, params)           optional: awaited Input.dispatchMouseEvent (press/release)
 *   mouseNoWait(tabId, params)     optional: Input.dispatchMouseEvent without awaiting (moves)
 *   wheel(tabId, params)           optional: mouseWheel without awaiting
 *   debug(event, detail)           optional: late failures of unawaited sends land here
 *
 * Returns dispatchPlan(tabId, plan, modifiers).
 */
export function createPlanRunner(deps) {
  const { attach, sleep, cdp, pointerPosByTab } = deps;
  const report = typeof deps.debug === "function" ? deps.debug : () => {};
  const viaCdp = (tabId, params) => cdp(tabId, "Input.dispatchMouseEvent", params);
  const pressRelease = deps.mouse || viaCdp;
  const moveNoWait = deps.mouseNoWait || viaCdp;
  const wheelNoWait = deps.wheel || viaCdp;

  const errText = (e) => String((e && e.message) || e);

  // Unawaited sends: a late rejection is logged instead of being lost.
  function sendDetached(send, tabId, params, label) {
    let pending;
    try {
      pending = send(tabId, params);
    } catch (e) {
      report("humanize_send_failed", { tabId, what: label, error: errText(e) });
      return;
    }
    if (pending && typeof pending.catch === "function") {
      pending.catch((e) => report("humanize_send_failed", { tabId, what: label, error: errText(e) }));
    }
  }

  // Key events share one shape; only the key-down carries the repeat flag.
  function keyParams(step, type) {
    const params = {
      type,
      key: step.key,
      code: step.code,
      windowsVirtualKeyCode: step.keyCode || 0,
      modifiers: step.mods || 0
    };
    if (type === "rawKeyDown") params.autoRepeat = Boolean(step.autoRepeat);
    return params;
  }

  function remember(tabId, step) {
    if (pointerPosByTab) pointerPosByTab.set(tabId, { x: step.x, y: step.y });
  }

  // One handler per step kind. ctx.held is the button currently down, so
  // moves made during a drag report it the way a real mouse would.
  const handlers = {
    sleep: (ctx, step) => sleep(step.ms),
    move(ctx, step) {
      const bits = ctx.held ? BUTTON_BITS[ctx.held] || 0 : 0;
      sendDetached(moveNoWait, ctx.tabId, { type: "mouseMoved", x: step.x, y: step.y, button: ctx.held || "none", buttons: bits, modifiers: ctx.mods }, "mouseMoved");
      remember(ctx.tabId, step);
    },
    async down(ctx, step) {
      const button = step.button || "left";
      await pressRelease(ctx.tabId, { type: "mousePressed", x: step.x, y: step.y, button, buttons: BUTTON_BITS[button] || 0, clickCount: step.clickCount || 1, modifiers: ctx.mods });
      ctx.held = button;
    },
    async up(ctx, step) {
      const button = step.button || "left";
      await pressRelease(ctx.tabId, { type: "mouseReleased", x: step.x, y: step.y, button, buttons: 0, clickCount: step.clickCount || 1, modifiers: ctx.mods });
      ctx.held = null;
      remember(ctx.tabId, step);
    },
    wheel(ctx, step) {
      sendDetached(wheelNoWait, ctx.tabId, { type: "mouseWheel", x: step.x, y: step.y, deltaX: step.dx || 0, deltaY: step.dy || 0, modifiers: ctx.mods }, "mouseWheel");
    },
    kdown: (ctx, step) => cdp(ctx.tabId, "Input.dispatchKeyEvent", keyParams(step, "rawKeyDown")),
    kup: (ctx, step) => cdp(ctx.tabId, "Input.dispatchKeyEvent", keyParams(step, "keyUp")),
    text: (ctx, step) => cdp(ctx.tabId, "Input.insertText", { text: step.text })
  };

  return async function dispatchPlan(tabId, plan, modifiers = 0) {
    if (typeof attach === "function") await attach(tabId);
    const ctx = { tabId, mods: modifiers || 0, held: null };
    for (const step of plan || []) {
      const handler = step && typeof step === "object" && Object.hasOwn(handlers, step.k) ? handlers[step.k] : null;
      // Steps of a kind we do not know are skipped.
      if (handler) await handler(ctx, step);
    }
  };
}
