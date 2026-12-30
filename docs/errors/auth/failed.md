# `auth/failed`

Batch SSH authentication failed. This code comes from the batch SSH clients:
`execute --via ssh` and sftp `transfer`. Logins over REST, the native API and
MAC-Telnet fail as
[`transport/auth-failed`](../transport/auth-failed.md).

`execute --via ssh` logs in with SSH keys only. `transfer` over sftp uses a
selected key alone; without one it tries the SSH agent and OpenSSH
configuration, then the resolved password on a second connection.

## Typical triggers

- No key the device accepts for that user: `--ssh-key` (or `CENTRS_SSH_KEY`, or
  the CDB `ssh-key=` key), or the keys in your OpenSSH configuration or agent.
- For sftp, a wrong password, or one that was not sent (see below).
- More than 8 keys. RouterOS drops the connection at the ninth refused key
  *(CHR 7.24.8 + 7.25.3)*, so a later key that would work is never tried. Select
  it with `--ssh-key`, or set `IdentityFile` and `IdentitiesOnly yes` for the host.
- The user's group lacks the `ssh` policy. RouterOS then refuses the login
  with `Permission denied (publickey)`.
- The selected key file does not exist. OpenSSH prints `no such identity`,
  and centrs reports `auth/failed` for that message whatever the device did.
- Too many logins in quick succession. After about 10, RouterOS refuses even a
  correct password, for every user *(CHR 7.24.8 + 7.25.3)*. Refused tries count
  too, so a transfer that tries your keys and then the password uses two: the
  sixth in a row failed. Wait 20 seconds without trying, then try once; trying
  again sooner keeps the refusal going. For many transfers, use an SSH key.

`context.sshKeySelected` says whether an explicit key was chosen; the cause
data holds OpenSSH's own message. For sftp, `context.loginsTried` lists
`ssh-key`, `agent-or-config` and `password` as they were used. When a password
was resolved but not sent, `context.passwordNotSent` says why:

| `passwordNotSent` | Meaning |
| --- | --- |
| `ssh-key-selected` | A selected SSH key is used alone. |
| `not-offered` | The router does not offer password login to this user. By default (`password-authentication=yes-if-no-key`) that is a user who has an SSH key. |
| `ssh-config` | Your OpenSSH configuration sets `PasswordAuthentication no` for this host. |
| `other-prompt` | A jump host or another question asked instead of the router. centrs never gives it the router's password. |
| `empty` | The password is empty; the router refused a login without one. |
| `windows` | centrs cannot send a password over SFTP from Windows yet. |
| `openssh-too-old` | The host's OpenSSH is older than 8.4. |
| `openssh-unreadable` | centrs could not read `ssh -V` or `ssh -G`. |
| `not-sendable` | The password holds a line break or is longer than 1023 bytes. |
| `helper-failed` | OpenSSH could not run the password helper: the temporary directory is `noexec`, or its path is too long or has `${` in it. |

## Fix

- Install the matching public key for the user on the device:
  `/user/ssh-keys import` (`/user/ssh-keys print` lists the user's keys).
- Confirm the user's group has the `ssh` policy (`/user group print`).
- For sftp with a password, check the username and password. On RouterOS 7.21
  and later, `/ip/ssh password-authentication` (default `yes-if-no-key`) refuses
  password login for a user who has a key: use that key, remove it, or set the
  option to `yes`.
- For `helper-failed`, set `TMPDIR` to a short path that allows programs to run.
- For `execute`, use `--via rest-api` or `--via native-api` to log in with a
  password. They also carry transfers, with uploads up to 60 KB.
