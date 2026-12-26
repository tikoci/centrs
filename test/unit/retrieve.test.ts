import { describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli.ts";
import { notReachedReason } from "../../src/core/envelope.ts";
import {
	type CentrsError,
	retrieve,
	retrieveEnvelope,
} from "../../src/index.ts";
import {
	resolveMacForRetrieve,
	resolveRetrieveRequest,
	retrieveUnknownPathRemediation,
} from "../../src/retrieve.ts";
import { closedPort } from "./closed-port.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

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

function captureConsole() {
	const originalLog = console.log;
	const originalError = console.error;
	const logs: string[] = [];
	const errors: string[] = [];

	console.log = ((...args: unknown[]) => {
		logs.push(args.map(String).join(" "));
	}) as typeof console.log;
	console.error = ((...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	}) as typeof console.error;

	return {
		logs,
		errors,
		restore() {
			console.log = originalLog;
			console.error = originalError;
		},
	};
}

describe("retrieve core", () => {
	test("lists inspect-derived attributes without running the data call", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "print", "node-type": "cmd" },
					]),
				),
			() =>
				new Response(
					JSON.stringify([
						{ type: "completion", show: "true", completion: "disabled" },
						{ type: "completion", show: "true", completion: "name" },
					]),
				),
		]);

		try {
			const envelope = await retrieve({
				targetInput: "router1",
				path: "/interface",
				via: "rest-api",
				listAttributes: true,
				username: "admin",
				password: "",
			});

			expect(envelope.ok).toBe(true);
			expect(envelope.meta.operation?.kind).toBe("attributes");
			expect(envelope.data).toEqual(["disabled", "name"]);
			expect(fetchMock.calls).toHaveLength(2);
			expect(
				fetchMock.calls.every((call) =>
					call.url.endsWith("/rest/console/inspect"),
				),
			).toBe(true);
		} finally {
			fetchMock.restore();
		}
	});

	test("uses REST print with .proplist for projected attributes", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "print", "node-type": "cmd" },
					]),
				),
			() =>
				new Response(
					JSON.stringify([
						{ type: "completion", show: "true", completion: "address" },
						{ type: "completion", show: "true", completion: "interface" },
					]),
				),
			(_, init) => {
				const body = JSON.parse(String(init?.body)) as {
					".proplist"?: string[];
				};
				expect(body[".proplist"]).toEqual(["address", "interface"]);
				return new Response(
					JSON.stringify([{ address: "192.0.2.1/24", interface: "ether1" }]),
				);
			},
		]);

		try {
			const envelope = await retrieve({
				targetInput: "router1",
				path: "/ip/address",
				via: "rest-api",
				attribute: ["address", "interface"],
				username: "admin",
				password: "",
			});

			expect(envelope.meta.operation?.kind).toBe("data");
			expect(envelope.meta.operation?.objectCount).toBe(1);
			expect(fetchMock.calls.at(-1)?.url).toBe(
				"http://router1:80/rest/ip/address/print",
			);
		} finally {
			fetchMock.restore();
		}
	});

	test("uses completion validation and local projection for singleton attributes", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "print", "node-type": "cmd" },
						{ type: "child", name: "get", "node-type": "cmd" },
					]),
				),
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "value-name", "node-type": "arg" },
					]),
				),
			(_url, init) => {
				const body = JSON.parse(String(init?.body)) as { path?: string };
				expect(body.path).toBe("system,resource,get,value-name");
				return new Response(
					JSON.stringify([
						{ type: "completion", show: "true", completion: "uptime" },
						{ type: "completion", show: "true", completion: "version" },
					]),
				);
			},
			() => new Response(JSON.stringify({ uptime: "5m", version: "7.23" })),
		]);

		try {
			const envelope = await retrieve({
				targetInput: "router1",
				path: "/system/resource",
				via: "rest-api",
				attribute: "uptime",
				username: "admin",
				password: "",
			});

			expect(envelope.meta.operation?.kind).toBe("data");
			expect(envelope.data).toBe("5m");
			expect(fetchMock.calls.at(-1)?.url).toBe(
				"http://router1:80/rest/system/resource",
			);
		} finally {
			fetchMock.restore();
		}
	});

	// Issue #377: a singleton outside the old hardcoded two-path list was
	// validated against `print`'s flags. Inspect shapes from CHR 7.23.7.
	test("detects a singleton from `get` having no `number` argument", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "get", "node-type": "cmd" },
						{ type: "child", name: "print", "node-type": "cmd" },
						{ type: "child", name: "set", "node-type": "cmd" },
					]),
				),
			(_url, init) => {
				const body = JSON.parse(String(init?.body)) as { path?: string };
				expect(body.path).toBe("tool,romon,get");
				return new Response(
					JSON.stringify([
						{ type: "child", name: "as-string", "node-type": "arg" },
						{ type: "child", name: "value-name", "node-type": "arg" },
					]),
				);
			},
			(_url, init) => {
				const body = JSON.parse(String(init?.body)) as { path?: string };
				expect(body.path).toBe("tool,romon,get,value-name");
				return new Response(
					JSON.stringify([
						{ type: "completion", show: "true", completion: "current-id" },
						{ type: "completion", show: "true", completion: "enabled" },
						{ type: "completion", show: "true", completion: "id" },
						{ type: "completion", show: "true", completion: "secrets" },
					]),
				);
			},
			() =>
				new Response(
					JSON.stringify({
						enabled: "false",
						id: "00:00:00:00:00:00",
						secrets: "",
					}),
				),
		]);

		try {
			const envelope = await retrieve({
				targetInput: "router1",
				path: "/tool/romon",
				via: "rest-api",
				attribute: ["enabled", "id"],
				username: "admin",
				password: "",
			});

			expect(envelope.data).toEqual({
				enabled: "false",
				id: "00:00:00:00:00:00",
			});
			expect(envelope.meta.validation?.availableAttributes).toEqual([
				"current-id",
				"enabled",
				"id",
				"secrets",
			]);
			expect(fetchMock.calls.at(-1)?.url).toBe(
				"http://router1:80/rest/tool/romon",
			);
		} finally {
			fetchMock.restore();
		}
	});

	test("keeps a list menu whose `get` takes `number` on print/proplist", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "find", "node-type": "cmd" },
						{ type: "child", name: "get", "node-type": "cmd" },
						{ type: "child", name: "print", "node-type": "cmd" },
					]),
				),
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "number", "node-type": "arg" },
						{ type: "child", name: "value-name", "node-type": "arg" },
					]),
				),
			(_url, init) => {
				const body = JSON.parse(String(init?.body)) as { path?: string };
				expect(body.path).toBe("ip,address,print,proplist");
				return new Response(
					JSON.stringify([
						{ type: "completion", show: "true", completion: "address" },
					]),
				);
			},
			() => new Response(JSON.stringify([{ address: "192.0.2.1/24" }])),
		]);

		try {
			const envelope = await retrieve({
				targetInput: "router1",
				path: "/ip/address",
				via: "rest-api",
				attribute: "address",
				username: "admin",
				password: "",
			});

			expect(envelope.data).toEqual([{ address: "192.0.2.1/24" }]);
			expect(fetchMock.calls.at(-1)?.url).toBe(
				"http://router1:80/rest/ip/address/print",
			);
		} finally {
			fetchMock.restore();
		}
	});

	test("maps refused connections to a structured transport error", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			const error = new Error("connect ECONNREFUSED 127.0.0.1:80") as Error & {
				code?: string;
			};
			error.code = "ECONNREFUSED";
			throw error;
		}) as unknown as typeof fetch;

		try {
			await expect(
				retrieve({
					targetInput: "127.0.0.1",
					path: "/system/resource",
					via: "rest-api",
					validate: false,
					username: "admin",
					password: "",
				}),
			).rejects.toMatchObject({
				name: "CentrsError",
				code: "transport/connection-refused",
			} satisfies Partial<CentrsError>);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("maps Bun-shaped ConnectionRefused errors to connection-refused", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			const error = new Error(
				"Unable to connect. Is the computer able to access the url?",
			) as Error & {
				code?: string;
				errno?: string;
				path?: string;
			};
			error.code = "ConnectionRefused";
			error.errno = "ConnectionRefused";
			error.path = "http://127.0.0.1:1/rest/system/resource";
			throw error;
		}) as unknown as typeof fetch;

		try {
			await expect(
				retrieve({
					targetInput: "127.0.0.1:1",
					path: "/system/resource",
					via: "rest-api",
					validate: false,
					username: "admin",
					password: "",
				}),
			).rejects.toMatchObject({
				name: "CentrsError",
				code: "transport/connection-refused",
			} satisfies Partial<CentrsError>);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("maps nested DNS causes to transport/dns", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			const cause = new Error(
				"getaddrinfo EAI_AGAIN router.invalid",
			) as Error & {
				code?: string;
			};
			cause.code = "EAI_AGAIN";
			throw new AggregateError([cause], "fetch failed", { cause });
		}) as unknown as typeof fetch;

		try {
			await expect(
				retrieve({
					targetInput: "router.invalid",
					path: "/system/resource",
					via: "rest-api",
					validate: false,
					username: "admin",
					password: "",
				}),
			).rejects.toMatchObject({
				name: "CentrsError",
				code: "transport/dns",
			} satisfies Partial<CentrsError>);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("fails when the rendered output exceeds the requested byte budget", async () => {
		const fetchMock = mockFetchSequence([
			() => new Response(JSON.stringify({ version: "7.22.1", uptime: "1m" })),
		]);

		try {
			await expect(
				retrieve({
					targetInput: "router1",
					path: "/system/resource",
					via: "rest-api",
					validate: false,
					format: "json",
					maxResultsBytes: 32,
					username: "admin",
					password: "",
				}),
			).rejects.toMatchObject({
				name: "CentrsError",
				code: "input/max-results-exceeded",
			} satisfies Partial<CentrsError>);
		} finally {
			fetchMock.restore();
		}
	});

	test("rejects execute-only protocols before implementation status", async () => {
		await expect(
			retrieve({
				targetInput: "AA:BB:CC:DD:EE:FF",
				path: "/system/resource",
				via: "mac-telnet",
				validate: false,
				username: "admin",
				password: "",
			}),
		).rejects.toMatchObject({
			name: "CentrsError",
			code: "routeros/unsupported-capability",
		} satisfies Partial<CentrsError>);
	});

	test("pins validation/unknown-attribute context shape for retrieve (parameter + requestedAttributes)", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "print", "node-type": "cmd" },
					]),
				),
			() =>
				new Response(
					JSON.stringify([
						{ type: "completion", show: "true", completion: "uptime" },
						{ type: "completion", show: "true", completion: "version" },
					]),
				),
		]);

		try {
			let caught: unknown;
			try {
				await retrieve({
					targetInput: "router1",
					path: "/system/resource",
					via: "rest-api",
					attribute: ["bogus"],
					username: "admin",
					password: "",
				});
			} catch (error) {
				caught = error;
			}
			const err = caught as CentrsError;
			expect(err.code).toBe("validation/unknown-attribute");
			const ctx = err.context as Record<string, unknown>;
			expect(ctx["parameter"]).toBe("bogus");
			expect(ctx["requestedAttributes"]).toEqual(["bogus"]);
			expect(ctx["availableAttributes"]).toEqual(
				expect.arrayContaining(["uptime", "version"]),
			);
			expect(ctx["path"]).toBe("/system/resource");
			// Old key `requested` must not be present — canonical is `requestedAttributes`.
			expect(ctx["requested"]).toBeUndefined();
		} finally {
			fetchMock.restore();
		}
	});
});

