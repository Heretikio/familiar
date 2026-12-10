// Discover the host-side package modules.
//
// A work package adds host behaviour by dropping one file into host/tools/
// (tool schemas, tools answered inside the MCP server process, per-tool
// timeouts) or host/native/ (messages and tools handled by the native host).
// Nothing else has to be edited to register it, which is what lets packages be
// built on separate branches without touching the same lines.
//
// Files load in name order. A file whose name starts with "_" is skipped, so a
// package can keep private helpers next to its module.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listDir(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^[a-z0-9][\w.-]*\.js$/i.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

export function moduleFiles(dirName) {
  const files = listDir(path.join(HOST_DIR, dirName));
  // Test hook: FAMILIAR_TEST_MODULES names a directory holding its own tools/ and
  // native/ folders, loaded after the real ones. It lets a test add a fixture
  // module without writing into the checkout.
  if (process.env.FAMILIAR_TEST_MODULES) {
    files.push(...listDir(path.join(process.env.FAMILIAR_TEST_MODULES, dirName)));
  }
  return files;
}

/** Import every module in host/<dirName>/. A broken module is skipped, loudly. */
export async function loadModules(dirName) {
  const loaded = [];
  for (const file of moduleFiles(dirName)) {
    try {
      loaded.push({ name: path.basename(file), module: await import(pathToFileURL(file).href) });
    } catch (e) {
      process.stderr.write(`[familiar] could not load ${dirName}/${path.basename(file)}: ${e && e.message}\n`);
    }
  }
  return loaded;
}
