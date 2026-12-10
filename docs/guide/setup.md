# Setting up Familiar with an MCP client

Familiar works with any MCP client that can start a stdio server. Nothing
depends on Claude Code.

## The short way: familiar setup

From the Familiar folder, run `./familiar setup` (it lists the changes and asks
once before writing; without a terminal it only lists them unless given
`--yes`). It does sections 1 to 3 below for you (Claude Code and pi; other
clients still need the entry from section 2), writes the Firefox manifest when
Firefox is installed, opens the extensions page of each browser profile that
still needs Familiar and, at a terminal, waits until you have clicked Load
unpacked (Enter goes on without it), checks the whole chain, and offers to set
up Familiar for Mac (optional), cloning it into `~/git/familiar-mac` first when
it is not on this Mac and a `familiar-mac` repository answers next to this
checkout's remote (otherwise it goes on without it). It records node by a path that survives upgrades: the Homebrew
link such as `/opt/homebrew/bin/node` rather than the versioned `Cellar`
folder, or the node on PATH. It prints only what changed (`fixed`), what needs
you (`todo`, with the step), what comes next (`next`) and one summary line;
`./familiar doctor` shows every check. It is safe to run again.
`./familiar update` pulls this checkout (fast-forward only; it refuses when
tracked files have local changes), runs `npm ci --ignore-scripts` where a
`package-lock.json` changed, runs `node host/build-list.js` when `extension/`
changed, runs setup again when the new code changes it, reloads Familiar in
every connected profile, and offers Familiar for Mac's update when it is
installed. Both take `--yes` (answer yes to every question) and `--dry-run`
(show the steps, change nothing). `./familiar doctor` is section 4. The steps
below are what it does, for when you want to do them by hand.

## 1. Install the extension and the native host

1. Load `extension/` unpacked in each Chromium browser you want to use
   (`chrome://extensions`, Developer mode, Load unpacked). The manifest's
   `key` fixes the extension id at `kelihhhoojpjjjjkbijimbpieakdkble` in every
   browser and profile, whatever folder it is loaded from.
2. Register the native host for that id:

       ./install.sh kelihhhoojpjjjjkbijimbpieakdkble

   Options: `--dry-run` lists every file it would write and writes nothing;
   `--with-codemode` also installs the codemode worker's npm dependencies (only
   for the codemode / hybrid servers). `FAMILIAR_HOME=<dir>` writes the manifests
   under `<dir>` instead of your home folder. npm runs as
   `npm ci --ignore-scripts`. Supported on macOS and Linux: Chrome (also Beta,
   Canary, Dev on Linux), Chromium, Edge, Brave, Vivaldi, Opera, Arc (macOS),
   and the Flatpak builds of Chrome, Chromium, Edge and Brave on Linux; a browser
   that is not installed is skipped. Windows (Git Bash): Chrome, Edge, Brave.
3. Restart the browser.

## 2. Register the MCP server

The server is `node <absolute path>/host/mcp-server.js`, spoken to over
stdio. Environment variables it reads:

| Variable | Default | Use |
|---|---|---|
| `FAMILIAR_SESSION` | a random id per process | The session id. A fixed value makes a restarted client resume the same session and tab group. |
| `FAMILIAR_SESSION_NAME` | none | A label, shown as the tab group title `MCP: <name>` and in `browser_status`. |
| `FAMILIAR_TOOLS` | all tools | Comma-separated tool names to list; others are not offered. |
| `FAMILIAR_HIDE_TOOLS` | none | Comma-separated tool names to leave out. |
| `FAMILIAR_PIPE` | per-user socket | The bridge socket. Only for tests or a second install. |

Familiar lists more than 30 tools; their schemas cost a small model several
thousand tokens on every request. `FAMILIAR_TOOLS` or `FAMILIAR_HIDE_TOOLS` trims that,
for example
`FAMILIAR_HIDE_TOOLS=debug,debug_timings,retranscribe_recording,update_plan`.

Generic stdio entry (most clients use this shape):

```json
{
  "mcpServers": {
    "familiar": {
      "command": "node",
      "args": ["/absolute/path/to/familiar/host/mcp-server.js"],
      "env": { "FAMILIAR_SESSION_NAME": "my-agent" }
    }
  }
}
```

Claude Code: `claude mcp add familiar -- node "/absolute/path/host/mcp-server.js"`.

Give the client a per-call timeout of at least 190 seconds if it has one:
`browser_batch` and `shortcuts_execute` may take up to 180 s and
`switch_browser` waits up to 100 s for a click. The server does not send
progress notifications.

