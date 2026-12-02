import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph, renderView } from '../src/scan.js';
import { readPath } from '../src/util/path.js';
import { resourceIdOf } from '../src/collectors/azure/normalize.js';
import { readFixture, edgeStrings } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const SUB = '/subscriptions/00000000-0000-0000-0000-00000000aaaa/resourceGroups';
const id = (rg, type, name) => `${SUB}/${rg}/providers/${type}/${name}`;
const row = (rg, type, name, extra) => ({
  id: id(rg, type, name), name, type, location: 'swedencentral', resourceGroup: rg,
  subscriptionId: '00000000-0000-0000-0000-00000000aaaa', ...extra,
});

// Invented: a Virtual WAN with a secured hub and point-to-site VPN, and an AKS node pool.
const LB = id('mc-demo-prod', 'Microsoft.Network/loadBalancers', 'kubernetes-internal');
const rows = [
  row('rg-demo-hub', 'Microsoft.Network/virtualWans', 'vwan-demo', { properties: { type: 'Standard', allowBranchToBranchTraffic: true, provisioningState: 'Succeeded' } }),
  row('rg-demo-hub', 'Microsoft.Network/virtualHubs', 'vhub-demo', { properties: {
    sku: 'Standard', provisioningState: 'Succeeded', routingState: 'Provisioned', virtualRouterAsn: 65515,
    addressPrefix: '10.90.0.0/23', virtualRouterIps: ['10.90.0.68', '10.90.0.69'],
    virtualWan: { id: id('rg-demo-hub', 'Microsoft.Network/virtualWans', 'vwan-demo') },
  } }),
  row('rg-demo-hub', 'Microsoft.Network/p2sVpnGateways', 'p2s-demo', { properties: {
    provisioningState: 'Succeeded', vpnGatewayScaleUnit: 1, vpnClientConnectionHealth: { vpnClientConnectionsCount: 3 },
    p2SConnectionConfigurations: [{ properties: { vpnClientAddressPool: { addressPrefixes: ['172.16.200.0/24'] } } }],
    virtualHub: { id: id('rg-demo-hub', 'Microsoft.Network/virtualHubs', 'vhub-demo') },
    vpnServerConfiguration: { id: id('rg-demo-hub', 'Microsoft.Network/vpnServerConfigurations', 'vpncfg-demo') },
  } }),
  row('rg-demo-hub', 'Microsoft.Network/vpnServerConfigurations', 'vpncfg-demo', { properties: {
    vpnProtocols: ['OpenVPN'], vpnAuthenticationTypes: ['AAD'], provisioningState: 'Succeeded',
    aadAuthenticationParameters: { aadTenant: 'https://login.microsoftonline.com/feedface-0000-4000-8000-00000000f00d', aadAudience: '41b23e61-6c1e-4545-b367-cd054e0ed4b4', aadIssuer: 'https://sts.windows.net/feedface-0000-4000-8000-00000000f00d/' },
    radiusServerAddress: '10.90.5.5',
  } }),
  row('rg-demo-hub', 'Microsoft.Network/azureFirewalls', 'afw-demo-hub', { properties: {
    sku: { tier: 'Premium' }, provisioningState: 'Succeeded', hubIPAddresses: { privateIPAddress: '10.90.0.132' },
    virtualHub: { id: id('rg-demo-hub', 'Microsoft.Network/virtualHubs', 'vhub-demo') },
  } }),
  row('mc-demo-prod', 'Microsoft.Compute/virtualMachineScaleSets', 'aks-nodepool1-12345678-vmss', {
    sku: { name: 'Standard_D4s_v5', capacity: 3 },
    tags: { 'aks-managed-poolName': 'nodepool1' },
    identity: { type: 'UserAssigned', userAssignedIdentities: { [id('rg-demo-prod', 'Microsoft.ManagedIdentity/userAssignedIdentities', 'id-demo-idsrv')]: { clientId: '11111111-2222-3333-4444-555555555555' } } },
    properties: {
      orchestrationMode: 'Uniform', upgradePolicy: { mode: 'Manual' }, provisioningState: 'Succeeded',
      virtualMachineProfile: {
        storageProfile: { osDisk: { osType: 'Linux' }, imageReference: { id: '/subscriptions/00000000-0000-0000-0000-0000000000bb/resourceGroups/AKS-Ubuntu/providers/Microsoft.Compute/galleries/AKSUbuntu/images/2204gen2containerd/versions/202611.10.0' } },
        networkProfile: { networkInterfaceConfigurations: [{ properties: { ipConfigurations: [{ properties: {
          subnet: { id: `${SUB}/rg-demo-prod/providers/Microsoft.Network/virtualNetworks/vnet-demo-prod/subnets/snet-aks` },
          loadBalancerBackendAddressPools: [{ id: `${LB}/backendAddressPools/kubernetes` }, { id: `${LB}/backendAddressPools/aksOutboundBackendPool` }],
        } }] } }] },
      },
    },
  }),
];

