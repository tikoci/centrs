# `cdb/lock-unsupported`

The CDB filesystem supports neither hard links nor exclusive file creation, so
centrs cannot take the write lock.

## Typical trigger

A revision-checked CDB write takes a sibling lock file `<cdb>.lock`. centrs
creates it by hard-linking a temp file into place. On a filesystem without hard
links (FAT and exFAT on a USB stick, some SMB shares) it falls back to an
exclusive create (`O_EXCL`), which those filesystems support (#698). This error
means the exclusive create failed with `ENOTSUP`, `EOPNOTSUPP` or `ENOSYS` as
well. The write was refused before the CDB was changed or a backup was made.
The error context names `lockFile`, and its structured cause preserves the
filesystem error.

Any other failure keeps its own error and cause, including a permission error.

## Fix

Move the CDB to a local filesystem, or to a share whose server supports
exclusive file creation. Select the new location with `--cdb-file` or
`CENTRS_CDB_FILE`. Do not bypass the lock or work around this error with an
unsynchronized write.
