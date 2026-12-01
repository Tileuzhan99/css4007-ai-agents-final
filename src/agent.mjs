// The agent loop: User Request → LLM → Tool Selection → Tool Execution → LLM → Answer.
//
// The LLM sees the tool definitions and decides itself whether to call a tool, which one
// and with which arguments. The application only executes what the model asked for,
// through runTool() (which rejects unknown tools and invalid arguments), and sends each
// result back as a role:"tool" message. The loop ends when the model answers with text.
//
// Bounded execution:
//   maxRounds     - max LLM requests that may still call tools
//   maxToolCalls  - max tool executions per question; extra calls are not executed
// When a limit is hit, the model gets one last request with tool_choice "none" and must
// answer from the results it already has. An identical call (same tool + same arguments)
// is answered from the results of this run instead of hitting the API again.
import { buildMessages } from './prompts.mjs';
import { runTool, toolDefinitions } from './tools/index.mjs';
import { LLMError } from './model-client.mjs';

export const LIMIT_NOTE =
  'Tool limit reached. Do not call tools any more. Answer the user now using only the tool results above, and say clearly which parts could not be checked.';
export const FALLBACK_ANSWER = 'Sorry, I could not complete this request. Please try again or ask a simpler question.';

/** Re-creates the assistant message with tool_calls in OpenAI wire format, so the next request is valid. */
export function assistantToolMessage(text, toolCalls) {
  return {
    role: 'assistant',
    content: text || null,
    tool_calls: toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: {
        name: c.name,
        arguments: c.arguments && '__invalid_json' in c.arguments ? c.arguments.__invalid_json : JSON.stringify(c.arguments ?? {}),
      },
    })),
  };
}

/** What the model sees as the result of a tool call: the data, or the error with its kind. */
export function toolResultContent(out) {
  return JSON.stringify(out.ok ? out.result : { error: out.error });
}

/** Stable key for "the same call": tool name + arguments with sorted keys. */
export function callKey(name, args) {
  const norm = (v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v;
  return `${name}:${JSON.stringify(norm(args ?? {}))}`;
}

/**
 * @param {string} question
 * @param {object} deps
 * @param {(messages, tools, options?) => Promise<{text, toolCalls}>} deps.complete  LLM adapter
 * @param {Map} deps.registry   tools the model may call
 * @param {{log: Function}} [deps.logger]
 * @param {object} [deps.toolDeps]  passed to tools (fetchImpl, timeoutMs) - used by tests
 * @param {number} [deps.maxRounds]
 * @param {number} [deps.maxToolCalls]
 * @param {string} [deps.today]
 * @returns {Promise<{answer: string, stopReason: 'answered'|'round_limit'|'tool_limit'|'empty_answer'|'llm_error',
 *                    rounds: number, toolCalls: Array, error?: string}>}
 */
export async function runAgent(
  question,
  { complete, registry, logger = { log() {} }, toolDeps = {}, maxRounds = 5, maxToolCalls = 8, today } = {},
) {
  const runId = Math.random().toString(36).slice(2, 10);
  const messages = buildMessages(question, { today });
  const tools = toolDefinitions(registry);
  const toolCalls = [];
  const cache = new Map(); // callKey -> runTool output
  let executed = 0;
  let rounds = 0;

  const finish = (stopReason, answer, extra = {}) => ({ answer, stopReason, rounds, toolCalls, ...extra });

  /** Last request after a limit: tools are still described (the history refers to them) but cannot be called. */
  async function forceAnswer(stopReason) {
    messages.push({ role: 'system', content: LIMIT_NOTE });
    rounds++;
    try {
      const reply = await complete(messages, tools, { toolChoice: 'none' });
      const text = reply.text.trim();
      return finish(stopReason, text && !reply.toolCalls.length ? text : FALLBACK_ANSWER);
    } catch (err) {
      if (!(err instanceof LLMError)) throw err;
      return finish(stopReason, FALLBACK_ANSWER, { error: err.message });
    }
  }

  while (rounds < maxRounds) {
    rounds++;
    let reply;
    try {
      reply = await complete(messages, tools);
    } catch (err) {
      if (!(err instanceof LLMError)) throw err;
      return finish('llm_error', '', { error: err.message });
    }

    if (!reply.toolCalls.length) {
      const text = reply.text.trim();
      return text ? finish('answered', text) : finish('empty_answer', '');
    }

    messages.push(assistantToolMessage(reply.text, reply.toolCalls));
    let budgetHit = false;
    for (const call of reply.toolCalls) {
      const key = callKey(call.name, call.arguments);
      let out;
      let source = 'executed';
      if (cache.has(key)) {
        out = cache.get(key);
        source = 'cached';
      } else if (executed >= maxToolCalls) {
        out = { ok: false, tool: call.name, args: call.arguments, error: { kind: 'limit_reached', message: `tool call limit (${maxToolCalls}) reached; this call was not executed` }, ms: 0 };
        source = 'skipped';
        budgetHit = true;
      } else {
        out = await runTool(registry, call.name, call.arguments, toolDeps);
        executed++;
        cache.set(key, out);
      }
      const entry = { round: rounds, tool: call.name, args: out.args, ok: out.ok, error: out.error ?? null, ms: out.ms, source };
      toolCalls.push(entry);
      logger.log({ runId, ...entry });
      messages.push({ role: 'tool', tool_call_id: call.id, content: toolResultContent(out) });
    }
    if (budgetHit) return forceAnswer('tool_limit');
  }

  return forceAnswer('round_limit');
}
