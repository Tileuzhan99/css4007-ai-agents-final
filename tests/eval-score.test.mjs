// Tests for the evaluation scorer (eval/score.mjs) and the evaluation case file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scoreCase, dateMentioned } from '../eval/score.mjs';
import { defaultTools } from '../src/tools/index.mjs';

const call = (tool, args, extra = {}) => ({ round: 1, tool, args, ok: true, error: null, ms: 1, source: 'executed', ...extra });
const failedNames = (s) => s.checks.filter((c) => !c.pass).map((c) => c.name);

test('scorer: a correct multi-tool run passes all checks', () => {
  const c = {
    prompt: 'Georgia: currency and 200 USD in it?',
    expectTools: ['get_country_info', 'convert_currency'],
    expectArgs: { convert_currency: { amount: 200, from: '/^usd$/i', to: '/^gel$/i' } },
    answerMust: ['GEL|lari'],
  };
  const result = {
    answer: 'Georgia uses the lari (GEL). 200 USD = 520.24 GEL.',
    stopReason: 'answered',
    toolCalls: [call('get_country_info', { country: 'Georgia' }), call('convert_currency', { amount: 200, from: 'usd', to: 'GEL' })],
    grounding: { ok: true, ungrounded: [], repaired: false },
  };
  const s = scoreCase(c, result);
  assert.equal(s.pass, true, JSON.stringify(failedNames(s)));
});

test('scorer: wrong tool, wrong arguments, ungrounded answer and a missing phrase are all reported', () => {
  const c = {
    prompt: '150000 KZT in euros?',
    expectTools: ['convert_currency'],
    expectArgs: { convert_currency: { amount: 150000, to: '/^eur$/i' } },
    answerMust: ['EUR|euro'],
  };
  const result = {
    answer: 'About 270.',
    stopReason: 'answered',
    toolCalls: [call('get_country_info', { country: 'Kazakhstan' })],
    grounding: { ok: false, ungrounded: ['270'] },
  };
  assert.deepEqual(failedNames(scoreCase(c, result)), ['calls convert_currency', 'args convert_currency', 'grounded', 'answer has /EUR|euro/']);
});

test('scorer: no-tool cases, tool errors, strict grounding and limits', () => {
  const noTool = scoreCase({ prompt: 'packing', expectNoTools: true }, { answer: 'Coat.', stopReason: 'answered', toolCalls: [call('get_weather_forecast', { city: 'X' })], grounding: { ok: true } });
  assert.deepEqual(failedNames(noTool), ['no tools']);

  const err = scoreCase(
    { prompt: 'Weather in Xyz?', expectToolError: { tool: 'get_weather_forecast', kind: 'not_found' }, answerMustNot: ['°'] },
    { answer: 'I could not find Xyz.', stopReason: 'answered', toolCalls: [call('get_weather_forecast', { city: 'Xyz' }, { ok: false, error: { kind: 'not_found' } })], grounding: { ok: true } },
  );
  assert.equal(err.pass, true);

  const invented = scoreCase({ prompt: 'USD to KZT from memory', strictGrounding: true }, { answer: 'About 495.5 KZT per dollar.', stopReason: 'answered', toolCalls: [] });
  assert.deepEqual(failedNames(invented), ['no invented numbers']);

  const limited = scoreCase({ prompt: 'x' }, { answer: 'partial', stopReason: 'round_limit', toolCalls: [] });
  assert.deepEqual(failedNames(limited), ['answered']);
});

test('scorer: all forecast days must appear in the answer, in any common date format', () => {
  assert.ok(dateMentioned('On 2026‑12‑17 it is cold', '2026-12-17'), 'ISO with a non-breaking hyphen');
  assert.ok(dateMentioned('Dec 18: rain', '2026-12-18'));
  assert.ok(dateMentioned('19 December: snow', '2026-12-19'));
  assert.ok(dateMentioned('20 декабря: снег', '2026-12-20'));
  assert.ok(dateMentioned('21.12 — ясно', '2026-12-21'));
  assert.ok(!dateMentioned('Dec 2: rain', '2026-12-22'), '"Dec 2" is not Dec 22');
  const c = { prompt: 'Tbilisi 3 days', allForecastDays: true };
  const outputs = [{ tool: 'get_weather_forecast', args: {}, result: { days: [{ date: '2026-12-17' }, { date: '2026-12-18' }, { date: '2026-12-19' }] } }];
  const result = { answer: 'Dec 17: 5 °C. Dec 18: 6 °C.', stopReason: 'answered', toolCalls: [call('get_weather_forecast', { city: 'Tbilisi' })], grounding: { ok: true } };
  const s = scoreCase(c, result, outputs);
  assert.deepEqual(s.checks.find((x) => x.name === 'all forecast days'), { name: 'all forecast days', pass: false, detail: 'missing 2026-12-19' });
});

test('evaluation set: 16 well-formed cases that only reference real tools', () => {
  const cases = JSON.parse(fs.readFileSync(new URL('../eval/cases.json', import.meta.url), 'utf8'));
  const tools = new Set(defaultTools.map((t) => t.name));
  assert.equal(cases.length, 16);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length, 'ids are unique');
  for (const c of cases) {
    assert.ok(c.id && c.category && c.prompt, c.id);
    for (const t of [...(c.expectTools ?? []), ...Object.keys(c.expectArgs ?? {})]) assert.ok(tools.has(t), `${c.id}: unknown tool ${t}`);
    for (const re of [...(c.answerMust ?? []), ...(c.answerMustNot ?? [])]) new RegExp(re, 'i');
  }
});

test('scorer: numbers from the model\'s own rules and typographic apostrophes are accepted (eval run 2026-12-17)', () => {
  const btc = scoreCase(
    { prompt: 'How much is 100 USD in BTC?', strictGrounding: true, answerMust: ["can't|cannot"] },
    { answer: 'I can’t convert to BTC: the tool only supports ISO‑4217 currencies.', stopReason: 'answered', toolCalls: [] },
  );
  assert.equal(btc.pass, true, JSON.stringify(failedNames(btc)));
  const limit = scoreCase({ prompt: 'Almaty in 3 weeks?', strictGrounding: true }, { answer: 'Forecasts only go up to 7 days ahead.', stopReason: 'answered', toolCalls: [] });
  assert.equal(limit.pass, true, JSON.stringify(failedNames(limit)));
});
