import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { apiEnvelope } from "../../src/api.ts";
import type { CentrsError } from "../../src/errors.ts";
import { executeEnvelope } from "../../src/execute.ts";
import { executeCmr } from "../../src/execute-cmr.ts";
import { explainLiveEnvelope } from "../../src/explain-live.ts";
import { retrieve } from "../../src/retrieve.ts";
import { retrieveWait } from "../../src/retrieve-wait.ts";
import {
	CMR_LAB_FLOOR,
	EXECUTE_AS_STRING_TRAPS_AT_SCRIPT_END_SINCE,
	exampleIds,
	isChrIntegrationEnabled,
	PRINT_ORDER_BY_SINCE,
	readEnv,
	recordIntegrationEvidence,
	routerOsAtLeast,
	splitQuickChrAuth,
	startIntegrationChr,
	VALIDATION_REJECT_CODES,
} from "./chr.ts";
import { runCliProcess } from "./cli-process.ts";
import {
	DIAGNOSTIC_TEXT_SCRIPTS,
	parseRejections,
} from "./parse-check-cases.ts";

const runFastIntegration = isChrIntegrationEnabled();
const describeFast = runFastIntegration ? describe : describe.skip;

interface ExecuteSuccessEnvelope {
	ok: true;
	data: Record<string, unknown> | string;
	meta: {
		via: string;
		validation?: {
			source?: string;
			syntax?: boolean;
			semantic?: boolean;
			enabled?: boolean;
		};
	};
}

interface ExecuteFailureEnvelope {
	ok: false;
	error: {
		code?: string;
		cause?: unknown;
		context?: Record<string, unknown>;
		position?: { line: number; column: number };
	};
	meta: {
		via: string | null;
		validation?: {
			enabled?: boolean;
			source?: string;
			result?: string;
			syntax?: boolean;
			semantic?: boolean;
			stages?: readonly {
				stage: string;
				source: string;
				result: string;
				reason?: string;
			}[];
		};
	};
}

function expectExecuteSuccess(
	envelope: Awaited<ReturnType<typeof executeEnvelope>>,
	via: "rest-api" | "native-api",
): ExecuteSuccessEnvelope {
	expect(envelope.ok).toBe(true);
	expect(envelope.meta.via).toBe(via);
	return envelope as ExecuteSuccessEnvelope;
}

function expectExecuteFailure(
	envelope: Awaited<ReturnType<typeof executeEnvelope>>,
	via: "rest-api" | "native-api",
	code: string | readonly string[],
): ExecuteFailureEnvelope {
	expect(envelope.ok).toBe(false);
	expect(envelope.meta.via).toBe(via);
	const failure = envelope as ExecuteFailureEnvelope;
	const acceptable: readonly string[] =
		typeof code === "string" ? [code] : code;
	expect(acceptable).toContain(failure.error.code ?? "");
	return failure;
}

async function readAddressById(args: {
	targetInput: string;
	via: "rest-api" | "native-api";
	port?: number;
	username: string;
	password: string;
	id: string;
}): Promise<Record<string, unknown> | undefined> {
	const envelope = await retrieve({
		targetInput: args.targetInput,
		path: "/ip/address",
		via: args.via,
		port: args.port,
		username: args.username,
		password: args.password,
	});
	expect(envelope.ok).toBe(true);
	const rows = Array.isArray(envelope.data) ? envelope.data : [];
	return rows.find(
		(row): row is Record<string, unknown> =>
			typeof row === "object" &&
			row !== null &&
			(row as Record<string, unknown>)[".id"] === args.id,
	);
}

async function ensureNoAddressWithComment(args: {
	targetInput: string;
	via: "rest-api" | "native-api";
	port?: number;
	username: string;
	password: string;
	comment: string;
}): Promise<void> {
	const envelope = await retrieve({
		targetInput: args.targetInput,
		path: "/ip/address",
		via: args.via,
		port: args.port,
		username: args.username,
		password: args.password,
	});
	expect(envelope.ok).toBe(true);
	const rows = Array.isArray(envelope.data) ? envelope.data : [];
	expect(
		rows.some(
			(row) =>
				typeof row === "object" &&
				row !== null &&
				(row as Record<string, unknown>)["comment"] === args.comment,
		),
	).toBe(false);
}

function idFromData(data: Record<string, unknown> | string): string {
	expect(typeof data).toBe("object");
	const record = data as Record<string, unknown>;
	const id = record[".id"] ?? record["ret"];
	expect(id).toMatch(/^\*[0-9A-F]+$/i);
	return String(id);
}

