// HTML to readable text without a DOM library: drop what is never content (scripts, styles,
// navigation, headers, footers), prefer <main> or <article> when the page has one, and keep
// block structure as lines so a line diff means something.

const DROP_WITH_CONTENT = ['script', 'style', 'noscript', 'svg', 'template', 'head', 'iframe', 'canvas', 'form', 'button', 'select'];
const BOILERPLATE = ['nav', 'header', 'footer', 'aside'];
const BLOCK = /<\/?(?:p|div|section|article|main|ul|ol|li|tr|table|thead|tbody|tfoot|h[1-6]|pre|blockquote|dl|dt|dd|figure|figcaption|details|summary|hr|br)\b[^>]*>/gi;

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…',
  rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·',
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function removeElements(html, tags) {
  let out = html;
  for (const tag of tags) out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '\n');
  return out;
}

function inner(html, tag) {
  const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*)<\\/${tag}\\s*>`, 'i').exec(html);
  return m ? m[1] : null;
}

/** @param {string} html @param {{ keepBoilerplate?: boolean }} [opts] */
export function extractText(html, opts = {}) {
  let s = html.replace(/<!--[\s\S]*?-->/g, '');
  s = removeElements(s, DROP_WITH_CONTENT);
  s = inner(s, 'main') ?? inner(s, 'article') ?? inner(s, 'body') ?? s;
  if (!opts.keepBoilerplate) s = removeElements(s, BOILERPLATE);
  s = s
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n) => `\n${'#'.repeat(Number(n))} `)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/t[dh]>\s*<t[dh]\b[^>]*>/gi, ' | ')
    .replace(BLOCK, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(s)
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .filter((line) => line && line !== '-' && !/^#+$/.test(line))
    .join('\n');
}
