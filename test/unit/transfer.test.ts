import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTransferCli } from "../../src/cli/transfer.ts";
import {
	buildTransferErrorEnvelopeFromResolved,
	CentrsError,
	normalizeRemotePath,
	resolveTransferRequest,
	selectTransferMethod,
	type TransferRequest,
	type TransferSuccessEnvelope,
	transfer,
	transferEnvelope,
	validateTransferRequestShape,
} from "../../src/index.ts";
import { SftpClient } from "../../src/protocols/sftp.ts";
import type { CdbResolution } from "../../src/resolver/index.ts";
import {
	type FileBackend,
	type FileRow,
	runResolvedTransfer,
} from "../../src/transfer.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";
import { cdbEnv } from "./transport-fakes.ts";

// ── fetch mock (drives the REST adapter end-to-end, no CHR) ──────────────────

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

const json = (value: unknown) => new Response(JSON.stringify(value));
/** RouterOS REST's answer to `/file/get .id=<absent pathname>` (CHR 7.25.1). */
const notFound = () =>
	new Response(JSON.stringify({ error: 404, message: "Not Found" }), {
		status: 404,
	});

const TMP = mkdtempSync(join(tmpdir(), "centrs-transfer-"));
function tmpFile(name: string, contents: string | Buffer): string {
	const path = join(TMP, name);
	writeFileSync(path, contents);
	return path;
}

function baseRequest(overrides: Partial<TransferRequest>): TransferRequest {
	return {
		verb: "list",
		targetInput: "router1",
		host: "127.0.0.1",
		port: 9999,
		username: "admin",
		password: "",
		...overrides,
	};
}

async function runTransfer(
	request: TransferRequest,
): Promise<TransferSuccessEnvelope> {
	return transfer(request, HERMETIC_ENV);
}

// ── pure: path normalization ─────────────────────────────────────────────────

describe("normalizeRemotePath", () => {
	test("strips a leading slash and collapses doubles", () => {
		expect(normalizeRemotePath("/flash/x")).toBe("flash/x");
		expect(normalizeRemotePath("flash/x")).toBe("flash/x");
		expect(normalizeRemotePath("//flash//x")).toBe("flash/x");
		expect(normalizeRemotePath("x.txt")).toBe("x.txt");
	});
});

// ── pure: method selection + gating ──────────────────────────────────────────

