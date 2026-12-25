# `transport/fallback`

native-api could not be reached, so centrs tried rest-api.

## When it happens

This is a **warning**, not an error. `retrieve`, `api` and `execute` use
native-api by default. When that connection fails before RouterOS has answered,
centrs tries rest-api on the same host, with the same credentials. The command is
sent at most once, over rest-api; it is not sent at all if rest-api refuses the
login, for example.

`context.reason` says what native-api did:

| Reason | Meaning |
| ------ | ------- |
| `connection-refused` | nothing listens on the port, or a firewall rejects it |
| `connect-timeout` | no TCP or TLS connection within 3 seconds |
| `connection-closed` | the router closed the connection without answering, as it does when the service's `address=` list excludes this client |
| `unreachable` | the network reported the host or network unreachable |
| `endpoint-unavailable` | a `--quickchr` machine offers no usable native-api endpoint |

`context.fromEndpoint` and `context.toEndpoint` name both services, and
`context.cause` is the error code of the native-api failure. `meta.via` is
`rest-api`, and `meta.settings.via` is `default` / `via:fallback`.

If rest-api cannot connect either, the command fails with the native-api error,
and its `context.attempts` lists both.

## When it does not happen

- `via` is set anywhere: `--via`, `CENTRS_VIA`, `centrs.env` or a CDB `via=`.
- A port is given with no `via`; it names one service.
- RouterOS answered: a refused login, for example, is final.
- The router accepted the connection but never answered the login. It may be a
  slow RADIUS login, or a firewall behind a port forward; that is a
  [`transport/timeout`](timeout.md).
- native-api was over TLS and rest-api would be plaintext.
- The operation needs native-api: `--follow`, `--stream` or `/listen`.

## Fix

- To use native-api, enable the service and check its `address=` list
  (`/ip/service/print`).
- To use rest-api without the extra attempt, set it: `--via rest-api`, or
  `centrs devices set <target> via=rest-api`.
