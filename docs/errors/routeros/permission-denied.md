# `routeros/permission-denied`

RouterOS refused the command because the user's group lacks a policy it needs.
The router answered, and a retry gives the same result. A single refused
command did not run. A multi-statement script run through `/execute` can be
partly applied: statements before the refused one already ran.

## Typical RouterOS strings

- `not enough permissions (9)`: the command needs a policy the group does not
  have, for example a `set` without `write`.
- `std failure: not allowed (9)`: on REST before RouterOS 7.26beta3, every
  request fails this way (a plain GET included) when the group has `rest-api`
  but not `api`. 7.26beta3 fixed it.

- `not enough permissions (9)` from a CMR controller: the login lacks one of
  `read`, `write`, `test` and `reboot`. RouterOS wants all four for
  `/cmr/device/run-script`, `reboot`, `upgrade` and `pair` and for
  `/cmr/upgrade/trigger` (CHR 7.26rc4). So `centrs execute --cmr` needs them
  for a read too; `context.requiredPolicies` lists them.

Over REST both arrive as HTTP 500 with the string in `detail`; over the native
API as a `!trap`. Grounded on CHR 7.23.8, 7.25, 7.26beta1 and 7.26beta3.

## Fix

For CMR, use a controller login that has the four policies, or grant them
knowing that such a login has close to full control of every client it can
select.

Otherwise, grant the missing policy to the user's group in `/user/group`: `read` for
reads, `write` for changes. Before 7.26beta3 a REST user needs both `api` and
`rest-api`. Avoid the built-in `read` group for a least-privilege user: it also
carries `reboot`, `sensitive`, `password` and others.
