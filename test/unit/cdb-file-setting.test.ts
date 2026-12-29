/**
 * #746: one rule picks the CDB for every command: `--cdb-file`, then
 * `CENTRS_CDB_FILE`, then the `cdb-file` setting in `centrs.env`, then the
 * default path. `devices` and `discover --save` used to skip the setting.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { btestClient } from "../../src/btest.ts";
import { buildTargetSelectionTips } from "../../src/cli/missing-target.ts";
import { MndpCache } from "../../src/data/mndp-cache.ts";
import { discover } from "../../src/discover.ts";
import { addDevice, encryptCdb, initCdb, loadCdb } from "../../src/index.ts";
import { resolveMcpConfig } from "../../src/mcp/config.ts";
import { createCentrsMcpServer } from "../../src/mcp/server.ts";
import { resolveCdb } from "../../src/resolver/cdb.ts";
import {
	loadEnvFileDefaults,
	loadEnvFileDefaultsSync,
} from "../../src/resolver/config-file.ts";
import { settingsPrint, settingsSet } from "../../src/settings.ts";
import { home, removeHomes, targets } from "./cdb-setting-home.ts";

afterEach(removeHomes);

/**
 * Run `fn` with these process variables and no other `CENTRS_*` ones, then put
 * the old ones back. The fast tier inherits an exported `CENTRS_CDB_FILE`.
 */
async function withProcessEnv<T>(
	vars: Record<string, string>,
	fn: () => Promise<T>,
): Promise<T> {
	const inherited = Object.keys(Bun.env).filter((k) => k.startsWith("CENTRS_"));
	const before = [...new Set([...Object.keys(vars), ...inherited])].map(
		(key) => [key, Bun.env[key]] as const,
	);
	for (const key of inherited) delete Bun.env[key];
	Object.assign(Bun.env, vars);
	try {
		return await fn();
	} finally {
		for (const [key, value] of before) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	}
}

/** An MNDP listen that heard one neighbor. */
const heardOne = async () => {
	const cache = new MndpCache();
	cache.observe({
		headerHex: "00000000",
		unknownTlvs: [],
		macAddress: "02:00:00:00:00:01",
		ipv4: "192.0.2.7",
	});
	return {
		cache,
		port: 5678,
		packetsReceived: 1,
		packetsDecoded: 1,
		packetsRejected: 0,
		warnings: [],
	};
};

