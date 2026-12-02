// Facts: what the scan itself saw that looks unhealthy, read from attribute names the type specs
// share (replicas, condition, provisioning, monitorStatus...). Kept apart from an agent's MARK
// findings everywhere they are shown: a fact is observed, a finding is a judgement.
// Built only from attributes classed safe, so a fact never carries a value the view would hide.

const OK_STATE = new Set(['running', 'enabled', 'ready', 'succeeded', 'online', 'bound', 'approved', 'provisioned', 'unmonitored']);
const BAD_WAITING = new Set(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'CreateContainerError', 'InvalidImageName']);
const BAD_STATE = /^(failed|stopped|degraded|rejected|disconnected|lost|deallocated|inactive)$/i;

/**
 * @param {import('../graph/graph.js').GraphNode} node
 * @returns {{ level: 'error'|'warn', text: string }[]}
 */
export function factsFor(node) {
  const values = (name) => node.attrs.filter((a) => a.name === name && a.class === 'safe').map((a) => a.value);
  const num = (name) => { const v = values(name)[0]; return v === undefined ? undefined : Number(v); };
  const facts = [];
  const add = (level, text) => facts.push({ level, text });

  for (const [want, have, label] of [['replicas', 'readyReplicas', 'ready'], ['desired', 'ready', 'ready']]) {
    const w = num(want);
    const h = num(have) ?? (w !== undefined ? 0 : undefined);
    if (w !== undefined && h < w) add(h === 0 ? 'error' : 'warn', `${label} ${h}/${w}`);
  }
  const restarts = num('restarts');
  if (restarts >= 3) add('warn', `${restarts} restarts`);
  for (const w of values('waiting')) add(BAD_WAITING.has(w.split(' ')[0]) ? 'error' : 'warn', `waiting: ${w}`);
  for (const t of values('lastTerminated')) add(t.startsWith('OOMKilled') ? 'error' : 'warn', `last terminated: ${t}`);
  const warnings = values('warning');
  if (warnings.length) add('warn', `warning events: ${warnings.join(', ')}`);
  const notReady = num('endpointsNotReady');
  if (notReady > 0) add(num('endpointsReady') === 0 ? 'error' : 'warn', `${notReady} endpoint(s) not ready`);
  for (const c of values('condition')) {
    if (!/=False\b/.test(c)) continue;
    add(/^(Available|Ready)=False/.test(c) ? 'error' : 'warn', c);
  }
  for (const name of ['provisioning', 'power', 'state', 'monitorStatus', 'endpointStatus', 'phase', 'connection', 'routingState', 'status']) {
    for (const v of values(name)) {
      if (OK_STATE.has(v.toLowerCase())) continue;
      add(BAD_STATE.test(v) ? 'error' : 'warn', `${name}: ${v}`);
    }
  }
  for (const note of node.annotations) {
    if (/was not found|matches no workload/.test(note)) add('warn', note);
  }
  return facts;
}
