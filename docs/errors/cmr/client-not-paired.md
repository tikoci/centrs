# `cmr/client-not-paired`

A device in the controller's `/cmr/device` list matches `--labels`, but its
pairing is not complete, so RouterOS will not run anything on it. The command
was **not** sent to it.

RouterOS says nothing about this itself. It leaves the device out of a larger
selection with no row and no error, and answers `no devices selected` when the
device is the only match. centrs reads the pairing fields on the device's row to
tell this from a label that does not match.

## Emitted by

`execute --cmr`, with the controller reached over `native-api` or `rest-api`
*(code)*. RouterOS decides this, so another `--via` does not help.

## Typical trigger

| Row on the controller | What centrs does |
| --- | --- |
| `remote-pending`, `state="pair: device:password required, cmr:ok"`: it was approved, but the client lost its pairing *(CHR 7.26rc4)* | It is a failed member of the result. The other clients run. The exit code is 2, or 1 when no client succeeded. |
| `pending`, `state="pair: …, cmr:waiting confirmation"`: the controller never approved it *(CHR 7.26rc4)* | A warning names it, and the exit code does not change. |

Turning the client's `/cmr/client` off and on is enough to lose the pairing.
Removing the device's row on the controller makes it come back as never
approved.

A device that was never approved is only a warning because any device that can
reach the controller can appear in the list, under a name it chose. If nothing
else matches, a read succeeds with the warning and a write fails with this code.

## Fix

1. Look at the row:
   `centrs retrieve <controller> /cmr/device`
2. Pair the device on the controller, only if you recognize it:
   `/cmr/device/pair [find identity=<name>] username=<client user> password=<password>`
3. Check that its row no longer has a `state`, then re-run. The client's own
   `paired,connected` status is not enough.

To leave the device out on purpose, exclude it in the labels:
`--labels all,-<identity>`.

## Limits

After the controller's `auto-labels` setting is narrowed, a row can still show a
label that no longer selects it. An unpaired device can then be named although
the labels would not have matched.

## Related

- [`cmr/client-disconnected`](./client-disconnected.md): paired, but not
  connected.
- [`cmr/empty-selection`](./empty-selection.md): nothing matches the labels.
