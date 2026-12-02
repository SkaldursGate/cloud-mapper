// Kubernetes rollouts as change entries. A Deployment keeps its recent ReplicaSets (one per pod
// template revision, ten by default), so each revision's creation time and the images it
// changed give "what rolled out when" without any setup or history store.

import { readPath } from '../../util/path.js';
import { parseImage } from './normalize.js';
import { PUBLIC_REGISTRIES, VENDOR_REGISTRIES } from './types.js';
import { isVersionTag } from './image-tag.js';
import { isoSeconds } from '../../changes.js';

const revisionOf = (rs) => Number(rs.metadata?.annotations?.['deployment.kubernetes.io/revision']) || 0;
const imagesOf = (rs) => readPath(rs, 'spec.template.spec.containers[].image').map(String);

/**
 * @param {object[]} items Kubernetes objects; ReplicaSets are read, the rest ignored
 * @param {import('../../graph/graph.js').Graph} graph after addKubernetesObjects
 * @returns {import('../../changes.js').ChangeEntry[]} one entry per revision; windowing is the caller's
 */
export function kubernetesRollouts(items, graph) {
  const deployments = new Map();
  for (const n of graph.nodes.values()) {
    if (n.providerType === 'apps/deployment') deployments.set(`${n.group.parent ?? ''}|${n.name}`, n);
  }
  const byOwner = new Map();
  for (const rs of items) {
    if (rs.kind !== 'ReplicaSet') continue;
    const owner = (rs.metadata?.ownerReferences ?? []).find((o) => o.kind === 'Deployment');
    const node = owner && deployments.get(`${rs.metadata?.namespace ?? ''}|${owner.name}`);
    if (!node || !rs.metadata?.creationTimestamp) continue;
    byOwner.set(node, [...(byOwner.get(node) ?? []), rs]);
  }

  // A rollback reuses the old ReplicaSet and gives it the next revision number, so its creation
  // time is when the revision first rolled out, not when it was rolled back to. The current
  // revision's time comes from the Deployment's Progressing condition; an earlier rollback's time
  // is not recorded anywhere, only that it came after the revision before it.
  const progressed = new Map();
  for (const d of items) {
    if (d.kind !== 'Deployment') continue;
    const cond = (d.status?.conditions ?? []).find((c) => c.type === 'Progressing');
    const time = cond?.lastUpdateTime ?? cond?.lastTransitionTime;
    if (time) progressed.set(`${d.metadata?.namespace ?? ''}|${d.metadata?.name}`, { revision: revisionOf(d), at: isoSeconds(time) });
  }

  const entries = [];
  for (const [node, sets] of byOwner) {
    sets.sort((a, b) => revisionOf(a) - revisionOf(b));
    const current = progressed.get(`${node.group.parent ?? ''}|${node.name}`);
    let previousAt = '';
    const timing = sets.map((rs) => {
      const rollback = Boolean(rs.metadata?.annotations?.['deployment.kubernetes.io/revision-history']);
      let at = isoSeconds(rs.metadata.creationTimestamp);
      let atBound;
      // A new ReplicaSet's creation is when its rollout started; Progressing is when one finished,
      // so it is used only where nothing better exists: the current revision, rolled back to.
      if (rollback && current?.revision === revisionOf(rs) && current.at > at) at = current.at;
      else if (previousAt > at) { at = previousAt; atBound = 'after'; }
      previousAt = at;
      return { at, atBound, rollback };
    });
    sets.forEach((rs, i) => {
      const fields = [{ path: 'revision', class: 'safe', after: String(revisionOf(rs)) }];
      const before = i > 0 ? imagesOf(sets[i - 1]) : [];
      imagesOf(rs).forEach((image, c) => {
        if (before[c] === image) return;
        const now = parseImage(image);
        const was = before[c] ? parseImage(before[c]) : undefined;
        if (!was || was.registry !== now.registry || was.repository !== now.repository) {
          fields.push({ path: `containers[${c}].imageRepository`, class: VENDOR_REGISTRIES.has(now.registry) ? 'safe' : 'internal-name', before: was?.repository, after: now.repository });
          if (was?.registry !== now.registry) {
            fields.push({ path: `containers[${c}].imageRegistry`, class: PUBLIC_REGISTRIES.has(now.registry) ? 'safe' : 'public-endpoint', before: was?.registry, after: now.registry });
          }
        }
        if (now.tag && was?.tag !== now.tag) {
          const versionish = isVersionTag(now.tag) && (!was?.tag || isVersionTag(was.tag));
          fields.push({ path: `containers[${c}].imageTag`, class: versionish ? 'safe' : 'internal-name', before: was?.tag, after: now.tag });
        }
      });
      const { at, atBound, rollback } = timing[i];
      entries.push({
        at, ...(atBound ? { atBound } : {}), node: node.id, source: 'kubernetes',
        changeType: rollback ? 'rollback' : 'rollout', fields: fields.map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined))),
      });
    });
  }
  return entries;
}
