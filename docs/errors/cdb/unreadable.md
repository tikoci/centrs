# `cdb/unreadable`

The CDB file is there but could not be read, usually because of its permissions.
Nothing was written, and no router was contacted.

## Typical triggers

- The CDB belongs to another user, or has no read permission *(code; reproduced
  with a scratch file)*. centrs creates it with mode `0600`, so only its owner
  can read it.
- A disk or network share fails during the read *(code)*.

`centrs settings print` reports this as a warning, since only its saved-login
summary needs the CDB. With `--cdb-file`, `--cdb-password` or
`--cdb-password-file` it is an error there too.

## Fix

- Check the owner and mode of the file in `context.cdbFile`.
- Run centrs as the user who owns the file, or select another CDB with
  `--cdb-file`.

## Related

- [`cdb/not-found`](not-found.md): no file is there.
- [`cdb/parse-failed`](parse-failed.md): the file was read, but it is not a CDB.
