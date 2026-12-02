// scrub: tokenizing in the relay's keyed placeholder format, the fail-closed leak check, token
// labels and the files a run shares. The only entry point: everything outside src/scrub/ imports
// from here, and nothing in src/scrub/ imports from outside it but `node:` modules, so the folder
// can be copied whole into another package. See README.md in this folder.

import { compileDictionary, createTokenizer, tokenizeText, PLACEHOLDER_RE } from './tokenize.js';
import { checkForLeaks, LeakError } from './guard.js';
import { detectText, compileAllow } from './detect.js';

export { createTokenizer, compileDictionary, tokenizeText, validateDictionarySuffixes, validateDictionarySegmentMinLength, PLACEHOLDER_RE } from './tokenize.js';
export { checkForLeaks, LeakError } from './guard.js';
export { detectText, DETECTORS, HOST_TLDS } from './detect.js';
export { labelFor, ipClass } from './labels.js';
export { isIpv4, isPrivateIpv4, cidrContains } from './ip.js';
export { dictionaryToJson, dictionaryFromJson, tokenFileToJson, tokenFileFromJson } from './files.js';

/**
 * Tokenizes every dictionary value in `text`, then (with `detect`) every value a pattern detector
 * finds, then refuses (LeakError) if a dictionary value or an address-, GUID- or email-shaped
 * string is left. Same key and run id: same tokens as any other run. A value in the dictionary
 * keeps its dictionary label; detectors only see what the dictionary left.
 * @param {string} text
 * @param {Map<string, string>} dict value -> label
 * @param {{ key?: Buffer, runId?: string }} [run] a fresh random key when omitted
 * @param {{ detect?: boolean | Record<string, unknown>, dictionarySuffixes?: unknown[], dictionarySegmentMinLength?: number }} [options]
 *   detect: true, or a detector config (detect* switches, allowPatterns); off by default, as for
 *   cloud-mapper's own map. dictionarySuffixes: the relay redact node's list of the same name;
 *   a value followed by one is tokenized and the suffix kept (see validateDictionarySuffixes).
 *   dictionarySegmentMinLength: the relay field of the same name; a value at least that long is
 *   also tokenized inside a longer name (see validateDictionarySegmentMinLength)
 * @returns {{ text: string, mapping: Map<string, string> }} mapping: token -> value, local only
 */
export function scrubText(text, dict, { key, runId } = {}, { detect = false, dictionarySuffixes: suffixes, dictionarySegmentMinLength: segmentMinLength } = {}) {
  const tokenizer = createTokenizer(key, runId);
  const result = tokenizeText(text, compileDictionary(dict, { suffixes, segmentMinLength }), tokenizer);
  const config = detect === true ? {} : detect || null;
  if (config) {
    const found = detectText(result.text, tokenizer, config);
    result.text = found.text;
    for (const [t, v] of found.mapping) result.mapping.set(t, v);
  }
  const leaks = checkForLeaks(result.text, dict, { allow: config ? compileAllow(config.allowPatterns) : [], suffixes, segmentMinLength });
  if (!leaks.ok) throw new LeakError(leaks);
  return result;
}

/**
 * Puts values back for the placeholders `mapping` knows; any other placeholder is left as it is.
 * @param {string} text
 * @param {Map<string, string> | Record<string, string>} mapping token -> value
 */
export function restoreText(text, mapping) {
  const get = mapping instanceof Map ? (t) => mapping.get(t) : (t) => (Object.hasOwn(mapping ?? {}, t) ? mapping[t] : undefined);
  return String(text ?? '').replace(new RegExp(PLACEHOLDER_RE.source, 'g'), (t) => get(t) ?? t);
}