describeFast("execute against CHR", () => {
	test("runs rest-api execute examples 1-11", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const chr = started.chr;
		try {
			const auth = splitQuickChrAuth(
				readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
			);
			const base = {
				targetInput: chr.restUrl,
				via: "rest-api" as const,
				username: auth.username,
				password: auth.password,
			};

			const add = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command:
						'/ip/address/add address=198.51.100.10/32 interface=ether1 comment="centrs-execute-rest"',
					yes: true,
				}),
				"rest-api",
			);
			expect(add.meta.validation?.source).toContain(":put [:parse");
			expect(add.meta.validation?.source).toContain("/console/inspect");
			const id = idFromData(add.data);

			const set = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: `/ip/address/set numbers=${id} comment=centrs-execute-rest-set`,
					yes: true,
				}),
				"rest-api",
			);
			expect(set.data).toBeDefined();
			expect(await readAddressById({ ...base, id })).toMatchObject({
				comment: "centrs-execute-rest-set",
			});

			expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: `/ip/address/remove numbers=${id}`,
					yes: true,
				}),
				"rest-api",
			);
			expect(await readAddressById({ ...base, id })).toBeUndefined();

			const script = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command:
						":local a true; :if ($a = true) do={:put [/system/identity/get name]}",
				}),
				"rest-api",
			);
			// Assert the `:put [...]` script returned the *live* identity rather than a
			// hard-coded "CHR": the default identity is version/image-dependent
			// (e.g. "MikroTik" on 7.21.4 long-term, not "CHR"). (JG-14.)
			const liveIdentity =
				((await chr.rest("/system/identity")) as Record<string, string>)[
					"name"
				] ?? "";
			expect(liveIdentity.length).toBeGreaterThan(0);
			expect(JSON.stringify(script.data)).toContain(liveIdentity);
			expect(script.meta.validation?.syntax).toBe(true);
			expect(script.meta.validation).not.toHaveProperty("semantic");

			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command: '/ip/address/add address="unterminated interface=ether1',
					yes: true,
				}),
				"rest-api",
				"validation/syntax",
			);

			const semantic = expectExecuteFailure(
				await executeEnvelope({
					...base,
					command:
						"/ip/address/add address=198.51.100.11/32 interface=ether1 no-such-arg=x",
					yes: true,
				}),
				"rest-api",
				VALIDATION_REJECT_CODES,
			);
			// The offending parameter name is only surfaced when RouterOS reports it as
			// a `bad parameter` (≥ 7.23, via /console/inspect). On ≤ 7.21.x the `:parse`
			// syntax gate rejects it generically first, so there is no parameter. (JG-14.)
			if (semantic.error.code === "validation/unknown-attribute") {
				expect(semantic.error.context?.["parameter"]).toBe("no-such-arg");
			}
			// GH#435: a name-level rejection keeps `syntax: true`; the ≤ 7.21.x
			// generic `:parse` rejection is a syntax refusal.
			expect({
				syntax: semantic.meta.validation?.syntax,
				semantic: semantic.meta.validation?.semantic,
			}).toEqual(
				semantic.error.code === "validation/unknown-attribute"
					? { syntax: true, semantic: false }
					: { syntax: false, semantic: undefined },
			);
			await ensureNoAddressWithComment({ ...base, comment: "missing-confirm" });

			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command: ':error "centrs execute fixture trap"',
				}),
				"rest-api",
				"routeros/command-failed",
			);

			expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: ':put "requires rest execute"',
				}),
				"rest-api",
			);

			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command:
						'/ip/address/add address=198.51.100.12/32 interface=ether1 comment="missing-confirm"',
					stdinIsTty: false,
				}),
				"rest-api",
				"usage/confirmation-required",
			);
			await ensureNoAddressWithComment({ ...base, comment: "missing-confirm" });

			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command:
						'/ip/address/add address=198.51.100.13/32 interface=ether1 comment="tty-confirm-no"',
					stdinIsTty: true,
					confirm: async () => false,
				}),
				"rest-api",
				"usage/confirmation-required",
			);
			const ttyAdd = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command:
						'/ip/address/add address=198.51.100.13/32 interface=ether1 comment="tty-confirm"',
					stdinIsTty: true,
					confirm: async () => true,
				}),
				"rest-api",
			);
			await executeEnvelope({
				...base,
				command: `/ip/address/remove numbers=${idFromData(ttyAdd.data)}`,
				yes: true,
			});

			// W1/W2 — transport mode never decides safety. Selector/positional
			// commands stay script-mode, while disable is a non-CRUD verb; all are
			// confirmation-gated before any device call (GH#366).
			const gated = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command:
						'/ip/address/add address=198.51.100.15/32 interface=ether1 comment="centrs-write-gate"',
					yes: true,
				}),
				"rest-api",
			);
			const gatedId = idFromData(gated.data);
			for (const command of [
				"/ip/address/remove [find comment=centrs-write-gate]",
				`/ip/address/remove ${gatedId}`,
				`/ip/address/disable numbers=${gatedId}`,
			]) {
				expectExecuteFailure(
					await executeEnvelope({ ...base, command, stdinIsTty: false }),
					"rest-api",
					"usage/confirmation-required",
				);
				expect(await readAddressById({ ...base, id: gatedId })).toBeDefined();
			}
			await executeEnvelope({
				...base,
				command: `/ip/address/remove numbers=${gatedId}`,
				yes: true,
			});

			// W3 — space-separated menu reads run without `--yes`; an unlearned
			// command ahead of a read-verb argument is still gated (GH#367 regression).
			for (const command of [
				"/system identity print",
				"/ip address print where comment=centrs-write-gate",
				":put [/system identity get name]",
			]) {
				expectExecuteSuccess(
					await executeEnvelope({ ...base, command, stdinIsTty: false }),
					"rest-api",
				);
			}
			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command: "/user expire-password print",
					stdinIsTty: false,
				}),
				"rest-api",
				"usage/confirmation-required",
			);

			// W4 — pure script functions are reads (#458): the field run's
			// structured read needs no `--yes`; `:serialize file-name=` creates a
			// device file, so it is gated before dispatch.
			const serialized = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command:
						":put [:serialize to=json [/system/resource/print as-value]]",
					stdinIsTty: false,
				}),
				"rest-api",
			);
			const resource = JSON.parse(
				String((serialized.data as { ret?: unknown }).ret),
			) as { version?: unknown };
			expect(String(resource.version)).toStartWith(chr.state.version);
			for (const command of [
				":delay 1s; :put done",
				":retry command={:put [:timestamp]} max=1 delay=1s",
			]) {
				expectExecuteSuccess(
					await executeEnvelope({ ...base, command, stdinIsTty: false }),
					"rest-api",
				);
			}
			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command: ":serialize to=json value=1 file-name=centrs-w4",
					stdinIsTty: false,
				}),
				"rest-api",
				"usage/confirmation-required",
			);

			// R1/R2 — RouterOS can carry a post-validation runtime rejection in
			// HTTP-200 `ret`. The gate remains passed; the overall envelope fails.
			const invalidCertificate = expectExecuteFailure(
				await executeEnvelope({
					...base,
					command: "/ip/service/set www-ssl certificate=nope",
					yes: true,
				}),
				"rest-api",
				"routeros/invalid-value",
			);
			expect(invalidCertificate.meta.validation?.result).toBe("passed");
			expect(
				invalidCertificate.meta.validation?.stages?.map(
					(stage) => stage.result,
				),
			).toEqual(["passed", "passed"]);
			expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: ':put "status: no such item appears in ordinary output"',
				}),
				"rest-api",
			);
			const permissionProse =
				"not enough permissions (9) is an example from the manual";
			const permissionOutput = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: `:put "${permissionProse}"`,
				}),
				"rest-api",
			);
			expect((permissionOutput.data as { ret: string }).ret.trim()).toBe(
				permissionProse,
			);
			await executeEnvelope({
				...base,
				command: ':log warning "no such item"',
				yes: true,
			});
			const structuredRecords = expectExecuteSuccess(
				await executeEnvelope({ ...base, command: "/log/print" }),
				"rest-api",
			);
			expect(JSON.stringify(structuredRecords.data)).toContain("no such item");

			const validateFalse = expectExecuteFailure(
				await executeEnvelope({
					...base,
					command:
						"/ip/address/add address=198.51.100.14/32 interface=ether1 no-such-arg=x",
					yes: true,
					validate: false,
				}),
				"rest-api",
				"routeros/unknown-attribute",
			);
			expect(validateFalse.meta.validation?.enabled).toBe(false);

			// V1 — the offline stage rejects before the device is asked (GH#354).
			// `:put [` is an unclosed bracket: the old local quote preflight counted
			// quotes only, so this used to cost a round trip to be told no.
			const offlineReject = expectExecuteFailure(
				await executeEnvelope({ ...base, command: ":put [" }),
				"rest-api",
				"validation/syntax",
			);
			expect(offlineReject.error.context?.["validationStage"]).toBe("offline");
			expect(offlineReject.error.context?.["span"]).toEqual({
				start: 5,
				end: 6,
			});
			const offlineDiagnostics = offlineReject.error.context?.[
				"diagnostics"
			] as ReadonlyArray<{ code: string }>;
			expect(offlineDiagnostics[0]?.code).toBe(
				"explain/canonicalizer/unclosed",
			);
			// The offline byte offset must never be dressed up as RouterOS's own
			// `(line N column M)`; `position` stays the device's word alone.
			expect(
				(offlineReject.error as { position?: unknown }).position,
			).toBeUndefined();
			expect(offlineReject.meta.validation?.stages).toEqual([
				{
					stage: "offline",
					source: "offline explain (canonicalizer)",
					result: "failed",
				},
				{
					stage: "device",
					source: ":put [:parse] + /console/inspect",
					result: "skipped",
					reason: "offline analysis rejected the command; no connection opened",
				},
			]);

			// V2 — the same rejection with nothing listening. This is the assertion
			// that proves stage 1 opens no connection: a gate that dialed first
			// would report a `transport/*` code or hang until the timeout.
			const unreachable = expectExecuteFailure(
				await executeEnvelope({
					...base,
					targetInput: "127.0.0.1:1",
					command: ":put [",
				}),
				"rest-api",
				"validation/syntax",
			);
			expect(unreachable.error.context?.["validationStage"]).toBe("offline");

			// V3 — `--validate=false` disables BOTH stages, so the same command
			// reaches RouterOS and RouterOS is the one that rejects it.
			const bypassed = expectExecuteFailure(
				await executeEnvelope({ ...base, command: ":put [", validate: false }),
				"rest-api",
				"routeros/request-failed",
			);
			expect(bypassed.meta.validation?.enabled).toBe(false);
			// A gated surface reports every stage, disabled included — so a reader
			// never special-cases the `validate=false` shape.
			expect(
				(bypassed.meta.validation?.stages ?? []).map((stage) => [
					stage.stage,
					stage.result,
				]),
			).toEqual([
				["offline", "skipped"],
				["device", "skipped"],
			]);

			// V4 — a `missing …` diagnostic the offline stage passes, so the device
			// stage is the gate (GH#375). Before the fix the classifier returned
			// on this reply and the command ran.
			const missingWhere = expectExecuteFailure(
				await executeEnvelope({ ...base, command: "/ip/address/find where=" }),
				"rest-api",
				"validation/syntax",
			);
			expect(missingWhere.error.context?.["detail"]).toBe(
				"missing value for where (line 1 column 24)",
			);
			expect(missingWhere.error.position).toEqual({ line: 1, column: 24 });
			// GH#435: `:parse` refused it, so `syntax` is false and the name-level
			// check was never asked.
			expect(missingWhere.meta.validation?.syntax).toBe(false);
			expect(missingWhere.meta.validation?.semantic).toBeUndefined();
			expect(
				(missingWhere.meta.validation?.stages ?? []).map((stage) => [
					stage.stage,
					stage.result,
				]),
			).toEqual([
				["offline", "passed"],
				["device", "failed"],
			]);

			// V9 (#504) — a stray top-level `}` makes RouterOS stop reading there.
			// `explain` warns, since nothing is rejected, and the gate refuses that
			// warning by code. With the gate off the device runs the prefix alone,
			// which is the proof: `second` is never printed.
			const strayClose = ':put "first"};:put "second"';
			const discarded = expectExecuteFailure(
				await executeEnvelope({ ...base, command: strayClose }),
				"rest-api",
				"validation/syntax",
			);
			expect(discarded.error.context?.["validationStage"]).toBe("offline");
			expect(discarded.error.context?.["span"]).toEqual({
				start: strayClose.indexOf("}"),
				end: strayClose.length,
			});
			const discardedDiagnostics = discarded.error.context?.[
				"diagnostics"
			] as ReadonlyArray<{ code: string }>;
			expect(discardedDiagnostics[0]?.code).toBe(
				"explain/canonicalizer/discarded-close",
			);
			const ranPrefix = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: strayClose,
					validate: false,
				}),
				"rest-api",
			);
			expect(JSON.stringify(ranPrefix.data)).toContain("first");
			expect(JSON.stringify(ranPrefix.data)).not.toContain("second");

			// V5–V7 — a menu the device lacks reads as `syntax error` from `:parse`;
			// centrs names it instead (GH#361). The CHR has no extra packages.
			const absent = [
				["/zerotier/print", "validation/package-missing", "/zerotier"],
				["/container print", "validation/package-missing", "/container"],
				["/ip/nosuchmenu/print", "validation/unknown-path", "/ip/nosuchmenu"],
				[
					"/interface/w60g/print",
					"validation/menu-unavailable",
					"/interface/w60g",
				],
			] as const;
			for (const [command, code, path] of absent) {
				const rejected = expectExecuteFailure(
					await executeEnvelope({ ...base, command }),
					"rest-api",
					code,
				);
				expect(rejected.error.context?.["path"]).toBe(path);
				expect(String(rejected.error.context?.["detail"] ?? "")).toContain(
					"(line 1 column",
				);
				expect(rejected.error.position).toBeDefined();
				// GH#435: `:parse` refused the command, so the name-level check
				// was never asked and there is no `semantic` summary (#535).
				expect(rejected.meta.validation?.syntax).toBe(false);
				expect(rejected.meta.validation).not.toHaveProperty("semantic");
			}

			// V8 (GH#435) — wrong credentials: the device answers 401 before the
			// `:parse` stage can, so the gate reports no verdict. Offline passed;
			// the device stage was not reached.
			const badAuth = expectExecuteFailure(
				await executeEnvelope({
					...base,
					username: "centrs-wrong",
					password: "centrs-wrong",
					command: "/system/identity/print",
				}),
				"rest-api",
				"transport/auth-failed",
			);
			expect(badAuth.meta.validation?.result).toBeUndefined();
			expect(
				(badAuth.meta.validation?.stages ?? []).map((stage) => [
					stage.stage,
					stage.result,
					stage.reason,
				]),
			).toEqual([
				["offline", "passed", undefined],
				["device", "skipped", "not reached: transport/auth-failed"],
			]);

			// P1 (#426): the REST URL alone selects rest-api on its own port.
			const urlOnly = expectExecuteSuccess(
				await executeEnvelope({
					targetInput: chr.restUrl,
					username: auth.username,
					password: auth.password,
					command: ":put [/system/identity/get name]",
				}),
				"rest-api",
			);
			expect(urlOnly.data).toBeTruthy();
			expect(
				(urlOnly.meta as { settings?: Record<string, unknown> }).settings?.[
					"via"
				],
			).toEqual({ kind: "default", key: "via:target-url" });

			// CMR0 — `--cmr` on a router with no `/cmr/device` says why: RouterOS
			// older than CMR, or (7.26beta1+) no `cmr` package. Never dispatched.
			const noCmr = await executeCmr({
				...base,
				labels: "all",
				command: ":put x",
			}).then(
				() => undefined,
				(error: CentrsError) => error,
			);
			const cmrCapable = routerOsAtLeast(chr.state.version, CMR_LAB_FLOOR);
			expect(noCmr?.code).toBe(
				cmrCapable ? "cmr/not-a-controller" : "routeros/version-unsupported",
			);
			// `/system/resource` adds the channel: "7.24.5 (stable)".
			expect(String(noCmr?.context?.["version"])).toStartWith(
				chr.state.version,
			);

			await recordIntegrationEvidence({
				suite: "execute against CHR",
				command: "execute",
				protocol: "rest-api",
				routerosVersion: chr.state.version,
				quickChrName: chr.name,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
				exampleIds: [
					...exampleIds(11),
					"V1",
					"V2",
					"V3",
					"V4",
					"V5",
					"V6",
					"V7",
					"V8",
					"V9",
					"W1",
					"W2",
					"W3",
					"W4",
					"R1",
					"R2",
					"P1",
					"CMR0",
				],
			});
		} finally {
			await chr.destroy();
		}
	}, 120_000);

	test("runs native-api execute examples 12-19", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const chr = started.chr;
		try {
			const auth = splitQuickChrAuth(
				readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
			);
			const base = {
				targetInput: "127.0.0.1",
				via: "native-api" as const,
				port: chr.ports.api,
				username: auth.username,
				password: auth.password,
			};

			const add = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command:
						'/ip/address/add address=198.51.100.20/32 interface=ether1 comment="centrs-execute-api"',
					yes: true,
				}),
				"native-api",
			);
			expect(add.meta.validation?.source).toContain(":put [:parse");
			expect(add.meta.validation?.source).toContain("/console/inspect");
			const id = idFromData(add.data);

			expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: `/ip/address/set numbers=${id} comment=centrs-execute-api-set`,
					yes: true,
				}),
				"native-api",
			);
			expect(await readAddressById({ ...base, id })).toMatchObject({
				comment: "centrs-execute-api-set",
			});

			expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: `/ip/address/remove numbers=${id}`,
					yes: true,
				}),
				"native-api",
			);
			expect(await readAddressById({ ...base, id })).toBeUndefined();

			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command: '/ip/address/add address="unterminated interface=ether1',
					yes: true,
				}),
				"native-api",
				"validation/syntax",
			);

			// Same version-dependent reject as the rest-api twin above (#283): on
			// ≤ 7.21.x the `:parse` gate rejects generically before RouterOS names
			// the parameter, so the code is `validation/syntax` there. Either way
			// the command was rejected before it could mutate.
			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command:
						"/ip/address/add address=198.51.100.21/32 interface=ether1 no-such-arg=x",
					yes: true,
				}),
				"native-api",
				VALIDATION_REJECT_CODES,
			);

			const trap = expectExecuteFailure(
				await executeEnvelope({
					...base,
					command:
						"/ip/address/add address=198.51.100.22/32 interface=ether1 no-such-arg=x",
					yes: true,
					validate: false,
				}),
				"native-api",
				"routeros/unknown-attribute",
			);
			expect(trap.meta.validation?.enabled).toBe(false);

			expectExecuteFailure(
				await executeEnvelope({
					...base,
					command:
						'/ip/address/add address=198.51.100.23/32 interface=ether1 comment="api-missing-confirm"',
					stdinIsTty: false,
				}),
				"native-api",
				"usage/confirmation-required",
			);

			// Cross-transport parity (example 19): the native-api script-mode path
			// must fall through to `/execute` with `as-string`, exactly like the
			// REST fallback exercised in example 4 above, instead of being refused
			// or silently dropping captured output.
			const script = expectExecuteSuccess(
				await executeEnvelope({
					...base,
					command: ":put [/system/identity/get name]",
				}),
				"native-api",
			);
			const liveIdentity =
				((await chr.rest("/system/identity")) as Record<string, string>)[
					"name"
				] ?? "";
			expect(liveIdentity.length).toBeGreaterThan(0);
			expect(JSON.stringify(script.data)).toContain(liveIdentity);
			expect(script.meta.validation?.syntax).toBe(true);

			const invalidCertificate = expectExecuteFailure(
				await executeEnvelope({
					...base,
					command: "/ip/service/set www-ssl certificate=nope",
					yes: true,
				}),
				"native-api",
				"routeros/invalid-value",
			);
			expect(invalidCertificate.meta.validation?.result).toBe("passed");
			expect(
				invalidCertificate.meta.validation?.stages?.map(
					(stage) => stage.result,
				),
			).toEqual(["passed", "passed"]);

			// P2 (#426): a typed host:port keeps native-api and dials that port.
			expectExecuteSuccess(
				await executeEnvelope({
					targetInput: `127.0.0.1:${chr.ports.api}`,
					username: auth.username,
					password: auth.password,
					command: ":put [/system/identity/get name]",
				}),
				"native-api",
			);

			// P3 (#427): an address that misses a pinned CDB is still a literal
			// host; a name that misses it still fails closed.
			const pinned = {
				cdbFile: join(import.meta.dir, "../fixtures/winbox-cdb/min.cdb"),
				username: auth.username,
				password: auth.password,
				command: ":put [/system/identity/get name]",
			};
			expectExecuteSuccess(
				await executeEnvelope({
					...pinned,
					targetInput: `127.0.0.1:${chr.ports.api}`,
				}),
				"native-api",
			);
			expectExecuteSuccess(
				await executeEnvelope({ ...pinned, targetInput: chr.restUrl }),
				"rest-api",
			);
			const nameMiss = await executeEnvelope({
				...pinned,
				targetInput: "no-such-router",
			});
			expect(nameMiss.ok).toBe(false);
			expect((nameMiss as ExecuteFailureEnvelope).error.code).toBe(
				"cdb/not-found-target",
			);

			// H1 (#428): the `--host` flag stands in for `<router>` on the real
			// CLI, for execute and the commands that share the rule.
			const cliAuth = [
				"--username",
				auth.username,
				"--password",
				auth.password,
				"--json",
			];
			const identityCommand = ":put [/system/identity/get name]";
			const hostOnly: ReadonlyArray<{
				command: string;
				via: string;
				args: string[];
			}> = [
				{
					command: "execute",
					via: "rest-api",
					args: [
						"execute",
						`--host=${chr.restUrl}`,
						`--username=${auth.username}`,
						`--password=${auth.password}`,
						"--format=json",
						"--",
						identityCommand,
					],
				},
				{
					command: "execute",
					via: "rest-api",
					args: ["execute", "--host", chr.restUrl, identityCommand, ...cliAuth],
				},
				{
					command: "execute",
					via: "native-api",
					args: [
						"execute",
						"--host",
						`127.0.0.1:${chr.ports.api}`,
						...cliAuth,
						"--",
						identityCommand,
					],
				},
				{
					command: "retrieve",
					via: "rest-api",
					args: [
						"retrieve",
						"--host",
						chr.restUrl,
						"/system/identity",
						...cliAuth,
					],
				},
				{
					command: "api",
					via: "rest-api",
					args: ["api", "--host", chr.restUrl, "system/identity", ...cliAuth],
				},
				{
					command: "transfer",
					via: "rest-api",
					args: ["transfer", "--host", chr.restUrl, "list", ...cliAuth],
				},
			];
			for (const { args, command, via } of hostOnly) {
				const result = await runCliProcess({
					args,
					env: { CENTRS_SKIP_ENV_FILE: "1" },
				});
				expect({
					args,
					stderr: result.stderrText,
					exit: result.exitCode,
				}).toEqual({ args, stderr: "", exit: 0 });
				const envelope = JSON.parse(result.stdoutText) as {
					ok: boolean;
					data: unknown;
					meta: {
						via: string;
						target: { source?: unknown; recordIndex?: number };
					};
				};
				expect(envelope.ok).toBe(true);
				expect(envelope.meta.via).toBe(via);
				expect(envelope.meta.target.source).toEqual({
					kind: "cli",
					key: "host",
				});
				expect(envelope.meta.target.recordIndex).toBeUndefined();
				// The answer itself, as each command's H1 documents it.
				if (command === "execute") {
					expect(JSON.stringify(envelope.data)).toContain(liveIdentity);
				} else if (command === "transfer") {
					expect(Array.isArray(envelope.data)).toBe(true);
					expect((envelope.data as unknown[]).length).toBeGreaterThan(0);
				} else {
					expect(envelope.data).toMatchObject({ name: liveIdentity });
				}
			}

			const evidence = {
				quickChrName: chr.name,
				routerosVersion: chr.state.version,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
			};
			for (const command of ["retrieve", "api", "transfer"]) {
				await recordIntegrationEvidence({
					...evidence,
					suite: "execute against CHR",
					command,
					protocol: "rest-api",
					exampleIds: ["H1"],
				});
			}
			await recordIntegrationEvidence({
				...evidence,
				suite: "execute against CHR",
				command: "execute",
				protocol: "native-api",
				exampleIds: [...exampleIds(19).slice(11), "R1", "P2", "P3", "H1"],
			});
		} finally {
			await chr.destroy();
		}
	}, 120_000);
});

