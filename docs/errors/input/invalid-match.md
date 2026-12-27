# `input/invalid-match`

A `--match` value is not a selector centrs knows. Nothing was changed, and no
router was contacted.

## Context

- `target`: the `<router>` being narrowed.
- `match`: the rejected selector.

## Fix

`--match` takes one of:

- `user=<name>`: the record with that user.
- `target=<address>`: the record with that target.

Any other `key=` is refused. So are the record types (`ipAdmin`, `macTarget`
and so on) that centrs took before 0.2.0: they matched WinBox's row number,
which could pick the wrong record. To select devices by a property, use `--where`
on a fan-out instead.

## Related

- [`identity/ambiguous`](../identity/ambiguous.md): why `--match` is needed.
- [`identity/no-match`](../identity/no-match.md): a valid selector that
  matched nothing.
