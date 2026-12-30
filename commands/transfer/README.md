# transfer

Copy files to and from a RouterOS device, and manage device files.

Status (agrees with `docs/MATRIX.md`): `CHR-passed` for `rest-api` / `native-api`
and for `ssh`/**sftp** (`src/transfer.ts`, `src/cli/transfer.ts`,
`src/protocols/sftp.ts`). `test/integration/transfer.test.ts` is green against a
real CHR 7.23.1 (110 assertions): the rest + native round-trip, list + filters,
validate-before-write, device file management (mkdir/copy/remove), leading-slash
normalization, the >60 KB REST-write rejection, the error contract, the
stdin/stdout/default-local forms (examples 8–10, driven through the real CLI
binary via the subprocess harness `test/integration/cli-process.ts`), the native
`N1`–`N4` mirror, the sftp `S1`–`S5` round-trip (key-auth, the >60 KB upload REST
cannot do, list/mkdir/remove), and example 17 (chunked REST read of an
sftp-seeded >60 KB file) — confirming the `/file`
`get`/`set`/`add`/`copy`/`remove` wire shapes and the SFTP subsystem on real
RouterOS. Unit coverage is `test/unit/transfer.test.ts`. **sftp** is the first SSH
consumer — a self-contained SFTP transfer client over the host OpenSSH `sftp`
subsystem. `scp` and `fetch` are **designed but deferred** past this pass.
Multi-target fan-out is built (see **Target selection**, examples F1–F5).

## Intent

`transfer` is centrs's file verb. Direction is explicit in the sub-verb —
`upload` is host → device (the WinBox "upload files" direction), `download` is
device → host. It honors the same `<router>` resolution, credentials, envelope,
and settings as every other command (see [`docs/CONSTITUTION.md`](../../docs/CONSTITUTION.md)
for identity/CDB resolution and the result envelope). Large transfers are exempt
from the REST 60 s timeout cap because they do not ride a single REST request.

centrs does not pick one method for you and hope; it picks the **cheapest method
that can carry this file in this direction**, reports the choice in
`meta.via`, and never silently crosses an explicit `--via`. See *Method
selection*.

## Synopsis

```text
centrs transfer <router> upload   <local> [<remote>] [flags]
centrs transfer <router> download <remote> [<local>] [flags]
centrs transfer <router> list     [<path>] [flags]
centrs transfer <router> remove   <remote> [flags]
centrs transfer <router> mkdir    <remote> [flags]
centrs transfer <router> copy     <remote-src> <remote-dst> [flags]   # on-device
```

- `<router>` — IP, DNS, MAC, or CDB-resolved name. See constitution: identity.
- `<local>` — a host path, or `-` for stdin (`upload`) / stdout (`download`), so
  `transfer` composes in shell pipelines. If omitted, `download` writes the
  remote basename into the current directory.
- `<remote>` — a RouterOS file path (e.g. `flash/fw.rsc`). If omitted on
  `upload`, centrs uses the **local basename**. *(Planned: prefer the device's
  `flash` disk — `flash/<basename>` — when one is present.)*
- Remote paths match RouterOS exactly — no path rewriting. RouterOS file names
  carry **no leading slash** (`/file/print` shows `flash/fw.rsc`), but the
  `/file/add name=/flash/…` form *accepts* one, so centrs accepts a leading `/`
  for ergonomics and **normalizes it away** to the canonical no-slash form used
  on the wire (REST `/file` keys and SFTP paths both want it stripped).
  `flash/fw.rsc` and `/flash/fw.rsc` are the same target.
- Reboot-persistence: on devices that have a `flash` disk, anything stored
  **outside** `flash/` lives on a RAM disk and is lost on reboot — so prefer an
  explicit `flash/…` remote on such devices. CHR has no `flash` disk —
  everything persists. *(Planned: detect a `type=disk name=flash` row to default
  omitted uploads into `flash/` and warn on an explicit non-`flash/` path;
  centrs never silently relocates an explicit path.)*

`list` is thin sugar over `retrieve <router> /file` (a `/file/print` menu read),
rendered for humans (human-readable sizes, `flash/` tree, `.npk` package
metadata). For RouterOS-side row queries beyond `--type` / `--name`, use
`retrieve /file --query` directly.

### Top-level shortcuts

`upload` and `download` are also promoted to **top-level command aliases** for the
two highest-frequency operations, so the router stays the first positional:

```text
centrs upload   <router> <local> [<remote>] [flags]   →  centrs transfer <router> upload   <local> [<remote>]
centrs download <router> <remote> [<local>] [flags]   →  centrs transfer <router> download <remote> [<local>]
```

They are pure aliases (identical flags, envelope, and validation); help and docs
show the canonical `transfer …` form, and the shared "did you mean?" / level-aware
help applies. Only `upload`/`download` are promoted — `list`/`remove`/`mkdir`/
`copy` stay under `transfer` because those verbs would be ambiguous at the top
level (every command can list or remove something).

## Method selection

The RouterOS file plumbing is asymmetric, so the default is direction- and
size-aware. Grounding: [Files](https://help.mikrotik.com/docs/spaces/ROS/pages/2555971/Files),
[Fetch](https://help.mikrotik.com/docs/spaces/ROS/pages/8978514/Fetch).

| Method (`--via`) | Grid transport | download (device → host) | upload (host → device) |
| ---------------- | -------------- | ------------------------ | ---------------------- |
| `rest` / `native` | rest-api / native-api | small via `/file/get … contents` (**≤ 60 KB**); **large via chunked `/file/read offset chunk-size≤32768`** | **`/file/set contents=` ≤ 60 KB only** — no chunked write |
| `sftp` (default secure) | ssh | any size | any size |
| `scp` | ssh | any size | any size |
| `fetch` *(deferred, upload-only)* | rest-api/native-api + inbound HTTP | chunked `/file/read` (router PUT fails: `only [s]ftp modes support upload`, #548) | router GETs from centrs (`url=http://centrs/… dst-path=…`) |
| `ftp` *(gated)* | ftp | any size | any size |

Auto-selection (no `--via`):

- **download** — `rest`/`native` for everything (chunked `/file/read` scales to
  any size with no SSH service required); fall back to `sftp` only if the REST
  family is unreachable.
- **upload ≤ 60 KB** — `rest`/`native` (`/file/set contents`); one round trip, no
  SSH needed.
- **upload > 60 KB** — `sftp`. The REST family cannot write past 60 KB, and
  `fetch` is the only REST-family way to push a large file without SSH — but it
  needs inbound reachability we can't assume, so it is **explicit-only** (see
  below), never auto-selected.

Every auto hop is reported in `meta.warnings` with its reason. An explicit
`--via` is never silently downgraded: if you pin `--via rest` and ask to upload a
2 MB file, centrs fails with `transport/unsupported-operation` (REST cannot write
past 60 KB) rather than quietly switching to sftp. `scp`, `fetch`, and `ftp` are
explicit-only; `ftp` additionally requires `ALLOW_UNSAFE_PROTOCOLS=ftp` because
it is cleartext.

The method resolves `--via` → `CENTRS_TRANSFER_VIA` → the CDB record's `via=`
preference → config → auto ([constitution: settings](../../docs/CONSTITUTION.md)).
A record's `via=` names a *transport* (shared with `execute`), so transfer maps
it to a method (#591):

| CDB / `--via` transport name | Transfer method |
| --- | --- |
| `ssh` | `sftp` |
| `rest-api` (also `--via rest`, `http`, `https`) | `rest` |
| `native-api` (also `--via native`, `api`, `api-ssl`) | `native` |
| `mac-telnet`, `romon`, `winbox-terminal`, `snmp`, `mndp`, `btest` | none — `settings/invalid-via` |

`transfer` reads `CENTRS_TRANSFER_VIA`, not `CENTRS_VIA`, and `--via rest` does
not infer HTTPS from `--port 443`: use `--via https` or an `https://` target.

`--via ssh` (and `CENTRS_TRANSFER_VIA=ssh`) is accepted as an alias of
`sftp`. A record whose `via=` cannot carry files fails `settings/invalid-via`
naming the record, rather than being ignored; pass `--via sftp|rest|native`
for that transfer. A record `via=` holds a transport id or one of its
[aliases](../../docs/CONSTITUTION.md#protocol-selection): other method names
(`sftp`, `native`, `ftp`) and unknown values are rejected when the record is
read (`cdb/invalid-option` warning) and leave the method on auto. A record
preference is a setting, not an auto hop: a `via=rest-api` record uploading
more than 60 KB fails `transport/unsupported-operation` like a pinned
`--via rest` does, and the remediation names the record. The endpoint and
credentials still come from the same record; the mapping never selects a
different one. A record's `port=` travels with a `--via` pin, so if the
record's port belongs to another service, point `--port` at the pinned one.

**File contents are bytes on `rest`/`native`.** RouterOS carries `/file`
contents as raw bytes on both wires — REST puts bytes 0x80–0xff unescaped in the
JSON string, so the body is not UTF-8 — and stores the UTF-8 encoding of every
JSON code point it receives (CHR 7.23.7 + 7.24.5, #404). So the `/file`
`get`/`read`/`set` calls run in the adapters' `binary` mode: each byte is one
string code unit (Node `Buffer` latin1 — not WHATWG `TextDecoder("latin1")`,
which is windows-1252), and a file name in those calls is sent as its UTF-8
bytes. Every other command stays UTF-8 text.

> Future methods documented so callers know the capability exists, behind an
> explicit `--via`: `/system/smb` (not enabled by default) and `rose-storage`
> (`rsync`/`nfs`/`nvme-over-tcp`/`iscsi`, needs `rose-storage.npk`).

### SFTP login

1. A selected SSH key (`--ssh-key`, `CENTRS_SSH_KEY`, CDB `ssh-key=`) is used
   alone. If the router refuses it, the transfer fails.
2. Otherwise the SSH agent and `~/.ssh/config` are tried.
3. If that login is refused and a password was resolved, one more connection logs
   in with the password only. The rest of the transfer shares that connection,
   because RouterOS refuses even a correct password after about 10 quick logins.
   Steps 2 and 3 use two of them, so five transfers in a row worked and the
   sixth was refused (CHR 7.24.8 + 7.25.3). Use an SSH key for many transfers.

The password goes only to the router's own password prompt, so a `ProxyJump`
host needs its own key login. `PasswordAuthentication no` in your OpenSSH
configuration is respected; a `--quickchr` target reads no OpenSSH configuration
at all, so nothing there can redirect its login. A `--password-file` is read only at step 3. Password
login needs OpenSSH 8.4 or later and is not available on Windows yet; there, use
an SSH key. Each case where the password is not sent has its own reason in
[`auth/failed`](../../docs/errors/auth/failed.md).

On a first connection the router's host key is accepted on trust, and the
password follows. A changed host key fails before any password is sent.

### SFTP vs SCP (why sftp is the SSH default)

RouterOS supports both over its SSH server, and MikroTik documents both — their
container guides use `sftp admin@<router>` to push/pull config files
([example 1](https://help.mikrotik.com/docs/spaces/ROS/pages/172294200/Container%2B-%2Bfreeradius%2Bserver),
[example 2](https://help.mikrotik.com/docs/spaces/ROS/pages/169246787/Container%2B-%2Bmosquitto%2BMQTT%2Bserver)),
while the [CHR-ProxMox guide](https://help.mikrotik.com/docs/spaces/ROS/pages/48660553/CHR%2BProxMox%2Binstallation)
uses `scp`. centrs makes **sftp the default and the primary investment**; `scp`
is an explicit `--via scp` escape hatch. The reason is capability, not taste:

- **SFTP is a real protocol** — `stat`, `readdir`, partial reads/writes, `mkdir`,
  `remove`, `rename`. Those are exactly what centrs's feature set needs: the
  validate-before-write existence check (`stat` the target) and the
  `list`/`remove`/`mkdir` verbs all fall out of SFTP. (`--verify size` is still
  supported over sftp — it just trusts the SFTP transfer guarantee rather than
  re-reading a settled size, since RouterOS's `ls -l` has no reliable size column;
  see *Integrity*.)
- **SCP is a dumb byte-stream** — no stat, no listing, no existence check; it just
  blasts bytes and truncates on collision. An `--via scp` upload therefore
  **cannot do the existence check itself** and would need a side-channel REST/SFTP
  `stat` anyway — so `--via scp` skips the refuse-overwrite guard unless REST is
  also reachable, and `--verify` degrades to `off` (warned). scp buys only a
  marginally lighter single-file stream, irrelevant under the CHR 1 Mb/s cap.
- **Direction of the ecosystem** — OpenSSH deprecated the legacy SCP wire protocol
  (9.0, 2022); modern `scp` rides SFTP underneath, so the reliable SSH file channel
  is the **SFTP subsystem**, not an exec-driven copy. (RouterOS's SSH server has no
  pseudo-tty, but a single-line `ssh user@host "<command>"` *does* run and return
  clean output — that path drives `execute / ssh`, see `commands/execute/README.md`;
  it is not a file-transfer channel.)

## Flags

Implemented flags are generated from the CLI metadata into
[`docs/CLI.md` → transfer](../../docs/CLI.md#transfer); this file does not
duplicate that table. Behavior notes the generated reference cannot carry:

- `--force`/`--overwrite` skips the existing-**device**-destination check of
  `upload`, `mkdir` and `copy`, which by default refuse an existing target
  with `usage/target-exists` (see *Validation*). `upload` then overwrites the
  file; `mkdir` and `copy` still run as RouterOS's own `/file` commands.
  `download` replaces an existing **local** file without `--force`, as
  `curl -o` and `scp` do (#406). The local file is written only after the
  whole remote read completes and, under the default `--verify size`, matches
  the device's size, so a failed read or a size mismatch leaves an existing
  file untouched. The write itself is not atomic: a local write that fails
  part-way can leave the file truncated.
- `--verify` details and the sftp size caveat are in *Integrity*.
- `--timeout`: `rest`/`native` are per-request ≤ 60000 ms (a chunked read is
  many short requests, each capped); `sftp` accepts longer for a single large
  transfer.
- `--ssh-key` is the same `sshKey` setting as `terminal`/`execute`
  (`CENTRS_SSH_KEY`, CDB `ssh-key=`); when unset, the ssh-agent /
  `~/.ssh/config` is used. A selected key adds `IdentitiesOnly=yes` to exclude
  unrelated agent keys; explicit OpenSSH `IdentityFile` entries still apply.
  See `commands/terminal/README.md`.
- Over `sftp`, `--password` (or any other password source) is used when no
  `--ssh-key` is selected and the agent / `~/.ssh/config` login is refused. See
  *SFTP login*.
- `--insecure` adds a `transport/insecure-trust` warning (constitution:
  transport trust).
- `--quickchr` resolves host/port/auth from the live `@tikoci/quickchr`
  (0.5.4+, optional dependency) descriptor. `--via sftp` uses the verified SSH
  key the descriptor offers, else the machine's stored password (an empty one
  included), else fails `quickchr/ssh-auth-unavailable`. It never offers your
  own keys: not the agent's, and not an `IdentityFile` from your OpenSSH
  configuration. A
  name quickchr refuses to look up is
  [`quickchr/lookup-failed`](../../docs/errors/quickchr/lookup-failed.md).

### Designed, not implemented

Spec-tier flags with no implementation yet — today they fail as unknown flags:

| Flag | Designed behavior |
| ---- | ----------------- |
| `--advertise-host <host>` / `--advertise-port <n>` / `--bind <addr>` | `fetch` only *(deferred)*: the host/IP/port centrs advertises in the fetch URL and the local bind address. Default: auto-detect the local IP on the route to the router; ephemeral port; single-use random URL token. |
| `--resolve <none\|arp>` | Resolve a MAC-address target to an IP via the host ARP cache. Default `none`. |

## Target selection

`transfer` runs the **same** verb across a multi-target selection over the shared
grammar (multiple `<router>` positionals, repeatable `--group`/`--where`, the geo
selectors `--near`/`--bbox`, `--all`, `--default`). The grammar, the locked
`FanoutData` envelope, the record-order
reassembly, and the granular **0/2/1 exit code** are normative in
[`docs/CONSTITUTION.md` → Target selection grammar](../../docs/CONSTITUTION.md#target-selection-grammar).

The positional **boundary is the verb keyword** (`upload`/`download`/`list`/
`remove`/`mkdir`/`copy` or an alias): positionals **before** it are fan-out
targets, the verb and its paths follow (`transfer r1 r2 download /flash/log.txt
--out-dir ./logs`). A single positional target with no selector stays
single-target. On the top-level `upload`/`download` alias the verb is fixed, so
its positionals are paths — positional fan-out targets are not expressible there;
fan-out comes from a selector flag.

In the verb form, the `--host` **flag** with no positional before the verb is the
single target (`transfer --host 192.0.2.10 list`), with no CDB lookup.
`CENTRS_HOST` never stands in for `<router>`. The `upload`/`download` aliases
still read their first positional as the target, since their optional second
path makes a count ambiguous.

Two transfer-specific rules:

- **`download` fan-out requires `--out-dir <dir>`.** N devices cannot share one
  local path, so each target's file is written into the directory, named by its
  CDB identity (collision-safe — same-label targets are disambiguated by record
  index — and keeping the remote file's extension). Each inner envelope records
  its per-target local path.
- **`upload`/`remove`/`mkdir`/`copy` are device writes**, so a fan-out of them is
  gated by **`--yes`**, confirmed once up front; without it the error names the
  blast radius (how many routers). `download`/`list` only read the device.

## Integrity

`--verify size` (default) over `rest`/`native` reads the settled `/file` size
after the transfer and compares it to the byte count centrs moved. Over **sftp**,
RouterOS's `ls -l` reports no reliable byte size (CHR 7.23.1), so `--verify size`
instead trusts the SFTP transfer guarantee — a partial `put`/`get` errors — rather
than re-reading a size. Two RouterOS facts shape the `/file`-size path:

- **NAND write-back** delays the flush up to ~40 s on some devices, so the size
  may read short immediately after an upload. centrs does a single post-write
  `/file/print` size probe today. *(Planned: a brief poll/retry to absorb the
  write-back window before declaring a mismatch.)*
- **Transparent compression**: the `/file` menu reports the *uncompressed* size
  (compression only shows up in `/system/resource` free space), so size-compare
  against the uncompressed byte count we sent stays valid.

A confirmed shortfall (clear truncation after the poll window) is
`transport/incomplete-transfer`. So is an upload whose result RouterOS cannot
show at all (no row and no size): the write was sent, but nothing confirms it.
A download of a file RouterOS reports no size for fails the same way, before
anything is written locally. Over REST and native API, `verified: "size"` is
never claimed without an observed size (#636). `--verify checksum` is stronger
but only where RouterOS exposes a usable digest; otherwise it degrades to
`size` with a warning.

## Output shape

The downloaded/uploaded bytes go to disk (or stdout for `download -`); the
envelope carries transfer *metadata*, not file contents.

```ts
{
  ok: true,
  data: {
    op: "upload",                 // upload | download | list | remove | mkdir | copy
    remote: "flash/fw.rsc",
    local: "./fw.rsc",            // null for list/remove/mkdir/copy
    bytes: 1048576,
    verified: "size",             // size | checksum | off
    durationMs: 1840
  },
  warnings: [],                   // e.g. auto-method hops, insecure-trust
  meta: { target, via: "ssh", settings, validation, timing }  // via is the grid transport: rest-api | native-api | ssh
}
```

`list` returns `data` as the `/file` row array (same shape as
`retrieve /file`). Fanout returns the shared one-outer-envelope form documented
in `commands/retrieve/README.md` (Group fanout): `ok` reports orchestration
success, per-target results live in `data.targets`.

## Validation

`transfer` validates what it can locally first — conflicting flags
(`usage/conflicting-flags`), a missing local source on `upload`, a `download`
destination whose parent directory is missing or that is itself a directory
(`input/local-destination`; centrs does not create directories), a `--via rest`
upload that exceeds 60 KB (`transport/unsupported-operation`). The
**refuse-overwrite** guard protects device files and is a real precondition
probe, not a local check: unless `--force`, centrs `stat`s the device
destination (SFTP `stat`, or `/file/print` for the REST family) and fails with
`usage/target-exists` if it is already there. A `download` overwrites its local
destination (see *Flags*).
This is the "validate before write" gate applied to files — see constitution:
validation is the product.

The `/file` menu path is fixed, so there is no `/console/inspect` path/attribute
gate as in `retrieve` / `execute`; RouterOS's own menu errors (missing remote
file, permission denied) map to `routeros/*`, and SFTP/SCP/fetch errors map to
`transport/*` and `auth/*`.

Over `rest`/`native` the probe reads `/file print` first. That listing omits
the files under a container's root directory (it shows the root itself, type
`container store`, but none of its children; CHR 7.25.1 and 7.24.6), so when
no row matches, centrs asks for the pathname directly
(`/file/get .id=<path> value-name=size`). RouterOS answers that for those
files, and centrs then reads, overwrites and removes them by pathname. A
missing pathname (REST 404, native `no such item`) is absence; any other error
on that probe is reported as itself (#636). `transfer list` still shows only
what `/file print` shows.

`meta.validation` reports that existence probe as one `device` stage. `list`
runs no probe, so it is not a gate: its `meta.validation` is
`{ enabled: false }`, on success and on failure (#535).

A failure **after** target resolution keeps what resolution found: the error
envelope carries the resolved `meta.target` (host, port, identity, sources),
`meta.via`, the setting sources in `meta.settings`, and `meta.operation`
(including `auth.username` / `auth.passwordProvided` — provenance, never the
secret). This holds for single-target runs and for each fan-out member. A
failure before resolution (bad shape, unknown target) keeps only
`meta.target.input`. An sftp `auth/failed` names the logins used in
`error.context.loginsTried`. With a resolved password that was not sent, it adds
`error.context.passwordNotSent` and `tip/sftp-password-not-used`, plus `tip/transfer-password-transport` unless the
upload is known to exceed the rest/native write cap — advice only, never a
fallback across a pinned `--via` (examples S7–S13). Only OpenSSH's pre-login
refusal is `auth/failed`: a user whose group lacks `write` logs in and gets
`routeros/command-failed` for upload/mkdir/remove, and one lacking `ftp` gets
`routeros/session-closed` (SSH disconnect reason 7) — example S9.

**Error codes reuse existing namespaces — `transfer` adds no namespace of its
own.** Everything specific to transfer fits `usage/*` (`usage/target-exists`),
`transport/*` (`transport/unsupported-operation` for the REST 60 KB write cap,
`transport/incomplete-transfer` for a verified shortfall), `routeros/*`,
`auth/*`, and `validation/*`. The `fetch` method's inbound-reachability failure
has no code yet; it gets one, with its page, when `fetch` is built. A new
code is only justified where the *semantics* are genuinely file-transfer-specific
and not already expressible in those namespaces.

## Decided (2026-06-10)

- **Verbs are `upload` / `download` / `list`** (+ `remove` / `mkdir` / `copy` for
  device file management). Direction is explicit in the sub-verb; `upload` =
  host → device per WinBox wording. **`copy` needs RouterOS ≥ 7.23beta2**:
  server-side copy rides the REST `/file/copy` endpoint, first seen in 7.23beta2;
  earlier RouterOS (e.g. 7.21.x long-term) returns `no such command` (the
  integration test gates the `copy` example on the running version).
- **Method selection is size/direction-aware** (table above), superseding the
  earlier "sftp is always the default" decision. REST/native carry small writes
  and all reads (reads scale via chunked `/file/read`); sftp carries large
  uploads. This updates the constitution's protocol-selection row.
- **sftp is the SSH default, scp is `--via scp` only** — sftp's `stat`/`readdir`/
  partial ops are what enable the existence check, `--verify`, and
  `list`/`remove`/`mkdir`; scp can't do those and degrades the overwrite guard and
  `--verify`. See *SFTP vs SCP*.
- **Remote paths match RouterOS** (no rewriting); a leading `/` is accepted but
  normalized away to the canonical no-slash wire form. The omitted-`<remote>`
  default uses `flash/` on devices that have a flash disk.
- **`upload` / `download` are also top-level command aliases** (`centrs upload
  <router> …`), the only sub-verbs promoted to the top level.
- **Error codes reuse existing namespaces** — no `transfer/*` namespace; new codes
  only where the semantics are genuinely transfer-specific.
- **`fetch` (centrs-as-HTTP-server + `/tool/fetch`) is explicit-only and
  deferred** — designed here, built after sftp + REST land. It is the only
  REST-family way to push a > 60 KB file without SSH, but needs inbound
  reachability (router → centrs), so it is never auto-selected.
- **v1 includes** device file management (`remove`/`mkdir`/`copy`), integrity
  verification (`--verify`), and stdout/stdin piping (`-`). **Directory /
  recursive transfer is a later phase.**
- **CI proof is a small-file round-trip**, not a throughput stress test — the
  free CHR license caps throughput at 1 Mb/s.

## Definition of done

`CHR-passed` only when every line in `examples.md` runs green against a real CHR
through `bun run test:integration` (one example ↔ one assertion). Disabling
validation to reach green is forbidden. See `docs/CONSTITUTION.md` for the full
done rule. The first coded pass targets `rest`/`native` (no SSH dependency);
`sftp`/`scp` advance with the SSH transport; `fetch` and `ftp` follow.

## Notes for future cells

- **fetch design (deferred).** centrs starts an ephemeral single-use HTTP server
  (random URL token, bound to the interface facing the router) and drives the
  router with `/tool/fetch` over `rest`/`native`. **upload**: serve the local
  file, `fetch url=http://<advertise>/<token> dst-path=<remote>` → router GETs.
  **download** stays on chunked `/file/read`: router PUTs fail with `only
  [s]ftp modes support upload` (#548), and HTTP `http-data` caps at 60000
  bytes, so the PUT half cannot carry files. Open questions: advertise-host
  auto-detection behind NAT, HTTP-vs-HTTPS + `check-certificate`, and whether to
  add fetch's `user`/`password` on top of the URL token.
- **ssh** — `sftp` is **built** (`src/protocols/sftp.ts`, host OpenSSH `sftp`
  subsystem; `scp` is the deferred follow-on). The host SSH client owns
  host-key/agent/algorithm negotiation; the centrs-side trust knob is the unified
  `--insecure` (constitution: transport trust). Two RouterOS auth facts transfer
  inherits, grounded on the [SSH](https://help.mikrotik.com/docs/spaces/ROS/pages/132350014/SSH)
  / [User](https://help.mikrotik.com/docs/spaces/ROS/pages/8978504/User) pages:
  **by default** a user cannot password-auth over SSH once an SSH key is set for it
  (`/ip/ssh password-authentication=yes-if-no-key`, the default — settable to
  `yes` to allow both; CHR-grounded on 7.23.8 and 7.24.5 by
  `test/integration/ssh-auth-policy.test.ts`), so a user with a key must log in
  with it (see *SFTP login*); and `strong-crypto=yes`
  disables ssh-rsa/SHA1, so the client must offer ed25519 / rsa-sha2-256 (the host
  OpenSSH negotiates this natively). The SSH file path is the SFTP **subsystem**
  (a real file protocol), not exec-driven scp; on-device `copy`
  has no SFTP primitive and stays on rest/native (`--via sftp copy` →
  `transport/unsupported-operation`). See `commands/terminal/README.md` (RouterOS
  SSH surface) for the full device-side option alignment.
- **list ↔ retrieve** — `transfer list` is sugar over `retrieve /file`; keep the
  read logic in one place.
