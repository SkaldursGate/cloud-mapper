// A small YAML writer for JSON values. Writing only: tools read JSON and may print YAML, which
// costs a model fewer tokens than the same data as JSON. Block style throughout; strings are
// quoted only when plain style would change their meaning.

const PLAIN_UNSAFE = /^[\s\-?:,[\]{}#&*!|>'"%@`]|[:#]\s|\s$|^$|[\n\r\t]|:$/;
const LOOKS_TYPED = /^(?:true|false|yes|no|on|off|null|~|y|n|[-+]?(?:\d[\d_]*)?(?:\.\d+)?(?:e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|[-+]?\.inf|\.nan)$/i;

function scalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : (Number.isNaN(v) ? '.nan' : (v > 0 ? '.inf' : '-.inf'));
  if (typeof v === 'boolean') return String(v);
  const s = String(v);
  if (PLAIN_UNSAFE.test(s) || LOOKS_TYPED.test(s)) return JSON.stringify(s);
  return s;
}

function isEmptyContainer(v) {
  return (Array.isArray(v) && v.length === 0) || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
}

function key(k) {
  return scalar(k);
}

function block(value, indent) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object' && !isEmptyContainer(item)) {
        const inner = block(item, indent + 2).replace(/^\s+/, '');
        return `${pad}- ${inner}`;
      }
      return `${pad}- ${isEmptyContainer(item) ? (Array.isArray(item) ? '[]' : '{}') : scalar(item)}`;
    }).join('\n');
  }
  return Object.entries(value).map(([k, v]) => {
    if (v && typeof v === 'object' && !isEmptyContainer(v)) {
      if (Array.isArray(v)) return `${pad}${key(k)}:\n${block(v, indent)}`;
      return `${pad}${key(k)}:\n${block(v, indent + 2)}`;
    }
    if (typeof v === 'string' && v.includes('\n') && !/[\r\t]/.test(v) && !/^\s/.test(v) && !/\n\n$/.test(v)) {
      const body = v.replace(/\n$/, '').split('\n').map((line) => (line ? `${pad}  ${line}` : '')).join('\n');
      return `${pad}${key(k)}: |${v.endsWith('\n') ? '' : '-'}\n${body}`;
    }
    return `${pad}${key(k)}: ${isEmptyContainer(v) ? (Array.isArray(v) ? '[]' : '{}') : scalar(v)}`;
  }).join('\n');
}

/** One YAML document for a JSON-compatible value. */
export function toYaml(value) {
  if (value === null || typeof value !== 'object') return `${scalar(value)}\n`;
  if (isEmptyContainer(value)) return Array.isArray(value) ? '[]\n' : '{}\n';
  return `${block(value, 0)}\n`;
}
