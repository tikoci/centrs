# commands/api — local constraints + grounded RouterOS facts

This file is the **durable home** for the RouterOS API-behavior facts the `api`
command depends on. It exists so the knowledge survives context resets: a fresh
agent picking up any `api` phase reads this first. Add a fact here only with a
source (a doc URL, a `tikoci/*` project, or a CHR run); follow the global
grounding discipline — one CHR result is a signal, reproduce before treating it as
fact.

Read order for any `api` work: `docs/CONSTITUTION.md` → `commands/api/README.md` →
`commands/api/examples.md` → this file.

## Local constraints

- `api` is the structured one-command-per-operation surface (the verb trichotomy
  in `README.md`). It must not grow code-block / multi-command behavior — that is
  `execute`'s job.
- Reuse the shared cores, do not fork: `src/core/inspect.ts` (the
  `/console/inspect` client) and `src/core/fanout.ts` (the fan-out engine).
- Honor `--via` literally; never silently downgrade transport.

## Grounded facts (doc sources)

REST API — <https://help.mikrotik.com/docs/spaces/ROS/pages/47579162/REST+API> ·
native API — <https://help.mikrotik.com/docs/spaces/ROS/pages/47579160/API> ·
inspect-client TS patterns — `tikoci/lsp-routeros-ts`
(`server/src/routeros.ts` `InspectRequest`, `server/src/validation.ts`).

- **HTTP method map (REST):** `GET`→print, `PUT`→add (**create**), `PATCH`→set,
  `DELETE`→remove, `POST`→universal (run any console command). PUT — not POST — is
  RouterOS's create.
- **Multi-frame results: one-shot → array; incremental replies → native API.**
  REST regularizes bounded native `!re` replies into a JSON array and retains
  its 60 s cap. A one-shot native call also accumulates rows until `!done`.
  GH#399 adds incremental native command replies with `--stream`, including
  bounded commands and open-ended ping/monitor/print interval. Method semantics,
  terminal outcomes and subscription limitations live in the README;
  examples L6–L16 ground the extended path.
- **`/listen` semantics.** Emits `!re` on change; a deleted/disappeared item's
  `!re` carries the dead flag (docs say `=.dead=yes`; **CHR 7.23.1 sends
  `.dead=true`** — see CONFIRMED below); it never self-terminates. Cancel with
  `/cancel tag=<listen-tag>` (the `/cancel` carries its own `.tag`); the listener
  then gets `!trap … message=interrupted` followed by `!done`.
- **Query.** REST `.query` words are **identical to native `?` words minus the
  `?` prefix** (CONFIRMED below). Forms: eq `name=val`; comparison `>name=val` /
  `<name=val` (operator **before** the name); has-property `name`; absence
  `-name`; stack ops `#!` (NOT top), `#&` (AND), `#|` (OR). Multiple words with no
  stack op are **implicitly AND-ed**. See the centrs mapping section below.
- **Proplist.** REST `.proplist` accepts `"name,type"` or `["name","type"]`.
  Native: `=.proplist=name,type`.
- **Object id.** Set/remove by id: REST id-in-URL (`PATCH /rest/ip/address/*1`),
  native `=.id=*1` word. **No native get-one-by-id shorthand** — use
  `print ?.id=*1`. REST has the convenience `GET /rest/ip/address/*1` → a single
  object; native maps it to `print ?.id=*1`.
