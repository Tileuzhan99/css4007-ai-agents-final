// JSON-lines log of every tool call: one JSON object per line in logs/tool-calls.jsonl.
// The log is evidence of which tools the model actually selected, with which (validated)
// arguments, whether the call succeeded and how long it took.
// Logging must never break the agent: write errors are reported once to stderr and ignored.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LOG_PATH = 'logs/tool-calls.jsonl';

export function createJsonlLogger(file = DEFAULT_LOG_PATH, { onError = (e) => console.error(`[log] cannot write ${file}: ${e.message}`) } = {}) {
  let warned = false;
  return {
    file,
    log(entry) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n', 'utf8');
      } catch (err) {
        if (!warned) onError(err);
        warned = true;
      }
    },
  };
}

/** Logger that keeps entries in memory (tests, or when logging is disabled). */
export function createMemoryLogger() {
  const entries = [];
  return { entries, log: (e) => entries.push(e) };
}
