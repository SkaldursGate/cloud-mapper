# ops-tools-mcp

One stdio MCP server for the read-only ops-tools. Whoever starts it decides which tools exist and
what they may reach. The agent only fills in arguments.

| Tool | Wraps | Needs | Output |
| --- | --- | --- | --- |
| `json_assert` | json-assert | `--root` | value-free |
| `evidence_verify` | evidence-pack verify | `--root` | value-free |
| `log_group` | log-slice group | `--root`, `--allow-real-values`, scrub | real, text form |
| `kube_slim` | kube-slim | `--root`, `--allow-real-values`, scrub | real, YAML |
| `json_shape` | json-shape | `--root`, `--allow-real-values`, scrub | real, text form |
| `log_query` | log-slice query | `--workspace`, `--allow-real-values`, scrub | real, text form |
| `net_probe` | net-probe | `--allow-hosts`, `--allow-real-values`, scrub | real, JSON |

Left out on purpose: page-watch (writes state and fetches any URL) and evidence-pack create
(writes files). They stay pipeline steps.

## Guards

- **No tool by default.** `--tools` names each one.
- **Real values need an explicit opt-in.** An MCP client hands tool results to the model as they
  are, so a tool whose output carries names, addresses or log text would reach the model in clear. Without
  `--allow-real-values` the server refuses to start with such a tool, and even with it, only
  together with `--dictionary` and `--token`: real-value tools never run untokenized.
  The assistant only names tools, so the server checking its own start-up flags is what enforces this.
- **Tokenizing with scrub.** With `--dictionary` and `--token` (a cloud-mapper scan's
  `dictionary.json` and `token.json`), real-value output is tokenized like the map: dictionary
  values first, then values found by shape (emails, IPs, GUIDs, hosts, …; `--allow-patterns`
  keeps some readable). Output with anything left over is withheld; the agent gets counts, not
  values. `--mapping` (a scan's `mapping.json`) is read at start and extended, for `scrub restore`.
- **Tokens work as arguments.** Known tokens are put back into arguments before a tool runs, so an
  agent can probe `https://[HOST_ab12cd34]/` from the map or an earlier result; the host allowlist
  judges the real host. Detection finds shapes, not names, so the `--allow-real-values` gate stays.
- **Files:** paths are relative to `--root` and resolved through symbolic links; anything that
  ends up outside the root, or is larger than 50 MB, is refused. The file tools are how an agent
  reads a big file a pipeline step wrote, without the whole file entering its context.
- **Hosts:** net_probe reaches only `--allow-hosts` entries: `host.example`, `*.example`
  (subdomains only), an IPv4 address, or an IPv4 CIDR. Names are matched as given, so an allowed
  name resolves wherever its DNS points. The DNS server and extra CA certificates are set at
  start-up; the agent cannot choose a DNS server or connect to an address other than the one DNS
  returns.
- **log_query** runs only against the one `--workspace` given at start-up. It can read any table
  in it, so give the server an identity with access to only what the agent should see.
- **Arguments** are validated against each tool's input schema (unknown fields refused). Errors
  carry no values.

## Running it

Any MCP client that starts stdio servers can run it.

In Claude Code, with a cloud-mapper scan's files (`scrub new-token` makes a run key if there is
no scan; the dictionary can then be `{}`, leaving the detectors):

```sh
claude mcp add ops-tools -- node /path/to/ops-tools/packages/mcp/bin/ops-tools-mcp.js \
  --tools log_group,kube_slim,json_shape,json_assert --root ./runs --allow-real-values \
  --dictionary ./scan/dictionary.json --token ./scan/token.json --mapping ./scan/mapping.json
```

In a client configured by JSON (Claude Desktop, Cursor and others), use the same command and
arguments:

```json
{
  "mcpServers": {
    "ops-tools": {
      "command": "node",
      "args": ["/path/to/ops-tools/packages/mcp/bin/ops-tools-mcp.js", "--tools", "kube_slim,json_shape,json_assert",
               "--root", "/path/to/runs", "--allow-real-values",
               "--dictionary", "/path/to/scan/dictionary.json", "--token", "/path/to/scan/token.json",
               "--mapping", "/path/to/scan/mapping.json"]
    }
  }
}
```

For extra isolation, start it under Node's `--permission` flag, granting reads to the ops-tools
folder and `--root`, and writes to the scan folder when `--mapping` is extended.

log_query needs network access and a credential (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
`AZURE_CLIENT_SECRET` in `env`). The Azure CLI fallback spawns `az`, which `--permission` blocks
unless child processes are allowed; prefer the environment variables.

`--log-fixture <file>` makes log_query read a saved query response instead of calling Azure, for
trying it offline. `ops-tools-mcp --help` lists every flag.
