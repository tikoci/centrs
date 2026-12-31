import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { apiEnvelope, resolveApiRequest } from "../../src/api.ts";
import { ilInvokesCmrDashboard } from "../../src/core/cmr.ts";
import { expandFanoutTarget, fanoutExitCode } from "../../src/core/fanout.ts";
import { routerOsStringLiteral } from "../../src/core/routeros-string.ts";
import { toYaml } from "../../src/core/yaml.ts";
import { CentrsError } from "../../src/errors.ts";
import { executeEnvelope, resolveExecuteRequest } from "../../src/execute.ts";
import {
	buildExecuteCmrErrorEnvelope,
	CMR_VALIDATION_SOURCE,
	type CmrAbsence,
	type CmrController,
	type CmrDevice,
	type CmrScriptCall,
	type CmrScriptOutcome,
	type ExecuteCmrRequest,
	executeCmr,
} from "../../src/execute-cmr.ts";
import { classifyParseResult } from "../../src/protocols/mac-telnet-console.ts";
import { runCliCaptured as run } from "./cli-capture.ts";
import { replyToEnd } from "./end-marker-reply.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

/**
 * `execute --cmr` (#450) against an injected controller. The device behaviour
 * the fake reproduces (one row per single-device call, `no devices selected`
 * for a non-member, `...(+N B)` clipping, timeouts that leave the script
 * running) was grounded on 7.26beta1 and is re-asserted live, on the lab's build, in
 * `test/integration/execute-cmr.test.ts`.
 */

const NONCE = "centrs-cmr-test";
const CTL: CmrDevice = { id: "*1", ids: "AAAA/CCCC", identity: "ctl" };
const C1: CmrDevice = {
	id: "*2",
	ids: "BBBB/CCCC",
	identity: "c1",
	address: "192.0.2.2",
};
const C3: CmrDevice = {
	id: "*3",
	ids: "DDDD/CCCC",
	identity: "c3",
	address: "192.0.2.3",
};

type Script = (call: CmrScriptCall) => CmrScriptOutcome;

const row = (status: string, output: string) => ({
	selected: true,
	sent: true,
	row: { device: "x", status, output, section: 1 },
});
const notSelected: CmrScriptOutcome = { selected: false, sent: false };
const accepted = (il = "(evl /system/identity/print)") =>
	row("success", `${il}\r\n${NONCE}\r\n`);

interface Fake {
	controller: CmrController;
	preflight: CmrScriptCall[];
	dispatch: CmrScriptCall[];
	closed: boolean;
}

/** `inventory` is returned per read (S1, S2, S3…); the last one repeats. */
function fake(options: {
	/** One entry per read (S1, S2, S3…); the last repeats. An error is thrown. */
	inventory: Array<CmrDevice[] | CentrsError>;
	preflight?: Record<string, CmrScriptOutcome | Script>;
	dispatch?: Record<string, CmrScriptOutcome | Script>;
	onDispatch?: () => void;
	/** Called with the 0-based read number before each inventory read. */
	onRead?: (read: number) => void;
}): Fake {
	const state: Fake = {
		preflight: [],
		dispatch: [],
		closed: false,
	} as unknown as Fake;
	let reads = 0;
	state.controller = {
		async devices() {
			options.onRead?.(reads);
			const snapshot =
				options.inventory[Math.min(reads, options.inventory.length - 1)] ?? [];
			reads += 1;
			if (snapshot instanceof CentrsError) throw snapshot;
			return snapshot;
		},
		async runScript(call) {
			if (call.script.includes(NONCE)) {
				state.preflight.push(call);
				const answer = options.preflight?.[call.numbers] ?? accepted();
				return typeof answer === "function" ? answer(call) : answer;
			}
			state.dispatch.push(call);
			options.onDispatch?.();
			const answer =
				options.dispatch?.[call.numbers] ?? row("success", "ok\r\n");
			return typeof answer === "function" ? answer(call) : answer;
		},
		async close() {
			state.closed = true;
		},
	};
	return state;
}

function request(
	overrides: Partial<ExecuteCmrRequest> = {},
): ExecuteCmrRequest {
	return {
		targetInput: "192.0.2.1",
		via: "native-api",
		command: "/system/identity/print",
		labels: "lab",
		stdinIsTty: false,
		...overrides,
	};
}

async function runFake(f: Fake, overrides: Partial<ExecuteCmrRequest> = {}) {
	return executeCmr(request(overrides), HERMETIC_ENV, {
		controller: () => f.controller,
		nonce: () => NONCE,
	});
}

function codes(envelope: {
	data: {
		targets: readonly ({ ok: true } | { ok: false; error: { code: string } })[];
	};
}): string[] {
	return envelope.data.targets.map((t) => (t.ok ? "ok" : t.error.code));
}

async function rejection(promise: Promise<unknown>): Promise<CentrsError> {
	try {
		await promise;
	} catch (error) {
		return error as CentrsError;
	}
	throw new Error("expected a rejection");
}