describeFast("a script that fails after printing (R5 to R7, #743)", () => {
	// RouterOS reports these in the returned text only.
	test("a script that fails after printing is a failure on both transports", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const auth = splitQuickChrAuth(
			readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
		);
		const bare = {
			targetInput: started.chr.restUrl,
			username: auth.username,
			password: auth.password,
			yes: true,
		};
		const run = (via: "rest-api" | "native-api", command: string) =>
			executeEnvelope(
				via === "rest-api"
					? { ...bare, via, command }
					: {
							...bare,
							via,
							targetInput: "127.0.0.1",
							port: started.chr.ports.api,
							command,
						},
			);
		try {
			for (const [name, source] of [
				["i743-empty.rsc", ':put hi; :error \\"\\"'],
				["i743-multi.rsc", ':error \\"a\\\\nb\\"'],
				["i743-own.rsc", ':error \\"no such item\\"'],
				[
					"i743-ros.rsc",
					"/ip/address/add address=192.0.2.1/24 interface=nosuch",
				],
			] as const) {
				expectExecuteSuccess(
					await run("rest-api", `/file/add name=${name} contents="${source}"`),
					"rest-api",
				);
			}
			for (const via of ["rest-api", "native-api"] as const) {
				for (const [command, code, detail] of [
					[
						":put before; :error boom",
						"routeros/command-failed",
						"before\r\nboom (:error; line 1)",
					],
					[
						':put before; :error "a\\nb"',
						"routeros/command-failed",
						"before\r\na\nb (:error; line 1)",
					],
					[
						':put before; :error ""',
						"routeros/command-failed",
						"before\r\n (:error; line 1)",
					],
					[
						":put before; /ip/address/add address=192.0.2.1/24 interface=nosuch",
						"routeros/invalid-value",
						"before\r\ninput does not match any value of interface (/ip/address/add (interface); line 1)",
					],
					// Starts like a log entry, and names a closed session.
					[
						':error "12:34:56 probe: session closed"',
						"routeros/command-failed",
						"12:34:56 probe: session closed (:error; line 1)",
					],
					[
						"/import nosuch.rsc",
						"routeros/command-failed",
						"Cannot open import file, file does not exist (:import; line 1)",
					],
					// The message copies a log entry, but the script reads no log.
					[
						':put before; :error "12:00:00 script,error backup failed"',
						"routeros/command-failed",
						"before\r\n12:00:00 script,error backup failed (:error; line 1)",
					],
					// A verbose import gives no location, only its echo of the line.
					[
						"/import i743-empty.rsc verbose=yes",
						"routeros/command-failed",
						'#line 1\r\n:put hi; :error ""\r\nhi\r\nScript Error: ',
					],
					[
						"/import i743-multi.rsc verbose=yes",
						"routeros/command-failed",
						'#line 1\r\n:error "a\\nb"\r\nScript Error: a\nb',
					],
					[
						"/import i743-own.rsc verbose=yes",
						"routeros/command-failed",
						'#line 1\r\n:error "no such item"\r\nScript Error: no such item',
					],
					[
						"/import i743-ros.rsc verbose=yes",
						"routeros/invalid-value",
						"#line 1\r\n/ip/address/add address=192.0.2.1/24 interface=nosuch\r\nScript Error: input does not match any value of interface",
					],
				] as const) {
					const failed = expectExecuteFailure(
						await run(via, command),
						via,
						code,
					);
					expect(failed.error.context?.["detail"], command).toBe(detail);
				}
				for (const [command, ret] of [
					[':put before; :put "boom"', "before\r\nboom"],
					[":put before; :return 5", "before\r\n5"],
					[":do {:error boom} on-error={:put caught}", "caught"],
				] as const) {
					const ok = expectExecuteSuccess(await run(via, command), via);
					expect((ok.data as Record<string, unknown>)["ret"]).toBe(ret);
				}
				// The failures above are in the log with the same location text, so
				// reading them must not look like another failure.
				const log = expectExecuteSuccess(
					await run(via, '/log/print where message~":error; line 1"'),
					via,
				);
				expect(String((log.data as Record<string, unknown>)["ret"])).toMatch(
					/\(:error; line 1\)$/,
				);
				await recordIntegrationEvidence({
					quickChrName: started.chr.name,
					routerosVersion: started.chr.state.version,
					requestedChannel: started.requestedChannel,
					requestedVersion: started.requestedVersion,
					suite: "a script that fails after printing",
					command: "execute",
					protocol: via,
					exampleIds: ["R5", "R6", "R7"],
				});
			}
		} finally {
			await started.chr.destroy();
		}
	}, 240_000);
});

