# Code mode

Two extra MCP servers that add `execute_code`: the model sends one JavaScript
program, and inside it every browser tool is an async function on a global
named `chrome` (`await chrome.navigate({ ... })`). A multi-step flow then costs
one MCP round trip.

| Server | MCP name | Tools |
|---|---|---|
| `server-codemode.js` | `familiar-codemode` | `execute_code`, `screenshot`, `zoom` |
| `server-hybrid.js` | `familiar-hybrid` | every browser tool, `execute_code`, `recording_ack` |

Both load `host/tool-runtime.js` in process and join the browser bridge like
`host/mcp-server.js` does, so browser tools work at once. `execute_code` runs
in a local sandbox: `sidecar.mjs` starts `workerd` on 127.0.0.1 with the
Worker in `worker/` (through wrangler's `startWorker` API, with the DevTools
inspector off), and each program runs in a fresh isolate with no network
of its own. Nothing is deployed to Cloudflare. Tool calls from the program
come back over loopback to the MCP server, which sends them to the browser.

## Install

```sh
./install.sh --with-codemode <extension-id>     # or: (cd host/codemode/worker && npm ci --ignore-scripts)
claude mcp add familiar-codemode -- node "$PWD/host/codemode/server-codemode.js"
claude mcp add familiar-hybrid  -- node "$PWD/host/codemode/server-hybrid.js"
```

The recording channel of the hybrid server needs Claude Code started with
`--dangerously-load-development-channels server:familiar-hybrid`.

Without the worker dependencies the servers still start and the browser tools
work; `execute_code` answers that the sandbox is unavailable.

## Behaviour notes

- The sandbox boots in the background (a few seconds); a call made during
  boot waits up to 30 s. A program's budget is 5 minutes.
- `FAMILIAR_TOOLS` and `FAMILIAR_HIDE_TOOLS` filter the browser tools in the list and
  in the `chrome` namespace; a hidden tool cannot be called from a program.
  `FAMILIAR_HIDE_TOOLS` can also hide `execute_code`, `screenshot`, `zoom` and
  `recording_ack`. Hiding `computer` hides `screenshot` and `zoom`.
- String arguments are repaired against the tool schemas (numbers, booleans,
  JSON coordinates) for direct calls and for calls made from a program.
- Cancelling `execute_code` (or a direct call) from the client aborts the
  browser calls in flight (`tool_cancel`) and refuses any further call from
  that program.
- The sidecar answers only its own server: each one gets a random token
  (passed in its environment, not on its command line) that `/execute` and
  `/generate` require in an `x-familiar-token` header, and requests with a
  browser `Origin` header are refused. A run names only its secret run id;
  the Worker calls tools on `127.0.0.1:<callback port>/run/<id>`, the port it
  was started with, never on an address a request gives. `wrangler dev` is not
  used, because it always opens a DevTools inspector port that any local
  process could attach to.
- Each server process has its own sidecar and state folder
  (`$TMPDIR/familiar-codemode-<variant>-<pid>-<random>`, made with mkdtemp so
  no other account can create it first), removed on exit. SIGTERM, SIGINT,
  closed stdin and parent death stop the sidecar's whole process group.
  The sidecar runs under `sidecar-guard.js`, which leads its process group
  and ends the group by itself if the server dies without doing so (SIGKILL,
  a crash), so no `wrangler` or `workerd` is left behind; a sidecar that is
  still starting when the server stops is killed too.
  `FAMILIAR_CODEMODE_WORKER_DIR` points the sidecar at another worker folder
  (the tests use a stub `wrangler` there).
- `wrangler` usage metrics are switched off for the sidecar
  (`WRANGLER_SEND_METRICS=false`).

## Files

| File | Role |
|---|---|
| `sidecar.mjs` | Runs the Worker through wrangler's `startWorker` API (inspector off, token and callback port as bindings) and prints the ready banner. |
| `sidecar-guard.js` | Runs `sidecar.mjs` inside its own process group and ends that group if the server goes away. |
| `common.js` | Shared parts: tool view, loopback callback server, sidecar, result unwrapping and report, model-facing text, cleanup. |
| `ts-api.js` | Builds the TypeScript declaration block shown in the `execute_code` description. |
| `server-codemode.js`, `server-hybrid.js` | The two servers. |
| `worker/` | The sandbox Worker (`worker.js`, `wrangler.jsonc`) and its npm dependencies (`@cloudflare/codemode`, MIT; `wrangler`, MIT OR Apache-2.0, which brings `workerd`, Apache-2.0). |
| `test-codemode.js`, `test-hybrid.js` | Manual smoke tests against a real browser. |

Automated tests: `test/codemode/*.test.mjs` (`sandbox.test.mjs` and the
`execute_code` parts of `stdio.test.mjs` skip themselves when the worker
dependencies are missing).
