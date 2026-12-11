# `quickchr/lookup-failed`

quickchr refused to look up the name passed to `--quickchr <name>`, so centrs
has no machine to describe. This is a fault in quickchr's saved state, not a
missing machine.

## Typical trigger

`QuickCHR.get(name)` throws rather than returning a machine or nothing:

- **Names that differ only in case.** quickchr 0.10 and later match machine
  names ignoring case. Two saved machines such as `Lab` and `lab`, created
  earlier on a case-sensitive filesystem, leave `--quickchr LAB` with no right
  answer, and quickchr throws `STATE_ERROR` naming both.
- **An unreadable `machine.json`.** The file does not parse, or parses into
  something that is not a machine. quickchr throws `STATE_ERROR`.

The summary carries quickchr's own message. The context carries `machine`,
`quickchrCode` (quickchr's error code) and, when quickchr gave one,
`quickchrHint`, its own hint.

centrs does not repeat that hint as the remediation. For an unreadable machine
it names `quickchr remove <name>`, and an older machine's name may contain a
space, so a shell would split that command and remove a different machine.

## Fix

- Run `quickchr list` and `quickchr doctor`. Together they show the saved
  machines, the ones whose `machine.json` is unreadable, and names that differ
  only in case.
- For names that differ only in case, pass the exact spelling quickchr shows.
  To end the ambiguity, recreate one of them under a distinct name.
- For an unreadable machine, inspect its `machine.json` before removing
  anything. Quote the name if you run `quickchr remove`.

A name that matches no machine at all is
[`quickchr/machine-not-found`](./machine-not-found.md) instead.

See [`docs/CONSTITUTION.md`](../../CONSTITUTION.md) → Resolution providers.
