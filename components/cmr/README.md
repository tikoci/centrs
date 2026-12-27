# cmr

Status: `CHR-passed` on 7.26rc4, through the `execute` rest-api and
native-api cells; its examples are CMR0–CMR20 in
[`commands/execute/examples.md`](../../commands/execute/examples.md#cmr-clients-through-a-controller-450).
The suite also passes on 7.26rc2, the oldest build centrs supports (see
[Builds](#builds)). Matches
`docs/MATRIX.md` → Components.

Code:

- `src/core/cmr.ts`: facts shared by every surface that can reach
  `/cmr/device/run-script`, including the console-only dashboard refusal.
- `src/core/cmr-fleet.ts`: which devices a fleet command reaches, for the
  write gate.
- `src/execute-cmr.ts`: `execute --cmr`.
- Error pages: `docs/errors/cmr/`.
- Tests: `test/integration/execute-cmr.test.ts` on the two-CHR lab in
  `test/integration/cmr-lab.ts`; CMR0 (a router without CMR) in
  `test/integration/execute.test.ts`.

CMR is a selection source, not a protocol. The rules for that (controller
credentials only, binding by row id, validation on each client, never retried,
not on MCP) are in
[`docs/CONSTITUTION.md` → CMR](../../docs/CONSTITUTION.md#controller-mediated-selection-cmr).

## Where CMR shows up

| Surface | What it does | Contract |
| ------- | ------------ | -------- |
| `execute --cmr` | Runs one command on the clients a label expression selects, through the controller. | [`commands/execute/README.md` → CMR](../../commands/execute/README.md#cmr-clients-through-their-controller---cmr) |
| plain `execute`, `api` | Treat the controller's fleet commands as writes and name their reach at the `--yes` gate. A hand-written `run-script` carries `cmr/client-script-not-validated`. | [`commands/execute/README.md` → Fleet commands](../../commands/execute/README.md#fleet-commands-run-directly-453), `commands/api/README.md` |
| `retrieve`, `api` reads | The controller's own `/cmr/*` menus are ordinary reads. | — |
| `mcp` | No CMR mode. A fleet command is a write whatever the login's RouterOS policy. | `commands/mcp/README.md` |
| `explain` | Knows the `/cmr` paths offline. | `commands/explain/README.md` |

Where CMR goes next is in `docs/MATRIX.md` → CMR across surfaces, Devices and
onboarding, and Provisioning.

## Builds

RouterOS's own CMR behaviour per build (pairing states and sequences,
`run-script` policy, export, alerts, upgrade rules) is grounded in quickchr's
CMR lab:
[`examples/cmr/FINDINGS.md`](https://github.com/tikoci/quickchr/blob/main/examples/cmr/FINDINGS.md).
Cite that file for a RouterOS claim, and add new CMR research there as a quickchr
study. This README keeps only what centrs asserts.

CMR first shipped in 7.26. The controller also needs the optional `cmr` package.
A router without `/cmr/device` is `routeros/version-unsupported`
(`capability: cmr-controller`) before 7.26rc2 and `cmr/not-a-controller` after.

- **Supported from 7.26rc2.** The 7.26 betas are not supported (#527). They
  differed in pairing (beta3 to beta7 could leave a client half-paired), in who
  may run `run-script`, and in `/cmr/vlan/add`; FINDINGS.md has each build.
- The lab pins 7.26rc4 (`test/integration/cmr-lab.ts`), and
  `CENTRS_CMR_VERSION` selects another build. It refuses one older than
  `CMR_LAB_FLOOR` in `test/integration/chr.ts`. The suite passed on 7.26rc2 and
  7.26rc4 on 2026-12-27.
- Move the pin to the stable channel when 7.26 ships. For a newer build, run
  the suite, then update the pin and the date above. rosetta's changelog search
  (`category: cmr`) and a `/cmr` command diff show what changed.

What centrs relies on, asserted by the suite:

| RouterOS behaviour | Where |
| ------------------ | ----- |
| `run-script` and `reboot` need `read`, `write`, `test` and `reboot` on the controller login, for any script. | CMR15, CMR18 |
| A script is not held to that login's policies on the client; `/export file=` is refused. | CMR11, CMR11b, CMR11c |
| A paired row has `connected=true`, no `pending` or `remote-pending`, and no `state`. The client's own `paired,connected` is not proof. | `cmr-lab.ts` |
| An unpaired client is left out of a selection with no row and no error; a disconnected one is `skipped`. | CMR9, CMR19, CMR20 |
| `/cmr/vlan/add` needs `port-labels`. | CMR17 |

The lab uses x86 CHRs and IPv4 only.
