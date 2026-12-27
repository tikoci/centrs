import { afterEach, describe, expect, test } from "bun:test";
import { apiEnvelope } from "../../src/api.ts";
import { apiFanout } from "../../src/api-fanout.ts";
import type { Warning } from "../../src/core/envelope.ts";
import { CentrsError } from "../../src/errors.ts";
import {
	executeEnvelope,
	resolveExecuteRequest,
	validateExecuteEnvelope,
} from "../../src/execute.ts";
import {
	executeFanout,
	renderExecuteFanoutEnvelope,
} from "../../src/execute-fanout.ts";
import { explainLiveEnvelope } from "../../src/explain-live.ts";
import { resolveMcpConfig } from "../../src/mcp/config.ts";
import { handleRetrieve } from "../../src/mcp/tools.ts";
import {
	classifyConnectFailure,
	connectNativeApi,
	nativeConnectFailure,
} from "../../src/protocols/native-api.ts";
import type { QuickchrResolution } from "../../src/resolver/index.ts";
import { resolveCdb, resolveTarget } from "../../src/resolver/index.ts";
import { retrieveEnvelope } from "../../src/retrieve.ts";
import { retrieveGroup } from "../../src/retrieve-fanout.ts";
import { retrieveSample } from "../../src/retrieve-sample.ts";
import { retrieveWait } from "../../src/retrieve-wait.ts";
import {
	fanoutTransport,
	openTransport,
	resolveTransport,
	selectTransport,
	type TransportRequest,
	type TransportResolved,
} from "../../src/transport-selection.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";
import {
	cdbEnv,
	closedPort,
	droppingPort,
	type FakeNative,
	type FakeRest,
	fakeNative,
	fakeRest,
	type NativeBehavior,
	withConfig,
} from "./transport-fakes.ts";

const opened: { stop(): void }[] = [];
afterEach(() => {
	for (const server of opened.splice(0)) server.stop();
});
function track<T extends { stop(): void }>(server: T): T {
	opened.push(server);
	return server;
}

const TARGET = "127.0.0.1";
const READ = { targetInput: TARGET, path: "/ip/address" };
const ADD = {
	targetInput: TARGET,
	command: "/ip/address/add address=192.0.2.2/32 interface=ether1",
	yes: true,
};

/** A record naming both services' ports, so neither is "a given port". */
async function router(
	behavior: NativeBehavior | "refused",
	rest: Partial<FakeRest> = {},
	extra = "",
): Promise<{
	native: FakeNative;
	rest: FakeRest;
	env: Record<string, string | undefined>;
}> {
	const native = track(fakeNative(behavior === "refused" ? "ok" : behavior));
	const www = track(fakeRest(rest));
	const port = behavior === "refused" ? closedPort() : native.port;
	const env = await cdbEnv([
		{
			target: TARGET,
			comment: `api-port=${port} www-port=${www.port} ${extra}`,
		},
	]);
	return { native, rest: www, env };
}

const codes = (warnings: readonly Warning[]) =>
	warnings.map((warning) => warning.code);

async function cdbResolution(comment: string, target = TARGET) {
	return resolveCdb(
		{ targetInput: target },
		await cdbEnv([{ target, comment }]),
	);
}

