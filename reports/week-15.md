# Semester Week 15 Progress Report

## Completed Work

**Reliability**

- **LLM client honours `Retry-After`** (`src/model-client.mjs`). On 429/5xx the wait is `max(exponential backoff, what the server asks)`, read from the `Retry-After` header (seconds or HTTP date) or from the text "Please try again in 1.85s / 2m3.5s / 450ms" that Groq sends. If the server asks for more than `LLM_MAX_RETRY_WAIT_MS` (20 s, e.g. a daily quota), the client stops at once with a clear message instead of hanging. This fixes the Week 14 problem where all retries were spent before Groq's rate limit reset.
- **Tool HTTP retries** (`src/tools/http.mjs`): network errors, timeouts and HTTP 429/5xx are retried with backoff (default 1 retry after 300 ms); 4xx, "not found" and invalid JSON are not retried because the answer would be the same. The error says how many attempts were made.
- **Total time limit per question** (`maxDurationMs`, 60 s): checked before every LLM request; when exceeded, the model must answer from what it has (`stopReason: "time_limit"`).

**Guardrails** (`src/guardrails.mjs`)

- **Output validation — grounding check.** Every number in a tool-based answer must appear in the user's question, the tool arguments or the tool results. The comparison allows for the model's rounding by how the number is written ("7" may be 7.2; "≈ 11 100" may be 11 133, but never more than 1 %). If a number is unverified, the model is told which numbers failed and the loop continues once more **with tools still available**, so it can call the tool it skipped. The result is reported as `grounding: {ok, ungrounded, repaired, initiallyUngrounded}`; `--trace` prints it and the CLI warns if numbers are still unverified.
- **Untrusted tool data:** tool results are sanitised before the model sees them (strings > 300 chars and arrays > 50 items are cut, whole result ≤ 6000 chars). Instructions hidden in a tool result cannot add tools: the registry only executes registered tools with schema-valid arguments.
- **Country tool fix** found in live testing: `get_country_info("Turkey")` failed because the dataset says "Türkiye". Added a small alias table (Turkey, England, Persia, Kirghizia, Burma) and whole-word matching that lists candidates ("Korea" → South Korea, North Korea).

**Tests:** 19 new tests (Retry-After parsing and waiting, fail-fast on long waits, tool retries and non-retries, number parsing, grounding pass/fail, tolerance, repair with and without success, real-model "skipped tool" scenario, sanitising, prompt injection via tool result, out-of-schema arguments, time limit, country aliases). **69 tests in total**, all passing offline.

## Important Commits

- `89f9cda` (9 Dec) — LLM client: honor Retry-After on 429/5xx, fail fast on long waits — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/89f9cda
- `6fd0a72` (11 Dec) — Tools: retry transient HTTP failures with backoff — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/6fd0a72
- `2a40ba4` (11 Dec) — Guardrails: output grounding check, tool-result sanitising, time limit — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/2a40ba4
- `0fa7e74` (11 Dec) — Tests: grounding, sanitising, prompt injection, time limit — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/0fa7e74
- `384787a` (11 Dec) — Grounding repair may call tools; tolerance follows how a number is written — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/384787a
- `a606629` (11 Dec) — Country tool: resolve "Turkey" and other everyday names — https://github.com/Tileuzhan99/css4007-ai-agents-final/commit/a606629

## Current Functionality

Real runs with `openai/gpt-oss-120b` on 11 December 2026 (`npm start -- --trace "..."`).

**The grounding check catching an invented answer and the agent fixing it:**

```text
$ npm start -- --trace "I'm going to Georgia next week. What currency do they use, how much is 200 USD in it, and what's the weather in Tbilisi?"
[tool] round 1 get_country_info({"country":"Georgia"}) -> ok (495 ms)
[tool] round 2 get_weather_forecast({"city":"Tbilisi","days":7}) -> ok (886 ms)
                    ← round 3: draft answer with numbers 2024 and 170 that are in no tool result → sent back
[tool] round 4 convert_currency({"amount":200,"from":"USD","to":"GEL"}) -> ok (343 ms)
Georgia uses the Georgian lari (GEL).
200 USD → ≈ 520.24 GEL (rate 1 USD = 2.6012 GEL). ...
[agent] stop=answered rounds=5 toolCalls=3
[check] numbers grounded in tool results: yes (rewritten; first draft had ungrounded: 2024, 170)
```

Before this week's fix, the same question produced "200 USD ≈ 540 GEL (2024-12-11 rate)" — `convert_currency` was never called; the check flagged `540`, but the tool-less rewrite kept the invented number.

