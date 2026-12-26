# `transport/fallback-skipped`

native-api could not be reached, and centrs did not try rest-api.

## When it happens

This is a **warning** beside the native-api error. That failure would normally
move the command to rest-api (see [`transport/fallback`](fallback.md)), but
`context.reason` says why it could not:

| Reason | Meaning |
| ------ | ------- |
| `timeout` | the requested timeout is over 60 seconds, which RouterOS does not allow a REST request |
| `plaintext` | native-api was over TLS and the machine's only rest-api endpoint is plaintext |

## Fix

- `timeout`: pass `--timeout 60s` or less, or make native-api reachable.
- `plaintext`: enable `www-ssl` on the router, or set `--via rest-api` if
  plaintext is acceptable on this network.
- For either, the error itself says why native-api failed.
