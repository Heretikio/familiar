#!/usr/bin/env bash
# Developer tool: make running MCP clients pick up edited server code.
#
# An MCP client keeps its server process for the whole session, so after you
# change files under host/ the old code keeps answering. This script stops
# every MCP server started from THIS checkout (plain, codemode and hybrid) and
# the code-mode sandbox processes (wrangler / workerd) under its worker folder.
# The client then starts a fresh server from disk the next time it connects.
#
#   ./refresh-mcp.sh           check, report, then stop them
#   ./refresh-mcp.sh --check   check and report only; stop nothing
#
# Only processes whose command line (or working folder) is inside this
# checkout's host/ folder are touched; other node or wrangler processes on the
# machine are left alone.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
HOST_DIR="$ROOT/host"
CODEMODE_DIR="$HOST_DIR/codemode"
WORKER_DIR="$CODEMODE_DIR/worker"

CHECK_ONLY=0
case "${1:-}" in
  "") ;;
  --check) CHECK_ONLY=1 ;;
  -h|--help)
    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "Unknown option: $1 (use --check, or no option)"
    exit 1
    ;;
esac

# --- Pre-flight: refuse to kill anything if the code on disk would not start ---

problems=()
check_syntax() {
  local f="$1"
  if [ ! -f "$f" ]; then
    problems+=("missing: $f")
  elif ! node --check "$f" > /dev/null 2>&1; then
    problems+=("does not parse (node --check): $f")
  fi
}
require_text() {
  # $1 file, $2 fixed string that must appear in it, $3 what it means
  if [ -f "$1" ] && ! grep -qF -- "$2" "$1"; then
    problems+=("$3 ($1 lacks: $2)")
  fi
}

for f in "$HOST_DIR/mcp-server.js" "$HOST_DIR/tool-runtime.js" "$HOST_DIR/tool-definitions.js" "$HOST_DIR/endpoint.js" "$HOST_DIR/parent-watch.js"; do
  check_syntax "$f"
done
if [ -d "$CODEMODE_DIR" ]; then
  for f in "$CODEMODE_DIR/common.js" "$CODEMODE_DIR/server-codemode.js" "$CODEMODE_DIR/server-hybrid.js" "$WORKER_DIR/worker.js"; do
    check_syntax "$f"
  done
  # The model-facing instructions are defined once in common.js and handed to
  # both servers; check the identifiers, not their wording.
  require_text "$CODEMODE_DIR/common.js" "export const BROWSER_GUIDANCE" "server instructions are not exported"
  require_text "$CODEMODE_DIR/common.js" "export const RECORDING_GUIDANCE" "recording instructions are not exported"
  require_text "$CODEMODE_DIR/common.js" "export function executeCodeDescription" "the execute_code description builder is not exported"
  require_text "$CODEMODE_DIR/server-codemode.js" "buildCodemodeServer" "the codemode server builder is missing"
  require_text "$CODEMODE_DIR/server-hybrid.js" "buildHybridServer" "the hybrid server builder is missing"
  require_text "$CODEMODE_DIR/server-codemode.js" "BROWSER_GUIDANCE" "the codemode server does not pass its instructions"
  require_text "$CODEMODE_DIR/server-hybrid.js" "BROWSER_GUIDANCE" "the hybrid server does not pass its instructions"
  require_text "$CODEMODE_DIR/server-hybrid.js" "RECORDING_GUIDANCE" "the hybrid server does not pass its recording instructions"
fi

if [ ${#problems[@]} -gt 0 ]; then
  echo "Pre-flight failed; nothing was stopped:"
  for p in "${problems[@]}"; do echo "  - $p"; done
  echo "Fix these first, or a restarted server would fail to start."
  exit 1
fi
echo "Pre-flight ok: the server files on disk parse."

# --- Finding processes from this checkout ---

regex_escape() {
  printf '%s' "$1" | sed -e 's/[][\.*^$+?(){}|/]/\\&/g'
}

# PIDs whose command line contains the given path.
pids_for_path() {
  pgrep -f -- "$(regex_escape "$1")" 2>/dev/null | grep -v "^$$\$" || true
}

# The working folder of a pid (empty when it cannot be read).
cwd_of() {
  local pid="$1"
  if [ -e "/proc/$pid/cwd" ]; then
    readlink "/proc/$pid/cwd" 2>/dev/null || true
  elif command -v lsof > /dev/null 2>&1; then
    lsof -a -d cwd -Fn -p "$pid" 2>/dev/null | sed -n 's/^n//p' | head -1
  fi
}

# Sandbox processes: wrangler or workerd started from the worker folder
# (directly, or through npx with the worker folder as working folder).
sandbox_pids() {
  {
    pids_for_path "$WORKER_DIR"
    for pid in $(pgrep -f -- 'wrangler|workerd' 2>/dev/null || true); do
      [ "$pid" = "$$" ] && continue
      case "$(cwd_of "$pid")" in
        "$WORKER_DIR"|"$WORKER_DIR"/*) echo "$pid" ;;
      esac
    done
  } | sort -u
}

count() { if [ -z "$1" ]; then echo 0; else echo "$1" | wc -l | tr -d ' '; fi; }

report() {
  HYBRID=$(pids_for_path "$CODEMODE_DIR/server-hybrid.js")
  CODEMODE=$(pids_for_path "$CODEMODE_DIR/server-codemode.js")
  DEFAULT=$(pids_for_path "$HOST_DIR/mcp-server.js")
  SANDBOX=$(sandbox_pids)
  echo "MCP servers running from $HOST_DIR:"
  for row in "hybrid:$HYBRID" "codemode:$CODEMODE" "default (mcp-server.js):$DEFAULT"; do
    local label="${row%%:*}" pids="${row#*:}" n
    n=$(count "$pids")
    if [ "$n" -gt 1 ]; then
      echo "  $label: $n (more than one: probably one per client session, or stale ones)"
    else
      echo "  $label: $n"
    fi
  done
  echo "  sandbox processes (wrangler/workerd): $(count "$SANDBOX")"
}

report

if [ "$CHECK_ONLY" = "1" ]; then
  exit 0
fi

# --- Stop them: the sandbox first (it would outlive its server), then the servers ---

kill_all() {
  local pids="$1"
  [ -z "$pids" ] && return 0
  # shellcheck disable=SC2086
  kill -9 $pids 2>/dev/null || true
}

kill_all "$SANDBOX"
kill_all "$HYBRID"
kill_all "$CODEMODE"
kill_all "$DEFAULT"
sleep 1

LEFT="$( { pids_for_path "$CODEMODE_DIR/server-hybrid.js"; pids_for_path "$CODEMODE_DIR/server-codemode.js"; pids_for_path "$HOST_DIR/mcp-server.js"; sandbox_pids; } | sort -u | sed '/^$/d')"
if [ -z "$LEFT" ]; then
  echo "All stopped."
else
  echo "$(count "$LEFT") process(es) survived: $(echo "$LEFT" | tr '\n' ' ')"
  echo "Stop them by hand: kill -9 $(echo "$LEFT" | tr '\n' ' ')"
fi

echo ""
echo "To reconnect: run /mcp in the current Claude Code session (or start a new"
echo "session). The client then starts the server again from the files on disk."
