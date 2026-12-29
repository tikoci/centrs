# `cmr/policy-denied`

A CMR client ran the command and refused one of its statements with
`not enough permissions (9)`.

RouterOS decides on the client which statements a CMR script may run.
Validation cannot catch this: the client's `:parse` accepts the command, and
the check happens only when it runs.

The refused statement did not run, and the script stopped there. Statements
before it **did** run: CMR does not roll them back. Their output, followed by
the diagnostic, is in `context.output`.

## Typical trigger

`/export file=<name>` *(CHR 7.26rc2, 7.26rc4)*. An `/export` without `file=`
works.

The manual says a script has only the `read`, `write`, `test` and `reboot`
policies, so `/user/add` should be refused too. On those builds it runs. On
7.26rc2 `/tool/sniffer/start` also returned success; whether the sniffer ran
was not checked.

## Fix

Check what the earlier statements changed. Then run only the refused
statement, and the ones after it, on the device directly with a user that has
the policy:

```sh
centrs execute <device> -- '<command>'
```

Giving the controller login more policies does not help. A login that may not
use CMR at all is
[`routeros/permission-denied`](../routeros/permission-denied.md) instead. As
the outer error it means nothing ran. On one client's result it means only that
client was not sent the command, because the login lost a policy during the run.
