# api

A structured RouterOS **API passthrough**, modeled on `gh api`. You give it a
REST-style endpoint path and an HTTP method; centrs fills in credentials from the
CDB / env / flags, validates the request through `/console/inspect`, runs the
single REST or native-API operation, and returns the result in the standard
envelope.

Status: `CHR-passed` over `rest-api` and `native-api`, including multi-target
fan-out and incremental `--stream` replies (native-api only), per
`docs/MATRIX.md`. This file describes intent and flags; the matrix holds the
cell states. Load-bearing rules — envelope, errors, settings precedence,
identity, validation, protocol selection — live in
[`docs/CONSTITUTION.md`](../../docs/CONSTITUTION.md); the `(constitution: …)`
notes below point there rather than restating them.

`api` absorbs the former `stream` command. `api` sends the command as typed:
following changes is the menu's own `listen` (`api <router> ip/address/listen`),
and `--stream` delivers any command's replies incrementally. `--listen` was
removed in #402 (`usage/removed-flag`, naming the exact replacement): it also
turned a GET into a listen. Streaming is single-session — it cannot combine
with multi-target fan-out (see below).

## Where `api` sits — the verb trichotomy

centrs has three RouterOS-touching verbs; pick by shape of work, not by habit:

- **`execute`** — the CLI-like runner. The full RouterOS console surface
  (multi-command / script blocks, console-text output, `:put [:parse]` gate). Most
  powerful and lowest-level, but the caller authors a RouterOS CLI string and the
  output is console text.
- **`retrieve`** — read-only data extraction. Discoverable, structured-out,
  always read.
- **`api`** (this command) — the structured middle. Enforces the
  *one-command-per-operation* semantics of the REST / native API (no code
  blocks), **can write**, and forces structured input **and** output. For an AI
  agent this is usually the friendliest write path: no CLI-string authoring,
  structured in/out. It does **not** replace `execute` — console-only and
  multi-command work still needs `execute`.

## Synopsis

```text
centrs api <router> <endpoint> [flags]
```