describe("retrieve error envelopes keep what resolution found (#433)", () => {
	const SECRET = "hidden-retrieve-pw";

	test("a refused connection carries target, via, sources and auth provenance", async () => {
		const port = closedPort();
		const envelope = await retrieveEnvelope(
			{
				targetInput: `http://127.0.0.1:${port}`,
				path: "/system/resource",
				username: "admin",
				password: SECRET,
			},
			HERMETIC_ENV,
		);
		expect(envelope.ok).toBe(false);
		if (envelope.ok) return;
		expect(envelope.error.code).toBe("transport/connection-refused");
		expect(envelope.meta.target).toMatchObject({
			input: `http://127.0.0.1:${port}`,
			host: "127.0.0.1",
			port,
			baseUrl: `http://127.0.0.1:${port}/rest`,
			source: { kind: "cli", key: "host" },
		});
		expect(envelope.meta.via).toBe("rest-api");
		expect(envelope.meta.settings).toMatchObject({
			via: { kind: "default" },
			host: { kind: "cli" },
			port: { kind: "cli" },
			username: { kind: "cli", key: "username" },
			password: { kind: "cli", key: "password" },
		});
		expect(envelope.meta.operation).toMatchObject({
			kind: "data",
			auth: { username: "admin", passwordProvided: true },
		});
		expect(JSON.stringify(envelope)).not.toContain(SECRET);
	});

	test("a pinned native-api transport keeps its typed port", async () => {
		const port = closedPort();
		const envelope = await retrieveEnvelope(
			{
				targetInput: `127.0.0.1:${port}`,
				path: "/system/resource",
				via: "native-api",
				username: "admin",
				password: SECRET,
			},
			HERMETIC_ENV,
		);
		expect(envelope.ok).toBe(false);
		if (envelope.ok) return;
		expect(envelope.error.code).toBe("transport/connection-refused");
		expect(envelope.meta.via).toBe("native-api");
		expect(envelope.meta.target).toMatchObject({ host: "127.0.0.1", port });
		expect(envelope.meta.settings).toMatchObject({
			via: { kind: "cli", key: "via" },
		});
		expect(JSON.stringify(envelope)).not.toContain(SECRET);
	});

	test("a failure before resolution keeps the minimal input-only envelope", async () => {
		const envelope = await retrieveEnvelope(
			{
				targetInput: "router1",
				path: "/system/resource",
				wait: "1s",
				password: SECRET,
			},
			HERMETIC_ENV,
		);
		expect(envelope.ok).toBe(false);
		if (envelope.ok) return;
		expect(envelope.error.code).toBe("input/invalid-command");
		expect(envelope.meta).toEqual({
			target: { input: "router1" },
			via: null,
			settings: {},
		});

		const pinned = await retrieveEnvelope(
			{
				targetInput: "router1",
				path: "/system/resource",
				via: "native-api",
				wait: "1s",
			},
			HERMETIC_ENV,
		);
		expect(pinned.meta).toEqual({
			target: { input: "router1" },
			via: "native-api",
			settings: {},
		});
	});

	for (const form of ["positional", "--host"] as const) {
		test(`the CLI renders the resolved envelope for a ${form} target`, async () => {
			const port = closedPort();
			const target = `http://127.0.0.1:${port}`;
			const consoleCapture = captureConsole();
			try {
				const exitCode = await runCli([
					"retrieve",
					...(form === "--host" ? ["--host", target] : [target]),
					"/system/resource",
					"--username",
					"admin",
					"--password",
					SECRET,
					"--json",
				]);
				expect(exitCode).toBe(1);
				const text = consoleCapture.errors.join("\n");
				expect(text).not.toContain(SECRET);
				const envelope = JSON.parse(text);
				expect(envelope.error.code).toBe("transport/connection-refused");
				expect(envelope.meta.via).toBe("rest-api");
				expect(envelope.meta.target).toMatchObject({
					host: "127.0.0.1",
					port,
					baseUrl: `${target}/rest`,
				});
				expect(envelope.meta.settings.password).toEqual({
					kind: "cli",
					key: "password",
				});
			} finally {
				consoleCapture.restore();
			}
		});
	}
});