describe("selectTransferMethod", () => {
	test("auto picks rest for reads and small writes", () => {
		expect(
			selectTransferMethod(
				baseRequest({ verb: "download" }),
				"download",
				undefined,
				{},
			),
		).toMatchObject({ method: "rest", protocol: "rest-api" });
		expect(
			selectTransferMethod(baseRequest({ verb: "upload" }), "upload", 1024, {}),
		).toMatchObject({ method: "rest", protocol: "rest-api" });
	});

	test("auto upload over 60 KB auto-selects sftp", () => {
		expect(
			selectTransferMethod(
				baseRequest({ verb: "upload" }),
				"upload",
				70_000,
				{},
			),
		).toMatchObject({ method: "sftp", protocol: "ssh" });
	});

	test("explicit rest / native map to their grid protocol", () => {
		expect(
			selectTransferMethod(
				baseRequest({ via: "rest" }),
				"download",
				undefined,
				{},
			),
		).toMatchObject({ method: "rest", protocol: "rest-api" });
		expect(
			selectTransferMethod(
				baseRequest({ via: "native" }),
				"download",
				undefined,
				{},
			),
		).toMatchObject({ method: "native", protocol: "native-api" });
	});

	test("sftp routes to the ssh transport", () => {
		expect(
			selectTransferMethod(baseRequest({ via: "sftp" }), "upload", 10, {}),
		).toMatchObject({ method: "sftp", protocol: "ssh" });
	});

	test("--via ssh is an alias of sftp (#591)", () => {
		expect(
			selectTransferMethod(baseRequest({ via: "ssh" }), "upload", 10, {}),
		).toMatchObject({ method: "sftp", protocol: "ssh" });
	});

	test("the transport aliases carry their TLS choice (#131)", () => {
		for (const [via, method, tls] of [
			["rest", "rest", undefined],
			["http", "rest", false],
			["www", "rest", false],
			["https", "rest", true],
			["www-ssl", "rest", true],
			["native", "native", undefined],
			["api", "native", undefined],
			["api-ssl", "native", true],
		] as const) {
			const selected = selectTransferMethod(
				baseRequest({ via }),
				"download",
				undefined,
				{},
			);
			expect([via, selected.method, selected.tls]).toEqual([via, method, tls]);
		}
	});

	test("a record's via=https stays encrypted (#131)", async () => {
		const env = await cdbEnv([{ target: "192.0.2.7", comment: "via=https" }]);
		for (const via of [undefined, "rest", "auto"]) {
			const resolved = await resolveTransferRequest(
				{ targetInput: "192.0.2.7", verb: "list", via },
				env,
			);
			expect(resolved.target.baseUrl).toStartWith("https://192.0.2.7");
		}
		const native = await cdbEnv([
			{ target: "192.0.2.8", comment: "via=api-ssl" },
		]);
		for (const [via, url] of [
			["rest", "https://192.0.2.8:443"],
			["auto", "https://192.0.2.8:443"],
			["native", "api-ssl://192.0.2.8:8729"],
			["http", "http://192.0.2.8:80"],
		] as const) {
			const resolved = await resolveTransferRequest(
				{ targetInput: "192.0.2.8", verb: "list", via },
				native,
			);
			expect(resolved.target.baseUrl).toStartWith(url);
		}
	});

	describe("a CDB record's via= preference (#591)", () => {
		const cdbVia = (value: "ssh" | "rest-api" | "native-api" | "mac-telnet") =>
			({
				value,
				source: { kind: "comment-kv", key: "record:1:via" },
			}) as const;

		test("maps the transport name to the transfer method", () => {
			for (const [transport, method, protocol] of [
				["ssh", "sftp", "ssh"],
				["rest-api", "rest", "rest-api"],
				["native-api", "native", "native-api"],
			] as const) {
				const selected = selectTransferMethod(
					baseRequest({ verb: "download" }),
					"download",
					undefined,
					{},
					{},
					cdbVia(transport),
				);
				expect(selected).toMatchObject({ method, protocol });
				expect(selected.via.source).toEqual({
					kind: "comment-kv",
					key: "record:1:via",
				});
			}
		});

		test("--via and CENTRS_TRANSFER_VIA still win over the record", () => {
			expect(
				selectTransferMethod(
					baseRequest({ via: "rest" }),
					"download",
					undefined,
					{},
					{},
					cdbVia("ssh"),
				),
			).toMatchObject({
				method: "rest",
				via: { source: { kind: "explicit" } },
			});
			expect(
				selectTransferMethod(
					baseRequest({ verb: "download" }),
					"download",
					undefined,
					{ CENTRS_TRANSFER_VIA: "native" },
					{},
					cdbVia("ssh"),
				),
			).toMatchObject({ method: "native", via: { source: { kind: "env" } } });
		});

		test("a record preference is not an auto hop: REST stays REST", () => {
			expect(
				selectTransferMethod(
					baseRequest({ verb: "upload" }),
					"upload",
					70_000,
					{},
					{},
					cdbVia("rest-api"),
				),
			).toMatchObject({ method: "rest" });
		});

		test("a transport that cannot carry files fails, naming the record", () => {
			let error: CentrsError | undefined;
			try {
				selectTransferMethod(
					baseRequest({ verb: "download" }),
					"download",
					undefined,
					{},
					{},
					cdbVia("mac-telnet"),
				);
			} catch (caught) {
				error = caught as CentrsError;
			}
			expect(error?.code).toBe("settings/invalid-via");
			expect(error?.context).toMatchObject({
				via: "mac-telnet",
				source: "record:1:via",
			});
			expect(error?.remediation).toContain("--via sftp");
			// An explicit --via makes the record's preference moot.
			expect(
				selectTransferMethod(
					baseRequest({ via: "sftp" }),
					"download",
					undefined,
					{},
					{},
					cdbVia("mac-telnet"),
				),
			).toMatchObject({ method: "sftp" });
		});
	});

	test("scp / fetch are not implemented yet", () => {
		for (const via of ["scp", "fetch"]) {
			let code = "";
			try {
				selectTransferMethod(baseRequest({ via }), "upload", 10, {});
			} catch (error) {
				code = (error as CentrsError).code;
			}
			expect(code).toBe("usage/not-implemented");
		}
	});

	test("ftp is gated unless ALLOW_UNSAFE_PROTOCOLS=ftp", () => {
		let blocked = "";
		try {
			selectTransferMethod(baseRequest({ via: "ftp" }), "upload", 10, {});
		} catch (error) {
			blocked = (error as CentrsError).code;
		}
		expect(blocked).toBe("settings/unsafe-protocol-blocked");

		let allowed = "";
		try {
			selectTransferMethod(baseRequest({ via: "ftp" }), "upload", 10, {
				ALLOW_UNSAFE_PROTOCOLS: "ftp",
			});
		} catch (error) {
			allowed = (error as CentrsError).code;
		}
		expect(allowed).toBe("usage/not-implemented");
	});
});

// ── pure: request-shape validation ───────────────────────────────────────────

describe("validateTransferRequestShape", () => {
	test("upload requires a local source", () => {
		expect(() =>
			validateTransferRequestShape({ verb: "upload", remote: "x.txt" }),
		).toThrow();
	});

	test("mkdir / remove require a remote path", () => {
		expect(() => validateTransferRequestShape({ verb: "mkdir" })).toThrow();
		expect(() => validateTransferRequestShape({ verb: "remove" })).toThrow();
	});

	test("copy requires source and destination", () => {
		expect(() =>
			validateTransferRequestShape({ verb: "copy", remote: "a.txt" }),
		).toThrow();
	});

	test("a bad --verify value is rejected", () => {
		expect(() =>
			validateTransferRequestShape({
				verb: "upload",
				local: "x",
				remote: "y",
				verify: "bogus",
			}),
		).toThrow();
	});

	test("download with an omitted local is allowed", () => {
		expect(() =>
			validateTransferRequestShape({ verb: "download", remote: "x.txt" }),
		).not.toThrow();
	});
});

// ── orchestration: upload small (REST round-trip wire shape) ──────────────────

