# `transport/tls-handshake-failed`

centrs opened a TLS connection for REST over HTTPS or for `api-ssl`, and the
port did not answer with TLS. Nothing was sent to the router, neither the login
nor the command, and centrs does not fall back to plaintext.

## Typical triggers

- The port belongs to a plaintext service: `--via https` with the `www` port,
  or `--via api-ssl` with the `api` port.
- `www-ssl` is enabled but has no certificate. (`api-ssl` without a certificate
  is [`transport/connection-closed`](connection-closed.md).)

## Fix

- Check which port each service uses with `/ip/service/print`, and pass the
  port of the TLS service (443 for `www-ssl` and 8729 for `api-ssl` by default).
- Give the service a certificate:
  `/ip/service/set www-ssl certificate=<name>`.
- `--via http` or `--via api` with the plaintext port also works, but sends the
  login unencrypted.

A certificate that the client does not trust is
[`transport/tls-certificate`](tls-certificate.md) instead.
