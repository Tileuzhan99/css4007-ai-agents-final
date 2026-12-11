#!/usr/bin/env node
// Usage:
//   npm start -- "How much is 200 USD in Georgian money and what's the weather in Tbilisi?"
//   npm start -- --trace "..."     also print every tool call to stderr
import { createClient, LLMError } from './model-client.mjs';
import { runAgent } from './agent.mjs';
import { createRegistry } from './tools/index.mjs';
import { createJsonlLogger } from './logger.mjs';

async function main() {
  const argv = process.argv.slice(2);
  const trace = argv.includes('--trace');
  const question = argv.filter((a) => a !== '--trace').join(' ');
  if (!question.trim()) {
    console.error('Usage: npm start -- [--trace] "your travel question"');
    process.exitCode = 2;
    return;
  }
  try {
    const client = createClient();
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)/.test(client.config.baseUrl);
    if (!client.config.apiKey && !isLocal) {
      throw new LLMError('LLM_API_KEY is not set. Copy .env.example to .env and add your key.');
    }
    const fileLog = createJsonlLogger();
    const logger = {
      log(entry) {
        fileLog.log(entry);
        if (trace) {
          const status = entry.ok ? 'ok' : `${entry.error.kind}: ${entry.error.message}`;
          const how = entry.source === 'executed' ? `${entry.ms} ms` : entry.source;
          console.error(`[tool] round ${entry.round} ${entry.tool}(${JSON.stringify(entry.args)}) -> ${status} (${how})`);
        }
      },
    };
    const result = await runAgent(question, { complete: client.complete, registry: createRegistry(), logger });
    if (result.stopReason === 'llm_error') throw new LLMError(result.error);
    if (!result.answer) throw new LLMError('Model returned an empty answer');
    console.log(result.answer);
    if (trace) {
      console.error(`[agent] stop=${result.stopReason} rounds=${result.rounds} toolCalls=${result.toolCalls.length}`);
      const g = result.grounding;
      if (g) {
        const fixed = g.repaired ? ` (rewritten; first draft had ungrounded: ${g.initiallyUngrounded.join(', ')})` : '';
        console.error(`[check] numbers grounded in tool results: ${g.ok ? 'yes' : `NO: ${g.ungrounded.join(', ')}`}${fixed}`);
      }
    }
    if (result.grounding && !result.grounding.ok) {
      console.error(`Warning: these numbers could not be verified against tool data: ${result.grounding.ungrounded.join(', ')}`);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}

main();