- `<router>` — IP, DNS, MAC, or CDB-resolved identity (constitution: identity).
- `<endpoint>` — a REST-style path, leniently normalized. All of
  `ip/address`, `/ip/address`, `rest/ip/address`, `/rest/ip/address`,
  `"ip address"`, `'ip address'` canonicalize to `/ip/address`. A trailing id
  segment (`ip/address/*1`) addresses one row for GET/PATCH/DELETE; PUT and
  POST reject it with `input/invalid-path`. A trailing `/listen` segment is
  the menu's `listen` command, which implies `--stream` + `--via native-api`
  and requires GET (`ip/address/*1/listen` follows one row). After that
  normalization every menu segment must be a RouterOS menu name (letters,
  digits, hyphens; case folds), or the request fails with
  `input/invalid-routeros-path` before any transport is chosen, whatever
  `--validate` says. A `#` or `?` once cut `/print` off a projected GET's
  REST URL and posted the bare command (`/system/reboot#` rebooted CHR 7.24.5,
  #586); the grammar and retrieve's REST guard are described in
  [retrieve → Validation](../retrieve/README.md#validation).

The HTTP method (`-X`, default `GET`) is honored **literally** against RouterOS's
REST mapping — `GET`→print/get, **`PUT`→add**, `PATCH`→set, `DELETE`→remove,
`POST`→run-any-command. Note the trap: **`PUT` is RouterOS's create**, not
`POST`. centrs never rewrites your method, but warns (`tip/rest-verb-mapping`)
when a bare-collection `POST` carries create-looking fields.

## Flags

Implemented flags are generated from the CLI metadata into
[`docs/CLI.md` → api](../../docs/CLI.md#api); this file does not duplicate
that table, and `api` has no designed-but-unimplemented flags. Behavior notes
the generated reference cannot carry:

- `-f` values pass through verbatim (no type-guessing); `-d`/`--input`
  collide with `-f` → `usage/conflicting-flags`.
- `--query`/`--filter` take the same `print where` grammar as
  `retrieve --query` ([retrieve README → Query](../retrieve/README.md#query---query))
  and compile to REST `.query` words / native `?` words. A bare name is
  `name=yes` for a boolean and "has a value" otherwise, which the router is
  asked during validation; with `--validate=false` (or `--raw`) a bare name
  fails `input/invalid-query`. Unlike `retrieve`, `api` does not check the
  property names.
- `--raw-query` is emitted as-is; the caller owns the stack — e.g.
  `--raw-query type=ether --raw-query type=vlan --raw-query '#|'` (OR), or the
  has-property `--raw-query comment` / absence `--raw-query -comment` words.
- The transport is native-api by default, falling back to rest-api only when the
  API service never answered; a `via` from any tier is a pin (constitution:
  Protocol selection). A port with no `via` means rest-api for 80 and 443 and
  native-api otherwise, with no fallback; REST on another port needs
  `--via rest-api`, an `http(s)://` target or `www-port=`/`www-ssl-port=` in the
  CDB. A record with `www-ssl-port=` and no native port key means rest-api over
  https. A write goes out on one transport, once.
- `--via rest-api --stream` errors `transport/capability-unsupported`
  (REST's 60 s cap cannot follow).
- `--format ndjson` prints every envelope as one compact line, one-shot or
  streamed; it never starts a stream by itself. Under `--stream`,
  `json`/`yaml` also emit NDJSON (unchanged for existing callers); `text`
  emits a concise row per frame.
- The target/auth flags (`--host`, `--port`, `--username`, `--password`,
  `--insecure`, `--timeout`, `--cdb-file`, `--cdb-password`, `--resolve`)
  use the same single-target resolver as `retrieve`/`execute`; `--quickchr`
  resolves host/port/auth from the live `@tikoci/quickchr` descriptor
  instead (constitution: resolution providers).
- The `--host` **flag** stands in for a missing `<router>`:
  `api --host http://192.0.2.10:8080 system/resource` targets that host with
  no CDB lookup. `CENTRS_HOST` never does; `api <endpoint>` with it set is
  still a missing `<router>`.

## Fan-out (multi-target)

Selecting more than one router — any selector flag (`--group` / `--where` /
`--near` / `--bbox` / `--all` / `--default`) or more than one positional target — switches `api` into
**fan-out mode** (`src/api-fanout.ts`, on the shared `src/core/fanout.ts` engine
and the `src/resolver/selection.ts` grammar). A plain single-positional call
stays the single-target envelope. Output is the locked `FanoutData` envelope
(`data = { summary, targets[] }`; outer `ok` = orchestration success; per-target
failures are inner `ok:false`), and the process exit code is granular: `0`
all-ok, `2` partial, `1` orchestration error or every target failed. See
`docs/CONSTITUTION.md` (Target selection) for the shared grammar and `--where`
vs `--query` distinction.

- **Writes fan out under `--yes`**, confirmed once up front (not per target).
  Without `--yes`, the error names the blast radius (how many routers) and that
  `--yes` is required.
- **A sent write is never retried** (#448). Reads, and writes that failed
  before they were sent, keep the `transport/network` /
  `transport/connection-closed` retry. A mutating request that failed after it
  was sent carries the warning `transport/write-outcome-unknown`, in single-target
  and fan-out mode alike. A multi-statement `/execute` script refused with
  `routeros/permission-denied` carries the same warning (#549); a single
  refused statement, and a refused structured request, stay silent.
- **`--stream` (or a `/listen` endpoint) is single-session** → `usage/fanout-not-supported` in
  fan-out mode. **`--raw` strips the envelope** → `usage/conflicting-flags` in
  fan-out mode (per-target envelopes can't be bare).

## Validation

Default on. Because the input is a structured path (not a CLI string), the device
gate is `/console/inspect` — **not** `:put [:parse]`:

- Path existence + per-verb attribute validity via `request=child`
  (`validation/unknown-path`, `validation/unknown-attribute`).
- **Designed, not implemented:** value-level advice via `request=completion`
  (+`input=`) feeding `tips`/`warnings`. Whatever implements it must not fall
  back to `request=completion` at a *command* path (`path=` ending at the verb):
  that shape hangs REST and closes native API on RouterOS 7.12.2, and no centrs
  code uses it. Completion at an *argument* path (`print,proplist`, as `retrieve`
  does) answers normally on the same build. See the 7.12.2 finding in
  `AGENTS.md` (GH#343).
- **Carve-out:** a script-shaped `POST /rest/execute` is a CLI string, not a path,
  so structured inspect does not apply and `meta.validation.semantic` is
  absent. It
  follows the CLI-string pipeline instead: offline analysis, then live
  `:put [:parse ...]`, then run. An offline rejection is still a byte span with
  no connection; an offline pass or abstention continues to the device stage.
  `meta.validation.stages[]` reports both decisions. A missing or blank `script`
  is still `input/invalid-command`, not a syntax rejection. Validation passing
  is not the run succeeding: `as-string` makes the console's own text the reply
  body, so a runtime rejection arrives as an HTTP-200 `ret`. `/execute` output
  is normalized through the same grounded result table `execute` uses, so
  `no such item` fails the envelope with a `routeros/*` code while the stages
  stay `passed`. Ordinary output that merely contains a fault string is
  unaffected — the result matchers are anchored, not substring. `api` adds the
  same end marker to the script as `execute`, and the same code decides whether
  it failed (#762): an error that RouterOS returns without a location, such as
  `cannot make shallow copy`, is a failure, and a caught error printed last is
  not. The [execute README](../execute/README.md) has the rules and what is still
  missed. The marker is taken out of all results, `--stream` included, and
  `meta.operation.request` shows the script as written. A streamed script that
  `--duration` or Ctrl-C stopped is not a failure. `execute` sends a single
  command as a structured request where it can, so its error code for that command
  can differ from the one `api` gives for the same text as a script.
- Structured path requests are **not** offline-gated. The input is a path plus a
  body, not a CLI string, and an offline *path* gate collides with GH#211's
  unlisted-path decision. `meta.validation.stages[]` reports the offline stage
  `skipped` with that reason, on success and on a `validation/*` rejection
  alike, so the breakdown never implies an analysis that did not run. On
  success the device stage is `passed`, `semantic` is `true`, and there is no
  `syntax` field, because no `:parse` ran (#535).

`--validate=false` skips **both** stages of the preflight — one flag, one meaning
(constitution: validation); RouterOS still re-validates writes server-side.
Disabling validation to make a call pass is forbidden (constitution: validation
is the product).

`--raw` **defaults** `--validate` to false — it does not override it (GH#154).
The resolution order is the explicit `--validate` flag, then `--raw`, then
`CENTRS_VALIDATE` / the CDB comment-kv / config, then the `true` default. So
`--raw` alone behaves as it always has and behaves the same on every machine
whatever the environment holds, while `--raw --validate=true` runs the gate and
reports a rejection in the `--raw` error shape (`{code,message}` on stderr,
nonzero exit, no `data` key) — which is how you debug `api` when centrs itself is
the suspect.

## Write confirmation

Read-only **iff** the method is `GET`, or the endpoint terminal verb is
`print`/`get`, or it is `listen`, or it is a POST to exactly `/console/inspect`
(it describes and parses commands, never runs them; #458). Everything else is
treated as a write and needs confirmation (`--yes` non-interactively, or a TTY
prompt) → otherwise `usage/confirmation-required`. Consequences:

- A `POST …/print` paged read does **not** prompt (keyed on the verb, not the
  wire HTTP method).
- Streaming does **not** imply read-only: an async-but-mutating command like
  `/system/license/renew --stream` still confirms.
- A controller's CMR fleet commands (`/cmr/device/{run-script,reboot,upgrade,pair}`,
  `/cmr/upgrade/trigger`, `/cmr/upgrade/job/run-next`) are writes, whatever the
  script does. RouterOS also wants `read`, `write`, `test` and `reboot` on the
  controller login (#527).
  Before the gate, `api` reads the controller's `/cmr/device` inventory and
  names the devices the request reaches, the controller's own row included,
  with the same warnings as plain `execute`. Where the reach cannot be
  resolved (for example `/cmr/upgrade/job/run-next`), the gate says so and
  why (#453; see
  [execute → Fleet commands run directly](../execute/README.md#fleet-commands-run-directly-453)).
  `PUT`, `PATCH` and `DELETE` on `/cmr/vlan`, `/cmr/wifi`, `/cmr/wifi/radio`
  and `/cmr/upgrade` are the menus' `add`, `set` and `remove`, and the `*id`
  is the rule they act on.

`--raw` does not bypass this gate.

## Output

Always rest-style JSON in the standard envelope (constitution: result envelope).
Over native-api the records are re-mapped to the same rest-style shape, with string
values (the binary API carries no JSON scalar types):

- A GET of a singleton menu (`system/identity`) is one object, not a one-row
  array. A GET of an `*id` that does not exist is `routeros/no-such-item`.
- PUT and PATCH return the whole row, as REST does. RouterOS's native `add` and
  `set` do not send it, so centrs reads the row back by its `.id` in the same
  session. If that read fails, the write still succeeded: PUT then returns only
  `{".id"}` and PATCH `null`.
- A command that replies with values and no row (`count-only`) is one object.

`--raw` is the bare-passthrough escape hatch (the envelope-lossless rule is waived
for it): success prints only the RouterOS body on stdout; a RouterOS error prints
the RouterOS error payload to stderr with a nonzero exit; a centrs-side failure
with no RouterOS response prints a compact `{code,message}` to stderr. Exit code is
`0` iff `ok`.

## Multi-frame results and incremental replies

Without `--stream`, bounded commands return their accumulated rows as an ordinary
array. REST retains its **60 s** cap; native API collects replies until `!done`.

A few RouterOS commands carry their own reply limit on any transport, and over
native API they trap with `action timed out (13)`, which maps to
`routeros/action-timed-out` (#639). `/container/shell` cuts its reply at about
60 s, at a fixed time (`sleep 65` → 62 s, `sleep 130` → 61 s on CHR 7.25), while
the command keeps running; `/execute` with `as-string` traps when a script that
ran past about 60 s finishes (7.25 and later; 7.24.6 traps at a fixed 60 s). `--timeout` does not change either. The command
may still be running or may have finished, and a write that ends this way
carries `transport/write-outcome-unknown`. Bound `/container/shell` with its own
`timeout=<seconds>` (bare seconds; it only lowers the limit), or start long work
in the background and poll it
([execute → Commands that drop their reply](../execute/README.md#commands-that-drop-their-reply-639)).

`--stream` emits the literal command's native replies incrementally, whether
the command is finite or open-ended (#402: one wire reply, one line).
`--via rest-api --stream` fails with `transport/capability-unsupported`;
centrs never substitutes polling.

- **Following changes is a command you ask for**: the `<menu>/listen`
  endpoint (GET; implies `--stream` and native-api), or POST `<menu>/print`
  with `-f follow-only=` / `-f follow=` to pass print arguments.
  `ip/address/*1/listen` follows one row (`?.id=*1`).
- **GET menu + `--stream`** streams one literal print and completes; it does
  not follow. Its summary carries `tip/stream-print` naming the `/listen`
  form (see `started` below). A streamed GET (or a `/listen`) rejects `-f` fields rather than
  silently dropping them.
- **POST command + `--stream`** runs the literal command with its attributes:
  `api $R /tool/ping -X POST -f address=10.0.2.2 -f count=3 --stream --yes`.
  POST `/system/resource/print -f interval=1 --stream --count 2` samples twice.
  PUT/PATCH/DELETE retain their add/set/remove mapping and confirmation gates.
  Query/projection flags on these mutations or `/execute` scripts fail with
  `usage/conflicting-flags` instead of being ignored. `/execute` retains
  synchronous `as-string` script semantics. Streaming never makes a command
  read-only.
- A stream that passed its preflight opens with one `started` line
  (`meta.operation.stream.kind=started`, `data: null`). It carries the full
  `meta` (target, settings, validation, request, auth) and any advice in
  `tips`, and is not counted in `frames`/`rows`.
- Each wire reply emits one envelope with `meta.operation.stream.kind=frame`,
  `observedAt` (when centrs received it, host clock, ISO 8601; a slow reader
  does not move it) and `reply`: **`re`** (a row; `data` is the row, device `.section`,
  `.dead`, `.nextid` and `.about` verbatim) or **`empty`** (RouterOS `!empty`:
  zero rows; `data` is `null`). RouterOS sends `!empty` for an empty finite
  read, for **each zero-row tick** of `print interval=`, and for a listen
  cancelled before it sent anything. A frame received after centrs stopped the
  stream locally carries `afterStop: true` — that cancellation `!empty` is not
  evidence of an empty table. A frame carries only `meta.operation` (`kind`,
  `objectCount`, `stream`); the rest is on `started` and the summary
  ([constitution](../../docs/CONSTITUTION.md#result-envelope)). A terminal
  `!done` is not a frame: its
  attributes, when received, appear in successful summary `data.done`,
  including a terminal result received during local cancellation. The stop
  reason still reports the first local bound.
- Read outcomes from **`meta.operation.stream`** on both success and failure;
  successful `data.stopReason` is a compatibility copy.
- Exactly one terminal summary follows a started stream. Its marker is
  `meta.operation.stream.kind=summary`, with `frames` (every reply line),
  `rows` (`!re`), `empty` (`!empty`), `durationMs`, and `stopReason`:
  `completed`, `count-reached`, `duration-elapsed`, `interrupted`,
  `routeros-error`, or `transport-error`. `meta.operation.objectCount` is
  `rows`. A RouterOS/transport failure (`!trap`, `!fatal`, a dropped
  connection) has `ok:false` and a structured `error`; summary counts/reason
  are in metadata (error envelopes have no `data`). Previously emitted rows
  remain partial results. A failed summary retains any
  `transport/cancel-unacknowledged` warning as well. Preflight failures emit
  one error envelope without starting a stream.
- Structured streams put **all** envelopes, including errors, on stdout as
  NDJSON and exit nonzero for any failure, even after successful rows. Text
  mode uses the same exit rules but puts only frame rows on stdout; the
  `started` tips, the summary, warnings and errors go to stderr. `--raw`
  retains bare payloads and stderr errors; it does not provide the
  structured stream contract.

`api` never edits a change feed to make it safer; it says what RouterOS will
not report as tips (CHR 7.23.7 + 7.24.5). Because that advice depends only on
the request, it arrives **first**, in the `tips` of the leading `started`
line, before any reply — so a filtered watch that never gets a reply still
shows it. The same tips are repeated on the terminal summary, successful or
failed. Advice from the live gate (such as `tip/rest-verb-mapping`) rides the
same two lines, as it does on a one-shot call. `--raw` omits the `started`
line.

- `tip/filtered-follow` — a `listen` (or `follow`) with a query reports
  neither rows leaving the filter nor deletes. Follow unfiltered and filter
  on the client, or follow one row (`<menu>/*id/listen`). Stateful filtered
  follow belongs to `retrieve --follow` (#396/#397).
- `tip/follow-proplist` — a `--proplist` without `.id,.dead` makes RouterOS
  strip both from a delete frame, even under `?.id=`: the delete arrives as an
  `!re` with no attributes. Add `.id,.dead` to see deletes.

`--count N` stops after N **`!re` rows**; `!empty` replies never count, so an
empty tick cannot use up the count before the data arrives.
`-f count=3` and `-f duration=2s` are **device arguments**; `--count` and
`--duration` are **centrs bounds**. The duration window starts after validation,
excluding its connection/login. With validation disabled, connect/login happen
inside the window. Duration expiry or Ctrl-C sends `/cancel` and waits up to
`--timeout` for acknowledgement; otherwise centrs closes locally and reports
`transport/cancel-unacknowledged`. Count stop sends `/cancel` best-effort and
closes without waiting (#385, example L5). A local bound is not a device `!done`.

For the next wire change on a connected router:

```bash
centrs api $A /ip/address/listen --port $API_PORT --stream --count 1 --duration 60s
```

This counts replies rather than asserting readiness or a predicate. Use
`retrieve --wait` / `--until` / `--until-empty` instead when the router may
still be booting, when the condition may already be true, when you are on REST,
or when the state you need is one that `listen` never reports (counters,
`running`, timeouts)
([retrieve → Wait](../retrieve/README.md#wait---wait---until---until-empty)).

## MCP (deferred — forward guidance)

`api` is **not** exposed over the MCP frontend yet: the MCP server is the
least-mature surface, and a raw passthrough sits awkwardly against its "scoped
verbs, never one tool per RouterOS command" model. But precisely because `api` is
structured and agent-friendly, it is the strongest *future* MCP candidate for an
agent driving RouterOS — to be revisited behind the per-device `mcp=ro|rw` +
`confirm:true` write gate (method-aware: read verbs `ro`, everything else `rw`) and
the CDB-as-allowlist authorization model (constitution: MCP surface).

## Definition of done

`CHR-passed` only when every example in `examples.md` runs green against a real CHR
through `bun run test:integration`. See
[`docs/CONSTITUTION.md`](../../docs/CONSTITUTION.md) for the full done rule.
