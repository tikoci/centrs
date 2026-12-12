# `cdb/create-failed`

A new CDB file could not be created at the resolved location.

Two commands create a CDB, making any missing parent directories (`0700`):

- `centrs devices init`, at the path from `--cdb-file`, `CENTRS_CDB_FILE`, or
  the default `~/.config/tikoci/winbox.cdb`;
- the first write to a missing default CDB: `centrs devices add`, or a
  `discover --save` that saves a record (#690).

This error means the filesystem refused: typically
a directory on the path is not writable by the current user, or a path
component is a file rather than a directory. The underlying filesystem error
(for example `EACCES`) is preserved as the error's `cause`; run
with `--json` to see it.

Nothing is written when this fails.

## Fix

- Check the permissions of the directories on the path shown in the error.
- Or choose a writable location:
  `centrs devices init --cdb-file PATH`, then pass the same `--cdb-file PATH`
  (or set `CENTRS_CDB_FILE`) on later commands.
