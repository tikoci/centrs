import { describe, expect, spyOn, test } from "bun:test";
import {
	isRetryableFanoutError,
	NOT_SENT_TRANSPORT_CODES,
} from "../../src/core/fanout.ts";
import { mapRouterOsError } from "../../src/core/routeros-errors.ts";
import { validateRouterOsScript } from "../../src/execute.ts";
import {
	CentrsError,
	type CentrsErrorCode,
	createProtocolAdapter,
	type ProtocolAdapterConfig,
} from "../../src/index.ts";
import { captureNative } from "./parity-harness.ts";

type FetchHandler = (
	url: string,
	init: RequestInit | undefined,
) => Response | Promise<Response>;

function mockFetchSequence(handlers: readonly FetchHandler[]) {
	const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
	const queue = [...handlers];
	const originalFetch = globalThis.fetch;

	globalThis.fetch = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		calls.push({ url, init });
		const handler = queue.shift();
		if (!handler) {
			throw new Error(`Unexpected fetch call for ${url}`);
		}
		return handler(url, init);
	}) as typeof fetch;

	return {
		calls,
		restore() {
			globalThis.fetch = originalFetch;
		},
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function restConfig(
	overrides: Partial<ProtocolAdapterConfig> = {},
): ProtocolAdapterConfig {
	return {
		protocol: "rest-api",
		host: "192.0.2.10",
		port: 80,
		tls: false,
		baseUrl: "http://192.0.2.10:80/rest",
		username: "admin",
		password: "secret",
		timeoutMs: 10_000,
		...overrides,
	};
}

describe("createProtocolAdapter", () => {
	test("builds a REST adapter that advertises its protocol and capabilities", () => {
		const adapter = createProtocolAdapter(restConfig());
		expect(adapter.protocol).toBe("rest-api");
		expect(adapter.capabilities).toEqual({
			retrieve: true,
			execute: true,
			inspect: true,
		});
	});

	test("builds a native-api adapter for the native-api protocol", () => {
		const adapter = createProtocolAdapter(
			restConfig({ protocol: "native-api", port: 8728 }),
		);
		expect(adapter.protocol).toBe("native-api");
		expect(adapter.capabilities.retrieve).toBe(true);
		expect(adapter.capabilities.execute).toBe(true);
	});

	test("builds an ssh execute adapter for the ssh protocol", () => {
		const adapter = createProtocolAdapter(restConfig({ protocol: "ssh" }));
		expect(adapter.protocol).toBe("ssh");
		expect(adapter.capabilities.execute).toBe(true);
		expect(adapter.capabilities.retrieve).toBe(false);
		expect(adapter.capabilities.inspect).toBe(false);
	});

	test("defaults unwired protocols to the REST adapter", () => {
		const adapter = createProtocolAdapter(restConfig({ protocol: "romon" }));
		expect(adapter.protocol).toBe("romon");
		expect(adapter.capabilities.retrieve).toBe(true);
	});
});

describe("RestAdapter retrieve operations", () => {
	test("inspect issues a /console/inspect POST and returns the records", async () => {
		const mock = mockFetchSequence([
			(_url, init) => {
				expect(init?.method).toBe("POST");
				return jsonResponse([{ name: "print", type: "cmd" }]);
			},
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const records = await adapter.inspect("child", "system,resource,print");
			expect(records).toEqual([{ name: "print", type: "cmd" }]);
			expect(mock.calls[0]?.url).toBe(
				"http://192.0.2.10:80/rest/console/inspect",
			);
		} finally {
			mock.restore();
		}
	});

	test("list without projection uses a GET", async () => {
		const mock = mockFetchSequence([
			(_url, init) => {
				expect(init?.method).toBe("GET");
				return jsonResponse([{ ".id": "*1" }]);
			},
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const rows = await adapter.list("/ip/address", {});
			expect(rows).toEqual([{ ".id": "*1" }]);
			expect(mock.calls[0]?.url).toBe("http://192.0.2.10:80/rest/ip/address");
		} finally {
			mock.restore();
		}
	});

	test("list with a proplist uses a /print POST carrying .proplist", async () => {
		const mock = mockFetchSequence([
			(_url, init) => {
				const body = JSON.parse(String(init?.body)) as {
					".proplist"?: unknown;
				};
				expect(body[".proplist"]).toEqual(["name", "type"]);
				return jsonResponse([{ name: "ether1", type: "ether" }]);
			},
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const rows = await adapter.list("/interface", {
				proplist: ["name", "type"],
			});
			expect(rows).toEqual([{ name: "ether1", type: "ether" }]);
			expect(mock.calls[0]?.url).toBe(
				"http://192.0.2.10:80/rest/interface/print",
			);
		} finally {
			mock.restore();
		}
	});

	test("maps a 401 to a structured transport/auth-failed error", async () => {
		const mock = mockFetchSequence([
			() => jsonResponse({ error: 401, message: "Unauthorized" }, 401),
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const error = await adapter
				.getSingleton("/system/identity")
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe("transport/auth-failed");
		} finally {
			mock.restore();
		}
	});

	// Reply shapes captured from CHR 7.25 (RouterOS) and from a Cloudflare
	// Access app in front of a router (doc'd in the edge-auth-failed page).
	const restFailureCases: ReadonlyArray<{
		name: string;
		reply: () => Response;
		code: CentrsErrorCode;
	}> = [
		{
			name: "RouterOS 401 for a wrong password",
			reply: () => jsonResponse({ error: 401, message: "Unauthorized" }, 401),
			code: "transport/auth-failed",
		},
		{
			name: "RouterOS 401 with its Basic challenge (no credentials sent)",
			reply: () =>
				new Response(JSON.stringify({ error: 401, message: "Unauthorized" }), {
					status: 401,
					headers: {
						"Content-Type": "application/json",
						"WWW-Authenticate": "Basic",
					},
				}),
			code: "transport/auth-failed",
		},
		{
			name: "edge 401 with a Bearer challenge",
			reply: () =>
				new Response(JSON.stringify({ error: "invalid_token" }), {
					status: 401,
					headers: {
						"Content-Type": "application/json",
						"WWW-Authenticate":
							'Bearer realm="edge", resource_metadata="https://edge.example/.well-known/x"',
						"cf-ray": "0000000000000000-AAA",
					},
				}),
			code: "transport/edge-auth-failed",
		},
		{
			name: "edge 403 with an HTML page",
			reply: () =>
				new Response("<html><body>Forbidden</body></html>", {
					status: 403,
					headers: { "Content-Type": "text/html", server: "cloudflare" },
				}),
			code: "transport/edge-auth-failed",
		},
		{
			name: "RouterOS 500 for a write without the write policy",
			reply: () =>
				jsonResponse(
					{
						detail: "not enough permissions (9)",
						error: 500,
						message: "Internal Server Error",
					},
					500,
				),
			code: "routeros/permission-denied",
		},
		{
			name: "RouterOS 500 when the group has rest-api but not api",
			reply: () =>
				jsonResponse(
					{
						detail: "std failure: not allowed (9)",
						error: 500,
						message: "Internal Server Error",
					},
					500,
				),
			code: "routeros/permission-denied",
		},
	];

	for (const testCase of restFailureCases) {
		test(`classifies ${testCase.name} as ${testCase.code}`, async () => {
			const mock = mockFetchSequence([testCase.reply]);
			try {
				const adapter = createProtocolAdapter(restConfig());
				const error = await adapter
					.getSingleton("/system/resource")
					.catch((caught: unknown) => caught);
				expect(error).toBeInstanceOf(CentrsError);
				expect((error as CentrsError).code).toBe(testCase.code);
				expect(isRetryableFanoutError(error)).toBe(false);
			} finally {
				mock.restore();
			}
		});
	}

	test("TLS that breaks inside a reply is not a failed handshake (#131)", async () => {
		const body = new ReadableStream({
			pull(controller) {
				controller.error(
					Object.assign(new Error("EPROTO: The TLS handshake failed."), {
						code: "EPROTO",
					}),
				);
			},
		});
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () => new Response(body)) as unknown as typeof fetch,
		);
		try {
			const error = await createProtocolAdapter(restConfig())
				.getSingleton("/system/resource")
				.catch((caught: unknown) => caught);
			expect(error).toMatchObject({
				code: "transport/network",
				context: { status: 200 },
			});
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("edge-auth-failed records which layer refused, without secrets", async () => {
		const edgeCase = restFailureCases.find((c) =>
			c.name.startsWith("edge 401"),
		);
		if (!edgeCase) throw new Error("edge 401 case missing");
		const mock = mockFetchSequence([edgeCase.reply]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const error = (await adapter
				.getSingleton("/system/resource")
				.catch((caught: unknown) => caught)) as CentrsError;
			expect(error.context).toMatchObject({
				status: 401,
				challengeScheme: "Bearer",
				cfRay: "present",
			});
			expect(NOT_SENT_TRANSPORT_CODES).toContain(error.code);
		} finally {
			mock.restore();
		}
	});

	test("maps a 5xx to retryable transport/connection-closed", async () => {
		const mock = mockFetchSequence([
			() => jsonResponse({ detail: "internal error" }, 500),
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const error = await adapter
				.getSingleton("/system/resource")
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe("transport/connection-closed");
		} finally {
			mock.restore();
		}
	});

	test("maps REST detail through the shared RouterOS error mapper", async () => {
		const detail = "unknown parameter foo";
		const mock = mockFetchSequence([() => jsonResponse({ detail }, 400)]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const error = await adapter
				.getSingleton("/ip/address")
				.catch((caught: unknown) => caught);
			const native = mapRouterOsError(detail, { transport: "native-api" });
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe(native.code);
			expect((error as CentrsError).causeData).toBe(detail);
			expect((error as CentrsError).context).toMatchObject({
				detail,
				httpStatus: 400,
				status: 400,
				via: "rest-api",
			});
		} finally {
			mock.restore();
		}
	});

	test("maps REST session-closed detail with the shared RouterOS code", async () => {
		const detail = "Session closed";
		const mock = mockFetchSequence([() => jsonResponse({ detail }, 400)]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const error = await adapter
				.getSingleton("/interface")
				.catch((caught: unknown) => caught);
			const native = mapRouterOsError(detail, { transport: "native-api" });
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe(native.code);
			expect((error as CentrsError).code).toBe("routeros/session-closed");
		} finally {
			mock.restore();
		}
	});

	test("maps REST 404 detail through the shared RouterOS error mapper", async () => {
		const detail = "/ip/nope not found";
		const mock = mockFetchSequence([() => jsonResponse({ detail }, 404)]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const error = await adapter
				.getSingleton("/ip/nope")
				.catch((caught: unknown) => caught);
			const native = mapRouterOsError(detail, { transport: "native-api" });
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe(native.code);
			expect((error as CentrsError).code).toBe("routeros/unknown-path");
		} finally {
			mock.restore();
		}
	});

	// CHR 7.25.1 (#659): REST answers a missing item with a bare 404 and no
	// `detail`, which is the item's absence, not an unknown path.
	test("maps a detail-less REST 404 to routeros/no-such-item", async () => {
		const mock = mockFetchSequence([
			() => jsonResponse({ error: 404, message: "Not Found" }, 404),
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const error = await adapter
				.getSingleton("/ip/address/*FFFF")
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe("routeros/no-such-item");
		} finally {
			mock.restore();
		}
	});
});

describe("RestAdapter execute seam", () => {
	test("structured path-POST posts attributes to /<path>/<command>", async () => {
		const mock = mockFetchSequence([
			(_url, init) => {
				expect(init?.method).toBe("POST");
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				expect(body).toEqual({ address: "192.0.2.1/24", interface: "ether1" });
				return jsonResponse({ ".id": "*5" });
			},
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const result = await adapter.execute({
				path: "/ip/address",
				command: "add",
				attributes: { address: "192.0.2.1/24", interface: "ether1" },
			});
			expect(result.records).toEqual([{ ".id": "*5" }]);
			expect(mock.calls[0]?.url).toBe(
				"http://192.0.2.10:80/rest/ip/address/add",
			);
		} finally {
			mock.restore();
		}
	});

	test("script fallback posts to /rest/execute and surfaces ret", async () => {
		const mock = mockFetchSequence([
			(_url, init) => {
				const body = JSON.parse(String(init?.body)) as { script?: string };
				expect(body.script).toBe(":put 1");
				return jsonResponse({ ret: "1" });
			},
		]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const result = await adapter.execute({
				path: "",
				command: "",
				script: ":put 1",
			});
			expect(result).toEqual({ records: [], ret: "1" });
			expect(mock.calls[0]?.url).toBe("http://192.0.2.10:80/rest/execute");
		} finally {
			mock.restore();
		}
	});
});

// #404, CHR-grounded on 7.23.7 + 7.24.5: RouterOS carries `/file` contents as
// raw bytes in the JSON string (0x80–0xff unescaped, <0x20 as `\u00XX`) and
// stores the UTF-8 encoding of every JSON code point it receives.
describe("RestAdapter binary execute (#404)", () => {
	const bytes = Buffer.from([0xff, 0x80, 0x00, 0x41]);
	const byteString = bytes.toString("latin1");
	/** The device's reply: raw high bytes inside a JSON string, so not UTF-8. */
	const rawReply = () =>
		new Response(
			Buffer.concat([
				Buffer.from('{"ret":"'),
				Buffer.from([0xff, 0x80]),
				Buffer.from('\\u0000A"}'),
			]),
			{ headers: { "Content-Type": "application/json" } },
		);

	test("sends contents as raw body bytes, not UTF-8", async () => {
		const mock = mockFetchSequence([() => jsonResponse({})]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			await adapter.execute({
				path: "/file",
				command: "set",
				attributes: { ".id": "*1", contents: byteString },
				binary: true,
			});
			const body = Buffer.from(mock.calls[0]?.init?.body as Uint8Array);
			expect(
				body.equals(
					Buffer.from('{".id":"*1","contents":"\xff\x80\\u0000A"}', "latin1"),
				),
			).toBe(true);
		} finally {
			mock.restore();
		}
	});

	test("reads a reply's raw bytes back exactly", async () => {
		const mock = mockFetchSequence([rawReply]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const result = await adapter.execute({
				path: "/file",
				command: "get",
				attributes: { ".id": "*1", "value-name": "contents" },
				binary: true,
			});
			expect(Buffer.from(result.ret ?? "", "latin1").equals(bytes)).toBe(true);
		} finally {
			mock.restore();
		}
	});

	test("control: the text path replaces the same reply's high bytes", async () => {
		const mock = mockFetchSequence([rawReply]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			const result = await adapter.execute({
				path: "/file",
				command: "get",
				attributes: { ".id": "*1", "value-name": "contents" },
			});
			expect(result.ret).toBe("\ufffd\ufffd\u0000A");
		} finally {
			mock.restore();
		}
	});

	test("refuses a character that is not a byte instead of truncating it", async () => {
		const mock = mockFetchSequence([]);
		try {
			const adapter = createProtocolAdapter(restConfig());
			await expect(
				adapter.execute({
					path: "/file",
					command: "set",
					attributes: { ".id": "*1", contents: "\u20ac" },
					binary: true,
				}),
			).rejects.toMatchObject({ code: "internal/byte-string" });
			expect(mock.calls).toHaveLength(0);
		} finally {
			mock.restore();
		}
	});
});

describe("REST structured POST query/projection", () => {
	test("forwards command attributes together with query and projection", async () => {
		const mock = mockFetchSequence([
			(_url, init) => {
				expect(JSON.parse(String(init?.body))).toEqual({
					interval: "1",
					".query": ["interface=ether1"],
					".proplist": ["address"],
				});
				return jsonResponse([]);
			},
		]);
		try {
			await createProtocolAdapter(restConfig()).apiRequest({
				verb: "run",
				path: "/ip/address/print",
				attributes: { interval: "1" },
				query: ["interface=ether1"],
				proplist: ["address"],
			});
		} finally {
			mock.restore();
		}
	});
});

describe("native pre-aborted incremental request", () => {
	test("returns before dialing the adapter endpoint", async () => {
		const adapter = createProtocolAdapter(
			restConfig({ protocol: "native-api", host: "127.0.0.1", port: 1 }),
		);
		const controller = new AbortController();
		controller.abort();
		const rows = [];
		for await (const row of adapter.stream(
			{ verb: "add", path: "/ip/address" },
			{ signal: controller.signal },
		))
			rows.push(row);
		expect(rows).toEqual([]);
		await adapter.close();
	});
});

describe("native API validation on RouterOS 6 (#386)", () => {
	for (const inspect of [true, false]) {
		test(
			inspect ? "missing inspect" : "missing as-string during :parse",
			async () => {
				const message = inspect ? "no such command" : "unknown parameter";
				const { sentences, result } = await captureNative(
					[
						[["!trap", `=message=${message}`], ["!done"]],
						[["!re", "=version=6.49.21 (long-term)"], ["!done"]],
					],
					async (adapter) => {
						try {
							if (inspect) await adapter.inspect("child", "system,identity");
							else
								await validateRouterOsScript("/system/identity/print", adapter);
						} catch (error) {
							return error as CentrsError;
						}
						throw new Error("validation unexpectedly passed");
					},
				);
				expect(sentences[1]?.[0]).toBe("/system/resource/print");
				expect(result.code).toBe("routeros/version-unsupported");
				expect(result.summary).toContain("6.49.21");
				expect(result.remediation).toContain("--no-validate");
			},
		);
	}
	test("preserves native faults on v7 including 7.0 prereleases and on failed probes", async () => {
		for (const probe of [
			[["!re", "=version=7.0beta8"], ["!done"]],
			[["!re", "=version=7.0rc7"], ["!done"]],
			[["!re", "=version=7.0"], ["!done"]],
			[["!re", "=version=7.25.3"], ["!done"]],
			[["!trap", "=message=not enough permissions"], ["!done"]],
		]) {
			for (const inspect of [true, false]) {
				const message = inspect ? "no such command" : "unknown parameter";
				const { result } = await captureNative(
					[[["!trap", `=message=${message}`], ["!done"]], probe],
					async (adapter) => {
						const op = inspect
							? adapter.inspect("child", "system,identity")
							: adapter.execute({ path: "", command: "", script: ":put 1" });
						return op.catch((e: CentrsError) => e.code);
					},
				);
				expect(result).toBe(
					inspect ? "routeros/unknown-path" : "routeros/api-trap",
				);
			}
		}
	});
});
