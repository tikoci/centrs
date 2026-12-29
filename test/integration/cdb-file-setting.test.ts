/**
 * #746 through the real CLI: `devices` uses the CDB saved with `centrs settings
 * set cdb-file`. No router. The library cases are in
 * `test/unit/cdb-file-setting.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { initCdb, loadCdb } from "../../src/index.ts";
import { resolveCdb } from "../../src/resolver/cdb.ts";
import { loadEnvFileDefaults } from "../../src/resolver/config-file.ts";
import { home, removeHomes, targets } from "../unit/cdb-setting-home.ts";

const CLI = resolve(import.meta.dir, "../../src/cli.ts");
afterEach(removeHomes);

/** Not `runCliProcess`: that passes an exported `CENTRS_CDB_FILE` on. */
async function centrs(env: Record<string, string>, ...args: string[]) {
	const child = Bun.spawn([process.execPath, "--no-env-file", CLI, ...args], {
		env: { PATH: process.env["PATH"] ?? "", ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code: await child.exited, stdout, stderr };
}

describe("devices and the cdb-file setting (#746)", () => {
	test("devices add writes the CDB that retrieve and the rest resolve", async () => {
		const { env, other, defaultCdb } = await home();
		const added = await centrs(env, "devices", "add", "192.0.2.9", "--user=x");
		expect(added.stderr).toBe("");
		expect(added.code).toBe(0);
		expect(await targets(other, env)).toEqual(["192.0.2.9"]);
		expect(await Bun.file(defaultCdb).exists()).toBe(false);

		const resolved = await resolveCdb(
			{ targetInput: "192.0.2.9" },
			env,
			await loadEnvFileDefaults(env),
		);
		expect(resolved?.username).toBe("x");

		const listed = await centrs(env, "devices", "list", "--json");
		const envelope = JSON.parse(listed.stdout);
		expect(envelope.meta.settings.cdbFile).toEqual({
			kind: "config",
			key: "CENTRS_CDB_FILE",
		});
	});

	test("encrypt converts that CDB, and errors report it", async () => {
		const { env, other } = await home();
		const keyed = { ...env, CENTRS_CDB_PASSWORD: "cdb-key" };
		expect((await centrs(keyed, "devices", "encrypt")).code).toBe(0);
		expect((await loadCdb({ cdbFile: other, env: keyed })).encrypted).toBe(
			true,
		);
		const failed = await centrs(env, "devices", "list", "--json");
		expect(failed.code).toBe(1);
		const envelope = JSON.parse(failed.stderr || failed.stdout);
		expect(envelope.error.code).toBe("cdb/password-required");
		expect(envelope.meta.settings.cdbFile.kind).toBe("config");
	});

	test("the environment and --cdb-file outrank the setting", async () => {
		const { env, other } = await home();
		const byEnv = join(env.HOME, "env.cdb");
		const byFlag = join(env.HOME, "flag.cdb");
		await initCdb({ cdbFile: byEnv, env });
		await initCdb({ cdbFile: byFlag, env });
		const withEnv = { ...env, CENTRS_CDB_FILE: byEnv };
		await centrs(withEnv, "devices", "add", "192.0.2.1");
		await centrs(withEnv, "devices", "add", "192.0.2.2", "--cdb-file", byFlag);
		expect(await targets(byEnv, env)).toEqual(["192.0.2.1"]);
		expect(await targets(byFlag, env)).toEqual(["192.0.2.2"]);
		expect(await targets(other, env)).toEqual([]);
	});

	test("an empty CENTRS_CDB_FILE leaves the setting, an empty flag fails", async () => {
		const { env, other, defaultCdb } = await home();
		const blank = { ...env, CENTRS_CDB_FILE: "" };
		expect((await centrs(blank, "devices", "add", "192.0.2.9")).code).toBe(0);
		expect(await targets(other, env)).toEqual(["192.0.2.9"]);
		const flag = await centrs(
			env,
			"devices",
			"add",
			"192.0.2.8",
			"--cdb-file",
			"",
		);
		expect(flag.code).toBe(1);
		expect(await targets(other, env)).toEqual(["192.0.2.9"]);
		expect(await Bun.file(defaultCdb).exists()).toBe(false);
	});

	// Root reads any file, and Windows has no such mode.
	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an unreadable centrs.env stops only a command that needs it",
		async () => {
			const { env, other } = await home();
			await chmod(join(env.HOME, ".config/tikoci/centrs.env"), 0o000);
			const [named, needed] = await Promise.all([
				centrs(env, "devices", "list", "--cdb-file", other, "--json"),
				centrs(env, "devices", "list", "--json"),
			]);
			expect(named.code).toBe(0);
			expect(needed.code).toBe(1);
			expect(JSON.parse(needed.stderr || needed.stdout).error.code).toBe(
				"settings/unusable-file",
			);
		},
	);

	test("CENTRS_SKIP_ENV_FILE leaves it out", async () => {
		const { env, other, defaultCdb } = await home();
		const skipping = { ...env, CENTRS_SKIP_ENV_FILE: "1" };
		await centrs(skipping, "devices", "add", "192.0.2.9");
		expect(await targets(other, env)).toEqual([]);
		expect(await targets(defaultCdb, env)).toEqual(["192.0.2.9"]);
	});
});
