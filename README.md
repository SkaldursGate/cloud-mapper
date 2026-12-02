# cloud-mapper and ops-tools

Troubleshoot Azure and AKS with an AI assistant **without handing it your names, addresses or
identifiers**.

`cloud-mapper` scans your environment (read-only) into a map of resources, request paths and how they connect, and replaces every resource name, host, IP address and ID with a token. 
You give the tokenized map to any assistant (Claude, ChatGPT, Copilot, a local model), and turn its answer back into real names on your machine. 
`ops-tools` is a set of small, read-only command-line tools that make cluster and log output small enough, and safe enough, to hand to an assistant too, from a terminal or through MCP.

```text
[NAME_GATEWAY_1bbf5c0d]  gateway  microsoft.network/applicationgateways
  sku=WAF_v2  listenerProtocol=Https  backendPort=6969  backendProtocol=Http
  note: TLS ends here; the backend leg is HTTP on 6969
```

The same name gets the same token everywhere: in the map, in a log line you tokenize with the scan's dictionary, and in the assistant's answer. That is what lets an assistant reason across the
map and your logs while knowing none of your real values.

**Get started:** [docs/getting-started.md](docs/getting-started.md) takes you from an offline demo to your own environment in about fifteen minutes.

## What's in here

| Folder | What it is |
| --- | --- |
| [`cloud-mapper/`](cloud-mapper/README.md) | The mapper: Azure Resource Graph and `kubectl get` into one graph, a trimmed view for an assistant, recent changes, snapshots and diffs, an HTML map, and redaction that refuses to print a value it missed. |
| [`ops-tools/`](ops-tools/README.md) | `scrub` (tokenize text with a scan's dictionary, restore an answer), `kube-slim`, `log-slice`, `net-probe`, `json-shape`, `json-assert`, `page-watch`, `evidence-pack`, and an MCP server that exposes the read-only ones to an assistant. |

Both are plain Node.js (22 or later) with almost no dependencies, and both only read: no tool changes anything in Azure, 
and cloud-mapper never reads Kubernetes Secrets or ConfigMaps.

## What it protects, and what it does not

- **Protected:** every name, host, address and identifier the scan found, wherever it appears in text you tokenize with the scan's files. 
  In the map that includes names Kubernetes generates from them (`<deployment>-7f9c5d6b8-x2k4q`) and names inside longer names; in logs, 
  `scrub` matches the scan's values as whole names, which covers the pods and nodes that existed at scan time. 
  Emails, IPs, GUIDs, tokens and host names are also found by shape in text no scan knows about (`scrub --detect`).
- **Fails closed:** if a known value would be left in clear, the tools print nothing and exit 3.
- **Not protected:** anything you paste to an assistant without running it through `scrub`. A bare name the scan never saw and that has no recognisable shape cannot be found. 
  Read [the limits](docs/getting-started.md#what-to-check-before-you-paste) before you rely on it.

## Repository layout

The two folders sit side by side on purpose: `cloud-mapper/src/scrub/` is a byte-identical copy of `ops-tools/packages/scrub/src/`, and each project checks the other copy in its tests, so the map
and your logs dont drift onto different tokens.

```sh
npm run setup   # installs ops-tools one dependency
npm test        # runs both test suites
```

## License

[Apache License 2.0](LICENSE). Report security issues as described in [SECURITY.md](SECURITY.md);
everything else is welcome as an issue or pull request ([CONTRIBUTING.md](CONTRIBUTING.md)).
