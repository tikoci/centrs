# execute — examples

Each numbered example is an executable spec, run against a CHR 7.23 router booted
by `@tikoci/quickchr`: `test/integration/execute.test.ts` covers examples 1–11
over REST and 12–19 over the native API; `test/integration/mac-telnet-console.test.ts`
covers examples 20–24 over mac-telnet (real L2 via the `socket-connect` bridge).
If a line here is not exercised by a test, the test file is wrong; if a line
passes only with `validate=false`, the **implementation** is wrong (see
`docs/CONSTITUTION.md`).

`$R` is `http://<host>:<rest-port>` resolved by quickchr. `$A` is `<host>` and
`$API_PORT` is the native API port (`chr.ports.api`). `$MAC` is the device MAC and
`$MT_HOST`/`$MT_PORT` are the mac-telnet UDP delivery endpoint (the loopback L2
bridge in CI). `$U` / `$P` are CHR credentials provided by the test harness.
`$ID` is the `.id` returned by the preceding add example in the same transport
section.

All write-shaped examples use `--yes` as the explicit non-interactive
confirmation flag. Without `--yes`, non-TTY writes fail before validation or any
RouterOS mutation; with a TTY, the CLI prompts before running the write.

## rest-api (`--via rest-api`)

### 1. Add an address with structured path-POST

Must succeed with `validate=true` (default). The CLI canonicalizes the command
as path `/ip/address`, verb `add`, and attributes `address`, `interface`, and
`comment`; the REST adapter uses the structured path-command endpoint rather
than script mode.

```bash
centrs execute $R '/ip/address/add address=198.51.100.10/32 interface=ether1 comment="centrs-execute-rest"' --via rest-api --username $U --password $P --yes
```

Envelope: `ok: true`, `data.ret` is a RouterOS internal id matching `/^\*[0-9A-F]+$/`,
`data[".id"]` carries the same value for downstream set/remove examples,
`meta.via=rest-api`, and `meta.validation.source` includes both
`:put [:parse ...]` and `/console/inspect`.

### 2. Set the address by `.id`

```bash
centrs execute $R "/ip/address/set numbers=$ID comment=centrs-execute-rest-set" --via rest-api --username $U --password $P --yes
```

Envelope: `ok: true`, `data` is empty or contains the RouterOS success record,
`meta.via=rest-api`, and re-reading `/ip/address/$ID` shows
`comment="centrs-execute-rest-set"`.

### 3. Remove the address by `.id`

```bash
centrs execute $R "/ip/address/remove numbers=$ID" --via rest-api --username $U --password $P --yes
```

Envelope: `ok: true`, `meta.via=rest-api`. A subsequent retrieve of
`/ip/address` does not contain `$ID`.

### 4. Run a non-path-shaped console command through `/rest/execute`

The command is a script-shaped console expression, not a slash path plus verb,
so REST must use the `/rest/execute` fallback.

```bash
centrs execute $R ':local a true; :if ($a = true) do={:put [/system/identity/get name]}' --via rest-api --username $U --password $P
```

