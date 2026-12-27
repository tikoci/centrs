# `transport/tls-handshake-failed`

centrs opened a TLS connection for REST over HTTPS or for `api-ssl`, and the
port did not answer with TLS. centrs does not fall back to plaintext.

The native API sends neither the login nor the command in this case. Over REST
the same error also covers TLS that breaks after the request went out, so a
write that fails this way can carry
[`transport/write-outcome-unknown`](write-outcome-unknown.md).

## Typical triggers

- The port belongs to a plaintext service: `--via https` with the `www` port,
  or `--via api-ssl` with the `api` port. *(CHR 7.25.3)*
- `www-ssl` is enabled but has no certificate. (`api-ssl` without a certificate
  is [`transport/connection-closed`](connection-closed.md).) *(CHR 7.25.3)*

## Fix

- Check which port each service uses with `/ip/service/print`, and pass the
  port of the TLS service (443 for `www-ssl` and 8729 for `api-ssl` by default).
- Give the service a certificate:
  `/ip/service/set www-ssl certificate=<name>`.
- `--via http` or `--via api` with the plaintext port also works, but sends the
  login unencrypted. Drop `https://` from the target if you wrote it. A CDB
  record saved with `via=api-ssl` or `via=https` keeps TLS under `--via api`:
  change the record.

A certificate that the client does not trust is
[`transport/tls-certificate`](tls-certificate.md) instead.
