# Test Rules

- Unit tests are anchor tests for local behavior and exported contracts.
- Prefer RouterOS CHR integration tests through `quickchr` over complex mocks when behavior depends on RouterOS.
- Collect coverage for trend visibility, not as a percentage gate.
- Put long-running, RouterOS-backed, or platform-specific tests under `test/integration/` and wire them through QA or lab workflows. "Platform-specific" includes process-level tests that spawn the real `src/cli.ts` through `cli-process.ts` — including the **network-free** CLI smoke tier (`cli-smoke.test.ts`), which is not CHR-gated and so runs in the fast push/PR gate (`bun test`).
- Keep fixtures under `test/fixtures/` with clear source/provenance notes.
- Until centrs adopts `TIKOCI_SANDBOX` (tikoci-home), the preloads keep the
  developer's CDB and `centrs.env` at their default paths out of both tiers
  (#550, #654). Only the CHR preload also drops inherited `CENTRS_*`
  variables, so an exported `CENTRS_CDB_FILE` still reaches the fast tier.
  `runCliProcess` launches with `--no-env-file`, so a checkout `.env` does not
  put them back. A test that needs its own empty CDB passes its own
  `CENTRS_CDB_FILE`, not a fake `HOME`.
- A call that hands centrs its own env map gets none of the preloads' work:
  pass `HERMETIC_ENV` (`test/unit/hermetic-env.ts`) or a map with its own
  `HOME`, never a bare `{}`, which falls back to the real home through
  `os.homedir()`. This holds until centrs' resolver adopts the tikoci-home
  `user` profile, under which a caller-supplied empty map has no user scope.

## Device-dependent expectations: declare the split, and prove it on long-term

RouterOS answers the same question differently across releases. An assertion
pinned to whatever the stable CHR happened to report goes red on the
`long-term` leg days later, on `main`, where it blocks the must-pass gate for
everyone (#297). Two rules, both cheap.

**1. Declare the split in `test/integration/chr.ts`, never inline.** A
version-dependent expectation belongs next to the contracts already there, so a
reviewer sees it in the diff and the next reader learns the split instead of
rediscovering it from a red gate:

| Contract | Use when |
| -------- | -------- |
| `routerOsAtLeast(version, target)` | the expectation changes at a known release |
| `VALIDATION_REJECT_CODES` | several codes are all correct answers |
| `TOBOOL_STRING_COERCED_SINCE` | an exact boundary — both sides booted, and adjacent |
| `PROPLIST_HIGHLIGHT_SPLIT_SINCE` | a *bracketed* boundary; say so in the header when the first affected build was never booted |
| `PARSE_REJECTED` / `PARSE_REJECTED_HINT` | device *wording* differs; keep the negative form wider than the positive |

Gate on the running version (`started.chr.state.version`), never on the channel
name — channels move. Prefer an accepted set over a version compare when both
answers are genuinely correct; reserve the compare for a real behaviour change.

Do not relax an assertion to make a version pass. Both sides stay exact: #296
kept a byte-exact highlight offset on every version, just not the same byte.

**2. Run the file you touched against `long-term` before calling it done.** The
default is stable, and a stable-only run cannot see any of this:

```sh
CENTRS_CHR_CHANNEL=long-term CENTRS_RUN_FAST_INTEGRATION=1 \
  bun test test/integration/<touched>.test.ts
```

Measured: ~22s for one file, 73–120s for two — against ~18 minutes for a full
CI leg. Every version-drift instance in #297 would have been caught by this
before the PR was opened.

Those times assume a cached image. On a cold cache, the `bunfig.toml`
preload (`test/integration/preload.ts`) downloads the selected image before
the first test starts, so the download never counts against a test timeout
(#468). Its `CHR prefetch: …` line names the version. To fetch ahead of
time, run `CENTRS_CHR_CHANNEL=long-term bun run chr:prefetch`.

This is prevention for *version drift*, not for flakes. A harness that mishandles
normal teardown (an unhandled socket error when a subprocess exits, #300) is a
different failure and only shows up by running the thing.

## Reusing one CHR within a file (#612)

A CHR boot costs ~25 s, and a snapshot restore ~2–4 s. When a file needs a
clean default CHR for each of several tests, pass `{ reuse: true }`:
`startIntegrationChr({}, { reuse: true })`. The first call boots and saves a
baseline snapshot. Each later call restores it, so the test still starts
from a clean router. `destroy()` releases the lease and leaves the VM
running. The preload removes the VM once the process ends.

- Only the default fixture may reuse. Any boot override (version, channel,
  networks, ports, name) needs a private boot, and combining it with reuse
  throws.
- A restore rewinds the guest but not the host. Close sessions and clean up
  host files and CDBs yourself, and connect fresh after every acquisition.
- `CENTRS_CHR_REUSE=0` makes every call boot privately again. Use it to
  check whether a failure comes from reuse.

The contract is proved on real CHR by `test/integration/chr-reuse.test.ts`.
Its failed-restore replacement case boots twice, so on GitHub it runs only on
the scheduled QA run. Local runs always include it.