describe("transfer upload (rest)", () => {
	test("creates, writes contents, and verifies size", async () => {
		const local = tmpFile("up.txt", "hello-centrs");
		const fetchMock = mockFetchSequence([
			() => json([]), // findFile pre-add: not present
			() => notFound(), // findFile by pathname: absent (#636)
			() => json({ ret: "*5" }), // add → new id
			() => json({}), // set contents
			() =>
				json([{ ".id": "*5", name: "dst.txt", type: ".txt file", size: "12" }]), // verify print
		]);
		try {
			const envelope = await runTransfer(
				baseRequest({ verb: "upload", local, remote: "dst.txt" }),
			);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toMatchObject({
				op: "upload",
				remote: "dst.txt",
				bytes: 12,
				verified: "size",
				method: "rest",
			});
			expect(envelope.meta.via).toBe("rest-api");
			// A gated success reports its stage, like every other gate (#535).
			expect(envelope.meta.validation).toEqual({
				enabled: true,
				source: "device /file existence probe",
				result: "passed",
				stages: [
					{
						stage: "device",
						source: "device /file existence probe",
						result: "passed",
					},
				],
			});
			const paths = fetchMock.calls.map((c) => new URL(c.url).pathname);
			expect(paths).toEqual([
				"/rest/file/print",
				"/rest/file/get",
				"/rest/file/add",
				"/rest/file/set",
				"/rest/file/print",
			]);
			// the set call carried the .id and contents
			const setBody = JSON.parse(String(fetchMock.calls[3]?.init?.body));
			expect(setBody).toMatchObject({ ".id": "*5", contents: "hello-centrs" });
		} finally {
			fetchMock.restore();
		}
	});

	test("an omitted remote defaults to the local basename", async () => {
		const local = tmpFile("config.rsc", "hello-centrs");
		const fetchMock = mockFetchSequence([
			() => json([]), // findFile pre-add: not present
			() => notFound(), // findFile by pathname: absent (#636)
			() => json({ ret: "*5" }), // add → new id
			() => json({}), // set contents
			() =>
				json([
					{ ".id": "*5", name: "config.rsc", type: ".txt file", size: "12" },
				]), // verify print
		]);
		try {
			// `remote` omitted on upload → derived from the local file name.
			const envelope = await runTransfer(
				baseRequest({ verb: "upload", local, remote: undefined }),
			);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toMatchObject({
				op: "upload",
				remote: "config.rsc",
			});
			const addBody = JSON.parse(String(fetchMock.calls[2]?.init?.body));
			expect(addBody).toMatchObject({ name: "config.rsc", type: "file" });
		} finally {
			fetchMock.restore();
		}
	});

	test("refuses an existing target without --force", async () => {
		const local = tmpFile("up2.txt", "hi");
		const fetchMock = mockFetchSequence([
			() =>
				json([{ ".id": "*7", name: "dst.txt", type: ".txt file", size: "2" }]),
		]);
		try {
			let code = "";
			try {
				await runTransfer(
					baseRequest({ verb: "upload", local, remote: "dst.txt" }),
				);
			} catch (error) {
				code = (error as CentrsError).code;
			}
			expect(code).toBe("usage/target-exists");
			// only the existence probe ran — no add/set
			expect(fetchMock.calls).toHaveLength(1);
		} finally {
			fetchMock.restore();
		}
	});

	test("rejects a >60 KB write over rest before any network call", async () => {
		const local = tmpFile("big.bin", Buffer.alloc(70_000, 1));
		const fetchMock = mockFetchSequence([]);
		try {
			let code = "";
			try {
				await runTransfer(
					baseRequest({
						verb: "upload",
						via: "rest",
						local,
						remote: "big.bin",
					}),
				);
			} catch (error) {
				code = (error as CentrsError).code;
			}
			expect(code).toBe("transport/unsupported-operation");
			expect(fetchMock.calls).toHaveLength(0);
		} finally {
			fetchMock.restore();
		}
	});
});

// ── CDB record via= wiring (#591) ───────────────────────────────────────────

describe("resolveTransferRequest takes the CDB record's via= (#591)", () => {
	const record = (
		via: "ssh" | "rest-api" | "mac-telnet" | "romon" | "snmp",
	): CdbResolution => ({
		target: "127.0.0.1",
		identity: "127.0.0.1",
		username: "admin",
		password: "",
		recordIndex: 3,
		overrides: {
			via: { value: via, source: { kind: "comment-kv", key: "record:3:via" } },
		},
		warnings: [],
	});
	const request = (overrides: Partial<TransferRequest> = {}) =>
		baseRequest({ host: undefined, port: undefined, ...overrides });

	for (const [via, port] of [
		["ssh", 22],
		["rest-api", 80],
	] as const) {
		test(`transfer over ${via} ignores the saved WinBox port`, async () => {
			const resolved = await resolveTransferRequest(request(), HERMETIC_ENV, {
				cdbResolution: { ...record(via), target: "192.0.2.10:8291" },
			});
			expect(resolved.method).toBe(via === "ssh" ? "sftp" : "rest");
			expect(resolved.target.port).toBe(port);
		});
	}

	test("a via=ssh record selects sftp with the record as the source", async () => {
		const resolved = await resolveTransferRequest(request(), HERMETIC_ENV, {
			cdbResolution: record("ssh"),
		});
		expect(resolved.method).toBe("sftp");
		expect(resolved.via).toMatchObject({
			value: "sftp",
			source: { kind: "comment-kv", key: "record:3:via" },
		});
	});

	test("every transport that cannot carry files fails naming the record", async () => {
		for (const via of ["mac-telnet", "romon", "snmp"] as const) {
			let error: CentrsError | undefined;
			try {
				await resolveTransferRequest(request(), HERMETIC_ENV, {
					cdbResolution: record(via),
				});
			} catch (caught) {
				error = caught as CentrsError;
			}
			expect({
				via,
				code: error?.code,
				source: error?.context?.["source"],
			}).toEqual({
				via,
				code: "settings/invalid-via",
				source: "record:3:via",
			});
		}
	});

	test("a via=rest-api record over the write cap names the record", async () => {
		const local = tmpFile("big-591.bin", Buffer.alloc(70_000, 1));
		const fetchMock = mockFetchSequence([]);
		try {
			const envelope = await transferEnvelope(
				request({ verb: "upload", local, remote: "big.bin" }),
				HERMETIC_ENV,
				{ cdbResolution: record("rest-api") },
			);
			expect(envelope.ok).toBe(false);
			if (envelope.ok) return;
			expect(envelope.error.code).toBe("transport/unsupported-operation");
			expect(envelope.error.remediation).toContain("--via sftp");
			expect(envelope.error.remediation).toContain("record:3:via");
			expect(fetchMock.calls).toHaveLength(0);
		} finally {
			fetchMock.restore();
		}
	});
});

