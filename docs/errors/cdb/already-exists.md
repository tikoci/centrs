# `cdb/already-exists`

`devices add`, or `devices set --user`, refused: a saved device with that
target and user already exists. Nothing was written.

## Emitted by

`devices add` and `devices set --user`, and the MCP `centrs_devices` tool with
`op: add` or `op: set` *(code)*.

## Context

- `target`, `user`: the pair that matched.
- `cdbRecordIndex`: the existing record.

## Fix

- To change the saved device, use `centrs devices set <target>` with the same
  flags. `add` only creates.
- To replace the whole record, pass `--force`. The new record holds only what
  you pass: fields you leave out are not copied from the old one.
- To keep a second login for the same router, add it under a different
  `--user`. Each later command then needs `--match user=<name>` to pick one,
  or it fails as [`identity/ambiguous`](../identity/ambiguous.md).
- From `set --user`: that user already has a record for this target. Edit that
  record with `--match user=<name>`, or remove one of the two first. If the
  file already holds several records with that target and user, `--match` cannot
  separate them: see [`identity/ambiguous`](../identity/ambiguous.md).

## Related

- [`identity/ambiguous`](../identity/ambiguous.md)
