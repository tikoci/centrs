import { describe, expect, spyOn, test } from "bun:test";
import * as devices from "../../src/devices.ts";
import { loadCdb } from "../../src/devices.ts";
import { defaultMndpReusePort } from "../../src/discover.ts";
import { resolveMcpConfig } from "../../src/mcp/config.ts";
import {
	handleDevices,
	handleDiscover,
	handleExecute,
	handleExplain,
	handleRetrieve,
	handleValidate,
} from "../../src/mcp/tools.ts";
import { closedPort } from "./closed-port.ts";
import { makeMcpTestCdb } from "./mcp-cdb-fixture.ts";
import { udpLoopbackSupported } from "./udp-loopback.ts";

// A *confirmed* discover save runs the real MNDP listener. Mirror MNDP's
// production bind default: Windows avoids SO_REUSEPORT, while platforms that use
// it skip only when that exact bind is unsupported. The confirmation gate test
// bails before binding and stays covered. (#69)
const MNDP_LOOPBACK = await udpLoopbackSupported({
	reusePort: defaultMndpReusePort(),
});

interface ExplainData {
	path?: string;
	verb?: string;
	writeShaped?: boolean;
}

function config(path: string) {
	return resolveMcpConfig({ cdbFile: path, env: {} });
}

describe("handleExplain (offline)", () => {
	test("canonicalizes a structured write command", () => {
		const env = handleExplain({
			command: "/ip/firewall/filter/add chain=forward action=drop",
		});
		expect(env.ok).toBe(true);
		if (!env.ok) {
			return;
		}
		const data = env.data as ExplainData;
		expect(data.path).toBe("/ip/firewall/filter");
		expect(data.verb).toBe("add");
		expect(data.writeShaped).toBe(true);
	});

	test("a read command is not write-shaped", () => {
		const env = handleExplain({ command: "/interface/print" });
		expect(env.ok).toBe(true);
		if (!env.ok) {
			return;
		}
		expect((env.data as ExplainData).writeShaped).toBe(false);
	});
});

describe("handleValidate (offline allowlist gate)", () => {
	test("rejects an unregistered target before any network call", async () => {
		const { path, cleanup } = await makeMcpTestCdb([{ target: "known" }]);
		try {
			const env = await handleValidate(
				{ target: "stranger", command: "/interface/print" },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("cdb/target-not-registered");
		} finally {
			await cleanup();
		}
	});
});

describe("handleRetrieve (offline allowlist gate)", () => {
	test("requires exactly one of target or group", async () => {
		const { path, cleanup } = await makeMcpTestCdb([{ target: "known" }]);
		try {
			const both = await handleRetrieve(
				{ target: "known", group: "edge", path: "/system/resource" },
				config(path),
			);
			expect(both.ok).toBe(false);
			const neither = await handleRetrieve(
				{ path: "/system/resource" },
				config(path),
			);
			expect(neither.ok).toBe(false);
		} finally {
			await cleanup();
		}
	});

	test("rejects an unregistered target", async () => {
		const { path, cleanup } = await makeMcpTestCdb([{ target: "known" }]);
		try {
			const env = await handleRetrieve(
				{ target: "stranger", path: "/system/resource" },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("cdb/target-not-registered");
		} finally {
			await cleanup();
		}
	});

	test("a refused connection keeps the resolved endpoint and sources (#433)", async () => {
		const port = closedPort();
		const target = `http://127.0.0.1:${port}`;
		const { path, cleanup } = await makeMcpTestCdb([
			{ target, password: "hidden-mcp-pw" },
		]);
		try {
			const env = await handleRetrieve(
				{ target, path: "/system/resource" },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("transport/connection-refused");
			expect(env.meta.via).toBe("rest-api");
			expect(env.meta.target).toMatchObject({
				host: "127.0.0.1",
				port,
				recordIndex: 0,
				source: { kind: "cdb", key: "record:0" },
			});
			expect(env.meta.settings).toMatchObject({
				username: { kind: "cdb" },
				password: { kind: "cdb" },
			});
			expect(JSON.stringify(env)).not.toContain("hidden-mcp-pw");
		} finally {
			await cleanup();
		}
	});

	test("rejects an empty group", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "known", group: "edge" },
		]);
		try {
			const env = await handleRetrieve(
				{ group: "core", path: "/system/resource" },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("cdb/target-not-registered");
		} finally {
			await cleanup();
		}
	});
});

