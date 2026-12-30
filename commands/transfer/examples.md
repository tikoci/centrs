# transfer — examples

Each numbered example is an executable spec. The integration test under
`test/integration/transfer.test.ts` runs every example against a CHR booted by
`@tikoci/quickchr`. Examples 8–10 (stdin/stdout/default-local) run through the
subprocess harness (`test/integration/cli-process.ts`), which drives the real CLI
binary so piped stdin, raw stdout bytes, and cwd are exercised — the in-process
`runCli` console capture cannot see those. If a line here is not exercised by a
test, the test file is wrong; if a line passes only with `validate=false`, the
**implementation** is wrong (see `docs/CONSTITUTION.md`).

Conventions (provided by the harness):

- `$R` is `<host>:<rest-port>`; `$U` / `$P` are CHR credentials.
- `$A` is `<host>` and `$API_PORT` is the native-API port (`chr.ports.api`) for
  `--via native-api`.
- `$SRC` is a small local text file (~2 KB) the harness creates; `$TMP` is a
  scratch directory for downloads. `$BIG` is a local file **larger than 60 KB**:
  every byte value, then deterministic noise, with a UTF-8 `€` straddling each
  32 KiB `/file/read` chunk boundary. `$BIN` is the same shape at exactly 60 KB,
  the largest the `/file/set` write cap allows.
- Device-side paths are **bare** (a CHR has no `flash` disk, so everything
  persists for the session); the harness removes `centrs-*` test files between
  runs. The CHR free license caps throughput at 1 Mb/s, so fixtures stay small —
  the proof is correctness (a byte-exact round-trip), not throughput.

The first coded pass is `rest`/`native` only (no SSH dependency). `sftp`/`scp`/
`fetch`/`ftp` examples assert their *current* contract (not-implemented / gated)
and flip to real round-trips when their transport lands.

## REST round-trip (the CI proof)

### 1. Upload a small file (auto → rest)

A ≤60 KB upload needs no `--via`; auto-selection uses the REST family.

```bash
centrs transfer $R upload $SRC centrs-up.txt --username $U --password $P --json
```

Envelope: `ok: true`, `data.op="upload"`, `data.remote="centrs-up.txt"`,
`data.bytes` equals the size of `$SRC`, `data.verified="size"`,
`meta.via="rest-api"`.

### 2. Download it back (round-trip)

```bash
centrs transfer $R download centrs-up.txt $TMP/down.txt --username $U --password $P --json
```

Envelope: `ok: true`, `data.op="download"`. The byte content of `$TMP/down.txt`
is **identical** to `$SRC` — this is the small-file round-trip that gates
`CHR-passed`.

## List (sugar over `retrieve /file`)

### 3. List files

```bash
centrs transfer $R list --username $U --password $P --json
```

Envelope: `data` is the `/file` row array (same shape as `retrieve /file`) and
includes a row with `name="centrs-up.txt"`.

### 4. Filter by type

```bash
centrs transfer $R list --type file --username $U --password $P --json
```

Envelope: every returned row has a file `type` (no `directory`/`disk` rows).

### 5. Filter by name glob

```bash
centrs transfer $R list --name 'centrs-*' --username $U --password $P --json
```

Envelope: every row's `name` matches the glob; `centrs-up.txt` is present.

### H1. `--host` stands in for `<router>` (#428)

```bash
centrs transfer --host $R list --username $U --password $P --json
```

`ok: true`, with `data` the device's file list. Nothing comes before the verb,
so `--host` is the target and there is no CDB lookup.

## Validate before write

### 6. Refuse overwrite without `--force`

Re-uploading onto an existing remote path fails the precondition probe (centrs
`stat`s the target via `/file/print`) **before** writing.

```bash
centrs transfer $R upload $SRC centrs-up.txt --username $U --password $P --json
```

Envelope: `ok: false`, `error.code="usage/target-exists"`. The existing file is
unchanged.

