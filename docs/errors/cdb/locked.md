# `cdb/locked`

Another writer held the CDB lock past the wait timeout; nothing was written.

## Typical trigger

centrs serializes CDB writes with a sibling lock file, `<cdb>.lock` (for
example `~/.config/tikoci/winbox.cdb.lock`). A write waits up to 10 seconds for
another centrs process to release it. The error context names the lock file and
the holder's pid, host, and start time.

A lock left by a crashed centrs process on the same host is removed
automatically once its pid is no longer running, provided the lock also
records the same pid scope: on Linux the boot id and PID namespace, on macOS
the boot session UUID. These are never removed automatically:

- a lock from another host or container, even one with the same hostname (a
  CDB on a shared drive or a shared volume);
- a lock written by centrs 0.1.10, which records no pid scope;
- a lock written on Windows, which has no pid scope (process-isolated
  containers there share a hostname and a boot);
- an unreadable lock file, or a holder pid the OS reused for another process.

When the holder recorded this hostname but its pid cannot be checked, the
remediation says so.

Stale-lock recovery uses an OS-backed SQLite mutex on `<cdb>.lock.guard`.
That empty file persists; a crashed recovery process releases its mutex
automatically. Leave the guard file in place.

## Fix

- Wait for the other `centrs devices`/`discover --save`/MCP write to finish,
  then retry.
- If no centrs process is writing this CDB, the lock is left over from a crash:
  delete the lock file named in the error and retry. Check every machine and
  container that shares the CDB first, not only this one: a holder in another
  container or on another host does not show in this machine's process list.
  Deleting the lock while another writer is active can let that writer's
  change be lost.