describe("the cdb-file setting picks the CDB everywhere (#746)", () => {
	test("discover --save writes it", async () => {
		const { env, other, defaultCdb } = await home();
		const result = await discover({ save: true, env, listen: heardOne });
		expect(result.ok).toBe(true);
		expect(await targets(other, env)).toEqual(["192.0.2.7"]);
		expect(await Bun.file(defaultCdb).exists()).toBe(false);
	});

	test("settings print and the missing-target tip read it", async () => {
		const { env, other } = await home();
		for (const target of ["__default__", "192.0.2.9"]) {
			await addDevice({
				cdb: await loadCdb({ cdbFile: other, env }),
				target,
				user: "x",
			});
		}
		expect((await settingsPrint({ env })).data.defaultDevice).toMatchObject({
			configured: true,
			user: "x",
		});
		const tips = await buildTargetSelectionTips({ env });
		expect(tips[0]?.code).toBe("tip/select-target");
		expect(tips[0]?.message).toContain("192.0.2.9");
	});

	test("discover without env takes one environment for the whole run", async () => {
		const { env, other } = await home();
		const byEnv = join(env.HOME, "env.cdb");
		await initCdb({ cdbFile: byEnv, env });
		const result = await withProcessEnv(
			{ ...env, CENTRS_CDB_FILE: byEnv },
			() => discover({ save: true, listen: heardOne }),
		);
		expect(result.ok).toBe(true);
		expect(await targets(byEnv, env)).toEqual(["192.0.2.7"]);
		expect(await targets(other, env)).toEqual([]);
	});

	test("btest client finds a device saved there", async () => {
		const { env, other } = await home();
		await addDevice({
			cdb: await loadCdb({ cdbFile: other, env }),
			target: "192.0.2.9",
			user: "saved",
			comment: "identity=lab-router",
		});
		// The lookup finds the record; `match` then stops before any connection.
		const result = await btestClient({
			targetInput: "lab-router",
			match: "user=nobody",
			env,
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.code).toBe("identity/no-match");
		expect(result.error.context).toMatchObject({
			matches: [{ target: "192.0.2.9", user: "saved" }],
		});
	});

	test("an MCP server started without a config serves that CDB", async () => {
		const { env, other } = await home();
		await addDevice({
			cdb: await loadCdb({ cdbFile: other, env }),
			target: "192.0.2.9",
			user: "x",
		});
		await withProcessEnv(env, async () => {
			const server = createCentrsMcpServer();
			const client = new Client({ name: "test", version: "0" });
			const [near, far] = InMemoryTransport.createLinkedPair();
			await Promise.all([server.connect(far), client.connect(near)]);
			const reply = await client.callTool({
				name: "centrs_devices",
				arguments: { op: "list" },
			});
			expect(JSON.stringify(reply.content)).toContain("192.0.2.9");
			await client.close();
		});
	});

	test("an empty value counts as unset for every reader", async () => {
		const { env, defaultCdb } = await home();
		await settingsSet({ attr: "cdb-file", value: "", env });
		const config = await loadEnvFileDefaults(env);
		expect(config["CENTRS_CDB_FILE"]).toBe("");
		expect(resolveMcpConfig({ env, config })).toMatchObject({
			cdbFile: defaultCdb,
			cdbFileExplicit: false,
		});
		expect((await loadCdb({ env, config })).settings.cdbFile).toMatchObject({
			value: defaultCdb,
			source: { kind: "default" },
		});
		expect((await buildTargetSelectionTips({ env }))[0]?.code).toBe(
			(
				await buildTargetSelectionTips({
					env: { ...env, CENTRS_SKIP_ENV_FILE: "1" },
				})
			)[0]?.code as string,
		);
	});

	test.skipIf(process.platform === "win32")(
		"both centrs.env loaders read a directory or broken link as no file",
		async () => {
			const { env } = await home();
			const path = join(env.HOME, ".config/tikoci/centrs.env");
			expect(loadEnvFileDefaultsSync(env)).toEqual(
				await loadEnvFileDefaults(env),
			);
			for (const plant of [
				() => mkdir(path),
				() => symlink("missing.env", path),
			]) {
				await rm(path, { recursive: true, force: true });
				await plant();
				expect(await loadEnvFileDefaults(env)).toEqual({});
				expect(loadEnvFileDefaultsSync(env)).toEqual({});
			}
		},
	);

	test("settings print survives a CDB it cannot open", async () => {
		const { env, other } = await home();
		await encryptCdb({ cdbFile: other, cdbPassword: "cdb-key", env });
		const printed = await settingsPrint({ env });
		expect(printed.data["cdb-file"]).toMatchObject({ value: other });
		expect(printed.data.defaultDevice).toBeUndefined();
		expect(printed.warnings.map((warning) => warning.code)).toContain(
			"cdb/password-required",
		);
		await expect(settingsPrint({ env, cdbFile: other })).rejects.toMatchObject({
			code: "cdb/password-required",
		});
	});

	test("an empty path does not count as a chosen CDB", async () => {
		const { env, other } = await home();
		await addDevice({
			cdb: await loadCdb({ cdbFile: other, env }),
			target: "__default__",
			user: "saved",
		});
		// An empty variable: the report names the CDB the summary came from.
		const printed = await settingsPrint({
			env: { ...env, CENTRS_CDB_FILE: "" },
		});
		expect(printed.data["cdb-file"]).toMatchObject({
			value: other,
			source: { kind: "config" },
		});
		expect(printed.data.defaultDevice).toMatchObject({ user: "saved" });

		// An empty setting and no default CDB: a name is dialed, not looked up.
		await settingsSet({ attr: "cdb-file", value: "", env });
		const config = await loadEnvFileDefaults(env);
		for (const [vars, tier] of [
			[env, config],
			[{ ...env, CENTRS_CDB_FILE: "" }, {}],
		] as const) {
			expect(
				await resolveCdb({ targetInput: "router.example" }, vars, tier),
			).toBeUndefined();
		}
	});

	test("an empty flag is refused, not read as a missing CDB", async () => {
		const { env } = await home();
		const refused = { code: "cdb/not-found", context: { cdbFile: "" } };
		for (const attempt of [
			() => settingsPrint({ env, cdbFile: "" }),
			() => initCdb({ env, cdbFile: "" }),
			() => loadCdb({ env, cdbFile: "" }),
			async () => resolveMcpConfig({ env, cdbFile: "" }),
		]) {
			await expect(attempt()).rejects.toMatchObject(refused);
		}
	});

	// Root reads any file, and Windows has no such modes.
	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"files that cannot be read",
		async () => {
			const { env, other } = await home();
			const settingsFile = join(env.HOME, ".config/tikoci/centrs.env");

			// The CDB: `settings print` still reports, unless asked for it by name.
			await chmod(other, 0o000);
			const printed = await settingsPrint({ env });
			expect(printed.data["cdb-file"]).toMatchObject({ value: other });
			expect(printed.warnings.map((warning) => warning.code)).toEqual([
				"cdb/unreadable",
			]);
			await expect(
				settingsPrint({ env, cdbFile: other }),
			).rejects.toMatchObject({ code: "cdb/unreadable" });
			await chmod(other, 0o600);

			// centrs.env: needed for the CDB path, or not.
			await chmod(settingsFile, 0o000);
			expect(() => loadEnvFileDefaultsSync(env)).toThrow("cannot be read");
			await expect(loadEnvFileDefaults(env)).rejects.toMatchObject({
				code: "settings/unusable-file",
			});
			await withProcessEnv(env, async () => {
				expect(() => createCentrsMcpServer()).toThrow("cannot be read");
			});
			await withProcessEnv({ ...env, CENTRS_CDB_FILE: other }, async () => {
				expect(() => createCentrsMcpServer()).not.toThrow();
			});
			const started = await btestClient({
				host: "127.0.0.1",
				env,
				controlPort: 1,
				durationMs: 50,
			});
			expect(started.ok).toBe(false);
			if (!started.ok) {
				expect(started.error.code).not.toBe("settings/unusable-file");
			}

			// A home this user cannot enter, as in some containers: no settings.
			const config = join(env.HOME, ".config");
			await chmod(config, 0o000);
			try {
				expect(await loadEnvFileDefaults(env)).toEqual({});
				expect(loadEnvFileDefaultsSync(env)).toEqual({});
			} finally {
				await chmod(config, 0o700);
			}
		},
	);
});
