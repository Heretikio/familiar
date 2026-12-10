// The worker always gets back to a working native host connection, whatever
// state the last one left behind: a port Chrome closed without telling the
// worker (onDisconnect never came), a host that stopped answering, a retry
// timer that never fired, a release window set too far ahead. The wake alarm
// (every ~30 s) and the heartbeat check repair each of these.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";

const w = await bootWorker({ tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }], groups: [{ id: 10, title: "MCP" }] });
const opens = () => w.chrome._calls.filter((c) => c.name === "runtime.connectNative").length;
const alarm = () => w.chrome._events.alarm._emit({ name: "keepalive", scheduledTime: Date.now() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

section("start");
ok(opens() === 1 && w.port, "the worker opened a port at start");

section("a port Chrome closed without onDisconnect");
{
  const dead = w.port;
  dead.postMessage = () => {
    throw new Error("Attempting to use a disconnected port object");
  };
  const before = opens();
  alarm();
  await sleep(400);
  ok(opens() === before + 1 && w.port !== dead, `the wake alarm finds the port dead and opens a new one (${opens() - before} opened)`);
}

section("a host that answers heartbeats, then goes silent");
{
  const first = w.port;
  w.fromHost({ type: "heartbeat_ack", t: Date.now() });
  alarm();
  await sleep(50);
  ok(w.port === first, "a host that answered recently is kept");
  // The computer sleeps 5 minutes: nothing ran, the host could not answer.
  skew += 300000;
  alarm();
  await sleep(100);
  ok(w.port === first, "a gap the size of a sleep is not taken for a silent host");
  // Then a real silence: checks keep coming every 10 s, no answer.
  const before = opens();
  for (let i = 0; i < 6 && opens() === before; i++) {
    skew += 10000;
    alarm();
    await sleep(50);
  }
  await sleep(400);
  ok(opens() === before + 1 && w.port !== first, "over 45 s of silence while the worker runs: the port is dropped and a new one opened");
}

section("a host that never acks (older host) is not judged by silence");
{
  const old = w.port;
  skew += 120000;
  const before = opens();
  alarm();
  await sleep(400);
  ok(opens() === before && w.port === old, "no heartbeat_ack ever: the port stays while posting works");
}

section("onDisconnect: reconnect within a second");
{
  const before = opens();
  w.port.onDisconnect._emit();
  await sleep(400);
  ok(opens() === before + 1, "the host exiting brings a new port after 250 ms");
}

section("a retry timer that never fired");
{
  // A stopped timer (the worker was frozen, say) must not block reconnects.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = () => ({ lost: true });
  const before = opens();
  w.port.onDisconnect._emit();
  globalThis.setTimeout = realSetTimeout;
  await sleep(400);
  ok(opens() === before, "the lost timer did not reconnect");
  alarm();
  await sleep(100);
  ok(opens() === before + 1, "the wake alarm reconnects without waiting for it");
  w.port.postMessage = () => {
    throw new Error("Attempting to use a disconnected port object");
  };
  globalThis.setTimeout = () => ({ lost: true });
  alarm();
  globalThis.setTimeout = realSetTimeout;
  await sleep(100);
  skew += 10000;
  alarm();
  await sleep(100);
  ok(opens() === before + 2, "a dead port found while timers are lost: the next alarm still reconnects");
}

Date.now = realNow;
done();
process.exit(process.exitCode || 0);
