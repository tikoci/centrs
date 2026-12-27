# `transport/network`

A network operation failed without a more specific cause: not a refusal,
timeout, DNS failure or certificate problem, which have their own codes. The
OS-level error is kept in the error's cause data (`--format json`).

## Typical triggers

- REST or native API: the request failed below HTTP or the API protocol, for
  example a reset connection or a host the OS reports as down.
- REST: the port answered with something other than HTTP. A `www-ssl` port does
  this to a plaintext request; pass `--via https`, and drop `http://` from the
  target if you wrote it. *(CHR 7.25.3)*
- REST: the port answered with a redirect, which centrs does not follow: the
  next server could be plaintext, and a write could run twice or unseen. A proxy
  or another web server sent it. `context.location` is where it points, without
  the path. Target that server directly. *(code)*
- Native API: writing to an open connection, or opening a `listen`, failed.
- SSH and SFTP: `ssh`/`sftp` exited with an error that names no connect or
  login cause (`context` carries the exit code).
- `btest server`: the listen address and port could not be bound, often
  because the port is already in use.

## Fix

- Re-run with `--format json` and read the cause: it carries the OS error
  (`ECONNRESET`, `EHOSTDOWN`, `FailedToOpenSocket`, …).
- Confirm the host is reachable from this machine and the service port is
  open (`/ip service print`).
- A router that is rebooting gives this error for a while.
  `centrs retrieve <router> /system/resource --wait 2m` waits until it
  answers.
- For `btest server`, pick a free port with `--port` or another `--bind`
  address.