### 7. `--force` overwrites

```bash
centrs transfer $R upload $SRC centrs-up.txt --force --username $U --password $P --json
```

Envelope: `ok: true`, `data.op="upload"`.

## Defaults and piping

### 8. Omitted local on download → basename in the current directory

```bash
centrs transfer $R download centrs-up.txt --username $U --password $P --json
```

Writes `./centrs-up.txt`; envelope `data.local` ends in `centrs-up.txt`.

### 9. Download to stdout (`-`)

Payload bytes go to **stdout**; the human/JSON summary goes to stderr, so the
two never interleave.

```bash
centrs transfer $R download centrs-up.txt - --username $U --password $P
```

stdout is byte-identical to `$SRC`.

### 10. Upload from stdin (`-`)

```bash
printf 'hello-centrs' | centrs transfer $R upload - centrs-stdin.txt --username $U --password $P --json
```

Envelope: `ok: true`, `data.bytes=12`. A follow-up `download centrs-stdin.txt -`
emits `hello-centrs`.

## Device file management

### 11. mkdir

```bash
centrs transfer $R mkdir centrs-dir --username $U --password $P --json
```

Envelope: `ok: true`. A subsequent `list --type directory` includes
`name="centrs-dir"`.

### 12. Upload into a directory

```bash
centrs transfer $R upload $SRC centrs-dir/nested.txt --username $U --password $P --json
```

Envelope: `ok: true`, `data.remote="centrs-dir/nested.txt"`.

### 13. On-device copy

```bash
centrs transfer $R copy centrs-dir/nested.txt centrs-dir/copy.txt --username $U --password $P --json
```

Envelope: `ok: true`, `data.op="copy"`. `list --name 'centrs-dir/*'` shows both
`nested.txt` and `copy.txt`.

### 14. Remove

```bash
centrs transfer $R remove centrs-dir/copy.txt --username $U --password $P --json
```

Envelope: `ok: true`, `data.op="remove"`. The file no longer appears in `list`.

## Path handling

### 15. Leading-slash normalization

A leading `/` is accepted and normalized away, so `/centrs-up.txt` and
`centrs-up.txt` are the same target.

```bash
centrs transfer $R download /centrs-up.txt $TMP/slash.txt --username $U --password $P --json
```

Envelope: `ok: true`; `$TMP/slash.txt` is identical to `$SRC`, and
`data.remote="centrs-up.txt"` (no leading slash on the wire).

## Integrity

### 16. `--no-verify` skips the size check

```bash
centrs transfer $R upload $SRC centrs-no-verify.txt --no-verify --username $U --password $P --json
```

Envelope: `ok: true`, `data.verified="off"`.

## Large file over REST (chunked read scales)

The harness seeds the >60 KB device file `centrs-big.bin` with an **sftp upload**
(see S3 below) — REST cannot write past 60 KB, so sftp is the natural seeder and
no host-HTTP `fetch` hack is needed.

### 17. Download >60 KB via chunked `/file/read` (auto → rest)

```bash
centrs transfer $R download centrs-big.bin $TMP/big.bin --username $U --password $P --json
```

Envelope: `ok: true`, `meta.via="rest-api"`, `data.bytes` equals the seeded size
(>60 KB). `$TMP/big.bin` has the seed's sha256 — proving the chunked read
reassembles correctly across `/file/read` calls and keeps every byte value.

## Error / transport contract

### 18. `--via rest` upload over 60 KB is rejected up front

REST cannot write past 60 KB, and an explicit `--via` is never silently
downgraded.

```bash
centrs transfer $R upload $BIG centrs-too-big.txt --via rest --username $U --password $P --json
```

Envelope: `ok: false`, `error.code="transport/unsupported-operation"`. No partial
file is created on the device.

### 19. Download a missing remote file

```bash
centrs transfer $R download centrs-does-not-exist.txt $TMP/x --username $U --password $P --json
```

