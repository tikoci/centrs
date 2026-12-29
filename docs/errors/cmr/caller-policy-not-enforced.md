# `cmr/caller-policy-not-enforced`

**Retired.** centrs 0.1.10 was the last stable release to emit this code. The
page stays because the URL shipped.

centrs 0.1.9 and 0.1.10 warned with it when a controller login lacked `write`,
`test` or `reboot` and ran a CMR fleet command. On RouterOS 7.26beta1 such a
login could still write to every client. The next published build, 7.26beta3,
began to refuse it. On 7.26rc4 a login needs all four of `read`, `write`,
`test` and `reboot` to run any fleet command, so the warning's premise is wrong
on every current build.

## Fix

Upgrade centrs, and do not run a CMR controller on a 7.26 beta. A refused login
is now [`routeros/permission-denied`](../routeros/permission-denied.md). A login
that has the four policies still has close to full control of every client it
can select: see
[`commands/execute/README.md`](../../../commands/execute/README.md#cmr-clients-through-their-controller---cmr).
