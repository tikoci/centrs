# `cdb/lock-unsupported`

The CDB filesystem refused an exclusive file creation (`O_EXCL`), so centrs
cannot take the write lock.

## Typical trigger

A revision-checked CDB write takes a sibling lock file `<cdb>.lock`. centrs
creates a staging file exclusively (`O_EXCL`) and hard-links it into place. On
a filesystem without hard links (FAT and exFAT on a USB stick, some SMB shares)
it creates the lock itself exclusively instead, which those filesystems
support (#698). This error means one of those exclusive creates failed with
`ENOTSUP`, `EOPNOTSUPP` or `ENOSYS`. The write was refused before the CDB was
changed or a backup was made. The error context names `lockFile` and `file`,
the create that was refused, and its structured cause preserves the
filesystem error.

Any other failure keeps its own error and cause, including a permission error.

## Fix

Move the CDB to a local filesystem, or to a share whose server supports
exclusive file creation. Select the new location with `--cdb-file` or
`CENTRS_CDB_FILE`. Do not bypass the lock or work around this error with an
unsynchronized write.
