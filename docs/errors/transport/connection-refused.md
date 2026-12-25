# `transport/connection-refused`

The device (or something in front of it) refused the TCP connection: nothing
is listening on that port, the RouterOS service is disabled, or a firewall
rejects it. No command reached RouterOS.

## Typical triggers

- REST (`rest-api`): the `www` / `www-ssl` service is disabled, or the port is
  wrong. REST rides the web service, 80 for HTTP and 443 for HTTPS.
- Native API (`native-api`): the `api` service (8728) or `api-ssl` (8729) is
  disabled.
- SSH (`ssh`, sftp `transfer`, `terminal`): the `ssh` service (22) is
  disabled.
- A port forward or local tunnel (for example a quickchr VM) points at the
  wrong guest port.
- With no `via`, `retrieve`, `api` and `execute` read any port other than 80 and
  443 as native-api, so a REST port given alone is dialed as the wrong service.

REST and SSH/SFTP refusals name what was dialed in `context.host`,
`context.port` and `context.via`; a native API refusal names the endpoint in
its summary.

## Fix

- Check the services: `/ip service print` on the router. Enable the one you
  need (`/ip service enable api`) and confirm its port and `address=` list.
- Pin the port that is open: `--port`, or a per-service CDB key such as
  `api-port=` or `www-ssl-port=`.
- Try another transport: `--via native-api`, `--via rest-api` or `--via ssh`.
  With no port and no `via`, centrs moves from native-api to rest-api by itself
  ([`transport/fallback`](fallback.md)). If both were tried, `context.attempts`
  lists them.
- `centrs <command> … --format json` shows which setting chose the host, port
  and transport, in `meta.settings`.