- **`/console/inspect` request modes** (`InspectRequest` in lsp): `request ∈
  {child, completion, highlight, syntax}`, with `input?`, `path?`, `.proplist?`,
  `.query?`. `child` lists menus/args (path + attribute validity); `completion`
  + `input=` yields allowed values (tips/warnings); `highlight` + `input=` is
  token-level error detection (lsp's primary validator); `syntax` is the parse
  tree.

## Query mapping (centrs `--query` / `--raw-query`)

Two layers, both grounded above:

- **`--query` / `--filter`** — the `print where` grammar, shared with
  `retrieve --query` (`src/core/query.ts`, #397), repeatable and AND-ed.
  `and`/`or`/`!`/parentheses compile to `#&`/`#|`/`#!`; `a!=v` → `a=v` `#!`;
  `a<v` → `<a=v` `-a` `#|` and `a<=v` → `>a=v` `#!` (`where` counts a row
  without `a` as smaller than any value; API `<`/`>` skip it); a bare name → `a=yes` for a boolean, otherwise
  the has-property word `a`, decided by asking the device (completion after
  `where a=` offers exactly `yes`/`no` for a boolean). The table, refusals and
  CHR differential (`find where` vs `.query`, 58 expressions, 7.23.7 + 7.24.5)
  are in `commands/retrieve/README.md` → Query. Until #397 the structured form
  was a per-word splitter where a bare name meant has-property, `<` skipped
  rows without the property, and an operator anywhere in the string split it
  (`comment=a>b` → `>comment=a=b`).
- **`--raw-query <word>`** — power-user escape hatch, repeatable. Each value is a
  **verbatim RouterOS query word** (absence `-name`, OR `#|`, AND `#&`, NOT `#!`,
  or any `>`/`<`/`=` form). Emitted as-is: a `.query` element over REST, a
  `?`-prefixed word over native. centrs does **not** parse or reorder raw words —
  the caller owns the stack. When `--query` and `--raw-query` are both given, the
  structured words are emitted first, then the raw words, in order.

This keeps the common case (`--query type=ether`) clean while giving full
stack-language access without centrs modelling the whole query grammar.

## CONFIRMED ON CHR (Phase 0 grounding spikes — CHR 7.23.1, 2026-06-29)

Probes (phase-0 lab history, not runnable methods): `api-grounding-spike.ts`
(listen/CRUD/execute) and `api-grounding-spike2.ts` (duration/monitor + query
forms + inspect path). Raw
native codec for the listen probe; `fetch` for REST; `connectNativeApi().talk()`
for native.

- **CONFIRMED — native `/listen` + `/cancel`.** `/ip/address/listen .tag=2`
  emits an `!re tag=2` carrying the **full new record** on add; on delete it emits
  a **minimal** `!re tag=2 { ".id":"*3", ".dead":"true" }`. **Correction to the
  docs:** the wire flag is **`.dead=true`**, not `=.dead=yes`. `/cancel =tag=2
  .tag=3` yields `!trap tag=2 {category:2, message:interrupted}`, then `!done
  tag=3` (the cancel) **and** `!done tag=2` (the listen closes). Modern plaintext
  `/login` returns a bare `!done` (no challenge) on 7.23.1.
- **CONFIRMED — native CRUD by id.** `add` returns the new id in `=ret=`; `set`
  and `remove` via `=.id=<id>` succeed with zero `!re` (only `!done`); get-one is
  `print ?.id=<id>` → exactly one record. `numbers=` is **not** needed (that is
  execute's CLI idiom, not the API's).
- **CONFIRMED — query + proplist.** Native `/interface/print ?type=ether` filters
  server-side; `=.proplist=address,interface` returns only those keys. REST
  `POST /rest/interface/print {".query":["type=ether"],".proplist":"name,type"}`
  → `200 [{"name":"ether1","type":"ether"}]` (a complete **array**, not a stream).
- **CONFIRMED — duration/monitor returns a bounded `.section` array (both
  transports).** `POST /rest/interface/monitor-traffic {interface:ether1,
  duration:"5s"}` → `200`, ~5.0 s, a **JSON array of 5 records** keyed
  `.section:"0".."4"` (each `…-bits-per-second` etc.). The native
  `/interface/monitor-traffic duration=2s` returns the same frames via `talk()` (2
  records, each with `.section`) before `!done`. So duration commands are ordinary
  bounded calls, **not** NDJSON. (Corrects the first spike's over-strong "REST does
  not support continuous commands" reading; the `/rest/interface/monitor` 400 there
  was just a wrong command path — `monitor-traffic` is the real menu.) The 60 s
  unbounded cap stays doc-grounded — not worth a 60 s CI wait to reproduce.
- **CONFIRMED — `/console/inspect` `path` is array-typed; pass COMMA tokens, not a
  slash command.** `request=child path=system,license` → children `license:dir,
  export:cmd, generate-new-id:cmd, get:cmd, print:cmd, renew:cmd`; the **slash**
  forms (`system/license`, `/system/license`) return **nothing**. (This is why the
  first spike's license probe was empty — wrong path form.) **Why (rationale, not
  yet re-spiked):** RouterOS's inspect `path` argument is internally an **array**
  type — a comma string like `ip,address,set` is `:toarray`-split into
  `["ip","address","set"]`, the menu walk inspect expects. A `/`-prefixed
  command-style string is **not** an array and isn't split, so it matches no menu.
  A JSON **array** body over REST (`{"path":["ip","address"]}`) should therefore
  work too — **plausible but unconfirmed; do not rely on it.** The contract centrs
  uses is the **comma-joined string** (confirmed; what both `retrieve` and
  `execute` already build via their duplicate `join(",")` helpers — the Phase-1
  `src/core/inspect.ts` is the single home for it). And **`renew` is a `cmd`
  node** → `/system/license/renew` is a write/command, confirming the "streaming ≠
  read-only" rule concretely.
- **CONFIRMED — `.query` forms (REST word == native `?`-word minus `?`).** On
  `/interface/print` (2 interfaces: ether, loopback): eq `type=ether` → 1; ne
  `["type=ether","#!"]` → loopback; OR `["type=ether","type=loopback","#|"]` → 2;
  gt `[">actual-mtu=1000"]` → 2; has `["running"]` → 2; absence `["-running"]` →
  0; implicit-AND `["type=ether","running"]` → 1. Identical results native
  (`?`-prefixed). REST license singleton: `GET /rest/system/license` →
  `{"level":"free","system-id":"…"}`.
- **CONFIRMED — `POST /rest/execute` modes.** With `"as-string":""` it runs
  **synchronously** → `{"ret":"CHR"}`. **Without** `as-string` it is **fire-and-
  forget**: it schedules a job and returns the **job id** (`{"ret":"*18"}`, HTTP
  200) — a `:error` does **not** surface synchronously. ⇒ `api`'s script-POST must
  send `as-string` (reuse execute's `restPost("/execute",{script,"as-string":""})`,
  `adapter.ts:199`) so output/errors are synchronous; the bare async-job form is
  not the default.
- **RESOLVED — `/system/license`** (was inconclusive in spike 1 due to the slash
  path; see the COMMA-path finding above). Independently, `isApiMutating` keys the
  write gate on the method/verb, so even an async/streamable write like
  `/system/license/renew` confirms regardless.

## CONFIRMED ON CHR (Phase 2+3 integration — CHR 7.23.1, 2026-06-29)

Validated by `test/integration/api.test.ts` (rest, examples 1–20, 98 assertions)
and `test/integration/api-native.test.ts` (native, N1–N8, 31 assertions), both
green on CHR 7.23.1.

- **CONFIRMED — native `/execute` supports `=as-string=` for synchronous output.**
  Native `talk /execute =script=…` **without** `as-string` is **fire-and-forget**:
  it schedules a job and returns the **job id** in `=ret=` (observed `"*31"`), not
  the script output — exactly the REST behavior. Adding `=as-string=` (empty value)
  makes it run synchronously and return the captured output, identical to REST
  `/rest/execute {as-string}`. **This corrects `src/execute.ts`'s long-standing
  assumption that native script mode is unsupported** (execute still blocks it; the
  `api` path proves native `/execute =as-string=` works). `api` always sends
  `as-string` for a script run on both transports.
- **CONFIRMED — native CRUD re-mapping to rest-style.** `add` returns the new id
  only in the `!done` `=ret=` word → centrs re-maps it to `{".id": ret}` (REST PUT
  returns the full created object with `.id`; native gives just the id). `set`/
  `remove` reply with a bare `!done` (no `!re`) → no body → centrs surfaces `null`.
  get-one is `print ?.id=<id>` → exactly one record → returned as a single object
  (not a 1-element array). All grounded in `restStyleMutationData` /
  `restStyleRunData` (`src/protocols/adapter.ts`).
  Since #588 those thin replies are only the fallback: centrs reads the row back
  with `print ?.id=<id>` in the same session, which equals the REST PUT and PATCH
  body on `/ip/address`, `/ip/firewall/address-list`, `/ip/firewall/filter`,
  `/interface/bridge`, `/user/group`, `/system/script` and `/ip/dns/static`
  (CHR 7.25.3). A `print` reply of one row without `.id` is a singleton: on 419
  menus of that build the 81 singletons were the only such replies.
- **CONFIRMED — REST `monitor-traffic` over the `api` path returns a `.section`
  array.** `POST /rest/interface/monitor-traffic {interface,duration}` →
  `[{".section":"0",…}, {".section":"1",…}]` (re-confirms the spike-2 finding via
  the real `api` REST adapter). It is a command (terminal verb `monitor-traffic`,
  not `print`/`get`), so it is a `POST` and **write-classed** → needs `--yes`.
- **CONFIRMED — the inspect gate over both transports.** Path existence
  (`request=child` empty ⇒ `validation/unknown-path`) and add/set attribute
  validity (`request=child` ⇒ `validation/unknown-attribute`) fire
  identically over rest-api and native-api, **before** any write — no `:put
  [:parse]` involved (api input is a path, not a CLI string). A `/execute` script
  is a CLI string ⇒ no `meta.validation.semantic` field (#535).

## CONFIRMED ON CHR (RouterOS 7.12.2 compatibility — GH#343, 2026-09-14)

- **Command-level `request=completion` is unsafe on 7.12.2.** For
  `path=system,identity,print`, REST did not answer before the 10 s client
  timeout and native API closed the connection immediately. Adding
  `.proplist=completion` did not change either result. The preceding `:parse`
  and `request=child` controls returned in 1–8 ms on both transports, and
  `child` contained the complete command argument list. Execute/API attribute
  validation therefore uses command-level `request=child` only. This does not
  prohibit argument-level completion probes such as `print,proplist`, which are
  a separate shape and returned immediately on the same 7.12.2 controls.
- **Command-level `request=syntax` is unsafe too, on 7.12.2 and 7.20.8** (#492,
  2026-10-19, reproduced on a fresh boot of each).
  - REST: `syntax` with `path=` set to a command (`ip,address,set`,
    `system,identity,set`, `ip,route,add`, `interface,print`) got no answer
    within 12 s, 5 of 5 times. The `child` controls queued behind it timed out
    until the handler recovered about 30 s later.
  - Native API closed the connection.
  - The same syntax requests at a menu (`ip,address`) or an argument
    (`ip,address,set,address`, `put,message`, `do,command`) answered in about
    25 ms. 7.23.8 and 7.24.5 answer every shape.
  - restraml's crawlers send `syntax` to `arg` nodes only, so `inspect.json`
    never exercised the hanging shape.
  - Input-based `completion` (`input="/ip/address add comm"`) answered at every
    position tried on both builds, including scripting keywords and `do={`
    bodies on 7.20.8.
  - Explain's `--schema`/`--complete` therefore send `syntax` for argument
    paths and `completion` with `input=` only.

## CONFIRMED ON CHR (Phase 4 `--stream` follow — CHR 7.23.1, 2026-06-30)

Validated by `test/integration/api-listen.test.ts` (L1–L4) on CHR 7.23.1.
Since #402 the `/listen` endpoint is the only way to listen (it implies
`--stream`); `--listen` is removed. Native-api only (REST's 60s cap →
`transport/capability-unsupported`).

- **CONFIRMED — `NativeApiSession.listen()` + `/cancel` end-to-end.** Opening
  `/ip/address/listen` (own `.tag`) and adding an address over REST yields an
  `!re` frame; stopping (`--count`/`--duration`/Ctrl-C) sends `/cancel =tag=<t>
  .tag=<n>` and the listen closes via the `interrupted` trap (category 2) then
  `!done` — the generator ends **without** throwing (the interrupted trap is the
  normal cancel, not an error). A non-interrupted trap or transport closure does
  throw. Re-confirms the Phase-0 spike through the real `apiListen()` path (now
  `apiStream()`).
- **CONFIRMED — deletion frames carry `.dead=true`.** Removing a pre-seeded
  address over REST while listening emits a minimal `{ ".id", ".dead":"true" }`
  `!re` (re-confirms `.dead=true`, not the docs' `=.dead=yes`).
- **Stream shape:** each `!re` → one envelope frame
  (`meta.operation.stream.kind="frame"`, string values, `.dead` preserved).
  GH#399 supersedes the original terminal/exit behavior: natural completion is
  distinct from cancellation; a failure summary has `ok:false`, and any failure
  exits nonzero. The current contract lives in the README.

- **CONFIRMED — addressed-listen deletes (L15), CHR 7.23.7:** `test/integration/api-listen.test.ts`
  covers `/ip/address/listen ?.id=<id>` both without projection and with
  `.proplist=address,.id,.dead`. Removing the seeded address must produce
  `{ ".id": <id>, ".dead": "true" }`. The ID query matches a deletion frame
  because it carries `.id`; a predicate on another column may hide that frame.

## CONFIRMED ON CHR (#402 literal `--stream` — 7.23.7 + 7.24.5, 2026-10-07)

`api` stopped adding `.id,.dead` to a listen's `.proplist` and stopped
rejecting filtered listens, so these are now the device's own answers, pinned
by `test/integration/api-listen.test.ts` (L4, L9, L10, L15, L18):

- **`.proplist=address` strips `.id` and `.dead` from delete frames, even
  under `?.id=`.** An addressed listen's delete arrives as an `!re` with no
  attributes (`{}`); an unaddressed one has no `.dead` frame for the row.
  The `?.id=` exception only holds when the projection names `.id,.dead`
  (or there is none). This corrects the 2026-10-06 note that it held "with
  and without `.proplist`": that run had centrs's forced `.id,.dead`.
- **A filtered listen (`?interface=ether1`) sends nothing for the delete of
  a matching row.** The only reply in the window is the `!empty` that answers
  the cancel.
- **Cancelling a listen that sent nothing** → `!trap` interrupted, `!empty`,
  `!done`. centrs emits that `!empty` as a frame with `afterStop: true`.
- **`print interval=1` on an empty table** (`/ip/firewall/raw`) → one
  `!empty` per tick.