describe("execute --cmr: selection and binding", () => {
	test("one preflight call per inventory row and one dispatch per member, by .id", async () => {
		const f = fake({
			inventory: [[CTL, C1, C3]],
			preflight: { "*3": notSelected },
			dispatch: {
				"*1": row("success", "ctl\r\n"),
				"*2": row("success", "c1\r\n"),
			},
		});
		const envelope = await runFake(f);

		expect(f.preflight.map((c) => c.numbers)).toEqual(["*1", "*2", "*3"]);
		expect(f.preflight.every((c) => c.labels === "lab")).toBe(true);
		expect(f.preflight[0]?.script).toBe(
			`:put [:parse "/system/identity/print"]; :put "${NONCE}"`,
		);
		expect(f.dispatch.map((c) => [c.numbers, c.labels, c.script])).toEqual([
			["*1", "lab", "/system/identity/print"],
			["*2", "lab", "/system/identity/print"],
		]);
		expect(envelope.data.summary).toEqual({ total: 2, ok: 2, failed: 0 });
		expect(envelope.meta.operation?.cmr).toEqual({
			labels: "lab",
			inventory: 3,
			selected: 2,
			dispatched: 2,
		});
		const [first, second] = envelope.data.targets;
		expect(first?.ok && first.data).toEqual({ ret: "ctl\r\n" });
		expect(second?.meta.target).toMatchObject({
			identity: "c1",
			cmr: {
				id: "*2",
				deviceKey: "BBBB",
				address: "192.0.2.2",
			},
		});
		// #461: the controller, settings, request and auth are written once, outside.
		expect(envelope.meta.target).toMatchObject({ host: "192.0.2.1" });
		expect(envelope.meta.operation?.auth).toEqual({ passwordProvided: false });
		expect(second?.meta.settings).toEqual({});
		expect(second?.meta.operation).toEqual({ kind: "execute", objectCount: 1 });
		expect(second?.meta.validation).toMatchObject({
			source: CMR_VALIDATION_SOURCE,
			result: "passed",
			syntax: true,
			semantic: true,
		});
		expect(f.closed).toBe(true);
		expect(fanoutExitCode(envelope)).toBe(0);
	});

	test("a preflight call with no answer makes the whole selection incomplete; nothing is dispatched", async () => {
		const f = fake({
			inventory: [[CTL, C1]],
			preflight: {
				"*2": {
					selected: true,
					sent: true,
					error: new CentrsError({ code: "transport/timeout", summary: "t" }),
				},
			},
		});
		const error = await rejection(runFake(f));
		expect(error.code).toBe("cmr/selection-incomplete");
		expect(f.dispatch).toEqual([]);
	});

	test("a member whose ids changed between validation and dispatch is not sent the command", async () => {
		const f = fake({
			inventory: [
				[CTL, C1],
				[CTL, { ...C1, ids: "EEEE/CCCC" }],
			],
		});
		const envelope = await runFake(f);
		expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
		expect(envelope.data.targets[1]).toMatchObject({
			ok: false,
			error: { code: "cmr/membership-changed" },
		});
		expect(fanoutExitCode(envelope)).toBe(2);
	});

	test("an empty selection is success with a warning, not an error", async () => {
		const f = fake({
			inventory: [[CTL, C1]],
			preflight: { "*1": notSelected, "*2": notSelected },
		});
		const envelope = await runFake(f);
		expect(envelope.data.summary.total).toBe(0);
		expect(envelope.warnings.map((w) => w.code)).toContain(
			"cmr/empty-selection",
		);
		expect(fanoutExitCode(envelope)).toBe(0);
	});

	test("an empty selection is an error for a write, even with --yes (#460)", async () => {
		const f = fake({
			inventory: [[CTL, C1]],
			preflight: { "*1": notSelected, "*2": notSelected },
		});
		const error = await runFake(f, {
			command: '/system/note/set note="x"',
			yes: true,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(CentrsError);
		expect(error).toMatchObject({
			code: "cmr/empty-selection",
			context: { labels: "lab", inventory: 2, write: true },
		});
		expect(f.dispatch).toEqual([]);
	});

	for (const command of [":put x", '/system/note/set note="x"']) {
		test(`a login RouterOS refuses run-script is routeros/permission-denied, not an incomplete selection: ${command} (#527)`, async () => {
			const refused: CmrScriptOutcome = {
				selected: true,
				sent: true,
				error: new CentrsError({
					code: "routeros/permission-denied",
					summary: "x",
					context: { detail: "not enough permissions (9)" },
				}),
			};
			const f = fake({
				inventory: [[CTL, C1]],
				preflight: { "*1": refused, "*2": refused },
			});
			const error = await rejection(
				runFake(f, { command, yes: true, username: "agent" }),
			);
			expect(error).toMatchObject({
				code: "routeros/permission-denied",
				context: {
					detail: "not enough permissions (9)",
					path: "/cmr/device/run-script",
					requiredPolicies: ["read", "write", "test", "reboot"],
					username: "agent",
				},
			});
			expect(error.remediation).toContain("for a read as well as a write");
			expect(
				buildExecuteCmrErrorEnvelope(
					{ targetInput: "192.0.2.1", via: "https" },
					error,
				).meta.via,
			).toBe("rest-api");
			expect(f.dispatch).toEqual([]);
		});
	}

	describe("a client that matches but is not paired (#657)", () => {
		// The two rows a 7.26rc4 controller showed; RouterOS refuses both with
		// `no devices selected`, like a label miss.
		const LOST: CmrDevice = {
			...C1,
			labels: ["lab", "c1"],
			pending: false,
			remotePending: true,
			state: "pair: device:password required, cmr:ok",
		};
		const NEVER: CmrDevice = {
			...C3,
			labels: ["lab", "c3"],
			pending: true,
			remotePending: true,
			state: "pair: device:password required, cmr:waiting confirmation",
		};
		const WRITE = '/system/note/set note="x"';

		for (const command of ["/system/identity/print", WRITE]) {
			test(`lost its pairing: a failed member, the others run: ${command}`, async () => {
				const f = fake({
					inventory: [[CTL, LOST]],
					preflight: { "*2": notSelected },
				});
				const envelope = await runFake(f, { command, yes: true });
				expect(codes(envelope)).toEqual(["ok", "cmr/client-not-paired"]);
				const target = envelope.data.targets[1];
				expect(target).toMatchObject({
					error: { context: { identity: "c1", state: LOST.state } },
				});
				expect(envelope.meta.operation?.cmr).toMatchObject({
					selected: 2,
					dispatched: 1,
				});
				expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
				expect(fanoutExitCode(envelope)).toBe(2);
			});

			test(`never approved: a warning, the exit code does not change: ${command}`, async () => {
				const f = fake({
					inventory: [[CTL, NEVER]],
					preflight: { "*3": notSelected },
				});
				const envelope = await runFake(f, { command, yes: true });
				expect(codes(envelope)).toEqual(["ok"]);
				expect(envelope.warnings).toMatchObject([
					{
						code: "cmr/client-not-paired",
						context: { devices: [{ id: "*3", identity: "c3" }] },
					},
				]);
				expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
				expect(fanoutExitCode(envelope)).toBe(0);
			});

			test(`an unpaired client the labels do not match is not mentioned: ${command}`, async () => {
				const f = fake({
					inventory: [[CTL, LOST, NEVER]],
					preflight: { "*2": notSelected, "*3": notSelected },
				});
				const envelope = await runFake(f, {
					command,
					labels: "other",
					yes: true,
				});
				expect(codes(envelope)).toEqual(["ok"]);
				expect(envelope.warnings).toEqual([]);
			});
		}

		test("the write gate counts a lost pairing as excluded, and a refusal keeps the warning", async () => {
			const f = fake({
				inventory: [[CTL, LOST, NEVER]],
				preflight: { "*2": notSelected, "*3": notSelected },
			});
			const error = await rejection(runFake(f, { command: WRITE }));
			expect(error.code).toBe("usage/confirmation-required");
			expect(error.context).toMatchObject({ routers: 1, excluded: 1 });
			expect(
				buildExecuteCmrErrorEnvelope(
					{ targetInput: "192.0.2.1", via: "native-api" },
					error,
				).warnings.map((w) => w.code),
			).toEqual(["cmr/client-not-paired"]);
			expect(f.dispatch).toEqual([]);
		});

		test("the only match lost its pairing: named, not an empty selection", async () => {
			const f = fake({
				inventory: [[LOST]],
				preflight: { "*2": notSelected },
			});
			const envelope = await runFake(f, { command: WRITE, yes: true });
			expect(codes(envelope)).toEqual(["cmr/client-not-paired"]);
			expect(envelope.warnings).toEqual([]);
			expect(fanoutExitCode(envelope)).toBe(1);
		});

		test("the only match was never approved: a read warns, a write is an error", async () => {
			const options = {
				inventory: [[NEVER]],
				preflight: { "*3": notSelected },
			};
			const read = await runFake(fake(options));
			expect(read.data.summary.total).toBe(0);
			expect(read.warnings.map((w) => w.code)).toEqual([
				"cmr/client-not-paired",
			]);
			const error = await rejection(
				runFake(fake(options), { command: WRITE, yes: true }),
			);
			expect(error).toMatchObject({
				code: "cmr/client-not-paired",
				context: { write: true, devices: [{ identity: "c3" }] },
			});
			expect(
				buildExecuteCmrErrorEnvelope(
					{ targetInput: "192.0.2.1", via: "native-api" },
					error,
				).warnings.map((w) => w.code),
			).toEqual(["cmr/client-not-paired"]);
		});

		test("a never-approved device whose row goes away stays a warning", async () => {
			const f = fake({
				inventory: [[CTL, NEVER], [CTL]],
				preflight: { "*3": notSelected },
			});
			const envelope = await runFake(f, { command: WRITE, yes: true });
			expect(codes(envelope)).toEqual(["ok"]);
			expect(envelope.warnings.map((w) => w.code)).toEqual([
				"cmr/client-not-paired",
			]);
			expect(fanoutExitCode(envelope)).toBe(0);
		});

		// The preflight ran between two inventory reads; [first, second, result].
		const PAIRED: CmrDevice = { ...C1, labels: ["lab", "c1"] };
		const APPROVED: CmrDevice = { ...C3, labels: ["lab", "c3"] };
		const races: Array<[string, CmrDevice, CmrDevice | undefined, string[]]> = [
			["lost its pairing", PAIRED, LOST, ["ok", "cmr/client-not-paired"]],
			[
				"is unpaired and gained the label",
				{ ...LOST, labels: ["old"] },
				LOST,
				["ok", "cmr/client-not-paired"],
			],
			["was removed", PAIRED, undefined, ["ok", "cmr/membership-changed"]],
			[
				"was unpaired and then removed",
				LOST,
				undefined,
				["ok", "cmr/membership-changed"],
			],
			[
				"was removed and came back under another key",
				PAIRED,
				{ ...PAIRED, ids: "EEEE/CCCC" },
				["ok", "cmr/membership-changed"],
			],
			[
				"was approved by the controller only",
				NEVER,
				{ ...NEVER, pending: false, state: LOST.state },
				["ok", "cmr/client-not-paired"],
			],
			[
				"was approved and finished pairing",
				NEVER,
				APPROVED,
				["ok", "cmr/membership-changed"],
			],
			["lost the label", PAIRED, { ...PAIRED, labels: ["old"] }, ["ok"]],
			[
				"lost the label and then its pairing",
				PAIRED,
				{ ...LOST, labels: ["old"] },
				["ok"],
			],
			[
				"shows a label RouterOS no longer selects it by",
				PAIRED,
				PAIRED,
				["ok"],
			],
		];
		for (const [name, first, second, expected] of races) {
			test(`refused at preflight while it ${name}: ${expected.at(-1)}`, async () => {
				const f = fake({
					inventory: [[CTL, first], second ? [CTL, second] : [CTL]],
					preflight: { [first.id]: notSelected },
				});
				const envelope = await runFake(f, { command: WRITE, yes: true });
				expect(codes(envelope)).toEqual(expected);
				expect(envelope.warnings).toEqual([]);
				expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
			});
		}

		test("lost its pairing and got it back while it was checked: asked again, and runs", async () => {
			let asked = 0;
			const f = fake({
				inventory: [[CTL, PAIRED]],
				preflight: { "*2": () => (asked++ === 0 ? notSelected : accepted()) },
			});
			const envelope = await runFake(f, { command: WRITE, yes: true });
			expect(codes(envelope)).toEqual(["ok", "ok"]);
			expect(asked).toBe(2);
			expect(f.dispatch.map((c) => c.numbers).sort()).toEqual(["*1", "*2"]);
		});

		test.each([
			["lost its pairing", LOST, ["ok", "cmr/client-not-paired"]],
			["was removed", undefined, ["ok", "cmr/membership-changed"]],
			["lost the label", { ...PAIRED, labels: ["old"] }, ["ok"]],
			["is still paired", PAIRED, ["ok"]],
		] as Array<[string, CmrDevice | undefined, string[]]>)(
			"refused twice, and by then it %s",
			async (_name, third, expected) => {
				const f = fake({
					inventory: [
						[CTL, PAIRED],
						[CTL, PAIRED],
						third ? [CTL, third] : [CTL],
					],
					preflight: { "*2": notSelected },
				});
				const envelope = await runFake(f, { command: WRITE, yes: true });
				expect(codes(envelope)).toEqual(expected);
				expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
			},
		);

		test("no answer to the second question stops the run", async () => {
			let asked = 0;
			const f = fake({
				inventory: [[CTL, PAIRED]],
				preflight: {
					"*2": () =>
						asked++ === 0 ? notSelected : { selected: true, sent: true },
				},
			});
			const error = await rejection(runFake(f, { command: WRITE, yes: true }));
			expect(error.code).toBe("cmr/selection-incomplete");
			expect(f.dispatch).toEqual([]);
		});

		test("validated, then unpaired before the write gate: counted as excluded", async () => {
			const inventory = [
				[CTL, PAIRED],
				[CTL, LOST],
			];
			const refused = await rejection(
				runFake(fake({ inventory }), { command: WRITE }),
			);
			expect(refused.context).toMatchObject({ routers: 1, excluded: 1 });
			const f = fake({ inventory });
			const envelope = await runFake(f, { command: WRITE, yes: true });
			expect(codes(envelope)).toEqual(["ok", "cmr/client-not-paired"]);
			expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
		});

		test("unpaired after the write gate: not sent the command", async () => {
			const f = fake({ inventory: [[PAIRED], [PAIRED], [LOST]] });
			const envelope = await runFake(f, { command: WRITE, yes: true });
			expect(codes(envelope)).toEqual(["cmr/client-not-paired"]);
			expect(f.dispatch).toEqual([]);
		});

		test("binding context keeps the labels when it is serialized", async () => {
			const f = fake({
				inventory: [[PAIRED], [{ ...PAIRED, ids: "EEEE/CCCC" }]],
			});
			const envelope = JSON.parse(JSON.stringify(await runFake(f)));
			expect(envelope.data.targets[0].error.context).toMatchObject({
				before: { labels: ["lab", "c1"] },
				after: { labels: ["lab", "c1"] },
			});
		});

		test("a device-chosen name with control characters stays valid YAML", async () => {
			const identity = "c3\u0080\u0085\u2028\u007f";
			const envelope = await runFake(
				fake({
					inventory: [[CTL, { ...NEVER, identity }]],
					preflight: { "*3": notSelected },
				}),
			);
			const yaml = toYaml(JSON.parse(JSON.stringify(envelope.warnings)));
			expect(yaml).toMatch(/^[\x20-\x7e\n]*$/);
			expect(Bun.YAML.parse(yaml)).toMatchObject([
				{ context: { devices: [{ identity }] } },
			]);
		});

		test("a device-chosen name cannot add a line to the text error", async () => {
			const identity = "c3\n[ok] forged";
			const error = await rejection(
				runFake(
					fake({
						inventory: [[{ ...NEVER, identity }]],
						preflight: { "*3": notSelected },
					}),
					{ command: WRITE, yes: true },
				),
			);
			expect(error.summary).not.toContain("\n");
			expect(error.context).toMatchObject({ devices: [{ identity }] });
		});
	});

	test("a login refused only at dispatch is a definite refusal for that member, not an unknown outcome", async () => {
		const f = fake({
			inventory: [[CTL, C1]],
			dispatch: {
				"*2": {
					selected: true,
					sent: true,
					error: new CentrsError({
						code: "routeros/permission-denied",
						summary: "x",
						context: { detail: "not enough permissions (9)" },
					}),
				},
			},
		});
		const envelope = await runFake(f, {
			command: '/system/note/set note="x"',
			yes: true,
			username: "agent",
		});
		expect(codes(envelope)).toEqual(["ok", "routeros/permission-denied"]);
		expect(envelope.meta.operation?.cmr.dispatched).toBe(1);
		const target = envelope.data.targets[1];
		expect(target).toMatchObject({
			error: {
				context: { username: "agent", identity: "c1", dispatched: false },
			},
		});
		expect(target?.ok === false && target.error.summary).toContain(
			"was not sent to c1",
		);
	});

	// The two ways a missing `/cmr/device` arrives (7.24.5 CHR, no `cmr` package).
	const missingMenu: Array<[string, CentrsError]> = [
		[
			"native-api",
			new CentrsError({
				code: "routeros/unknown-path",
				summary: "x",
				context: { detail: "no such command prefix" },
			}),
		],
		[
			"rest-api",
			new CentrsError({
				code: "routeros/request-failed",
				summary: "x",
				context: { detail: "no such command or directory (cmr)" },
			}),
		],
	];
	for (const [via, error] of missingMenu) {
		test(`a missing /cmr/device (${via}) is named as not a controller`, async () => {
			const f = fake({ inventory: [error] });
			expect((await rejection(runFake(f))).code).toBe("cmr/not-a-controller");
		});
	}

	// What the target says about itself decides which error names the gap.
	const withAbsence = (absence: CmrAbsence) => {
		const f = fake({ inventory: [missingMenu[0]?.[1] as CentrsError] });
		f.controller.absence = async () => absence;
		return f;
	};

	for (const version of ["7.25", "7.24.5 (stable)", "7.26beta5", "7.26rc1"]) {
		test(`RouterOS ${version} is named as too old for CMR, not a missing package`, async () => {
			const error = await rejection(runFake(withAbsence({ version })));
			expect(error.code).toBe("routeros/version-unsupported");
			expect(error.summary).toContain(`RouterOS ${version}`);
			expect(error.summary).toContain("7.26rc2");
			expect(error.context).toMatchObject({
				capability: "cmr-controller",
				version,
				versionSource: "live",
				supported: [{ min: "7.26rc2" }],
			});
		});
	}

	test("a 7.26 router without the package is named as such", async () => {
		const error = await rejection(runFake(withAbsence({ version: "7.26rc4" })));
		expect(error.code).toBe("cmr/not-a-controller");
		expect(error.summary).toContain("`cmr` package is not installed");
		expect(error.context).toMatchObject({ version: "7.26rc4" });
	});

	test("a CMR client names its controller", async () => {
		const error = await rejection(
			runFake(
				withAbsence({
					version: "7.26",
					controllerIdentity: "ctl",
					controllerAddress: "10.255.0.1",
				}),
			),
		);
		expect(error.code).toBe("cmr/not-a-controller");
		expect(error.summary).toContain("CMR client of ctl (10.255.0.1)");
	});

	test("an unreadable version keeps the plain not-a-controller error", async () => {
		const f = fake({ inventory: [missingMenu[1]?.[1] as CentrsError] });
		f.controller.absence = async () => {
			throw new CentrsError({ code: "transport/timeout", summary: "t" });
		};
		const error = await rejection(runFake(f));
		expect(error.code).toBe("cmr/not-a-controller");
		expect(error.context).not.toHaveProperty("version");
	});

	test("any other inventory failure (e.g. permissions) propagates unchanged", async () => {
		const f = fake({
			inventory: [
				new CentrsError({
					code: "routeros/command-failed",
					summary: "x",
					context: { detail: "not enough permissions (9)" },
				}),
			],
		});
		expect((await rejection(runFake(f))).code).toBe("routeros/command-failed");
	});

	test("an inventory that cannot be re-read after dispatch leaves sent results unknown", async () => {
		const unreadable = new CentrsError({
			code: "transport/timeout",
			summary: "t",
		});
		// S1, S2, one re-bind read per member, then S3.
		const f = fake({
			inventory: [[CTL, C1], [CTL, C1], [CTL, C1], [CTL, C1], unreadable],
		});
		const envelope = await runFake(f);
		expect(f.dispatch.length).toBe(2);
		expect(codes(envelope)).toEqual([
			"cmr/outcome-unknown",
			"cmr/outcome-unknown",
		]);
	});

	test("a key change after dispatch makes even a runtime failure unknown; a CMR skip stays a skip", async () => {
		const f = fake({
			inventory: [
				[CTL, C1],
				[CTL, C1],
				[CTL, C1],
				[CTL, C1],
				[
					{ ...CTL, ids: "9999/CCCC" },
					{ ...C1, ids: "EEEE/CCCC" },
				],
			],
			dispatch: {
				"*1": row("failed", "no such item (/interface/set; line 1)\n"),
				"*2": row("skipped", "disconnected"),
			},
		});
		const envelope = await runFake(f);
		expect(codes(envelope)).toEqual([
			"cmr/outcome-unknown",
			"cmr/client-disconnected",
		]);
	});

	test("cancelling while the pre-dispatch inventory is read sends nothing", async () => {
		const abort = new AbortController();
		const f = fake({
			inventory: [[CTL, C1]],
			onRead: (read) => {
				if (read === 1) abort.abort();
			},
		});
		const error = await rejection(runFake(f, { signal: abort.signal }));
		expect(error.code).toBe("cmr/cancelled");
		expect(f.dispatch).toEqual([]);
	});

	// Production adapters REJECT when the caller aborts mid-read; the fake above
	// resolves. Both S1 and S2 must still say cancelled, not transport.
	for (const [phase, read] of [
		["S1", 0],
		["S2", 1],
	] as const) {
		test(`an inventory read the abort makes reject (${phase}) is cmr/cancelled, not a transport fault`, async () => {
			const abort = new AbortController();
			let reads = 0;
			const f = fake({ inventory: [[CTL, C1]] });
			const devices = f.controller.devices.bind(f.controller);
			f.controller.devices = async () => {
				if (reads++ === read) {
					abort.abort();
					throw new CentrsError({
						code: "transport/network",
						summary: "Network request to 192.0.2.1 failed.",
					});
				}
				return devices();
			};
			const error = await rejection(runFake(f, { signal: abort.signal }));
			expect(error.code).toBe("cmr/cancelled");
			expect(f.preflight.length).toBe(read === 0 ? 0 : 2);
			expect(f.dispatch).toEqual([]);
		});
	}

	test("a client replaced while the write prompt waits is never sent the command", async () => {
		const inventory: Array<CmrDevice[]> = [[CTL, C1]];
		const f = fake({ inventory });
		const envelope = await runFake(f, {
			command: '/system/note/set note="review"',
			stdinIsTty: true,
			confirm: async () => {
				inventory.push([CTL, { ...C1, ids: "EEEE/CCCC" }]);
				return true;
			},
		});
		expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
		expect(codes(envelope)).toEqual(["ok", "cmr/membership-changed"]);
		expect(envelope.data.targets[1]).toMatchObject({
			error: { context: { after: { ids: "EEEE/CCCC" } } },
		});
		expect(envelope.meta.operation?.cmr.dispatched).toBe(1);
	});

	test("a client replaced while queued behind the pool is never sent the command", async () => {
		const inventory: Array<CmrDevice[]> = [[CTL, C1, C3]];
		const f = fake({
			inventory,
			onDispatch: () => {
				if (inventory.length === 1) inventory.push([CTL, C1]); // C3 left
			},
		});
		const envelope = await runFake(f, { concurrency: 1 });
		expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1", "*2"]);
		expect(codes(envelope)).toEqual(["ok", "ok", "cmr/membership-changed"]);
		expect(envelope.data.targets[2]).toMatchObject({
			error: { context: { after: null } },
		});
	});

	test("cancelling during a member's re-bind read sends nothing to it", async () => {
		const abort = new AbortController();
		let reads = 0;
		const f = fake({ inventory: [[C1]] });
		const devices = f.controller.devices.bind(f.controller);
		f.controller.devices = async () => {
			if (reads++ === 2) {
				abort.abort();
				throw new CentrsError({ code: "transport/network", summary: "n" });
			}
			return devices();
		};
		const envelope = await runFake(f, { signal: abort.signal });
		expect(f.dispatch).toEqual([]);
		expect(envelope.data.targets[0]).toMatchObject({
			ok: false,
			error: { code: "cmr/cancelled", context: { dispatched: false } },
		});
	});

	test("a re-bind read that fails sends nothing to that member and says so", async () => {
		const f = fake({
			inventory: [
				[C1],
				[C1],
				new CentrsError({ code: "transport/timeout", summary: "t" }),
			],
		});
		const envelope = await runFake(f);
		expect(f.dispatch).toEqual([]);
		expect(envelope.data.targets[0]).toMatchObject({
			ok: false,
			error: {
				code: "transport/timeout",
				context: { dispatched: false },
			},
		});
	});
});

describe("execute --cmr: client validation completeness", () => {
	test("the classifier alone accepts empty and clipped text, which is why completeness is gated first", () => {
		expect(() => classifyParseResult("", "/x")).not.toThrow();
		expect(() =>
			classifyParseResult("(evl /putmessage=xxx...(+597 B)", "/x"),
		).not.toThrow();
	});

	// Each case names the reason it must be refused for, so a guard that only
	// passes because a later guard catches the same fixture shows up as red.
	const incomplete: Array<[string, CmrScriptOutcome, string]> = [
		["empty output", row("success", ""), "completion marker missing"],
		["nonce only", row("success", `${NONCE}\r\n`), "empty `:parse` return"],
		[
			"clipped by CMR",
			row("success", `(evl /putmessage=xxxx\n...(+597 B)`),
			"output clipped",
		],
		[
			// Two IL lines and no nonce: without the marker check the first line
			// would pass as a complete, accepted parse.
			"missing completion marker",
			row("success", "(evl /system/identity/print)\r\n(evl /x)\r\n"),
			"completion marker missing",
		],
		["last row still running", row("running", ""), "last status running"],
		["not IL", row("success", `hello\r\n${NONCE}\r\n`), "not IL"],
		[
			"parenthesized but not IL",
			row("success", `(not IL)\r\n${NONCE}\r\n`),
			"not IL",
		],
		["comment-only parse (`/`)", row("success", `/\r\n${NONCE}\r\n`), "not IL"],
		[
			"validation call failed",
			row("failed", "std failure: timeout (13)"),
			"status failed",
		],
	];
	for (const [name, outcome, reason] of incomplete) {
		test(`${name} → cmr/validation-incomplete (${reason}), not dispatched`, async () => {
			const f = fake({ inventory: [[CTL, C1]], preflight: { "*2": outcome } });
			const envelope = await runFake(f);
			expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
			const target = envelope.data.targets[1];
			expect(target).toMatchObject({
				ok: false,
				error: { code: "cmr/validation-incomplete" },
				meta: {
					validation: {
						stages: [
							{ stage: "offline", result: "passed" },
							{ stage: "device", result: "skipped" },
						],
					},
				},
			});
			expect(target?.ok === false && target.error.summary).toContain(reason);
		});
	}

	test("a client-side :parse rejection fails that member only", async () => {
		const f = fake({
			inventory: [[CTL, C1]],
			preflight: {
				"*2": row("success", `syntax error (line 1 column 12)\r\n${NONCE}\r\n`),
			},
		});
		const envelope = await runFake(f, { command: "/cmr/device/print" });
		expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
		expect(envelope.data.targets[1]).toMatchObject({
			ok: false,
			// The client lacks the `cmr` package, and the absent-menu table names it.
			error: { code: "validation/package-missing" },
			meta: { validation: { result: "failed", source: CMR_VALIDATION_SOURCE } },
		});
	});

	test("a relative menu change before the command is accepted IL", async () => {
		const f = fake({
			inventory: [[C1]],
			preflight: {
				"*2": row(
					"success",
					`/system/;(evl /system/identity/print)\r\n${NONCE}\r\n`,
				),
			},
		});
		const envelope = await runFake(f, {
			command: "/system; identity/print",
			yes: true,
		});
		expect(f.dispatch.map((c) => c.numbers)).toEqual(["*2"]);
		expect(envelope.data.targets[0]?.ok).toBe(true);
	});

	test("a client whose :parse resolves to the dashboard is refused, not dispatched", async () => {
		const f = fake({
			inventory: [[C1]],
			preflight: {
				"*2": row(
					"success",
					`/cmr/device/;(evl /cmr/device/dashboard)\r\n${NONCE}\r\n`,
				),
			},
		});
		const envelope = await runFake(f, { command: "/cmr/device; dashboard" });
		expect(f.dispatch).toEqual([]);
		expect(envelope.data.targets[0]).toMatchObject({
			ok: false,
			error: { code: "cmr/console-only" },
		});
	});

	test("an unknown attribute on the client is validation/unknown-attribute", async () => {
		const f = fake({
			inventory: [[C1]],
			preflight: {
				"*2": row(
					"success",
					`(evl bad parameter foo (line 1 column 24) /ip/address/add)\r\n${NONCE}\r\n`,
				),
			},
		});
		const envelope = await runFake(f, {
			command: "/ip/address/add foo=bar",
			yes: true,
		});
		expect(envelope.data.targets[0]).toMatchObject({
			ok: false,
			error: { code: "validation/unknown-attribute" },
			meta: { validation: { syntax: true, semantic: false } },
		});
		expect(f.dispatch).toEqual([]);
	});

	test("--no-validate still proves membership and liveness, with validation reported disabled", async () => {
		const f = fake({
			inventory: [[C1]],
			preflight: { "*2": row("success", `${NONCE}\r\n`) },
		});
		const envelope = await runFake(f, { validate: false });
		expect(f.preflight[0]?.script).toBe(`:put "${NONCE}"`);
		expect(envelope.data.targets[0]).toMatchObject({
			ok: true,
			meta: { validation: { enabled: false } },
		});
	});
});

describe("execute --cmr: dispatch outcomes", () => {
	const cases: Array<[string, CmrScriptOutcome, string]> = [
		["CMR timeout", row("failed", "timed out (6)"), "cmr/outcome-unknown"],
		[
			"CMR 60 s ceiling",
			row("failed", "std failure: timeout (13)"),
			"cmr/outcome-unknown",
		],
		[
			"runtime error",
			row("failed", "no such item (/interface/set; line 1)\n"),
			"routeros/",
		],
		["skipped", row("skipped", "disconnected"), "cmr/client-disconnected"],
		[
			"policy the CMR script lacks",
			row("failed", "not enough permissions (9) (/user/add; line 1)\n"),
			"cmr/policy-denied",
		],
		[
			"sent, no final row",
			{
				selected: true,
				sent: true,
				row: { device: "c1", status: "running", output: "", section: 3 },
			},
			"cmr/outcome-unknown",
		],
		[
			"sent, call lost",
			{
				selected: true,
				sent: true,
				error: new CentrsError({
					code: "transport/connection-closed",
					summary: "closed",
				}),
			},
			"cmr/outcome-unknown",
		],
		["left the labels", notSelected, "cmr/membership-changed"],
		[
			"never sent",
			{
				selected: true,
				sent: false,
				error: new CentrsError({
					code: "transport/connection-refused",
					summary: "refused",
				}),
			},
			"transport/connection-refused",
		],
	];
	for (const [name, outcome, code] of cases) {
		test(`${name} → ${code}`, async () => {
			const f = fake({ inventory: [[C1]], dispatch: { "*2": outcome } });
			const envelope = await runFake(f);
			const target = envelope.data.targets[0];
			expect(target?.ok).toBe(false);
			expect(target?.ok === false && target.error.code.startsWith(code)).toBe(
				true,
			);
			expect(f.dispatch.length).toBe(1);
		});
	}

	test("a policy refusal after earlier output is cmr/policy-denied and keeps that output", async () => {
		// 7.26rc2 and rc4 (CMR11b): the earlier statements ran.
		const output = "before\r\nnot enough permissions (9) (:export; line 3)\r\n";
		const f = fake({
			inventory: [[C1]],
			dispatch: { "*2": row("failed", output) },
		});
		const envelope = await runFake(f, {
			command: ':put before\n/system/note/set note="x"\n/export file=x',
			yes: true,
		});
		const target = envelope.data.targets[0];
		expect(target).toMatchObject({
			ok: false,
			error: { code: "cmr/policy-denied", context: { output } },
		});
		expect(target?.ok === false && target.error.summary).toContain(
			"`not enough permissions (9) (:export; line 3)`",
		);
	});

	test("only the last line of a failed client script picks the code", async () => {
		const output =
			"not enough permissions (9) on an earlier check\r\nno such item (4) (/ip/address/set; line 2)\r\n";
		const f = fake({
			inventory: [[C1]],
			dispatch: { "*2": row("failed", output) },
		});
		const target = (await runFake(f)).data.targets[0];
		expect(target).toMatchObject({
			ok: false,
			error: {
				code: "routeros/no-such-item",
				context: { detail: output.trim() },
			},
		});
	});

	test("a controller error that only mentions permissions does not claim nothing was sent", async () => {
		const f = fake({
			inventory: [[C1]],
			dispatch: {
				"*2": {
					selected: true,
					sent: true,
					error: new CentrsError({
						code: "routeros/permission-denied",
						summary: "x",
						context: {
							detail:
								"invalid value for script: expected string, got not enough permissions",
						},
					}),
				},
			},
		});
		const target = (await runFake(f)).data.targets[0];
		expect(target).toMatchObject({
			ok: false,
			error: { code: "cmr/outcome-unknown" },
		});
		expect(JSON.stringify(target)).not.toContain('"dispatched":false');
	});

	test("a write is dispatched exactly once even when the call is lost (no retry)", async () => {
		const f = fake({
			inventory: [[C1]],
			dispatch: {
				"*2": {
					selected: true,
					sent: true,
					error: new CentrsError({
						code: "transport/network",
						summary: "reset",
					}),
				},
			},
		});
		const envelope = await runFake(f, {
			command: "/ip/address/add address=192.0.2.9/32 interface=ether1",
			yes: true,
		});
		expect(f.dispatch.length).toBe(1);
		expect(envelope.data.targets[0]).toMatchObject({
			ok: false,
			error: { code: "cmr/outcome-unknown" },
		});
	});

	test("clipped command output is success with a truncation warning", async () => {
		const f = fake({
			inventory: [[C1]],
			dispatch: { "*2": row("success", "aaaa\n...(+597 B)") },
		});
		const envelope = await runFake(f);
		const target = envelope.data.targets[0];
		expect(target?.ok).toBe(true);
		expect(target?.warnings.map((w) => w.code)).toEqual([
			"cmr/output-truncated",
		]);
		expect(target?.meta.truncated).toMatchObject({ truncated: true });
	});

	test("--max-results is enforced per member in UTF-8 bytes; the error says the command ran", async () => {
		const output = `${"é".repeat(1_000)}\r\n`;
		const dispatch = { "*2": row("success", output) };
		const unbounded = await runFake(fake({ inventory: [[C1]], dispatch }), {
			format: "json",
		});
		// The budget is per member as it would render alone (as plain fan-out
		// applies it), so measure the full meta, not the compacted target.
		const member = unbounded.data.targets[0];
		if (!member) throw new Error("no member");
		const rendered = JSON.stringify(
			expandFanoutTarget(unbounded, member),
			null,
			2,
		);
		const bytes = new TextEncoder().encode(rendered).length;
		// Between the character count and the byte count: only UTF-8 counting trips.
		const budget = Math.floor((rendered.length + bytes) / 2);
		expect(rendered.length).toBeLessThan(budget);

		const f = fake({ inventory: [[C1]], dispatch });
		const envelope = await runFake(f, {
			format: "json",
			maxResultsBytes: budget,
		});
		expect(f.dispatch.length).toBe(1);
		expect(envelope.data.targets[0]).toMatchObject({
			ok: false,
			error: {
				code: "input/max-results-exceeded",
				context: { maxResultsBytes: budget, dispatched: true },
			},
		});
		expect(JSON.stringify(envelope)).not.toContain("é".repeat(100));

		const roomy = await runFake(fake({ inventory: [[C1]], dispatch }), {
			format: "json",
			// The budget itself is echoed in meta, so leave room for that field.
			maxResultsBytes: bytes + 64,
		});
		expect(codes(roomy)).toEqual(["ok"]);
	});

	test("a key change seen after dispatch turns a success into an unknown outcome", async () => {
		const f = fake({
			inventory: [[C1], [C1], [C1], [{ ...C1, ids: "FFFF/CCCC" }]],
		});
		const envelope = await runFake(f);
		expect(envelope.data.targets[0]).toMatchObject({
			ok: false,
			error: { code: "cmr/outcome-unknown" },
		});
	});
});

describe("execute --cmr: write gate and cancellation", () => {
	test("a write without --yes is refused before dispatch, naming the count and the excluded", async () => {
		const f = fake({
			inventory: [[CTL, C1]],
			preflight: {
				"*2": row("success", `syntax error (line 1 column 3)\r\n${NONCE}\r\n`),
			},
		});
		const error = await rejection(
			runFake(f, {
				command: "/ip/address/add address=192.0.2.9/32 interface=ether1",
			}),
		);
		expect(error.code).toBe("usage/confirmation-required");
		expect(error.context).toMatchObject({ routers: 1, excluded: 1 });
		expect(f.dispatch).toEqual([]);
	});

	test("cancelling at the write prompt sends nothing", async () => {
		const abort = new AbortController();
		const f = fake({ inventory: [[CTL, C1]] });
		const envelope = await runFake(f, {
			command: "/ip/address/add address=192.0.2.9/32 interface=ether1",
			stdinIsTty: true,
			signal: abort.signal,
			confirm: async () => {
				abort.abort();
				return true;
			},
		});
		expect(f.dispatch).toEqual([]);
		expect(
			envelope.data.targets.map((t) => (t.ok ? "ok" : t.error.code)),
		).toEqual(["cmr/cancelled", "cmr/cancelled"]);
	});

	test("Ctrl-C while the write prompt waits ends the prompt; nothing is sent", async () => {
		const abort = new AbortController();
		const f = fake({ inventory: [[CTL, C1]] });
		setTimeout(() => abort.abort(), 20);
		const envelope = await runFake(f, {
			command: "/ip/address/add address=192.0.2.9/32 interface=ether1",
			stdinIsTty: true,
			signal: abort.signal,
			// A prompt still waiting on stdin: it never answers.
			confirm: () => new Promise<boolean>(() => {}),
		});
		expect(f.dispatch).toEqual([]);
		expect(
			envelope.data.targets.map((t) => (t.ok ? "ok" : t.error.code)),
		).toEqual(["cmr/cancelled", "cmr/cancelled"]);
	}, 2_000);

	test("cancelling during preflight is an outer cmr/cancelled, not a selection fault", async () => {
		const abort = new AbortController();
		abort.abort();
		const f = fake({ inventory: [[CTL, C1]] });
		const error = await rejection(runFake(f, { signal: abort.signal }));
		expect(error.code).toBe("cmr/cancelled");
		expect(f.preflight).toEqual([]);
		expect(f.dispatch).toEqual([]);
	});

	test("cancelling during dispatch: no member is sent after the abort", async () => {
		const abort = new AbortController();
		const f = fake({
			inventory: [[CTL, C1, C3]],
			onDispatch: () => abort.abort(),
		});
		const envelope = await executeCmr(
			{ ...request(), signal: abort.signal, concurrency: 1 },
			HERMETIC_ENV,
			{ controller: () => f.controller, nonce: () => NONCE },
		);
		expect(f.dispatch.map((c) => c.numbers)).toEqual(["*1"]);
		expect(
			envelope.data.targets.slice(1).map((t) => (t.ok ? "ok" : t.error.code)),
		).toEqual(["cmr/cancelled", "cmr/cancelled"]);
	});
});

describe("execute --cmr: cancellation through the production adapters", () => {
	// The fake controller above resolves when cancelled; the real adapters
	// reject. Hold the controller's first answer on loopback, abort once the
	// request has arrived, and the outcome must still be cmr/cancelled.
	test("rest-api: aborting while /cmr/device is held is cmr/cancelled", async () => {
		const arrived = Promise.withResolvers<void>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				arrived.resolve();
				return new Promise<Response>((resolve) => {
					req.signal.addEventListener("abort", () =>
						resolve(new Response(null, { status: 499 })),
					);
				});
			},
		});
		try {
			const abort = new AbortController();
			const running = executeCmr(
				{
					targetInput: "127.0.0.1",
					port: server.port,
					username: "admin",
					password: "",
					via: "rest-api",
					labels: "all",
					command: ":put x",
					stdinIsTty: false,
					timeout: "5s",
					signal: abort.signal,
				},
				HERMETIC_ENV,
			);
			await arrived.promise;
			abort.abort();
			expect((await rejection(running)).code).toBe("cmr/cancelled");
		} finally {
			server.stop(true);
		}
	}, 5_000);

	test("native-api: aborting while the controller login is held is cmr/cancelled", async () => {
		const arrived = Promise.withResolvers<void>();
		const listener = Bun.listen<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data: () => arrived.resolve() },
		});
		try {
			const abort = new AbortController();
			const running = executeCmr(
				{
					targetInput: "127.0.0.1",
					port: listener.port,
					username: "admin",
					password: "",
					via: "native-api",
					labels: "all",
					command: ":put x",
					stdinIsTty: false,
					timeout: "5s",
					signal: abort.signal,
				},
				HERMETIC_ENV,
			);
			await arrived.promise;
			abort.abort();
			expect((await rejection(running)).code).toBe("cmr/cancelled");
		} finally {
			listener.stop(true);
		}
	}, 5_000);
});

