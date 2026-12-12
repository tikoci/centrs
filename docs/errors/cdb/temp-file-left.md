# `cdb/temp-file-left`

A warning: the CDB write succeeded, but centrs could not remove the temp file
it wrote the new CDB from. `context.path` names it, next to the CDB as
`winbox.cdb.tmp.<pid>.<id>`. It holds the same records as the CDB, device
credentials included, and centrs never removes it later: backup retention
does not count it, and `devices encrypt` does not touch it.

This can happen only on the write that creates a new CDB (the first
`devices add` or `discover --save` at the default path, #690). That write
publishes the temp file under the CDB's name without replacing anything (a
hard link, or a checked rename on a filesystem without hard links), then
removes the temp name. On Windows another process (often antivirus) can hold
the name for a moment; centrs retries before warning.

The write is not repeated: the CDB is correct, so do not run the command
again.

## Fix

- Delete the file at `context.path`. It is mode `0600`, so only your user can
  read it, but it may be plaintext.
- If it keeps happening on Windows, exclude `~/.config/tikoci` from real-time
  scanning.
