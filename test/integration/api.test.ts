import { describe, expect, test } from "bun:test";
import { apiEnvelope, renderApiEnvelope } from "../../src/api.ts";
import {
	exampleIds,
	isChrIntegrationEnabled,
	readEnv,
	recordIntegrationEvidence,
	splitQuickChrAuth,
	startIntegrationChr,
	VALIDATION_REJECT_CODES,
} from "./chr.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

interface ValidationStages {
	result?: string;
	stages?: readonly {
		stage: string;
		source: string;
		result: string;
		reason?: string;
	}[];
}

interface SuccessEnvelope {
	ok: true;
	data: unknown;
	meta: {
		via: string;
		validation?: {
			source?: string;
			syntax?: boolean;
			semantic?: boolean;
			enabled?: boolean;
		} & ValidationStages;
		operation?: { request?: { path?: string } };
	};
}

interface FailureEnvelope {
	ok: false;
	error: { code?: string; context?: Record<string, unknown> };
	meta: { via: string | null; validation?: ValidationStages };
}

function expectApiSuccess(
	envelope: Awaited<ReturnType<typeof apiEnvelope>>,
	via: "rest-api" | "native-api",
): SuccessEnvelope {
	expect(envelope.ok).toBe(true);
	expect(envelope.meta.via).toBe(via);
	return envelope as SuccessEnvelope;
}

function expectApiFailure(
	envelope: Awaited<ReturnType<typeof apiEnvelope>>,
	code: string,
): FailureEnvelope {
	expect(envelope.ok).toBe(false);
	const failure = envelope as FailureEnvelope;
	expect(failure.error.code).toBe(code);
	return failure;
}

function asArray(data: unknown): Record<string, unknown>[] {
	expect(Array.isArray(data)).toBe(true);
	return data as Record<string, unknown>[];
}

function idOf(data: unknown): string {
	expect(typeof data).toBe("object");
	const id = (data as Record<string, unknown>)[".id"];
	expect(id).toMatch(/^\*[0-9A-F]+$/i);
	return String(id);
}

