// An image tag is free text: teams put customer, branch and product names in it
// (`11.5.3.customer-017`). It is shown only when it is a version and nothing more; anything
// else is a name and is tokenized, which still lets the planner see that two tags differ.

// Words that are common in version tags and say nothing about who runs the image.
const TAG_WORDS = new Set([
  'v', 'alpha', 'beta', 'rc', 'pre', 'dev', 'snapshot', 'release', 'final', 'ga', 'lts', 'stable', 'latest',
  'alpine', 'slim', 'bookworm', 'bullseye', 'buster', 'jammy', 'focal', 'noble', 'ubi', 'distroless',
  'debian', 'ubuntu', 'jre', 'jdk', 'amd', 'arm', 'nonroot', 'rootless', 'fips', 'r',
]);

/** True when the tag is a version: numbers, a short hex commit, and the words above. */
export function isVersionTag(tag) {
  const t = String(tag ?? '');
  if (!t || t.length > 64 || !/^[\w.+-]+$/.test(t)) return false;
  if (t === 'latest' || t === 'stable') return true;
  if (!/^v?\d/.test(t)) return false;
  return t.split(/[.+_-]/).every((part) => /^v?\d+$/.test(part) || /^[0-9a-f]{7,40}$/.test(part)
    || (/^([a-z]+)(\d*)$/.test(part) && TAG_WORDS.has(part.replace(/\d+$/, ''))));
}
