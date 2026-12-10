#!/bin/sh
# Builds the Firefox/LibreWolf extension from extension/.
#
#   ./firefox/build.sh      -> dist/firefox/ (load it in about:debugging)
#                              dist/familiar.xpi (install it permanently)
#
# Firefox needs its own manifest and the file must be called manifest.json at
# the root of the package, so the Chromium one is generated away rather than
# kept as a second copy that drifts (see firefox/manifest.mjs).
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/dist"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cp -R "$root/extension" "$tmp/extension"
node "$root/firefox/manifest.mjs" "$root/extension/manifest.json" "$tmp/extension/manifest.json"
rm -f "$tmp/extension/manifest.chromium.json"
# The manifest differs from Chromium's, so this build gets its own build id;
# a copied Chromium id would make Familiar report its own files as changed.
node "$root/host/build-list.js" "$tmp/extension" >/dev/null

rm -rf "$out/firefox" "$out/familiar.xpi"
mkdir -p "$out"
cp -R "$tmp/extension" "$out/firefox"
(cd "$tmp/extension" && zip -qr "$out/familiar.xpi" . -x '.DS_Store')

echo "load:    $out/firefox/manifest.json"
echo "install: $out/familiar.xpi"