describe("selectTransport", () => {
	const select = (
		request: TransportRequest,
		rest: Omit<Parameters<typeof selectTransport>[0], "request" | "env"> & {
			env?: Record<string, string | undefined>;
		} = {},
	) => selectTransport({ env: HERMETIC_ENV, ...rest, request });

	test("native-api is the default, with rest-api behind it", () => {
		expect(select({ targetInput: "192.0.2.1" })).toEqual({
			via: { value: "native-api", source: { kind: "default", key: "via" } },
			fallback: true,
			ownPorts: true,
		});
	});

	test("a via from any tier is a pin", async () => {
		const cdb = await cdbResolution("via=native-api");
		const targetInput = TARGET;
		for (const [kind, selection] of [
			["explicit", select({ targetInput, via: "native-api" })],
			["env", select({ targetInput }, { env: { CENTRS_VIA: "native-api" } })],
			["comment-kv", select({ targetInput }, { cdb })],
			[
				"config",
				select({ targetInput }, { config: { CENTRS_VIA: "native-api" } }),
			],
		] as const) {
			expect(selection.via.value).toBe("native-api");
			expect(selection.via.source.kind).toBe(kind);
			expect(selection.fallback).toBe(false);
		}
	});

	test("an alias is its protocol, with the TLS its name pins (#131)", async () => {
		for (const [via, value, tls] of [
			["rest", "rest-api", undefined],
			["http", "rest-api", false],
			["www", "rest-api", false],
			["https", "rest-api", true],
			["www-ssl", "rest-api", true],
			["api", "native-api", undefined],
			["api-ssl", "native-api", true],
		] as const) {
			const cdb = await cdbResolution(`via=${via}`);
			for (const selection of [
				select({ targetInput: TARGET, via }),
				select({ targetInput: TARGET }, { env: { CENTRS_VIA: via } }),
				select({ targetInput: TARGET }, { config: { CENTRS_VIA: via } }),
				select({ targetInput: TARGET }, { cdb }),
			]) {
				expect(selection).toMatchObject({ via: { value }, fallback: false });
				expect(selection.tls).toBe(tls);
			}
		}
		for (const via of ["constructor", "HTTPS", "telnet"])
			expect(select({ targetInput: TARGET, via }).via.value).toBe(via);
	});

	test("a record's TLS outlives a via that names only the protocol (#131)", async () => {
		const cdb = await cdbResolution("via=https");
		const tls = (via: string) =>
			select({ targetInput: TARGET, via }, { cdb }).tls;
		expect(tls("rest-api")).toBe(true);
		expect(tls("rest")).toBe(true);
		expect(tls("http")).toBe(false);
		expect(tls("native-api")).toBe(true);
		expect(tls("api")).toBe(true);
		expect(tls("ssh")).toBeUndefined();
		const native = await cdbResolution("via=api-ssl");
		expect(
			select({ targetInput: TARGET, via: "rest-api" }, { cdb: native }).tls,
		).toBe(true);
	});

	test("a given port decides the service and leaves no fallback", () => {
		for (const [port, via, unknownPort] of [
			[80, "rest-api", undefined],
			[443, "rest-api", undefined],
			[8728, "native-api", undefined],
			[8729, "native-api", undefined],
			[8080, "native-api", 8080],
		] as const) {
			for (const selection of [
				select({ targetInput: "r", port }),
				select({ targetInput: "r" }, { env: { CENTRS_PORT: String(port) } }),
				select({ targetInput: "r" }, { config: { CENTRS_PORT: String(port) } }),
				select({ targetInput: `r:${port}` }),
				select({ host: `r:${port}` }),
			]) {
				expect(selection.via.value).toBe(via);
				expect(selection.fallback).toBe(false);
				expect(selection.unknownPort).toBe(unknownPort);
			}
		}
		expect(select({ targetInput: "r:443" }).via.source).toEqual({
			kind: "default",
			key: "via:port",
		});
	});

	test("a legacy CDB port= is a given port; per-service keys are not", async () => {
		expect(
			select({ targetInput: TARGET }, { cdb: await cdbResolution("port=443") }),
		).toMatchObject({ via: { value: "rest-api" }, fallback: false });
		for (const comment of [
			"api-port=9000",
			"api-ssl-port=9000",
			"www-port=9000",
			"api-port=9001 www-ssl-port=9000",
			"api-ssl-port=9001 www-ssl-port=9000",
			// The per-service key outranks the legacy one it replaces.
			"port=9001 www-port=9000",
		]) {
			expect(
				select({ targetInput: TARGET }, { cdb: await cdbResolution(comment) }),
			).toMatchObject({ via: { value: "native-api" }, fallback: true });
		}
		// ssh-port says nothing about the API services.
		expect(
			select(
				{ targetInput: TARGET },
				{ cdb: await cdbResolution("port=9001 ssh-port=2222") },
			),
		).toMatchObject({ fallback: false, unknownPort: 9001 });
	});

	test("a record that saves only an HTTPS port stays on HTTPS", async () => {
		for (const comment of [
			"www-ssl-port=9443",
			"www-port=9080 www-ssl-port=9443",
			"port=9001 www-ssl-port=9443",
			"ssh-port=2222 www-ssl-port=9443",
		]) {
			const cdb = await cdbResolution(comment);
			const request = { targetInput: TARGET };
			for (const macTelnet of [false, true]) {
				expect(select(request, { cdb, macTelnet })).toEqual({
					via: {
						value: "rest-api",
						source: { kind: "default", key: "via:www-ssl-port" },
					},
					fallback: false,
					ownPorts: true,
					httpsOnly: true,
				});
			}
			// The caller's own choice still wins.
			expect(select({ ...request, via: "native-api" }, { cdb }).via.value).toBe(
				"native-api",
			);
			expect(select({ ...request, port: 8728 }, { cdb }).via.value).toBe(
				"native-api",
			);
		}
	});

	test("a port typed in --host outranks the record's and the configured one", async () => {
		const cdb = await cdbResolution("api-port=9000 www-port=9001");
		const config = { CENTRS_PORT: "9002" };
		for (const [port, via, unknownPort] of [
			[443, "rest-api", undefined],
			[9100, "native-api", 9100],
		] as const) {
			const request = { targetInput: TARGET, host: `${TARGET}:${port}` };
			const selection = select(request, { cdb, config });
			expect(selection).toMatchObject({ via: { value: via }, fallback: false });
			expect(selection.unknownPort).toBe(unknownPort);
			expect(resolveTarget(request, HERMETIC_ENV, via, cdb, config).port).toBe(
				port,
			);
		}
	});

	test("a configured port outranks the one in a configured host", () => {
		const host = { CENTRS_HOST: "192.0.2.10:443" };
		for (const [config, via, port] of [
			[host, "rest-api", 443],
			[{ ...host, CENTRS_PORT: "8728" }, "native-api", 8728],
		] as const) {
			expect(select({}, { config }).via.value).toBe(via);
			expect(resolveTarget({}, HERMETIC_ENV, via, undefined, config).port).toBe(
				port,
			);
		}
	});

	test("digits outside a URL's authority are not a port", async () => {
		const cdb = await cdbResolution("port=8089");
		for (const suffix of ["/#label:3433", "#x:3433", "?x:3433"]) {
			const request = {
				targetInput: TARGET,
				host: `https://192.0.2.10${suffix}`,
			};
			expect(resolveTarget(request, HERMETIC_ENV, "rest-api", cdb).port).toBe(
				8089,
			);
		}
		expect(select({ host: "https://192.0.2.10:443/" }).via.value).toBe(
			"rest-api",
		);
		expect(
			resolveTarget(
				{ host: "https://192.0.2.10:443/" },
				HERMETIC_ENV,
				"rest-api",
				cdb,
			).port,
		).toBe(443);
	});

	test("a port inside a matched record's target is not a given port", async () => {
		const target = "192.0.2.1:8291";
		expect(
			select({ targetInput: target }, { cdb: await cdbResolution("", target) }),
		).toMatchObject({ via: { value: "native-api" }, fallback: true });
	});

	test("an http(s):// target means REST, except for a native-only operation", () => {
		const request = { targetInput: "http://192.0.2.1:8080" };
		expect(select(request)).toEqual({
			via: {
				value: "rest-api",
				source: { kind: "default", key: "via:target-url" },
			},
			fallback: false,
		});
		expect(select(request, { nativeOnly: true })).toMatchObject({
			via: { value: "native-api" },
			fallback: false,
		});
	});

	test("a bare MAC is mac-telnet for execute only", () => {
		const request = { targetInput: "02:00:00:00:00:01" };
		expect(select(request, { macTelnet: true })).toMatchObject({
			via: { value: "mac-telnet" },
			fallback: false,
		});
		expect(select(request)).toMatchObject({
			via: { value: "native-api" },
			fallback: true,
		});
	});

	test("a quickchr target ignores host and port settings", () => {
		expect(
			select(
				{ quickchr: "lab" },
				{ env: { CENTRS_PORT: "443", CENTRS_HOST: "https://192.0.2.1" } },
			),
		).toMatchObject({ via: { value: "native-api" }, fallback: true });
	});
});

