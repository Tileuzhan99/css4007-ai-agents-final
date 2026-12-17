// Guardrails around the model's input and output.
//
// 1. sanitizeToolResult(): tool output is untrusted data from external APIs. Long strings
//    and huge arrays are cut, so a broken or malicious API response cannot flood the
//    model's context (or smuggle a long block of instructions into it).
// 2. checkGrounding(): output validation. Every number in the final answer must appear
//    in the user's question, in the tool arguments or in the tool results. A number that
//    appears nowhere is probably invented (a hallucinated temperature or exchange rate).

export const LIMITS = { maxString: 300, maxArray: 50, maxContentChars: 6000 };

/** Recursively truncates long strings and arrays. Returns a new value; the input is not changed. */
export function sanitizeToolResult(value, limits = LIMITS, depth = 0) {
  if (depth > 6) return '[nested too deep]';
  if (typeof value === 'string') {
    return value.length > limits.maxString ? `${value.slice(0, limits.maxString)}…[truncated ${value.length - limits.maxString} chars]` : value;
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, limits.maxArray).map((v) => sanitizeToolResult(v, limits, depth + 1));
    if (value.length > limits.maxArray) items.push(`[${value.length - limits.maxArray} more items truncated]`);
    return items;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeToolResult(v, limits, depth + 1)]));
  }
  return value;
}

/** JSON for a role:"tool" message, never longer than maxContentChars. */
export function toolContent(value, limits = LIMITS) {
  const text = JSON.stringify(sanitizeToolResult(value, limits));
  if (text.length <= limits.maxContentChars) return text;
  const marker = ' …[result truncated: too large]';
  return text.slice(0, limits.maxContentChars - marker.length) + marker;
}

// A number as people write it: 518.07, 518,07, 11 133,5, 100,000, 1.234.567
const NUMBER_TOKEN = /\d+(?:[   ]\d{3})*(?:[.,]\d+)*/g;

/** All plausible numeric readings of one token ("11 133,5" -> [11133.5]; "1,500" -> [1.5, 1500]). */
export function readNumber(token) {
  const s = token.replace(/[   ]/g, '');
  const out = new Set();
  const hasDot = s.includes('.');
  const hasComma = s.includes(',');
  if (hasDot && hasComma) {
    const decimal = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ',';
    const thousands = decimal === '.' ? ',' : '.';
    out.add(Number(s.split(thousands).join('').replace(decimal, '.')));
  } else if (hasComma) {
    if (/^\d+,\d+$/.test(s)) out.add(Number(s.replace(',', '.')));
    if (/^\d{1,3}(,\d{3})+$/.test(s)) out.add(Number(s.replace(/,/g, '')));
  } else if (hasDot) {
    if (/^\d+\.\d+$/.test(s)) out.add(Number(s));
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) out.add(Number(s.replace(/\./g, '')));
  } else {
    out.add(Number(s));
  }
  return [...out].filter(Number.isFinite);
}

/** Numbers in free text. Markdown list markers ("1. ", "2) ") are not counted. */
export function numbersInText(text) {
  const cleaned = String(text).replace(/^\s*\d+[.)]\s/gm, ' ');
  return [...cleaned.matchAll(NUMBER_TOKEN)].map((m) => ({ token: m[0], values: readNumber(m[0]) }));
}

/** Every number found anywhere in a JSON-like value, including inside strings such as dates. */
export function numbersInValue(value, acc = []) {
  if (typeof value === 'number') acc.push(Math.abs(value));
  else if (typeof value === 'string') for (const n of numbersInText(value)) acc.push(...n.values);
  else if (Array.isArray(value)) value.forEach((v) => numbersInValue(v, acc));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => numbersInValue(v, acc));
  return acc;
}

/**
 * How far a written number may be from the true value, given how it was written:
 * - decimals: "518.1" may be 518.07 (±0.05), "7" may be 7.2 (±0.5);
 * - trailing zeros mean rounding: "≈ 11 100" may be 11 133 (±50), but never more than 1 %,
 *   so "540" is NOT accepted for 518.07 and "2024" is NOT accepted for 2026.
 * Limitation: a small invented integer can still match by coincidence; the check catches
 * invented rates and prices well, small temperatures less reliably.
 */
export function tolerance(x) {
  const [int, frac = ''] = String(Math.abs(x)).split('.');
  const precision = 0.5 * 10 ** -frac.length;
  const zeros = frac ? 0 : (/0+$/.exec(int)?.[0].length ?? 0);
  const rounding = zeros ? Math.min(0.5 * 10 ** zeros, Math.abs(x) * 0.01) : 0;
  return Math.max(precision, rounding) + 1e-9;
}

const near = (x, known) => known.some((k) => Math.abs(x - k) <= tolerance(x));

/**
 * @param {string} answer       final text of the model
 * @param {unknown[]} sources   question, tool args and tool results
 * @returns {{ok: boolean, ungrounded: string[]}}
 */
export function checkGrounding(answer, sources) {
  // 1 is always allowed: "1 EUR = 54.8 TRY" states a unit rate; the rate itself is still checked.
  const known = [1, ...sources.flatMap((s) => numbersInValue(s))];
  const ungrounded = numbersInText(answer)
    .filter((n) => n.values.length && !n.values.some((v) => near(v, known)))
    .map((n) => n.token);
  return { ok: ungrounded.length === 0, ungrounded: [...new Set(ungrounded)] };
}