## 3. The pi coding agent

Verified read-only on this machine on 2026-12-04 (pi 1.8.0,
`@earendil-works/pi-coding-agent` under `/opt/homebrew/lib/node_modules`):

- pi reads `~/.pi/agent/mcp.json`. It has one server, `familiar`, with
  `command` `/opt/homebrew/bin/node`, `args`
  `["/path/to/familiar/host/mcp-server.js"]`,
  `"exposure": "direct"`, a `description`, and no `env` and no `timeout`.
- pi's schema for a stdio server
  (`dist/core/mcp-config-schema.d.ts`) also has `env`, `cwd`, `timeout`,
  `toolExposure`, `enabled` and `protocol`.
- `timeout` is per request, in seconds; pi's default is 60
  (`DEFAULT_TIMEOUT_SECONDS = 60`, used as `(config.timeout ?? 60) * 1000` in
  pi's bundle). Progress notifications from the server would reset it, but this
  server sends none, so with the default a `browser_batch` or `switch_browser`
  longer than 60 s is cut off.
- Exposures (`exposure` for the server, `toolExposure` per tool): `direct`
  (declared to the model like a built-in tool), `codemode` (callable from
  codemode scripts only; pi's default), `deferred` (declared once tool_search
  loads it), `hidden` (registered but unreachable). `toolExposure` keys are
  tool names as the server offers them, or patterns where `*` matches any
  characters; an exact name wins over patterns.
- pi expands `${NAME}` and `!cmd` in values (per the schema's notes); not
  needed here.

A suggested entry (an example only; this package did not edit `~/.pi`):

```json
{
  "mcpServers": {
    "familiar": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/path/to/familiar/host/mcp-server.js"],
      "exposure": "direct",
      "timeout": 190,
      "env": {
        "FAMILIAR_SESSION": "pi",
        "FAMILIAR_SESSION_NAME": "pi"
      },
      "toolExposure": {
        "debug": "hidden",
        "debug_timings": "hidden",
        "retranscribe_recording": "hidden",
        "update_plan": "hidden",
        "shortcuts_*": "deferred"
      }
    }
  }
}
```

- `FAMILIAR_SESSION: "pi"` makes every pi run the same session, so a restart picks
  up the same tab group directly (without it a new run still reuses the most
  recent unowned `MCP` group, see [sessions.md](sessions.md)). Two pi
  instances running at the same time with the same fixed id share one session
  and one group; give each its own id if you run several.
- `timeout: 190` keeps `browser_batch` (180 s) from being cut off.
- `toolExposure` hides tools a local model rarely needs. `FAMILIAR_HIDE_TOOLS` in
  `env` does the same on the server side, for any client.

Unverified: whether pi shows MCP server stderr anywhere, and how pi reacts to
an MCP cancellation of a long call (the server supports it, see
[sessions.md](sessions.md)).

For the model itself: a local-model profile for page reading is in
[agent.md](agent.md), and a system-prompt snippet in
[pi-system-prompt.md](pi-system-prompt.md) (both written by other packages;
missing links mean they are not merged yet).

## 4. Check the connection: host/doctor.js

    node host/doctor.js          # readable report
    node host/doctor.js --json   # for scripts

Read-only. It checks, in order: the node version; the host's npm
dependencies; the bridge socket and whether a native host listens on it;
whether a browser answers through it (it joins as session `familiar-doctor` and
calls `get_config` and `list_connected_browsers`, 5 s limit); the native
messaging manifest of every known browser (present, parses, its `path` exists
and is executable, `allowed_origins`); `config.json` (does it parse; the
report lists its keys, never its values); the last lines of
`host-exits.log`; then the agent side: the Firefox manifest
(`allowed_extensions`) and add-on, which Chromium profiles have this folder's
extension loaded, the node the native host launcher records, every MCP client
entry named `familiar` (Claude Code user scope and projects, pi) with whether
its command and server file exist and whether it is this checkout, and whether
the MCP server starts and lists its tools (started against a scratch socket, so
it reaches no browser). The Get started page's Agent connection row counts the
agents connected right now, so it is red while no agent session runs; these
lines say whether one could connect. Exit code 0 when a browser answered, 1
otherwise. Each failed
line comes with a "Next step".

`FAMILIAR_HOME` and `FAMILIAR_PIPE` point it at another home folder and socket (the
tests use this).

From the model's side, `browser_status` gives the same picture from inside the
browser, and `list_connected_browsers` lists the browsers.