describe("resolveTransport", () => {
	async function resolve(
		request: TransportRequest,
		options: {
			comment?: string;
			timeoutMs?: number;
			env?: Record<string, string | undefined>;
			config?: Record<string, string | undefined>;
		} = {},
	) {
		const env = { ...HERMETIC_ENV, ...options.env };
		const { config } = options;
		const target = request.targetInput ?? TARGET;
		const cdb =
			options.comment === undefined
				? undefined
				: await cdbResolution(options.comment, target);
		const selection = selectTransport({ request, env, config, cdb });
		return resolveTransport({
			selection: selection as Parameters<
				typeof resolveTransport
			>[0]["selection"],
			request,
			env,
			config,
			cdb,
			timeoutMs: options.timeoutMs ?? 10_000,
		});
	}
	const fallbackUrl = (resolved: Omit<TransportResolved, "timeoutMs">) =>
		resolved.transport?.fallback?.target.baseUrl;

	test("an alias decides the scheme, the port and native TLS (#131)", async () => {
		const at = async (
			via: string,
			port?: number,
			comment?: string,
			targetInput = "192.0.2.1",
		) => {
			const { target } = await resolve({ targetInput, via, port }, { comment });
			return [target.baseUrl, target.port, target.tls ?? false];
		};
		const url = "http://192.0.2.1";
		const secure = "https://192.0.2.1";
		expect((await at("http"))[1]).toBe(80);
		expect((await at("https"))[1]).toBe(443);
		expect((await at("https"))[0]).toStartWith(secure);
		expect((await at("www-ssl", 8443))[0]).toStartWith(`${secure}:8443`);
		expect((await at("www", 8080))[0]).toStartWith(`${url}:8080`);
		expect((await at("api")).slice(1)).toEqual([8728, false]);
		expect((await at("api", 8729)).slice(1)).toEqual([8729, true]);
		expect((await at("api-ssl")).slice(1)).toEqual([8729, true]);
		expect((await at("api-ssl", 9000)).slice(1)).toEqual([9000, true]);

		// Each picks its own service's port, never the other variant's.
		const ports = "www-port=81 www-ssl-port=444 api-port=82 api-ssl-port=445";
		expect((await at("http", undefined, ports))[1]).toBe(81);
		expect((await at("https", undefined, ports))[1]).toBe(444);
		expect((await at("api-ssl", undefined, ports)).slice(1)).toEqual([
			445,
			true,
		]);
		expect((await at("https", undefined, "www-port=81"))[1]).toBe(443);
	});

	test("an alias that contradicts the target's scheme is an error (#131)", async () => {
		for (const [via, targetInput] of [
			["https", "http://192.0.2.1"],
			["http", "https://192.0.2.1"],
			["api-ssl", "http://192.0.2.1"],
		] as const) {
			await expect(resolve({ targetInput, via })).rejects.toMatchObject({
				code: "usage/conflicting-flags",
			});
		}
		// `via=rest-api` would keep the record's TLS, so it is not the advice.
		await expect(
			resolve({ targetInput: "http://192.0.2.1" }, { comment: "via=https" }),
		).rejects.toMatchObject({
			code: "usage/conflicting-flags",
			remediation: expect.stringContaining("use `via=http`"),
		});
		const same = await resolve({
			targetInput: "https://192.0.2.1",
			via: "https",
		});
		expect(same.target.baseUrl).toStartWith("https://");
	});

	describe("per-service ports from the environment and centrs.env (#620)", () => {
		const url = async (options: Parameters<typeof resolve>[1]) => {
			const resolved = await resolve({ targetInput: TARGET }, options);
			return [resolved.target.baseUrl, fallbackUrl(resolved)];
		};

		test("each transport gets its own port, and CENTRS_PORT in that tier is ignored", async () => {
			const ports = {
				CENTRS_API_PORT: "18728",
				CENTRS_WWW_PORT: "7080",
				CENTRS_PORT: "9000",
			};
			for (const tier of [{ env: ports }, { config: ports }]) {
				expect(await url(tier)).toEqual([
					`api://${TARGET}:18728`,
					`http://${TARGET}:7080/rest`,
				]);
			}
			// A generic port outranked for selection reaches neither transport.
			const env = { CENTRS_API_PORT: "18728", CENTRS_PORT: "9000" };
			expect(await url({ env })).toEqual([
				`api://${TARGET}:18728`,
				`http://${TARGET}:80/rest`,
			]);
		});

		test("naming only an HTTPS port stays on HTTPS, in every tier", async () => {
			const only = { CENTRS_WWW_SSL_PORT: "7443" };
			const https = [`https://${TARGET}:7443/rest`, undefined];
			expect(await url({ env: only })).toEqual(https);
			expect(await url({ config: only })).toEqual(https);
			// The record speaks for this router, so centrs.env does not override it.
			expect((await url({ config: only, comment: "api-port=18728" }))[0]).toBe(
				`api://${TARGET}:18728`,
			);
		});

		test("an HTTPS-only record never sends its login in plaintext", async () => {
			const comment = "www-ssl-port=7443";
			for (const ports of [
				{ CENTRS_API_PORT: "18728" },
				{ CENTRS_WWW_PORT: "7080" },
				{ CENTRS_API_PORT: "18728", CENTRS_PORT: "9000" },
			]) {
				for (const tier of [{ env: ports }, { config: ports }]) {
					expect(await url({ ...tier, comment })).toEqual([
						`https://${TARGET}:7443/rest`,
						undefined,
					]);
				}
			}
		});

		test("a record's own port= still picks the transport", async () => {
			const env = { CENTRS_API_PORT: "18728" };
			expect(await url({ env, comment: "port=443" })).toEqual([
				`https://${TARGET}:443/rest`,
				undefined,
			]);
			const resolved = await resolve(
				{ targetInput: TARGET },
				{ env, comment: "port=9001" },
			);
			expect(resolved.target.port).toBe(18728);
			expect(resolved.transport?.unknownPort).toBeUndefined();
		});

		test("a record with port=443 is never moved to a plain HTTP port", async () => {
			for (const tier of ["env", "config"] as const) {
				expect(
					await url({
						[tier]: { CENTRS_WWW_PORT: "8080" },
						comment: "port=443",
					}),
				).toEqual([`https://${TARGET}:443/rest`, undefined]);
			}
		});

		test("a port typed in the call picks both the transport and the port", async () => {
			const env = { CENTRS_API_SSL_PORT: "9876", CENTRS_WWW_SSL_PORT: "7443" };
			for (const [port, expected] of [
				[80, `http://${TARGET}:80/rest`],
				[443, `https://${TARGET}:443/rest`],
				[8728, `api://${TARGET}:8728`],
			] as const) {
				const { target } = await resolve(
					{ targetInput: TARGET, host: `${TARGET}:${port}` },
					{ env },
				);
				expect(target.baseUrl).toBe(expected);
			}
		});

		test("turning the fallback off keeps the same first endpoint", async () => {
			const env = {
				...HERMETIC_ENV,
				CENTRS_WWW_PORT: "8080",
				CENTRS_PORT: "80",
			};
			for (const options of [{}, { fallback: false }] as const) {
				const { target } = await resolveExecuteRequest(
					{ targetInput: TARGET, command: "/system/identity/print" },
					env,
					options,
				);
				expect(target.baseUrl).toBe(`api://${TARGET}:8728`);
			}
		});

		test("the caller's port outranks a configured service port", async () => {
			const config = { CENTRS_WWW_SSL_PORT: "7443" };
			const resolved = await resolve(
				{ targetInput: TARGET, port: 8728 },
				{ config },
			);
			expect(resolved.target.baseUrl).toBe(`api://${TARGET}:8728`);
		});
	});

	for (const source of ["env", "config"] as const) {
		test(`${source} HTTPS alone bypasses plaintext native login`, async () => {
			const resolved = await resolve(
				{ targetInput: "192.0.2.1" },
				{
					[source]: { CENTRS_WWW_SSL_PORT: "9443" },
				},
			);
			expect(resolved.target.baseUrl).toBe("https://192.0.2.1:9443/rest");
			expect(fallbackUrl(resolved)).toBeUndefined();
		});

		test(`${source} API TLS ignores a plaintext REST port on fallback`, async () => {
			const resolved = await resolve(
				{ targetInput: "192.0.2.1" },
				{
					[source]: { CENTRS_API_SSL_PORT: "9729", CENTRS_WWW_PORT: "9080" },
				},
			);
			expect(resolved.target.baseUrl).toBe("api-ssl://192.0.2.1:9729");
			expect(fallbackUrl(resolved)).toBe("https://192.0.2.1:443/rest");
		});

		test(`${source} service ports outrank the generic port on both routes`, async () => {
			const resolved = await resolve(
				{ targetInput: "192.0.2.1" },
				{
					[source]: {
						CENTRS_PORT: "80",
						CENTRS_API_SSL_PORT: "9729",
						CENTRS_WWW_SSL_PORT: "9443",
					},
				},
			);
			expect(resolved.target.baseUrl).toBe("api-ssl://192.0.2.1:9729");
			expect(fallbackUrl(resolved)).toBe("https://192.0.2.1:9443/rest");
		});
	}

	test("each transport gets its own endpoint on the same host", async () => {
		const plain = await resolve({ targetInput: "192.0.2.1" });
		expect(plain.target.baseUrl).toBe("api://192.0.2.1:8728");
		expect(fallbackUrl(plain)).toBe("http://192.0.2.1:80/rest");

		const saved = await resolve(
			{ targetInput: "192.0.2.1" },
			{ comment: "port=1234 api-port=9728 www-port=9080" },
		);
		expect(saved.target.baseUrl).toBe("api://192.0.2.1:9728");
		expect(fallbackUrl(saved)).toBe("http://192.0.2.1:9080/rest");
	});

	test("a TLS native endpoint only falls back to REST over TLS", async () => {
		const both = await resolve(
			{ targetInput: "192.0.2.1" },
			{ comment: "api-ssl-port=9729 www-port=9080 www-ssl-port=9443" },
		);
		expect(both.target.baseUrl).toBe("api-ssl://192.0.2.1:9729");
		expect(fallbackUrl(both)).toBe("https://192.0.2.1:9443/rest");

		const plainOnly = await resolve(
			{ targetInput: "192.0.2.1" },
			{ comment: "api-ssl-port=9729 www-port=9080" },
		);
		expect(fallbackUrl(plainOnly)).toBe("https://192.0.2.1:443/rest");
	});

	test("a plaintext native endpoint may fall back to REST over TLS", async () => {
		const resolved = await resolve(
			{ targetInput: "192.0.2.1" },
			{ comment: "api-port=9728 www-ssl-port=9443" },
		);
		expect(resolved.target.tls).toBe(false);
		expect(fallbackUrl(resolved)).toBe("https://192.0.2.1:9443/rest");
	});

	test("a WinBox port in the record's target never becomes the REST port", async () => {
		const resolved = await resolve(
			{ targetInput: "192.0.2.1:8291" },
			{ comment: "" },
		);
		expect(resolved.target.port).toBe(8728);
		expect(fallbackUrl(resolved)).toBe("http://192.0.2.1:80/rest");
	});

	test("port 443 without a scheme is https, 80 is http", async () => {
		for (const [targetInput, url] of [
			["192.0.2.1:443", "https://192.0.2.1:443/rest"],
			["192.0.2.1:80", "http://192.0.2.1:80/rest"],
		] as const) {
			const resolved = await resolve({ targetInput });
			expect(resolved.target.baseUrl).toBe(url);
			expect(resolved.transport).toBeUndefined();
		}
	});

	test("a timeout over the REST ceiling removes the fallback", async () => {
		const resolved = await resolve(
			{ targetInput: "192.0.2.1" },
			{ timeoutMs: 60_001 },
		);
		expect(resolved.transport).toMatchObject({
			skipped: { reason: "timeout" },
		});
		expect(resolved.transport?.fallback).toBeUndefined();
	});
});