Envelope: `ok: false`, `error.code` in the `routeros/*` family (RouterOS's own
"no such item" surfaced through the menu).

### 20. Bad credentials

```bash
centrs transfer $R list --username wrong --password wrong --json
```

Envelope: `ok: false`, `error.code="transport/auth-failed"`, `details_url`
populated.

### 21. Conflicting flags

```bash
centrs transfer $R upload $SRC centrs-up.txt --verify size --no-verify --username $U --password $P --json
```

Rejected before any network call with `usage/conflicting-flags`.

## native-api (`--via native-api`)

The same contract over the RouterOS binary API. Exercised by
`test/integration/transfer.test.ts` against the native-API port.

### N1. Upload small over native-api

```bash
centrs transfer $A upload $SRC centrs-nv.txt --via native-api --port $API_PORT --username $U --password $P --json
```

Envelope: `ok: true`, `meta.via="native-api"`.

### N2. Download small over native-api (round-trip)

```bash
centrs transfer $A download centrs-nv.txt $TMP/nv.txt --via native-api --port $API_PORT --username $U --password $P --json
```

`$TMP/nv.txt` is identical to `$SRC`.

### N3. List over native-api

```bash
centrs transfer $A list --via native-api --port $API_PORT --username $U --password $P --json
```

Envelope: `data` is the `/file` row array; includes `centrs-nv.txt`.

### N4. native-api upload over 60 KB is rejected

Same 60 KB write cap as REST (it is a `/file` menu limit, not REST-specific).

```bash
centrs transfer $A upload $BIG centrs-too-big.txt --via native-api --port $API_PORT --username $U --password $P --json
```

Envelope: `ok: false`, `error.code="transport/unsupported-operation"`.

## Binary contents (#404)

A size check cannot see a same-length substitution, so these compare sha256.

### B1. Binary round-trip over REST

```bash
centrs transfer $R upload $BIN centrs-bin-rest.bin --username $U --password $P --json
centrs transfer $R download centrs-bin-rest.bin $TMP/bin-rest.bin --username $U --password $P --json
```

Upload envelope: `data.bytes=60000`, `data.verified="size"`. `$TMP/bin-rest.bin`
has the sha256 of `$BIN`.

### B2. Binary round-trip over native-api

```bash
centrs transfer $A upload $BIN centrs-bin-nv.bin --via native-api --port $API_PORT --username $U --password $P --json
centrs transfer $A download centrs-bin-nv.bin $TMP/bin-nv.bin --via native-api --port $API_PORT --username $U --password $P --json
```

Same as B1.

### B3. Chunked binary read over native-api

```bash
centrs transfer $A download centrs-big.bin $TMP/nv-big.bin --via native-api --port $API_PORT --username $U --password $P --json
```

Runs after S3 seeds `centrs-big.bin`. `$TMP/nv-big.bin` has the sha256 of `$BIG`.

## ssh (`--via sftp`)

The first SSH consumer: a key-authenticated SFTP round-trip over the host OpenSSH
`sftp` subsystem. The harness generates an ed25519 keypair, imports the public
half to the CHR user (`/user ssh-keys import`), and drives `--via sftp --ssh-key`
against the CHR's forwarded SSH port; `--insecure` accepts the ephemeral host key
(default is `accept-new` trust-on-first-use). S7 and S10–S13 log in with a
password instead; S8 is RouterOS's own password policy.

### S1. sftp upload (host → device)

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $U --ssh-key $KEY --insecure upload $SRC centrs-sftp.txt --json
```

Envelope: `ok: true`, `meta.via="ssh"`, `data.op="upload"`.

### S2. sftp download (device → host, round-trip)

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $U --ssh-key $KEY --insecure download centrs-sftp.txt $TMP/sftp-down.txt --json
```

`$TMP/sftp-down.txt` is byte-identical to `$SRC`.

