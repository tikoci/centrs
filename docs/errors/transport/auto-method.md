# `transport/auto-method`

A warning: with no `--via`, `transfer` chose SFTP for this upload, because it
is larger than 60 KB, the most REST and the native API can write. The warning
reports the choice, not an outcome: `ok` and `error` say whether the upload
worked.

## Why it matters

SFTP uses the router's SSH service, with its own login order: a selected SSH
key alone, else the SSH agent and OpenSSH configuration, then the password (see
the [`transfer` README](../../../commands/transfer/README.md#sftp-login)). So
this upload can fail to log in where a small one over REST would have worked.

## Fix

Nothing, if SFTP works. Otherwise [`auth/failed`](../auth/failed.md) says which
logins were tried and why a password was not sent. A key always avoids the
password's limits: `centrs devices set <router> ssh-key=<path>`, with the public
key added to the RouterOS user. To make the choice explicit, pass `--via sftp`.

## Related

- [`transport/unsupported-operation`](unsupported-operation.md): a large
  upload with REST or native pinned.
