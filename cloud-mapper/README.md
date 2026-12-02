# cloud-mapper

A read-only mapper that scans an Azure and AKS environment into a resource graph (resources,
request paths and how they relate) and tokenizes everything sensitive, so you can hand the map to
an AI assistant without handing over your names, addresses or identifiers.

Start with the repository's [getting started guide](../docs/getting-started.md). This page is the
reference. `tool.json` describes every command, its outputs and how sensitive each one is, in the
shared manifest format of [`ops-tools`](../ops-tools/CONTRACT.md).

## What it does

- **Azure:** reads Resource Graph (paged, scoped per subscription or resource group) with data
  specs for 26 resource types, Virtual WAN, hubs, point-to-site VPN and scale sets among them,
  plus private DNS zone links. Anything else is counted and left out.
- **Kubernetes:** reads `kubectl get`, never Secrets or ConfigMaps: Services, Ingresses,
  Deployments, StatefulSets, DaemonSets, PVCs, ServiceAccounts, and the `ExternalSecret`,
  `SecretStore`, `ClusterSecretStore` and `SecretProviderClass` custom resources. Pods, Endpoints
  and Warning events become counts and reasons on their owners; messages are never kept.
- **Relations:** declared ARM references, the AKS node resource group, private DNS zone links,
  joins by IP, subnet range and host name, Service selectors, Ingress backends, and cross-layer
  joins: a LoadBalancer Service to the Azure load balancer by IP, a SecretStore or CSI class to the
  Key Vault by host, a ServiceAccount to the managed identity by client ID.
- **A planner view for an assistant:** request paths from where traffic enters, every dependency
  chain on them (secrets, identities, volumes, registries) and one hop around them, with counts of
  what was left out. The assistant can ask for more with `EXPAND node=<key> depth=<n>` lines.
- **Recent changes:** Azure Resource Graph `resourcechanges` (property level, kept 14 days by Azure,
  no setup) and Kubernetes rollouts, joined to the graph in one timeline.
- **Snapshots and diff:** every `scan --out` folder is a snapshot; `diff` compares two, beyond
  Azure's 14 days.
- **A map for people:** `render` draws one self-contained HTML page, a JSON document or Mermaid;
  `watch` serves the page on 127.0.0.1 and redraws it as an assistant's `MARK` findings arrive.
- **Redaction that fails closed:** a strict policy, a dictionary of every name the scan found, and a
  leak guard that refuses to print output with a sensitive value left in it.

Not built yet: Helm, managed-identity sign-in through the instance metadata service, and providers
other than Azure.

## Usage

```sh
cloud-mapper scan    --env env.json [--since 6h] [--out dir] [--view paths|all] [--tokenize self|relay]
cloud-mapper view    --from dir [--requests answer.txt|-] [--view paths|all] [--tokenize self|relay]
cloud-mapper changes --from dir [--tokenize self|relay]
cloud-mapper mark    --from dir --requests answer.txt|- [--step label] [--now iso] [--tokenize self|relay]
cloud-mapper render  --from dir [--against dir] [--format html|json|mermaid] [--tokenize self|relay]
cloud-mapper watch   --from dir [--against dir] [--port n] [--tokenize self|relay]
cloud-mapper diff    --from dir --against dir [--format text|json] [--tokenize self|relay]
```

- `--view paths` (default): only the request paths, their dependencies and one hop around them;
  each shown node says how many of its edges lead out of view. `--view all` prints the whole graph.
  Paths start where traffic enters (a public IP, Traffic Manager, a declared CDN), never at a
  ClusterIP Service. A graph with no request flow at all is always shown whole.
- `--since 6h` (30m to 14d) adds a "Recent changes" section, newest first. A property's old and new
  values appear only when the resource type's spec classifies it (and are tokenized by its class);
  otherwise it says `changed`. Who made a change is tokenized, except the platform actor `System`.
  Image tags are shown only when they are plain versions (`9.1.0`, `1.29.3-alpine`). URL paths are
  shown with each segment that is not a common path word tokenized on its own.