### S3. sftp carries a >60 KB file (the gap REST cannot write)

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $U --ssh-key $KEY --insecure upload $BIG centrs-big.bin --json
```

Envelope: `ok: true`. An sftp download of it has the sha256 of `$BIG`. This is
also the seed for examples 17 and B3 (the same file then reads back over REST and
native-api via chunked `/file/read`).

### S4. list over sftp

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $U --ssh-key $KEY --insecure list --json
```

Envelope: `data` is the file array; includes `centrs-sftp.txt`.

### S5. mkdir + remove over sftp

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $U --ssh-key $KEY --insecure mkdir centrs-sftp-dir --json
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $U --ssh-key $KEY --insecure remove centrs-big.bin --json
```

Both `ok: true`. On-device `copy` has no SFTP primitive — `--via sftp copy` returns
`transport/unsupported-operation` (it stays on rest/native).

### S6. A rejected selected key fails despite a trusted agent identity

The shared [SSH identity example S5](../execute/examples.md#s5-an-explicit-rejected-key-cannot-fall-back-to-an-unrelated-agent-key)
runs a real SFTP list with an untrusted `--ssh-key` and a trusted key in a
private agent. It fails with `auth/failed`; selecting the trusted key or leaving
the key unset succeeds. Covered by `test/integration/ssh-identity.test.ts`.

### S7. A password with no SSH key uploads over 60 KB

`$PW_USER` has a password and no SSH key, and `$BIG` is over 1 MB. The host
OpenSSH runs with an empty config and no agent.

```bash
centrs transfer 127.0.0.1 --port $SSH_PORT --username $PW_USER --password $PW_PASS --insecure --via sftp upload $BIG centrs-pw.bin --json
centrs transfer 127.0.0.1 --port $SSH_PORT --username $PW_USER --password $PW_PASS --insecure upload $BIG centrs-pw.bin --force --json
```

Envelope: `ok: true`, `data.method="sftp"`; the second also warns
`transport/auto-method`. The device file has the sha256 of `$BIG`. The whole
transfer is one password login. centrs prints the password nowhere and puts it
in the arguments of no program it starts, and no helper file is left behind.
Your own `--password` is still visible in the `centrs` command line; use
`--password-file` or `CENTRS_PASSWORD` to avoid that.

### S8. RouterOS password policy, and the key path that works

With RouterOS's default `/ip ssh password-authentication=yes-if-no-key`, and
`$KEY.pub` installed for `$PW_USER` by `/user ssh-keys import`, RouterOS stops
offering password login to that user, so S7's call without the key fails:

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $PW_USER --password $PW_PASS --insecure list --json
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $PW_USER --ssh-key $KEY --insecure list --json
```

The first exits 1 with `error.code="auth/failed"`,
`error.context.loginsTried=["agent-or-config"]`,
`error.context.passwordNotSent="not-offered"`, a remediation naming
`yes-if-no-key`, and the resolved meta — `meta.via="ssh"`,
`meta.target.host`/`port`, `meta.settings.password={kind:"cli",key:"password"}`,
`meta.operation.auth={username:$PW_USER,passwordProvided:true}`. `tips` is
`tip/sftp-password-not-used` then `tip/transfer-password-transport`; text output
lists the same tips. The second is `ok: true`. With `/ip ssh set
password-authentication=yes`, password login succeeds again with the key still
installed.

### S9. Group policy refusals are not auth failures