describe("handleExecute (offline gates)", () => {
	test("rejects an unregistered target", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "rw-box", comment: "mcp=rw" },
		]);
		try {
			const env = await handleExecute(
				{ target: "stranger", command: "/system/identity/print" },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("cdb/target-not-registered");
		} finally {
			await cleanup();
		}
	});

	test("an unregistered address is still rejected (#427 is CLI/API only)", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "rw-box", comment: "mcp=rw" },
		]);
		try {
			for (const target of [
				"203.0.113.201",
				"[2001:db8::1]:8728",
				"http://203.0.113.201:9",
				"aa:bb:cc:dd:ee:ff",
			]) {
				const execute = await handleExecute(
					{ target, command: "/system/identity/print" },
					config(path),
				);
				const read = await handleRetrieve(
					{ target, path: "/system/resource" },
					config(path),
				);
				for (const env of [execute, read]) {
					expect(env.ok).toBe(false);
					if (!env.ok) {
						expect(env.error.code).toBe("cdb/target-not-registered");
					}
				}
			}
		} finally {
			await cleanup();
		}
	});

	test("denies a write by identity= name to an mcp=ro device (#444)", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "10.0.0.1", comment: "identity=r1 mcp=ro" },
		]);
		try {
			const env = await handleExecute(
				{
					target: "r1",
					command: "/system/identity/set name=x",
					confirm: true,
				},
				config(path),
			);
			expect(env.ok ? undefined : env.error.code).toBe(
				"cdb/write-not-permitted",
			);
		} finally {
			await cleanup();
		}
	});

	test("denies a write to an mcp=ro device before any network call", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "ro-box", comment: "mcp=ro" },
		]);
		try {
			const env = await handleExecute(
				{
					target: "ro-box",
					command: "/system/identity/set name=x",
					confirm: true,
				},
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("cdb/write-not-permitted");
		} finally {
			await cleanup();
		}
	});

	test("output-file abbreviations are refused for mcp=ro before dialing", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "ro-box", comment: "mcp=ro" },
		]);
		try {
			for (const command of [
				":serialize to=json value=1 file-n=out.json",
				"/system/identity/export fi=out",
				":serialize to=json value=1 file-name out.json",
				'/system identity export fi "out"',
			]) {
				for (const confirm of [undefined, true]) {
					const envelope = await handleExecute(
						{ target: "ro-box", command, confirm },
						config(path),
					);
					expect(envelope.ok ? undefined : envelope.error.code).toBe(
						"cdb/write-not-permitted",
					);
				}
			}
		} finally {
			await cleanup();
		}
	});

	test("CMR fleet commands are writes to an mcp=ro controller (#456)", async () => {
		// RouterOS lets a read+api controller login run them, so this refusal is
		// the only barrier.
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "ctl", comment: "mcp=ro" },
		]);
		try {
			for (const command of [
				'/cmr/device/run-script numbers=0 script=":put 1"',
				"/cmr/device/reboot numbers=0",
				"/cmr device upgrade labels=all",
				"/cmr/upgrade/trigger",
				":put [/cmr/dev/reb numbers=0]",
			]) {
				const env = await handleExecute(
					{ target: "ctl", command, confirm: true },
					config(path),
				);
				expect(env.ok ? undefined : env.error.code).toBe(
					"cdb/write-not-permitted",
				);
			}
		} finally {
			await cleanup();
		}
	});

	test("an mcp=rw write without confirm is refused as confirmation-required", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "rw-box", comment: "mcp=rw" },
		]);
		try {
			const env = await handleExecute(
				{
					target: "rw-box",
					command: "/system/identity/set name=x",
					via: "rest-api",
				},
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("usage/confirmation-required");
		} finally {
			await cleanup();
		}
	});
});

