// Azure resource types the collector understands, as data. Anything not listed here is
// counted as unmapped and left out of the graph (default deny).
//
// attrs  fields to keep, each with a class: safe | identifier | internal-name | public-endpoint
//        | private-address | secret, or one resolved from the value: `ip` (private or public),
//        `address` (an IP or CIDR; 0.0.0.0/0 is safe), `host`, `url-host` (host of a URL),
//        `path` (a URL path: shown, with segments that are names tokenized; src/classify/path.js).
//        An attr may carry `label`, its dictionary label, when the node's kind would mislabel it
//        (a gateway's listener is not the gateway).
// owns  values this resource IS reachable at (ip, host, cidr) or known by (ident: an opaque
//        identifier such as a client ID); joins match references to them.
// refs   values this resource points at; each becomes an edge `edge` from this node, matched by
//        `id` (ARM id), `ip`, `host` or `url-host`.
// groupRefs  a resource group name; an edge goes to every scanned resource in that group.
// nameClass overrides the class of the resource's own name (vendor zone names stay readable).
// nameLabel(name) overrides the dictionary label of that name, when the kind would mislabel it.

const SUBNET = 'properties.subnet.id';

/** @type {Record<string, { kind: string, nameClass?: string, nameLabel?: (name: string) => string, attrs?: object[], owns?: object[], refs?: object[] }>} */
export const AZURE_TYPES = {
  'microsoft.network/applicationgateways': {
    kind: 'gateway',
    attrs: [
      { path: 'properties.sku.name', as: 'sku', class: 'safe' },
      { path: 'properties.operationalState', as: 'state', class: 'safe' },
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
      { path: 'properties.httpListeners[].properties.protocol', as: 'listenerProtocol', class: 'safe' },
      { path: 'properties.httpListeners[].properties.hostName', as: 'listenerHost', class: 'host' },
      { path: 'properties.httpListeners[].properties.hostNames[]', as: 'listenerHost', class: 'host' },
      { path: 'properties.backendHttpSettingsCollection[].properties.port', as: 'backendPort', class: 'safe' },
      { path: 'properties.backendHttpSettingsCollection[].properties.protocol', as: 'backendProtocol', class: 'safe' },
      { path: 'properties.probes[].properties.path', as: 'probePath', class: 'path' },
      { path: 'properties.probes[].properties.interval', as: 'probeIntervalSeconds', class: 'safe' },
      // The gateway's own parts are named by whoever set it up, often after an app or a customer,
      // and the gateway's logs and metrics name them; hidden like any other internal name.
      { path: 'properties.httpListeners[].name', as: 'listener', class: 'internal-name', label: 'NAME_GATEWAY_LISTENER' },
      { path: 'properties.requestRoutingRules[].name', as: 'routingRule', class: 'internal-name', label: 'NAME_GATEWAY_RULE' },
      { path: 'properties.backendAddressPools[].name', as: 'backendPool', class: 'internal-name', label: 'NAME_GATEWAY_POOL' },
      { path: 'properties.backendHttpSettingsCollection[].name', as: 'backendSettings', class: 'internal-name', label: 'NAME_GATEWAY_SETTINGS' },
      { path: 'properties.probes[].name', as: 'probe', class: 'internal-name', label: 'NAME_GATEWAY_PROBE' },
      { path: 'properties.urlPathMaps[].name', as: 'urlPathMap', class: 'internal-name', label: 'NAME_GATEWAY_PATH_MAP' },
      { path: 'properties.redirectConfigurations[].name', as: 'redirect', class: 'internal-name', label: 'NAME_GATEWAY_REDIRECT' },
      { path: 'properties.rewriteRuleSets[].name', as: 'rewriteRuleSet', class: 'internal-name', label: 'NAME_GATEWAY_REWRITE' },
      { path: 'properties.sslCertificates[].name', as: 'certificate', class: 'internal-name', label: 'NAME_CERTIFICATE' },
    ],
    owns: [{ path: 'properties.frontendIPConfigurations[].properties.privateIPAddress', type: 'ip' }],
    refs: [
      { path: 'properties.frontendIPConfigurations[].properties.publicIPAddress.id', edge: 'exposed-via', by: 'id' },
      { path: `properties.gatewayIPConfigurations[].${SUBNET}`, edge: 'in-subnet', by: 'id' },
      { path: 'properties.backendAddressPools[].properties.backendAddresses[].ipAddress', edge: 'routes-to', by: 'ip' },
      { path: 'properties.backendAddressPools[].properties.backendAddresses[].fqdn', edge: 'routes-to', by: 'host' },
      { path: 'properties.sslCertificates[].properties.keyVaultSecretId', edge: 'reads-secret-from', by: 'url-host' },
      { path: 'properties.firewallPolicy.id', edge: 'protected-by', by: 'id' },
    ],
  },
  'microsoft.network/applicationgatewaywebapplicationfirewallpolicies': {
    kind: 'firewall',
    attrs: [
      { path: 'properties.policySettings.mode', as: 'mode', class: 'safe' },
      { path: 'properties.policySettings.state', as: 'state', class: 'safe' },
      { path: 'properties.managedRules.managedRuleSets[].ruleSetType', as: 'ruleSet', class: 'safe' },
      { path: 'properties.managedRules.managedRuleSets[].ruleSetVersion', as: 'ruleSetVersion', class: 'safe' },
    ],
  },
  'microsoft.network/publicipaddresses': {
    kind: 'public-ip',
    attrs: [
      { path: 'sku.name', as: 'sku', class: 'safe' },
      { path: 'properties.publicIPAllocationMethod', as: 'allocation', class: 'safe' },
    ],
    owns: [
      { path: 'properties.ipAddress', type: 'ip' },
      { path: 'properties.dnsSettings.fqdn', type: 'host' },
    ],
  },
  'microsoft.network/loadbalancers': {
    kind: 'load-balancer',
    attrs: [
      { path: 'sku.name', as: 'sku', class: 'safe' },
      { path: 'properties.loadBalancingRules[].properties.frontendPort', as: 'frontendPort', class: 'safe' },
      { path: 'properties.probes[].properties.protocol', as: 'probeProtocol', class: 'safe' },
      { path: 'properties.probes[].properties.port', as: 'probePort', class: 'safe' },
    ],
    owns: [{ path: 'properties.frontendIPConfigurations[].properties.privateIPAddress', type: 'ip' }],
    refs: [
      { path: `properties.frontendIPConfigurations[].${SUBNET}`, edge: 'in-subnet', by: 'id' },
      { path: 'properties.frontendIPConfigurations[].properties.publicIPAddress.id', edge: 'exposed-via', by: 'id' },
    ],
  },
  'microsoft.network/azurefirewalls': {
    kind: 'firewall',
    attrs: [
      { path: 'properties.sku.tier', as: 'tier', class: 'safe' },
      { path: 'properties.threatIntelMode', as: 'threatIntel', class: 'safe' },
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
    ],
    owns: [
      { path: 'properties.ipConfigurations[].properties.privateIPAddress', type: 'ip' },
      // A firewall in a Virtual WAN hub has no ipConfigurations; its addresses are here.
      { path: 'properties.hubIPAddresses.privateIPAddress', type: 'ip' },
    ],
    refs: [
      { path: 'properties.ipConfigurations[].properties.publicIPAddress.id', edge: 'exposed-via', by: 'id' },
      { path: `properties.ipConfigurations[].${SUBNET}`, edge: 'in-subnet', by: 'id' },
      { path: 'properties.firewallPolicy.id', edge: 'governed-by', by: 'id' },
      { path: 'properties.virtualHub.id', edge: 'part-of', by: 'id' },
    ],
  },
  'microsoft.network/firewallpolicies': {
    kind: 'firewall',
    attrs: [
      { path: 'properties.threatIntelMode', as: 'threatIntel', class: 'safe' },
      { path: 'properties.dnsSettings.enableProxy', as: 'dnsProxy', class: 'safe' },
    ],
  },
  'microsoft.network/trafficmanagerprofiles': {
    kind: 'traffic-manager',
    attrs: [
      { path: 'properties.profileStatus', as: 'status', class: 'safe' },
      { path: 'properties.trafficRoutingMethod', as: 'routing', class: 'safe' },
      { path: 'properties.monitorConfig.protocol', as: 'monitorProtocol', class: 'safe' },
      { path: 'properties.monitorConfig.port', as: 'monitorPort', class: 'safe' },
      { path: 'properties.monitorConfig.path', as: 'monitorPath', class: 'path' },
      { path: 'properties.monitorConfig.profileMonitorStatus', as: 'monitorStatus', class: 'safe' },
      { path: 'properties.endpoints[].properties.endpointMonitorStatus', as: 'endpointStatus', class: 'safe' },
    ],
    owns: [{ path: 'properties.dnsConfig.fqdn', type: 'host' }],
    refs: [
      { path: 'properties.endpoints[].properties.targetResourceId', edge: 'routes-to', by: 'id' },
      { path: 'properties.endpoints[].properties.target', edge: 'routes-to', by: 'host' },
    ],
  },
  'microsoft.network/virtualnetworks': {
    kind: 'network',
    owns: [{ path: 'properties.addressSpace.addressPrefixes[]', type: 'cidr' }],
    refs: [
      { path: 'properties.dhcpOptions.dnsServers[]', edge: 'resolves-via', by: 'ip' },
      { path: 'properties.virtualNetworkPeerings[].properties.remoteVirtualNetwork.id', edge: 'peered-with', by: 'id' },
    ],
  },
  // Not a top-level resource: expanded from each virtual network's properties.subnets.
  'microsoft.network/virtualnetworks/subnets': {
    kind: 'network',
    attrs: [{ path: 'properties.delegations[].properties.serviceName', as: 'delegatedTo', class: 'safe' }],
    owns: [
      { path: 'properties.addressPrefix', type: 'cidr' },
      { path: 'properties.addressPrefixes[]', type: 'cidr' },
    ],
    refs: [
      { path: 'properties.networkSecurityGroup.id', edge: 'protected-by', by: 'id' },
      { path: 'properties.routeTable.id', edge: 'routed-by', by: 'id' },
    ],
  },
  'microsoft.network/networksecuritygroups': {
    kind: 'network',
    attrs: [
      { path: 'properties.securityRules[].properties.direction', as: 'ruleDirection', class: 'safe' },
      { path: 'properties.securityRules[].properties.access', as: 'ruleAccess', class: 'safe' },
      { path: 'properties.securityRules[].properties.destinationPortRange', as: 'rulePort', class: 'safe' },
      { path: 'properties.securityRules[].properties.sourceAddressPrefix', as: 'ruleSource', class: 'address' },
    ],
  },
  'microsoft.network/routetables': {
    kind: 'network',
    attrs: [
      { path: 'properties.routes[].properties.addressPrefix', as: 'routePrefix', class: 'address' },
      { path: 'properties.routes[].properties.nextHopType', as: 'nextHopType', class: 'safe' },
    ],
    refs: [{ path: 'properties.routes[].properties.nextHopIpAddress', edge: 'next-hop', by: 'ip' }],
  },
  'microsoft.network/networkinterfaces': {
    kind: 'network',
    owns: [{ path: 'properties.ipConfigurations[].properties.privateIPAddress', type: 'ip' }],
    refs: [
      { path: `properties.ipConfigurations[].${SUBNET}`, edge: 'in-subnet', by: 'id' },
      { path: 'properties.networkSecurityGroup.id', edge: 'protected-by', by: 'id' },
    ],
  },
  'microsoft.network/privateendpoints': {
    kind: 'network',
    attrs: [
      { path: 'properties.privateLinkServiceConnections[].properties.groupIds[]', as: 'subresource', class: 'safe' },
      { path: 'properties.privateLinkServiceConnections[].properties.privateLinkServiceConnectionState.status', as: 'connection', class: 'safe' },
    ],
    owns: [
      { path: 'properties.customDnsConfigs[].ipAddresses[]', type: 'ip' },
      { path: 'properties.customDnsConfigs[].fqdn', type: 'host' },
    ],
    refs: [
      { path: 'properties.privateLinkServiceConnections[].properties.privateLinkServiceId', edge: 'private-link-to', by: 'id' },
      { path: SUBNET, edge: 'in-subnet', by: 'id' },
    ],
  },
  // Virtual WAN: the WAN, its hubs, and what sits in a hub (point-to-site VPN, a secured hub's
  // firewall). Each part points at its hub, so the hub collects its gateways.
  'microsoft.network/virtualwans': {
    kind: 'network',
    attrs: [
      { path: 'properties.type', as: 'wanType', class: 'safe' },
      { path: 'properties.allowBranchToBranchTraffic', as: 'branchToBranch', class: 'safe' },
      { path: 'properties.disableVpnEncryption', as: 'vpnEncryptionDisabled', class: 'safe' },
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
    ],
  },
  'microsoft.network/virtualhubs': {
    kind: 'network',
    attrs: [
      { path: 'properties.sku', as: 'sku', class: 'safe' },
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
      { path: 'properties.routingState', as: 'routingState', class: 'safe' },
      { path: 'properties.hubRoutingPreference', as: 'routingPreference', class: 'safe' },
      { path: 'properties.virtualRouterAsn', as: 'routerAsn', class: 'safe' },
    ],
    owns: [
      { path: 'properties.addressPrefix', type: 'cidr' },
      { path: 'properties.virtualRouterIps[]', type: 'ip' },
    ],
    refs: [
      { path: 'properties.virtualWan.id', edge: 'part-of', by: 'id' },
      { path: 'properties.virtualNetworkConnections[].properties.remoteVirtualNetwork.id', edge: 'connected-to', by: 'id' },
    ],
  },
  'microsoft.network/p2svpngateways': {
    kind: 'gateway',
    attrs: [
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
      { path: 'properties.vpnGatewayScaleUnit', as: 'scaleUnit', class: 'safe' },
      { path: 'properties.isRoutingPreferenceInternet', as: 'routingPreferenceInternet', class: 'safe' },
      { path: 'properties.vpnClientConnectionHealth.vpnClientConnectionsCount', as: 'connectedClients', class: 'safe' },
    ],
    // The address pool VPN clients get: a client's address in a log or a rule joins to it.
    owns: [{ path: 'properties.p2SConnectionConfigurations[].properties.vpnClientAddressPool.addressPrefixes[]', type: 'cidr' }],
    refs: [
      { path: 'properties.virtualHub.id', edge: 'part-of', by: 'id' },
      { path: 'properties.vpnServerConfiguration.id', edge: 'configured-by', by: 'id' },
    ],
  },
  // Protocols and sign-in types only: the tenant, audience, issuer and RADIUS addresses are left out.
  'microsoft.network/vpnserverconfigurations': {
    kind: 'network',
    attrs: [
      { path: 'properties.vpnProtocols[]', as: 'vpnProtocol', class: 'safe' },
      { path: 'properties.vpnAuthenticationTypes[]', as: 'authType', class: 'safe' },
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
    ],
  },
  // A scale set: an AKS node pool or plain VMs. The image reference and pool-name tags are left out.
  'microsoft.compute/virtualmachinescalesets': {
    kind: 'workload',
    // Labelled for what it is, not by its kind: AKS names a pool's scale set aks-<pool>-<8 digits>-vmss.
    nameLabel: (name) => (/^aks-.+-\d{8}-vmss$/i.test(name) ? 'NAME_NODE_POOL' : 'NAME_SCALE_SET'),
    attrs: [
      { path: 'sku.name', as: 'vmSize', class: 'safe' },
      { path: 'sku.capacity', as: 'instances', class: 'safe' },
      { path: 'properties.orchestrationMode', as: 'orchestration', class: 'safe' },
      { path: 'properties.upgradePolicy.mode', as: 'upgradePolicy', class: 'safe' },
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
      { path: 'properties.virtualMachineProfile.storageProfile.osDisk.osType', as: 'os', class: 'safe' },
    ],
    refs: [
      { path: `properties.virtualMachineProfile.networkProfile.networkInterfaceConfigurations[].properties.ipConfigurations[].${SUBNET}`, edge: 'in-subnet', by: 'id' },
      // Backend pools are children of the load balancer; the edge goes to the load balancer.
      { path: 'properties.virtualMachineProfile.networkProfile.networkInterfaceConfigurations[].properties.ipConfigurations[].properties.loadBalancerBackendAddressPools[].id', edge: 'member-of', by: 'id', resource: true },
      { path: 'identity.userAssignedIdentities{}', edge: 'runs-as', by: 'id' },
    ],
  },
  'microsoft.network/privatednszones': {
    kind: 'dns',
    nameClass: 'vendor-zone-or-internal',
    attrs: [{ path: 'properties.numberOfRecordSets', as: 'recordSets', class: 'safe' }],
  },
  'microsoft.containerservice/managedclusters': {
    kind: 'cluster',
    attrs: [
      { path: 'properties.kubernetesVersion', as: 'version', class: 'safe' },
      { path: 'properties.powerState.code', as: 'power', class: 'safe' },
      { path: 'properties.provisioningState', as: 'provisioning', class: 'safe' },
      { path: 'properties.apiServerAccessProfile.enablePrivateCluster', as: 'privateCluster', class: 'safe' },
      { path: 'properties.agentPoolProfiles[].count', as: 'nodeCount', class: 'safe' },
      { path: 'properties.agentPoolProfiles[].maxCount', as: 'nodeMax', class: 'safe' },
      { path: 'properties.networkProfile.networkPlugin', as: 'networkPlugin', class: 'safe' },
      { path: 'properties.nodeResourceGroup', as: 'nodeResourceGroup', class: 'internal-name' },
    ],
    owns: [
      { path: 'properties.privateFQDN', type: 'host' },
      { path: 'properties.fqdn', type: 'host' },
    ],
    refs: [
      { path: 'properties.agentPoolProfiles[].vnetSubnetID', edge: 'in-subnet', by: 'id' },
      // The kubelet identity pulls images and reads what node-level add-ons need.
      { path: 'properties.identityProfile.kubeletidentity.resourceId', edge: 'runs-as', by: 'id' },
    ],
    // The node resource group holds what AKS creates for the cluster: its load balancers, disks, NICs.
    groupRefs: [{ path: 'properties.nodeResourceGroup', edge: 'manages' }],
  },
  'microsoft.keyvault/vaults': {
    kind: 'secret-store',
    attrs: [
      { path: 'properties.enableRbacAuthorization', as: 'rbac', class: 'safe' },
      { path: 'properties.publicNetworkAccess', as: 'publicAccess', class: 'safe' },
    ],
    owns: [{ path: 'properties.vaultUri', type: 'url-host' }],
  },
  'microsoft.storage/storageaccounts': {
    kind: 'storage',
    attrs: [
      { path: 'sku.name', as: 'sku', class: 'safe' },
      { path: 'kind', as: 'accountKind', class: 'safe' },
      { path: 'properties.publicNetworkAccess', as: 'publicAccess', class: 'safe' },
    ],
    owns: [
      { path: 'properties.primaryEndpoints.blob', type: 'url-host' },
      { path: 'properties.primaryEndpoints.file', type: 'url-host' },
      { path: 'properties.primaryEndpoints.web', type: 'url-host' },
    ],
  },
  'microsoft.dbforpostgresql/flexibleservers': {
    kind: 'database',
    attrs: [
      { path: 'sku.name', as: 'sku', class: 'safe' },
      { path: 'properties.version', as: 'version', class: 'safe' },
      { path: 'properties.state', as: 'state', class: 'safe' },
      { path: 'properties.highAvailability.mode', as: 'ha', class: 'safe' },
      { path: 'properties.network.publicNetworkAccess', as: 'publicAccess', class: 'safe' },
    ],
    owns: [{ path: 'properties.fullyQualifiedDomainName', type: 'host' }],
    refs: [
      { path: 'properties.network.delegatedSubnetResourceId', edge: 'in-subnet', by: 'id' },
      { path: 'properties.network.privateDnsZoneArmResourceId', edge: 'resolves-via', by: 'id' },
    ],
  },
  'microsoft.managedidentity/userassignedidentities': {
    kind: 'identity',
    attrs: [
      { path: 'properties.clientId', as: 'clientId', class: 'identifier' },
      { path: 'properties.principalId', as: 'principalId', class: 'identifier' },
    ],
    // Kubernetes workload identity and the CSI secrets driver name an identity by client ID.
    owns: [{ path: 'properties.clientId', type: 'ident' }],
  },
  'microsoft.operationalinsights/workspaces': {
    kind: 'log-sink',
    attrs: [
      { path: 'properties.retentionInDays', as: 'retentionDays', class: 'safe' },
      { path: 'properties.customerId', as: 'workspaceId', class: 'identifier' },
    ],
  },
  'microsoft.containerinstance/containergroups': {
    kind: 'workload',
    attrs: [
      { path: 'properties.instanceView.state', as: 'state', class: 'safe' },
      { path: 'properties.osType', as: 'os', class: 'safe' },
    ],
    owns: [{ path: 'properties.ipAddress.ip', type: 'ip' }],
    refs: [{ path: 'properties.subnetIds[].id', edge: 'in-subnet', by: 'id' }],
  },
};

// Children that become an edge between existing nodes rather than a node of their own.
export const AZURE_LINK_TYPES = {
  'microsoft.network/privatednszones/virtualnetworklinks': {
    parentSegment: '/virtualnetworklinks/',
    edge: 'linked-to',
    targetPath: 'properties.virtualNetwork.id',
  },
};

// Privatelink and other Microsoft-owned zone names: readable, not identifying.
export const VENDOR_ZONE = /^privatelink\.[a-z0-9.-]*\.(azure\.(com|net)|windows\.net|azmk8s\.io|azurecr\.io|azure-api\.net|azurewebsites\.net)$/i;

// Host suffixes that tell the kind of an out-of-scope resource referenced by host name.
export const HOST_KIND_SUFFIXES = [
  [/\.vault\.azure\.net$/i, 'secret-store'],
  [/\.(blob|file|queue|table|web|dfs)\.core\.windows\.net$/i, 'storage'],
  [/\.postgres\.database\.azure\.com$/i, 'database'],
  [/\.database\.windows\.net$/i, 'database'],
  [/\.azurecr\.io$/i, 'storage'],
];
