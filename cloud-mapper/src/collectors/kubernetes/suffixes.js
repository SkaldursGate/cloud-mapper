// The suffixes Kubernetes and AKS append to a name the map hides, as canvas-relay's redact field
// dictionarySuffixes (canvas-relay docs/dictionary-suffixes-design-note.md). The relay tokenizes the
// name and keeps the suffix, so a pod created after the scan is still hidden. Data, not code: the
// relay recipe writes this list into every redact node, and scrub takes the same list.

// Kubernetes' random alphabet: no vowels, so ordinary words rarely fit.
const RANDOM = 'bcdfghjklmnpqrstvwxz2456789';
const DIGITS = '0123456789';
const part = (separator, chars, min, max = min) => ({ separator, chars, min, max });

/** @type {{ parts: { separator: '-'|'_'|'', chars: string, min: number, max: number }[] }[]} */
export const GENERATED_NAME_SUFFIXES = Object.freeze([
  // ReplicaSet (pod-template-hash), DaemonSet or Job pod (pod id)
  { parts: [part('-', RANDOM, 5, 10)] },
  // Deployment pod: pod-template-hash, then pod id
  { parts: [part('-', RANDOM, 5, 10), part('-', RANDOM, 5, 10)] },
  // StatefulSet pod ordinal
  { parts: [part('-', DIGITS, 1, 5)] },
  // CronJob's Job (scheduled minute)
  { parts: [part('-', DIGITS, 8)] },
  // CronJob's Job, then its pod id
  { parts: [part('-', DIGITS, 8), part('-', RANDOM, 5)] },
  // AKS node: the VMSS name, then a six-digit instance index with no separator
  { parts: [part('', DIGITS, 6)] },
].map((s) => Object.freeze({ parts: Object.freeze(s.parts.map((p) => Object.freeze(p))) })));
