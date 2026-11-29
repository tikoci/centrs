/**
 * `bunfig.toml` `[test] preload`: cache the selected CHR image before any test
 * starts, so a cold-cache download never counts against a test's timeout
 * (#468). One shared hook covers direct `bun test test/integration/<file>.ts`
 * runs, which skip the package scripts.
 *
 * No-op unless CHR integration is enabled. Best-effort: a failure here prints a
 * warning and the run goes on, because a file that never boots a CHR must not
 * fail over a download it doesn't need. A test that does boot one then reports
 * the real error from `QuickCHR.start`. `bun run chr:prefetch` is the strict
 * twin that CI runs as its own step.
 *
 * It also registers the one global `afterAll` that removes the process's
 * shared CHR (#612, `chr-reuse.ts`). A hook defined in a preload runs once,
 * after the last file of the `bun test` process, whether that process runs one
 * file (the QA loop) or the whole directory (`bun run test:integration`).
 *
 * And it keeps the developer's own settings out of the tier (#654): an
 * encrypted CDB at the default path failed tests with `cdb/password-required`,
 * and a plaintext one, a `centrs.env` or a `CENTRS_*` variable exported in the
 * shell could change resolution silently. This is the stopgap until centrs
 * adopts `TIKOCI_SANDBOX` (tikoci-home): it keeps the real HOME, so quickchr
 * finds its image cache and machines as usual, and instead
 *   1. drops every inherited `CENTRS_*` variable except the run's own
 *      controls (`isRunControl`), in every spelling, because centrs cannot
 *      tell an inherited variable from one a test set;
 *   2. sets `CENTRS_SKIP_ENV_FILE=1`;
 *   3. points `CENTRS_CDB_FILE` at an empty CDB made per run, because an
 *      explicit CDB file is never created implicitly the way the default one
 *      is.
 * Step 1 stays when the sandbox lands; steps 2 and 3 become
 * `TIKOCI_SANDBOX=<scratch>`. Because `CENTRS_CDB_FILE` wins over HOME, a
 * test that needs its own empty CDB passes its own `CENTRS_CDB_FILE` (as
 * `cli-smoke.test.ts` does); setting HOME does not give it one here.
 * `Bun.env`, `runCli` and child processes (`cli-process.ts` passes
 * `process.env` down) all see the result. A test that hands centrs its own
 * env map gets none of this; it passes `HERMETIC_ENV`
 * (`../unit/hermetic-env.ts`), never a bare `{}`.
 */

import { afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prefetch } from "../../scripts/chr-prefetch.ts";
import { encodeOpenWinBoxCdb } from "../../src/data/winbox-cdb.ts";
import { disposeProcessChrReuse, isChrIntegrationEnabled } from "./chr.ts";

/**
 * A `CENTRS_*` variable the test harness reads to configure the run, not one
 * centrs resolves as a setting. Matched on the upper-cased name.
 */
function isRunControl(upperKey: string): boolean {
	return (
		upperKey === "CENTRS_RUN_FAST_INTEGRATION" ||
		upperKey === "CENTRS_INTEGRATION_REPORT" ||
		upperKey === "CENTRS_CMR_VERSION" ||
		upperKey.startsWith("CENTRS_CHR_") ||
		upperKey.endsWith("_CAPTURE")
	);
}

if (isChrIntegrationEnabled()) {
	// Windows env names are case-insensitive, so match every spelling.
	for (const key of Object.keys(process.env)) {
		const upper = key.toUpperCase();
		if (upper.startsWith("CENTRS_") && !isRunControl(upper)) {
			delete process.env[key];
		}
	}
	// An empty, unencrypted CDB per run, removed after the last file.
	const scratch = mkdtempSync(join(tmpdir(), "centrs-int-"));
	const cdbFile = join(scratch, "winbox.cdb");
	writeFileSync(cdbFile, encodeOpenWinBoxCdb([]), { mode: 0o600 });
	process.env["CENTRS_CDB_FILE"] = cdbFile;
	process.env["CENTRS_SKIP_ENV_FILE"] = "1";

	try {
		console.error(await prefetch());
	} catch (error) {
		console.error(
			`CHR prefetch failed; the first CHR boot will retry it: ${String(error)}`,
		);
	}

	afterAll(async () => {
		await disposeProcessChrReuse();
		rmSync(scratch, { recursive: true, force: true });
	}, 120_000);
}