Each user holds the installed `$KEY`, and a password is passed too:

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $USER_NO_WRITE --password $PW_PASS --ssh-key $KEY --insecure upload $SRC centrs-391.txt --json
```

| User's group policy | Verb | `error.code` |
| ------------------- | ---- | ------------ |
| `ssh,ftp,read` (no `write`) | `upload`, `mkdir` | `routeros/command-failed`, `tips: []` |
| `ssh,read,write` (no `ftp`) | `list` | `routeros/session-closed` (SSH disconnect reason 7) |
| `ftp,read,write` (no `ssh`) | `list` | `auth/failed` |

Only OpenSSH's pre-login `Permission denied (publickey…)` is `auth/failed`; a
bare `Permission denied` after login is a policy refusal, so no password tips
are attached. S8 and S9 are covered by
`test/integration/ssh-auth-policy.test.ts`, and S7 and S10–S13 by
`test/integration/sftp-password.test.ts`.

### S10. `--quickchr` on a default machine

A machine started without secure login has `admin` with an empty password and no
verified key.

```bash
centrs transfer --quickchr $NAME upload $BIG centrs-lab.bin --json
```

Envelope: `ok: true`, `meta.settings.password.kind="provider"`. No agent or
configured SSH key is offered.

### S11. A wrong password is one attempt

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $PW_USER --password wrong --insecure list --json
```

Exit 1, `error.code="auth/failed"`,
`error.context.loginsTried=["agent-or-config","password"]`. The router logs one
login failure.

### S12. A rejected `--ssh-key` does not fall back to the password

```bash
centrs transfer 127.0.0.1 --via sftp --port $SSH_PORT --username $PW_USER --password $PW_PASS --ssh-key $OTHER_KEY --insecure list --json
```

Exit 1, `error.code="auth/failed"`, `error.context.loginsTried=["ssh-key"]`,
`error.context.passwordNotSent="ssh-key-selected"`.

### S13. A jump host does not get the router's password

The host OpenSSH config sets a `ProxyJump` whose host asks for a password.

```bash
centrs transfer $TARGET --via sftp --username $PW_USER --password $PW_PASS list --json
```

Exit 1, `error.code="auth/failed"`,
`error.context.passwordNotSent="other-prompt"`. The same holds when the jump host
has the router's address on another port, so both ask with the same prompt.

## Target selection (fan-out)

