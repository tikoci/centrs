/** A home whose `centrs.env` names a CDB, for the #746 tests in both tiers. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initCdb, loadCdb } from "../../src/index.ts";
import { settingsSet } from "../../src/settings.ts";

const dirs: string[] = [];

export async function removeHomes(): Promise<void> {
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
}

/** An empty `other.cdb` named by `centrs.env`, and no default CDB. */
export async function home() {
	const dir = await mkdtemp(join(tmpdir(), "centrs-cdb-setting-"));
	dirs.push(dir);
	const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, ".config") };
	const other = join(dir, "other.cdb");
	await initCdb({ cdbFile: other, env });
	await settingsSet({ attr: "cdb-file", value: other, env });
	return { env, other, defaultCdb: join(dir, ".config/tikoci/winbox.cdb") };
}

export const targets = async (cdbFile: string, env: Record<string, string>) =>
	(await loadCdb({ cdbFile, env })).entries.map((entry) => entry.target);