describe("retrieve meta.validation reports what the gate concluded (GH#435)", () => {
	test("a `/console/inspect` check RouterOS dropped says the read was not sent (#639)", async () => {
		const seen: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const path = new URL(req.url).pathname;
				seen.push(path);
				if (path === "/rest/console/inspect") {
					return Response.json({ detail: "Session closed" }, { status: 400 });
				}
				return Response.json([]);
			},
		});
		try {
			const envelope = await retrieveEnvelope(
				{
					targetInput: `http://127.0.0.1:${server.port}`,
					username: "admin",
					password: "",
					path: "/ip/address",
				},
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(false);
			if (envelope.ok) return;
			expect(envelope.error.code).toBe("routeros/session-closed");
			expect(envelope.error.summary).toContain("`/console/inspect` check");
			expect(envelope.error.summary).toContain("the command was not sent");
			expect(envelope.error.remediation).not.toContain("may still be running");
			expect(envelope.error.context).toMatchObject({
				commandSent: false,
				validationSource: "/console/inspect request=child",
			});
			expect(seen.every((path) => path === "/rest/console/inspect")).toBe(true);
			// The device stage is still reported as never reached.
			const device = envelope.meta.validation?.stages?.find(
				(stage) => stage.stage === "device",
			);
			expect(device?.reason).toBe(notReachedReason("routeros/session-closed"));
		} finally {
			server.stop(true);
		}
	});

	const inspectChildren = (names: readonly string[]) => () =>
		new Response(
			JSON.stringify(
				names.map((name) => ({ type: "child", name, "node-type": "cmd" })),
			),
		);
	const base = {
		targetInput: "router1",
		via: "rest-api",
		username: "admin",
		password: "",
	} as const;

	test("a refused connection reports the device stage as not reached, with no verdict", async () => {
		const port = closedPort();
		const envelope = await retrieveEnvelope(
			{
				...base,
				targetInput: `http://127.0.0.1:${port}`,
				path: "/system/resource",
			},
			HERMETIC_ENV,
		);
		expect(envelope.ok).toBe(false);
		expect(envelope.meta.validation).toEqual({
			enabled: true,
			source: "live /console/inspect",
			stages: [
				{
					stage: "device",
					source: "live /console/inspect",
					result: "skipped",
					reason: notReachedReason("transport/connection-refused"),
				},
			],
		});
	});

	test("--no-validate never reports a failed gate", async () => {
		const port = closedPort();
		const envelope = await retrieveEnvelope(
			{
				...base,
				targetInput: `http://127.0.0.1:${port}`,
				path: "/system/resource",
				validate: false,
			},
			HERMETIC_ENV,
		);
		expect(envelope.ok).toBe(false);
		expect(envelope.meta.validation).toEqual({
			enabled: false,
			source: "disabled",
		});
	});

	test("a gate that passed and a read that then failed reports `passed`", async () => {
		const fetchMock = mockFetchSequence([
			inspectChildren(["print", "get"]),
			inspectChildren(["value-name"]),
			() =>
				new Response(
					JSON.stringify({
						error: 400,
						message: "Bad Request",
						detail: "boom",
					}),
					{ status: 400 },
				),
		]);
		try {
			const envelope = await retrieveEnvelope(
				{ ...base, path: "/system/resource" },
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(false);
			if (envelope.ok) return;
			expect(envelope.error.code).toStartWith("routeros/");
			expect(envelope.meta.validation).toEqual({
				enabled: true,
				source: "live /console/inspect request=child",
				result: "passed",
				stages: [
					{
						stage: "device",
						source: "live /console/inspect request=child",
						result: "passed",
					},
				],
			});
			expect(fetchMock.calls).toHaveLength(3);
		} finally {
			fetchMock.restore();
		}
	});

	test("an unknown path is the gate's refusal: `failed`", async () => {
		const fetchMock = mockFetchSequence([inspectChildren([])]);
		try {
			const envelope = await retrieveEnvelope(
				{ ...base, path: "/no/such/menu" },
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(false);
			if (envelope.ok) return;
			expect(envelope.error.code).toBe("validation/unknown-path");
			expect(envelope.meta.validation).toEqual({
				enabled: true,
				source: "live /console/inspect",
				result: "failed",
				stages: [
					{
						stage: "device",
						source: "live /console/inspect",
						result: "failed",
					},
				],
			});
		} finally {
			fetchMock.restore();
		}
	});

	test("--query on a singleton is a refusal the inspect answer produced: `failed`", async () => {
		const fetchMock = mockFetchSequence([
			inspectChildren(["print", "get"]),
			inspectChildren(["value-name"]),
		]);
		try {
			const envelope = await retrieveEnvelope(
				{ ...base, path: "/system/resource", query: ["uptime=5m"] },
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(false);
			if (envelope.ok) return;
			expect(envelope.error.code).toBe("usage/conflicting-flags");
			expect(envelope.meta.validation?.result).toBe("failed");
			expect(fetchMock.calls.length).toBeGreaterThan(0);
		} finally {
			fetchMock.restore();
		}
	});

	test("a success reports `passed`", async () => {
		const fetchMock = mockFetchSequence([
			inspectChildren(["print", "get"]),
			inspectChildren(["value-name"]),
			() => new Response(JSON.stringify({ uptime: "5m" })),
		]);
		try {
			const envelope = await retrieveEnvelope(
				{ ...base, path: "/system/resource" },
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(true);
			expect(envelope.meta.validation?.result).toBe("passed");
		} finally {
			fetchMock.restore();
		}
	});
});

describe("retrieve CLI", () => {
	test("renders a JSON envelope for successful retrieve output", async () => {
		const fetchMock = mockFetchSequence([
			() => new Response(JSON.stringify({ version: "7.22.1", uptime: "5m" })),
		]);
		const consoleCapture = captureConsole();

		try {
			const exitCode = await runCli([
				"retrieve",
				"router1",
				"/system/resource",
				"--via",
				"rest-api",
				"--format",
				"json",
				"--no-validate",
				"--username",
				"admin",
				"--password",
				"",
			]);

			expect(exitCode).toBe(0);
			expect(consoleCapture.errors).toHaveLength(0);
			const payload = JSON.parse(consoleCapture.logs[0] ?? "") as {
				ok: boolean;
				data: { version: string };
			};
			expect(payload.ok).toBe(true);
			expect(payload.data.version).toBe("7.22.1");
		} finally {
			consoleCapture.restore();
			fetchMock.restore();
		}
	});

	test("an http:// target means REST when via is omitted", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "print", "node-type": "cmd" },
						{ type: "child", name: "get", "node-type": "cmd" },
					]),
				),
			() =>
				new Response(
					JSON.stringify([
						{ type: "child", name: "value-name", "node-type": "arg" },
					]),
				),
			() => new Response(JSON.stringify({ version: "7.22.1", uptime: "5m" })),
		]);
		const consoleCapture = captureConsole();

		try {
			const exitCode = await runCli([
				"retrieve",
				"http://router1",
				"/system/resource",
				"--format",
				"json",
				"--username",
				"admin",
				"--password",
				"",
			]);
			expect(exitCode).toBe(0);
			expect(consoleCapture.errors).toHaveLength(0);
			const payload = JSON.parse(consoleCapture.logs[0] ?? "") as {
				meta: {
					via: string;
					settings: { via: { kind: string; key: string } };
				};
			};
			expect(payload.meta.via).toBe("rest-api");
			expect(payload.meta.settings.via).toEqual({
				kind: "default",
				key: "via:target-url",
			});
		} finally {
			consoleCapture.restore();
			fetchMock.restore();
		}
	});
});

