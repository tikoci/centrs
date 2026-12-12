# `cdb/created`

A warning: there was no CDB at the default path, so the write you just ran
(`devices add`, `discover --save`) created one there. `context.encrypted`
says which kind:

- **encrypted** when a CDB key was configured (`--cdb-password`,
  `CENTRS_CDB_PASSWORD`, `--cdb-password-file` or
  `CENTRS_CDB_PASSWORD_FILE`). The new file is encrypted with that key.
- **open** (plaintext) when none was.

A read never creates a CDB. With no file at the default path, `devices list`,
target resolution and other reads see an empty CDB and write nothing (#690).

Only the default path, `~/.config/tikoci/winbox.cdb`, is created this way. A
missing file named by `--cdb-file` or `CENTRS_CDB_FILE` is an error instead,
[`cdb/not-found`](not-found.md), so a typo never starts a new CDB.

## Fix

Nothing, if you meant to start a CDB. If you expected an encrypted CDB but
`context.encrypted` is `false`, no key reached centrs: run
`centrs devices encrypt` with the key to convert it. If you already have a CDB
elsewhere, point centrs at it with `--cdb-file` or `CENTRS_CDB_FILE`.