These exercise the shared target-selection grammar
([`docs/CONSTITUTION.md` → Target selection grammar](../../docs/CONSTITUTION.md#target-selection-grammar)),
run by `test/integration/transfer-fanout.test.ts`. `$CDB` has two records in group
`fanout-chr`: record 0 is the live CHR (comment fact `role=edge`, seeded with
`fanout-test.txt`) and record 1 is an unreachable REST URL (`role=core`). Note the
**verb-keyword boundary**: targets/selectors precede the verb.

### F1. Group fan-out of a read verb (`list`)

```bash
centrs transfer --group fanout-chr list --via rest --cdb-file $CDB --json
```

`ok: true`, `data.summary = { total: 2, ok: 1, failed: 1 }`, targets ordered by
`recordIndex`, `meta.operation.kind = fanout`; the unreachable target is an inner
`ok: false`. Exit `2`.

### F2. Empty / unknown group

```bash
centrs transfer --group no-such-group list --via rest --cdb-file $CDB --json
```

`ok: true`, `data.summary = { total: 0, ok: 0, failed: 0 }`,
`warnings` include `cdb/empty-group`. Exit `0`.

A write verb (`upload`, `remove`, `mkdir`, `copy`) over the same group is an
outer error, with or without `--yes` (#460):

```bash
centrs transfer --group no-such-group remove fanout-test.txt --via rest --cdb-file $CDB --yes --json
```

`ok: false`, `error.code` `cdb/empty-group`. Exit `1`.

### F3. `--where` device-class selector (subset)

```bash
centrs transfer --where role=edge list --via rest --cdb-file $CDB --json
```

Selects only record 0: `data.summary = { total: 1, ok: 1, failed: 0 }`,
`meta.operation.selection.where = ["role=edge"]`, exit `0`.

### F4. `download` fan-out into `--out-dir`

```bash
centrs transfer --group fanout-chr download fanout-test.txt --out-dir ./downloads --via rest --cdb-file $CDB --json
```

Each reachable target writes one file into `./downloads`, named by its CDB identity
(collision-safe, keeping the remote extension). `data.summary = { total: 2, ok: 1,
failed: 1 }`, exit `2`; the ok target's inner `data.local` is the written path.

### F5. Mutating fan-out (`remove`) without `--yes` is refused

```bash
centrs transfer --group fanout-chr remove fanout-test.txt --via rest --cdb-file $CDB --json
```

A mutating fan-out is gated once up front: `ok: false`,
`error.code = usage/confirmation-required`, the summary names the blast radius
(`2 router(s)`), exit `1`. Nothing is removed. Add `--yes` to fan the write out.

### F6. `download` fan-out without `--out-dir` is refused

```bash
centrs transfer --group fanout-chr download fanout-test.txt --via rest --cdb-file $CDB --json
```

N devices cannot share one local path: `ok: false`,
`error.code = usage/conflicting-flags`, exit `1`. Pass `--out-dir <dir>`.

## Pending transports (contract defined; flips when the transport lands)

### P2. `--via scp` (follow-on pass after sftp)

```bash
centrs transfer $R upload $SRC centrs-up.txt --via scp --username $U --password $P --json
```

Envelope: `ok: false`, `error.code="usage/not-implemented"`.

### P3. `--via fetch` (deferred, explicit-only)

```bash
centrs transfer $R upload $BIG centrs-up.bin --via fetch --username $U --password $P --json
```

Envelope: `ok: false`, `error.code="usage/not-implemented"`.

### P4. `--via ftp` without the unsafe-protocol opt-in

`ftp` is cleartext, so it is gated behind `ALLOW_UNSAFE_PROTOCOLS=ftp` and never
chosen silently.

```bash
centrs transfer $R upload $SRC centrs-up.txt --via ftp --username $U --password $P --json
```

Envelope: `ok: false`, the error reports the protocol is gated (the cleartext-FTP
opt-in is absent). When `ALLOW_UNSAFE_PROTOCOLS=ftp` is set but the method is not
yet built, it is `usage/not-implemented` instead.

## quickchr targets (#134)

`$NAME` is the machine name of a running quickchr-managed CHR. Host/port/auth
come from the live descriptor. Covered by
`test/integration/quickchr-target.test.ts`.

### Q1. `list` over the descriptor's REST service

```bash
centrs transfer --quickchr $NAME list --json
```

Envelope: `ok: true`, `meta.target.source.kind=provider`.

### Q2. `--via sftp` uses the key or password quickchr vouches for

```bash
centrs transfer --quickchr $NAME list --via sftp --json
```

When the descriptor's SSH endpoint advertises a **usable** batch-capable auth
mode (`agent-or-config`, or `private-key` together with a verified
`privateKeyPath` — a bare `private-key` mode with no path does not count), the
list succeeds over sftp: `meta.via=ssh` (the protocol id, as in every sftp
transfer), `meta.target.source.kind=provider`,
`meta.settings.insecure` provider-sourced, and the key path (when one is
handed over) carried as a provider-sourced `sshKey`. Without a usable mode it
logs in with the machine's stored password (S10). When there is none either, the
envelope is `ok: false` with
`error.code=quickchr/ssh-auth-unavailable` and exit code 1 — a typed gate,
**never** a prompt and never a silent fallback to REST. When the
descriptor has no SSH service, or marks it unavailable, the code is
`quickchr/unsupported-via` instead: the machine has no SSH to provision a key
for.

## CDB record `via=` (#591)

A record's `via=` names a transport, shared with `execute`; transfer maps it
to a method (`ssh`→`sftp`, `rest-api`→`rest`, `native-api`→`native`). `$CDB`
holds one record for `127.0.0.1` whose comment is
`via=ssh port=$SSH_PORT ssh-key=$KEY insecure=true`; the key is imported as
in the sftp section. C1–C2 are covered by
`test/integration/transfer-cdb-via.test.ts`; C3–C4 are offline error
contracts covered by `test/unit/transfer.test.ts`
(`resolveTransferRequest takes the CDB record's via=`).

### C1. A `via=ssh` record runs execute over ssh and transfer over sftp

```bash
centrs execute 127.0.0.1 --cdb-file $CDB /system/identity/print --json
centrs transfer 127.0.0.1 --cdb-file $CDB upload $SRC centrs-591.txt --json
```

Both `ok: true` with `meta.via="ssh"`, and no `--via` on either. The
transfer's `meta.settings.via` is `{kind: "comment-kv", key: "record:0:via"}`.

### C2. Download from the same record, with and without `--via sftp`

```bash
centrs transfer 127.0.0.1 --cdb-file $CDB download centrs-591.txt $TMP/c2-auto.txt --json
centrs transfer 127.0.0.1 --cdb-file $CDB --via sftp download centrs-591.txt $TMP/c2-sftp.txt --json
```

Both `ok: true`, `meta.via="ssh"`; each file is byte-identical to `$SRC`.
`--via ssh` is accepted as the same method as `--via sftp`.

### C3. A record transport that cannot carry files

A record with `via=mac-telnet` (or `romon`, `snmp`, `winbox-terminal`,
`mndp`, `btest`) and no `--via`: `ok: false`, `error.code=settings/invalid-via`,
`error.context.source="record:N:via"`, and the remediation suggests
`--via sftp`, `--via rest` or `--via native`. An explicit `--via` wins over
the record and the transfer proceeds.

### C4. A `via=rest-api` record does not auto-hop a large upload

A `via=rest-api` record uploading more than 60 KB with no `--via`:
`ok: false`, `error.code=transport/unsupported-operation`, nothing sent. The
remediation names `record:N:via` and suggests `--via sftp`, matching a
pinned `--via rest`.

## `via` aliases (#131)

### A1. An alias picks the method and its TLS

`$WWW_SSL_PORT` and `$API_SSL_PORT` are CHR host forwards to `www-ssl` and
`api-ssl`, which have a self-signed certificate.

```bash
centrs transfer 127.0.0.1 --via https --port $WWW_SSL_PORT --insecure list --username $U --password $P --json
centrs transfer 127.0.0.1 --via api-ssl --port $API_SSL_PORT --insecure list --username $U --password $P --json
```

Both `ok: true`, with `meta.via="rest-api"` and `meta.via="native-api"`. Mapped
to `test/integration/via-aliases.test.ts`, which also runs `rest`, `http`,
`www`, `www-ssl` and `api`.

### A2. A record's `via=https` stays on HTTPS

A record saved with `via=https` uses HTTPS with no `--via`, with `--via rest`
and with `--via auto`; `--via http` overrides it. Offline contract, covered by
`test/unit/transfer.test.ts`.

## Per-service CDB ports (#618)

### SP1. REST, native and SFTP uploads use their own service ports

`$CDB` holds a `127.0.0.1` record with `www-port=$WWW_PORT`,
`api-port=$API_PORT`, `ssh-port=$SSH_PORT`, and legacy `port=1`.
The ports are CHR host forwards; `$KEY.pub` is imported for the saved user,
and `$SRC` is a small local text file.

```bash
centrs transfer 127.0.0.1 --via rest --cdb-file $CDB upload $SRC centrs-618-rest.txt --json
centrs transfer 127.0.0.1 --via native --cdb-file $CDB upload $SRC centrs-618-native.txt --json
centrs transfer 127.0.0.1 --via sftp --ssh-key $KEY --insecure --cdb-file $CDB upload $SRC centrs-618-sftp.txt --json
```

All succeed; `meta.target.port` is the matching host port and
`meta.settings.port.key` is `record:0:www-port`, `record:0:api-port`, or
`record:0:ssh-port`. Mapped to `test/integration/cdb-service-ports.test.ts` →
`transfer over REST, native and SFTP reads the matching key`.