// ── error envelopes (#391) ───────────────────────────────────────────────────

describe("transfer error envelopes keep what resolution found (#391)", () => {
	const SECRET = "hidden-transfer-pw";

	test("a failure after resolution carries target, via, sources and auth provenance", async () => {
		const local = tmpFile("big-391.bin", Buffer.alloc(70_000, 1));
		const fetchMock = mockFetchSequence([]);
		try {
			const envelope = await transferEnvelope(
				baseRequest({
					verb: "upload",
					via: "rest",
					local,
					remote: "big.bin",
					password: SECRET,
				}),
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(false);
			if (envelope.ok) return;
			expect(envelope.error.code).toBe("transport/unsupported-operation");
			expect(envelope.meta.target).toMatchObject({
				input: "router1",
				host: "127.0.0.1",
				port: 9999,
			});
			expect(envelope.meta.via).toBe("rest-api");
			expect(envelope.meta.settings).toMatchObject({
				host: { kind: "cli" },
				port: { kind: "cli" },
				username: { kind: "cli" },
				password: { kind: "cli" },
			});
			expect(envelope.meta.operation).toMatchObject({
				op: "upload",
				method: "rest",
				auth: { username: "admin", passwordProvided: true },
			});
			expect(envelope.meta.validation).toEqual({
				enabled: true,
				source: "device /file existence probe",
			});
			expect(JSON.stringify(envelope)).not.toContain(SECRET);
			expect(fetchMock.calls).toHaveLength(0);
		} finally {
			fetchMock.restore();
		}
	});

	test("a failure before resolution keeps the minimal input-only envelope", async () => {
		const envelope = await transferEnvelope(
			{ verb: "upload", targetInput: "router1", password: SECRET },
			HERMETIC_ENV,
		);
		expect(envelope.ok).toBe(false);
		if (envelope.ok) return;
		expect(envelope.error.code).toBe("usage/conflicting-flags");
		expect(envelope.meta).toEqual({
			target: { input: "router1" },
			via: null,
			settings: {},
		});
	});

	test("the CLI renders the resolved envelope on a post-resolution failure", async () => {
		const local = tmpFile("big-391-cli.bin", Buffer.alloc(70_000, 1));
		const errLines: string[] = [];
		const origErr = console.error;
		console.error = (...a: unknown[]) => {
			errLines.push(a.map(String).join(" "));
		};
		try {
			const code = await runTransferCli([
				"router",
				"upload",
				local,
				"big.bin",
				"--via",
				"rest",
				"--host",
				"127.0.0.1",
				"--port",
				"9999",
				"--username",
				"admin",
				"--password",
				SECRET,
				"--json",
			]);
			expect(code).toBe(1);
			const text = errLines.join("\n");
			expect(text).not.toContain(SECRET);
			const envelope = JSON.parse(text);
			expect(envelope.error.code).toBe("transport/unsupported-operation");
			expect(envelope.meta.via).toBe("rest-api");
			expect(envelope.meta.target.host).toBe("127.0.0.1");
			expect(envelope.meta.settings.password).toEqual({
				kind: "cli",
				key: "password",
			});
		} finally {
			console.error = origErr;
		}
	});
});

describe("sftp auth failure tips (#391)", () => {
	async function sftpAuthError(sshKey = "/k"): Promise<CentrsError> {
		const client = new SftpClient({
			host: "127.0.0.1",
			port: 22,
			username: "admin",
			sshKey,
			...(sshKey ? { password: { read: () => "unused" } } : {}),
			timeoutMs: 1000,
			runner: async () => ({
				exitCode: 255,
				stdout: "",
				stderr: "admin@127.0.0.1: Permission denied (publickey,password).",
			}),
		});
		return client.stat("x").then(
			() => {
				throw new Error("expected auth/failed");
			},
			(error: CentrsError) => error,
		);
	}

	test("a resolved password is named as not sent, with a password transport tip", async () => {
		const resolved = await resolveTransferRequest(
			baseRequest({ via: "sftp", password: undefined }),
			{ ...HERMETIC_ENV, CENTRS_PASSWORD: "from-env" },
		);
		const envelope = buildTransferErrorEnvelopeFromResolved(
			resolved,
			await sftpAuthError(),
		);
		expect(envelope.error.code).toBe("auth/failed");
		expect(envelope.meta.via).toBe("ssh");
		expect(envelope.meta.operation?.auth).toEqual({
			username: "admin",
			passwordProvided: true,
		});
		expect(envelope.tips.map((tip) => tip.code)).toEqual([
			"tip/sftp-password-not-used",
			"tip/transfer-password-transport",
		]);
		expect(envelope.tips[0]?.message).toContain("env CENTRS_PASSWORD");
		// The explicit --port is the SSH port; the rest re-run must not reuse it.
		expect(envelope.tips[1]?.fix).toContain(
			"Port 9999 (from cli port) is the SSH port",
		);
		expect(JSON.stringify(envelope)).not.toContain("from-env");
	});

	test("the password-transport tip is left out for an upload over the write cap", async () => {
		const local = tmpFile("big-391-tip.bin", Buffer.alloc(70_000, 1));
		const resolved = await resolveTransferRequest(
			baseRequest({ verb: "upload", via: "sftp", local, password: "pw" }),
			HERMETIC_ENV,
		);
		const envelope = buildTransferErrorEnvelopeFromResolved(
			resolved,
			await sftpAuthError(),
		);
		expect(envelope.tips.map((tip) => tip.code)).toEqual([
			"tip/sftp-password-not-used",
		]);
	});

	test("a post-login permission refusal adds no password tips", async () => {
		const resolved = await resolveTransferRequest(
			baseRequest({ via: "sftp", password: "pw" }),
			HERMETIC_ENV,
		);
		const client = new SftpClient({
			host: "127.0.0.1",
			port: 22,
			username: "admin",
			timeoutMs: 1000,
			runner: async () => ({
				exitCode: 1,
				stdout: "",
				stderr: 'dest open "/x.txt": Permission denied',
			}),
		});
		const error = await client.put("/tmp/x", "x.txt").catch((e) => e);
		const envelope = buildTransferErrorEnvelopeFromResolved(resolved, error);
		expect(envelope.error.code).toBe("routeros/command-failed");
		expect(envelope.tips).toEqual([]);
	});

	test("no password, or a non-auth failure, adds no tips", async () => {
		const noPassword = await resolveTransferRequest(
			baseRequest({ via: "sftp", password: undefined }),
			HERMETIC_ENV,
		);
		expect(
			buildTransferErrorEnvelopeFromResolved(noPassword, await sftpAuthError())
				.tips,
		).toEqual([]);
		const withPassword = await resolveTransferRequest(
			baseRequest({ via: "sftp", password: "pw" }),
			HERMETIC_ENV,
		);
		const timeout = new CentrsError({
			code: "transport/timeout",
			summary: "timed out",
			remediation: "retry",
		});
		expect(
			buildTransferErrorEnvelopeFromResolved(withPassword, timeout).tips,
		).toEqual([]);
	});

	test("the remediation names the key source and the password policy as separate facts", async () => {
		const agent = await sftpAuthError("");
		expect(agent.remediation).toContain(
			"Tried keys from the SSH agent and OpenSSH configuration.",
		);
		expect(agent.remediation).toContain("`ssh` policy");
		expect(agent.remediation).not.toContain("`ftp`");
		expect(agent.remediation).toContain("/user/ssh-keys print");
		expect(agent.remediation).toContain(
			"`/ip/ssh password-authentication` (default `yes-if-no-key`)",
		);
		expect(agent.context).toMatchObject({
			sshKeySelected: false,
			loginsTried: ["agent-or-config"],
		});
		const selected = await sftpAuthError("/tmp/id_ed25519");
		expect(selected.remediation).toContain("Tried the selected SSH key.");
		expect(selected.context).toMatchObject({
			sshKeySelected: true,
			loginsTried: ["ssh-key"],
			passwordNotSent: "ssh-key-selected",
		});
	});
});

// ── orchestration: download small ────────────────────────────────────────────

// #636: `/file print` omits the children of a container root, but a direct
// `/file/get .id=<pathname>` answers for them (CHR 7.25.1 and 7.24.6).
describe("transfer: files /file print does not list (#636)", () => {
	const HIDDEN = "probe-root/tmp/probe.txt";
	const bodyOf = (call: { init: RequestInit | undefined } | undefined) =>
		JSON.parse(String(call?.init?.body));
	const pathsOf = (calls: Array<{ url: string }>) =>
		calls.map((c) => new URL(c.url).pathname);

	test("upload --force overwrites a hidden file by pathname, then verifies its size", async () => {
		const local = tmpFile("hidden-up.txt", "hello-centrs");
		const fetchMock = mockFetchSequence([
			() => json([]), // print: no row
			() => json({ ret: "48" }), // get by pathname: exists, 48 B
			() => json({}), // set contents
			() => json([]), // verify print: still no row
			() => json({ ret: "12" }), // verify get by pathname
		]);
		try {
			const envelope = await runTransfer(
				baseRequest({ verb: "upload", local, remote: HIDDEN, force: true }),
			);
			expect(envelope.data).toMatchObject({ bytes: 12, verified: "size" });
			expect(pathsOf(fetchMock.calls)).toEqual([
				"/rest/file/print",
				"/rest/file/get",
				"/rest/file/set",
				"/rest/file/print",
				"/rest/file/get",
			]);
			expect(bodyOf(fetchMock.calls[1])).toEqual({
				".id": HIDDEN,
				"value-name": "size",
			});
			expect(bodyOf(fetchMock.calls[2])).toMatchObject({
				".id": HIDDEN,
				contents: "hello-centrs",
			});
		} finally {
			fetchMock.restore();
		}
	});

	test("upload without --force refuses an existing hidden file", async () => {
		const local = tmpFile("hidden-up2.txt", "hi");
		const fetchMock = mockFetchSequence([
			() => json([]),
			() => json({ ret: "48" }),
		]);
		try {
			let code = "";
			try {
				await runTransfer(
					baseRequest({ verb: "upload", local, remote: HIDDEN }),
				);
			} catch (error) {
				code = (error as CentrsError).code;
			}
			expect(code).toBe("usage/target-exists");
			expect(fetchMock.calls).toHaveLength(2);
		} finally {
			fetchMock.restore();
		}
	});

	test("download reads a hidden file by pathname and verifies its size", async () => {
		const out = join(TMP, "hidden-down.txt");
		const fetchMock = mockFetchSequence([
			() => json([]),
			() => json({ ret: "12" }),
			() => json({ ret: "hello-centrs" }),
		]);
		try {
			const envelope = await runTransfer(
				baseRequest({ verb: "download", remote: HIDDEN, local: out }),
			);
			expect(envelope.data).toMatchObject({ bytes: 12, verified: "size" });
			expect(readFileSync(out, "utf8")).toBe("hello-centrs");
			expect(bodyOf(fetchMock.calls[2])).toMatchObject({
				".id": HIDDEN,
				"value-name": "contents",
			});
		} finally {
			fetchMock.restore();
		}
	});

	test("a download RouterOS reports no size for is not size-verified, and writes nothing", async () => {
		const out = join(TMP, "hidden-no-size.txt");
		const fetchMock = mockFetchSequence([
			() => json([]),
			() => json({ ret: "" }), // get by pathname: exists, no size
			() => json({ ret: "hello-centrs" }),
		]);
		try {
			let error: CentrsError | undefined;
			try {
				await runTransfer(
					baseRequest({ verb: "download", remote: HIDDEN, local: out }),
				);
			} catch (caught) {
				error = caught as CentrsError;
			}
			expect(error?.code).toBe("transport/incomplete-transfer");
			expect(error?.summary).toContain("reports no size");
			expect(existsSync(out)).toBe(false);
		} finally {
			fetchMock.restore();
		}
	});

	test("remove addresses a hidden file by pathname", async () => {
		const fetchMock = mockFetchSequence([
			() => json([]),
			() => json({ ret: "12" }),
			() => json({}),
		]);
		try {
			await runTransfer(baseRequest({ verb: "remove", remote: HIDDEN }));
			expect(pathsOf(fetchMock.calls)[2]).toBe("/rest/file/remove");
			expect(bodyOf(fetchMock.calls[2])).toEqual({ ".id": HIDDEN });
		} finally {
			fetchMock.restore();
		}
	});

	test("an upload RouterOS cannot find afterwards is not reported as size-verified", async () => {
		const local = tmpFile("vanish.txt", "hello-centrs");
		const fetchMock = mockFetchSequence([
			() => json([]),
			() => notFound(),
			() => json({ ret: "*5" }),
			() => json({}),
			() => json([]), // verify print: no row
			() => notFound(), // verify get: absent
		]);
		try {
			let error: CentrsError | undefined;
			try {
				await runTransfer(
					baseRequest({ verb: "upload", local, remote: "vanish.txt" }),
				);
			} catch (caught) {
				error = caught as CentrsError;
			}
			expect(error?.code).toBe("transport/incomplete-transfer");
			expect(error?.summary).toContain("no file named vanish.txt");
		} finally {
			fetchMock.restore();
		}
	});

	test("a pathname probe error that is not absence propagates", async () => {
		const fetchMock = mockFetchSequence([
			() => json([]),
			() =>
				new Response(
					JSON.stringify({
						error: 400,
						message: "Bad Request",
						detail: "not enough permissions (9)",
					}),
					{ status: 400 },
				),
		]);
		try {
			let code = "";
			try {
				await runTransfer(
					baseRequest({
						verb: "download",
						remote: HIDDEN,
						local: join(TMP, "perm"),
					}),
				);
			} catch (error) {
				code = (error as CentrsError).code;
			}
			expect(code).toBe("routeros/permission-denied");
		} finally {
			fetchMock.restore();
		}
	});
});

describe("transfer download (rest)", () => {
	test("reads contents and writes the local file", async () => {
		const out = join(TMP, "down.txt");
		const fetchMock = mockFetchSequence([
			() =>
				json([{ ".id": "*9", name: "src.txt", type: ".txt file", size: "12" }]),
			() => json({ ret: "hello-centrs" }),
		]);
		try {
			const envelope = await runTransfer(
				baseRequest({ verb: "download", remote: "src.txt", local: out }),
			);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toMatchObject({ op: "download", bytes: 12 });
			expect(readFileSync(out, "utf8")).toBe("hello-centrs");
			const paths = fetchMock.calls.map((c) => new URL(c.url).pathname);
			expect(paths).toEqual(["/rest/file/print", "/rest/file/get"]);
		} finally {
			fetchMock.restore();
		}
	});

	// #406: decided as `curl -o` / `scp` — the local file is replaced, no --force.
	test("replaces an existing local file without --force", async () => {
		const out = tmpFile("existing.txt", "precious local");
		const fetchMock = mockFetchSequence([
			() =>
				json([{ ".id": "*9", name: "src.txt", type: ".txt file", size: "12" }]),
			() => json({ ret: "hello-centrs" }),
		]);
		try {
			await runTransfer(
				baseRequest({ verb: "download", remote: "src.txt", local: out }),
			);
			expect(readFileSync(out, "utf8")).toBe("hello-centrs");
		} finally {
			fetchMock.restore();
		}
	});

	test("a missing remote file is a routeros error", async () => {
		const fetchMock = mockFetchSequence([() => json([]), () => notFound()]);
		try {
			let code = "";
			try {
				await runTransfer(
					baseRequest({
						verb: "download",
						remote: "nope.txt",
						local: join(TMP, "x"),
					}),
				);
			} catch (error) {
				code = (error as CentrsError).code;
			}
			expect(code).toBe("routeros/command-failed");
		} finally {
			fetchMock.restore();
		}
	});

	test("a short read fails verification with transport/incomplete-transfer", async () => {
		const out = join(TMP, "short.txt");
		const fetchMock = mockFetchSequence([
			// device claims 99 bytes…
			() =>
				json([{ ".id": "*9", name: "src.txt", type: ".txt file", size: "99" }]),
			// …but only 12 come back
			() => json({ ret: "hello-centrs" }),
		]);
		try {
			let code = "";
			try {
				await runTransfer(
					baseRequest({ verb: "download", remote: "src.txt", local: out }),
				);
			} catch (error) {
				code = (error as CentrsError).code;
			}
			expect(code).toBe("transport/incomplete-transfer");
			// fail-before-write: the short read must not clobber the local sink.
			expect(existsSync(out)).toBe(false);
		} finally {
			fetchMock.restore();
		}
	});

	// #403: a destination centrs cannot write was `internal/unhandled` (ENOENT) after
	// the whole remote read. It is now a typed error before any device call.
	// A file used as a parent directory makes `statSync` throw ENOTDIR, which
	// `throwIfNoEntry` does not cover (nor EACCES / ELOOP).
	const notADir = tmpFile("not-a-dir", "x");
	for (const [label, local] of [
		["a missing parent directory", join(TMP, "no-such-dir", "a.tsv")],
		["an existing directory", TMP],
		["a parent path through a file", join(notADir, "sub", "a.tsv")],
	] as const) {
		test(`${label} fails before any device call`, async () => {
			const fetchMock = mockFetchSequence([]);
			try {
				let error: CentrsError | undefined;
				try {
					await runTransfer(
						baseRequest({ verb: "download", remote: "a.tsv", local }),
					);
				} catch (caught) {
					error = caught as CentrsError;
				}
				expect(error?.code).toBe("input/local-destination");
				expect(error?.context).toMatchObject({ local });
				expect(fetchMock.calls).toHaveLength(0);
			} finally {
				fetchMock.restore();
			}
		});
	}
});

// #404: file contents are bytes. RouterOS sends and stores them raw on both
// wires (CHR 7.23.7 + 7.24.5); the UTF-8 round-trip turned 2,842 bytes into
// 3,422 on download and 5,078 on upload.
describe("transfer binary contents over rest (#404)", () => {
	const bytes = Buffer.from([0xff, 0x80, 0x00, 0x41]);
	const fileRow = (name: string, size: number) =>
		json([{ ".id": "*9", name, type: "file", size: String(size) }]);

	test("upload sends the file's bytes", async () => {
		const local = tmpFile("bin-up.bin", bytes);
		const fetchMock = mockFetchSequence([
			() => json([]),
			() => notFound(),
			() => json({ ret: "*9" }),
			() => json({}),
			() => fileRow("bin.bin", 4),
		]);
		try {
			await runTransfer(
				baseRequest({ verb: "upload", local, remote: "bin.bin" }),
			);
			const body = Buffer.from(fetchMock.calls[3]?.init?.body as Uint8Array);
			expect(body.includes(Buffer.from([0xff, 0x80]))).toBe(true);
			expect(body.includes(Buffer.from([0xc3]))).toBe(false);
		} finally {
			fetchMock.restore();
		}
	});

	test("download writes the device's bytes", async () => {
		const out = join(TMP, "bin-down.bin");
		const fetchMock = mockFetchSequence([
			() => fileRow("bin.bin", 4),
			() =>
				new Response(
					Buffer.concat([
						Buffer.from('{"ret":"'),
						Buffer.from([0xff, 0x80]),
						Buffer.from('\\u0000A"}'),
					]),
				),
		]);
		try {
			await runTransfer(
				baseRequest({ verb: "download", remote: "bin.bin", local: out }),
			);
			expect(readFileSync(out).equals(bytes)).toBe(true);
		} finally {
			fetchMock.restore();
		}
	});

	test("a chunked read names a non-ASCII file by its UTF-8 bytes", async () => {
		const out = join(TMP, "bin-big.bin");
		const name = "café.bin";
		const big = Buffer.alloc(60_001, 0x80);
		const fetchMock = mockFetchSequence([
			() => fileRow(name, big.byteLength),
			() =>
				new Response(
					Buffer.concat([
						Buffer.from('[{"data":"'),
						big.subarray(0, 32_768),
						Buffer.from('"}]'),
					]),
				),
			() =>
				new Response(
					Buffer.concat([
						Buffer.from('[{"data":"'),
						big.subarray(32_768),
						Buffer.from('"}]'),
					]),
				),
		]);
		try {
			await runTransfer(
				baseRequest({ verb: "download", remote: name, local: out }),
			);
			expect(readFileSync(out).equals(big)).toBe(true);
			const body = Buffer.from(fetchMock.calls[1]?.init?.body as Uint8Array);
			expect(body.includes(Buffer.from(`"file":"${name}"`, "utf8"))).toBe(true);
			const second = JSON.parse(
				Buffer.from(fetchMock.calls[2]?.init?.body as Uint8Array).toString(
					"latin1",
				),
			);
			expect(second.offset).toBe("32768");
		} finally {
			fetchMock.restore();
		}
	});
});

// ── CLI: stdin/stdout positional `-` (examples 9/10, deferred from CHR) ───────

describe("transfer CLI piping", () => {
	test("download to `-` puts bytes on stdout and the envelope on stderr", async () => {
		// `-` must parse as the stdout positional, not be rejected as a flag; and
		// the success envelope must not interleave with the piped file bytes.
		const fetchMock = mockFetchSequence([
			() =>
				json([{ ".id": "*1", name: "src.txt", type: ".txt file", size: "5" }]),
			() => json({ ret: "hello" }),
		]);
		const stdoutChunks: string[] = [];
		const errLines: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);
		const origErr = console.error;
		process.stdout.write = ((chunk: unknown) => {
			stdoutChunks.push(
				typeof chunk === "string"
					? chunk
					: Buffer.from(chunk as Uint8Array).toString("utf8"),
			);
			return true;
		}) as typeof process.stdout.write;
		console.error = (...a: unknown[]) => {
			errLines.push(a.map(String).join(" "));
		};
		try {
			const code = await runTransferCli([
				"router",
				"download",
				"src.txt",
				"-",
				"--host",
				"127.0.0.1",
				"--port",
				"9999",
				"--username",
				"admin",
			]);
			expect(code).toBe(0);
			expect(stdoutChunks.join("")).toBe("hello"); // only the file bytes
			expect(errLines.join("\n")).toContain("download ok"); // envelope off stdout
		} finally {
			process.stdout.write = origWrite;
			console.error = origErr;
			fetchMock.restore();
		}
	});
});

