import { afterEach, describe, expect, test } from "bun:test";
import { type ApiRequest, apiEnvelope, apiStream } from "../../src/api.ts";
import type { CentrsErrorCode } from "../../src/errors.ts";
import { executeEnvelope } from "../../src/execute.ts";
import { replyToEnd, sentEndMarker } from "./end-marker-reply.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";
import {
	nativeRouter,
	type Run,
	restRouter,
	stopRouters,
} from "./script-router.ts";

afterEach(stopRouters);

const WRITE = "/ip/firewall/address-list/add list=p address=192.0.2.9; ";
const reaches =
	(output: string): Run =>
	(sent) =>
		replyToEnd(sent, output);

/** Each script, what RouterOS returns for it, and the error code, if it failed. */
const CASES: [script: string, reply: Run, code: CentrsErrorCode | undefined][] =
	[
		[
			`${WRITE}/queue/simple/add name=q target=zz`,
			() =>
				"invalid value for argument target:\r\n    input does not match any value of target-interface",
			"routeros/command-failed",
		],
		[
			":local a 5; :set ($a->1) 5",
			() => "cannot make shallow copy",
			"routeros/command-failed",
		],
		[":put (1 / 0)", () => "division by zero", "routeros/command-failed"],
		[":put a; /quit", () => "a\r\ninterrupted", "routeros/command-failed"],
		[
			`${WRITE}/interface/set nosuch comment=x`,
			() => "no such item (/interface/set; line 1)",
			"routeros/no-such-item",
		],
		[
			":put [:execute {:error boom} as-string]",
			reaches("boom (:error; line 1)"),
			"routeros/command-failed",
		],
		[':put "division by zero"', reaches("division by zero"), undefined],
		[':put "no such item"', reaches("no such item"), undefined],
		[':put ""', reaches(""), undefined],
		[
			":onerror e in={:error boom} do={:put $e}",
			reaches("boom (:error; line 1)"),
			undefined,
		],
		[
			":put 1; /log/print",
			reaches(" 2026-12-31 05:24:00 script,error boom (:error; line 1)"),
			undefined,
		],
		[":put before; :return 5", () => "before\r\n5", undefined],
		[":put a \\\n", () => "a", undefined],
	];

for (const [via, start] of [
	["rest-api", restRouter],
	["native-api", nativeRouter],
] as const) {
	const request = (script: string, port: number): ApiRequest => ({
		targetInput: "127.0.0.1",
		port,
		via,
		username: "admin",
		password: "",
		yes: true,
		endpoint: "execute",
		method: "POST",
		fields: { script },
	});

	describe(`api /execute over ${via} with an end marker (#762)`, () => {
		test.each(CASES)(
			"%j is judged as in execute",
			async (script, run, code) => {
				const sent: string[] = [];
				const port = start(run, sent);
				const viaApi = await apiEnvelope(request(script, port), HERMETIC_ENV);
				const {
					endpoint: _,
					method: __,
					fields: ___,
					...target
				} = request(script, port);
				const viaExecute = await executeEnvelope(
					{ ...target, command: script },
					HERMETIC_ENV,
				);
				expect(sent).toHaveLength(2);
				expect(sent.map((text) => sentEndMarker(text) !== undefined)).toEqual(
					script.endsWith("\\\n") ? [false, false] : [true, true],
				);
				expect(JSON.stringify(viaApi)).not.toContain("centrs-end-");
				if (viaApi.ok || viaExecute.ok) {
					expect(code).toBeUndefined();
					expect(viaExecute.ok && viaExecute.data).toEqual({
						ret: viaApi.ok ? viaApi.data : undefined,
					});
					return;
				}
				expect(viaApi.error.code).toBe(code as CentrsErrorCode);
				expect(viaApi.error).toEqual(viaExecute.error);
				expect(viaApi.warnings).toEqual(viaExecute.warnings);
			},
		);

		test("a script RouterOS refuses to parse applied nothing", async () => {
			const envelope = await apiEnvelope(
				{
					...request(
						`${WRITE}\nnosuch`,
						start(() => "bad command name nosuch (line 2 column 1)", []),
					),
					validate: false,
				},
				HERMETIC_ENV,
			);
			expect(envelope.ok).toBe(false);
			expect(JSON.stringify(envelope)).not.toContain("partialRunPossible");
			expect(envelope.warnings).toEqual([]);
		});
	});

	if (via !== "native-api") continue;
	describe("api /execute --stream with an end marker (#762)", () => {
		async function stream(script: string, run: Run, more = {}) {
			const sent: string[] = [];
			const lines = [];
			for await (const line of apiStream(
				{ ...request(script, start(run, sent)), ...more },
				HERMETIC_ENV,
			))
				lines.push(line);
			expect(JSON.stringify(lines)).not.toContain("centrs-end-");
			expect(lines).toHaveLength(2);
			return { last: lines[1], script: sent[0] ?? "" };
		}

		test.each(CASES)(
			"%j ends in the same result",
			async (script, run, code) => {
				const { last } = await stream(script, run);
				expect(last?.ok).toBe(code === undefined);
				if (last?.ok === false) {
					expect(last.error.code).toBe(code as CentrsErrorCode);
					expect(last.meta.operation?.stream).toMatchObject({
						kind: "summary",
						stopReason: "routeros-error",
					});
				} else {
					expect(last?.data).toMatchObject({ stopReason: "completed" });
				}
			},
		);

		test("the output is in the summary without the marker", async () => {
			const { last, script } = await stream(":put a", reaches("a"));
			expect(sentEndMarker(script)).toBeDefined();
			expect(last).toMatchObject({ ok: true, data: { done: { ret: "a" } } });
		});

		test("a script that --duration stopped did not fail", async () => {
			const { last, script } = await stream(
				":put a; :delay 20s; :put b",
				() => undefined,
				{ duration: "50" },
			);
			expect(sentEndMarker(script)).toBeDefined();
			expect(last).toMatchObject({
				ok: true,
				data: { stopReason: "duration-elapsed" },
			});
		});
	});
}