describe("handleDevices (offline registry reads)", () => {
	test("lists registered devices", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "a", group: "edge" },
			{ target: "b", group: "core" },
		]);
		try {
			const env = await handleDevices({ op: "list" }, config(path));
			expect(env.ok).toBe(true);
			if (!env.ok) {
				return;
			}
			expect((env.data as readonly unknown[]).length).toBe(2);
		} finally {
			await cleanup();
		}
	});

	test("groups summarizes membership", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "a", group: "edge" },
			{ target: "b", group: "edge" },
		]);
		try {
			const env = await handleDevices({ op: "groups" }, config(path));
			expect(env.ok).toBe(true);
		} finally {
			await cleanup();
		}
	});

	test("show requires a target", async () => {
		const { path, cleanup } = await makeMcpTestCdb([{ target: "a" }]);
		try {
			const env = await handleDevices({ op: "show" }, config(path));
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("input/invalid-command");
		} finally {
			await cleanup();
		}
	});

	test("show returns a registered device", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "a", group: "edge", password: "do-not-leak" },
		]);
		try {
			const env = await handleDevices(
				{ op: "show", target: "a" },
				config(path),
			);
			expect(env.ok).toBe(true);
			if (!env.ok) {
				return;
			}
			const data = env.data as {
				entry: { password?: string; passwordSet?: boolean };
			};
			expect(data.entry.password).toBeUndefined();
			expect(data.entry.passwordSet).toBe(true);
		} finally {
			await cleanup();
		}
	});

	test("op=list supports where/near query selectors (mirrors the CLI)", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "sf", comment: "board=RB5009 lat=37.7749 lon=-122.4194" },
			{ target: "ny", comment: "board=hAP lat=40.7128 lon=-74.0060" },
			{ target: "plain", comment: "board=RB5009" },
		]);
		try {
			const near = await handleDevices(
				{ op: "list", near: "37.7749,-122.4194,50km" },
				config(path),
			);
			expect(near.ok).toBe(true);
			if (near.ok) {
				expect(
					(near.data as ReadonlyArray<{ target: string }>).map((d) => d.target),
				).toEqual(["sf"]);
			}

			// A geo alias key must canonicalize (latitude -> lat) on the MCP surface too.
			const where = await handleDevices(
				{ op: "list", where: ["latitude=40.7128"] },
				config(path),
			);
			expect(where.ok).toBe(true);
			if (where.ok) {
				expect(
					(where.data as ReadonlyArray<{ target: string }>).map(
						(d) => d.target,
					),
				).toEqual(["ny"]);
			}
		} finally {
			await cleanup();
		}
	});

	test("query selectors are rejected outside op=list", async () => {
		const { path, cleanup } = await makeMcpTestCdb([{ target: "a" }]);
		try {
			const env = await handleDevices(
				{ op: "show", target: "a", near: "37.7749,-122.4194,50km" },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (!env.ok) {
				expect(env.error.code).toBe("input/invalid-command");
			}
		} finally {
			await cleanup();
		}
	});
});

describe("handleDevices (CDB mutations)", () => {
	test("requires confirmation before adding a device", async () => {
		const { path, cleanup } = await makeMcpTestCdb([]);
		try {
			const env = await handleDevices(
				{ op: "add", target: "new-box" },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("usage/confirmation-required");
		} finally {
			await cleanup();
		}
	});

	test("adds a device without returning its password", async () => {
		const { path, cleanup } = await makeMcpTestCdb([]);
		try {
			const env = await handleDevices(
				{
					op: "add",
					target: "new-box",
					user: "admin",
					password: "secret-password",
					group: "edge",
					comment: "mcp=ro",
					confirm: true,
				},
				config(path),
			);
			expect(env.ok).toBe(true);
			if (!env.ok) {
				return;
			}
			const data = env.data as {
				entry: { target: string; password?: string; passwordSet?: boolean };
			};
			expect(data.entry.target).toBe("new-box");
			expect(data.entry.password).toBeUndefined();
			expect(data.entry.passwordSet).toBe(true);

			const cdb = await loadCdb({ cdbFile: path, env: {} });
			expect(cdb.entries.map((entry) => entry.target)).toEqual(["new-box"]);
			expect(cdb.entries[0]?.password).toBe("secret-password");
		} finally {
			await cleanup();
		}
	});

	test("concurrent adds all land, matching the CLI conflict contract (#581)", async () => {
		const { path, cleanup } = await makeMcpTestCdb([]);
		try {
			const targets = ["box-a", "box-b", "box-c"];
			const envelopes = await Promise.all(
				targets.map((target) =>
					handleDevices({ op: "add", target, confirm: true }, config(path)),
				),
			);
			expect(envelopes.map((env) => env.ok)).toEqual([true, true, true]);
			const cdb = await loadCdb({ cdbFile: path, env: {} });
			expect(cdb.entries.map((entry) => entry.target).sort()).toEqual(targets);
		} finally {
			await cleanup();
		}
	});

	test("sets comment kv-soup through the mutation path", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "box", comment: "mcp=ro" },
		]);
		try {
			const env = await handleDevices(
				{
					op: "set",
					target: "box",
					updates: [{ key: "mcp", value: "rw" }],
					confirm: true,
				},
				config(path),
			);
			expect(env.ok).toBe(true);

			const cdb = await loadCdb({ cdbFile: path, env: {} });
			expect(cdb.entries[0]?.comment).toBe("mcp=rw");
		} finally {
			await cleanup();
		}
	});

	test("sets first-class CDB fields through the mutation path", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "box", user: "old", group: "edge" },
		]);
		try {
			const env = await handleDevices(
				{
					op: "set",
					target: "box",
					user: "new",
					group: "core",
					confirm: true,
				},
				config(path),
			);
			expect(env.ok).toBe(true);

			const cdb = await loadCdb({ cdbFile: path, env: {} });
			expect(cdb.entries[0]?.user).toBe("new");
			expect(cdb.entries[0]?.group).toBe("core");
		} finally {
			await cleanup();
		}
	});

	test("op=edit reports usage/not-implemented (use op=set)", async () => {
		const { path, cleanup } = await makeMcpTestCdb([{ target: "box" }]);
		try {
			const env = await handleDevices(
				{ op: "edit", target: "box", user: "x", confirm: true },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (!env.ok) {
				expect(env.error.code).toBe("usage/not-implemented");
			}
		} finally {
			await cleanup();
		}
	});

	test("removes a device after confirmation", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{ target: "old-box" },
			{ target: "kept-box" },
		]);
		try {
			const env = await handleDevices(
				{ op: "remove", target: "old-box", confirm: true },
				config(path),
			);
			expect(env.ok).toBe(true);

			const cdb = await loadCdb({ cdbFile: path, env: {} });
			expect(cdb.entries.map((entry) => entry.target)).toEqual(["kept-box"]);
		} finally {
			await cleanup();
		}
	});
});

