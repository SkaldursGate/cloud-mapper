import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedPathSegments, pathClass } from '../src/classify/path.js';
import { resolveClass } from '../src/collectors/azure/normalize.js';
import { buildGraph, renderView } from '../src/scan.js';
import { readFixture } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;

test('a path made of common words is shown whole', () => {
  for (const p of ['/', '/-/.well-known/openid-configuration', '/oauth/v2/oauth-token', '/healthz', '/readyz',
    '/api(/|$)(.*)', '/v1/metrics', '/~/status', '/oauth/v2/oauth-authorize?response_type=code', '/actuator/health/liveness']) {
    assert.deepEqual(namedPathSegments(p), [], p);
    assert.equal(pathClass(p), 'safe', p);
  }
});

test('a segment that is a name is hidden on its own, and only it', () => {
  assert.deepEqual(namedPathSegments('/authn/authentication/demobank-sso'), ['demobank-sso']);
  assert.deepEqual(namedPathSegments('/demobank/oauth/v2/oauth-token'), ['demobank']);
  assert.deepEqual(namedPathSegments('/tenants/12345678/health'), ['tenants', '12345678'], 'long numbers can be ids');
  assert.deepEqual(namedPathSegments('/oauth/v2/oauth-authorize?client_id=demo-portal-client'), ['demo-portal-client'], 'query values');
  assert.deepEqual(namedPathSegments('/{customer}/token'), ['customer'], 'a template parameter name can be an id too');
  assert.deepEqual(namedPathSegments('/x/demobank/x'), ['x', 'demobank'], 'each named segment once');
  assert.equal(pathClass('/demobank/token'), 'internal-name');
});

test('a changed path, which cannot be split, is a name as a whole when any segment is', () => {
  assert.equal(resolveClass('path', '/healthz'), 'safe');
  assert.equal(resolveClass('path', '/authn/authentication/demobank-sso'), 'internal-name');
});

test('named path segments are tokenized in the view; the common words around them stay', () => {
  const rows = structuredClone(azureRows);
  rows.find((r) => r.name === 'agw-demo-prod').properties.probes[0].properties.path = '/authn/authentication/demobank-sso';
  rows.find((r) => r.name === 'tm-demo-prod').properties.monitorConfig.path = '/demobank/health';
  const items = structuredClone(k8sItems);
  items.find((i) => i.kind === 'Ingress').spec.rules[0].http.paths[0].path = '/demobank(/|$)(.*)';

  const { graph, meta } = buildGraph(env, { azureRows: rows, k8sItems: items });
  const { view } = renderView(graph, meta, { tokenize: 'self', view: 'all' });
  assert.ok(!view.includes('demobank'), 'a customer name in a path leaked');
  assert.match(view, /probePath=\/authn\/authentication\/\[NAME_PATH_[0-9a-f]{8}\]/);
  assert.match(view, /monitorPath=\/\[NAME_PATH_[0-9a-f]{8}\]\/health/);
  assert.match(view, /path=\/\[NAME_PATH_[0-9a-f]{8}\]\(\/\|\$\)\(\.\*\)/);
  const { dictionary } = renderView(graph, meta, { tokenize: 'relay' });
  assert.equal(dictionary['demobank-sso'], 'NAME_PATH');
  assert.equal(dictionary.demobank, 'NAME_PATH');
});