const scan = () => buildGraph(env, { azureRows: [...azureRows, ...rows] });

test('the query reads the identity column, and a cluster runs as its kubelet identity', async () => {
  const { scopeQuery } = await import('../src/collectors/azure/resource-graph.js');
  assert.match(scopeQuery(['rg']), /\bidentity\b/);
  const withKubelet = structuredClone(azureRows);
  withKubelet.find((r) => r.name === 'aks-demo-prod').properties.identityProfile = {
    kubeletidentity: { resourceId: id('rg-demo-prod', 'Microsoft.ManagedIdentity/userAssignedIdentities', 'id-demo-idsrv'), clientId: '11111111-2222-3333-4444-555555555555' },
  };
  const { graph } = buildGraph(env, { azureRows: withKubelet });
  assert.ok(edgeStrings(graph).includes('aks-demo-prod -runs-as-> id-demo-idsrv [declared-by-api]'));
});

test('object keys and child resource ids', () => {
  assert.deepEqual(readPath({ a: { b: { x: 1, y: 2 } } }, 'a.b{}'), ['x', 'y']);
  assert.deepEqual(readPath({ a: [1] }, 'a{}'), [], 'an array has no keys to take');
  assert.equal(resourceIdOf(`${LB}/backendAddressPools/kubernetes`), LB);
  assert.equal(resourceIdOf(LB), LB);
});

test('Virtual WAN, its hub and what sits in the hub are mapped and linked', () => {
  const { graph, meta } = scan();
  for (const t of ['microsoft.network/virtualwans', 'microsoft.network/virtualhubs', 'microsoft.network/p2svpngateways',
    'microsoft.network/vpnserverconfigurations', 'microsoft.compute/virtualmachinescalesets']) {
    assert.ok(!(t in meta.unmapped), `${t} is mapped`);
  }
  const edges = edgeStrings(graph);
  for (const e of [
    'vhub-demo -part-of-> vwan-demo [declared-by-api]',
    'p2s-demo -part-of-> vhub-demo [declared-by-api]',
    'p2s-demo -configured-by-> vpncfg-demo [declared-by-api]',
    'afw-demo-hub -part-of-> vhub-demo [declared-by-api]',
  ]) assert.ok(edges.includes(e), `missing ${e}`);
  const hub = [...graph.nodes.values()].find((n) => n.name === 'vhub-demo');
  assert.deepEqual(hub.owns.cidr, ['10.90.0.0/23']);
  const fw = [...graph.nodes.values()].find((n) => n.name === 'afw-demo-hub');
  assert.deepEqual(fw.owns.ip, ['10.90.0.132'], 'a hub firewall is found by its hub address');
});

test('a scale set joins its subnet, its load balancer (not a backend pool stub) and its identity', () => {
  const { graph } = scan();
  const edges = edgeStrings(graph);
  for (const e of [
    'aks-nodepool1-12345678-vmss -in-subnet-> snet-aks [declared-by-api]',
    'aks-nodepool1-12345678-vmss -member-of-> kubernetes-internal [declared-by-api]',
    'aks-nodepool1-12345678-vmss -runs-as-> id-demo-idsrv [declared-by-api]',
    'aks-demo-prod -manages-> aks-nodepool1-12345678-vmss [declared-by-api]',
  ]) assert.ok(edges.includes(e), `missing ${e}`);
  assert.ok(![...graph.nodes.values()].some((n) => n.providerType.includes('backendaddresspools')));
  assert.equal(edges.filter((e) => e.startsWith('aks-nodepool1-12345678-vmss -member-of->')).length, 1, 'two pools, one load balancer');
});

test('sign-in settings, RADIUS addresses, image ids and pool tags never reach the view', () => {
  const { graph, meta } = scan();
  for (const view of ['all']) {
    for (const tokenize of ['relay', 'self']) {
      const text = renderView(graph, meta, { tokenize, view }).view;
      for (const v of ['feedface-0000', '41b23e61', 'login.microsoftonline', 'sts.windows.net', '10.90.5.5', 'AKSUbuntu', 'galleries', 'nodepool1"']) {
        assert.ok(!text.includes(v), `${tokenize}: leaked ${v}`);
      }
    }
  }
  const self = renderView(graph, meta, { tokenize: 'self', view: 'all' }).view;
  for (const v of ['vmSize=Standard_D4s_v5', 'instances=3', 'vpnProtocol=OpenVPN', 'authType=AAD', 'routerAsn=65515', 'connectedClients=3']) {
    assert.ok(self.includes(v), `expected ${v}`);
  }
  for (const v of ['172.16.200.0/24', '10.90.0.0/23', '10.90.0.132', 'vhub-demo', 'aks-nodepool1-12345678-vmss']) {
    assert.ok(!self.includes(v), `self mode leaked ${v}`);
  }
});
