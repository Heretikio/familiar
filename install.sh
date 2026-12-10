#!/bin/bash
#
# Familiar setup. Tells each Chromium-based browser on this machine where the
# native messaging host lives, so the extension can reach the local MCP bridge.
# Works on macOS, Linux, and Windows (Git Bash / MSYS).
#
#   ./install.sh [--dry-run] [--with-codemode] [--keep-old] <extension-id> [<extension-id> ...]
#
#   --dry-run        show the files that would be created; create none
#   --keep-old       do not offer to remove manifests of the pre-rename host
#   --with-codemode  fetch npm packages for the code mode worker as well
#                    (needed only by the codemode and hybrid servers)
#   FAMILIAR_HOME=<dir>  root for all manifest locations, in place of $HOME
#                        (OCIC_HOME is read too, deprecated)
#
# The manifest's "key" fixes the extension id at kelihhhoojpjjjjkbijimbpieakdkble
# in every Chromium browser. Builds from before the key had a folder-derived id;
# list that one too while a profile still runs it.

set -e

show_help() {
  cat << 'HELP'
Usage: ./install.sh [--dry-run] [--with-codemode] [--keep-old] <extension-id> [<extension-id> ...]

Give the extension's id: kelihhhoojpjjjjkbijimbpieakdkble, fixed by the key in
extension/manifest.json, the same in every Chromium browser and profile.

To check it:
  a) visit the extensions page (chrome://extensions, brave://extensions, ...)
  b) switch on developer mode
  c) choose "Load unpacked" and pick this repo's extension/ folder
  d) the id is the 32-letter string printed on the extension's card
  e) a profile still running a build from before the key shows another id:
     pass that one as well until the profile loads the new build

Flags: --dry-run lists what would be written and writes nothing;
       --with-codemode also installs the code mode worker's packages;
       --keep-old leaves manifests of the earlier host name in place (by
       default you are asked whether to remove them; the answer defaults to yes).
Set FAMILIAR_HOME=<dir> to put the manifests under <dir> rather than $HOME
(OCIC_HOME, the name before the rename, still works but is deprecated).
HELP
}

dry=0
codemode=0
keep_old=0
ids=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --with-codemode) codemode=1 ;;
    --keep-old) keep_old=1 ;;
    -h|--help) show_help; exit 0 ;;
    -*) printf 'Unknown option: %s\n\n' "$1"; show_help; exit 1 ;;
    *)
      # Ids end up inside JSON, so only plain id characters are accepted.
      case "$1" in
        *[!A-Za-z0-9_-]*|"")
          echo "Error: '$1' does not look like an extension ID (allowed: letters, digits, '-' and '_')."
          exit 1
          ;;
      esac
      ids+=("$1")
      ;;
  esac
  shift
done

if [ "${#ids[@]}" = 0 ]; then
  show_help
  exit 1
fi

