# Getting started

From an offline demo to troubleshooting your own environment with an assistant. Commands are run
from the repository root.

## 1. Install

You need Node.js 22 or later and git.

```sh
git clone https://github.com/HannesGutGenug/cloud-mapper.git
cd cloud-mapper
npm run setup
```

For your own environment later you also need the Azure CLI (`az login`, with the **Reader** role on
the subscriptions you scan) and, for AKS, `kubectl` with a context for the cluster.

## 2. Try it offline

The repository ships an invented environment, so you can see everything without touching Azure:

```sh
node cloud-mapper/bin/cloud-mapper.js scan --env cloud-mapper/test/fixtures/env-demo.json \
  --fixture cloud-mapper/test/fixtures/azure-demo.json \
  --k8s-fixture cloud-mapper/test/fixtures/k8s-demo.json \
  --changes-fixture cloud-mapper/test/fixtures/azure-changes-demo.json \
  --since 14d --now 2026-11-26T10:00:00Z --out demo-scan > demo-view.txt
```

- `demo-view.txt` is the **planner view**: what you would give an assistant. Every name, host and
  address is a token such as `[NAME_GATEWAY_1bbf5c0d]`.
- `demo-scan/` holds the scan's local files: the graph, `dictionary.json` (every real value),
  `mapping.json` (token to real value) and `token.json` (the run key). **These never leave your
  machine.**

Draw the map for yourself:

```sh
node cloud-mapper/bin/cloud-mapper.js render --from demo-scan --format html > demo-map.html
```

`demo-map.html` is one self-contained page; it loads nothing from the network.

## 3. Ask an assistant

1. Paste `demo-view.txt` into your assistant with your question, for example *"Users get 502s
   from the login page. What in this map could cause it?"* Tell it it may ask for more with
   `EXPAND node=<token> depth=<1-3>` lines, and mark what it finds with
   `MARK node=<token> state=broken|suspect|ok|checked reason="..."` lines.
2. Save its answer to `answer.txt`.
3. If it asked for more, re-render the view with the extra parts and paste that back:

   ```sh
   node cloud-mapper/bin/cloud-mapper.js view --from demo-scan --requests answer.txt > demo-view-2.txt
   ```

4. Record its findings on the map and read the answer with real names, locally:

   ```sh
   node cloud-mapper/bin/cloud-mapper.js mark --from demo-scan --requests answer.txt
   node cloud-mapper/bin/cloud-mapper.js render --from demo-scan --format html > demo-map.html
   node ops-tools/packages/scrub/bin/scrub.js restore --mapping demo-scan/mapping.json --input answer.txt
   ```

`watch` serves the map on 127.0.0.1 and redraws it as new marks arrive, which is handy during a
longer session:

```sh
node cloud-mapper/bin/cloud-mapper.js watch --from demo-scan
```

## 4. Bring your logs along

Logs and command output need the same tokens as the map. `scrub` uses the scan's own files for
that, and `--detect` also catches emails, IPs, GUIDs, tokens and host names by their shape:

```sh
kubectl logs deploy/<name> -n <namespace> --since=1h \
  | node ops-tools/packages/log-slice/bin/log-slice.js group --format text \
  | node ops-tools/packages/scrub/bin/scrub.js --token demo-scan/token.json \
      --dictionary demo-scan/dictionary.json --detect --mapping demo-scan/mapping.json
```

`log-slice group` first folds hundreds of similar lines into a few patterns with counts. In the
result a gateway has the same token in the log as in the map, so the assistant can connect the
two. Tokenize logs soon after the scan: a pod created after it has a name the scan never saw, and
in logs `scrub` matches the scan's names as whole names only. `--mapping` adds the new tokens to `mapping.json`, so
`scrub restore` can read them back later.

Two more tools worth knowing:

```sh
kubectl get pods -n <namespace> -o json | node ops-tools/packages/kube-slim/bin/kube-slim.js --stats
node ops-tools/packages/net-probe/bin/net-probe.js https://<host>/ --pretty
```

`kube-slim` strips kubectl's noise and replaces Secret values by their length; `net-probe` checks DNS,
TCP, TLS and HTTP in order and says which step failed. Their output contains real values: run it
through `scrub` before you paste it.

## 5. Scan your own environment

Create an env file **outside the repository** (or name it `*.local.json`, which git ignores):

```json
{
  "name": "test",
  "policy": "strict",
  "azure": { "scopes": [{ "subscription": "<subscription id>" }] },
  "kubernetes": { "cluster": "<AKS resource name>", "context": "<kube context>", "namespaces": ["<namespace>"] }
}
```

Check it, then scan:

```sh
node cloud-mapper/tools/preflight.mjs ../envs/test.json --name test
node cloud-mapper/bin/cloud-mapper.js scan --env ../envs/test.json --since 6h --out ../scans/test > view.txt
```

- Leave out `kubernetes` to map Azure only.
- For a read-only Kubernetes identity instead of your own, see
  [`cloud-mapper/docs/setup/`](../cloud-mapper/docs/setup/) and `node cloud-mapper/tools/gen-k8s-reader.mjs`.
- Sign-in with a service principal or certificate, annotations, declared externals (a CDN in
  front of you) and `readableNames` are in the [cloud-mapper reference](../cloud-mapper/README.md).
- Keep scan folders outside the repository too: they hold your real values.

Then repeat steps 3 and 4 with `view.txt` and your scan folder.

## 6. Use it from an assistant directly (MCP)

`ops-tools-mcp` lets an assistant call the read-only tools itself, with every result tokenized with
your scan's files before the assistant sees it. In Claude Code:

```sh
claude mcp add ops-tools -- node /path/to/repo/ops-tools/packages/mcp/bin/ops-tools-mcp.js \
  --tools log_group,kube_slim,json_shape,json_assert --root ./runs --allow-real-values \
  --dictionary ./scans/test/dictionary.json --token ./scans/test/token.json --mapping ./scans/test/mapping.json
```

No tool is enabled unless `--tools` names it, a tool whose output carries real values needs
`--allow-real-values` **and** the scan's files, and output with anything left over is withheld.
Other MCP clients and every flag: [`ops-tools/packages/mcp/README.md`](../ops-tools/packages/mcp/README.md).

## What to check before you paste

- **Only text that went through `cloud-mapper` or `scrub` is protected.** Anything you paste
  directly (a screenshot, a copied error, your own description) is not.
- **A name the scan never saw** and that has no recognisable shape (a customer name in a log
  message, a free-form ID, a pod created after the scan) is not found. Scan the scope your logs
  talk about, scan again after a rollout, and read what you paste once.
- **Ordinary words stay readable** on purpose (`database`, `ingress`, `vlan`; and anything you list
  in `readableNames`): they identify nothing and help the assistant reason.
- **The scan folder is the key to everything.** `dictionary.json` and `mapping.json` hold your real
  values. Keep them local, and delete old scan folders when you are done.
- **The tools refuse rather than leak:** exit code 3 with nothing printed means a known value would
  have been left in clear.