// cspell:ignore retu
describeFast("a script that stops without a location (R8, #756)", () => {
	test("a script that stops early fails, and printed error text does not", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const { chr } = started;
		const auth = splitQuickChrAuth(
			readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
		);
		const login = {
			username: auth.username,
			password: auth.password,
			yes: true,
		};
		const targets = {
			"rest-api": { targetInput: chr.restUrl },
			"native-api": { targetInput: "127.0.0.1", port: chr.ports.api },
		};
		try {
			const saved = await executeEnvelope({
				...login,
				...targets["rest-api"],
				via: "rest-api",
				command: '/system/script/add name=i756 source=":put stored; :return 5"',
			});
			expectExecuteSuccess(saved, "rest-api");
			const job = await executeEnvelope({
				...login,
				...targets["rest-api"],
				via: "rest-api",
				command:
					'/system/script/add name=i756-job source=":put [:execute {:error boom} as-string]"; :global i756job do={:put [:execute {:error boom} as-string]}',
			});
			expectExecuteSuccess(job, "rest-api");
			for (const via of ["rest-api", "native-api"] as const) {
				const run = async (command: string) => {
					const envelope = await executeEnvelope({
						...login,
						...targets[via],
						via,
						command,
					});
					expect(JSON.stringify(envelope)).not.toContain("centrs-end-");
					return envelope;
				};
				for (const [index, [failing, text]] of (
					[
						[
							"/queue/simple/add name=i756 target=zz",
							"invalid value for argument target:",
						],
						[
							"/snmp/community/add name=i756 addresses=zz",
							"invalid value for argument address:",
						],
						[":local a 5; :set ($a->1) 5", "cannot make shallow copy"],
						[':put ":return 5"; :put (1 / 0)', "division by zero"],
						[':put "\\$[:return 5]"; :put (1 / 0)', "division by zero"],
						[':put "return $[:len abc]"; :put (1 / 0)', "division by zero"],
						[":put a; /quit", "interrupted"],
						...(routerOsAtLeast(chr.state.version, PRINT_ORDER_BY_SINCE)
							? ([
									[
										"/interface/print order-by=a,b,c,d",
										"ambiguous value of value-name",
									],
								] as const)
							: []),
					] as const
				).entries()) {
					const list = `i756-${via}-${index}`;
					const envelope = await run(
						`/ip/firewall/address-list/add list=${list} address=192.0.2.9; ${failing}`,
					);
					const failed = expectExecuteFailure(
						envelope,
						via,
						"routeros/command-failed",
					);
					expect(failed.error.context?.["detail"], failing).toContain(text);
					expect(failed.error.context?.["partialRunPossible"]).toBe(true);
					expect(envelope.warnings.map((warning) => warning.code)).toContain(
						"transport/write-outcome-unknown",
					);
					// The statement before the failing one ran, once.
					const rows = (await chr.rest(
						`/ip/firewall/address-list?list=${list}`,
					)) as unknown[];
					expect(rows).toHaveLength(1);
				}
				// A job that fails, in a script that runs to its end.
				const list = `i756-${via}-job`;
				for (const failing of [
					`:local out [:execute {:error boom} as-string]; /ip/firewall/address-list/add list=${list} address=192.0.2.9; :put $out`,
					":put a; /system/script/run i756-job",
					':local f [:parse ":put [:execute {:error boom} as-string]"]; $f',
					":global i756job; $i756job",
					// Called before the script defines it again, the same way.
					':put "$[:global i756job; $i756job]"; :global i756job do={:put [:execute {:error boom} as-string]}',
					// Sent without the marker.
					`:put [:execute {:error boom} as-string] \\\n# end`,
					// Another router's error, here the CHR's own REST service.
					`:local r [/tool/fetch url="http://127.0.0.1/rest/execute" http-method=post user=${auth.username} password="${auth.password}" http-header-field="Content-Type:application/json" http-data="{\\"script\\":\\":error boom\\",\\"as-string\\":\\"\\"}" output=user as-value]; :put ([:deserialize from=json value=($r->"data")]->"ret")`,
				]) {
					const envelope = await run(failing);
					const failed = expectExecuteFailure(
						envelope,
						via,
						"routeros/command-failed",
					);
					expect(failed.error.context?.["detail"], failing).toContain("boom");
					expect(
						failed.error.context?.["partialRunPossible"],
						failing,
					).toBeUndefined();
					expect(envelope.warnings, failing).toEqual([]);
				}
				expect(
					(await chr.rest(
						`/ip/firewall/address-list?list=${list}`,
					)) as unknown[],
				).toHaveLength(1);
				for (const [command, ret] of [
					[':put "division by zero"', "division by zero"],
					[":onerror e in={:error boom} do={:put $e}", "boom (:error; line 1)"],
					[':put ""', ""],
					[':put "a\\n\\n"', "a"],
					[":put *1A", "*1A"],
					// Trailing tabs go, as RouterOS does it, and spaces stay.
					[':put "a\\tb\\t"', "a\tb"],
					[':put "a\\t "', "a\t "],
					[":put a \\\n", "a"],
					[":put a; # end", "a"],
					[":put a \\\n# note", "a"],
					[":put before; :return 5", "before\r\n5"],
					[":put before; :retu 5", "before\r\n5"],
					[":put before; /system/script/run i756", "before\r\nstored\r\n5"],
					[":put [:execute {:put a} as-string]", "a"],
					// RouterOS takes 65,464 bytes here, so there is no room for more.
					[`:local body "${"a".repeat(65_431)}"; :put [:len $body]`, "65431"],
					["/system\\ script run i756", "stored\r\n5"],
					[':return "interrupted"; /quit', "interrupted"],
					[':if (false) do={/quit}; :return "interrupted"', "interrupted"],
				] as const) {
					const ok = expectExecuteSuccess(await run(command), via);
					expect(ok.data, command).toEqual({
						ret,
						...(ret === "*1A" ? { ".id": ret } : {}),
					});
				}
				await recordIntegrationEvidence({
					quickChrName: chr.name,
					routerosVersion: chr.state.version,
					requestedChannel: started.requestedChannel,
					requestedVersion: started.requestedVersion,
					suite: "a script that stops without a location",
					command: "execute",
					protocol: via,
					exampleIds: ["R8"],
				});
			}
		} finally {
			await chr.destroy();
		}
	}, 240_000);
});

