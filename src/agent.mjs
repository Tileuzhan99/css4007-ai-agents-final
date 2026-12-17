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
//   maxDurationMs - total time budget per question (checked before every LLM request)
// When a limit is hit, the model gets one last request with tool_choice "none" and must
// answer from the results it already has. An identical call (same tool + same arguments)
// is answered from the results of this run instead of hitting the API again.
//
// Guardrails (src/guardrails.mjs):
//   - tool results are sanitised (long strings / arrays cut) before the model sees them;
//   - output validation: every number in the final answer must come from the question,
//     the tool arguments or the tool results. If not, the model is told which numbers are
//     unverified and the loop continues ONCE more: it may call the tool it skipped, then
//     rewrite the answer. The result of the check is reported in `grounding`.
import { buildMessages } from './prompts.mjs';
import { checkGrounding, toolContent } from './guardrails.mjs';
import { runTool, toolDefinitions } from './tools/index.mjs';
import { LLMError } from './model-client.mjs';

export const LIMIT_NOTE =
  'Tool limit reached. Do not call tools any more. Answer the user now using only the tool results above, and say clearly which parts could not be checked.';
export const repairNote = (numbers) =>
  `Check failed: these numbers in your answer do not appear in any tool result or in the user's question: ${numbers.join(', ')}. ` +
  'Every number must come from a tool result. If you need data you do not have yet (for example a currency conversion), call the tool now. ' +
  'Then rewrite the answer. If something cannot be checked, say so instead of giving a number.';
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
  return toolContent(out.ok ? out.result : { error: out.error });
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
 * @param {number} [deps.maxDurationMs]
 * @param {() => number} [deps.clock]  injectable time source for tests
 * @param {string} [deps.today]
 * @returns {Promise<{answer: string,
 *   stopReason: 'answered'|'round_limit'|'tool_limit'|'time_limit'|'empty_answer'|'llm_error',
 *   rounds: number, toolCalls: Array, error?: string,
 *   grounding?: {ok: boolean, ungrounded: string[], repaired: boolean, initiallyUngrounded?: string[]}}>}
 */
export async function runAgent(
  question,
  {
    complete,
    registry,
    logger = { log() {} },
    toolDeps = {},
    maxRounds = 5,
    maxToolCalls = 8,
    maxDurationMs = 60_000,
    clock = Date.now,
    today,
  } = {},
) {
  const deadline = clock() + maxDurationMs;
  const runId = Math.random().toString(36).slice(2, 10);
  const messages = buildMessages(question, { today });
  const tools = toolDefinitions(registry);
  const toolCalls = [];
  const cache = new Map(); // callKey -> runTool output
  let executed = 0;
  let rounds = 0;
  let tokens = 0; // total tokens reported by the API (0 if it does not report usage)
  const llm = async (...args) => {
    const reply = await complete(...args);
    tokens += reply.usage?.totalTokens ?? 0;
    return reply;
  };

  // Everything the answer may legitimately take numbers from: the question, the rules the model
  // was given (system prompt, tool descriptions: "up to 7 days", "ISO 4217", today's date) and,
  // below, every tool's arguments and results.
  const sources = [question, messages[0].content, tools.map((t) => t.description)];
  const finish = (stopReason, answer, extra = {}) => ({ answer, stopReason, rounds, toolCalls, ...extra, ...(tokens ? { tokens } : {}) });

  // Output validation state: one repair per question.
  let repaired = false;
  let initiallyUngrounded = null;
  const groundingInfo = (check) => ({
    ok: check.ok,
    ungrounded: check.ok ? [] : check.ungrounded,
    repaired,
    ...(initiallyUngrounded ? { initiallyUngrounded } : {}),
  });

  /** Final answer after a limit: checked and reported, no more repair (tools are no longer allowed). */
  function grounded(stopReason, text, extra = {}) {
    if (!toolCalls.length || text === FALLBACK_ANSWER) return finish(stopReason, text, extra);
    return finish(stopReason, text, { ...extra, grounding: groundingInfo(checkGrounding(text, sources)) });
  }

  /** Last request after a limit: tools are still described (the history refers to them) but cannot be called. */
  async function forceAnswer(stopReason) {
    messages.push({ role: 'system', content: LIMIT_NOTE });
    rounds++;
    try {
      const reply = await llm(messages, tools, { toolChoice: 'none' });
      const text = reply.text.trim();
      return grounded(stopReason, text && !reply.toolCalls.length ? text : FALLBACK_ANSWER);
    } catch (err) {
      if (!(err instanceof LLMError)) throw err;
      return finish(stopReason, FALLBACK_ANSWER, { error: err.message });
    }
  }

  while (rounds < maxRounds) {
    if (rounds > 0 && clock() > deadline) return forceAnswer('time_limit');
    rounds++;
    let reply;
    try {
      reply = await llm(messages, tools);
    } catch (err) {
      if (!(err instanceof LLMError)) throw err;
      return finish('llm_error', '', { error: err.message });
    }

    if (!reply.toolCalls.length) {
      const text = reply.text.trim();
      if (!text) return finish('empty_answer', '');
      if (!toolCalls.length) return finish('answered', text); // general advice: nothing to check against
      const check = checkGrounding(text, sources);
      if (check.ok || repaired) return finish('answered', text, { grounding: groundingInfo(check) });
      // Ungrounded numbers: tell the model and let the loop continue, so it can call the
      // tool it skipped (seen in practice: an invented "≈ 540 GEL" without convert_currency).
      repaired = true;
      initiallyUngrounded = check.ungrounded;
      messages.push({ role: 'assistant', content: text }, { role: 'system', content: repairNote(check.ungrounded) });
      continue;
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
      sources.push(out.args, out.ok ? out.result : null);
      const entry = { round: rounds, tool: call.name, args: out.args, ok: out.ok, error: out.error ?? null, ms: out.ms, source };
      toolCalls.push(entry);
      logger.log({ runId, ...entry });
      messages.push({ role: 'tool', tool_call_id: call.id, content: toolResultContent(out) });
    }
    if (budgetHit) return forceAnswer('tool_limit');
  }

  return forceAnswer('round_limit');
}
