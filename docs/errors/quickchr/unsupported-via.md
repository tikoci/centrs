# `quickchr/unsupported-via`

The quickchr machine resolved fine, but the chosen `--via` has no usable
service on it. The descriptor is per-service; centrs reads exactly the
endpoint for the chosen protocol and never falls back to another transport.

## Typical trigger

Any of:

- The `--via` is a protocol the descriptor does not forward. quickchr v1
  forwards `rest-api`, `native-api`, and `ssh` only — `mac-telnet`, `romon`,
  `btest`, and `winbox-terminal` are never available on a quickchr target.
- The service exists but quickchr marked it `available: false` (the error
  carries the provider's `unavailableReason`).

- centrs read the machine through an older quickchr than the one that
  created it. quickchr 0.8 changed where it stores a machine's managed login.
  A 0.7 or older copy finds no REST or API login on a `--secure-login`
  machine made by 0.8 or later, and reports `admin disabled, no user
  provisioned` (#687).

An SSH endpoint that is forwarded but has no verified key is a separate code,
[`quickchr/ssh-auth-unavailable`](ssh-auth-unavailable.md).

## Fix

- Pick one of the machine's live services; the error's `availableServices`
  context lists them (typically `--via rest-api` / `--via native-api` /
  `--via ssh`).
- If the machine should be forwarding the service but is not, inspect it with
  `quickchr inspect <name>`.
- To use a transport quickchr does not forward, target the device directly
  (`--host`/CDB record) instead of `--quickchr`.
- If the `quickchr` you run is newer than the copy centrs loads, give
  centrs the same copy. centrs accepts any quickchr from 0.5.4 below 1.0
  and uses the one installed beside it. Two separate global installs
  (`bun add -g @tikoci/centrs`, then `bun add -g @tikoci/quickchr@next`)
  can keep an older copy nested under centrs. Check with
  `bun pm ls -g --all | grep quickchr` or `npm ls -g @tikoci/quickchr`.
  With Bun, run `bun dedupe --global`. With npm, install both in one
  command: `npm install -g @tikoci/centrs@next @tikoci/quickchr@next`.

See [`docs/CONSTITUTION.md`](../../CONSTITUTION.md) → Resolution providers for
why a provider's missing service is a typed error, never a silent fallback.