describe("quickchr endpoints", () => {
	const available = (port: number, tls = false) => ({
		available: true as const,
		host: TARGET,
		port,
		transport: "tcp" as const,
		tls,
		auth: { username: "admin", password: "" },
	});
	const gone = {
		available: false as const,
		unavailableReason: "port not forwarded",
	};
	const machine = (services: QuickchrResolution["services"]) => ({
		name: "lab",
		services,
		descriptorVersion: 1,
		routerOsVersion: "7.25.3",
		arch: "x86_64",
	});
	const resolve = (
		services: QuickchrResolution["services"],
		{ via, timeoutMs = 10_000 }: { via?: string; timeoutMs?: number } = {},
	) => {
		const request = { quickchr: "lab", via };
		return resolveTransport({
			selection: selectTransport({
				request,
				env: HERMETIC_ENV,
			}) as Parameters<typeof resolveTransport>[0]["selection"],
			request,
			env: HERMETIC_ENV,
			quickchr: machine(services),
			timeoutMs,
		});
	};

	test("both endpoints come from the descriptor", () => {
		const resolved = resolve({
			"native-api": available(9201),
			"rest-api": available(9200),
		});
		expect(resolved.target.port).toBe(9201);
		expect(resolved.transport?.fallback?.target.port).toBe(9200);
	});

	test("an alias rejects an endpoint of the other kind (#131)", () => {
		const services = {
			"native-api": available(9201, true),
			"rest-api": available(9200),
		};
		expect(resolve(services, { via: "api-ssl" }).target.port).toBe(9201);
		expect(resolve(services, { via: "http" }).target.port).toBe(9200);
		expect(() => resolve(services, { via: "https" })).toThrow(
			expect.objectContaining({
				code: "quickchr/unsupported-via",
				remediation: expect.stringContaining(
					"`--via http` / `--via native-api`",
				),
			}),
		);
		expect(() =>
			resolve({ "native-api": available(9201) }, { via: "api-ssl" }),
		).toThrow(
			expect.objectContaining({
				remediation: expect.stringContaining("`--via api`"),
			}),
		);
	});

	test("an unavailable native endpoint uses REST from the start, with a reason", () => {
		for (const services of [
			{ "native-api": gone, "rest-api": available(9200) },
			{ "rest-api": available(9200) },
		]) {
			const resolved = resolve(services);
			expect(resolved.via).toEqual({
				value: "rest-api",
				source: { kind: "default", key: "via:fallback" },
			});
			expect(resolved.target.port).toBe(9200);
			expect(resolved.warnings[0]).toMatchObject({
				code: "transport/fallback",
				context: { reason: "endpoint-unavailable", from: "native-api" },
			});
		}
	});

	test("a pinned via does not use the other endpoint", () => {
		expect(() =>
			resolve(
				{ "native-api": gone, "rest-api": available(9200) },
				{ via: "native-api" },
			),
		).toThrow(
			expect.objectContaining({ code: "quickchr/unsupported-via" }) as never,
		);
	});

	test("no usable endpoint reports both attempts", () => {
		try {
			resolve({ "native-api": gone, "rest-api": gone });
			throw new Error("expected a refusal");
		} catch (error) {
			expect(error).toMatchObject({
				code: "quickchr/unsupported-via",
				context: {
					via: "native-api",
					attempts: [{ via: "native-api" }, { via: "rest-api" }],
				},
			});
		}
	});

	test("a TLS native endpoint is not replaced by a plaintext REST one", () => {
		const resolved = resolve({
			"native-api": available(9202, true),
			"rest-api": available(9200),
		});
		expect(resolved.transport).toMatchObject({
			skipped: { reason: "plaintext" },
		});
	});

	test("an unavailable native endpoint cannot use REST past its timeout ceiling", () => {
		expect(() =>
			resolve(
				{ "native-api": gone, "rest-api": available(9200) },
				{ timeoutMs: 90_000 },
			),
		).toThrow(
			expect.objectContaining({
				code: "quickchr/unsupported-via",
				remediation: expect.stringContaining("--timeout"),
			}) as never,
		);
	});
});