case "$0" in
  */*) REPO_ROOT=$(cd -- "${0%/*}" && pwd) ;;
  *) REPO_ROOT=$(pwd) ;;
esac
HOST_DIR="$REPO_ROOT/host"
WORKER_DIR="$HOST_DIR/codemode/worker"
# The native host name is fixed: the extension asks the browser for this name.
HOST_NAME="io.heretik.familiar"
# The host's name before the rename to Familiar. Its manifests point browsers
# at a host that no longer answers to that name; they are offered for removal.
OLD_HOST_NAME="com.anthropic.open_claude_in_chrome"
old_manifests=()

os_name=$(uname -s)
case "$os_name" in
  Darwin) PLATFORM=mac ;;
  Linux) PLATFORM=linux ;;
  MINGW*|MSYS*|CYGWIN*) PLATFORM=windows ;;
  *)
    echo "Error: $os_name is not supported. Use macOS, Linux, or Windows through Git Bash / MSYS."
    exit 1
    ;;
esac

# All manifest locations hang off this folder, which lets the tests point the
# script at a scratch directory.
TARGET_HOME="${FAMILIAR_HOME:-${OCIC_HOME:-$HOME}}"
[ "$dry" = 1 ] && echo "Dry run: no files will be created or changed."

# put_file PATH [MODE]: copy stdin to PATH. In a dry run, swallow stdin and
# only announce the path.
put_file() {
  if [ "$dry" = 1 ]; then
    cat > /dev/null
    echo "Would write: $1"
    return 0
  fi
  mkdir -p "${1%/*}"
  cat > "$1"
  [ -z "$2" ] || chmod "$2" "$1"
}

# Restore packages exactly as locked, with lifecycle scripts disabled. Falls
# back to a resolving install only when the lock cannot be used.
restore_packages() {
  if [ ! -f package-lock.json ]; then
    npm install --ignore-scripts
    return
  fi
  npm ci --ignore-scripts || npm install --ignore-scripts
}

# Quote a value for a JSON string: double the backslashes, escape the quotes.
as_json_string() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# workerd ships its binary in a per-platform npm package; this checks that it
# actually runs.
workerd_runs() {
  (cd "$WORKER_DIR" && node -e '
    import("workerd")
      .then((mod) => {
        let bin = mod.default;
        if (bin && bin.default) bin = bin.default;
        require("child_process").execFileSync(bin, ["--version"], { stdio: "ignore" });
      })
      .catch(() => process.exit(1));
  ') > /dev/null 2>&1
}

NODE_BIN=$(command -v node 2> /dev/null || true)
if [ -z "$NODE_BIN" ]; then
  echo "Error: no node on PATH. Familiar needs Node.js 18 or later."
  exit 1
fi

if ! [ -d "$HOST_DIR/node_modules" ]; then
  if [ "$dry" = 1 ]; then
    echo "Would run: (cd \"$HOST_DIR\" && npm ci --ignore-scripts)"
  else
    echo "Fetching the host's npm packages..."
    (cd "$HOST_DIR" && restore_packages)
  fi
fi

# The code mode worker is opt-in: the plain server never loads it and its
# packages are large.
if [ "$codemode" = 1 ] && [ -f "$WORKER_DIR/package.json" ] && [ ! -d "$WORKER_DIR/node_modules" ]; then
  if [ "$dry" = 1 ]; then
    echo "Would run: (cd \"$WORKER_DIR\" && npm ci --ignore-scripts)"
  else
    echo "Fetching npm packages for the code mode worker (--with-codemode)..."
    (cd "$WORKER_DIR" && restore_packages)
    if ! workerd_runs; then
      # Only this one package gets to run its own install step.
      echo "workerd would not start; letting its own install step run..."
      (cd "$WORKER_DIR" && npm rebuild workerd) || true
      if ! workerd_runs; then
        echo "Warning: workerd still fails to start, so execute_code will say the sandbox is unavailable."
        echo "         Try (cd \"$WORKER_DIR\" && npm install), and check that workerd supports this platform."
      fi
    fi
  fi
fi

# JSON array body for allowed_origins: one chrome-extension:// origin per id.
ORIGINS=$(
  first=1
  for id in "${ids[@]}"; do
    [ "$first" = 1 ] || printf ','
    first=0
    printf '\n    "chrome-extension://%s/"' "$id"
  done
)

# emit_manifest PROGRAM: the native messaging manifest. PROGRAM must already be
# escaped for a JSON string.
emit_manifest() {
  cat << JSON
{
  "name": "$HOST_NAME",
  "description": "Familiar native host: connects the browser extension to local MCP servers",
  "path": "$1",
  "type": "stdio",
  "allowed_origins": [$ORIGINS
  ]
}
JSON
}

# install_host LABEL DIR: drop the manifest into one browser's
# NativeMessagingHosts DIR, if that browser's profile folder exists.
install_host() {
  local parent="${2%/*}"
  [ ! -f "$2/$OLD_HOST_NAME.json" ] || old_manifests+=("$2/$OLD_HOST_NAME.json")
  if [ ! -d "$parent" ]; then
    echo "  Skipping $1: not installed here (no profile folder)"
    return 0
  fi
  emit_manifest "$(as_json_string "$HOST_LAUNCHER")" | put_file "$2/$HOST_NAME.json" 644
  [ "$dry" = 1 ] || echo "  $1: wrote $2/$HOST_NAME.json"
}

# Browsers start native hosts with almost no environment, so the launcher
# names node by absolute path instead of trusting PATH.
# Both paths are single-quoted (each ' written as '\''), so nothing in a
# folder name ($, backticks, double quotes) runs when the browser starts it.
sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

make_posix_launcher() {
  HOST_LAUNCHER="$HOST_DIR/native-host-wrapper.sh"
  printf '#!/bin/sh\nexec %s %s\n' "$(sh_quote "$NODE_BIN")" "$(sh_quote "$HOST_DIR/native-host.js")" | put_file "$HOST_LAUNCHER" 755
  [ "$dry" = 1 ] || echo "Launcher written: $HOST_LAUNCHER"
}

setup_windows() {
  local node_exe="$NODE_BIN"
  # Git Bash can drop the .exe suffix from the path it reports.
  [ -f "$node_exe" ] || [ ! -f "$node_exe.exe" ] || node_exe="$node_exe.exe"
  local launcher="$HOST_DIR/native-host-wrapper.bat"
  local manifest="$HOST_DIR/$HOST_NAME.json"

  # cmd.exe runs this, so it gets Windows paths and CRLF endings; extra
  # arguments from the browser are passed through.
  printf '@echo off\r\n"%s" "%s" %%*\r\n' "$(cygpath -w "$node_exe")" "$(cygpath -w "$HOST_DIR/native-host.js")" | put_file "$launcher"
  echo "Launcher: $launcher"
  emit_manifest "$(as_json_string "$(cygpath -w "$launcher")")" | put_file "$manifest"
  echo "Manifest: $manifest"
  if [ "$dry" = 1 ]; then
    echo "Would add HKCU registry entries for Google Chrome, Microsoft Edge and Brave."
    return 0
  fi

  local manifest_win label key
  manifest_win=$(cygpath -w "$manifest")
  while IFS='|' read -r label key; do
    [ -n "$label" ] || continue
    # MSYS would mangle a leading "/", hence the doubled slashes on reg.exe flags.
    if MSYS_NO_PATHCONV=1 reg.exe add "$key\\$HOST_NAME" //ve //t REG_SZ //d "$manifest_win" //f > /dev/null 2>&1; then
      echo "  $label: registry entry added"
    else
      echo "  $label: reg.exe failed, not registered"
    fi
  done << 'KEYS'
Google Chrome|HKCU\Software\Google\Chrome\NativeMessagingHosts
Microsoft Edge|HKCU\Software\Microsoft\Edge\NativeMessagingHosts
Brave|HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts
KEYS
}

printf '\nSetting up the native host for: %s\n\n' "${ids[*]}"

case "$PLATFORM" in
  mac)
    make_posix_launcher
    # host/doctor.js has the same list (MANIFEST_DIRS); a test compares them.
    install_host "Google Chrome" "$TARGET_HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    install_host "Google Chrome Beta" "$TARGET_HOME/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"
    install_host "Google Chrome Canary" "$TARGET_HOME/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts"
    install_host "Chromium" "$TARGET_HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    install_host "Microsoft Edge" "$TARGET_HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    install_host "Brave Browser" "$TARGET_HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    install_host "Vivaldi" "$TARGET_HOME/Library/Application Support/Vivaldi/NativeMessagingHosts"
    install_host "Opera" "$TARGET_HOME/Library/Application Support/com.operasoftware.Opera/NativeMessagingHosts"
    install_host "Arc" "$TARGET_HOME/Library/Application Support/Arc/User Data/NativeMessagingHosts"
    ;;
  linux)
    make_posix_launcher
    install_host "Google Chrome" "$TARGET_HOME/.config/google-chrome/NativeMessagingHosts"
    install_host "Google Chrome Beta" "$TARGET_HOME/.config/google-chrome-beta/NativeMessagingHosts"
    install_host "Google Chrome Dev" "$TARGET_HOME/.config/google-chrome-unstable/NativeMessagingHosts"
    install_host "Google Chrome Canary" "$TARGET_HOME/.config/google-chrome-canary/NativeMessagingHosts"
    install_host "Microsoft Edge" "$TARGET_HOME/.config/microsoft-edge/NativeMessagingHosts"
    install_host "Brave Browser" "$TARGET_HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    install_host "Chromium" "$TARGET_HOME/.config/chromium/NativeMessagingHosts"
    install_host "Vivaldi" "$TARGET_HOME/.config/vivaldi/NativeMessagingHosts"
    install_host "Opera" "$TARGET_HOME/.config/opera/NativeMessagingHosts"
    install_host "Brave Browser (Flatpak)" "$TARGET_HOME/.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    install_host "Google Chrome (Flatpak)" "$TARGET_HOME/.var/app/com.google.Chrome/config/google-chrome/NativeMessagingHosts"
    install_host "Microsoft Edge (Flatpak)" "$TARGET_HOME/.var/app/com.microsoft.Edge/config/microsoft-edge/NativeMessagingHosts"
    install_host "Chromium (Flatpak)" "$TARGET_HOME/.var/app/org.chromium.Chromium/config/chromium/NativeMessagingHosts"
    # Flatpak sandboxes hide the home folder from the browser unless granted,
    # and then it cannot launch the host.
    sandboxed=""
    for app in com.brave.Browser com.google.Chrome com.microsoft.Edge org.chromium.Chromium; do
      [ ! -d "$TARGET_HOME/.var/app/$app" ] || sandboxed="$sandboxed $app"
    done
    if [ -n "$sandboxed" ]; then
      echo ""
      echo "Flatpak browser(s) here:$sandboxed"
      echo "  Grant each one home folder access, or it cannot launch the native host:"
      for app in $sandboxed; do
        echo "    flatpak override --user --filesystem=home $app"
      done
      echo "  Afterwards fully quit the browser and reopen it."
    fi
    ;;
  windows)
    setup_windows
    ;;
esac

# Manifests of the pre-rename host name.
if [ "${#old_manifests[@]}" -gt 0 ] && [ "$keep_old" = 0 ]; then
  echo ""
  echo "Found ${#old_manifests[@]} manifest(s) of the earlier host name ($OLD_HOST_NAME):"
  for f in "${old_manifests[@]}"; do echo "  $f"; done
  if [ "$dry" = 1 ]; then
    echo "Would ask whether to remove them (default yes)."
  else
    answer=""
    if [ -t 0 ]; then
      printf 'Remove them? [Y/n] '
      read -r answer || answer=""
    fi
    case "$answer" in
      [nN]*) echo "Kept them." ;;
      *)
        for f in "${old_manifests[@]}"; do rm -f -- "$f" && echo "  removed $f"; done
        ;;
    esac
  fi
fi

if [ "$dry" = 1 ]; then
  printf '\nDry run complete; the disk is untouched.\n'
  exit 0
fi

# How the server path looks typed into a shell, and inside a JSON array
# (Windows backslashes doubled there).
SERVER_JS="$HOST_DIR/mcp-server.js"
[ "$PLATFORM" != windows ] || SERVER_JS=$(cygpath -w "$SERVER_JS")
SERVER_JS_JSON="${SERVER_JS//\\/\\\\}"

cat << DONE

Done. Next steps:

  1. Quit the browser fully and start it again so it rereads its manifests.

  2. Register the MCP server with your client (any stdio MCP client). For Claude Code:

     claude mcp add familiar -- node "$SERVER_JS"

     Elsewhere: command "node", args ["$SERVER_JS_JSON"]. docs/guide/setup.md has more.

  3. Verify the link end to end:
     node "$HOST_DIR/doctor.js"

  After updating Familiar's files later, reload the extension: the reload arrow
  on the Familiar card in the extensions page, or node "$HOST_DIR/doctor.js" --reload.
  Restarting the browser is not enough.

DONE