describe("CLI help dispatch", () => {
	test("`retrieve --help` renders command help, not the global banner", async () => {
		const consoleCapture = captureConsole();
		try {
			// #7: a per-command --help must reach the command's own help, not be
			// swallowed by the global help interceptor.
			const exitCode = await runCli(["retrieve", "--help"]);
			expect(exitCode).toBe(0);
			const out = consoleCapture.logs.join("\n");
			expect(out).toContain("Usage: centrs retrieve");
			expect(out).toContain("Options:");
			expect(out).not.toContain("Use `centrs <command> --help`");
		} finally {
			consoleCapture.restore();
		}
	});

	test("`--help` as the first argument renders the global banner", async () => {
		const consoleCapture = captureConsole();
		try {
			const exitCode = await runCli(["--help"]);
			expect(exitCode).toBe(0);
			const out = consoleCapture.logs.join("\n");
			expect(out).toContain("Commands:");
			expect(out).toContain("Use `centrs <command> --help`");
		} finally {
			consoleCapture.restore();
		}
	});

	test("an unknown command with --help is still an unknown-command error", async () => {
		const consoleCapture = captureConsole();
		try {
			const exitCode = await runCli(["bogus", "--help"]);
			expect(exitCode).toBe(1);
			expect(consoleCapture.errors.join("\n")).toContain(
				"Unknown centrs command: bogus",
			);
		} finally {
			consoleCapture.restore();
		}
	});
});

