# `cdb/not-found`

The CDB file centrs was told to use does not exist. Nothing was read or
written, and no router was contacted.

## Typical triggers

- A `--cdb-file` or `CENTRS_CDB_FILE` path that does not exist *(code;
  reproduced with a scratch path)*. centrs never creates a CDB at an explicit
  path, so a typo cannot start an empty one.

- `centrs devices encrypt` with no CDB at the default path *(code)*: there is
  nothing to convert. Run `centrs devices init --encrypt` with the same key
  to start an encrypted CDB, or let the first `devices add` create it
  encrypted.

- The CDB path is a symlink that leads to no file *(unit)*, such as one into a
  volume that is not mounted. `context.linkTarget` is what the link says.
  Writes, `devices init` included, refuse it at the default path too.

Otherwise a missing default CDB (`~/.config/tikoci/winbox.cdb`) is not this
error: reads see it as empty, and the first write creates it and warns
[`cdb/created`](created.md).

## Fix

- Check the path in `context.cdbFile`.
- To start a new CDB at that path: `centrs devices init --cdb-file <path>`
  (add `--encrypt --cdb-password …` for an encrypted one).
- For a broken symlink, mount or restore the file it points to, or correct the
  link. centrs does not replace the link.

## Related

- [`cdb/not-found-target`](not-found-target.md): the file exists; the device
  does not.
- [`cdb/parse-failed`](parse-failed.md)
