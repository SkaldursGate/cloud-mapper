// Fail-closed check on anything about to leave the machine. It reports labels and counts,
// never the values it found, so its own error message cannot leak.

import { compileDictionary, outsidePlaceholders } from './tokenize.js';

const PATTERNS = {
  guid: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  ipv4: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g,
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
};
// Addresses that identify nothing.
const HARMLESS_IPV4 = new Set(['0.0.0.0', '127.0.0.1', '255.255.255.255']);

/**
 * @param {string} text tokenized output
 * @param {Map<string, string>} dict value -> label
 * @param {{ allow?: RegExp[], suffixes?: Parameters<typeof compileDictionary>[1]['suffixes'], segmentMinLength?: number }} [options]
 *   allow: values the caller chose to keep (detect allowPatterns); suffixes and segmentMinLength: as
 *   for compileDictionary, so a value left with a generated ending or inside a longer name counts too
 * @returns {{ ok: boolean, leakedLabels: string[], patterns: Record<string, number> }}
 */
export function checkForLeaks(text, dict, { allow = [], suffixes, segmentMinLength } = {}) {
  const compiled = compileDictionary(dict, { suffixes, segmentMinLength });
  const found = compiled.re ? [...text.matchAll(compiled.re)].map((m) => m[1]) : [];
  if (compiled.segmentRe) outsidePlaceholders(text, (gap) => { for (const m of gap.matchAll(compiled.segmentRe)) found.push(m[1]); return gap; });
  const leakedLabels = [...new Set(found.map((v) => compiled.labelOf(v)))];
  const patterns = {};
  for (const [name, re] of Object.entries(PATTERNS)) {
    const hits = [...text.matchAll(re)].map((m) => m[0])
      .filter((v) => !(name === 'ipv4' && HARMLESS_IPV4.has(v)) && !allow.some((a) => a.test(v)));
    if (hits.length) patterns[name] = hits.length;
  }
  return { ok: leakedLabels.length === 0 && Object.keys(patterns).length === 0, leakedLabels, patterns };
}

export class LeakError extends Error {
  constructor(result) {
    const parts = [];
    if (result.leakedLabels.length) parts.push(`dictionary values left untokenized: ${result.leakedLabels.join(', ')}`);
    for (const [k, n] of Object.entries(result.patterns)) parts.push(`${n} ${k} pattern match(es)`);
    super(`refusing to emit output: ${parts.join('; ')}`);
    this.name = 'LeakError';
    this.code = 'leak-detected';
  }
}
