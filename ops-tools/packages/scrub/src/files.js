// The files a tokenizing run shares with whoever tokenizes after it: the dictionary (value ->
// label), the run key (token.json) and the restore mapping (token -> value). Any tool that reads
// these with the same key and run id produces the same tokens.

/**
 * scrub's dictionary format (dictionary.json): a JSON object of value -> label, longest value
 * first. The relay's redact node is meant to read it as it is; it does not yet.
 */
export function dictionaryToJson(dict) {
  const entries = [...dict.entries()].sort((a, b) => b[0].length - a[0].length);
  return Object.fromEntries(entries);
}

/** @param {Record<string, string>} json a dictionary.json object @returns {Map<string, string>} */
export function dictionaryFromJson(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('a dictionary is a JSON object of value -> label');
  const dict = new Map();
  for (const [value, label] of Object.entries(json)) {
    if (typeof label !== 'string' || !value) throw new Error('every dictionary entry needs a value and a string label');
    dict.set(value, label);
  }
  return dict;
}

/** token.json: the run key as hex, and the run id that goes into every hash. */
export function tokenFileToJson({ key, runId }) {
  return { key: key.toString('hex'), runId };
}

/** @returns {{ key: Buffer, runId: string }} */
export function tokenFileFromJson(json) {
  if (!json || typeof json.key !== 'string' || !/^[0-9a-f]{64}$/i.test(json.key) || typeof json.runId !== 'string') {
    throw new Error('token.json needs a 64-character hex key and a runId');
  }
  return { key: Buffer.from(json.key, 'hex'), runId: json.runId };
}
