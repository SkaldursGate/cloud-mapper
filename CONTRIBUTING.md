# Contributing

Issues and pull requests are welcome.

- **Run both suites:** `npm test` from the repository root, on Node.js 22 or later.
- **Never commit real data.** Fixtures are invented: zeroed subscription IDs, `*-demo-*` names,
  documentation-range IP addresses (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24).
- **scrub has two copies.** `ops-tools/packages/scrub/src/` is the source; change it there, then
  copy it unchanged to `cloud-mapper/src/scrub/`. Both test suites fail if the copies differ.
- **The test vectors are not hand-edited.** `test/vectors/` in both copies comes from the
  reference implementation of the token format; a change to the format needs new vectors.
- **Default deny.** cloud-mapper shows a resource field only when a type spec classifies it, and
  errors carry labels and counts, never values. Keep it that way in new code.
- **Describe commands in `tool.json`.** Each tool's manifest must match its command line; the
  tests check it ([`ops-tools/CONTRACT.md`](ops-tools/CONTRACT.md)).

By contributing you agree that your contribution is licensed under the Apache License 2.0.