describeFast("api against CHR (rest-api)", () => {
	test("runs rest-api examples 1-23", async () => {
		const started = await startIntegrationChr();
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

			// 1. GET a list.
			const list = expectApiSuccess(
				await apiEnvelope({ ...base, endpoint: "ip/address" }),
				"rest-api",
			);
			asArray(list.data);
			expect(list.meta.validation?.source).toContain("/console/inspect");
			// A structured request runs no `:parse`: no `syntax` summary (#535).
			expect(list.meta.validation).not.toHaveProperty("syntax");
			expect(list.meta.validation?.semantic).toBe(true);
			expect(
				list.meta.validation?.stages?.map((stage) => [
					stage.stage,
					stage.result,
				]),
			).toEqual([
				["offline", "skipped"],
				["device", "passed"],
			]);
			expect(list.meta.operation?.request?.path).toBe("/ip/address");

			// 2. Endpoint-normalization variants resolve to the same path.
			for (const endpoint of [
				"/rest/ip/address",
				"rest/ip/address",
				"ip address",
			]) {
				const variant = expectApiSuccess(
					await apiEnvelope({ ...base, endpoint }),
					"rest-api",
				);
				expect(variant.meta.operation?.request?.path).toBe("/ip/address");
				asArray(variant.data);
			}

			// 3. GET a singleton → a single object.
			const resource = expectApiSuccess(
				await apiEnvelope({ ...base, endpoint: "system/resource" }),
				"rest-api",
			);
			expect(resource.data as Record<string, unknown>).toHaveProperty(
				"version",
			);
			expect(resource.data as Record<string, unknown>).toHaveProperty("uptime");

			// 4. PUT add (RouterOS create).
			const add = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "ip/address",
					method: "PUT",
					fields: {
						address: "198.51.100.10/32",
						interface: "ether1",
						comment: "centrs-api-rest",
					},
					yes: true,
				}),
				"rest-api",
			);
			const id = idOf(add.data);
			const afterAdd = asArray(
				expectApiSuccess(
					await apiEnvelope({ ...base, endpoint: "ip/address" }),
					"rest-api",
				).data,
			);
			expect(afterAdd.some((row) => row[".id"] === id)).toBe(true);

			// 5. PATCH set by id-in-path.
			expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: `ip/address/${id}`,
					method: "PATCH",
					fields: { comment: "centrs-api-rest-set" },
					yes: true,
				}),
				"rest-api",
			);
			const afterSet = expectApiSuccess(
				await apiEnvelope({ ...base, endpoint: `ip/address/${id}` }),
				"rest-api",
			);
			expect(afterSet.data as Record<string, unknown>).toMatchObject({
				comment: "centrs-api-rest-set",
			});

			// 6. DELETE remove by id-in-path.
			expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: `ip/address/${id}`,
					method: "DELETE",
					yes: true,
				}),
				"rest-api",
			);
			const afterDelete = asArray(
				expectApiSuccess(
					await apiEnvelope({ ...base, endpoint: "ip/address" }),
					"rest-api",
				).data,
			);
			expect(afterDelete.some((row) => row[".id"] === id)).toBe(false);

			// 7. Raw JSON body with -d.
			const dataAdd = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "ip/address",
					method: "PUT",
					data: '{"address":"198.51.100.11/32","interface":"ether1"}',
					yes: true,
				}),
				"rest-api",
			);
			const dataId = idOf(dataAdd.data);

			// 8. Body from "stdin" (inputBody, the orchestrator side of --input -).
			const inputAdd = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "ip/address",
					method: "PUT",
					inputBody: '{"address":"198.51.100.12/32","interface":"ether1"}',
					yes: true,
				}),
				"rest-api",
			);
			const inputId = idOf(inputAdd.data);

			// 9. Server-side filter with --query.
			const filtered = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "interface",
					query: ["type=ether"],
				}),
				"rest-api",
			);
			for (const row of asArray(filtered.data)) {
				expect(row["type"]).toBe("ether");
			}

			// 10. Projection with --proplist.
			const projected = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "ip/address",
					proplist: ["address", "interface"],
				}),
				"rest-api",
			);
			for (const row of asArray(projected.data)) {
				for (const key of Object.keys(row)) {
					expect(["address", "interface", ".id"]).toContain(key);
				}
			}

			// 11. Validation rejects an unknown attribute before the write.
			expectApiFailure(
				await apiEnvelope({
					...base,
					endpoint: "ip/address",
					method: "PUT",
					fields: {
						address: "198.51.100.13/32",
						interface: "ether1",
						"no-such-arg": "x",
					},
					yes: true,
				}),
				"validation/unknown-attribute",
			);

			// 12. Validation rejects an unknown path.
			expectApiFailure(
				await apiEnvelope({ ...base, endpoint: "ip/no-such-menu" }),
				"validation/unknown-path",
			);

			// 13. --raw success: ok with validation skipped (raw render is unit-tested).
			const raw = expectApiSuccess(
				await apiEnvelope({ ...base, endpoint: "ip/address", raw: true }),
				"rest-api",
			);
			expect(raw.meta.validation?.enabled).toBe(false);
			expect(raw.meta.validation).not.toHaveProperty("syntax");
			expect(raw.meta.validation).not.toHaveProperty("semantic");
			asArray(raw.data);

			// 14. --raw RouterOS error → ok:false, a RouterOS-mapped error code.
			const rawError = await apiEnvelope({
				...base,
				endpoint: "ip/address",
				method: "PUT",
				fields: { address: "not-an-ip", interface: "ether1" },
				raw: true,
				yes: true,
			});
			expect(rawError.ok).toBe(false);
			if (!rawError.ok) {
				expect(rawError.error.code.startsWith("routeros/")).toBe(true);
			}

			// 15. Mutating + non-TTY + no --yes is refused, and nothing is added.
			expectApiFailure(
				await apiEnvelope({
					...base,
					endpoint: "ip/address",
					method: "PUT",
					fields: { address: "198.51.100.14/32", interface: "ether1" },
					stdinIsTty: false,
				}),
				"usage/confirmation-required",
			);
			const afterRefused = asArray(
				expectApiSuccess(
					await apiEnvelope({ ...base, endpoint: "ip/address" }),
					"rest-api",
				).data,
			);
			expect(
				afterRefused.some((row) => row["address"] === "198.51.100.14/32"),
			).toBe(false);

			// 16. POST a console command via /rest/execute.
			const identity =
				((await chr.rest("/system/identity")) as Record<string, string>)[
					"name"
				] ?? "";
			expect(identity.length).toBeGreaterThan(0);
			const script = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "execute",
					method: "POST",
					fields: { script: ":put [/system/identity/get name]" },
					yes: true,
				}),
				"rest-api",
			);
			expect(JSON.stringify(script.data)).toContain(identity);
			// A script has no names to check, so no `semantic` summary (#535).
			expect(script.meta.validation?.syntax).toBe(true);
			expect(script.meta.validation).not.toHaveProperty("semantic");
			// A CLI string uses live `:parse`, not structured `/console/inspect`.
			expect(script.meta.validation?.stages?.[0]).toMatchObject({
				stage: "offline",
				result: "passed",
			});
			expect(script.meta.validation?.stages?.[1]).toMatchObject({
				stage: "device",
				source: ":put [:parse]",
				result: "passed",
			});

			// 16c. Offline pass is not runtime proof: the CLI string continues to
			// live `:parse`, which rejects a device-invalid attribute before run.
			const liveScriptReject = await apiEnvelope({
				...base,
				endpoint: "execute",
				method: "POST",
				fields: { script: "/ip/address/add no-such-arg=x" },
				yes: true,
			});
			expect(liveScriptReject.ok).toBe(false);
			if (!liveScriptReject.ok) {
				expect(VALIDATION_REJECT_CODES).toContain(liveScriptReject.error.code);
				expect(liveScriptReject.meta.validation?.stages).toMatchObject([
					{ stage: "offline", result: "passed" },
					{ stage: "device", source: ":put [:parse]", result: "failed" },
				]);
			}

			// 16d. Validation passing is not the run succeeding: `as-string` carries
			// a runtime rejection back as an HTTP-200 `ret`, so `/execute` output is
			// normalized through the same result table `execute` uses.
			const runtimeReject = expectApiFailure(
				await apiEnvelope({
					...base,
					endpoint: "execute",
					method: "POST",
					fields: { script: "/ip/service/set www-ssl certificate=nope" },
					yes: true,
				}),
				"routeros/invalid-value",
			);
			expect(
				runtimeReject.meta.validation?.stages?.map((stage) => stage.result),
			).toEqual(["passed", "passed"]);
			// The matchers are anchored, so ordinary output mentioning a fault
			// string is still a success.
			expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "execute",
					method: "POST",
					fields: {
						script: ':put "status: no such item appears in ordinary output"',
					},
					yes: true,
				}),
				"rest-api",
			);

			// 16f (#743). A script that prints and then fails is a failure on both
			// transports; reading the log it was written to is not.
			expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "execute",
					method: "POST",
					fields: {
						script:
							'/file/add name=i743-api.rsc contents=":put hi; :error boom"',
					},
					yes: true,
				}),
				"rest-api",
			);
			for (const via of ["rest-api", "native-api"] as const) {
				const run = (command: string) =>
					apiEnvelope({
						...base,
						...(via === "native-api"
							? { targetInput: "127.0.0.1", port: chr.ports.api }
							: {}),
						via,
						endpoint: "execute",
						method: "POST",
						fields: { script: command },
						yes: true,
					});
				for (const [command, detail] of [
					[":put before; :error boom", "before\r\nboom (:error; line 1)"],
					[
						"/import i743-api.rsc verbose=yes",
						"#line 1\r\n:put hi; :error boom\r\nhi\r\nScript Error: boom",
					],
					[
						'/log/print; :error "12:00:00 script,error backup failed"',
						expect.stringMatching(
							/\r\n12:00:00 script,error backup failed \(:error; line 1\)$/,
						),
					],
				] as const) {
					const failed = expectApiFailure(
						await run(command),
						"routeros/command-failed",
					);
					expect(failed.error.context?.["detail"], command).toEqual(detail);
				}
				const log = expectApiSuccess(
					await run('/log/print where message~":error; line 1"'),
					via,
				);
				expect(String(log.data)).toMatch(/\(:error; line 1\)$/);

				// 16g (#762). The end marker tells an error without a location from
				// output with the same words, and never shows in the envelope.
				const write = `/ip/firewall/address-list/add list=i762-${via} address=192.0.2.9; `;
				for (const [command, known] of [
					[`${write}/queue/simple/add name=i762 target=zz`, "invalid value"],
					[":local a 5; :set ($a->1) 5", ""],
					[":put before; /quit", "before\r\ninterrupted"],
				] as const) {
					const stopped = await run(command);
					expect(JSON.stringify(stopped)).not.toContain("centrs-end-");
					expect(
						String(
							expectApiFailure(stopped, "routeros/command-failed").error
								.context?.["detail"],
						),
						command,
					).toContain(known);
					if (command.startsWith(write)) {
						expect(stopped.warnings.map((warning) => warning.code)).toEqual([
							"transport/write-outcome-unknown",
						]);
					}
				}
				for (const [command, output] of [
					[':put "division by zero"', "division by zero"],
					[":put before; :return 5", "before\r\n5"],
					[
						":onerror e in={:error boom} do={:put $e}",
						expect.stringContaining("boom"),
					],
					[":local a 5", ""],
				] as const) {
					expect(
						expectApiSuccess(await run(command), via).data,
						command,
					).toEqual(output);
				}
			}

			// 16b. The /execute script is gated offline, and the gate opens no
			// connection — an unreachable port still yields the syntax rejection
			// rather than a `transport/*` code. Before GH#354 this surface ran no
			// preflight at all and the script reached the device.
			const offlineScript = expectApiFailure(
				await apiEnvelope({
					...base,
					targetInput: "127.0.0.1:1",
					endpoint: "execute",
					method: "POST",
					fields: { script: ":put [" },
					yes: true,
				}),
				"validation/syntax",
			);
			expect(offlineScript.error.context?.["validationStage"]).toBe("offline");
			expect(offlineScript.error.context?.["surface"]).toBe("api /execute");
			expect(offlineScript.error.context?.["span"]).toEqual({
				start: 5,
				end: 6,
			});
			expect(offlineScript.meta.validation?.stages?.[1]).toMatchObject({
				stage: "device",
				result: "skipped",
			});

			// 16e (GH#435). Wrong credentials: the device answers 401 before
			// `/console/inspect` can, so the gate reports no verdict.
			const badAuth = expectApiFailure(
				await apiEnvelope({
					...base,
					username: "centrs-wrong",
					password: "centrs-wrong",
					endpoint: "system/identity",
				}),
				"transport/auth-failed",
			);
			expect(badAuth.meta.validation?.result).toBeUndefined();
			expect(badAuth.meta.validation?.stages?.[1]).toEqual({
				stage: "device",
				source: "/console/inspect request=child",
				result: "skipped",
				reason: "not reached: transport/auth-failed",
			});

			// 17. --via rest-api --stream is rejected.
			expectApiFailure(
				await apiEnvelope({
					...base,
					endpoint: "ip/address",
					stream: true,
				}),
				"transport/capability-unsupported",
			);

			// 18. --query not-equal maps to a negated stack word.
			const ne = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "interface",
					query: ["type!=ether"],
				}),
				"rest-api",
			);
			for (const row of asArray(ne.data)) {
				expect(row["type"]).not.toBe("ether");
			}

			// 19. --raw-query expresses OR (union of ether + loopback).
			const union = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "interface",
					rawQuery: ["type=ether", "type=loopback", "#|"],
				}),
				"rest-api",
			);
			const unionTypes = new Set(
				asArray(union.data).map((row) => String(row["type"])),
			);
			for (const type of unionTypes) {
				expect(["ether", "loopback"]).toContain(type);
			}

			// 20. Bounded duration= command returns a .section array (POST, --yes).
			const monitor = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: "interface/monitor-traffic",
					method: "POST",
					fields: { interface: "ether1", duration: "2s" },
					yes: true,
				}),
				"rest-api",
			);
			const sections = asArray(monitor.data);
			expect(sections.length).toBeGreaterThan(0);
			// `.section` is a literal key, not a `toHaveProperty` dot-path.
			expect(Object.keys(sections[0] ?? {})).toContain(".section");

			// 21. GET one row by id WITH --proplist: id + projection together still
			// returns a single projected object (id folds into `.query`, routed via
			// POST /print, then unwrapped — matching native's `?.id=` read).
			const projectedById = expectApiSuccess(
				await apiEnvelope({
					...base,
					endpoint: `ip/address/${dataId}`,
					proplist: ["address"],
				}),
				"rest-api",
			);
			const projectedRow = projectedById.data as Record<string, unknown>;
			// Single object (unwrapped), the unique address of the id-filtered row, and
			// only the projected property (RouterOS omits `.id` unless it is in proplist).
			expect(Array.isArray(projectedRow)).toBe(false);
			expect(projectedRow["address"]).toBe("198.51.100.11/32");
			for (const key of Object.keys(projectedRow)) {
				expect(["address", ".id"]).toContain(key);
			}

			// 22. `--raw --validate=true`: `--raw` only DEFAULTS validation off, so
			// the explicit flag wins and the preflight still runs and still
			// rejects. Contrast 13, where bare `--raw` skips it (#154).
			const rawValidated = await apiEnvelope({
				...base,
				endpoint: "ip/no-such-menu",
				raw: true,
				validate: true,
			});
			expect(rawValidated.ok).toBe(false);
			expect(rawValidated.meta.validation?.enabled).toBe(true);
			if (!rawValidated.ok) {
				expect(rawValidated.error.code).toBe("validation/unknown-path");
				// The `--raw` render of that rejection is the compact payload: a
				// `{code,message}` object with no envelope keys around it.
				const payload = JSON.parse(
					renderApiEnvelope(rawValidated, "json", { raw: true }),
				);
				expect(payload.code).toBe("validation/unknown-path");
				expect(payload).not.toHaveProperty("data");
				expect(payload).not.toHaveProperty("ok");
			}

			// 23. POST /console/inspect is a read: non-TTY, no --yes (#458).
			const inspected = await apiEnvelope({
				...base,
				endpoint: "console/inspect",
				method: "POST",
				fields: { request: "child", path: "system,identity" },
				stdinIsTty: false,
			});
			expect(inspected.ok).toBe(true);
			if (inspected.ok) {
				expect(JSON.stringify(inspected.data)).toContain('"print"');
			}

			// Clean up the rows added above.
			for (const cleanupId of [dataId, inputId]) {
				await apiEnvelope({
					...base,
					endpoint: `ip/address/${cleanupId}`,
					method: "DELETE",
					yes: true,
				});
			}

			await recordIntegrationEvidence({
				suite: "api against CHR (rest-api)",
				command: "api",
				protocol: "rest-api",
				routerosVersion: chr.state.version,
				quickChrName: chr.name,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
				exampleIds: [
					...exampleIds(21),
					"16b",
					"16c",
					"16d",
					"16e",
					"16f",
					"16g",
					"23",
				],
			});
		} finally {
			await chr.destroy();
		}
	}, 180_000);
});
