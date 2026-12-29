# `transport/auth-failed`

RouterOS rejected the credentials over the transport.

## When it happens

The connection opened, and the router refused the login: a wrong username or
password on REST (HTTP 401), native API, SSH or MAC-Telnet. It also covers a
login the device does not allow or cannot attempt for this user:

- **MTWEI and RADIUS** (MAC-Telnet). When the device has `/user aaa use-radius=yes` and the
  username has no local login (or no username was resolved), RouterOS answers
  the login with its public key and no salt (a 33-byte PASSSALT). It has no
  local password to check an MTWEI proof against, so a RADIUS-only user cannot
  log in over MAC-Telnet. The error's `context.saltLength` is `33`.
- **No `api` policy.** The native API answers `not allowed (9)` when the user's
  group lacks the `api` policy. From RouterOS 7.26beta3 REST needs only
  `rest-api`, so `--via rest-api` can work for that user; before it, REST needs
  both. centrs does not switch by itself, because the router did answer.
- **MD5 refused** (MAC-Telnet). Current RouterOS offers the classic MD5 salt when MTWEI is
  not offered, then refuses the proof even for valid credentials. Leave MTWEI
  enabled (the default).

## Fix

- Check the username and password that resolved for this target
  (`centrs devices show <target>`, `CENTRS_USERNAME` / `CENTRS_PASSWORD`, or the
  flags). The envelope's `meta.settings` says where each one came from.
- For MAC-Telnet, use a user in the device's local `/user` list, or reach the
  device over another transport that can authenticate the RADIUS user.