describe("retrieve default output format is human-readable text", () => {
	test("defaults to text when no --format/CENTRS_FORMAT is set", async () => {
		const resolved = await resolveRetrieveRequest(
			{ targetInput: "127.0.0.1", path: "/ip/address", via: "rest-api" },
			HERMETIC_ENV,
		);
		expect(resolved.format.value).toBe("text");
	});

	test("honors CENTRS_FORMAT=json and explicit --format yaml", async () => {
		const json = await resolveRetrieveRequest(
			{ targetInput: "127.0.0.1", path: "/ip/address", via: "rest-api" },
			{ ...HERMETIC_ENV, CENTRS_FORMAT: "json" },
		);
		expect(json.format.value).toBe("json");
		const yaml = await resolveRetrieveRequest(
			{
				targetInput: "127.0.0.1",
				path: "/ip/address",
				via: "rest-api",
				format: "yaml",
			},
			{ ...HERMETIC_ENV, CENTRS_FORMAT: "json" },
		);
		expect(yaml.format.value).toBe("yaml");
	});
});

describe("resolveMacForRetrieve (shared by single + fanout paths)", () => {
	const MAC = "96:5D:80:7D:BF:59";

	test("rejects L2 transports (mac-telnet) at the capability gate before ARP", async () => {
		expect.assertions(1);
		try {
			await resolveMacForRetrieve(
				{ targetInput: MAC, path: "/ip/address", via: "mac-telnet" },
				{},
			);
		} catch (error) {
			expect((error as CentrsError).code).toBe(
				"routeros/unsupported-capability",
			);
		}
	});

	test("returns undefined when an IP-transport target is not a MAC", async () => {
		const result = await resolveMacForRetrieve(
			{ targetInput: "192.168.74.1", path: "/ip/address", via: "native-api" },
			{},
		);
		expect(result).toBeUndefined();
	});

	test("throws actionable mac-unresolved for a MAC member without --resolve arp", async () => {
		expect.assertions(2);
		try {
			// A CDB group member whose target is a MAC, over an IP transport: the
			// fanout path calls this before buildResolvedRetrieve. Without the arp
			// opt-in it must fail with an actionable error, not crash.
			await resolveMacForRetrieve(
				{ path: "/ip/address", via: "native-api" },
				{},
				{
					matched: true,
					target: MAC,
					overrides: {},
				} as never,
			);
		} catch (error) {
			expect((error as CentrsError).code).toBe("target/mac-unresolved");
			expect((error as CentrsError).context).toMatchObject({ resolve: "none" });
		}
	});

	test("resolves or produces structured ARP-miss when --resolve arp is set", async () => {
		// Threading proof: with policy arp, resolveRetrieveRequest honors --resolve
		// arp end to end via the fanout-shared helper. ARP lookup itself is covered
		// in mac.test.ts; here we assert the request either resolves against live
		// ARP or fails with a structured ARP-miss error, never an unhandled crash.
		const result = await resolveRetrieveRequest(
			{
				targetInput: MAC,
				path: "/ip/address",
				via: "native-api",
				resolve: "arp",
			},
			HERMETIC_ENV,
		).catch((error: CentrsError) => error);
		// Either it resolved (live ARP hit) or it produced a structured ARP-miss
		// error — never an unhandled crash.
		const code = (result as CentrsError).code;
		if (code !== undefined) {
			expect(["target/mac-not-in-arp", "target/mac-unresolved"]).toContain(
				code,
			);
		} else {
			expect(result).toBeDefined();
		}
	});
});

