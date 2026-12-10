#!/usr/bin/env node
//
// Keeps extension/build-files.json (the files the build id covers, see
// extension/familiar/build.js) in step with the extension folder, and writes
// the resulting build id into extension/familiar/build-id.js, the stamp the
// running worker reports. Run it after every change to the extension.
//
//   node host/build-list.js           rewrite the list
//   node host/build-list.js --check   exit 1 when the list is out of date
//   node host/build-list.js <dir>     the same for another copy of the
//                                     extension (firefox/build.sh: its build
//                                     changes manifest.json, so it gets its own id)
//
// Also exports listExtensionFiles() and localBuild() for doctor.js and tests.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BUILD_LIST, BUILD_STAMP, buildFiles, buildHash, stampSource } from "../extension/familiar/build.js";

export const EXTENSION_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "extension");
const IGNORED = new Set([".DS_Store", "Thumbs.db"]);

/** Every file under the extension folder (forward slashes, sorted), the list and the stamp excluded. */
export function listExtensionFiles(dir = EXTENSION_DIR) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (IGNORED.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(dir, p).split(path.sep).join("/"));
    }
  };
  walk(dir);
  return out.filter((f) => f !== BUILD_LIST && f !== BUILD_STAMP).sort();
}

export function readList(dir = EXTENSION_DIR) {
  try {
    return buildFiles(JSON.parse(fs.readFileSync(path.join(dir, BUILD_LIST), "utf-8")));
  } catch {
    return [];
  }
}

const sha256Hex = async (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

/** The build id of the extension folder on disk, computed the way the extension does. */
export async function localBuild(dir = EXTENSION_DIR) {
  return buildHash(readList(dir), async (f) => fs.readFileSync(path.join(dir, f)), sha256Hex);
}

export function writeList(dir = EXTENSION_DIR) {
  const body = {
    about: "Every file of the extension, for the build id (familiar/build.js). Regenerate with: node host/build-list.js",
    files: listExtensionFiles(dir)
  };
  fs.writeFileSync(path.join(dir, BUILD_LIST), JSON.stringify(body, null, 2) + "\n");
  return body.files.length;
}

/** The build id written into the worker's own code (familiar/build-id.js), or null. */
export function readStamp(dir = EXTENSION_DIR) {
  try {
    const m = /LOADED_BUILD = "([0-9a-z]+)"/.exec(fs.readFileSync(path.join(dir, BUILD_STAMP), "utf-8"));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Where firefox/build.sh puts the Firefox build (Firefox and LibreWolf load it from there). */
export const FIREFOX_DIST_DIR = path.join(EXTENSION_DIR, "..", "dist", "firefox");

/** Firefox and LibreWolf (the browser names the extension reports) run the dist/firefox build. */
export const isGecko = (browser) => /^(Firefox|LibreWolf)$/i.test(String(browser || ""));

/**
 * The build id of the Firefox build in dist/firefox, or null when there is
 * none. Its manifest differs from Chromium's, so it has an id of its own.
 */
export async function firefoxBuild(dir = FIREFOX_DIST_DIR) {
  if (!fs.existsSync(path.join(dir, BUILD_LIST))) return null;
  return localBuild(dir);
}

/** Write the current build id into familiar/build-id.js. Returns it. */
export async function writeStamp(dir = EXTENSION_DIR) {
  const id = await localBuild(dir);
  fs.writeFileSync(path.join(dir, BUILD_STAMP), stampSource(id));
  return id;
}

// realpath on both sides: the temp folder is behind a symlink on macOS.
const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const isMain = !!process.argv[1] && realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url));
if (isMain) {
  if (process.argv.includes("--check")) {
    const want = listExtensionFiles();
    const have = readList();
    const same = JSON.stringify(want) === JSON.stringify(have) && readStamp() === (await localBuild());
    process.stdout.write(same ? `build-files.json and the build stamp are up to date (${have.length} files).\n` : "build-files.json or the build stamp is out of date: run node host/build-list.js\n");
    process.exit(same ? 0 : 1);
  }
  const dirArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const dir = dirArg ? path.resolve(dirArg) : EXTENSION_DIR;
  const n = writeList(dir);
  const shown = dirArg ? dir : "extension";
  process.stdout.write(`Wrote ${shown}/${BUILD_LIST} (${n} files) and ${shown}/${BUILD_STAMP}. Build id now ${await writeStamp(dir)}.\n`);
}
