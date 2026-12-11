# `quickchr/lookup-failed`

quickchr refused to look up the name passed to `--quickchr <name>`, so centrs
has no machine to describe. This is a fault in quickchr's saved state, not a
missing machine.

## Emitted by

Every command that takes `--quickchr`: `execute`, `retrieve`, `api`,
`transfer`, `terminal` and live `explain` *(code)*. A fault in quickchr's
saved state is not tied to a transport, so switching to another transport the
command accepts does not help. (`terminal` rejects a transport it cannot use
before the lookup, so `terminal --via rest-api` fails on that instead.)

## Typical trigger

`QuickCHR.get(name)` throws rather than returning a machine or nothing:

- **Names that differ only in case** *(code)*. quickchr 0.9 and later match
  machine names ignoring case. Two saved machines such as `Lab` and `lab`, created
  earlier on a case-sensitive filesystem, leave `--quickchr LAB` with no right
  answer, and quickchr throws `STATE_ERROR` naming both.
- **An unreadable `machine.json`** *(code)*. The file does not parse, or parses into
  something that is not a machine. quickchr throws `STATE_ERROR`.

The summary carries quickchr's own message. The context carries `machine`,
`quickchrCode` (quickchr's error code) and, when quickchr gave one,
`quickchrHint`, its own hint.

centrs does not repeat that hint as the remediation. For an unreadable machine
it names `quickchr remove <name>` unquoted. An older machine's name may
contain a space, so a shell would split that command and remove a different
machine, and a name such as `--all` would read as a flag.

## Fix

- Run `quickchr list` and `quickchr doctor`. Together they show the saved
  machines, the ones whose `machine.json` is unreadable, and names that differ
  only in case.
- For names that differ only in case, pass the exact spelling quickchr shows.
  To end the ambiguity, recreate one of them under a distinct name.
- For an unreadable machine, inspect its `machine.json` before removing
  anything. If you do remove it, put the exact name, shell-quoted, after
  quickchr's `--` separator so it is never read as a flag:
  `quickchr remove -- '<exact name>'`.

A name that matches no machine at all is
[`quickchr/machine-not-found`](./machine-not-found.md) instead.

See [`docs/CONSTITUTION.md`](../../CONSTITUTION.md) → Resolution providers.
