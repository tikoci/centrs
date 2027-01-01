# execute

Run a RouterOS CLI command and return its (semi-structured) output. `execute`
is the single read/write surface for RouterOS configuration and operational
CLI-shaped commands — there is no separate `update` command.

Status: `rest-api`, `native-api`, `mac-telnet`, and `ssh` are `CHR-passed` (see
`docs/MATRIX.md` and `commands/execute/examples.md`, examples 1–11 over REST,
12–19 over the native API, 20–24 over mac-telnet, and S1–S7 over ssh, green via
`bun run test:integration`), including multi-target fan-out (see **Target
selection**, examples F1–F5). `romon` and `winbox-terminal` remain
`not-started`.

## Intent

- Mirror RouterOS `execute` semantics. Input is a CLI string; output is
  console-shaped text (or structured records for path+verb writes) wrapped in
  the standard envelope. This includes selector-, positional-id-, and
  non-CRUD-shaped writes.
- Validation runs **offline first, then on the device** (see constitution:
  validation; GH#354). Stage 1 is the corpus-gated analyzer over the exact
  command string, with no connection: a syntax fault is rejected with a byte
  span in `error.context.span` and the adapter is never dialed, and
  `meta.validation.stages[]` then shows the device stage `skipped`. Stage 1
  cannot see an unknown attribute — it has no per-menu schema — so stage 2 is
  not optional.
- Stage 2 is itself two gates (grounded on CHR 7.23.3,
  GH#230): a single `:put [:parse "<cmd>"]` covers both the syntax and the
  unknown-attribute (name-level) gate on **every** transport — `:parse` never
  throws; its return value's printed form (`(evl …)` / `(evl bad parameter …)` /
  `(<%% bad command name …)`, or one bare line such as `syntax error (line N
  column M)`, examples V4 and V10) is read from the REST/native `ret` *and* the
  console output. A bare line rejects by its shape, whatever its words, and only
  when it is the whole reply, because an accepted return echoes the strings in
  the script (#755). A string that holds a wrapped form, such as
  `(evl bad parameter x`, looks the same as a real one, so it is still refused.
  That check is necessary, not sufficient: value-type errors pass
  it, and the `/console/inspect request=child` / server re-validation semantic
  checks are separate. Command-level `request=completion` is deliberately not
  used: it hangs REST and closes native API on RouterOS 7.12.2 (GH#343), while
  `child` returns the complete argument-name set immediately.
  The outer RouterOS string literal escapes backslash, quote, and dollar so
  validation parses the caller's exact command rather than expanding variables
  in the wrapper.
- centrs owns the **script-vs-structured gate** (`canonicalizeExecuteCommand` in
  `src/execute.ts`): it decides which validation and transport path runs.
  `isWriteShaped` is deliberately independent: script fallback for `[find]`, a
  positional id, or other non-`key=value` input never bypasses confirmation.
  Known read verbs are allowlisted; an unknown menu verb fails closed as a
  write-shaped operation. A truly bare known-menu path (`/system/identity`,
  example W6) is the one exception: structured mode proves the input is a
  single path token, so it is console navigation — a no-op read — rather than
  a command. The device still answers truthfully (`no such command` on the
  APIs) and the envelope carries a steering tip naming the read that answers.
  A bare no-argument *command* (`/system/reboot`) stays gated, as does
  script-branch navigation (#387), where a later line may carry a relative
  verb. In script mode every command head in a statement
  (the statement start and each `[…]` or `{…}` body) must be a read: its verb
  is the first word past the known menu prefix, so `/ip address print` is a
  read and `/user expire-password print` is not (examples W3). Script
  directives that only output, branch or compute a value are reads, including
  the pure functions `:serialize`, `:deserialize`, `:convert`, `:delay`,
  `:find`, `:timestamp`, `:rndnum`/`:rndstr` and the `:to*` converters, and the
  `{…}`-bodied `:retry` and `:time` (example W4, #458). The absolute
  `/serialize` spelling counts too; a bare `serialize` keeps the menu-verb rule,
  because after navigation it could name a menu command. RouterOS runs only a
  `{…}` block in a script-typed argument, so every body is visible to the gate.
  Root mutators such as `/import` and indirect
  execution through `:execute` are write-shaped too, as are `:global`, `:set`
  and `:parse`, and so is any command carrying `file=` or `file-name=`
  (including argument prefixes such as `fi=` and `file-n=`, and the spaced
  `file-name value` spelling under print/export/serialize, example W5):
  RouterOS redirects output into a device file, so
  `/ip/address/export file=address` creates `address.rsc`,
  `/file/print file=test` creates `test.txt` and `:serialize … file-name=x`
  creates `x`, even though `export`, `print` and `:serialize` are reads. The shared
  `rosetta`/`lsp-routeros-ts`
  canonicalizer is for canonicalization only — never the structured predicate
  (widening `structured` is a product regression). Pinned by
  `test/unit/execute-canonicalize-contract.test.ts`; the parser-vendoring
  preconditions live in the `canonicalizeExecuteCommand` doc-comment.
- REST adapter prefers structured path-POST when the CLI canonicalizes to
  path+verb+attrs (`POST /rest/<path>/<verb>` → `{"ret":"<.id>"}`, clean typed
  errors); falls back to `POST /rest/execute {"script":"<cli>"}` for
  non-path-shaped console commands.
- **RouterOS REST verb mapping — the `POST` ≠ `add` trap (surfaced explicitly).**
  RouterOS REST maps `GET`→print, **`PUT`→add**, `PATCH`→set, `DELETE`→remove,
  and `POST`→the *universal* "run any console command" method ([REST API → HTTP
  Methods](https://help.mikrotik.com/docs/spaces/ROS/pages/47579162/REST%2BAPI#RESTAPI-HTTPMethods)).
  So the naive REST assumption `POST`=create is **wrong** — `PUT` is RouterOS's
  create. centrs sidesteps the trap with the explicit verb-in-path form
  `POST /rest/<path>/<verb>` (e.g. `POST /rest/ip/route/add`): add/set/remove are
  **named**, never inferred from the HTTP method. The mapping is documented here
  so the trap is impossible to miss at centrs's `api` surface.
- native-api adapter issues the same write as a tagged `talk` sentence; its
  `!trap` strings share one error table with REST `detail`. REST and native
  classify the same RouterOS fault to the same `routeros/*` code: both feed the
  router-side fault string through `mapRouterOsError`
  (`src/core/routeros-errors.ts`). In `RestAdapter.mapHttpFailure`
  (`src/protocols/adapter.ts`), transport-level HTTP statuses are classified
  first — 401/403 → `transport/auth-failed`, 5xx → retryable
  `transport/connection-closed` (kept distinct so the fanout retry allowlist
  can retry drops without retrying real router rejections) — and everything
  else passes its `detail`/body plus the HTTP status through
  `mapRouterOsError({ transport: "rest-api", httpStatus })`. There is no longer
  a hand-rolled `routeros/*` table on the REST side.
- **Run-time fault mapping.** A successful transport can still carry a RouterOS
  rejection in `/execute`'s `ret`. Result detection lives beside the grounded
  mappings in `src/core/routeros-errors.ts`, uses anchored result shapes so
  ordinary output containing error-like prose remains output, and preserves a
  passed validation history while failing the overall envelope.
- **How `execute` knows that a script failed (#756).** Many RouterOS errors look
  like ordinary output, so `execute` adds a last statement that prints a random
  marker, on every transport. RouterOS stops a script at its first uncaught
  error, so the marker shows that the script ran to its end.
  - **Marker printed: success**, whatever the text says. A caught error that the
    script prints last is output. The exception is a script that may return
    another command's output: with `:execute`, `/system/ssh-exec`, `/tool/fetch`
    or `run-script`, itself or in stored code, `:parse`d code or a function from a
    global it does not define. If that command fails, its error is only text to
    the script, so text that matches a known error is still a failure (#743). It
    has no `partialRunPossible`, because the script itself ran to its end.
  - **Marker missing: failure.** Text that matches a known error keeps that
    error's code, and anything else is `routeros/command-failed`. All of the
    output is in `context.detail` (`context.output` over SSH). A script with
    several statements also gets `context.partialRunPossible`, and a write the
    `transport/write-outcome-unknown` warning; a loop whose only statement is
    refused with `routeros/permission-denied` gets neither on `rest-api` and
    `native-api`. `/quit` skips the marker too and prints `interrupted`, so it is
    a failure.
  - With `--validate=false`, RouterOS can refuse the whole script before any of it
    runs. On `rest-api` and `native-api`, a reply that is only an error with
    `(line N column M)` is read that way, without `partialRunPossible` or the
    warning, unless the script runs stored or `:parse`d code, which can return the
    same text later. SSH does not make this distinction, so it still warns.
  - The marker is taken out of all output, errors and size limits, along with the
    line breaks before it. If a timeout cuts it, a piece can stay in
    `partialOutput`: `centrs` or less, or one that is not on a line of its own.
    Validation and error positions use the command as written, and
    `meta.operation.request.command` shows it that way.
- **When the marker cannot decide (#756).** In these cases the older rules apply.
  SSH has [its own](#ssh-exit-status); on the others, text that matches a known
  error, or ends with the command that failed, such as `boom (:error; line 1)`, is
  a failure (#743), and any other text is a success.
  - A script on `rest-api`, `native-api` or `mac-telnet` that uses `:return`, `/import` or
    `/system/script/run`. `:put a; :return 5` skips the marker and is a success.
    An error without a location in a stored or imported script is therefore
    missed, and so is a `:return` without a value on 7.20.8. So is a `/quit` in a
    script like this, because `:return "interrupted"` gives the same reply. Over
    SSH a top-level `:return` is a failure ([SSH exit status](#ssh-exit-status)).
  - A script that is sent without the marker: one longer than 60,000 bytes (as
    JSON), because RouterOS refuses requests over 64 KiB; one that ends in `\` and
    a line break, or continues into a comment at its end; one with an unbalanced
    quote or bracket (only with `--validate=false`); and, over SSH, one that runs
    stored code (`/import`, `/system/script/run`), code from `:parse`, a function
    when it also reads a global that it does not define (`:global f; $f`), or a
    command that restarts the router (`reboot`, `shutdown`, `reset-configuration`,
    `install`, `downgrade`, `apply-changes`). A restart is a success over SSH, but
    with a statement after it RouterOS prints `interrupted`.
  - These commands are found by name, in any spelling or abbreviation and wherever
    they appear outside strings and comments (and, more than 64 substitutions
    deep, inside strings too). An argument that looks like one, such as `:log info
    reboot`, therefore counts; quote it (`:log info "reboot"`) to keep the marker.
  - `/import verbose=yes` gives no location, so on `rest-api` and `native-api`
    `Script Error:` after its `#line N` echo is the sign. An `:error` message with
    a `#line N` line of its own is missed.
  - Over `mac-telnet`, a failed `/import` prints `Cannot open import file, …` or
    `Script Error: …`, and either is a failure (#761). That includes a file that
    ends in `:return 5`, for which RouterOS prints `Script Error: 5`. An `:error` in
    a script that `/system/script/run` starts prints only its own text and is missed.
  - Over `mac-telnet`, a script sent with `--validate=false` carries no marker
    ([why](#mac-telnet-l2-validation)).
  - `api` on `/execute` sends the caller's script without the marker (#762).
  - Starting a background job with `:execute` is a success once the job starts.
- Output is *string*-shaped for script-mode; richer parsing is a future
  concern. The envelope must still distinguish RouterOS errors from successful
  runs (a 200 with a RouterOS error string is still an error — see
  constitution: error model).
- **Print width / column wrapping (JG-04).** RouterOS wraps `print` output to the
  terminal width, so each transport handles width differently. **mac-telnet** is
  the only one that negotiates a size: `src/protocols/mac-telnet-console.ts`
  answers the device's terminal-size probe with a deliberately tall/wide screen
  (512 columns by default). Two things still depend on that width. RouterOS lays out `print`
  (tables, `detail` continuation lines) and `export` (its trailing-`\`
  folding) for `cols − 1` columns, the same as SSH at a matching width
  (`user+<cols>w`); that layout is RouterOS output and is kept. Separately,
  the console breaks any output line it is printing when its position reaches
  `cols + 1`, then every `cols`, always with a CRLF; the position resets at
  the end of each printed value but not at a newline inside it, and a TAB
  advances it to the next multiple of 8 unless the position is within two
  columns of the next break. The reader rejoins those breaks, so
  a long line comes back whole (CHR 7.23.8 and 7.24.5 at 512, 200 and 80
  columns). **SSH execute** runs *without* a pseudo-tty (`src/protocols/ssh.ts`),
  so no width is negotiated, and RouterOS lays out `print` and `export` for 80
  columns there (a narrow table prints `Columns: -- (terminal too narrow)`);
  REST `/rest/execute` `as-string` returns the same text. **REST/native-api**
  records are not console output, so a terminal width never applies to them
  (structured records, or a string `ret` for script-mode). There is therefore no per-call `--width` knob today —
  an explicit width override is deferred until a concrete need appears.
- **A device-side wrap that no width negotiation reaches (GH#352).** Declaring a
  width is not sufficient, because RouterOS can wrap for reasons that are not
  about width. On 7.23.6 / 7.24.3 / 7.25beta4 a settings menu with exactly one
  property prints its value **one character per line**: `/system/identity/print`
  returns `name: C` / `H` / `R` where 7.24.2 returns `name: CHR`. Measured on
  stock CHR, the wrap is identical over REST `POST /rest/execute`, over
  `ssh user@host "<cmd>"`, and over the mac-telnet console — including the
  mac-telnet reader that has already answered the size probe with 512 columns,
  and the ssh client that negotiates nothing. The console login modifiers
  (`+c512w200h`, `+ct`, `+e`) do not change it, and it is not proportional to
  the value's length. Every multi-property `print` is unaffected on the same
  build, as is `:put [/system/identity/get name]`.

  Consequence for this command: `data.ret` carries the device's console text
  **verbatim**, wrap included — centrs cannot tell a layout newline from
  content, and inventing a de-wrapper would corrupt legitimate output. Callers
  that need a value rather than a rendering should read it structurally
  (`retrieve`, or `api`) or ask the device for the scalar
  (`:put [<menu>/get <property>]`). The integration examples compare identities
  with `print` column wrapping collapsed for this reason — see
  `collapsePrintWrapping` in `test/integration/chr.ts`.
- Attribute values pass through **verbatim** — centrs does not guess types or
  coerce them (RouterOS REST tolerates string values; the native API is
  all-strings). Unlike `jo`-style KV builders, there is no per-value
  type-forcing escape, because the device, not centrs, owns value typing.
- On an empty-CDB resolution failure, execute (like retrieve) emits the
  `tip/no-devices` tip, steering toward `centrs discover --save` /
  `centrs devices add`.
- Protocol surfaces are native API, REST, mac-telnet, and SSH. RoMON and
  WinBox Terminal are later.
- For a MAC target not resolved from CDB, auto-selection defaults to
  mac-telnet. Callers that want IP-level execution may opt into ARP-based
  MAC → IP resolution with `--resolve arp` (plus `--via native-api`/`rest-api`)
  before protocol selection.
- An explicit `http(s)://host[:port]` target (positional, `--host`, or
  `CENTRS_HOST`) names the REST service: with no `via` pinned anywhere,
  auto-selection picks `rest-api` and keeps the URL's scheme and port
  (`meta.settings.via` source `default` / `via:target-url`). With no `via` and
  no scheme, a given port of 80 or 443 also picks `rest-api` (`via:port`) and
  any other port native-api, neither with a fallback. Otherwise auto-selection
  picks native-api and falls back to rest-api only when the API service never
  answered, before anything is sent (constitution: Protocol selection). On the
  IP transports (native-api, REST, ssh), a port typed into the target or
  `--host` (`host:port`, `http://host:port`, including an explicit
  `:80`/`:443`) is honored. `--port` and the `CENTRS_PORT` environment variable
  win over it; it wins over the CDB record's port keys and config, and the
  transport default comes last. A bare port in a matched CDB
  record's `target` is WinBox's and is not applied. mac-telnet addresses the MAC,
  so its `--host`/`--port` are only the UDP delivery endpoint; a `CENTRS_HOST` in
  `centrs.env` does not change it.
- When the resolved transport is mac-telnet and **no** username or password is
  resolved from any source, execute emits a `tip/mac-telnet-no-credentials`
  pointer: mac-telnet logs in with RouterOS credentials over **MTWEI** (MD5 is
  refused by current RouterOS), so an empty login is rejected at connect time.
  It is a tip, not an error — the call is still attempted.
- Default output is human-readable `text`; pass `--json`/`--format json`
  (or set `CENTRS_FORMAT=json`) for the structured envelope. In text mode every
  command renders errors the same way (`formatCentrsErrorText`): `[code] summary`,
  then `At:` (RouterOS position or offline byte span), `Device said:` (RouterOS's
  own words), `Fix:` and `Details:` when present. `--verbose` adds the full
  `context`.
- CDB comment-kv metadata may provide per-target `via`, `port`, and `ssh-key`
  overrides; CLI/API arguments still win.
- RoMON and WinBox Terminal are lower priority than mac-telnet until their
  validation, tooling, and CI story are grounded.

## Flags

Implemented flags are generated from the CLI metadata into
[`docs/CLI.md` → execute](../../docs/CLI.md#execute); this file does not
duplicate that table. Behavior notes the generated reference cannot carry:

- `--validate` is transport-appropriate but now one gate on every transport —
  a single `:put [:parse ...]` that is read as a value (GH#230): REST/native
  read the `ret` text (HTTP 200 / `as-string`); mac-telnet and ssh read the
  console's printed value.
- `--format` defaults to `text`; `CENTRS_FORMAT` sets the default.
- `--quickchr` resolves host/port/auth from the live `@tikoci/quickchr`
  (0.5.4+, optional dependency) descriptor, bypassing CDB/env resolution for
  those fields.
- `--` — use it when the command contains tokens that would otherwise be
  claimed as centrs flags; otherwise the command must be quoted as a single
  argument. In fan-out, positional targets come BEFORE `--` and the command
  AFTER it (see **Target selection**). centrs flags go before `--` too: one of
  execute's own long flags after it (a trailing `--json`) is refused before
  dialing as `usage/flag-after-separator`, with the corrected line (#459).

### Designed, not implemented

Spec-tier flags with no implementation yet — today they fail as unknown flags:

| Flag                            | Designed behavior                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `--strict`                      | Treat any warning on a successful run as an error (`ok: false`, nonzero exit), like `-Werror`. Default is lenient (`ok: true` + `warnings`). |
| `--max-bytes <n>`               | Byte budget for the rendered envelope; excess output is truncated with a warning + `meta.truncated` (not an error), matching `retrieve`. (Will replace the implemented `--max-results`, which fails instead of truncating.) |

## Commands that drop their reply (#639)

Some RouterOS commands stop waiting for their own reply at about 60 seconds.
The command keeps running or finishes; only its reply is lost. These are
per-command limits, not a native-API one: structured native-API commands
collect replies until `!done` ([api](../api/README.md#multi-frame-results-and-incremental-replies)).
REST's 60-second cap on every request is a separate limit
(`routeros/session-closed`).

| Command | Limit | Measured |
| ------- | ----- | -------- |
| `/execute` with `as-string` | 7.25 and later: traps when a script that ran longer than about 60 s *finishes*. 7.24.6: traps at a fixed 60 s while the script keeps running. | `:delay 65s` → trap at 65 s on 7.25 and 7.25.1, at 60 s on 7.24.6; the script ran to the end on both (example R3). `sleep 130` / `sleep 250` inside `/container/shell` → 131 s / 251 s (7.25). |
| `/container/shell` | Cuts its reply off at about 60 s, at a fixed time; the command keeps running. | Through `api` on 7.25: `sleep 65` → 62 s, `sleep 130` → 61 s; `sleep 90; date > file` wrote its file about 30 s after the trap. |

The change between 7.24.6 and 7.25 is bracketed, not pinned
(`EXECUTE_AS_STRING_TRAPS_AT_SCRIPT_END_SINCE` in `test/integration/chr.ts`).

`execute` sends every script over native API as `/execute as-string`, so a
script that runs past about 60 s fails (on 7.25 and later, when it ends) as
`routeros/action-timed-out` (RouterOS's `action timed out (13)`). Over REST
the same script hits the 60-second session cap first. `--timeout` extends
neither. Over SSH, `execute` runs the script at the console rather than
through `/execute as-string`, so neither limit applies; only centrs
`--timeout` bounds it (`transport/timeout`, #592). No SSH reply limit has
been measured. A write that ends this way, or with
`routeros/session-closed` after it was sent, carries
`transport/write-outcome-unknown`. When either code comes from a validation
check instead (`:parse`, or `/console/inspect` for a structured command),
nothing was sent: the error says so (`context.commandSent:
false`) and the device stage reads `not reached`.

For long work, start it in the background and poll: `:execute {…}` without
`as-string` runs the script as a `/system/script/job` and returns at once,
then `centrs retrieve … --wait 2m --until …` waits on what it changes. Where a
command has its own timeout, bound it below the limit:
`/container/shell timeout=<seconds>` takes bare seconds (`timeout=200s` is
rejected), kills the command cleanly (`ret=exited with signal 9`, no trap),
and only lowers the limit; values above 60 still trap at about 60 s.

## SSH key selection

Signed off (settings names): SSH transports use one shared setting, `sshKey`,
exposed as `--ssh-key <path>`, `CENTRS_SSH_KEY`, and the CDB comment-kv token
`ssh-key=<path>`. Precedence follows the constitution: defaults → config → CDB
comment-kv → env → CLI/API. When unset, centrs honors the user's system SSH
configuration and agent exactly as `ssh` would; setting `--ssh-key` is an
explicit per-invocation override. The `ssh-key` setting (and `--insecure`) landed
with the first SSH consumer, `transfer`/sftp; `execute / ssh` (this command) and
`terminal / ssh` followed as separate transports over the same host-`ssh`
plumbing (`src/protocols/ssh.ts`) — all three SSH cells are `CHR-passed`.

A selected key adds `IdentitiesOnly=yes`, preventing fallback to unrelated
agent keys. Explicit OpenSSH `IdentityFile` configuration still applies; see
[`terminal` → SSH key selection](../terminal/README.md#ssh-key-selection).

Over SSH — like mac-telnet — `execute` is a **console transport**: it runs a
CLI line and returns text (`SshExecClient`, one `ssh user@host "<command>"` per
command; validation reuses the same `:put [:parse …]` gate), so structured
path-POST reads and `/console/inspect` are `rest-api`/`native-api`-only. Green via
`test/integration/execute-ssh.test.ts` (S1–S4); see `src/protocols/ssh.ts` for the
no-PTY/clean-output grounding.

### SSH exit status

Before 7.26beta3, RouterOS sometimes sends exit 0 for a script that failed
(#741). It happens when the script is the first to use some menus since boot,
such as `/radius`, `/file` or `/tool/netwatch`, or uses them again after about
25 seconds idle. A busy CPU causes it too: on CHR 7.20.8, 7.24.8 and 7.25.3, all
30 failures tried under load had exit 0, and none of 30 when idle. The 7.26beta3
changelog lists the fix; 7.25.3 and 7.24.8 do not have it.

So `execute` does not rely on the exit status alone. With exit 0, output without
the end marker (#756) means that the command failed. The envelope is the same as with exit
1, with `context.exitCode: 0`. That includes a script that crashes the console,
which prints no error at all before 7.26 (on 7.26rc4 it hangs until
`--timeout`), and a failed `/system/backup/save` or `load` on 7.20.8.

A command sent without the marker is judged by how its output ends. RouterOS
ends its closing error line with a bare LF and everything a script prints with
CRLF (CHR 7.21.4, 7.24.8, 7.25.3 and 7.26rc4), so a bare LF is a failure. With a
CRLF ending, `execute` still matches the text against known RouterOS errors, so
a stored script that prints a caught error last can be reported as failed.

A top-level `:return <value>` counts as a failure over SSH, because RouterOS ends
it with exit 1.

`ssh-key` stores a private key **path**, never private key material. The resolved
path may appear in `meta.settings.sshKey` with its source, so an issue report
can explain why a key was selected. Private key contents, passphrases, agent
socket contents, and any inline key material are secrets under
[`SECURITY.md`](../../SECURITY.md) and must stay out of structured error data.

## Target selection

`execute` runs the **same** RouterOS command across a multi-target selection over
the shared grammar (multiple `<target>` positionals, repeatable `--group`/
`--where`, the geo selectors `--near`/`--bbox`, `--all`, `--default`). The
grammar, the locked `FanoutData` envelope,
the record-order reassembly, and the granular **0/2/1 exit code** are normative in
[`docs/CONSTITUTION.md` → Target selection grammar](../../docs/CONSTITUTION.md#target-selection-grammar).

execute's positional **boundary is `--`** (it differs from `api`/`retrieve`,
whose last positional is the operation arg, because an execute command is itself
many tokens):

- `execute r1 r2 -- /system/reboot` — targets `[r1, r2]` before `--`, command
  after. **More than one positional target requires `--`.**
- `execute --group prod /system/resource/print` — selector-only: targets come
  from the selector and every positional is the command (no `--` needed).
- `execute r1 /system/resource/print` — a single positional target with no
  selector stays **single-target** (legacy split: first positional is the target,
  the rest is the command), never `FanoutData`.
- `execute --quickchr lab /system/resource/print` — the quickchr
  named-live-provider claims the target slots like a selector (positionals are
  the command; no `--` needed). One `--quickchr` stays single-target; repeating
  it fans out; mixing it with positionals or CDB selectors is
  `usage/conflicting-flags` (constitution: resolution providers).
- `execute --host http://192.0.2.10:8080 '/system/resource/print'` (or
  `execute --host <host|url> -- <command>`) — the `--host` **flag** stands in
  for a missing `<target>`: a lone positional is the command, and nothing
  before `--` is fine. There is no `<target>`, so there is no CDB lookup and no
  record credential can be picked up; auth comes from flags, env or config.
  Two or more positionals without `--` keep the legacy split, so
  `execute <mac> <command> --via mac-telnet --host <udp-host>` (the mac-telnet
  delivery override) is unchanged. `CENTRS_HOST` never changes positional
  parsing: `execute '<command>'` with it set still reads the lone positional as
  the target.

Because `execute` is the primary **write** path, a write-shaped fan-out is gated
by **`--yes`**, confirmed **once** up front; without it
the error names the blast radius (how many routers). Write-ness is determined from
the command alone (`canonicalizeExecuteCommand` + `isWriteShaped`), so the gate
fires before any target is dialed. Per-target validation still runs because
RouterOS schemas can differ by version.

A sent write is **never retried** (#448). Fan-out retries a target only for
`transport/network` and `transport/connection-closed`, and for a write only
when the failure came before the request was sent (for example while it was
being validated). A write that failed after it was sent may have run, so its
error envelope, single-target or fan-out, carries the warning
`transport/write-outcome-unknown`. A multi-statement write refused with
`routeros/permission-denied` carries the same warning: statements before the
refused one may already have run (#549). Statements inside executed control
scopes (`:if … do={…}`) and command substitutions (`[…]`) count; stored bodies
(`source={…}`, `:global f do={…}`) do not, and a `/menu { … }` prefix is
navigation, not a statement. A single refused statement did not
run and stays silent, including one fed by a lone substitution
(`remove [find …]`) or wrapped in a menu block. A refused loop body did not run
either, but over SSH it still carries the warning.

## CMR clients through their controller (`--cmr`)

`execute <controller> --cmr --labels <expr> -- '<command>'` runs one command on
the CMR clients (RouterOS 7.26rc2+) that a RouterOS label expression selects
on the controller (#450). The `<controller>` is an ordinary single target: a
positional or CDB identity, one `--quickchr`, or `--host`. It is resolved and
authenticated as usual, and **only the controller's credentials are used**. A
client is never dialed, so a client behind NAT or reachable only through its
controller works the same way. CMR is a selection source, not a protocol:
`--via` pins the **controller** transport (native-api, the default, or
rest-api). That transport has no fallback, so pin `--via rest-api` when the
controller's API service is off. A CMR failure never falls back to dialing a
client directly.
The other surfaces that touch CMR, and the builds it is checked on, are in
[`components/cmr/README.md`](../../components/cmr/README.md).

CMR first shipped in 7.26, and the controller also needs the optional `cmr`
package. centrs supports it from 7.26rc2; the 7.26 betas are not supported. When the target has no `/cmr/device`, centrs reads
its version to say why. A router older than 7.26rc2 is
`routeros/version-unsupported` (`capability: cmr-controller`). A newer one
without the package is `cmr/not-a-controller`, which also names the controller
when the target is itself a CMR client.

- `--labels` is required and passed to RouterOS unchanged: a comma list where
  plain labels are OR, `+label` must match, `-label` excludes, and `all` also
  selects the controller. CDB selectors (`--group`/`--where`/`--all`/
  `--default`/geo), several targets, and `--via mac-telnet|ssh` are
  `usage/conflicting-flags`. `--labels` without `--cmr` is refused the same way.
  Labels that no device has are accepted silently by RouterOS. An empty
  selection is `ok: true` with the warning `cmr/empty-selection` for a read,
  and the outer error `cmr/empty-selection` for a write-shaped command, with
  or without `--yes` (#460), as RouterOS refuses it (`no devices selected`). A
  mistyped label then exits 1 instead of looking like a successful bulk write.
  A device's
  identity selects it only while the controller's `/cmr auto-labels` includes
  `identity` (the default `all` does). On 7.26beta1, after `auto-labels=version`
  a client's row still *showed* its identity label but no longer matched it.
- **One `run-script` call per device.** `run-script` result rows
  carry no device id, and their `device` key (`identity@address`) changed
  *during* a call when a client dropped. So centrs never matches rows to
  devices by name. Every controller call selects exactly one `/cmr/device` row
  with `numbers=<.id>`, together with `labels=<expr>`, so a device that left
  the labels is refused up front instead of run.
- **Preflight, per inventory row:** the call sends `:put [:parse <command>]`
  followed by `:put "<nonce>"`, or the nonce alone with `--no-validate`.
  - A refusal (`no devices selected`) means the device is not a member, unless
    its row says it is not paired and its labels match the expression. RouterOS
    refuses both the same way, and leaves an unpaired client out of a larger
    selection silently, so centrs names it as `cmr/client-not-paired` (#657):
    - a client that **lost its pairing** (`remote-pending`, or a `state` left
      on the row) is a failed member, like a disconnected one. The others run. It is
      checked again before the write gate and before each call;
    - a device the controller **never approved** (`pending`) is a warning, and
      the exit code does not change: any device that reaches the controller can
      appear so, under an identity it chose. That holds when its row goes away
      during the check. When it is the only match, a write is the outer error
      `cmr/client-not-paired`.
  - Any row means it is a member; its validation result must be **complete**
    before it is classified:
    - status `success`;
    - the nonce as the last line;
    - no `...(+N B)` clip marker;
    - a non-empty return that is IL.
  - A device with no answer at all (timeout, lost connection) makes the
    selection incomplete: `cmr/selection-incomplete`, and nothing runs. A
    partial selection is never run as if it were the whole one.
- **Refused, but it looks like a match:** when RouterOS refuses a client that is
  paired and shows a matching label in the newest read, centrs asks once more. A
  client that had only lost its pairing for a moment is then checked and runs;
  one that shows a stale automatic label is refused again and is left out.
  centrs reads `/cmr/device` once more before it leaves a client out, so one
  that lost its pairing meanwhile is still named.
- **Binding:** `/cmr/device` is read before preflight, between preflight and
  the write gate, again for each member just before its own call (the prompt
  and the fan-out queue can both wait), and after dispatch. A device whose row
  is gone or whose `ids` key changed is not sent the command
  (`cmr/membership-changed`); a replacement row is never adopted, even when it
  matches the labels. If that per-member read fails, the member is not sent the
  command and its error says so (`context.dispatched: false`). The per-member
  read is host-side, not atomic with the call, because `numbers=` does not take
  `ids`. A client script could read its own `local-id` (CMR-D7), but centrs
  does not use that as a check. After dispatch, a sent result is reported
  as `cmr/outcome-unknown` if the key changed during the call, or if the
  inventory cannot be re-read (cancelled or unreadable) to confirm which client
  answered. A CMR `skipped` stays `cmr/client-disconnected`, because nothing was
  sent.
- **Write gate:** one `--yes`/TTY confirmation, naming how many clients will run
  it, how many were excluded, and through which controller. Clients that failed
  validation are never sent the command.
- **The controller login needs `read`, `write`, `test` and `reboot`**, all
  four, for a read as well as a write. RouterOS refuses `run-script` to any
  other login, and centrs reports that as `routeros/permission-denied` with
  `context.requiredPolicies` (#527, CMR15). The preflight normally gets that
  answer, and then nothing is dispatched. If the login loses a policy after the
  preflight, only the refused clients are not sent the command: the others may
  have run it, so check every member's result before a retry. A read-only
  controller login cannot use `--cmr`. centrs takes this from
  RouterOS's answer and does not read the login's group itself.
- **A login that has them is close to full control of every client it
  selects.** A script is not held to the login's policies: one without
  `policy` or `sensitive` added a user on a client (CMR11c), and quickchr's
  study also read a secret in plaintext and saved an unencrypted backup
  ([FINDINGS.md → run-script and policy](https://github.com/tikoci/quickchr/blob/main/examples/cmr/FINDINGS.md#run-script-and-policy)).
- **Dispatch:** one call per validated member, sending the input unchanged with
  `timeout=` set from `--timeout` (capped at 55 s, under CMR's ~60 s per-call
  ceiling). Every call pins `strategy=parallel fail-policy=continue
  freeze-frame-interval=20ms`. **Never retried.**
- **Outcomes** are a `FanoutData` envelope in inventory order, with exit codes
  0/2/1. The outer `meta.target` is the controller, and the settings,
  request and login every member shares are written once on the outer
  envelope ([constitution](../../docs/CONSTITUTION.md#result-envelope)). Each
  member's `meta.target.cmr` carries `{id, deviceKey, address}`. `success` → `data.ret` holds the client's output; a clipped
  output adds `cmr/output-truncated` and `meta.truncated`. `--max-results`
  applies per member, as in plain execute fan-out: a member whose rendered
  envelope (with its full meta, as it would render alone) exceeds it (UTF-8 bytes) becomes `input/max-results-exceeded`, and
  that error says the command already ran (`context.dispatched: true`). A `failed` runtime
  error maps through the usual `routeros/*` table. `skipped` →
  `cmr/client-disconnected`.
- **What a client script may not do:** RouterOS decides that on the client,
  when the statement runs, so `:parse` accepts it first. `/export file=` is the
  only one known to be refused: `cmr/policy-denied`. The script stops there,
  but statements before it already ran and are not rolled back; their output is
  in `context.output` (CMR11, CMR11b). `/export` without `file=` works, and
  multi-line commands run every line (the manual says single-line).
- **Unknown outcomes:** a CMR timeout (`timed out (6)`, `std failure: timeout
  (13)`), a local deadline, a cancellation, or a lost call after sending all
  give `cmr/outcome-unknown`. A cancellation before anything is sent, including
  one that makes an inventory read fail, is `cmr/cancelled`. On 7.26beta1 the client script **kept running**
  in each of these cases.
- **Validation metadata** reports what ran: `source: ":put [:parse ...] via cmr
  run-script"`, the same claim the console gate makes. There is no client
  `/console/inspect` stage.
- **No progress stream.** On 7.26beta1, `run-script` returned a client's
  output only when its script ended, and no `/cmr` menu recorded a running
  script (not re-checked on a later build). To watch a long
  CMR job, follow what it changes on a client:
  `centrs retrieve <client> /ip/address --follow` while
  `execute <controller> --cmr` adds addresses. That only works when the client
  can also be reached directly; otherwise re-run a read through `--cmr`.
- **Not on MCP** until delegated authorization is designed (#449). That design
  must not take RouterOS policy for a per-client limit (see above).
  `retrieve --cmr` is deferred: `docs/MATRIX.md` → CMR across
  surfaces.

`/cmr/device/dashboard` is an interactive console view, refused as
`cmr/console-only`. A plain path, abbreviated or not (`/cmr/dev/dash`), is
refused before dialing. Any other spelling is found in the `:parse` return
during validation, which resolves console spacing, a relative menu change
(`/cmr/device; dashboard`), blocks and `api POST /execute` scripts, and ignores
strings and comments. With `--validate=false` only the plain path is refused.
On 7.26beta1 it closed a native API session, and over REST it held the
controller's REST service for every caller for 10–30 s.

Calling `/cmr/device/run-script` yourself, through `api` or plain `execute`,
validates only the controller request. The envelope then carries the warning
`cmr/client-script-not-validated`.

### Fleet commands run directly (#453)

A controller's fleet commands are one request to one router that act on many
devices: `/cmr/device/{reboot,upgrade,pair,run-script}`,
`/cmr/upgrade/trigger`, `/cmr/upgrade/job/run-next`, and `add`, `set`,
`remove`, `enable` or `disable` on `/cmr/vlan`, `/cmr/wifi`,
`/cmr/wifi/radio` and `/cmr/upgrade`. They are write-shaped, so they need
`--yes`. Before that gate, plain `execute` (and `api`) reads the controller's
`/cmr/device` inventory, read-only, and resolves which rows the command
reaches, where it can (see "Not resolved" below). The command still runs
exactly as typed.

- **The gate names the reach.** The prompt and the `usage/confirmation-required`
  summary say how many CMR devices the command reaches and whether the
  controller's own row (`controller=true`) is one of them. `error.context.cmr`
  has `devices`, `connected`, `controllerIncluded`, `identities` and
  `inventory`.
- **How the selection is resolved.** `numbers` matches a row's `.id` or
  identity. `labels` follows the manual's rules over the row's `labels` and
  `auto-labels`: plain labels are OR, `+label` must match, `-label` excludes,
  `all` selects every row, and an expression with only exclusions starts from
  every row. On a 7.26beta1 lab this matched the device's own selection
  (a `run-script` probe per row) for every expression tried; the lab test
  re-checks it (CMR-D9). It is the controller's current view: a disconnected
  device's `auto-labels` can be stale. `/cmr/upgrade/trigger` reaches the rows
  whose `upgrade-rule` it names. A rule's `set`, `remove`, `enable` or
  `disable` reads the rule's own `labels`; a `set` that changes `labels`
  reaches the old and the new devices. WiFi band labels (`+2ghz`, `+5ghz`,
  `+6ghz`) pick radios, not devices, so they are left out.
- **Warnings, with or without `--yes`:**
  - `cmr/selection-includes-controller`: the selection includes the
    controller's own row (`labels=all` does, per the manual).
  - `cmr/rule-selects-every-device`: a rule command with no device `labels`
    (for `/cmr/vlan`, no `port-labels` either). The manual warns that such a
    VLAN rule provisions every port of every connected device, the controller
    included, and cuts the fleet's management access.
  - `cmr/empty-selection`: by the controller's inventory now, nothing is
    selected. RouterOS refuses this for a `/cmr/device` command; it accepts
    a rule whose labels match nothing.
- **Not resolved:** an abbreviated selector argument (`lab=all`),
  `--via ssh` or `mac-telnet`, `/cmr/upgrade/job/run-next` (a job's devices
  are not in the inventory), and a failed read. The gate still names the
  fleet command and says why its reach is unknown, for example `would reach
  the CMR devices it selects through controller ctl (not resolved: an upgrade
  job's devices are not in the inventory)`, and `error.context.cmr` has
  `unresolved` instead of the counts. A failed read never blocks the command.
  Two cases are not recognized as fleet commands at all and keep the plain
  wording: script-shaped input (a positional id or `[find …]`) and CDB fan-out
  to several controllers, which has its own gate.

## mac-telnet L2 validation

Decided (2026-06-06): the real-L2 integration path is `@tikoci/quickchr`'s
host-side L2 capture. The host runs a TCP server and the CHR gets a
`socket-connect` NIC; QEMU streams every guest Ethernet frame to the host
length-prefixed (4-byte BE length + raw frame), and **a frame written back is
injected into the guest — exactly the MAC-Telnet primitive**. Loopback-only,
cross-platform, no root and no native raw-L2 helper; REST/native-API keep a
separate user-mode NIC with hostfwd. Prefer `socket-connect` over `socket-mcast`
(the multicast netdev is broken on macOS — QEMU sets only `SO_REUSEADDR` where
macOS needs `SO_REUSEPORT`; mcast works on Linux/CI). Grounding: quickchr
`docs/mndp.md`, `examples/mndp/`, `test/lab/mndp/REPORT.md`.

`execute / mac-telnet` is now **`CHR-passed`** end to end over real L2 against
stock CHR 7.23.1 (`test/integration/mac-telnet-console.test.ts` +
`mactelnet-l2-bridge.ts`, examples 20–24): `executeEnvelope` resolves a MAC
target, the `MacTelnetAdapter` opens a `MacTelnetConsole` over a UDP datagram
transport, and reads, writes (REST-verified), and validation-rejects all work.

How it is wired:

- **Console transport, not request/response.** mac-telnet drives the RouterOS
  interactive console (`src/protocols/mac-telnet-console.ts`): it answers the
  login terminal-size probe, auto-clears the first-login license, syncs on the
  `[user@identity] >` prompt, emulates the CR/LF screen, and strips the echoed
  command + trailing prompt to return clean per-command output. The orchestrator
  runs the **raw CLI line** over the console (no structured path-POST / tagged
  talk); the `MacTelnetAdapter` reports `retrieve`/`inspect` as
  `transport/capability-unsupported` (mac-telnet is execute/terminal only).
- **A script runs as one block (#761).** A terminal has no exit status, and runs
  each line it is given on its own: a marker on the last line prints even after a
  failure, and a `:local` is gone on the next line. So `consoleScript` in
  `src/core/script-end.ts` sends `{`, the script, the end marker (#756) and `}`,
  and the script stops at its first error.
  On CHR 7.20.8, 7.25.3 and 7.26rc4, each of 632 commands that fail on a terminal
  left the marker out. The block is only for a script that passed the gate: with a
  syntax error inside it, the console prints the error and then the marker too.
  Another interactive console, such as the WinBox terminal, can use the same
  function.
- **Long scripts.** Input over 1,024 bytes goes in several datagrams, because
  RouterOS gave no reply to one larger than an Ethernet frame. The console is slow
  to read many lines: 4 KB of short lines took about 5 s and 8 KB about 20 s (CHR
  7.20.8 and 7.25.3), so raise `--timeout`, or use `transfer` and `/import`.
- **A command that asks a question times out.** `/system/reboot` prints `Reboot,
  yes? [y/N]:` on a terminal, also from a stored script, and centrs does not
  answer it.
- **Validation is one console `:parse`.** Over the console, `:put [:parse "<cmd>"]`
  prints both `syntax error` and `bad parameter <name>`, so a single gate covers
  syntax **and** the unknown-attribute (name-level) check — no `/console/inspect`
  table parsing. Maps to `validation/syntax` / `validation/unknown-attribute`,
  same codes as REST/native (see `docs/CONSTITUTION.md`, validation).
- **Auth (grounded):** MTWEI is required; a stock device offers a 16-byte MD5 salt
  but rejects the MD5 proof, so centrs advertises MTWEI (`src/protocols/mtwei.ts`)
  by default. `END_AUTH` ≠ success (a failed login emits `END_AUTH` then "Login
  failed" + `END`) → `transport/auth-failed`.
- **MTWEI hash encoding (grounded, #565):** RouterOS hashes shared `z` and the
  REDP1 loop seed minimal-length; `haakonnessjoen/MAC-Telnet`'s `mtwei.c` pads
  both to 32 bytes. When they differ, the padded proof fails. On CHR 7.25 over
  the L2 harness (2026-10-31): short-`z` logins accepted the minimal proof 8 of
  8 and rejected the padded proof 1 of 1 (about 700 logins). The `z` edge hits
  about 1 in 256 logins. The REDP1 edge depends on the salt RouterOS generates
  at each password change, about 1 in 317 changes; it fails every login until
  the next change. A password-rotation scan over raw handshakes to PASSSALT
  found divergent salts, and on one the minimal proof was accepted 3 of 3 while
  the padded proof was rejected 3 of 3, all with a clean 32-byte `z` to isolate
  the edge. The shared core is `src/protocols/ec-srp5.ts`.
- **Console quirks to know:** a successful write **prints no output** (no `.id`,
  unlike REST/native — `data.ret` is empty on a successful add); and there is a
  ~10s terminal-negotiation stall on every login (a latency cost, not a
  correctness issue — see `commands/terminal/README.md` for the optional fix).
- **Delivery:** the UDP transport sends to `--host`/`--port` (default L2 broadcast
  `255.255.255.255:20561`); the device replies to our source IP:port, and the
  in-packet MACs do the addressing. The device answers only broadcast delivery
  (unicast gets no reply), and only when the in-packet *source* MAC is the
  egress interface's real MAC — a synthetic source gets no reply on hardware
  (CHR answers it, so the suite cannot catch a wrong source). With the default
  host centrs sprays per-interface discovery with real MACs; with an explicit
  `--host <directed-broadcast>` it resolves the owning interface's MAC. The CHR
  test points `--host`/`--port` at the loopback L2 bridge.

Protocol selection: an unresolved MAC target auto-selects mac-telnet (covered by
`test/unit/execute.test.ts`); callers wanting IP-level execution opt into ARP
(`--resolve arp` + `--via native-api`/`rest-api`).

## Open shape questions

- ~~How to expose multi-line / async / progress output~~ — **resolved:**
  open-ended follow/streaming reads are `api … --stream` (NDJSON stream of
  envelopes; see `commands/api/README.md`). `execute` stays single-shot
  read/write; it does not grow a follow mode.
- ~~Whether `--strict` should reject "succeeded with stderr-like content."~~ —
  **decided:** `--strict` promotes any warning on an otherwise-successful run to
  `ok: false` (nonzero exit), like `-Werror`; the default stays lenient
  (`ok: true` with the warning in the `warnings` channel). Tracked code
  follow-up; the flag is under **Designed, not implemented** above.

These are deferred refinements to the already-grounded single-shot envelope,
not blockers for the `rest-api`/`native-api` cells.