describe("execute --cmr: CLI usage", () => {
	let saved: Record<string, string> = {};
	beforeEach(() => {
		saved = {};
		for (const [key, value] of Object.entries(Bun.env)) {
			if (key.startsWith("CENTRS_") && value !== undefined) saved[key] = value;
		}
		for (const key of Object.keys(Bun.env))
			if (key.startsWith("CENTRS_")) delete Bun.env[key];
		Bun.env["CENTRS_SKIP_ENV_FILE"] = "1";
	});
	afterEach(() => {
		for (const key of Object.keys(Bun.env))
			if (key.startsWith("CENTRS_")) delete Bun.env[key];
		Object.assign(Bun.env, saved);
	});

	const usage: Array<[string, string[], string]> = [
		[
			"--labels without --cmr",
			["execute", "ctl", "--labels", "all", "--json", "--", ":put 1"],
			"usage/conflicting-flags",
		],
		[
			"--cmr with a CDB selector",
			[
				"execute",
				"--cmr",
				"--labels",
				"all",
				"--group",
				"g",
				"--json",
				":put 1",
			],
			"usage/conflicting-flags",
		],
		[
			"--cmr with two targets",
			[
				"execute",
				"a",
				"b",
				"--cmr",
				"--labels",
				"all",
				"--json",
				"--",
				":put 1",
			],
			"usage/conflicting-flags",
		],
		[
			"--cmr without --labels",
			["execute", "ctl", "--cmr", "--json", "--", ":put 1"],
			"usage/missing-labels",
		],
	];
	for (const [name, args, code] of usage) {
		test(`${name} → ${code}`, async () => {
			const result = await run(args);
			expect(result.code).toBe(1);
			expect(JSON.parse(result.err).error.code).toBe(code);
		});
	}
});