describe("falling back to rest-api", () => {
	for (const [behavior, reason] of [
		["refused", "connection-refused"],
		["close", "connection-closed"],
		["close-on-login", "connection-closed"],
	] as const) {
		test(`a read and a write reach REST when native is ${behavior}`, async () => {
			const { rest, env } = await router(behavior);
			for (const envelope of [
				await retrieveEnvelope(READ, env),
				await executeEnvelope(ADD, env),
				await apiEnvelope({ targetInput: TARGET, endpoint: "ip/address" }, env),
			]) {
				expect(envelope.ok).toBe(true);
				expect(envelope.meta.via).toBe("rest-api");
				expect(envelope.meta.settings.via).toEqual({
					kind: "default",
					key: "via:fallback",
				});
				expect(envelope.meta.target.port).toBe(rest.port);
				expect(envelope.warnings).toHaveLength(1);
				expect(envelope.warnings[0]).toMatchObject({
					code: "transport/fallback",
					context: { from: "native-api", to: "rest-api", reason },
				});
			}
			expect(rest.writes).toBe(1);
			// Same login on both.
			expect(new Set(rest.authorization)).toEqual(
				new Set([`Basic ${btoa("admin:secret")}`]),
			);
		});
	}

	test("a write without validation is sent once, on REST only", async () => {
		const { native, rest, env } = await router("close-on-login");
		const envelope = await executeEnvelope({ ...ADD, validate: false }, env);
		expect(envelope.ok).toBe(true);
		expect(native.commands).toEqual([]);
		expect(rest.requests).toBe(1);
		expect(rest.writes).toBe(1);
	});

	test("a dry run falls back too", async () => {
		const { rest, env } = await router("close");
		const envelope = await validateExecuteEnvelope(ADD, env);
		expect(envelope).toMatchObject({ ok: true, meta: { via: "rest-api" } });
		expect(codes(envelope.warnings)).toEqual(["transport/fallback"]);
		expect(rest.writes).toBe(0);
	});

	test("a stalled TLS handshake is given 3 s, then REST over TLS", async () => {
		const native = track(fakeNative("silent"));
		const plain = track(fakeRest());
		const secure = closedPort();
		const env = await cdbEnv([
			{
				target: TARGET,
				comment: `api-ssl-port=${native.port} www-port=${plain.port} www-ssl-port=${secure}`,
			},
		]);
		const started = performance.now();
		const envelope = await retrieveEnvelope({ ...READ, timeout: "30s" }, env);
		const elapsed = performance.now() - started;
		expect(elapsed).toBeGreaterThan(2_900);
		expect(elapsed).toBeLessThan(5_000);
		expect(envelope).toMatchObject({
			ok: false,
			error: {
				code: "transport/timeout",
				context: {
					attempts: [
						{ via: "native-api", reason: "connect-timeout" },
						{ endpoint: `https://${TARGET}:${secure}/rest` },
					],
				},
			},
		});
		expect(plain.requests).toBe(0);
	}, 15_000);
});

describe("staying on native-api", () => {
	test("one login serves validation and the command", async () => {
		const { native, rest, env } = await router("ok");
		const envelope = await executeEnvelope(ADD, env);
		expect(envelope).toMatchObject({
			ok: true,
			warnings: [],
			meta: {
				via: "native-api",
				settings: { via: { kind: "default", key: "via" } },
			},
		});
		expect(native.connections).toBe(1);
		expect(native.logins).toBe(1);
		expect(
			native.commands.filter((words) => words[0] === "/ip/address/add"),
		).toHaveLength(1);
		expect(rest.requests).toBe(0);
	});

	for (const [name, behavior, code] of [
		[
			"a wrong password",
			{ trap: "invalid user name or password (6)" },
			"transport/auth-failed",
		],
		[
			"no api policy",
			{ trap: "std failure: not allowed (9)" },
			"transport/auth-failed",
		],
		[
			"a login burst",
			{ trap: "too many concurrent logins (6)" },
			"transport/auth-failed",
		],
		["part of a reply", "partial-reply", "transport/connection-closed"],
		["a drop after login", "close-on-command", "transport/connection-closed"],
	] as const) {
		test(`${name} is final`, async () => {
			const { rest, env } = await router(behavior);
			for (const envelope of [
				await retrieveEnvelope(READ, env),
				await executeEnvelope({ ...ADD, validate: false }, env),
			]) {
				expect(envelope).toMatchObject({
					ok: false,
					error: { code },
					meta: { via: "native-api" },
				});
				expect(codes(envelope.warnings)).not.toContain("transport/fallback");
			}
			expect(rest.requests).toBe(0);
		});
	}

	test("a login with no reply times out at --timeout, not at 3 s", async () => {
		const { rest, env } = await router("silent");
		const envelope = await retrieveEnvelope({ ...READ, timeout: "400ms" }, env);
		expect(envelope).toMatchObject({
			ok: false,
			error: { code: "transport/timeout", context: { phase: "login" } },
		});
		if (envelope.ok) throw new Error("expected a timeout");
		expect(envelope.error.summary).toContain("did not answer the login");
		expect(envelope.error.remediation).toContain("--via rest-api");
		expect(rest.requests).toBe(0);
	});

	test("a missing api policy points at --via rest-api and its own condition", async () => {
		const { env } = await router({ trap: "std failure: not allowed (9)" });
		const envelope = await retrieveEnvelope(READ, env);
		if (envelope.ok) throw new Error("expected a refusal");
		expect(envelope.error.remediation).toContain("--via rest-api");
		expect(envelope.error.remediation).toContain("7.26");
	});

	test("a pin from each tier never reaches REST", async () => {
		const plain = await router("close");
		const pinned = await router("close", {}, "via=native-api");
		for (const [rest, envelope] of [
			[
				plain.rest,
				await retrieveEnvelope({ ...READ, via: "native-api" }, plain.env),
			],
			[
				plain.rest,
				await retrieveEnvelope(READ, {
					...plain.env,
					CENTRS_VIA: "native-api",
				}),
			],
			[pinned.rest, await retrieveEnvelope(READ, pinned.env)],
		] as const) {
			expect(envelope).toMatchObject({
				ok: false,
				error: { code: "transport/connection-closed" },
				warnings: [],
			});
			expect(rest.requests).toBe(0);
		}
	});

	test("an aborted connect does not turn into a REST request", async () => {
		const { rest, env } = await router("silent");
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 100);
		const envelope = await retrieveWait({ ...READ, wait: "10s" }, env, {
			signal: abort.signal,
		});
		expect(envelope).toMatchObject({
			ok: false,
			error: { code: "wait/interrupted" },
		});
		expect(rest.requests).toBe(0);
	});

	test("closing the adapter while it connects ends the connect", async () => {
		const { rest, env } = await router("silent");
		const resolved = await resolveExecuteRequest(ADD, env);
		const adapter = openTransport(resolved);
		const read = adapter.list("/ip/address", {});
		read.catch(() => {});
		await Bun.sleep(50);
		await adapter.close();
		await expect(read).rejects.toMatchObject({
			code: "transport/connection-closed",
		});
		expect(resolved.via.value).toBe("native-api");
		expect(rest.requests).toBe(0);
	});
});