describeFast("the parse check reads the whole reply (V10, #755)", () => {
	test("every rejection wording is refused, and printed text is not", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const { chr } = started;
		const auth = splitQuickChrAuth(
			readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
		);
		const login = { username: auth.username, password: auth.password };
		const targets = {
			"rest-api": { targetInput: chr.restUrl },
			"native-api": { targetInput: "127.0.0.1", port: chr.ports.api },
		};
		try {
			for (const via of ["rest-api", "native-api"] as const) {
				const base = { ...login, ...targets[via], via };
				for (const { script, detail, position } of parseRejections("i755")) {
					const envelope = await executeEnvelope({
						...base,
						command: script,
						yes: true,
					});
					const refused = expectExecuteFailure(
						envelope,
						via,
						"validation/syntax",
					);
					expect(refused.error.context?.["detail"]).toBe(detail);
					expect(refused.error.position).toEqual(position);
					expect(envelope.warnings).toEqual([]);

					const api = await apiEnvelope({
						...base,
						endpoint: "execute",
						method: "POST",
						fields: { script },
						yes: true,
					});
					expect(api.ok, script).toBe(false);
					if (api.ok) return;
					expect(api.error.code).toBe("validation/syntax");
					expect(api.error.position).toEqual(position);
					expect(api.warnings).toEqual([]);

					const live = await explainLiveEnvelope({ ...base, input: script });
					expect(live.ok, script).toBe(true);
					if (!live.ok) return;
					expect(live.data.live?.parse).toMatchObject({
						output: detail,
						rejected: true,
						position,
					});
				}
				for (const [command, lines] of [
					...DIAGNOSTIC_TEXT_SCRIPTS,
					// A raw line break in the string, not an escape.
					[
						':put "first\nexpected value (line 1 column 45)\nlast"',
						["first", "expected value (line 1 column 45)", "last"],
					],
				] as typeof DIAGNOSTIC_TEXT_SCRIPTS) {
					const ran = expectExecuteSuccess(
						await executeEnvelope({ ...base, command, yes: true }),
						via,
					);
					expect(
						String((ran.data as Record<string, unknown>)["ret"]).split(/\r?\n/),
						command,
					).toEqual(lines);
				}
				await recordIntegrationEvidence({
					quickChrName: chr.name,
					routerosVersion: chr.state.version,
					requestedChannel: started.requestedChannel,
					requestedVersion: started.requestedVersion,
					suite: "the parse check reads the whole reply",
					command: "execute",
					protocol: via,
					exampleIds: ["V10"],
				});
			}
			// No refused script ran its first statement.
			expect(
				(await chr.rest("/ip/firewall/address-list?list=i755")) as unknown[],
			).toEqual([]);
		} finally {
			await chr.destroy();
		}
	}, 240_000);
});