describe("console-only CMR views are refused before dialing", () => {
	const DASHBOARD = "/cmr/device/dashboard numbers=*2";
	const env = HERMETIC_ENV;
	const target = { targetInput: "192.0.2.1", stdinIsTty: false };

	// The plain (structured) spellings, abbreviated or not. Script spellings
	// are refused from the `:parse` return, below.
	for (const command of [DASHBOARD, "/cmr/dev/dash numbers=*2", "/cm/d/d"]) {
		for (const validate of [true, false]) {
			test(`execute ${JSON.stringify(command)} (validate ${validate})`, async () => {
				const error = await rejection(
					resolveExecuteRequest({ ...target, command, validate }, env),
				);
				expect(error.code).toBe("cmr/console-only");
			});
		}
	}

	test("api with an abbreviated path", async () => {
		const error = await rejection(
			resolveApiRequest(
				{ ...target, method: "POST", endpoint: "cmr/dev/dash" },
				env,
			),
		);
		expect(error.code).toBe("cmr/console-only");
	});

	for (const method of ["POST", "GET"]) {
		test(`api ${method}`, async () => {
			const error = await rejection(
				resolveApiRequest(
					{ ...target, method, endpoint: "/cmr/device/dashboard/" },
					env,
				),
			);
			expect(error.code).toBe("cmr/console-only");
		});
	}

	test("execute --cmr refuses it before reading the inventory", async () => {
		const f = fake({ inventory: [[CTL, C1]] });
		const error = await rejection(runFake(f, { command: DASHBOARD }));
		expect(error.code).toBe("cmr/console-only");
		expect(f.preflight).toEqual([]);
	});

	// Strings and comments are not commands, and a script spelling is left to
	// the device's `:parse` (below), so none of these is refused offline.
	for (const command of [
		"/cmr/device/print",
		"/cmr/device/print detail",
		"/cmr/device/disable *2",
		"/system/device-mode/print",
		":put cmr-device-dashboard",
		':put ("cmr" . "device" . "dashboard")',
		'/cmr/device/run-script labels=all script=":put x"',
		':put "CMR device dashboard"',
		'/system/note/set note="c d d"',
		"# /cmr/device/dashboard\n:put ok",
	]) {
		test(`not refused offline: ${JSON.stringify(command)}`, async () => {
			const resolved = await resolveExecuteRequest({ ...target, command }, env);
			expect(resolved.command).toBe(command);
		});
	}
});