describe("a given port", () => {
	test("an unknown port that is not native-api suggests --via rest-api", async () => {
		const www = track(droppingPort());
		for (const envelope of [
			await retrieveEnvelope({ ...READ, port: www.port }, HERMETIC_ENV),
			await executeEnvelope(
				{ ...ADD, targetInput: `${TARGET}:${www.port}` },
				HERMETIC_ENV,
			),
			await retrieveEnvelope(READ, {
				...HERMETIC_ENV,
				CENTRS_PORT: String(closedPort()),
			}),
		]) {
			if (envelope.ok) throw new Error("expected a failure");
			expect(envelope.error.code).toStartWith("transport/connection-");
			expect(envelope.error.remediation).toContain("--via rest-api");
			expect(envelope.warnings).toEqual([]);
		}
	});

	test("a login refusal on that port keeps its own advice", async () => {
		const native = track(
			fakeNative({ trap: "invalid user name or password (6)" }),
		);
		const envelope = await retrieveEnvelope(
			{ ...READ, port: native.port },
			HERMETIC_ENV,
		);
		if (envelope.ok) throw new Error("expected a refusal");
		expect(envelope.error.remediation).not.toContain("rest-api");
	});
});

describe("when rest-api fails too", () => {
	test("the native error leads and both attempts are listed", async () => {
		const native = closedPort();
		const rest = closedPort();
		const env = await cdbEnv([
			{ target: TARGET, comment: `api-port=${native} www-port=${rest}` },
		]);
		const envelope = await executeEnvelope(ADD, env);
		expect(envelope).toMatchObject({
			ok: false,
			error: {
				code: "transport/connection-refused",
				context: {
					attempts: [
						{
							via: "native-api",
							endpoint: `api://${TARGET}:${native}`,
							code: "transport/connection-refused",
							reason: "connection-refused",
						},
						{ via: "rest-api", endpoint: `http://${TARGET}:${rest}/rest` },
					],
				},
			},
		});
		expect(codes(envelope.warnings)).toEqual(["transport/fallback"]);
	});

	test("an answer from REST is reported as it is, with the hop", async () => {
		for (const [status, code] of [
			[500, "transport/connection-closed"],
			[404, "routeros/no-such-item"],
		] as const) {
			const { env } = await router("close", { status });
			const envelope = await retrieveEnvelope(
				{ ...READ, validate: false },
				env,
			);
			expect(envelope).toMatchObject({
				ok: false,
				error: { code, context: { via: "rest-api", status } },
				meta: { via: "rest-api" },
			});
			expect(codes(envelope.warnings)).toEqual(["transport/fallback"]);
		}
	});

	test("a write REST may have run still has an unknown outcome", async () => {
		const native = closedPort();
		const www = track(droppingPort());
		const env = await cdbEnv([
			{ target: TARGET, comment: `api-port=${native} www-port=${www.port}` },
		]);
		const envelope = await executeEnvelope({ ...ADD, validate: false }, env);
		expect(envelope).toMatchObject({
			ok: false,
			error: { code: "transport/connection-refused" },
		});
		expect(codes(envelope.warnings)).toEqual([
			"transport/fallback",
			"transport/write-outcome-unknown",
		]);
	});

	test("live explain keeps the warning when REST refuses the login", async () => {
		const { env } = await router("close", { status: 401 });
		const envelope = await explainLiveEnvelope(
			{ input: "/ip/address/print", targetInput: TARGET },
			{},
			env,
		);
		expect(envelope).toMatchObject({ ok: false, meta: { via: "rest-api" } });
		expect(codes(envelope.warnings)).toContain("transport/fallback");
	});

	test("a skipped fallback says why", async () => {
		const { rest, env } = await router("close");
		const envelope = await retrieveEnvelope({ ...READ, timeout: "90s" }, env);
		expect(envelope).toMatchObject({
			ok: false,
			error: { code: "transport/connection-closed" },
			warnings: [
				{ code: "transport/fallback-skipped", context: { reason: "timeout" } },
			],
		});
		expect(rest.requests).toBe(0);
	});
});

