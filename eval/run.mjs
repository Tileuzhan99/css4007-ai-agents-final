#!/usr/bin/env node
// Runs the evaluation set against the REAL model and tools, scores every case, and writes
// eval/results/<timestamp>.json and .md.
//
//   npm run eval                       all cases
//   npm run eval -- --only chain-georgia,unknown-city
//   npm run eval -- --delay 15000      pause between cases (free-tier rate limit)
import fs from 'node:fs';
import path from 'node:path';
import { createClient, LLMError } from '../src/model-client.mjs';
import { loadConfig } from '../src/config.mjs';
import { runAgent } from '../src/agent.mjs';
import { createRegistry, defaultTools } from '../src/tools/index.mjs';
import { createJsonlLogger } from '../src/logger.mjs';
import { scoreCase } from './score.mjs';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const only = opt('only', '')?.split(',').filter(Boolean) ?? [];
const delayMs = Number(opt('delay', '10000'));

const cases = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url), 'utf8')).filter((c) => !only.length || only.includes(c.id));
// The evaluation may wait longer on rate limits than an interactive user would.
const client = createClient({ ...loadConfig(), maxRetries: 4, maxRetryWaitMs: 90_000 });
if (!client.config.apiKey) throw new LLMError('LLM_API_KEY is not set');
const logger = createJsonlLogger('logs/eval-tool-calls.jsonl');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rows = [];
for (const [i, c] of cases.entries()) {
  if (i > 0) await sleep(delayMs);
  // Wrap every tool so the scorer can see what the tools actually returned.
  const outputs = [];
  const registry = createRegistry(
    defaultTools.map((t) => ({
      ...t,
      async execute(args, deps) {
        const result = await t.execute(args, deps);
        outputs.push({ tool: t.name, args, result });
        return result;
      },
    })),
  );
  const started = Date.now();
  const result = await runAgent(c.prompt, { complete: client.complete, registry, logger });
  const ms = Date.now() - started;
  const score = scoreCase(c, result, outputs);
  rows.push({ ...c, result, ms, score });
  const failed = score.checks.filter((x) => !x.pass).map((x) => `${x.name}${x.detail ? ` (${x.detail})` : ''}`);
  console.log(`${score.pass ? 'PASS' : 'FAIL'}  ${c.id.padEnd(24)} tools=${result.toolCalls.map((t) => t.tool).join('>') || '-'}  ${(ms / 1000).toFixed(1)}s  ${result.tokens ?? '?'} tok${failed.length ? `\n      failed: ${failed.join('; ')}` : ''}`);
}

const passed = rows.filter((r) => r.score.pass).length;
const totalTokens = rows.reduce((s, r) => s + (r.result.tokens ?? 0), 0);
console.log(`\n${passed}/${rows.length} cases passed, ${totalTokens} tokens`);

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dir = path.join('eval', 'results');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${stamp}.json`), JSON.stringify({ model: client.config.model, date: new Date().toISOString(), passed, total: rows.length, totalTokens, rows }, null, 2));

const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n+/g, ' ');
const md = [
  `# Evaluation run ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
  '',
  `Model: \`${client.config.model}\` · **${passed}/${rows.length} passed** · ${totalTokens} tokens`,
  '',
  '| Case | Category | Tools called | Rounds | Grounded | Result | Failed checks |',
  '|---|---|---|---|---|---|---|',
  ...rows.map((r) => {
    const g = r.result.grounding ? (r.result.grounding.ok ? (r.result.grounding.repaired ? 'yes (repaired)' : 'yes') : 'NO') : '–';
    const failed = r.score.checks.filter((x) => !x.pass).map((x) => `${x.name}${x.detail ? `: ${x.detail}` : ''}`).join('; ');
    return `| ${r.id} | ${r.category} | ${r.result.toolCalls.map((t) => `${t.tool}${t.ok ? '' : ` ✗${t.error?.kind}`}`).join(' → ') || '–'} | ${r.result.rounds} | ${g} | ${r.score.pass ? 'PASS' : '**FAIL**'} | ${esc(failed)} |`;
  }),
  '',
  '## Answers',
  '',
  ...rows.flatMap((r) => [`### ${r.id}`, '', `> ${esc(r.prompt)}`, '', r.result.answer || `_(${r.result.stopReason}: ${r.result.error ?? 'no answer'})_`, '']),
].join('\n');
fs.writeFileSync(path.join(dir, `${stamp}.md`), md);
console.log(`Results: ${path.join(dir, `${stamp}.md`)}`);
