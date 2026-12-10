// Run history: chrome.storage.local["familiar_shortcut_runs_v1"] = { runs: [Run] },
// newest first, at most 50.
//
// Run = { runId, shortcutId, command, trigger: "tool" | "schedule" | "settings" | "menu",
//         mode: "steps" | "caller" | "panel", startedAt, finishedAt, ok,
//         summary, error }
// A run still going has finishedAt null and ok null.

// A run's summary is the answer a person reads on the Shortcuts page (a
// headless prompt run's whole reply), so it is kept long.
export const SUMMARY_MAX = 4000;
/** Set when a desktop notification could not be shown (read by the Shortcuts page). */
export const NOTIFY_FAILED_KEY = "familiar_notify_failed";

export const RUNS_KEY = "familiar_shortcut_runs_v1";
export const MAX_RUNS = 50;

/**
 * Pure. Make a page-controlled string safe to show on one line: control
 * characters removed, every run of whitespace collapsed to one space, double
 * quotes turned into single ones (so the text cannot close the quotes it is
 * printed in), cut to `max` characters with "...".
 */
export function oneLine(value, max = 200) {
  let s = value === undefined || value === null ? "" : String(value);
  // Whitespace controls (newline, tab, CR) become spaces before the rest of
  // the control range is dropped, so "a\nb" reads "a b", not "ab".
  s = s.replace(/[\t\n\r\v\f\u2028\u2029]/g, " ");
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");
  s = s.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  if (s.length > max) s = s.slice(0, Math.max(0, max - 3)).trimEnd() + "...";
  return s;
}

export function newRunId(now = Date.now(), random = Math.random) {
  let r = "";
  while (r.length < 4) r += Math.floor(random() * 36).toString(36);
  return `run_${now.toString(36)}${r}`;
}

function readRuns(stored) {
  const runs = stored && Array.isArray(stored.runs) ? stored.runs : [];
  return runs.filter((r) => r && typeof r === "object" && typeof r.runId === "string");
}

export function makeHistory({ area } = {}) {
  const getArea = () => area || globalThis.chrome.storage.local;
  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  async function read() {
    try {
      const got = await getArea().get(RUNS_KEY);
      return readRuns(got && got[RUNS_KEY]);
    } catch {
      return [];
    }
  }
  async function write(runs) {
    await getArea().set({ [RUNS_KEY]: { runs: runs.slice(0, MAX_RUNS) } });
  }

  return {
    listRuns: read,
    async getRun(runId) {
      return (await read()).find((r) => r.runId === runId) || null;
    },
    addRun(run) {
      return serial(async () => {
        const full = {
          runId: run.runId,
          shortcutId: run.shortcutId || null,
          command: run.command || "",
          trigger: run.trigger || "tool",
          mode: run.mode || "steps",
          startedAt: run.startedAt ?? Date.now(),
          finishedAt: run.finishedAt ?? null,
          ok: run.ok ?? null,
          summary: oneLine(run.summary || "", SUMMARY_MAX),
          error: run.error ? oneLine(run.error, 300) : null
        };
        const runs = await read();
        await write([full, ...runs.filter((r) => r.runId !== full.runId)]);
        return full;
      });
    },
    updateRun(runId, patch) {
      return serial(async () => {
        const runs = await read();
        const i = runs.findIndex((r) => r.runId === runId);
        if (i < 0) return null;
        const p = { ...patch };
        if ("summary" in p) p.summary = oneLine(p.summary || "", SUMMARY_MAX);
        if ("error" in p) p.error = p.error ? oneLine(p.error, 300) : null;
        runs[i] = { ...runs[i], ...p };
        await write(runs);
        return runs[i];
      });
    },
    clear() {
      return serial(() => write([]));
    }
  };
}