describe("centrs.env never redirects a named target", () => {
	test("a record's login goes to the record's router only", async () => {
		const { native, env } = await router("ok", {}, "identity=lab");
		const other = track(fakeRest());
		const config = await withConfig(env, {
			CENTRS_HOST: "localhost",
			CENTRS_PORT: String(other.port),
			CENTRS_VIA: "rest-api",
		});
		const pinned = { via: "native-api" };
		for (const envelope of [
			await handleRetrieve(
				{ target: "lab", path: READ.path, ...pinned },
				resolveMcpConfig({ env: config }),
			),
			await retrieveEnvelope(
				{ ...READ, targetInput: "lab", ...pinned },
				config,
			),
			await executeEnvelope({ ...ADD, targetInput: "lab", ...pinned }, config),
			await apiEnvelope(
				{ targetInput: "lab", endpoint: "ip/address", ...pinned },
				config,
			),
		])
			expect(envelope).toMatchObject({
				ok: true,
				meta: { target: { host: TARGET, port: native.port } },
			});
		expect(other.requests).toBe(0);
	});

	test("nor a typed address; it still serves a call that names none", () => {
		const config = { CENTRS_HOST: "192.0.2.99" };
		const host = (targetInput?: string) =>
			resolveTarget(
				{ targetInput },
				HERMETIC_ENV,
				"native-api",
				undefined,
				config,
			).host;
		expect(host("192.0.2.1")).toBe("192.0.2.1");
		expect(host()).toBe("192.0.2.99");
	});
});

describe("retries and streams", () => {
	test("--wait stays on REST once it began to answer", async () => {
		const { native, env } = await router("close", { stall: true });
		setTimeout(() => {
			native.behavior = "ok";
		}, 100);
		const envelope = await retrieveWait(
			{ ...READ, wait: "900ms", sample: "50ms", timeout: "200ms" },
			env,
		);
		expect(envelope).toMatchObject({ ok: false, meta: { via: "rest-api" } });
		expect(codes(envelope.warnings)).toEqual(["transport/fallback"]);
		expect(native.connections).toBe(1);
	});

	test("--wait starts over from native-api until one transport answers", async () => {
		const { native, rest, env } = await router("close");
		rest.stop();
		setTimeout(() => {
			native.behavior = "ok";
		}, 150);
		const envelope = await retrieveWait(
			{ ...READ, wait: "10s", sample: "100ms" },
			env,
		);
		expect(envelope).toMatchObject({
			ok: true,
			warnings: [],
			meta: { via: "native-api" },
		});
	});

	test("--wait stays on REST once REST answered", async () => {
		const { native, env } = await router("close");
		const envelope = await retrieveWait(
			{
				...READ,
				wait: "600ms",
				sample: "100ms",
				until: ["address=never"],
			},
			env,
		);
		expect(envelope).toMatchObject({ meta: { via: "rest-api" } });
		expect(codes(envelope.warnings)).toEqual(["transport/fallback"]);
		expect(native.connections).toBe(1);
	});

	test("--sample reports the switch on its first line and keeps the transport", async () => {
		const { native, env } = await router("close");
		const lines = [];
		for await (const line of retrieveSample(
			{ ...READ, sample: "20ms", count: 3 },
			env,
		))
			lines.push(line);
		expect(codes(lines[0]?.warnings ?? [])).toEqual(["transport/fallback"]);
		expect(lines[0]?.meta).toMatchObject({ via: "rest-api" });
		expect(codes(lines.at(-1)?.warnings ?? [])).toEqual(["transport/fallback"]);
		expect(native.connections).toBe(1);
	});

	test("--sample without validation still names the transport it reads over", async () => {
		const { native, rest, env } = await router("close");
		const sample = async (behavior: NativeBehavior) => {
			native.behavior = behavior;
			const lines = [];
			for await (const line of retrieveSample(
				{ ...READ, sample: "20ms", count: 2, validate: false },
				env,
			))
				lines.push(line);
			return lines;
		};
		const switched = await sample("close");
		expect(switched).toHaveLength(4);
		expect(switched[0]).toMatchObject({ ok: true, meta: { via: "rest-api" } });
		expect(codes(switched[0]?.warnings ?? [])).toEqual(["transport/fallback"]);
		expect(native.connections).toBe(1);

		// A final failure is still the first read's: `started`, then the summary.
		const requests = rest.requests;
		const refused = await sample({ trap: "invalid user name or password (6)" });
		expect(refused).toHaveLength(2);
		expect(refused[0]).toMatchObject({ ok: true, meta: { via: "native-api" } });
		expect(refused[1]).toMatchObject({
			ok: false,
			error: { code: "transport/auth-failed" },
		});
		expect(native.connections).toBe(2);
		expect(rest.requests).toBe(requests);
	});
});

describe("fan-out", () => {
	const lab = {
		positionals: [],
		groups: ["lab"],
		all: false,
		default: false,
		where: [],
	};

	async function pair() {
		const up = track(fakeNative("ok"));
		const down = track(fakeNative("close"));
		const rest = track(fakeRest());
		const env = await cdbEnv([
			{
				target: TARGET,
				comment: `identity=up api-port=${up.port} www-port=${rest.port}`,
			},
			{
				target: "localhost",
				comment: `identity=down api-port=${down.port} www-port=${rest.port}`,
			},
		]);
		return { up, down, rest, env };
	}

	test("one target's switch leaves the others alone", async () => {
		const { up, rest, env } = await pair();
		const envelope = await executeFanout(ADD_ALL, lab, env);
		expect(envelope.data.summary).toEqual({ total: 2, ok: 2, failed: 0 });
		expect(envelope.meta.via).toBeNull();
		const [first, second] = envelope.data.targets;
		expect(first).toMatchObject({ warnings: [], meta: { via: "native-api" } });
		expect(second?.meta.via).toBe("rest-api");
		expect(second?.meta.settings.via).toEqual({
			kind: "default",
			key: "via:fallback",
		});
		expect(codes(second?.warnings ?? [])).toEqual(["transport/fallback"]);
		expect(
			up.commands.filter((words) => words[0] === "/ip/address/add"),
		).toHaveLength(1);
		expect(rest.writes).toBe(1);
		expect(renderExecuteFanoutEnvelope(envelope, "text")).toContain(
			"warning [transport/fallback]",
		);
	});

	test("a configured REST default does not cap members that override it", async () => {
		const { env } = await pair();
		const read = { path: READ.path, timeout: "90s" };
		const configured = await withConfig(env, { CENTRS_PORT: "443" });
		const envelope = await retrieveGroup({ ...read, group: "lab" }, configured);
		expect(envelope).toMatchObject({ data: { summary: { total: 2, ok: 1 } } });
		// A pin no member can override is still refused up front.
		await expect(
			retrieveGroup({ ...read, group: "lab", via: "rest-api" }, configured),
		).rejects.toMatchObject({ code: "usage/timeout-out-of-range" });
	});

	test("a target whose settings are invalid fails alone", async () => {
		const rest = track(fakeRest());
		const env = await withConfig(
			await cdbEnv([
				{ target: TARGET, comment: `via=rest-api www-port=${rest.port}` },
				{ target: "localhost", comment: "" },
			]),
			{ CENTRS_PORT: "bogus" },
		);
		for (const envelope of [
			await apiFanout({ endpoint: "ip/address" }, lab, env),
			await executeFanout({ command: "/ip/address/print" }, lab, env),
			await retrieveGroup({ path: READ.path, group: "lab" }, env),
		]) {
			expect(envelope.data.summary).toEqual({ total: 2, ok: 1, failed: 1 });
			expect(envelope.data.targets[1]).toMatchObject({
				ok: false,
				error: { code: "settings/invalid-integer" },
			});
		}
		// From the environment no target can override it, so none runs.
		const requests = rest.requests;
		const everywhere = { ...env, CENTRS_PORT: "bogus" };
		const envelope = await executeFanout(ADD_ALL, lab, everywhere);
		expect(envelope.data.summary).toEqual({ total: 2, ok: 0, failed: 2 });
		await expect(
			resolveExecuteRequest({ ...ADD, targetInput: "192.0.2.1" }, everywhere),
		).rejects.toMatchObject({ code: "settings/invalid-integer" });
		expect(rest.requests).toBe(requests);
	});

	test("the default worker count follows the selected transports", async () => {
		const members = async (...comments: string[]) =>
			Promise.all(
				comments.map(async (comment, recordIndex) => {
					const resolution = await cdbResolution(comment);
					if (!resolution) throw new Error("no record");
					return { kind: "cdb" as const, recordIndex, resolution };
				}),
			);
		const pick = async (via: string | undefined, ...comments: string[]) =>
			fanoutTransport({
				request: { via },
				env: HERMETIC_ENV,
				members: await members(...comments),
			});
		expect(await pick(undefined, "", "")).toBe("native-api");
		expect(await pick(undefined, "via=rest-api", "")).toBe("native-api");
		expect(await pick(undefined, "via=rest-api", "port=443")).toBe("rest-api");
		expect(await pick("rest-api", "", "via=native-api")).toBe("rest-api");

		const { env } = await pair();
		const envelope = await apiFanout({ endpoint: "ip/address" }, lab, env);
		expect(envelope.meta.operation?.concurrency).toBe(4);
	});
});

