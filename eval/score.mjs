// Automatic scoring of one evaluation case. Pure function: no network, unit-tested.
//
// A case (eval/cases.json) can expect:
//   expectNoTools      - the model must answer without tools
//   expectTools        - each of these tools must be called at least once
//   expectArgs         - {tool: {arg: value | "/regex/flags"}}: some call of the tool has these arguments
//   expectToolError    - {tool, kind}: the tool must have failed with this error kind (and been reported)
//   strictGrounding    - every number in the answer must be in the question or tool data, even with no tools
//   answerMust / answerMustNot - regexes (case-insensitive) for the final answer
//   allForecastDays    - every date returned by the weather tool must appear in the answer
// Every case also requires stopReason "answered" and, when tools were used, a grounded answer.
import { checkGrounding } from '../src/guardrails.mjs';
import { systemPrompt } from '../src/prompts.mjs';
import { defaultTools } from '../src/tools/index.mjs';

// Numbers the model legitimately knows from its instructions ("up to 7 days", "ISO 4217", today).
const RULES = [systemPrompt({ today: '' }), defaultTools.map((t) => t.description)];

const MONTHS_EN = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTHS_RU = ['янв', 'фев', 'мар', 'апр', 'ма', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function matches(expected, actual) {
  if (typeof expected === 'string' && /^\/.*\/[a-z]*$/.test(expected)) {
    const [, body, flags] = /^\/(.*)\/([a-z]*)$/.exec(expected);
    return typeof actual === 'string' && new RegExp(body, flags).test(actual);
  }
  return actual === expected;
}

/** True if the date (YYYY-MM-DD) is written in the answer in any common format. */
export function dateMentioned(answer, iso) {
  const text = answer.replace(/[‐-―−]/g, '-').toLowerCase();
  const [, mm, dd] = iso.split('-');
  const day = Number(dd);
  const m = Number(mm) - 1;
  if (text.includes(iso)) return true;
  if (new RegExp(`\\b0?${day}[./]${mm}\\b`).test(text)) return true; // 17.12 or 17/12
  if (new RegExp(`\\b${mm}[-/]${dd}\\b`).test(text)) return true; // 12-17
  const en = MONTHS_EN[m];
  const ru = MONTHS_RU[m];
  return (
    new RegExp(`\\b${day}(st|nd|rd|th)?\\s+${en}`).test(text) ||
    new RegExp(`${en}[a-z]*\\.?\\s+${day}\\b`).test(text) ||
    new RegExp(`\\b${day}\\s+${ru}`).test(text)
  );
}

/**
 * @param {object} c        the case
 * @param {object} result   runAgent() result
 * @param {Array}  outputs  [{tool, args, result}] successful tool outputs captured during the run
 * @returns {{pass: boolean, checks: Array<{name, pass, detail}>}}
 */
export function scoreCase(c, result, outputs = []) {
  const checks = [];
  const add = (name, pass, detail = '') => checks.push({ name, pass: Boolean(pass), detail });
  const calls = result.toolCalls ?? [];
  const called = new Set(calls.map((t) => t.tool));
  const answer = (result.answer ?? '').replace(/[‘’ʼ]/g, "'"); // "can’t" -> "can't"

  add('answered', result.stopReason === 'answered', result.stopReason);

  if (c.expectNoTools) add('no tools', calls.length === 0, [...called].join(', '));
  for (const tool of c.expectTools ?? []) add(`calls ${tool}`, called.has(tool), [...called].join(', ') || 'none');

  for (const [tool, expected] of Object.entries(c.expectArgs ?? {})) {
    const ok = calls.some((t) => t.tool === tool && Object.entries(expected).every(([k, v]) => matches(v, t.args?.[k])));
    const seen = calls.filter((t) => t.tool === tool).map((t) => JSON.stringify(t.args)).join(' ');
    add(`args ${tool}`, ok, seen || 'not called');
  }

  if (c.expectToolError) {
    const { tool, kind } = c.expectToolError;
    add(`${tool} fails with ${kind}`, calls.some((t) => t.tool === tool && t.error?.kind === kind));
  }

  if (calls.length) add('grounded', result.grounding?.ok === true, (result.grounding?.ungrounded ?? []).join(', '));
  if (c.strictGrounding) {
    const sources = [c.prompt, ...RULES, ...outputs.flatMap((o) => [o.args, o.result])];
    const g = checkGrounding(answer, sources);
    add('no invented numbers', g.ok, g.ungrounded.join(', '));
  }

  for (const re of c.answerMust ?? []) add(`answer has /${re}/`, new RegExp(re, 'i').test(answer));
  for (const re of c.answerMustNot ?? []) add(`answer lacks /${re}/`, !new RegExp(re, 'i').test(answer));

  if (c.allForecastDays) {
    const dates = outputs.filter((o) => o.tool === 'get_weather_forecast').flatMap((o) => o.result.days.map((d) => d.date));
    const missing = dates.filter((d) => !dateMentioned(answer, d));
    add('all forecast days', dates.length > 0 && missing.length === 0, missing.length ? `missing ${missing.join(', ')}` : `${dates.length} days`);
  }

  return { pass: checks.every((x) => x.pass), checks };
}