/**
 * `:parse` returns captured on a 7.26beta1 CHR controller (cmr package
 * installed) on 2026-10-13, source → IL. The device resolves abbreviations,
 * console spacing and a relative menu change; strings stay `=` values and
 * comments are dropped. IL glues a command to its first argument's name.
 */
// cspell:ignore dashboardnumbers docommand ifcondition scriptlabels
const DASHBOARD_IL: Array<[string, string, boolean]> = [
	["/cmr/device/dashboard", "(evl /cmr/device/dashboard)", true],
	[
		"/cmr/device/dashboard numbers=0",
		"(evl /cmr/device/dashboardnumbers=0)",
		true,
	],
	["/cmr device dashboard", "(evl /cmr/device/dashboard)", true],
	["/cmr/device; dashboard", "/cmr/device/;(evl /cmr/device/dashboard)", true],
	["/cmr/dev; dash", "/cmr/device/;(evl /cmr/device/dashboard)", true],
	["/cmr dev\ndash", "/cmr/device/;(evl /cmr/device/dashboard)", true],
	["/cmr\ndevice/dashboard", "/cmr/;(evl /cmr/device/dashboard)", true],
	[
		"/cmr/device\n:put x\ndashboard",
		"/cmr/device/;(evl /putmessage=x);(evl /cmr/device/dashboard)",
		true,
	],
	[
		":do { /cmr/device/dashboard } on-error={}",
		"(evl /docommand=;(evl (evl /cmr/device/dashboard));on-error=;(evl /))",
		true,
	],
	[
		":if (true) do={/cmr/dev/dash}",
		"(evl /ifcondition=true;do=;(evl (evl /cmr/device/dashboard)))",
		true,
	],
	[
		":put [/cmr/device/dashboard]",
		"(evl /putmessage=(evl (evl /cmr/device/dashboard)))",
		true,
	],
	["/cmr/device { dashboard }", "(evl (evl /cmr/device/dashboard))", true],
	[
		':put "CMR device dashboard"',
		"(evl /putmessage=CMR device dashboard)",
		false,
	],
	['/system/note/set note="c d d"', "(evl /system/note/setnote=c d d)", false],
	["# /cmr/device/dashboard\n:put ok", "(evl /putmessage=ok)", false],
	[
		':put "(evl /cmr/device/dashboard"',
		"(evl /putmessage=(evl /cmr/device/dashboard)",
		false,
	],
	[
		'/cmr/device/run-script labels=x script="/cmr/device/dashboard"',
		"(evl /cmr/device/run-scriptlabels=;;x;script=/cmr/device/dashboard)",
		false,
	],
	[
		':local f "/cmr/device/dashboard"',
		"(evl /localname=$f;value=/cmr/device/dashboard)",
		false,
	],
	["/cmr/device/apptraffic", "(evl /cmr/device/apptraffic)", false],
];