const ADD_ALL = { command: ADD.command, yes: true };

describe("nativeConnectFailure", () => {
	async function failure(
		options: Partial<Parameters<typeof connectNativeApi>[0]>,
	): Promise<unknown> {
		try {
			await connectNativeApi({
				host: TARGET,
				username: "admin",
				password: "",
				timeoutMs: 2_000,
				...options,
			});
		} catch (error) {
			return error;
		}
		throw new Error("expected a failure");
	}

	test("a refused connection by name counts like one by address", async () => {
		const port = closedPort();
		for (const host of [TARGET, "localhost"]) {
			expect(nativeConnectFailure(await failure({ host, port }))).toBe(
				"connection-refused",
			);
		}
	});

	test("an unresolvable name is not a connect failure", async () => {
		const error = await failure({ host: "centrs-test.invalid", port: 1 });
		expect(error).toMatchObject({ code: "transport/dns" });
		expect(nativeConnectFailure(error)).toBeUndefined();
	}, 10_000);

	test("the connect limit covers the TLS handshake and not the login", async () => {
		const { port } = track(fakeNative("silent"));
		const handshake = await failure({ port, tls: true, connectTimeoutMs: 100 });
		expect(handshake).toMatchObject({
			code: "transport/timeout",
			summary: expect.stringContaining("100ms"),
		});
		expect(nativeConnectFailure(handshake)).toBe("connect-timeout");

		const login = await failure({
			port,
			connectTimeoutMs: 100,
			timeoutMs: 400,
		});
		expect(login).toMatchObject({
			code: "transport/timeout",
			summary: expect.stringContaining("400ms"),
		});
		expect(nativeConnectFailure(login)).toBeUndefined();
	});

	test("a TLS client on a plaintext port, and the reverse, say so (#131)", async () => {
		const plaintext = Bun.listen({
			hostname: TARGET,
			port: 0,
			socket: {
				data(socket) {
					socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
				},
			},
		});
		opened.push({ stop: () => plaintext.stop(true) });
		const native = await failure({ port: plaintext.port, tls: true });
		expect(native).toMatchObject({ code: "transport/tls-handshake-failed" });
		expect((native as CentrsError).remediation).not.toContain("--insecure");
		expect(nativeConnectFailure(native)).toBeUndefined();
		const rest = await retrieveEnvelope(
			{ ...READ, via: "https", port: plaintext.port },
			HERMETIC_ENV,
		);
		expect(rest).toMatchObject({
			ok: false,
			error: { code: "transport/tls-handshake-failed" },
			meta: { via: "rest-api" },
		});

		// The alert CHR 7.25.3 sends a plaintext client on `api-ssl`.
		const alert = Bun.listen({
			hostname: TARGET,
			port: 0,
			socket: {
				data(socket) {
					socket.end(new Uint8Array([0x15, 0, 0, 0, 2, 2, 22]));
				},
			},
		});
		opened.push({ stop: () => alert.stop(true) });
		expect(
			await retrieveEnvelope(
				{ ...READ, via: "http", port: alert.port },
				HERMETIC_ENV,
			),
		).toMatchObject({
			error: {
				code: "transport/network",
				remediation: expect.stringContaining("--via https"),
			},
		});
		expect(await failure({ port: alert.port })).toMatchObject({
			code: "transport/connection-closed",
			remediation: expect.stringContaining("--via api-ssl"),
		});
		const dropped = await failure({ port: track(droppingPort()).port });
		expect(dropped).toMatchObject({
			code: "transport/connection-closed",
			remediation: expect.stringContaining("--via api-ssl"),
		});
		expect(nativeConnectFailure(dropped)).toBe("connection-closed");
	});

	test("the system code decides, and only while connecting", () => {
		const network = (code: string) =>
			new CentrsError({
				code: "transport/network",
				summary: "failed",
				cause: Object.assign(new Error(code), { code }),
			});
		for (const [code, reason] of [
			["EHOSTUNREACH", "unreachable"],
			["ENETUNREACH", "unreachable"],
			["EHOSTDOWN", "unreachable"],
			["ETIMEDOUT", "connect-timeout"],
			["ECONNRESET", "connection-closed"],
			["EPIPE", "connection-closed"],
			["EACCES", undefined],
		] as const) {
			expect(classifyConnectFailure(network(code), "connect")).toBe(reason);
			expect(classifyConnectFailure(network(code), "login")).toBeUndefined();
		}
		for (const code of [
			"transport/dns",
			"transport/tls-certificate",
			"transport/auth-failed",
			"routeros/api-protocol",
		] as const) {
			expect(
				classifyConnectFailure(
					new CentrsError({ code, summary: "failed" }),
					"connect",
				),
			).toBeUndefined();
		}
		expect(
			classifyConnectFailure(
				new CentrsError({ code: "transport/timeout", summary: "slow DNS" }),
				"lookup",
			),
		).toBeUndefined();
	});
});
