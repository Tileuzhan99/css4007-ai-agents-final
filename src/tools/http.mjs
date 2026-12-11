// Small HTTP helper shared by all tools. Every failure becomes a ToolError with a `kind`
// so the agent can tell the model *why* data is missing instead of crashing:
//   not_found     - the service has no data for this input (unknown city, unsupported currency)
//   unavailable   - network error, timeout or HTTP error from the service
//   bad_response  - the service answered with something we could not understand
//
// Transient failures (network error, timeout, HTTP 429/5xx) are retried with backoff
// (default: 1 retry after 300 ms). A 4xx answer or bad JSON is not retried: asking
// again would give the same result.

export class ToolError extends Error {
  constructor(message, { kind = 'unavailable', cause, retryable = false } = {}) {
    super(message, { cause });
    this.name = 'ToolError';
    this.kind = kind;
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJsonOnce(url, fetchImpl, timeoutMs) {
  const host = new URL(url).host;
  let res;
  try {
    res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new ToolError(timeout ? `${host} did not answer within ${timeoutMs} ms` : `cannot reach ${host}: ${err.message}`, {
      kind: 'unavailable',
      retryable: true,
      cause: err,
    });
  }
  if (!res.ok) {
    throw new ToolError(`${host} returned HTTP ${res.status}`, {
      kind: res.status === 404 ? 'not_found' : 'unavailable',
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  try {
    return await res.json();
  } catch (err) {
    throw new ToolError(`${host} returned invalid JSON`, { kind: 'bad_response', cause: err });
  }
}

/**
 * GET a URL and parse JSON. All options are injectable so tests run offline and fast.
 * Options that are `undefined` fall back to the defaults, so tools can pass their deps through as-is.
 */
export async function getJson(url, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 10000;
  const retries = opts.retries ?? 1;
  const retryDelayMs = opts.retryDelayMs ?? 300;
  const sleepImpl = opts.sleepImpl ?? sleep;

  for (let attempt = 0; ; attempt++) {
    try {
      return await getJsonOnce(url, fetchImpl, timeoutMs);
    } catch (err) {
      if (!err.retryable || attempt >= retries) {
        if (attempt > 0) err.message += ` (after ${attempt + 1} attempts)`;
        throw err;
      }
      await sleepImpl(retryDelayMs * 2 ** attempt);
    }
  }
}
