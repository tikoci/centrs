/**
 * Transport selection on real RouterOS (#588): what each way of losing the API
 * service looks like to centrs, and whether `retrieve`, `api` and `execute`
 * then move to rest-api. One CDB record names the ports of both services, so
 * neither is "a given port" and the fallback stays available. The decision
 * table itself, with every failure a fake server can produce, is in
 * `test/unit/transport-selection.test.ts`.
 *
 * quickchr reaches the guest through a port forward, which accepts a
 * connection before the guest answers. A disabled service therefore shows up
 * as an immediate close rather than a refusal, and a dropped packet as silence
 * after connecting rather than as a connect timeout; the 3 s connect limit is
 * covered by the unit test's non-accepting listener.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiEnvelope } from "../../src/api.ts";
import {
	buildWinBoxCdbEntryRecord,
	encodeOpenWinBoxCdb,
	winBoxCdbRecordType,
} from "../../src/data/winbox-cdb.ts";
import { executeEnvelope } from "../../src/execute.ts";
import { retrieveEnvelope } from "../../src/retrieve.ts";
import { HERMETIC_ENV } from "../unit/hermetic-env.ts";
import {
	isChrIntegrationEnabled,
	REST_API_WITHOUT_API_POLICY_SINCE,
	readEnv,
	recordIntegrationEvidence,
	routerOsAtLeast,
	splitQuickChrAuth,
	startIntegrationChr,
	withBootReadyRetry,
} from "./chr.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

const HOST = "127.0.0.1";
const PASSWORD = `Pw588-${crypto.randomUUID().slice(0, 8)}`;

type Env = Record<string, string | undefined>;
interface Outcome {
	ok: boolean;
	data?: unknown;
	error?: { code?: string; remediation?: string; summary?: string };
	warnings: readonly { code: string; context?: Record<string, unknown> }[];
	meta: {
		via?: string | null;
		settings?: Record<string, { kind?: string; key?: string } | undefined>;
	};
}

describeFast("transport selection against CHR (#588)", () => {
	let started: Awaited<ReturnType<typeof startIntegrationChr>>;
	let dir = "";
	let version = "";
	let auth = { username: "admin", password: "" };
	const ports = { www: 0, wwwSsl: 0, api: 0, apiSsl: 0 };
	let env: Env = {};

	/** An env whose CDB has one record for the CHR with these service ports. */
	async function cdb(name: string, comment: string): Promise<Env> {
		const file = join(dir, `${name}.cdb`);
		await writeFile(
			file,
			encodeOpenWinBoxCdb([
				buildWinBoxCdbEntryRecord({
					recordType: winBoxCdbRecordType.ipAdmin,
					target: HOST,
					user: auth.username,
					password: auth.password,
					comment,
					savedPassword: true,
				}),
			]),
		);
		return { ...HERMETIC_ENV, CENTRS_CDB_FILE: file };
	}

	const read = async (request: object = {}, use = env) =>
		(await retrieveEnvelope(
			{ targetInput: HOST, path: "/system/identity", ...request },
			use,
		)) as Outcome;
	const ros = async (command: string) => {
		const { output } = await started.chr.exec(command);
		return output.trim();
	};
	/** `exec` resolves with RouterOS's error text, so a change must be silent. */
	const configure = async (command: string) =>
		expect(await ros(command), command).toBe("");
	const comments = async (comment: string) =>
		(
			(await started.chr.rest("/ip/firewall/address-list")) as {
				comment?: string;
			}[]
		).filter((row) => row.comment === comment).length;

	/** Run `body` with the API service changed, then put it back. */
	async function withApi(change: string, body: () => Promise<void>) {
		await configure(`/ip/service/set [find name=api dynamic=no] ${change}`);
		try {
			await body();
		} finally {
			await configure(
				'/ip/service/set [find name=api dynamic=no] disabled=no address=""',
			);
		}
	}

	const expectHop = (outcome: Outcome, reason = "connection-closed") => {
		expect(outcome.ok, JSON.stringify(outcome.error)).toBe(true);
		expect(outcome.meta.via).toBe("rest-api");
		expect(outcome.meta.settings?.["via"]).toEqual({
			kind: "default",
			key: "via:fallback",
		});
		expect(outcome.warnings).toContainEqual(
			expect.objectContaining({
				code: "transport/fallback",
				context: expect.objectContaining({
					from: "native-api",
					to: "rest-api",
					reason,
				}),
			}) as never,
		);
	};
	const expectNoHop = (outcome: Outcome, code: string) => {
		expect(outcome.ok).toBe(false);
		expect(outcome.error?.code).toBe(code);
		expect(outcome.meta.via).toBe("native-api");
		expect(outcome.warnings.map((warning) => warning.code)).not.toContain(
			"transport/fallback",
		);
	};

	beforeAll(async () => {
		started = await startIntegrationChr();
		const { chr } = started;
		expect(await chr.waitForBoot(180_000)).toBe(true);
		auth = splitQuickChrAuth(readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:");
		dir = await mkdtemp(join(tmpdir(), "centrs-588-"));
		ports.www = Number(new URL(chr.restUrl).port);
		ports.wwwSsl = chr.ports["https"] ?? 0;
		ports.api = chr.ports.api;
		ports.apiSsl = chr.ports.apiSsl;
		env = await cdb("both", `api-port=${ports.api} www-port=${ports.www}`);
		version = ((await chr.rest("/system/resource")) as Record<string, string>)[
			"version"
		] as string;
		// The API service can come up after REST; a pin waits for it itself.
		await withBootReadyRetry(async () => {
			const ready = await read({ via: "native-api" });
			if (!ready.ok)
				throw Object.assign(new Error(ready.error?.summary), {
					code: "transport/connection-refused",
				});
		});
	}, 300_000);

	afterAll(async () => {
		if (dir) await rm(dir, { recursive: true, force: true });
		await started?.chr.destroy();
	}, 60_000);

	test("native-api is the default, on one login", async () => {
		// `/log` is RouterOS's own count of the logins one command makes.
		const logins = async () =>
			Number(
				await ros(
					':put [:len [/log find where message~"logged in" message~"via api"]]',
				),
			);
		const before = await logins();
		const outcome = await read();
		expect(outcome.ok, JSON.stringify(outcome.error)).toBe(true);
		expect(outcome.meta.via).toBe("native-api");
		expect(outcome.meta.settings?.["via"]).toEqual({
			kind: "default",
			key: "via",
		});
		expect(outcome.warnings).toEqual([]);
		expect(await logins()).toBe(before + 1);
	}, 60_000);

	test("a disabled API service: reads and writes reach REST, once each", async () => {
		await withApi("disabled=yes", async () => {
			expectHop(await read());

			const added = (await apiEnvelope(
				{
					targetInput: HOST,
					endpoint: "ip/firewall/address-list",
					method: "PUT",
					fields: {
						list: "centrs-588",
						address: "198.51.100.61",
						comment: "centrs-588-api",
					},
					yes: true,
				},
				env,
			)) as Outcome;
			expectHop(added);
			expect(await comments("centrs-588-api")).toBe(1);

			const script = (await executeEnvelope(
				{
					targetInput: HOST,
					command:
						"/ip/firewall/address-list/add list=centrs-588 address=198.51.100.62 comment=centrs-588-execute",
					yes: true,
				},
				env,
			)) as Outcome;
			expectHop(script);
			expect(await comments("centrs-588-execute")).toBe(1);
		});
	}, 60_000);

	test("an address-restricted API service: reads and writes reach REST", async () => {
		await withApi("address=192.0.2.0/24", async () => {
			expectHop(await read());
			expectHop(
				(await executeEnvelope(
					{
						targetInput: HOST,
						command:
							"/ip/firewall/address-list/add list=centrs-588 address=198.51.100.63 comment=centrs-588-restricted",
						yes: true,
					},
					env,
				)) as Outcome,
			);
			expect(await comments("centrs-588-restricted")).toBe(1);
		});
	}, 60_000);

	test("a pinned native-api never falls back, whichever tier pinned it", async () => {
		const pinned = await cdb(
			"pinned",
			`api-port=${ports.api} www-port=${ports.www} via=native-api`,
		);
		await withApi("disabled=yes", async () => {
			for (const outcome of [
				await read({ via: "native-api" }),
				await read({}, { ...env, CENTRS_VIA: "native-api" }),
				await read({}, pinned),
			])
				expectNoHop(outcome, "transport/connection-closed");
		});
	}, 60_000);

	test("a given port never falls back, and the error names the REST pin", async () => {
		await withApi("disabled=yes", async () => {
			const outcome = await read({ port: ports.api });
			expectNoHop(outcome, "transport/connection-closed");
			expect(outcome.error?.remediation).toContain("--via rest-api");
		});
		// The breaking case: a custom REST port without `via`.
		const wrong = await read({ port: ports.www });
		expect(wrong.ok).toBe(false);
		expect(wrong.meta.via).toBe("native-api");
		expect(wrong.error?.remediation).toContain("--via rest-api");
		const fixed = await read({ port: ports.www, via: "rest-api" });
		expect(fixed.ok, JSON.stringify(fixed.error)).toBe(true);
	}, 60_000);

	test("a wrong password is an answer, so it does not fall back", async () => {
		expectNoHop(
			await read({ username: auth.username, password: "not-the-password" }),
			"transport/auth-failed",
		);
	}, 60_000);

	test("a user without the api policy gets the hint, not a fallback", async () => {
		await configure(
			"/user/group/add name=centrs-588-no-api policy=read,rest-api",
		);
		await configure(
			`/user/add name=centrs-588-no-api group=centrs-588-no-api password="${PASSWORD}"`,
		);
		const user = { username: "centrs-588-no-api", password: PASSWORD };
		const outcome = await read(user);
		expectNoHop(outcome, "transport/auth-failed");
		expect(outcome.error?.remediation).toContain("--via rest-api");
		// The hint's own condition: before that build REST wants `api` as well.
		const rest = await read({ ...user, via: "rest-api" });
		expect(rest.ok).toBe(
			routerOsAtLeast(version, REST_API_WITHOUT_API_POLICY_SINCE),
		);
	}, 60_000);

	test("a dropped API port behind a forward stops at the login timeout", async () => {
		await configure(
			"/ip/firewall/filter/add chain=input protocol=tcp dst-port=8728 action=drop comment=centrs-588-drop",
		);
		try {
			const outcome = await read({ timeout: "4s" });
			expectNoHop(outcome, "transport/timeout");
			expect(outcome.error?.remediation).toContain("--via rest-api");
		} finally {
			await configure(
				"/ip/firewall/filter/remove [find comment=centrs-588-drop]",
			);
		}
	}, 60_000);

	test("--quickchr falls back on its own descriptor's endpoints", async () => {
		// The descriptor lives in the real quickchr data dir, so this env is not
		// the hermetic one; the target ignores the CDB and every host setting.
		const machine = async () =>
			(await retrieveEnvelope({
				quickchr: started.chr.name,
				path: "/system/identity",
			})) as Outcome;
		expect((await machine()).meta.via).toBe("native-api");
		await withApi("disabled=yes", async () => {
			expectHop(await machine());
			expectNoHop(
				(await retrieveEnvelope({
					quickchr: started.chr.name,
					via: "native-api",
					path: "/system/identity",
				})) as Outcome,
				"transport/connection-closed",
			);
		});
	}, 60_000);

	test("neither service: the native error leads and lists both attempts", async () => {
		const neither = await cdb(
			"neither",
			`api-port=${ports.api} www-port=${ports.apiSsl}`,
		);
		await withApi("disabled=yes", async () => {
			const outcome = await read({}, neither);
			expect(outcome.ok).toBe(false);
			expect(outcome.error).toMatchObject({
				code: "transport/connection-closed",
				context: {
					attempts: [{ via: "native-api" }, { via: "rest-api" }],
				},
			});
			expect(outcome.warnings.map((warning) => warning.code)).toContain(
				"transport/fallback",
			);
		});
	}, 60_000);

	test("api-ssl without a certificate moves only to REST over TLS", async () => {
		await configure(
			"/certificate/add name=centrs-588 common-name=127.0.0.1 key-usage=digital-signature,key-encipherment,key-cert-sign,tls-server",
		);
		expect(await ros("/certificate/sign centrs-588")).toContain("done");
		// A signed certificate can take a moment to become a valid value here.
		const useCertificate =
			"/ip/service/set [find name=www-ssl dynamic=no] certificate=centrs-588 disabled=no";
		const deadline = Date.now() + 10_000;
		while ((await ros(useCertificate)) !== "" && Date.now() < deadline)
			await Bun.sleep(250);
		await configure(useCertificate);
		await configure(
			"/ip/service/set [find name=api-ssl dynamic=no] disabled=no",
		);
		const tls = await cdb(
			"tls",
			`api-ssl-port=${ports.apiSsl} www-ssl-port=${ports.wwwSsl}`,
		);
		// `retrieve` has no `--insecure`, so `api` reads past the self-signed cert.
		const hopped = (await apiEnvelope(
			{ targetInput: HOST, endpoint: "system/identity", insecure: true },
			tls,
		)) as Outcome;
		expectHop(hopped);
		// Without it, REST's own certificate failure is the answer, not another hop.
		const untrusted = await read({}, tls);
		expect(untrusted.error?.code).toBe("transport/tls-certificate");
		expect(untrusted.meta.via).toBe("rest-api");
		expect(untrusted.warnings.map((warning) => warning.code)).toContain(
			"transport/fallback",
		);

		// Only plaintext REST is on record: its port is not used, so the second
		// attempt is https on the default port, where nothing answers.
		const plaintext = await cdb(
			"plaintext",
			`api-ssl-port=${ports.apiSsl} www-port=${ports.www}`,
		);
		const stayed = await read({}, plaintext);
		expect(stayed.ok).toBe(false);
		expect(stayed.error).toMatchObject({
			code: "transport/connection-closed",
			context: {
				attempts: [
					{ via: "native-api" },
					{ via: "rest-api", endpoint: expect.stringMatching(/^https:/) },
				],
			},
		});
	}, 90_000);

	test("api replies have the same shape on the default as on REST", async () => {
		const call = async (
			via: "native-api" | "rest-api",
			request: {
				endpoint: string;
				method?: "GET" | "PUT" | "PATCH" | "DELETE" | "POST";
				fields?: Record<string, string>;
			},
		) =>
			(await apiEnvelope(
				{ targetInput: HOST, via, yes: true, ...request },
				env,
			)) as Outcome;

		const rows: Record<string, unknown>[] = [];
		for (const via of ["native-api", "rest-api"] as const) {
			const address = "198.51.100.70";
			const added = await call(via, {
				endpoint: "ip/firewall/address-list",
				method: "PUT",
				fields: { list: "centrs-588-shape", address },
			});
			expect(added.ok, JSON.stringify(added.error)).toBe(true);
			const id = (added.data as Record<string, string>)[".id"] as string;
			const set = await call(via, {
				endpoint: `ip/firewall/address-list/${id}`,
				method: "PATCH",
				fields: { comment: "shape" },
			});
			const {
				".id": _id,
				"creation-time": _time,
				...row
			} = set.data as Record<string, unknown>;
			expect(row).toMatchObject({ address, comment: "shape" });
			rows.push(row);
			await call(via, {
				endpoint: `ip/firewall/address-list/${id}`,
				method: "DELETE",
			});
			const gone = await call(via, {
				endpoint: `ip/firewall/address-list/${id}`,
			});
			expect(gone.error?.code).toBe("routeros/no-such-item");
			const singleton = await call(via, { endpoint: "system/identity" });
			expect(Object.keys(singleton.data as object)).toEqual(["name"]);
			const count = await call(via, {
				endpoint: "interface/print",
				method: "POST",
				fields: { "count-only": "" },
			});
			expect(count.data).toEqual({ ret: expect.stringMatching(/^\d+$/) });
		}
		expect(rows[0]).toEqual(rows[1] as Record<string, unknown>);

		await recordIntegrationEvidence({
			suite: "transport-selection",
			command: "retrieve",
			protocol: "native-api",
			routerosVersion: version,
			quickChrName: started.chr.name,
			requestedChannel: started.requestedChannel,
			requestedVersion: started.requestedVersion,
			exampleIds: [],
		});
	}, 60_000);
});