describe("handleDiscover (CDB save gate)", () => {
	test("requires confirmation before discover save mutates the CDB", async () => {
		const { path, cleanup } = await makeMcpTestCdb([]);
		try {
			const env = await handleDiscover(
				{ save: true, timeout: 1, port: 0, sendRefresh: false },
				config(path),
			);
			expect(env.ok).toBe(false);
			if (env.ok) {
				return;
			}
			expect(env.error.code).toBe("usage/confirmation-required");
		} finally {
			await cleanup();
		}
	});

	test.skipIf(!MNDP_LOOPBACK)(
		"runs a confirmed save path without returning credentials",
		async () => {
			const { path, cleanup } = await makeMcpTestCdb([]);
			try {
				const env = await handleDiscover(
					{
						save: true,
						confirm: true,
						timeout: 1,
						port: 0,
						sendRefresh: false,
					},
					config(path),
				);
				expect(env.ok).toBe(true);
				if (!env.ok) {
					return;
				}
				const data = env.data as { count?: number; neighbors?: unknown[] };
				expect(data.count).toBe(0);
				expect(data.neighbors).toEqual([]);
				const meta = env.meta as { operation?: { saved?: { added?: number } } };
				expect(meta.operation?.saved?.added).toBe(0);
			} finally {
				await cleanup();
			}
		},
	);
});

describe("MCP uses the authorized CDB snapshot (#604)", () => {
	test("a default record never admits its alias or an unregistered address", async () => {
		const { path, cleanup } = await makeMcpTestCdb([
			{
				target: "__default__",
				comment: "identity=fallback",
				group: "defaults",
			},
		]);
		try {
			for (const selector of [
				{ target: "fallback" },
				{ target: "127.0.0.1" },
				{ group: "defaults" },
			]) {
				const result = await handleRetrieve(
					{ ...selector, path: "/system/resource" },
					config(path),
				);
				expect(result).toMatchObject({
					ok: false,
					error: { code: "cdb/target-not-registered" },
				});
			}
		} finally {
			await cleanup();
		}
	});

	for (const op of ["validate", "execute", "retrieve", "group"] as const) {
		test(`${op} never reloads a changed registry`, async () => {
			const port = closedPort();
			const original = await makeMcpTestCdb([
				{
					target: "127.0.0.1",
					comment: `identity=edge mcp=rw www-port=${port}`,
					group: "lab",
				},
			]);
			const changed = await makeMcpTestCdb([{ target: "__default__" }]);
			const a = await loadCdb({ cdbFile: original.path });
			const b = await loadCdb({ cdbFile: changed.path });
			const loader = spyOn(devices, "loadCdb")
				.mockResolvedValueOnce(a)
				.mockResolvedValue(b);
			try {
				const cfg = config(original.path);
				const target = "127.0.0.1";
				const via = "rest-api";
				const result =
					op === "execute"
						? await handleExecute(
								{
									target,
									via,
									command: "/system/identity/set name=test",
									confirm: true,
								},
								cfg,
							)
						: op === "validate"
							? await handleValidate(
									{ target, via, command: "/interface/print" },
									cfg,
								)
							: await handleRetrieve(
									{
										...(op === "group" ? { group: "lab" } : { target }),
										via,
										path: "/system/resource",
									},
									cfg,
								);
				expect(loader).toHaveBeenCalledTimes(1);
				if (op === "group") {
					expect(JSON.stringify(result)).toContain(`"port":${port}`);
				} else {
					expect(result.meta.target).toMatchObject({
						host: "127.0.0.1",
						port,
						recordIndex: 0,
					});
				}
			} finally {
				loader.mockRestore();
				await original.cleanup();
				await changed.cleanup();
			}
		});
	}
});