- `view` re-renders a saved scan and adds what the `EXPAND` lines in `--requests` ask for (depth 1
  to 3), after a base view that stays byte-identical. Tokens in the requests are read back through
  `mapping.json`. A request that matches no node is counted, not echoed.
- `changes` prints a saved scan's changes as JSON: `{ environment, since, changes: [{ at, atBound?,
  node, target?, source, changeType, actor?, client?, fields }] }`.
- `mark` reads lines like `MARK node=<key> state=broken reason="..."` or
  `MARK edge=<from>-><to> state=suspect` (states: broken, suspect, ok, checked) from an assistant's
  answer and appends them to `<dir>/marks.jsonl`. A line that names nothing is counted, never
  echoed. Reasons are capped at 300 characters.
- `render` and `watch` draw request paths left to right with dependencies beside them:
  out-of-scope resources as dashed boxes, guessed links as dashed lines, unmatched references as
  dotted lines to a `?`. The page loads nothing from the network and writes every value as text,
  never markup.
- `watch` listens on 127.0.0.1 only; every request needs the token in the printed URL and a Host
  header naming the server itself.
- `diff --from <newer> --against <earlier>` tokenizes with the newer scan's run key, over both
  scans' dictionaries, so a removed resource's name is hidden too.

### Tokenizing

- `--tokenize self` (default): output is already tokenized and safe to hand to an assistant as is.
  `<out>/mapping.json` maps tokens back and `<out>/token.json` keeps the run key, so later `view`,
  `changes` and `mark` calls use the same tokens. Both stay on your machine.
- `--tokenize relay`: output has **real values**, for a separate redaction step to tokenize using
  `<out>/dictionary.json` (for example `scrub` from ops-tools, so map and log tokens come from one
  place). Never send this output anywhere as is.
- The dictionary covers the whole graph and its changes, not just the view, so logs about any
  resource can be redacted with the same tokens.

To turn an assistant's tokenized answer back into real names on your machine, use `scrub restore`
with the scan's `mapping.json` (see the getting started guide).

Offline: `--fixture` reads Resource Graph rows from a file, `--k8s-fixture` a `kubectl get -o json`
List, `--changes-fixture` resourcechanges rows. With any of them nothing live is read; `--now`
fixes the end of the change window for replays.

Exit codes: 0 ok, 2 usage, 3 refused because the leak guard found an untokenized value, 1 other.

## Credentials

Credentials come from the host, with Azure Identity's variable names and order:

1. `AZURE_CLIENT_SECRET`: a client secret.
2. `AZURE_CLIENT_CERTIFICATE_PATH`: a PEM file with the certificate and its RSA private key
   (`AZURE_CLIENT_CERTIFICATE_PASSWORD` if the key is encrypted). The tool signs a ten-minute
   client assertion with it, so nothing secret crosses the network. A `.pfx` is not read:
   `openssl pkcs12 -in cert.pfx -nodes -out cert.pem`.
3. `AZURE_FEDERATED_TOKEN_FILE`: AKS workload identity, when the tool runs in the cluster.
4. Otherwise the Azure CLI's current login (`az login`).

Each of the first three also needs `AZURE_TENANT_ID` and `AZURE_CLIENT_ID`. Azure needs the Reader
role, which also covers `resourcechanges`.

For Kubernetes, kubectl with the env file's `kubernetes.kubeconfig` (resolved against the env
file's folder; without it, `KUBECONFIG` or kubectl's default) and `kubernetes.context`. With
`CLOUD_MAPPER_KUBE_TOKEN` set (a read-only ServiceAccount's bearer token), that context is copied
into a private temporary kubeconfig whose user is the token; the token never appears on kubectl's
command line, and the copy is removed when the scan ends. The tool stores no credential.

The Kubernetes identity needs `get`/`list` on the types above (plus ReplicaSets, Pods, Endpoints,
Events and Nodes). A custom resource it cannot read is skipped with a warning, and so are
cluster-scoped types an identity bound only in its namespaces may not read.
`node tools/gen-k8s-reader.mjs` prints the matching read-only RBAC (`--namespaced-only` leaves the
cluster-wide grant out); [`docs/setup/`](docs/setup/) has a ready-made manifest and a script that
builds a kubeconfig for it.

To give a Reader service principal a certificate (in your own tenant):

```sh
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 365 -subj "/CN=cloud-mapper-<env>"
az ad app credential reset --id <app id> --cert "@cert.pem" --append
```

Then combine `cert.pem` and `key.pem` into one file for `AZURE_CLIENT_CERTIFICATE_PATH`, readable
only by you, and remove the separate key.

## The env file

An env file holds the scope and what a scan cannot see:

```json
{
  "name": "test",
  "policy": "strict",
  "azure": { "scopes": [{ "subscription": "<id>" }, { "subscription": "<central id>", "resourceGroups": ["<dns rg>"] }] },
  "kubernetes": { "cluster": "<AKS resource name>", "context": "<kube context>", "namespaces": ["<ns>"], "kubeconfig": "<optional: kube/test.kubeconfig>" },
  "externals": [{ "name": "Cloudflare", "vendor": true, "targets": ["<traffic manager fqdn>"] }],
  "annotations": { "<resource name>": ["TLS ends here; the backend leg is HTTP on 8443"] },
  "view": { "entrypoints": ["<node key>"] },
  "readableNames": ["<a public product name used as a namespace>"]
}
```

- `externals`: things outside the scan (a CDN, a vendor). `targets` are resource names or host
  names the scan found (a URL works too: its host is used); a target that matches nothing gives a
  warning with its position, never its value.
- `annotations`: notes a person adds to a resource, shown on the map.
- `readableNames` (optional): names you have decided identify nothing, such as a public product's
  name used as a namespace. They stay readable as a whole name; a longer name holding one is still
  hidden. Ordinary infrastructure words (`database`, `vlan`, `ingress` and the like,
  `COMMON_WORDS` in `src/output/dictionary.js`) are left readable without being listed.
- `view.entrypoints` (optional): by default a request path starts at every node with request flow
  out and none in.

`node tools/preflight.mjs <env file> --name <environment name>` checks an env file and your
sign-ins with yes/no answers before a live scan: the right environment, no placeholders left, a
subscription your login can see, and an explicit Kubernetes context and namespaces.

Env files hold real identifiers: keep them out of version control (`*.local.json` is ignored).

## Layout

| Path | What |
| --- | --- |
| `src/cli.js`, `bin/` | The command line |
| `tool.json` | Machine-readable description of the commands, outputs, sensitivity and exit codes |
| `src/scan.js` | One scan: collect, normalize, join, overlay, render, guard |
| `src/changes.js` | The provider-neutral change entry and its time window |
| `src/graph/` | The local graph and the kind vocabulary |
| `src/collectors/azure/` | Resource Graph client, credentials, type specs (`types.js`), normalization, changes |
| `src/collectors/kubernetes/` | kubectl reader, type specs, normalization with selector and name joins, rollouts |
| `src/rules/joins.js` | Provider-neutral joins by IP, subnet range and host |
| `src/overlays.js` | Declared externals and annotations |
| `src/classify/` | Policy loading |
| `src/output/` | Dictionary, view selection (paths, `EXPAND`), planner view, `MARK` lines, the render document |
| `src/render/` | The self-contained map page, its HTML builder, and the `watch` server |
| `src/scrub/` | Redaction: a copy of `ops-tools/packages/scrub/src`, kept byte-identical ([README](src/scrub/README.md)) |
| `policies/` | Redaction presets |
| `docs/setup/` | A read-only Kubernetes role and a script that builds a kubeconfig for it |
| `test/` | `node:test` suites and invented fixtures; `scrub/` holds scrub's tests and vectors |
| `tools/` | `check-scrub-copy.mjs`: compares `src/scrub` with ops-tools; `gen-k8s-reader.mjs`: the read-only RBAC; `preflight.mjs`: checks an env file before a live scan |

## Tests

```sh
npm test
```

All fixtures are invented: zeroed subscription IDs, `*-demo-*` names and documentation-range IP
addresses.
