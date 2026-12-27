# `transport/redirect-refused`

The REST port answered with an HTTP redirect, and centrs did not follow it. The
next server could be plaintext, and a write could reach two servers. If the
request was a write, check the router before running it again.

`context.location` is the origin the redirect points to, without its path or
query. It shows what answered; do not send the router's login there without
checking what it is.

## Typical triggers

- A proxy, tunnel or login page in front of the router, or another web server
  on that port. *(code)* RouterOS REST is not known to redirect. *(unverified)*

## Fix

- Target the router's own REST service (`/ip/service/print` shows its port), or
  fix the proxy so that it does not redirect `/rest`.
- For a redirect from HTTP to HTTPS on the same address, use `--via https`, and
  drop `http://` from the target if you wrote it.
- For a redirect from HTTPS to HTTP, fix the proxy. Following it would send the
  request unencrypted.

A front layer that answers 401 or 403 is
[`transport/edge-auth-failed`](edge-auth-failed.md) instead.