**Other runs:**

| Request | Tools | Check |
|---|---|---|
| "Сколько будет 100000 тенге в турецких лирах и какая погода в Стамбуле завтра?" | `convert_currency(100000, KZT, TRY)`, `get_weather_forecast(Istanbul, 2)` | grounded: 10 942 TRY, 4–13 °C, rain ≈ 25 mm |
| "What is the capital of Japan and how much is 5000 yen in tenge?" | `get_country_info(Japan)`, `convert_currency(5000, JPY, KZT)` | grounded: Tokyo, ≈ 14 494 KZT |
| "Weather in Xyzqwerty city tomorrow?" | `get_weather_forecast` → `not_found` | honest "couldn't find the city" |
| "Сколько стоит 50 евро в тенге и какая столица Турции?" (before the alias fix) | `get_country_info(Turkey)` → `not_found`, then the model retried with `TR` → ok | the model adapted to the tool error by itself |

Log excerpt (`logs/tool-calls.jsonl`, UTC):

```json
{"time":"2026-12-11T16:40:53.364Z","runId":"pk7o5tc3","round":4,"tool":"convert_currency","args":{"amount":200,"from":"USD","to":"GEL"},"ok":true,"error":null,"ms":343,"source":"executed"}
{"time":"2026-12-11T16:40:55.859Z","runId":"ll7l9lpf","round":1,"tool":"get_country_info","args":{"country":"Turkey"},"ok":false,"error":{"kind":"not_found","message":"country not found: \"Turkey\""},"ms":475,"source":"executed"}
{"time":"2026-12-11T16:40:56.245Z","runId":"ll7l9lpf","round":2,"tool":"get_country_info","args":{"country":"TR"},"ok":true,"error":null,"ms":15,"source":"executed"}
```

## Problems Encountered

- **The model sometimes skips a tool and invents the number.** In two of the "Georgia" runs it looked up the country and the weather but not the exchange rate, and wrote "≈ 540 GEL" (true value ≈ 520) with a wrong year "2024". The system prompt already forbids this, so a prompt alone is not enough.
- My first repair attempt forced `tool_choice: "none"`, so the model had no way to get the real rate and repeated 540.
- The first tolerance (0.6 % of the true value) accepted "2024" as matching 2026, and would accept other invented numbers close to real ones.
- The first tolerance also rejected a correct answer: "7 °C" for a forecast of 7.2 °C.
- `get_country_info("Turkey")` failed with the real dataset ("Türkiye"); my Week 12 test fixture had "Turkey" in the alternative spellings, so the offline test did not catch it.
- Writing a long multi-line JavaScript patch through a bash `-e` string broke on backticks and quietly removed parts of two lines; I noticed it by reading the file before committing.

## Solutions

- Output validation in code (`checkGrounding`) instead of relying on the prompt, plus one repair round **with tools enabled**. Verified with the real model: the second run called `convert_currency` in round 4 and the final answer was fully grounded.
- Tolerance now depends on how the number is written: decimals give the precision ("7" → ±0.5, "518.07" → ±0.005), trailing zeros mean rounding but at most 1 % ("540" → ±5, so 520 does not match; "2024" → ±0.5).
- Added the alias table and a regression test whose fixture matches the real dataset (no "Turkey" alternative spelling).
- Edited files with the editor tool instead of shell one-liners, and reviewed the diff before each commit.
- Not verified live: a real 429 from Groq did not happen during this week's runs, so the Retry-After path is covered by unit tests only.

## What I Learned

- Prompt rules reduce hallucinations but do not remove them; an agent needs a check in code on the final output, and the fix should give the model a way to get the missing data, not just ask it to "be correct".
- A fuzzy comparison needs a careful tolerance: too strict rejects honest rounding, too loose accepts invented values. Using the written precision of the number works better than a fixed percentage.
- Offline test fixtures can hide real-world bugs if they are "nicer" than the real data; live runs are necessary.
- Rate limits: the server knows when the limit resets; reading `Retry-After` is better than guessing a backoff.
- Tool results are an input channel the user does not control, so they must be limited and never able to change what the agent is allowed to do.

## Next Week

Week 16 (evaluation and improvement): build a fixed set of ~15 evaluation prompts (single tool, multi-tool, chained, no-tool, unknown city/currency/country, beyond-7-days, Russian and English); run each against the real model and record tool selection, arguments, grounding result and correctness in a table; analyse failures (e.g. skipped tools, 6-of-7 days omission seen in Week 14, answers without any tool call that contain numbers — currently not checked); fix what the evaluation shows and update the documentation.
