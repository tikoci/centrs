/**
 * #746: one rule picks the CDB for every command: `--cdb-file`, then
 * `CENTRS_CDB_FILE`, then the `cdb-file` setting in `centrs.env`, then the
 * default path. `devices` and `discover --save` used to skip the setting.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
import { loadEnvFileDefaults } from "../../src/resolver/config-file.ts";
import { settingsPrint, settingsSet } from "../../src/settings.ts";

const CLI = resolve(import.meta.dir, "../../src/cli.ts");
const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

/** A home with an empty `other.cdb` named by `centrs.env` and no default CDB. */
async function home() {
	const dir = await mkdtemp(join(tmpdir(), "centrs-cdb-setting-"));
	dirs.push(dir);
	const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, ".config") };
	const other = join(dir, "other.cdb");
	await initCdb({ cdbFile: other, env });
	await settingsSet({ attr: "cdb-file", value: other, env });
	return { env, other, defaultCdb: join(dir, ".config/tikoci/winbox.cdb") };
}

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

/** Run `fn` with these process variables, then put the old ones back. */
async function withProcessEnv<T>(
	vars: Record<string, string>,
	fn: () => Promise<T>,
): Promise<T> {
	const before = Object.keys(vars).map((key) => [key, Bun.env[key]] as const);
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

const targets = async (cdbFile: string, env: Record<string, string>) =>
	(await loadCdb({ cdbFile, env })).entries.map((entry) => entry.target);

describe("the cdb-file setting picks the CDB everywhere (#746)", () => {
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

	test("CENTRS_SKIP_ENV_FILE leaves it out", async () => {
		const { env, other, defaultCdb } = await home();
		const skipping = { ...env, CENTRS_SKIP_ENV_FILE: "1" };
		await centrs(skipping, "devices", "add", "192.0.2.9");
		expect(await targets(other, env)).toEqual([]);
		expect(await targets(defaultCdb, env)).toEqual(["192.0.2.9"]);
	});
});