describe("the dashboard is found in the device's `:parse` return", () => {
	for (const [source, il, invokes] of DASHBOARD_IL) {
		test(`${JSON.stringify(source)} → ${invokes ? "refused" : "accepted"}`, () => {
			expect(ilInvokesCmrDashboard(il)).toBe(invokes);
		});
	}

	/** A loopback REST controller answering `:parse` with the captured IL. */
	function parsingController() {
		const sent: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const body = (await req.json().catch(() => ({}))) as {
					script?: string;
				};
				const script = body.script ?? "";
				const parsed = DASHBOARD_IL.find(
					([source]) =>
						script === `:put [:parse ${routerOsStringLiteral(source)}]`,
				);
				if (parsed) return Response.json({ ret: parsed[1] });
				if (new URL(req.url).pathname === "/rest/console/inspect") {
					return Response.json([
						{ type: "child", "node-type": "arg", name: "note" },
					]);
				}
				sent.push(script || new URL(req.url).pathname);
				return Response.json({ ret: replyToEnd(script, "ok") });
			},
		});
		return { server, sent };
	}
	const controller = parsingController();
	afterAll(() => controller.server.stop(true));
	const common = {
		targetInput: "127.0.0.1",
		username: "admin",
		password: "",
		via: "rest-api",
		yes: true,
		stdinIsTty: false,
		timeout: "2s",
	} as const;
	const env = { CENTRS_SKIP_ENV_FILE: "1", HOME: "/nonexistent-centrs-454" };

	for (const command of ["/cmr/device; dashboard", "/cmr dev\ndash"]) {
		test(`execute ${JSON.stringify(command)} is refused and never sent`, async () => {
			controller.sent.length = 0;
			const envelope = await executeEnvelope(
				{ ...common, port: controller.server.port, command },
				env,
			);
			expect(!envelope.ok && envelope.error.code).toBe("cmr/console-only");
			expect(controller.sent).toEqual([]);
		});
	}

	test("api POST /execute with a relative dashboard script is refused and never sent", async () => {
		controller.sent.length = 0;
		const envelope = await apiEnvelope(
			{
				...common,
				port: controller.server.port,
				method: "POST",
				endpoint: "execute",
				fields: { script: "/cmr/dev; dash" },
			},
			env,
		);
		expect(!envelope.ok && envelope.error.code).toBe("cmr/console-only");
		expect(controller.sent).toEqual([]);
	});

	for (const command of [
		':put "CMR device dashboard"',
		'/system/note/set note="c d d"',
		"# /cmr/device/dashboard\n:put ok",
	]) {
		test(`execute ${JSON.stringify(command)} is sent`, async () => {
			controller.sent.length = 0;
			const envelope = await executeEnvelope(
				{ ...common, port: controller.server.port, command },
				env,
			);
			expect(envelope.ok).toBe(true);
			expect(controller.sent.length).toBe(1);
		});
	}
});