describe("retrieve --quickchr trust-by-provenance (#134)", () => {
	test("a TLS provider endpoint forces provider-sourced insecure with the audit trail", async () => {
		const { buildResolvedRetrieve } = await import("../../src/retrieve.ts");
		const resolution = {
			name: "lab",
			descriptorVersion: 1,
			routerOsVersion: "7.23.1",
			arch: "x86_64",
			services: {
				"rest-api": {
					available: true,
					host: "127.0.0.1",
					port: 44300,
					transport: "tcp",
					tls: true,
					source: { provider: "quickchr" },
					auth: { username: "admin", password: "secret" },
				},
			},
		} as Parameters<typeof buildResolvedRetrieve>[6] & object;
		const resolved = buildResolvedRetrieve(
			{ path: "/system/resource", quickchr: "lab" },
			{},
			undefined,
			[],
			undefined,
			{},
			resolution,
		);
		// `insecure` is a ResolvedSetting so `meta.settings.insecure` can report
		// the provider provenance (trust-by-provenance is auditable, not silent).
		expect(resolved.insecure?.value).toBe(true);
		expect(resolved.insecure?.source.kind).toBe("provider");
		expect(resolved.insecure?.source.key).toBe("quickchr:lab");
		expect(
			resolved.warnings.some((w) => w.code === "transport/provider-trust"),
		).toBe(true);
	});

	test("a plain provider endpoint leaves insecure unset (no warning, no relaxation)", async () => {
		const { buildResolvedRetrieve } = await import("../../src/retrieve.ts");
		const resolution = {
			name: "lab",
			descriptorVersion: 1,
			routerOsVersion: "7.23.1",
			arch: "x86_64",
			services: {
				"rest-api": {
					available: true,
					host: "127.0.0.1",
					port: 41080,
					transport: "tcp",
					tls: false,
					source: { provider: "quickchr" },
					auth: { username: "admin", password: "secret" },
				},
			},
		} as Parameters<typeof buildResolvedRetrieve>[6] & object;
		const resolved = buildResolvedRetrieve(
			{ path: "/system/resource", quickchr: "lab" },
			{},
			undefined,
			[],
			undefined,
			{},
			resolution,
		);
		expect(resolved.insecure).toBeUndefined();
		expect(
			resolved.warnings.some((w) => w.code === "transport/provider-trust"),
		).toBe(false);
	});
});

describe("retrieveUnknownPathRemediation", () => {
	test("names the no-routerboard reality and the per-platform license ID for /system/routerboard", () => {
		for (const path of [
			"/system/routerboard",
			"/system/routerboard/",
			"/System/RouterBoard",
		]) {
			const remediation = retrieveUnknownPathRemediation(path);
			expect(remediation).toContain("CHR");
			expect(remediation).toContain("x86");
			expect(remediation).toContain("/system/license");
			expect(remediation).toContain("system-id");
			expect(remediation).toContain("software-id");
			// The example reads the whole object: a projected attribute
			// would fail on one platform or the other.
			expect(remediation).not.toContain("--attributes");
		}
	});

	test("keeps the generic path guidance for anything else", () => {
		// `/system/routerboard/print` stays generic on purpose: on hardware the
		// menu exists, so that spelling is a menu+verb mistake, not a missing
		// routerboard — a prefix match would mis-fire the CHR hint there.
		for (const path of [
			"/not/a/real/path",
			"/system/routerboard/print",
			"/system/router",
		]) {
			expect(retrieveUnknownPathRemediation(path)).toContain(
				"Check the slash-prefixed RouterOS path",
			);
		}
	});
});
