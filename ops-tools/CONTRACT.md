# The tool contract

Every tool in this repository behaves the same way, so a pipeline step, a person at a terminal and
an agent can all use any of them without reading the source. cloud-mapper follows the same rules.

## Behaviour

- **Read-only by default.** A command that changes something outside the machine says
  `sideEffects: "external-writes"` in its manifest and belongs after an approval gate. No tool here
  does that today. Writing local files (`writes-local-files`) is declared too.
- **One JSON document on stdout**, compact unless `--pretty`. A tool may offer `--format text` or
  YAML where that costs fewer tokens; the manifest says which format is the default.
- **Errors go to stderr, one line, with no values.** Messages name files, flags, counts, HTTP
  statuses and error codes, never the content of an input or a response. Errors from libraries
  (which may quote input) are reported by type only. `defineTool` in `@ops-tools/core` does this.
- **Exit codes:**

  | Code | Meaning |
  | --- | --- |
  | 0 | ok |
  | 1 | error (could not read, could not reach, unexpected) |
  | 2 | usage: bad or missing flags |
  | 3 | refused: output would carry something that must not leave (reserved for scrub and cloud-mapper) |
  | 4 | ran fine, and what it checked is not OK: a failed probe, a failed assertion, a change with `--fail-on-change` |

- **Credentials come from the host:** environment variables or an existing CLI login. No tool
  stores one.
- **Offline mode** where a tool calls an external service: `--fixture <file>` reads a saved
  response instead, so the tool can be tried and tested without credentials.
- **Real values are labelled.** The manifest's `values` field says whether stdout can carry real
  names, addresses or log text (`real`), only tokens (`tokenized`) or nothing from the input
  (`none`). Output marked `real` goes through a redact step before a model sees it; `redactWith`
  names the dictionary that step should use. When a flag decides (cloud-mapper's
  `--tokenize self|relay`), `values` is `{ "byFlag": "--tokenize", "cases": { "self": "tokenized",
  "relay": "real" } }`, with a level for every value the flag accepts.
- **Stdout can name its media type.** The optional `stdout.contentType` is one lower-case media
  type, or `{ "byFlag": "--format", "cases": { "html": "text/html", "json": "..." } }` with a type for
  every value the flag accepts, so a pipeline or viewer can tell what a command printed (cloud-mapper
  `render --format json` is a map document a map viewer opens).
- **Files are labelled too.** Each `files` entry has a `values` level, which can also be
  `local-only`: real values or key material that never leave the machine and are never sent to a
  model, even redacted (dictionaries, run keys, restore mappings, full graphs). `when` says in which
  case a file is used (`"--tokenize self"`). A file whose path is read from another file rather than
  given as an argument says so with `namedIn` (the flag naming that other file, which must be listed as
  `local-only` too).
- **stderr is labelled `none`.** Each command's `stderr` says so: counts, flags, codes, never
  values. A tool that cannot promise that does not belong in the catalog.
- **Remote and local effects are separate.** `sideEffects` is what a command does on the machine;
  `remoteEffects` is what it does elsewhere: `none` (then `network` is empty), `read-only`
  (queries, GETs, probes) or `writes` (only with `sideEffects: "external-writes"`, after an
  approval gate).
- **Order between commands is declared.** `requires: [{ "command": "scan", "through": "--from" }]`
  says a command needs an earlier one's output, passed through its `--from` flag. A file the
  earlier command wrote is listed with `"from": "scan"` (mode `none` if this command only names
  it), and `redactWith` must be one of the command's files.
- **A command finishes on its own**, unless its manifest says `lifetime: "until-stopped"` (a live
  viewer such as cloud-mapper `watch`, stopped with Ctrl+C or SIGTERM). Such a command is for a
  person at a terminal: it gets no run-command template, and no command may `require` it.
- **Flags say what they accept**: a `type` (`date-time` for ISO times, `duration` for `30s`, `6h`),
  an `enum`, or a `pattern` regex. `runtime` (`node`, `entry`) tells an image build what to install
  and start.

## Manifests and the catalog

Each tool has a `tool.json` next to its `package.json`, validated against
`schemas/tool.schema.json`. It lists commands, flags, stdin, stdout, files, environment variables,
exit codes, side effects, network destinations, the `values` label and how to run offline.

`npm run catalog` collects every manifest into `catalog.json`. Other repositories (cloud-mapper)
follow the same schema; `node scripts/build-catalog.mjs --with ../cloud-mapper/tool.json --out
<file>` validates theirs too and writes a combined catalog. `catalog.json` itself lists only this repository's tools. That file is what a pipeline builder
reads to find tools and wire them into its command steps. A test fails when `catalog.json` is out of
date, or when a manifest's flags differ from what the command line accepts.

## Adding a tool

1. `packages/<name>/` with `package.json` (bin named like the package), `bin/<name>.js`,
   `src/cli.js` exporting `main` built with `defineTool`, and tests under `test/`.
2. `tool.json`, then `npm run catalog`.
3. Invented fixtures only: documentation-range IPs, `*-demo-*` names, zeroed IDs.