describe("raw run-script through api/execute: validation is scoped to the controller", () => {
	const env = HERMETIC_ENV;
	const codes = (warnings: readonly { code: string }[]) =>
		warnings.map((w) => w.code);

	for (const endpoint of [
		"/cmr/device/run-script",
		"rest/cmr/device/run-script/",
	]) {
		test(`api POST ${endpoint} warns the client script was not validated`, async () => {
			const resolved = await resolveApiRequest(
				{
					targetInput: "127.0.0.1",
					endpoint,
					method: "POST",
					fields: { labels: "all", script: ":put 1" },
				},
				env,
			);
			expect(codes(resolved.warnings)).toEqual([
				"cmr/client-script-not-validated",
			]);
		});
	}

	test("api GET /cmr/device does not warn", async () => {
		const resolved = await resolveApiRequest(
			{ targetInput: "127.0.0.1", endpoint: "/cmr/device", method: "GET" },
			env,
		);
		expect(codes(resolved.warnings)).toEqual([]);
	});

	const commands: Array<[string, string[]]> = [
		[
			'/cmr/device/run-script labels=all script=":put 1"',
			["cmr/client-script-not-validated"],
		],
		[
			'/cmr/device run-script labels=all script=":put 1"',
			["cmr/client-script-not-validated"],
		],
		[
			':do { /cmr/device/run-script labels=all script=":put 1" }',
			["cmr/client-script-not-validated"],
		],
		["/cmr/device/print", []],
		[":put run-script", []],
	];
	for (const [command, expected] of commands) {
		test(`execute ${command}`, async () => {
			const resolved = await resolveExecuteRequest(
				{ targetInput: "127.0.0.1", command },
				env,
			);
			expect(codes(resolved.warnings)).toEqual(expected);
		});
	}
});