Envelope: `ok: true`, `data` is string-shaped (`data.output` or `data.ret`) and
contains the CHR identity name, `meta.via=rest-api`, and
`meta.validation.syntax=true`. `meta.validation.semantic` is absent because
`/console/inspect` validates path-shaped commands, not arbitrary script
expressions (#535). The `$a` variable must survive the validation
wrapper: if that outer string expands it before `:parse`, this example fails even
though RouterOS accepts the original command.

### 5. Syntax reject before the write round-trip

Malformed CLI is rejected by the syntax gate before semantic validation or the
write round-trip.

```bash
centrs execute $R '/ip/address/add address="unterminated interface=ether1' --via rest-api --username $U --password $P --yes
```

Envelope: `ok: false`, `error.code=validation/syntax`, `meta.via=rest-api`, and
no address is added.

**Which stage rejects it changed in GH#354.** This input is now caught by the
*offline* stage, so `error.context.validationStage="offline"`,
`error.cause="explain/canonicalizer/unterminated-string"`,
`error.context.span={"start":24,"end":54}`, and the device is never contacted —
see V1–V3 below. It reached `:put [:parse ...]` before that. The code, the
`meta.via`, and the no-mutation guarantee are unchanged, which is why the
assertion in `test/integration/execute.test.ts` still reads `validation/syntax`.

### 6. Semantic reject that `:parse` accepts

Grounded on CHR 7.23: `:put [:parse "/ip/address/add no-such-arg=x"]` accepts
unknown attributes, so centrs must not treat a clean parse as semantic success.
`/console/inspect` rejects the attribute before the write.

```bash
centrs execute $R '/ip/address/add address=198.51.100.11/32 interface=ether1 no-such-arg=x' --via rest-api --username $U --password $P --yes
```

Envelope: `ok: false`, `error.code=validation/unknown-attribute`,
`error.context.parameter="no-such-arg"`,
`meta.validation.syntax=true`, `meta.validation.source=/console/inspect`, and
no address is added. This example is the product claim: syntax validation and
semantic validation are separate gates.

### 7. RouterOS error on `/rest/execute` HTTP 200

Assumption to verify on CHR 7.23: a script-mode RouterOS `:error` returns HTTP
200 from `/rest/execute` with a RouterOS failure string in the body. That body is
still a failed RouterOS result, not successful command output.

```bash
centrs execute $R ':error "centrs execute fixture trap"' --via rest-api --username $U --password $P
```

Envelope: `ok: false`, `error.code=routeros/command-failed` (or the more
specific grounded `routeros/*` mapping for the returned string),
`error.cause` preserves the original RouterOS string, and `meta.via=rest-api`.
This uses the same mapping table as native API `!trap` errors.

### 8. Pinned REST has no silent downgrade

`/rest/execute` is required for arbitrary script-shaped commands over REST. If
that capability is unavailable or disabled, `--via rest-api` must fail instead
of silently trying native API, SSH, or mac-telnet.

```bash
centrs execute $R ':put "requires rest execute"' --via rest-api --username $U --password $P
```

Envelope when REST cannot perform the operation: `ok: false`,
`error.code` starts with `transport/`, `meta.via=rest-api`, and
`meta.warnings` does not contain a protocol-downgrade warning. When REST can
perform it, the command succeeds over REST and still does not downgrade.

### 9. Non-TTY write without `--yes` is refused

```bash
centrs execute $R '/ip/address/add address=198.51.100.12/32 interface=ether1 comment="missing-confirm"' --via rest-api --username $U --password $P </dev/null
```

Envelope: `ok: false`, `error.code=usage/confirmation-required`,
`meta.via=rest-api`, no validation transport call is made, and no address is
added.

### 10. TTY write prompts before mutation

```bash
centrs execute $R '/ip/address/add address=198.51.100.13/32 interface=ether1 comment="tty-confirm"' --via rest-api --username $U --password $P
```

When stdin is a TTY, the CLI prompts for write confirmation. Answering `no` (or
EOF) returns `ok: false` with `usage/confirmation-required` and no mutation;
answering `yes` continues to validation and the write, returning the same
success envelope shape as example 1.

### 11. `--validate=false` probes without preflight gates

This escape hatch skips centrs syntax and semantic preflight validation but does
not suppress RouterOS errors from the write round-trip.

```bash
centrs execute $R '/ip/address/add address=198.51.100.14/32 interface=ether1 no-such-arg=x' --via rest-api --username $U --password $P --yes --validate=false
```

Envelope: `ok: false`, `error.code=routeros/unknown-attribute` (or the grounded
RouterOS `routeros/*` code for `unknown parameter no-such-arg`),
`error.cause` preserves the original RouterOS string, `meta.via=rest-api`, and
`meta.validation.enabled=false`.

## native-api (`--via native-api`)

The same execute contract over the RouterOS binary API. Validation still runs
through `:put [:parse ...]` and `/console/inspect`, issued as native API
commands. Attribute values are strings because the binary API does not carry
JSON scalar types.

### 12. Add an address with native `talk`

```bash
centrs execute $A '/ip/address/add address=198.51.100.20/32 interface=ether1 comment="centrs-execute-api"' --via native-api --port $API_PORT --username $U --password $P --yes
```

Envelope: `ok: true`, `data[".id"]` (or `data.ret`) is the new RouterOS
internal id, `meta.via=native-api`, and `meta.validation.source` includes both
`:put [:parse ...]` and `/console/inspect`.

### 13. Set the native-created address by `.id`

```bash
centrs execute $A "/ip/address/set numbers=$ID comment=centrs-execute-api-set" --via native-api --port $API_PORT --username $U --password $P --yes
```

Envelope: `ok: true`, `meta.via=native-api`, and re-reading `/ip/address/$ID`
shows `comment="centrs-execute-api-set"`.

### 14. Remove the native-created address by `.id`

```bash
centrs execute $A "/ip/address/remove numbers=$ID" --via native-api --port $API_PORT --username $U --password $P --yes
```

Envelope: `ok: true`, `meta.via=native-api`. A subsequent retrieve of
`/ip/address` does not contain `$ID`.

### 15. Native syntax reject

```bash
centrs execute $A '/ip/address/add address="unterminated interface=ether1' --via native-api --port $API_PORT --username $U --password $P --yes
```

Envelope: `ok: false`, `error.code=validation/syntax`, `meta.via=native-api`, and
no address is added. The native twin of example 5, and it moved the same way:
the offline stage rejects this input now, so the verdict no longer depends on
the transport at all.

### 16. Native semantic reject after clean parse

```bash
centrs execute $A '/ip/address/add address=198.51.100.21/32 interface=ether1 no-such-arg=x' --via native-api --port $API_PORT --username $U --password $P --yes
```

Envelope: `ok: false`, `error.code=validation/unknown-attribute`,
`meta.validation.syntax=true`, `meta.validation.source=/console/inspect`, and
no address is added. The failure must be classified as validation, not as a
native API `!trap`, because the semantic gate catches it before the write.

### 17. Native `!trap` uses the shared RouterOS error table

With validation disabled, the unknown attribute reaches RouterOS and native API
returns a `!trap` message.

```bash
centrs execute $A '/ip/address/add address=198.51.100.22/32 interface=ether1 no-such-arg=x' --via native-api --port $API_PORT --username $U --password $P --yes --validate=false
```

Envelope: `ok: false`, `error.code=routeros/unknown-attribute` (the same code as
REST for the same RouterOS string), `error.cause` preserves the original
`!trap` message, `meta.via=native-api`, and `meta.validation.enabled=false`.

### 18. Native non-TTY write without `--yes` is refused

```bash
centrs execute $A '/ip/address/add address=198.51.100.23/32 interface=ether1 comment="api-missing-confirm"' --via native-api --port $API_PORT --username $U --password $P </dev/null
```

Envelope: `ok: false`, `error.code=usage/confirmation-required`,
`meta.via=native-api`, no validation command is sent, and no address is added.

### 19. Script-mode command runs through `/execute` with `as-string` (parity with REST)

A non-path-shaped console expression over native-api falls through to
`/execute` the same way REST does (example 4), instead of being refused.
`as-string` makes native `/execute` block and return the captured output
rather than scheduling a background job and returning only its id.

```bash
centrs execute $A ':put [/system/identity/get name]' --via native-api --port $API_PORT --username $U --password $P
```

Envelope: `ok: true`, `data.ret` is a string containing the CHR identity (same
shape and cross-transport value as example 4 over REST), `meta.via=native-api`,
and `meta.validation.syntax=true`. Regression coverage for the bug where the
native adapter sent `/execute` without `as-string`, silently discarding
captured output.

## mac-telnet (`--via mac-telnet`)

Layer-2 execute over the RouterOS interactive console (UDP/20561). `$MAC` is the
device MAC; `$MT_HOST`/`$MT_PORT` are the UDP delivery endpoint (L2 broadcast in
the field, the `quickchr` loopback L2 bridge in CI). Validation over mac-telnet
is a **single console `:put [:parse …]`** — it reports both `syntax error` and
`bad parameter <name>`, so it covers the syntax *and* the unknown-attribute gate
at once (no `/console/inspect` table parsing). The console opens through a
first-login license screen (auto-answered) and a ~10s terminal-negotiation stall;
**a successful write prints nothing** over the console (no `.id`/`ret`, unlike
REST/native). Examples 20–24 are green via `bun run test:integration`
(`test/integration/mac-telnet-console.test.ts`, CHR 7.23.1) over the real L2
bridge; the console reader is also exercised directly in the same test.

A paged `/system/script print` returns `routeros/mac-telnet-pager` (#677).
The reader quits the pager and waits for the prompt before reporting the
error. The next command in the same session runs normally. Request the
complete listing with `/system/script print without-paging`.

### 20. Read a command over mac-telnet

```bash
centrs execute $MAC '/system/identity/print' --via mac-telnet --host $MT_HOST --port $MT_PORT --username $U --password $P
```

Envelope: `ok: true`, `meta.via=mac-telnet`, `data.ret` is the console output and
contains the device identity (cross-checked against REST). `meta.validation.source`
is `:put [:parse ...] over mac-telnet`.

RouterOS 7.23.6/7.24.3/7.25beta4 print a one-property menu's value one
character per line (GH#352), so the comparison collapses `print` column
wrapping on both sides rather than asserting the device's layout.

### 21. Write (add) over mac-telnet

```bash
centrs execute $MAC '/ip/address/add address=198.51.100.40/32 interface=ether1' --via mac-telnet --host $MT_HOST --port $MT_PORT --username $U --password $P --yes
```

Envelope: `ok: true`, `meta.via=mac-telnet`, `data.ret` is empty (a successful
console write prints nothing — there is no `.id` to return). A subsequent REST
read of `/ip/address` shows `198.51.100.40`.

### 22. Validation rejects an unknown attribute over mac-telnet

```bash
centrs execute $MAC '/ip/address/add address=198.51.100.41/32 interface=ether1 no-such-arg=x' --via mac-telnet --host $MT_HOST --port $MT_PORT --username $U --password $P --yes
```

Envelope: `ok: false`, `error.code=validation/unknown-attribute`,
`meta.via=mac-telnet`, and no address is added — the console `:parse` gate
catches `no-such-arg` before any mutation.

### 23. A refused command over mac-telnet is a failure (#761)

```bash
centrs execute $MAC '/ip/firewall/address-list/add list=mt761 address=192.0.2.9; /queue/simple/add name=q target=zz' --via mac-telnet --host $MT_HOST --port $MT_PORT --username $U --password $P --yes --json
```

RouterOS adds the address and refuses the queue. A terminal has no exit status,
so `execute` tells from its [end marker](README.md#mac-telnet-l2-validation).
Envelope: `ok: false`, `error.code=routeros/command-failed`, exit `1`, with the
text in `error.context.detail`, `partialRunPossible: true`, and the
`transport/write-outcome-unknown` warning. These fail too:
`/interface/ethernet/set ether1 mtu=99999999`, `/system/clock/set date=foo`,
`:put before; :error boom` and `/import nosuch.rsc`.

These stay `ok: true`, with the output RouterOS gives: `:put "division by zero"`,
a caught error printed last, `:put ""`, and `:put before; :return 5`.

### 24. Several lines run as one script over mac-telnet (#761)

```bash
centrs execute $MAC $':local x "division by zero"\n:put $x' --via mac-telnet --host $MT_HOST --port $MT_PORT --username $U --password $P --yes
```

Envelope: `ok: true`, `data.ret` is `division by zero`. The lines share `$x`, and
with `:put a`, `:error boom` and `:put c` on three lines, the script stops at the
error and `c` is not printed.

## ssh (`--via ssh`)

Execute over the RouterOS SSH server using the **host `ssh`** client. RouterOS
grants no pseudo-tty, but `ssh user@host "<command>"` runs one single-line console
command and returns **clean** output (no prompt, no ANSI, no echo) — so each
execute is one `ssh` invocation (a fresh login, like the SFTP batch client), and
the only post-processing is trimming the console's column padding. Validation is
the **same single console `:put [:parse …]`** as mac-telnet (over SSH it returns
the identical `(evl …)` / `bad parameter <name>` strings), so syntax and the
unknown-attribute gate are covered at once. Key auth is the path (`--ssh-key` /
agent); `--insecure` accepts the device's host key. `$SSH_PORT` is the SSH port,
`$KEY` the private key. Examples S1–S4, S6 and S7 are green via
`bun run test:integration` (`test/integration/execute-ssh.test.ts`, CHR
7.23.1; S6–S7 on 7.25.1 and 7.24.6).

### S1. Read a command over ssh

```bash
centrs execute 127.0.0.1 '/system/identity/print' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure
```

Envelope: `ok: true`, `meta.via=ssh`, `data.ret` is the cleaned console output and
contains the device identity (cross-checked against REST). `meta.validation.source`
is `:put [:parse ...] over ssh`.

RouterOS 7.23.6/7.24.3/7.25beta4 print a one-property menu's value one
character per line (GH#352), so the comparison collapses `print` column
wrapping on both sides rather than asserting the device's layout.

### S2. Multi-line read returns cleaned, column-aligned output

```bash
centrs execute 127.0.0.1 '/system/resource/print' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure
```

Envelope: `ok: true`; `data.ret` contains the running RouterOS version (each line
trimmed of trailing padding, CRLF normalized).

### S3. Write (add) over ssh

```bash
centrs execute 127.0.0.1 '/ip/address/add address=198.51.100.50/32 interface=ether1' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure --yes
```

Envelope: `ok: true`, `meta.via=ssh`, `data.ret` empty (a successful console write
prints nothing). A subsequent REST read of `/ip/address` shows `198.51.100.50`.

### S4. Validation rejects an unknown attribute over ssh

```bash
centrs execute 127.0.0.1 '/ip/address/add address=198.51.100.51/32 interface=ether1 bogus=x' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure --yes
```

Envelope: `ok: false`, `error.code=validation/unknown-attribute`, `meta.via=ssh`,
and no address is added — the console `:parse` gate catches `bogus` pre-mutation.

### S5. An explicit rejected key cannot fall back to an unrelated agent key

`test/integration/ssh-identity.test.ts` imports `$KEY` on a disposable CHR and
loads it into a private SSH agent. `$WRONG_KEY` is a second, untrusted key.
The test uses an empty OpenSSH config so no other `IdentityFile` is selected.

```bash
centrs execute 127.0.0.1 ':put [/system/identity/get name]' --via ssh --port $SSH_PORT --username $U --ssh-key $WRONG_KEY --insecure --json
centrs transfer 127.0.0.1 list --via sftp --port $SSH_PORT --username $U --ssh-key $WRONG_KEY --insecure --json
printf ':put ("centrs-identity:" . [/system/identity/get name])\n/quit\n' | centrs terminal 127.0.0.1 --via ssh --port $SSH_PORT --username $U --ssh-key $WRONG_KEY --insecure
```

Execute and transfer fail with `auth/failed`; the terminal relay preserves
OpenSSH's nonzero exit and `Permission denied` diagnostic. The test disables
interactive prompts on its terminal relay. Controls using `$KEY`, or omitting
`--ssh-key` to use the private agent, succeed for all three commands.

### S6. A multi-line script runs as one unit over ssh

Over SSH exec, RouterOS ends the prompt at every LF (and CRLF): each line would
run on its own, so menu context, `:local` values and `{ }` blocks would not
carry across lines, and a later line could exit 0 after an earlier one failed.
CRLF is not a console line ending here: it behaves exactly like LF on every
S6 script (a failing middle line still lets the next run, with exit 0), even
though RouterOS's own output uses CRLF. A CR is a line break inside the prompt,
like Enter inside a console block. So
centrs sends a script's line breaks as CR, and it runs the way `:parse`
validated it and the way REST and native-API `/execute` run it (CHR 7.25.1 and
7.24.6, #576).

```bash
centrs execute 127.0.0.1 $'/ip/firewall/address-list\nprint where list=centrs-s6\n' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure --yes --json
centrs execute 127.0.0.1 $':local x 17\n:put $x' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure --yes --json
centrs execute 127.0.0.1 $':put before\n:error boom\n:put after' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure --yes --json
```

The first two are `ok: true`: the `print` runs in the address-list menu, and
`data.ret` of the second is `17`. The third passes `:parse` (`:error` fails at
run time) and stops at its second line: `ok: false`,
`error.code=routeros/command-failed`, and `error.context` carries
`exitCode: 1` (sometimes `0` before RouterOS 7.26beta3, see
[SSH exit status](README.md#ssh-exit-status)), the `output` (`before` and
`boom (:error; line 2)`, never `after`) and `partialRunPossible: true`; a write that fails like this also gets
`transport/write-outcome-unknown`. Over SSH, a RouterOS diagnostic the error
table recognizes keeps its specific code instead (for example
`bad command name …` is `routeros/unknown-path` with its position), also when
it follows earlier output: `:put before` then a duplicate
`/ip/firewall/address-list/add` reads `failure: already have such entry` from
the output's last line, and `context.output` keeps both lines. A loop counts
too: `:foreach i in={1;2} do={ /ip/firewall/address-list/add … }` adds the
entry on its first iteration and fails on the second, so it is
`partialRunPossible` with `transport/write-outcome-unknown`. Line breaks are
read from the script as written, so a CRLF comment inside a continued
statement (`:put \` CRLF `# comment` CRLF `"after"`) still prints `after`. A raw line
break inside a quoted string cannot be sent this way and is refused before
anything is sent (`transport/capability-unsupported`); write it as `\n` inside
the string.

### S7. A cut-off script is an execution timeout that keeps its partial output

```bash
centrs execute 127.0.0.1 ':put begin; :delay 6s; :put end' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure --yes --timeout 3s --json
```

Envelope: `ok: false`, `error.code=transport/timeout`, summary "did not finish
within 3s; the command may still be running on the router", and
`error.context` carries `timeoutMs: 3000`, `sessionReached: true`,
`partialOutput: "begin"`, `outputComplete: false`. The remediation names `--timeout` and
`CENTRS_TIMEOUT`. Killing the local `ssh` does not stop the script on the
router: on CHR 7.25.1 and 7.24.6 a script's write landed about 10 s after the
cutoff (#592). Each exec is a fresh `ssh` login, so the session counts as
reached only on evidence from this invocation: OpenSSH logged
`Authenticated to …` (centrs runs it with `LogLevel=VERBOSE`), or the command
printed output. A silent `:delay 6s` cut at 3s is therefore still an execution
timeout. A timeout with neither, such as an unreachable host or a handshake
that stalls after the `:parse` check answered, does not claim the command is
running: its summary says the connection or login may not have completed, and
`sessionReached` is `false`. Such a command was never sent, so a write gets no
`transport/write-outcome-unknown` warning. A `:parse` check that logged in and
then ran out of budget says the command was not sent (`commandSent: false`).

### S8. A script that stops early fails, whatever its exit status (#756)

```bash
centrs execute 127.0.0.1 ':put before; :global f do={ :global f; [$f] }; $f' --via ssh --port $SSH_PORT --username $U --ssh-key $KEY --insecure --yes --json
```

The function calls itself until the console crashes. Before 7.26, RouterOS then
returns `before` with exit 0 and no error. Envelope: `ok: false`,
`error.code=routeros/command-failed`, `error.context.output: "before"` and
`partialRunPossible: true`. On 7.26rc4 the session hangs and ends as
`transport/timeout`.

A caught error that the script prints last is `ok: true`, and so is a command
that restarts the router (`:put a; /system/reboot`).

## Offline gate (stage 1)

Validation runs offline before it runs on the device
([`docs/CONSTITUTION.md` → Validation is the product](../../docs/CONSTITUTION.md#validation-is-the-product),
GH#354). These two prove the stage exists and that a stage-1 rejection reaches no
router. Run by `test/integration/execute.test.ts`.

### V1. Offline reject, with the device stage never asked

`:put [` is an unclosed bracket. The old local quote preflight counted quotes
only, so this used to cost a full round trip to be told no; the analyzer rejects
it with a byte span before anything is dialed.

```bash
centrs execute $R ':put [' --via rest-api --username $U --password $P --json
```

Envelope: `ok: false`, `error.code=validation/syntax`,
`error.context.validationStage="offline"`,
`error.context.span={"start":5,"end":6}`,
`error.context.diagnostics[0].code="explain/canonicalizer/unclosed"`,
`error.position` absent (the offline byte offset is never dressed up as a
RouterOS-reported one), `meta.validation.source` is the offline analyzer, and
`meta.validation.stages` is `offline: failed` followed by `device: skipped`.

### V2. The same rejection with no reachable router at all

The proof that stage 1 opens no connection: point the same command at a port
nothing is listening on. A gate that dialed first would report a
`transport/*` error or hang until the timeout.

```bash
centrs execute 127.0.0.1:1 ':put [' --via rest-api --username $U --password $P --json
```

Envelope: identical to V1 — `ok: false`, `error.code=validation/syntax`,
`error.context.validationStage="offline"` — and **not** a `transport/*` code.

### V3. `--validate=false` disables the offline stage too

One flag, one meaning. The escape hatch has to reach stage 1, or a caller hitting
an analyzer defect would have no way past it. RouterOS then rejects the command
itself on the run.

```bash
centrs execute $R ':put [' --via rest-api --username $U --password $P --json --validate=false
```

Envelope: `ok: false`, `error.code=routeros/request-failed` with RouterOS's own
`syntax error (line 1 column 7)` in the summary — the **device** rejecting it, not
centrs — plus `meta.validation.enabled=false`, `meta.validation.result="skipped"`,
and `meta.validation.stages` listing **both** stages as `skipped`. A gated
surface always reports every stage, so a consumer reading `stages` never has to
special-case the disabled shape.

### V4. A device-only `missing …` rejection is still a rejection

The offline stage passes `/ip/address/find where=`: an empty `where` is not a
structural fault it can see. RouterOS's `:parse` returns
`missing value for where (line 1 column 24)` (CHR 7.24.4), a bare diagnostic
like `syntax error`, so the device stage must reject it (GH#375). Before that
fix the classifier only knew `syntax error`, `bad command name` and
`expected …`, so it reported this reply as a pass and the command ran.

```bash
centrs execute $R '/ip/address/find where=' --via rest-api --username $U --password $P --json
```

Envelope: `ok: false`, `error.code=validation/syntax`, `error.context.detail`
is RouterOS's own `missing value for where (line 1 column 24)`,
`error.position={"line":1,"column":24}`, and `meta.validation.stages` is
`offline: passed` followed by `device: failed`. `meta.validation.syntax=false`,
and `semantic` is absent: `:parse` refused the command, so the name-level check
was never asked (GH#435).

CHR 7.24.4 controls, via `:put [:parse "…"]`: `find where` without `=` parses
(IL). `print where=` is rejected differently (`expected end of command`, at
`where`). An unclosed bare `{` block or menu block (`/ip address {` then
newlines) returns `missing closing brace (line 3 column 1)`, while an unclosed
`do={` returns `expected closing brace`. Offline analysis usually catches the
unclosed-brace cases first.

### V5. A menu from a package that is not installed is not a syntax error

RouterOS's `:parse` reports a menu the device does not have as a syntax fault —
`syntax error (line 1 column 10)` for `/zerotier/print`, pointing at the `/`
after the absent segment, and `bad command name container (line 1 column 2)` for
the space spelling `/container print` (CHR 7.23.7). centrs locates the segment,
looks the path up in its path catalog, and names the package (GH#361).

```bash
centrs execute $R '/zerotier/print' --via rest-api --username $U --password $P --json
centrs execute $R '/container print' --via rest-api --username $U --password $P --json
```

Envelope: `ok: false`, `error.code=validation/package-missing`,
`error.context.path` is `/zerotier` (then `/container`),
`error.context.packages` names the published package, the remediation points at
`/system/package/print` and never at the syntax, and `error.position` and
`error.context.detail` keep RouterOS's own column and words. V5–V7 all report
`meta.validation.syntax=false`, and `semantic` is absent because the
name-level check was never asked (GH#435, #535).

### V6. A menu no RouterOS build has is an unknown path

```bash
centrs execute $R '/ip/nosuchmenu/print' --via rest-api --username $U --password $P --json
```

Envelope: `ok: false`, `error.code=validation/unknown-path`,
`error.context.path=/ip/nosuchmenu`, `error.context.segment=nosuchmenu`. The
path catalog covers every 7.10–7.25 build with all extra packages, so a path it
lacks is not a missing package.

### V7. A published menu gated on more than a package

```bash
centrs execute $R '/interface/w60g/print' --via rest-api --username $U --password $P --json
```

Envelope: `ok: false`, `error.code=validation/menu-unavailable`,
`error.context.path=/interface/w60g`, and `error.context.gates` carries both
published gates — package `wireless-rep` and hardware capability `60ghz` —
because a 60 GHz menu can be absent with the package installed. Nested and later
statements locate the same way (`:put [/interface/w60g/get [find] disabled]`
points at column 22). A menu-scope block (`/ip { nosuchmenu print }`) or a menu
named on an earlier line abstains and stays `validation/syntax`: the offline
analyzer does not resolve that parent, and centrs does not guess it.

### V8. Wrong credentials: the device stage is not reached (GH#435)

```bash
centrs execute $R '/system/identity/print' --via rest-api --username centrs-wrong --password centrs-wrong --json
```

Envelope: `ok: false`, `error.code=transport/auth-failed`. `meta.validation`
has no `result`, `syntax` or `semantic`. Its stages are `offline: passed`, then
`device: skipped` with `reason: "not reached: transport/auth-failed"`. RouterOS
answered 401 before `:parse` could give a verdict.

### V9. A stray `}` that RouterOS would silently discard is refused (#504)

A `}` or `]` that closes nothing at the top level makes RouterOS accept the
script and stop reading there: everything from that byte on is dropped without a
word. `/system identity set name=a}` sets the identity to `a`. `explain` reports
it as a `warning`, because nothing is rejected (`commands/explain/examples.md`
example 42). The gate refuses that one warning by code, because the script the
device would run is not the one that was written.

```bash
centrs execute $R ':put "first"};:put "second"' --via rest-api --username $U --password $P --json
```

Envelope: `ok: false`, `error.code=validation/syntax`,
`error.context.validationStage="offline"`, `error.context.span` covering the `}`
through the end of the input, and
`error.context.diagnostics[0].code="explain/canonicalizer/discarded-close"`. With
`--validate=false` the device runs it and prints only `first`.

### V10. The device stage reads the whole `:parse` reply (#755)

RouterOS words some rejections in ways of their own. `limit=zz` gives
`expected , (line 1 column 104)`:

```bash
centrs execute $R '/ip/firewall/address-list/add list=i755 address=192.0.2.9; /ip/firewall/filter/add chain=input limit=zz action=drop' --via rest-api --username $U --password $P --yes --json
```

Envelope: `ok: false`, `error.code=validation/syntax`, exit `1`, with RouterOS's
text in `error.context.detail` and its position in `error.position`. The script is
not sent, so the address is not added and there is no
`transport/write-outcome-unknown` warning. `time=zz` (`expected - …`) and
`limit=1/1s,5:x` (`bad mode value x …`) fail the same way.

A valid script can print such text, on a line of its own too, and runs:

```bash
centrs execute $R ':put "first\nexpected value (line 1 column 45)\nlast"' --via rest-api --username $U --password $P --json
centrs execute $R $'# expected , (line 1 column 45)\n:put a' --via rest-api --username $U --password $P --yes --json
```

Envelope: `ok: true`, with the printed text in `data.ret`. (The write gate asks for
`--yes` when a script starts with a comment.) The integration tests
run V10 over `rest-api`, `native-api`, `ssh` and `mac-telnet`, and the rejections
through `api` on `/execute` and live `explain` as well.

## Write authorization and returned runtime faults

These regressions are transport-independent and run in
`test/integration/execute.test.ts` (with MCP's selector form also covered by
`test/integration/mcp.test.ts`).

### W1. Script-mode selector and positional writes still require confirmation

```bash
centrs execute $R '/ip/address/remove [find comment=centrs-write-gate]' --via rest-api --username $U --password $P </dev/null
```

The same contract holds for `/ip/address/remove *1`. Both stay script-mode so
RouterOS receives the raw selector/id syntax, but the independent safety gate
returns `usage/confirmation-required` before validation or mutation.

### W2. Non-CRUD mutation verbs still require confirmation

```bash
centrs execute $R '/ip/address/disable numbers=*1' --via rest-api --username $U --password $P </dev/null
```

Envelope: `ok: false`, `error.code=usage/confirmation-required`; the address
remains enabled. Unknown RouterOS menu verbs also fail closed as write-shaped.
Root mutators such as `/import` and indirect execution through `:execute` use
the same gate.

### W3. Space-separated menu reads run without confirmation

```bash
centrs execute $R '/system identity print' --via rest-api --username $U --password $P </dev/null
```

Envelope: `ok: true`. The space-separated spelling puts menu segments and the
verb in bare words, so the gate walks the known menu prefix and reads the first
word past it as the verb. `/ip address print where …` and
`:put [/system identity get name]` are reads the same way. The walk is also what
keeps an unlearned command gated: `/user expire-password print` names
`expire-password`, a published command outside both verb allowlists, whose
argument happens to be `print`, so it returns `usage/confirmation-required`.
Every command head in a statement is checked, including `[…]` and `do={…}`
bodies.

### W4. Pure script functions are reads; an output file is not (#458)

```bash
centrs execute $R ':put [:serialize to=json [/system/resource/print as-value]]' --via rest-api --username $U --password $P </dev/null
```

Envelope: `ok: true` without `--yes`; `data.ret` parses as JSON whose
`version` is the router's. `:delay`, `:convert`, `:deserialize`, `:find`,
`:timestamp`, `:rndnum`, `:rndstr`, the `:to*` converters, `:retry` and `:time` are reads
too; any command inside their arguments or `{…}` bodies is still checked.
RouterOS runs only a `{…}` block in a script-typed argument and refuses a quoted
string there, so no body hides in text. `:serialize … file-name=centrs-w4`
creates a device file, so it returns `usage/confirmation-required`, as `file=`
does under a read verb. `:global`, `:set`, `:execute` and `:parse` stay writes.

### W5. Abbreviated output-file arguments keep the write gate

```bash
centrs execute $R '/system identity export fi=centrs-w5' --via rest-api --username $U --password $P </dev/null
centrs execute $R ':serialize to=json value=1 file-n=centrs-w5.json' --via rest-api --username $U --password $P </dev/null
```

Both return `usage/confirmation-required` and create no file. The same
commands with `--yes` pass validation and create `centrs-w5.rsc` and
`centrs-w5.json`, respectively. Native API has the same result. Through
`centrs_execute`, an `mcp=ro` record returns `cdb/write-not-permitted` with or
without `confirm: true`, and creates no file.

RouterOS also accepts `fi "centrs-w5"` and `file-n "centrs-w5.json"`, without
`=`. They keep the same confirmation and MCP policy gates, including when
serialize's file argument follows a nested value expression.

`test/integration/execute-write-gate.test.ts` proves the refusal, absence and
confirmed creation. The export control runs on the selected channel; the
serialize control pins CHR 7.26beta1, where its file output was reproduced.
The export uses CLI script spelling: structured attribute validation requires
full argument names and rejects `fi` as `validation/unknown-attribute`.
This is a grounding version, not an introduction boundary. Unknown or
ambiguous output-file prefixes stay write-shaped until the device resolves
them.

### W6. A bare menu path needs no confirmation and answers with a steering tip

```bash
centrs execute $R '/system/identity' --via rest-api --username $U --password $P
```

No `--yes` gate: a truly bare known-menu path is console navigation, a no-op
read, and structured mode proves the input is a single path token with no
follow-up. The device still answers truthfully — `routeros/unknown-path` on
REST and native API, carrying RouterOS's own `no such command` — and the
envelope carries
`tip/execute-bare-menu-path`, naming `/system/identity/print` (or
`centrs retrieve $R /system/identity`) as the read that answers. A bare
no-argument *command* such as `/system/reboot` stays write-shaped and still
requires confirmation.

`test/integration/execute-write-gate.test.ts` proves the gate stays open for
navigation and shut for no-arg writes, on REST and native API.

### R1. A post-validation `/execute` rejection fails the overall envelope

```bash
centrs execute $R '/ip/service/set www-ssl certificate=nope' --via rest-api --username $U --password $P --yes --json
```

Envelope: `ok: false`, `error.code=routeros/invalid-value`, exit `1`, while
`meta.validation.result="passed"` and both stages remain `passed`: the rejection
happened at run time, after the scoped checks completed. The same result is
asserted over native API.

### R2. Error-like prose remains ordinary script output

```bash
centrs execute $R ':put "status: no such item appears in ordinary output"' --via rest-api --username $U --password $P --json
```

Envelope: `ok: true`. Returned-text classification uses anchored grounded
shapes; it does not fail arbitrary output merely because it contains an error
phrase.

### R3. A script past ~60 s over native API: RouterOS drops the reply (#639)

```bash
centrs execute $A ':delay 65s; :put x' --via native-api --port $API_PORT --timeout 200s --username $U --password $P --json
```

Envelope: `ok: false`, `error.code=routeros/action-timed-out`,
`error.context.detail` carrying RouterOS's `action timed out (13)`, and
`meta.validation.result="passed"`: the script was dispatched. RouterOS 7.25 and
later report it when the script ends (about 65 s); 7.24.6 at a fixed 60 s,
while the script keeps running. `--timeout 200s` changes neither. The
write-shaped form (`:delay 65s; /ip/address/add …` with `--yes`) fails the same
way and carries `transport/write-outcome-unknown`, and
`centrs retrieve $A /ip/address --via native-api --port $API_PORT --username $U --password $P --until comment=… --wait 20s`
then finds the address: the script ran to the end.

`test/integration/execute.test.ts` runs both at once on one CHR.

### R4. A missing item and an unknown path are different codes (#659)

```bash
centrs execute $R '/system/script/run number=nosuch' --via rest-api --username $U --password $P --yes --json
centrs execute $R '/ip/address/set *FFFF comment=x' --via rest-api --username $U --password $P --yes --json
centrs execute $R '/system/script/nosuch' --via rest-api --no-validate --username $U --password $P --yes --json
centrs execute $R '/nosuch/thing/print' --via rest-api --no-validate --username $U --password $P --yes --json
```

The first two fail as `routeros/no-such-item`: the menu exists, but no item
matches. RouterOS answers a bare HTTP 404 over REST, `no such item` on the
native API, and `no such item (4) (/ip/address/set; line 1)` through
`/execute`. The last two fail as `routeros/unknown-path`: RouterOS's
`no such command`, `no such command prefix` (native) or
`no such command or directory (nosuch)` (REST). The same codes are asserted
over native API.

A script that prints before it fails returns the diagnostic as its last line,
location included: `:put before; /ip/address/set *FFFF comment=x` returns
`before\r\nno such item (4) (/ip/address/set; line 1)` and fails as
`routeros/no-such-item`, through `execute` and through
`centrs api $R execute -X POST -f script=…`. A script line naming a verb the
menu lacks prints `bad command name … (line N column M)` last and fails as
`routeros/unknown-path`. Text that only starts with these phrases, or follows
them, stays ordinary output.

`test/integration/routeros-error-classes.test.ts` runs all four on both
transports.

### R5. A script that prints and then fails is a failure (#743)

```bash
centrs execute $R ':put before; :error boom' --via rest-api --username $U --password $P --yes --json
```

Envelope: `ok: false`, `error.code=routeros/command-failed`, exit `1`, with all of
the output in `error.context.detail`: `before\r\nboom (:error; line 1)`. A message
RouterOS wrote keeps its own code: an address on an unknown interface is
`routeros/invalid-value`. `:put before; :put "boom"` and an error the script
catches without printing it stay `ok: true`.

### R6. A failed `/import verbose=yes` has no location (#743)

```bash
centrs execute $R '/import setup.rsc verbose=yes' --via rest-api --username $U --password $P --yes --json
```

When a line of the file fails, the output ends with `Script Error: …` under the
`#line N` echo of that line. Envelope: `ok: false`, with
`error.code=routeros/command-failed` for the file's own `:error`, whatever its
words, and `routeros/invalid-value` for a value RouterOS refused.

### R7. Reading the log after a failure is a success (#743)

```bash
centrs execute $R '/log/print where message~":error; line 1"' --via rest-api --username $U --password $P --json
```

Envelope: `ok: true`, although the output ends with
`script,error … boom (:error; line 1)`: RouterOS logs a failed script with the
location it returns.

`test/integration/execute.test.ts` runs R5 to R7 on both transports.

### R8. A script that stops without a location is a failure (#756)

```bash
centrs execute $R '/ip/firewall/address-list/add list=p address=192.0.2.9; /queue/simple/add name=q target=zz' --via rest-api --username $U --password $P --yes --json
```

RouterOS adds the address, refuses the queue, and gives no location:
`invalid value for argument target:` and indented lines. Envelope: `ok: false`,
`error.code=routeros/command-failed`, exit `1`, with that text in
`error.context.detail`, `partialRunPossible: true`, and the
`transport/write-outcome-unknown` warning. The same goes when one of these
takes the place of the queue command, after the address: `:local a 5; :set ($a->1) 5`,
`/snmp/community/add name=c addresses=zz`, `:put ":return 5"; :put (1 / 0)`,
`:put "\$[:return 5]"; :put (1 / 0)`, `/quit`, and from 7.24
`/interface/print order-by=a,b,c,d`.

These stay `ok: true`, with the output RouterOS gives: `:put "division by zero"`,
a caught error printed last (`:onerror e in={:error boom} do={:put $e}`),
`:put ""`, `:put before; :return 5`, and a script that ends in `\` and a line break,
with or without a comment after it. `test/integration/execute.test.ts` runs R8 on
both transports. See the [README](README.md) for how `execute` tells.

## Target selection (fan-out)

These exercise the shared target-selection grammar
([`docs/CONSTITUTION.md` → Target selection grammar](../../docs/CONSTITUTION.md#target-selection-grammar)),
run by `test/integration/execute-fanout.test.ts` when CHR integration is enabled.
`$CDB` has two records in group `fanout-chr`: record 0 is the live CHR (comment
fact `role=edge`) and record 1 is an unreachable REST URL (`role=core`). Note the
execute `--` boundary: targets/selectors come before it, the command after.

### F1. Group fan-out of a read command

```bash
centrs execute --group fanout-chr --via rest-api --cdb-file $CDB --json -- /system/resource/print
```

`ok: true`, `data.summary = { total: 2, ok: 1, failed: 1 }`, targets ordered by
`recordIndex`, `meta.operation.kind = fanout`; the unreachable target is an inner
`ok: false` (`transport/connection-refused`). Process exit `2`.

### F2. Empty / unknown group

```bash
centrs execute --group no-such-group --via rest-api --cdb-file $CDB --json -- /system/resource/print
```

`ok: true`, `data.summary = { total: 0, ok: 0, failed: 0 }`,
`warnings` include `cdb/empty-group`. Exit `0`.

The same group with a write is an outer error, with or without `--yes`, so a
misspelled group cannot pass for a successful bulk write (#460):

```bash
centrs execute --group no-such-group --via rest-api --cdb-file $CDB --yes --json -- '/system/identity/set name=x'
```

`ok: false`, `error.code` `cdb/empty-group`, `error.context.write` `true`.
Exit `1`. Nothing is dialed.

### F3. `--where` device-class selector (subset)

```bash
centrs execute --where role=edge --via rest-api --cdb-file $CDB --json -- /system/resource/print
```

Selects only record 0: `data.summary = { total: 1, ok: 1, failed: 0 }`,
`meta.operation.selection.where = ["role=edge"]`, exit `0`.

### F4. `--all` (every CDB record)

```bash
centrs execute --all --via rest-api --cdb-file $CDB --json -- /system/resource/print
```

`data.summary = { total: 2, ok: 1, failed: 1 }`,
`meta.operation.selection.all = true`, exit `2`.

### F5. Write-shaped fan-out without `--yes` is refused (blast radius)

```bash
centrs execute --group fanout-chr --via rest-api --cdb-file $CDB --json -- /system/identity/set name=fanout-blast
```

A write-shaped fan-out is gated once up front: `ok: false`,
`error.code = usage/confirmation-required`, the summary names the blast radius
(`2 router(s)`), exit `1`. Nothing is mutated. Add `--yes` to fan the write out.

### F6. Multiple positional targets (ad-hoc literals) before `--`

```bash
centrs execute $REACHABLE_URL $UNREACHABLE_URL --via rest-api --username $U --password $P --json -- /system/resource/print
```

More than one positional target is fan-out mode (the `--` separates them from the
command). With no `--cdb-file`, both are ad-hoc literals, labeled by
`meta.target.input` with no `recordIndex`: `data.summary = { total: 2, ok: 1,
failed: 1 }`, exit `2`.

### F7. An address that misses a pinned CDB is a literal; a name is not (#427)

```bash
centrs execute $A:$API_PORT no-such-router --cdb-file $CDB --username $U --password $P --json -- /system/resource/print
```

Neither positional matches a record. The address is dialed as a literal host
(inner `ok: true`). The name fails closed with `cdb/not-found-target`, because
it can't be told apart from a mistyped record name. `data.summary = { total: 2,
ok: 1, failed: 1 }`, exit `2`.

## Protocol selection notes

For an unresolved MAC target, execute auto-selection defaults to mac-telnet
rather than ARP-based IP resolution:

```bash
centrs execute $MAC '/system/identity/set name=chr-via-mac' --username $U --password $P --yes
```

Envelope: `meta.via=mac-telnet` when `$MAC` is not resolved from CDB and no
`--via` is pinned (delivery defaults to L2 broadcast; override with
`--host`/`--port`). If the caller wants IP-level REST or native API execution,
they must opt into MAC-to-IP resolution (`--resolve arp` + `--via …`) before
protocol selection.

### P1. An `http(s)://` target selects rest-api on its own port (#426)

```bash
centrs execute http://$A:$REST_PORT ':put [/system/identity/get name]' --username $U --password $P --json
```

Envelope: `ok: true`, `meta.via=rest-api`, `meta.settings.via =
{ kind: "default", key: "via:target-url" }`. No `--via` is pinned, and the URL's
scheme and port are what get dialed.

### P2. A typed `host:port` keeps native-api on that port (#426)

```bash
centrs execute $A:$API_PORT ':put [/system/identity/get name]' --username $U --password $P --json
```

Envelope: `ok: true`, `meta.via=native-api`, dialing `$API_PORT` (no
`--port` flag), the same way ssh and REST already treat a typed port.

### P3. A pinned CDB doesn't refuse an address it has no record for (#427)

```bash
centrs execute $A:$API_PORT ':put [/system/identity/get name]' --cdb-file $CDB --username $U --password $P --json
centrs execute http://$A:$REST_PORT ':put [/system/identity/get name]' --cdb-file $CDB --username $U --password $P --json
centrs execute no-such-router ':put [/system/identity/get name]' --cdb-file $CDB --username $U --password $P --json
```

`$CDB` has no record for any of the three. The first two are `ok: true` over
native-api and rest-api: an IP, `[IPv6]`, `http(s)://` URL or MAC that misses a
pinned CDB is a literal host, exactly as with no CDB. The third is `ok: false`,
`error.code = cdb/not-found-target`: a name or identity that misses still fails
closed.

## `--host` as the target (#428)

### H1. `--host` stands in for `<target>`; a lone positional is the command

```bash
centrs execute --host http://$A:$REST_PORT ':put [/system/identity/get name]' --username $U --password $P --json
centrs execute --host="http://$A:$REST_PORT" --username="$U" --password="$P" --format=json -- ':put [/system/identity/get name]'
centrs execute --host $A:$API_PORT --username $U --password $P --json -- ':put [/system/identity/get name]'
```

All are `ok: true`, the first two over rest-api (the URL names REST) and the last
over native-api on `$API_PORT`. The `=` form is covered by the H1 CLI test (#625).
`meta.target.source = { kind: "cli", key:
"host" }`, with no `recordIndex`: there is no `<target>`, so there is no CDB
lookup. `retrieve`, `api` and `transfer` have the same rule (their H1).

## quickchr targets (#134)

`$NAME` is the machine name of a running quickchr-managed CHR. Host/port/auth
come from the live descriptor — the CDB, `CENTRS_HOST`-style env, and the
`__default__` ladder are bypassed for those fields. Covered by
`test/integration/quickchr-target.test.ts`.

### Q1. Run a command on a quickchr target (native API default)

```bash
centrs execute --quickchr $NAME ':put [/system/identity/get name]' --json
```

Envelope: `ok: true`, `meta.via=native-api` (execute's normal default),
`meta.target.source.kind=provider`, `meta.target.identity=$NAME`.

### Q2. A `--via` the descriptor does not forward → `quickchr/unsupported-via`

```bash
centrs execute --quickchr $NAME ':put 1' --via mac-telnet --json
```

Envelope: `ok: false`, `error.code=quickchr/unsupported-via` — quickchr v1
forwards `rest-api`/`native-api`/`ssh` only; centrs never falls back to another
transport.

### Q3. Repeated `--quickchr` fans out; an unknown machine is an inner failure

```bash
centrs execute --quickchr $NAME --quickchr no-such-machine --json -- ':put 1'
```

Envelope: outer `ok: true`, `data.summary = { total: 2, ok: 1, failed: 1 }`;
the unknown machine's inner error is `quickchr/machine-not-found`. Exit code 2
(partial).

## CMR clients through a controller (#450)

`test/integration/execute-cmr.test.ts` runs these on a two-CHR CMR lab
(`test/integration/cmr-lab.ts`): `$CTL` is a 7.26rc4 controller with the
`cmr` package, paired with one client over a socket link. Examples CMR1–CMR7
and CMR10–CMR20 run over **both** `--via native-api` and `--via rest-api` to
the controller, with validation on. The same test first asserts the device
behaviour the design depends on (CMR-D1–D9 in the test file).

`CENTRS_CMR_VERSION` selects another build, from 7.26rc2 up. What differed on
the betas is in quickchr's
[`FINDINGS.md`](https://github.com/tikoci/quickchr/blob/main/examples/cmr/FINDINGS.md).

### CMR0. A router without CMR

```bash
centrs execute <router> --cmr --labels all -- ':put x'
```

On RouterOS older than 7.26rc2 this is `routeros/version-unsupported` with
`context.capability` `cmr-controller` and the running version. On 7.26rc2 or
later without the `cmr` package it is `cmr/not-a-controller` with the version.
Nothing is dispatched. `test/integration/execute.test.ts` runs this on the
channel's CHR and expects the code its version calls for.

### CMR1. A read on every client

```bash
centrs execute --quickchr $CTL --cmr --labels all -- ':put [/system/identity/get name]'
```

`data.summary` is `{total: 2, ok: 2}`. Each target's `data.ret` is that
device's own identity. `meta.validation.source` is `:put [:parse ...] via cmr
run-script` with `result: passed`, and `meta.target.cmr.id` is its
`/cmr/device` row.

### CMR2. Per-client validation: a controller-only menu

```bash
centrs execute --quickchr $CTL --cmr --labels all -- /cmr/device/print
```

The controller runs it. The client has no `cmr` package and is rejected on
the client itself with `validation/package-missing`, so it is not sent the
command (`meta.operation.cmr.dispatched` is 1). Exit code 2.

### CMR3. A confirmed write

```bash
centrs execute --quickchr $CTL --cmr --labels all --yes -- '/system/note/set note="centrs-cmr3"'
```

Both targets are `ok`, and both routers' `/system/note` reads `centrs-cmr3`.

### CMR4. An unconfirmed write is refused before dispatch

```bash
centrs execute --quickchr $CTL --cmr --labels all -- '/system/note/set note="centrs-cmr4"'
```

Outer `usage/confirmation-required` naming the client count and the
controller. No note changes.

### CMR5. A command every client rejects is never sent

```bash
centrs execute --quickchr $CTL --cmr --labels all --yes -- '/system/note/set note="x" bogus-arg=1'
```

Both targets are `validation/unknown-attribute`, `dispatched` is 0, and no note
changes.

### CMR6. A CMR timeout is an unknown outcome

```bash
centrs execute --quickchr $CTL --cmr --labels <client> --timeout 2s --yes -- ':delay 4s; :log info "<marker>"'
```

The target is `cmr/outcome-unknown`, and `<marker>` still appears in the
client's log afterwards.

### CMR7. Labels that match nothing

```bash
centrs execute --quickchr $CTL --cmr --labels no-such-label -- ':put x'
```

`ok: true`, `data.summary.total` is 0, warning `cmr/empty-selection`, exit
code 0.

The same labels with a write are an outer error, with or without `--yes`, as
RouterOS itself refuses an empty selection (#460):

```bash
centrs execute --quickchr $CTL --cmr --labels no-such-label --yes -- '/system/note/set note="x"'
```

`ok: false`, `error.code` `cmr/empty-selection`, `error.context.write` `true`,
exit code 1. No note changes.

### CMR8. CLI exit code for a mixed result

CMR2 through `runCli` exits `2`.

### CMR9. A client that is down

With the client VM stopped and the controller showing it `connected=false`:

```bash
centrs execute --quickchr $CTL --cmr --labels <client> -- ':put x'
```

The target is `cmr/client-disconnected` and `dispatched` is 0.

### CMR10. Cancelling after dispatch is an unknown outcome

A library caller aborts `signal` two seconds into:

```bash
centrs execute --quickchr $CTL --cmr --labels <client> --timeout 20s --yes -- ':delay 6s; :log info "<marker>"'
```

The target is `cmr/outcome-unknown` with `dispatched` 1. `<marker>` is not in
the client's log when the call returns, and appears afterwards: cancelling
the controller call did not stop the client script.

### CMR11. A statement a CMR script may not run

```bash
centrs execute --quickchr $CTL --cmr --labels <client> --yes -- '/export file=<name>'
```

Validation passes on the client (`:parse` accepts it), then the client refuses
it when it runs: the target is `cmr/policy-denied`, and no file is written.

### CMR12. A multi-line command

```bash
centrs execute --quickchr $CTL --cmr --labels <client> -- $':put centrs-l1\n:put centrs-l2'
```

The target is `ok` and `data.ret` holds both lines.

### CMR11b. A refused statement after others have run

```bash
centrs execute --quickchr $CTL --cmr --labels <client> --yes -- $':put before\n/system/note/set note="<m>-before"\n/export file=<name>\n/system/note/set note="<m>-after"'
```

The target is `cmr/policy-denied`, and its `context.output` starts with
`before` followed by the `not enough permissions (9)` line. The client's note
is `<m>-before`: the statement before the refused one ran and stays, and the
script stopped at the refused one.

### CMR11c. A script is not held to the login's policies

With a controller login that has only `read,write,test,reboot,api,rest-api`:

```bash
centrs execute 127.0.0.1 --port $API --username $FLEET --password $PW --cmr --labels <client> --yes -- '/user/add name=<user> group=read password=<x>'
```

The target is `ok` and `<user>` exists on the client, although the login has no
`policy` policy.

### CMR14. `--cmr` pointed at a client

```bash
centrs execute --quickchr <client> --cmr --labels all -- ':put x'
```

`cmr/not-a-controller`: the client runs the same build but has no `cmr` package.
`context.controllerIdentity` names the controller it is paired to.

### CMR15. A controller login without all four policies

The controller has four users, each with `api,rest-api` and one of
`read,test`; `read,test,reboot`; `read,write,reboot`; `read,write,test`:

```bash
centrs execute 127.0.0.1 --port $API --username $READER --password $PW --cmr --labels <client> -- ':put x'
centrs execute 127.0.0.1 --port $API --username $READER --password $PW --cmr --labels <client> --yes -- '/system/note/set note="<marker>"'
```

Each is an outer `routeros/permission-denied` with `context.requiredPolicies`
`["read", "write", "test", "reboot"]` and the login's name. Nothing is
dispatched, and the note is unchanged.

### CMR13. The dashboard behind a relative menu change

```bash
centrs execute --quickchr $CTL -- '/cmr/dev; dash'
centrs execute --quickchr $CTL -- ':put "CMR device dashboard"'
```

The first is `cmr/console-only`: the controller's `:parse` resolves it to
`/cmr/device/;(evl /cmr/device/dashboard)`, so it is refused before it runs.
The second is `ok` with `data.ret` `CMR device dashboard`: a string that spells
the words is not a command.

### CMR16. A fleet command names the devices it reaches (#453)

```bash
centrs execute --quickchr $CTL -- '/cmr/device/reboot labels=all'
```

Without `--yes` (no TTY) this is `usage/confirmation-required`. Its summary
says it would reach 2 CMR devices, the controller itself among them, and
`error.context.cmr` is `{devices: 2, controllerIncluded: true}` with both
identities. The envelope warns `cmr/selection-includes-controller`.
Nothing reboots.

### CMR17. A rule with no labels

```bash
centrs execute --quickchr $CTL --yes -- '/cmr/vlan/add vlan-ids=4001 disabled=yes comment=<marker>'
```

The rule has no `labels` and no `port-labels`, so the result warns
`cmr/rule-selects-every-device`. RouterOS requires `port-labels` and refuses
it: `ok: false` with `missing =port-labels=` (`routeros/api-trap` over
native-api, `routeros/request-failed` over rest-api), and no rule is added.

The same add with `port-labels=<marker>` is `ok` without the warning. Removing
that rule by its `.id` reads the rule:

```bash
centrs execute --quickchr $CTL --yes -- '/cmr/vlan/remove numbers=<id>'
```

It warns `cmr/selection-includes-controller`, not
`cmr/rule-selects-every-device`.

### CMR18. Fleet commands called directly by a login without all four policies

With each of CMR15's logins:

```bash
centrs execute 127.0.0.1 --port $API --username $READER --password $PW --yes -- '/cmr/device/run-script labels=<client> script=":put centrs-cmr18"'
centrs execute 127.0.0.1 --port $API --username $READER --password $PW --yes -- '/cmr/device/reboot labels=<client>'
```

Both are `ok: false`, `routeros/permission-denied` (`not enough permissions
(9)`), and the client stays up. The `run-script` as the lab's admin login is
`ok` with the single warning `cmr/client-script-not-validated`.

### CMR19. A client that lost its pairing (#657)

On the client, `/cmr/client/set enabled=no` and then `enabled=yes`. It
reconnects, but the controller's row is `remote-pending`:

```bash
centrs execute --quickchr $CTL --cmr --labels all -- ':put x'
centrs execute --quickchr $CTL --cmr --labels all --yes -- '/system/note/set note="<marker>"'
```

Each runs on the controller and reports the client as `cmr/client-not-paired`.
Exit code 2, and the client's note is unchanged. With labels that match only
the controller, the client is not mentioned.

### CMR20. A device the controller never approved (#657)

On the controller, `/cmr/device/remove [find identity=<client>]`. The client
comes back as a new row that is `pending`. The commands of CMR19 then run on the
controller with the warning `cmr/client-not-paired` naming the client. Exit code
0, and the client's note is unchanged.

After `/cmr/device/pair` the client is a member again.

## Per-service CDB ports (#618)

### SP1. Execute uses the port belonging to its transport

`$CDB` holds a `127.0.0.1` record with `www-port=$WWW_PORT`,
`api-port=$API_PORT`, `ssh-port=$SSH_PORT`, and legacy `port=1`.
The host forwards reach CHR `www`, relocated `api` (18728), and relocated
`ssh` (2222); `$KEY.pub` is imported for the saved user.

```bash
centrs execute 127.0.0.1 /system/identity/print --via rest-api --cdb-file $CDB --json
centrs execute 127.0.0.1 /system/identity/print --via native-api --cdb-file $CDB --json
centrs execute 127.0.0.1 /system/identity/print --via ssh --ssh-key $KEY --insecure --cdb-file $CDB --json
```

All succeed; `meta.target.port` is the matching host port and
`meta.settings.port.key` is `record:0:www-port`, `record:0:api-port`, or
`record:0:ssh-port`. Mapped to `test/integration/cdb-service-ports.test.ts` →
`REST and native API each read their own key` and `SSH execute reads ssh-port`.
