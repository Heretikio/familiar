# Tests

Plain node scripts, no test framework. Each `*.test.mjs` file under `test/`
and `host/test/` runs in its own node process and passes when it exits 0.

```sh
cd host && npm ci --ignore-scripts && cd ..   # several tests import the MCP SDK and zod
node test/run-all.mjs            # every test file
node test/run-all.mjs --fast     # skip the slow ones (see SLOW in run-all.mjs)
node test/run-all.mjs recorder   # only files whose path contains "recorder"
node test/core/builtins.test.mjs # one file
```

`run-all.mjs` points `HOME` and `FAMILIAR_CONFIG_DIR` at a fresh temp folder for
every run, so tests that start a real native host never write to your real
config folder (`FAMILIAR_TEST_REAL_HOME=1` turns that off). Each file gets 300 s.

The slow files start many processes or a real code mode sandbox:
`host/test/ownership.test.mjs`, `host/test/parent-watch.test.mjs`,
`test/codemode/sandbox.test.mjs`, `test/codemode/stdio.test.mjs`. The two
code-mode ones skip themselves when `host/codemode/worker/node_modules` is
missing (`./install.sh --with-codemode`).

No test opens a real browser or uses the network: `chrome.*` is an in-memory
mock and `fetch` is always stubbed.

## Helpers

| File | Role |
|---|---|
| `_harness.mjs` | `ok`, `section`, `done`, and `makeWorld()` (registry, fake core, mock chrome). |
| `_mock-chrome.mjs` | In-memory `chrome.*` that records every call. |
| `_worker.mjs` | `bootWorker()`: loads the real `extension/background.js` in node and talks to it as the native host would. |
| `_extract.mjs` | `ROOT`, `BACKGROUND`, `extractFunction`, `extractMethod`, `compile`: pull one function out of a source file and run it with injected collaborators. |

## Layout

| Folder or file | Covers |
|---|---|
| `core/` | Built-in tool handlers of the service worker. |
| `seam*.test.mjs`, `integration/` | The registry seam, all modules together, final checks. |
| `agent/`, `media/`, `panel/`, `permissions/`, `sessions/`, `shortcuts/` | The feature modules (`extension/familiar/`, side panel, host modules). |
| `recorder/` | Capture script, offscreen document, trace schema, worker side, options page. |
| `audit/` | Audit segments, worker side, page recorder, viewer. |
| `humanize-*.test.mjs` | Humanize planners and the plan executor. |
| `codemode/` | Code mode units, servers, sandbox, stdio end to end. |
| `../host/test/` | Endpoint, bridge ownership, parent watch, MCP server, native host file writes, host modules, audit chunk saves. |
