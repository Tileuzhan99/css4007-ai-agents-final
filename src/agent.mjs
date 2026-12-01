// The agent loop: User Request → LLM → Tool Selection → Tool Execution → LLM → Answer.
//
// The LLM sees the tool definitions and decides itself whether to call a tool, which one
// and with which arguments. The application only executes what the model asked for,
// through runTool() (which rejects unknown tools and invalid arguments), and sends each
// result back as a role:"tool" message. The loop ends when the model answers with text.
import { buildMessages } from './prompts.mjs';
import { runTool, toolDefinitions } from './tools/index.mjs';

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

/**
 * @param {string} question
 * @param {object} deps
 * @param {(messages, tools, options?) => Promise<{text, toolCalls}>} deps.complete  LLM adapter
 * @param {Map} deps.registry   tools the model may call
 * @param {{log: Function}} [deps.logger]
 * @param {object} [deps.toolDeps]  passed to tools (fetchImpl, timeoutMs) - used by tests
 * @param {number} [deps.maxRounds]  max LLM requests that may return tool calls
 * @param {string} [deps.today]
 * @returns {Promise<{answer: string, stopReason: string, rounds: number, toolCalls: Array}>}
 */
export async function runAgent(question, { complete, registry, logger = { log() {} }, toolDeps = {}, maxRounds = 5, today } = {}) {
  const runId = Math.random().toString(36).slice(2, 10);
  const messages = buildMessages(question, { today });
  const tools = toolDefinitions(registry);
  const toolCalls = [];

  for (let round = 1; round <= maxRounds; round++) {
    const reply = await complete(messages, tools);

    if (!reply.toolCalls.length) {
      return { answer: reply.text.trim(), stopReason: 'answered', rounds: round, toolCalls };
    }

    messages.push(assistantToolMessage(reply.text, reply.toolCalls));
    for (const call of reply.toolCalls) {
      const out = await runTool(registry, call.name, call.arguments, toolDeps);
      toolCalls.push({ round, tool: call.name, args: out.args, ok: out.ok, error: out.error, ms: out.ms });
      logger.log({ runId, round, tool: call.name, args: out.args, ok: out.ok, error: out.error ?? null, ms: out.ms });
      messages.push({ role: 'tool', tool_call_id: call.id, content: toolResultContent(out) });
    }
  }

  return { answer: 'Sorry, I could not finish this request within the step limit.', stopReason: 'round_limit', rounds: maxRounds, toolCalls };
}