describeFast("RouterOS drops a long /execute script's reply (R3, #639)", () => {
	test("native-api: action timed out past ~60 s; a write carries write-outcome-unknown", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const chr = started.chr;
		try {
			const auth = splitQuickChrAuth(
				readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
			);
			const login = {
				targetInput: "127.0.0.1",
				via: "native-api" as const,
				port: chr.ports.api,
				username: auth.username,
				password: auth.password,
			};
			const comment = "centrs-r3-dropped-reply";
			const timed = async (command: string, yes: boolean) => {
				const begin = performance.now();
				// The limit is the router's, per command: a generous centrs
				// timeout must not change the outcome.
				const envelope = await executeEnvelope({
					...login,
					command,
					yes,
					timeout: "200s",
				});
				return { envelope, seconds: (performance.now() - begin) / 1000 };
			};
			// Both scripts run at once on separate API sessions.
			const [read, write] = await Promise.all([
				timed(":delay 65s; :put centrs-r3", false),
				timed(
					`:delay 65s; /ip/address/add address=198.51.100.39/32 interface=ether1 comment=${comment}`,
					true,
				),
			]);
			console.error(
				`R3 on ${chr.state.version}: read ${read.seconds.toFixed(1)} s, write ${write.seconds.toFixed(1)} s`,
			);

			// Newer builds report the trap when the script ends; older ones at a
			// fixed ~60 s while it keeps running.
			const atScriptEnd = routerOsAtLeast(
				chr.state.version,
				EXECUTE_AS_STRING_TRAPS_AT_SCRIPT_END_SINCE,
			);
			for (const run of [read, write]) {
				const failure = expectExecuteFailure(
					run.envelope,
					"native-api",
					"routeros/action-timed-out",
				);
				expect(failure.error.context?.["detail"]).toMatch(/action timed out/);
				expect(run.seconds).toBeGreaterThan(atScriptEnd ? 64 : 59);
				expect(run.seconds).toBeLessThan(atScriptEnd ? 75 : 64);
				// The script got past the gate and was dispatched.
				expect(failure.meta.validation?.result).toBe("passed");
			}
			const warned = (run: typeof read) =>
				run.envelope.warnings.some(
					(w) => w.code === "transport/write-outcome-unknown",
				);
			expect(warned(read)).toBe(false);
			expect(warned(write)).toBe(true);

			// The outcome was unknown to centrs, but the write runs: poll for
			// it, as the remediation says.
			const landed = await retrieveWait({
				...login,
				path: "/ip/address",
				until: `comment=${comment}`,
				wait: "20s",
			});
			expect(landed.ok).toBe(true);

			await recordIntegrationEvidence({
				quickChrName: chr.name,
				routerosVersion: chr.state.version,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
				suite: "RouterOS drops a long /execute script's reply",
				command: "execute",
				protocol: "native-api",
				exampleIds: ["R3"],
			});
		} finally {
			await chr.destroy();
		}
	}, 180_000);
});
