# Semester Week 14 Progress Report

## Completed Work

- **Bounded execution** in `runAgent()`:
  - `maxRounds` (default 5) — maximum LLM requests that may still call tools;
  - `maxToolCalls` (default 8) — maximum tool executions per question; calls over the budget are **not executed** and the model receives `{error: {kind: "limit_reached"}}`;
  - when a limit is reached the model gets one last request with `tool_choice: "none"` and a note to answer only from the results it already has.
- **Repeated-call cache:** an identical call (same tool, same arguments, key order ignored) in one run reuses the earlier result instead of calling the API again.
- **LLM failure in the middle of a run** returns `stopReason: "llm_error"` with the tool calls made so far; an empty model answer returns `stopReason: "empty_answer"`; a failing final request after a limit falls back to a fixed apology. The CLI shows a clear error and exits with code 1.
- Every result has a `stopReason`: `answered`, `round_limit`, `tool_limit`, `empty_answer`, `llm_error`. Each logged tool call has `source`: `executed`, `cached` or `skipped`.
- 7 new tests (tool error passed to the model, invalid/unknown calls never executed, round limit, tool-call limit, cache, LLM failure, empty answer and failed final request). **50 tests in total**, all passing.
- README updated (architecture, `--trace`, code layout).
- A-level paper selection: not applicable, the project targets level C.

## Important Commits

- `7491d12` — Bounded agent: tool-call budget, forced final answer, repeated-call cache — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/7491d12
- `2a39250` — Tests for tool errors, invalid calls, round/tool limits, cache and LLM failure — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/2a39250
- Week 13 catch-up commits made in this window: `4003ad2`, `110adf1`, `abc200c` (see `week-13.md`).

## Current Functionality

Real runs with `openai/gpt-oss-120b` on 2 December 2026 (`npm start -- --trace "..."`):

| Request | Tools chosen by the model | Result |
|---|---|---|
| "I'm going to Georgia next week. What currency do they use, how much is 200 USD in it, and what's the weather in Tbilisi?" | `get_country_info(Georgia)` → `get_weather_forecast(Tbilisi, 7)` → `convert_currency(200, USD, GEL)` | lari (GEL), 200 USD ≈ 518.07 GEL (rate of 2026-12-01), daily forecast |
| "Weather in Xyzqwerty city tomorrow?" | `get_weather_forecast(Xyzqwerty, 1)` → `not_found` | "I couldn't find any weather data for Xyzqwerty… if you have a different spelling, let me know" |
| "Какая погода будет в Алматы через 2 недели?" | none | explains that the forecast covers only 7 days, no invented numbers |
| "Сколько будет 100000 тенге в турецких лирах?" | `convert_currency(100000, KZT, TRY)` | ≈ 11 133.5 TRY (rate of 2026-12-01), answered in Russian |
| "Compare the weather in Almaty, Astana, Tbilisi and Istanbul" with `maxToolCalls: 2` | Almaty ✔, Astana ✔, Tbilisi **skipped** | `stopReason: tool_limit`; table for Almaty and Astana, "data not available (tool limit reached)" for Tbilisi and Istanbul |

The model first looked up the currency of Georgia and then used the returned code `GEL` in `convert_currency` — a chained decision, not a hard-coded sequence.

Excerpt from `logs/tool-calls.jsonl`:

```json
{"time":"2026-12-01T19:24:28.949Z","runId":"wl1erm5u","round":1,"tool":"get_country_info","args":{"country":"Georgia"},"ok":true,"error":null,"ms":491,"source":"executed"}
{"time":"2026-12-01T19:24:31.492Z","runId":"wl1erm5u","round":3,"tool":"convert_currency","args":{"amount":200,"from":"USD","to":"GEL"},"ok":true,"error":null,"ms":325,"source":"executed"}
{"time":"2026-12-01T19:24:33.538Z","runId":"pj0lkmve","round":1,"tool":"get_weather_forecast","args":{"city":"Xyzqwerty","days":1},"ok":false,"error":{"kind":"not_found","message":"city not found: \"Xyzqwerty\""},"ms":385,"source":"executed"}
{"time":"2026-12-01T19:26:05.485Z","runId":"f9nz5qz0","round":3,"tool":"get_weather_forecast","args":{"city":"Tbilisi","days":2},"ok":false,"error":{"kind":"limit_reached","message":"tool call limit (2) reached; this call was not executed"},"ms":0,"source":"skipped"}
```

(Times in the log are UTC; 19:24 UTC = 00:24 on 2 December in Kazakhstan.)

## Problems Encountered

- **Groq rate limit.** After several requests in a row, the first limit test failed with HTTP 429: the free tier allows 8 000 tokens per minute and Groq asked to wait 1.85 s. My retry logic waits 0.5 s and then 1 s, so all retries were spent before the limit reset, and the run ended with `llm_error`.
- I was not sure whether Groq accepts `tool_choice: "none"` together with a history that contains tool calls, and a system message in the middle of the conversation.
- The model sometimes calls one tool per round even when it could call several at once, which uses more rounds.
- In the Georgia answer the model asked for 7 days but listed only 6 of them — a small omission by the model.

## Solutions

- The 429 case was handled correctly by the agent (clear `llm_error`, no crash, no invented answer); after waiting a minute the same test passed. Respecting the `Retry-After` time from the API is planned for Week 15 (reliability).
- Tested it with the real API: Groq accepted the final request, and the model answered from the available results without calling tools.
- The round limit (5) is high enough for the three-tool chain (4 rounds observed), and the repeated-call cache prevents wasted calls if the model repeats itself.
- The 6-of-7-days omission is recorded as a case for the Week 16 evaluation set.

## What I Learned

- An agent needs explicit stop conditions; otherwise a model that keeps calling tools loops forever and spends money/quota. A good stop still produces an answer: limit → no more tools → answer from what you have.
- Separating "executed", "cached" and "skipped" calls in the log makes the agent's behaviour easy to audit.
- Rate limits are a normal condition with free LLM tiers; retry timing should follow what the server says, not a fixed guess.
- Testing a real agent requires both deterministic tests (fake LLM) and live runs, because some behaviour (how the model splits calls into rounds) only appears with the real model.

## Next Week

Week 15 (reliability and guardrails): respect `Retry-After` / "try again in Xs" on 429, retries with backoff for tool HTTP errors, a total time limit per question, handling of malformed model output in the loop, prompt-injection test (instructions inside a tool result), more tests.
