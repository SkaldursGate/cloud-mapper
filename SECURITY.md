# Security

These tools exist to keep real values away from AI assistants, so a way to make them leak one is a
security issue: a value left in clear in tokenized output, a token that can be turned back into a
value without the local `mapping.json`, or a tool that writes to Azure or the cluster.

Please report it privately through GitHub: **Security → Report a vulnerability** on this
repository. Do not open a public issue, and do not include real identifiers from your own
environment in the report; invented values that reproduce it are enough.