// ── orchestration: list + filters ────────────────────────────────────────────

describe("transfer list", () => {
	const rows = [
		{ ".id": "*1", name: "a.txt", type: ".txt file", size: "10" },
		{ ".id": "*2", name: "logs", type: "directory" },
		{ ".id": "*3", name: "b.rsc", type: ".rsc file", size: "20" },
	];

	test("returns the /file rows", async () => {
		const fetchMock = mockFetchSequence([() => json(rows)]);
		try {
			const envelope = await runTransfer(baseRequest({ verb: "list" }));
			expect(Array.isArray(envelope.data)).toBe(true);
			expect(envelope.data).toHaveLength(3);
			expect(new URL(String(fetchMock.calls[0]?.url)).pathname).toBe(
				"/rest/file/print",
			);
			// list runs no existence probe, so it is not a gate (#535 review).
			expect(fetchMock.calls).toHaveLength(1);
			expect(envelope.meta.validation).toEqual({ enabled: false });
		} finally {
			fetchMock.restore();
		}
	});

	test("a failed list claims no existence probe either (#535 review)", async () => {
		const fetchMock = mockFetchSequence([
			() =>
				new Response(JSON.stringify({ error: 500, message: "boom" }), {
					status: 500,
				}),
		]);
		try {
			const envelope = await transferEnvelope(
				baseRequest({ verb: "list" }),
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(false);
			expect(envelope.meta.validation).toEqual({ enabled: false });
		} finally {
			fetchMock.restore();
		}
	});

	test("--type file excludes directories", async () => {
		const fetchMock = mockFetchSequence([() => json(rows)]);
		try {
			const envelope = await runTransfer(
				baseRequest({ verb: "list", type: "file" }),
			);
			const names = (envelope.data as Record<string, unknown>[]).map(
				(r) => r["name"],
			);
			expect(names).toEqual(["a.txt", "b.rsc"]);
		} finally {
			fetchMock.restore();
		}
	});

	test("--name glob filters by name", async () => {
		const fetchMock = mockFetchSequence([() => json(rows)]);
		try {
			const envelope = await runTransfer(
				baseRequest({ verb: "list", name: "*.rsc" }),
			);
			const names = (envelope.data as Record<string, unknown>[]).map(
				(r) => r["name"],
			);
			expect(names).toEqual(["b.rsc"]);
		} finally {
			fetchMock.restore();
		}
	});
});

describe("--verify checksum fallback warning (#664)", () => {
	function backendWith(row: FileRow, bytes: Buffer): FileBackend {
		return {
			listFiles: async () => [],
			findFile: async () => row,
			writeFile: async () => {},
			readFile: async () => bytes,
			removeFile: async () => {},
			makeDir: async () => {},
			copyFile: async () => {},
			close: async () => {},
		};
	}

	async function checksumWarning(
		via: string,
		row: FileRow,
	): Promise<string | undefined> {
		const resolved = await resolveTransferRequest(
			baseRequest({
				verb: "download",
				via,
				remote: "a.txt",
				local: join(TMP, `checksum-${via}.txt`),
				verify: "checksum",
			}),
			HERMETIC_ENV,
		);
		const envelope = await runResolvedTransfer(
			resolved,
			backendWith(row, Buffer.from("abc")),
		);
		return envelope.warnings?.find(
			(warning) => warning.code === "transport/checksum-unavailable",
		)?.message;
	}

	test("rest says it compared sizes", async () => {
		expect(
			await checksumWarning("rest", { id: "*1", name: "a.txt", size: 3 }),
		).toContain("comparing sizes instead");
	});

	test("sftp, which reports no size, says nothing was compared", async () => {
		const message = await checksumWarning("sftp", {
			id: "a.txt",
			name: "a.txt",
		});
		expect(message).toContain("nothing was compared");
		expect(message).not.toContain("comparing sizes");
	});
});

// cleanup the temp dir once the process exits
process.on("exit", () => {
	try {
		rmSync(TMP, { recursive: true, force: true });
	} catch {
		// best effort
	}
});
