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
 * And it keeps the developer's own CDB and `centrs.env` out of the tier
 * (#654): an encrypted CDB at the default path failed tests with
 * `cdb/password-required`, and a plaintext one or a `centrs.env` could change
 * resolution silently. This is the stopgap until centrs adopts
 * `TIKOCI_SANDBOX` (tikoci-home): it sets centrs' own overrides and keeps the
 * real HOME, so quickchr finds its image cache and machines as usual.
 * `CENTRS_CDB_FILE` names an empty CDB made per run, because an explicit CDB
 * file is never created implicitly the way the default one is. A test that
 * sets HOME to get a fresh default CDB uses that one instead in this tier.
 * `Bun.env`, `runCli` and child processes (`cli-process.ts` passes
 * `process.env` down) all see the overrides. A test that hands centrs its own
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

if (isChrIntegrationEnabled()) {
	// An empty, unencrypted CDB per run, removed after the last file.
	const scratch = mkdtempSync(join(tmpdir(), "centrs-int-"));
	const cdbFile = join(scratch, "winbox.cdb");
	writeFileSync(cdbFile, encodeOpenWinBoxCdb([]), { mode: 0o600 });
	process.env["CENTRS_CDB_FILE"] = cdbFile;
	process.env["CENTRS_SKIP_ENV_FILE"] = "1";
	// A shell-exported CDB key would encrypt or unlock the run's CDB.
	delete process.env["CENTRS_CDB_PASSWORD"];
	delete process.env["CENTRS_CDB_PASSWORD_FILE"];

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
