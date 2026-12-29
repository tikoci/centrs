/**
 * `execute --cmr` (#450) against a real two-CHR CMR lab (`cmr-lab.ts`): a
 * controller with the `cmr` package and one paired client (version in `cmr-lab.ts`).
 *
 * Device contracts and functional examples:
 *   - CMR-D*: the device behaviour `src/execute-cmr.ts` is built on, asserted
 *     directly against the controller so a later RouterOS build that changes it
 *     fails here first, not as a silent mis-binding in centrs.
 *   - CMR-D8 uses a separate lab: its deliberate API disconnect can also close
 *     the next native session on 7.26beta1.
 *   - CMR1–CMR18: the examples in `commands/execute/examples.md` → CMR, through
 *     the library and the CLI, with validation on, over native-api AND
 *     rest-api to the controller. CMR16–CMR18 are plain `execute` of fleet
 *     commands (#453), and `commands/api/examples.md` → CMR1 is `api`.
 */

import { describe, expect, test } from "bun:test";
import { apiEnvelope } from "../../src/api.ts";
import { runCli } from "../../src/cli.ts";
import {
	cmrFleetCommand,
	resolveCmrFleetScope,
} from "../../src/core/cmr-fleet.ts";
import { fanoutExitCode } from "../../src/core/fanout.ts";
import { executeEnvelope } from "../../src/execute.ts";
import {
	type ExecuteCmrEnvelope,
	type ExecuteCmrRequest,
	executeCmr,
} from "../../src/execute-cmr.ts";
import { createProtocolAdapter } from "../../src/protocols/index.ts";
import {
	isChrIntegrationEnabled,
	recordIntegrationEvidence,
	routerOsDurationSeconds,
} from "./chr.ts";
import { CMR_LAB_VERSION, type CmrLab, startCmrLab } from "./cmr-lab.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

type Row = Record<string, string>;

function codes(envelope: ExecuteCmrEnvelope): string[] {
	return envelope.data.targets.map((t) => (t.ok ? "ok" : t.error.code));
}

async function runScriptRest(lab: CmrLab, body: Record<string, string>) {
	const response = await fetch(
		`${lab.controller.restUrl}/rest/cmr/device/run-script`,
		{
			method: "POST",
			headers: {
				authorization: `Basic ${btoa(`${lab.controller.username}:${lab.controller.password}`)}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ "freeze-frame-interval": "20ms", ...body }),
		},
	);
	return {
		status: response.status,
		body: (await response.json()) as Row[] & Row,
	};
}

function lastRows(rows: Row[]): Row[] {
	const byDevice = new Map<string, Row>();
	for (const row of rows) byDevice.set(row["device"] ?? "", row);
	return [...byDevice.values()];
}

async function clientLogHas(lab: CmrLab, marker: string): Promise<boolean> {
	return (await lab.client.read("/log")).some((r) =>
		r["message"]?.includes(marker),
	);
}

async function note(router: CmrLab["controller"]): Promise<string> {
	return (await router.read("/system/note"))[0]?.["note"] ?? "";
}

describeFast("execute --cmr against a CMR lab (#450)", () => {
	test(
		"device contract, then CMR1–CMR20 over native-api and rest-api",
		async () => {
			const lab = await startCmrLab(
				`centrs-cmr-${crypto.randomUUID().slice(0, 6)}`,
			);
			try {
				const { controller, client } = lab;
				const devices = await lab.devices();
				const ctlRow = devices.find(
					(d) => d["identity"] === controller.identity,
				);
				const clientRow = devices.find(
					(d) => d["identity"] === client.identity,
				);
				expect(ctlRow?.[".id"]).toBeDefined();
				expect(clientRow?.["ids"]).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
				const clientId = clientRow?.[".id"] ?? "";

				// Controller logins that each lack part of what RouterOS wants for a
				// fleet command (read, write, test and reboot; #527). The first is the
				// field site's reader group (#456).
				const restricted = Object.entries({
					reader: "read,test",
					"no-write": "read,test,reboot",
					"no-test": "read,write,reboot",
					"no-reboot": "read,write,test",
				}).map(([name, policy]) => ({
					policy,
					group: `centrs-${name}`,
					user: `centrs-${name}-u`,
					password: `Reader-${crypto.randomUUID().slice(0, 8)}`,
				}));
				for (const { group, policy, user, password } of restricted) {
					await controller.run(
						`/user/group/add name=${group} policy=${policy},api,rest-api`,
					);
					await controller.run(
						`/user/add name=${user} group=${group} password="${password}"`,
					);
				}

				// CMR-D1. Rows carry no device id; `device` is a display key.
				const d1 = await runScriptRest(lab, {
					labels: "all",
					script: ":put x",
				});
				expect(d1.status).toBe(200);
				for (const row of d1.body) {
					expect(Object.keys(row).sort()).toEqual([
						".section",
						"device",
						"output",
						"status",
					]);
				}
				expect(
					lastRows(d1.body)
						.map((r) => r["device"])
						.sort(),
				).toEqual([controller.identity, `${client.identity}@192.0.2.2`].sort());

				// CMR-D2. numbers ∩ labels empty → refused up front.
				const d2 = await runScriptRest(lab, {
					numbers: clientId,
					labels: controller.identity,
					script: ":put x",
				});
				expect(d2.status).toBe(400);
				expect(String(d2.body["detail"])).toContain("no devices selected");

				// CMR-D3. A stale id inside `numbers` is dropped silently.
				const d3 = await runScriptRest(lab, {
					numbers: `${clientId},*FFFF`,
					script: ":put x",
				});
				expect(d3.status).toBe(200);
				expect(lastRows(d3.body).length).toBe(1);

				// CMR-D4. A CMR timeout reports `failed` while the script keeps running.
				const d4Marker = `centrs-d4-${crypto.randomUUID().slice(0, 6)}`;
				const d4 = await runScriptRest(lab, {
					numbers: clientId,
					timeout: "2s",
					script: `:delay 4s; :log info "${d4Marker}"`,
				});
				expect(lastRows(d4.body)[0]).toMatchObject({
					status: "failed",
					output: "timed out (6)",
				});
				await Bun.sleep(4_000);
				expect(await clientLogHas(lab, d4Marker)).toBe(true);

				// CMR-D5. Output is clipped in-band and still `success`.
				const d5 = await runScriptRest(lab, {
					numbers: clientId,
					script:
						':local s ""; :for i from=1 to=5000 do={ :set s ($s . "0123456789abcdef") }; :put $s',
				});
				const d5Row = lastRows(d5.body)[0];
				expect(d5Row?.["status"]).toBe("success");
				expect(d5Row?.["output"]).toMatch(/\.\.\.\(\+\d+ B\)$/);

				// CMR-D6. `:parse` on the client rejects a controller-only menu.
				const d6 = await runScriptRest(lab, {
					labels: "all",
					script: ':put [:parse "/cmr/device/print"]',
				});
				const d6Rows = lastRows(d6.body);
				expect(
					d6Rows.find((r) => r["device"] === controller.identity)?.["output"] ??
						"",
				).toStartWith("(evl /cmr/device/print)");
				expect(
					d6Rows.find((r) => r["device"]?.startsWith(client.identity))?.[
						"output"
					],
				).toStartWith("syntax error");

				// CMR-D7. Binding stays a host-side read: `numbers=` refuses `ids`.
				// `local-id` (whose first 64 hex are the device key in `ids`) prints in
				// full inside run-script.
				const localId =
					(await client.read("/cmr/client"))[0]?.["local-id"] ?? "";
				expect(localId.slice(0, 64)).toBe(
					clientRow?.["ids"]?.split("/")[0] ?? "",
				);
				const d7 = await runScriptRest(lab, {
					numbers: clientId,
					script: ":put [/cmr/client get local-id]",
				});
				expect(lastRows(d7.body)[0]).toMatchObject({
					status: "success",
					output: `${localId}\r\n`,
				});
				expect(
					(
						await runScriptRest(lab, {
							numbers: clientRow?.["ids"] ?? "",
							script: ":put x",
						})
					).status,
				).toBe(404);

				// CMR-D9. #453 resolves a fleet command's selection host-side: the
				// manual's label rules over each row's `labels` ∪ `auto-labels`. The
				// device's own selection (a run-script probe per row) must agree, or
				// the write gate would name the wrong devices.
				await controller.run(
					`/cmr/device/set [find identity=${client.identity}] labels=edge,site-a`,
				);
				const inventoryD9 = await lab.devices();
				for (const labels of [
					"all",
					"-x",
					controller.identity,
					client.identity,
					"x86",
					"no-such-label",
					`all,-${controller.identity}`,
					`${client.identity},+x86`,
					`${client.identity},+no-such-label`,
					controller.identity.toUpperCase(),
					"edge",
					"site-a,+edge",
					"edge,-site-a",
					"Edge",
					"all,-edge",
				]) {
					const command = cmrFleetCommand("/cmr/device/run-script", {
						labels,
					});
					const resolved = command
						? await resolveCmrFleetScope(command, async () => inventoryD9)
						: undefined;
					const onDevice: string[] = [];
					for (const row of inventoryD9) {
						const probe = await runScriptRest(lab, {
							numbers: row[".id"] ?? "",
							labels,
							script: ":put x",
						});
						if (probe.status === 200) onDevice.push(row["identity"] ?? "");
					}
					expect({
						labels,
						selected: resolved?.devices?.map((d) => d.identity).sort(),
					}).toEqual({ labels, selected: onDevice.sort() });
				}

				/** Dial the controller as another login, by address. */
				const login = (
					via: "native-api" | "rest-api",
					{ user, password }: { user: string; password: string },
				) => ({
					targetInput: via === "rest-api" ? controller.restUrl : "127.0.0.1",
					...(via === "native-api" ? { port: controller.ports.api } : {}),
					via,
					username: user,
					password,
					stdinIsTty: false,
				});

				// CMR18's reboots must be refused: over the whole loop the client's
				// uptime grows with the clock, which a reboot would reset.
				const uptime = async () =>
					routerOsDurationSeconds(
						(await client.read("/system/resource"))[0]?.["uptime"] ?? "",
					) ?? Number.NaN;
				const uptimeBefore = await uptime();
				const uptimeReadAt = Date.now();

				for (const via of ["native-api", "rest-api"] as const) {
					const base: ExecuteCmrRequest = {
						quickchr: controller.name,
						via,
						labels: "all",
						command: "",
						stdinIsTty: false,
					};
					const run = (overrides: Partial<ExecuteCmrRequest>) =>
						executeCmr({ ...base, ...overrides });

					// CMR1. A read on every client, each answering with its own identity.
					const read = await run({
						command: ":put [/system/identity/get name]",
					});
					expect(read.data.summary).toEqual({ total: 2, ok: 2, failed: 0 });
					for (const target of read.data.targets) {
						expect(
							target.ok && (target.data as { ret: string }).ret.trim(),
						).toBe(target.meta.target.identity ?? "");
						expect(target.meta.validation).toMatchObject({
							result: "passed",
							source: ":put [:parse ...] via cmr run-script",
						});
						expect(target.meta.target.cmr?.id).toMatch(/^\*[0-9A-F]+$/);
					}
					expect(read.meta.via).toBe(via);

					// CMR2. Mixed: the controller-only menu passes there, is rejected on the client.
					const mixed = await run({ command: "/cmr/device/print" });
					const mixedBy = Object.fromEntries(
						mixed.data.targets.map((t) => [
							t.meta.target.identity,
							t.ok ? "ok" : t.error.code,
						]),
					);
					expect(mixedBy).toEqual({
						[controller.identity]: "ok",
						[client.identity]: "validation/package-missing",
					});
					expect(mixed.meta.operation?.cmr).toMatchObject({
						selected: 2,
						dispatched: 1,
					});

					// CMR3. A confirmed write lands on every client.
					const value = `centrs-cmr3-${via}`;
					const write = await run({
						command: `/system/note/set note="${value}"`,
						yes: true,
					});
					expect(codes(write)).toEqual(["ok", "ok"]);
					expect(await note(controller)).toBe(value);
					expect(await note(client)).toBe(value);

					// CMR4. An unconfirmed write is refused before dispatch.
					const refused = await run({
						command: '/system/note/set note="centrs-cmr4"',
					}).catch((e) => e);
					expect(refused.code).toBe("usage/confirmation-required");
					expect(await note(client)).toBe(value);

					// CMR5. A command the clients reject is never sent: nothing changes.
					const invalid = await run({
						command: '/system/note/set note="centrs-cmr5" bogus-arg=1',
						yes: true,
					});
					expect(codes(invalid)).toEqual([
						"validation/unknown-attribute",
						"validation/unknown-attribute",
					]);
					expect(invalid.meta.operation?.cmr.dispatched).toBe(0);
					expect(await note(controller)).toBe(value);
					expect(await note(client)).toBe(value);

					// CMR6. A CMR timeout is an unknown outcome — and the script really kept going.
					const marker = `centrs-cmr6-${via}-${crypto.randomUUID().slice(0, 6)}`;
					const timedOut = await run({
						labels: client.identity,
						timeout: "2s",
						command: `:delay 4s; :log info "${marker}"`,
						yes: true,
					});
					expect(codes(timedOut)).toEqual(["cmr/outcome-unknown"]);
					await Bun.sleep(4_000);
					expect(await clientLogHas(lab, marker)).toBe(true);

					// CMR10. A caller cancel after dispatch is an unknown outcome, through
					// the real adapter — and the client script really kept going.
					const cancelMarker = `centrs-cmr10-${via}-${crypto.randomUUID().slice(0, 6)}`;
					const abort = new AbortController();
					const timer = setTimeout(() => abort.abort(), 2_000);
					const cancelled = await run({
						labels: client.identity,
						timeout: "20s",
						command: `:delay 6s; :log info "${cancelMarker}"`,
						yes: true,
						signal: abort.signal,
					}).finally(() => clearTimeout(timer));
					expect(codes(cancelled)).toEqual(["cmr/outcome-unknown"]);
					expect(cancelled.meta.operation?.cmr.dispatched).toBe(1);
					expect(await clientLogHas(lab, cancelMarker)).toBe(false);
					await Bun.sleep(6_000);
					expect(await clientLogHas(lab, cancelMarker)).toBe(true);

					// CMR11. A statement a CMR script may not run passes `:parse` on the
					// client, then is refused there at run time; no file is written.
					const file = `centrs-cmr11-${via === "native-api" ? "n" : "r"}`;
					const fileExists = async () =>
						(await client.read("/file")).some((f) =>
							f["name"]?.startsWith(file),
						);
					const denied = await run({
						labels: client.identity,
						command: `/export file=${file}`,
						yes: true,
					});
					expect(codes(denied)).toEqual(["cmr/policy-denied"]);
					expect(denied.data.targets[0]?.meta.validation).toMatchObject({
						result: "passed",
					});
					expect(await fileExists()).toBe(false);

					// CMR11b. After earlier output: the statements before the refused one
					// ran and stay; the script stopped at it.
					const mark = `centrs-cmr11b-${via === "native-api" ? "n" : "r"}`;
					const partial = await run({
						labels: client.identity,
						command: [
							":put before",
							`/system/note/set note="${mark}-before"`,
							`/export file=${file}`,
							`/system/note/set note="${mark}-after"`,
						].join("\n"),
						yes: true,
					});
					const partialTarget = partial.data.targets[0];
					expect(codes(partial)).toEqual(["cmr/policy-denied"]);
					expect(
						partialTarget?.ok === false &&
							String(partialTarget.error.context?.["output"]),
					).toMatch(/^before\r?\nnot enough permissions \(9\)/);
					expect(await note(client)).toBe(`${mark}-before`);
					expect(await fileExists()).toBe(false);

					// CMR11c. A script is not held to the login's policies: a login
					// without `policy` adds a user on the client.
					const added = `centrs-cmr11c-${via === "native-api" ? "n" : "r"}`;
					const fleet = `${added}-login`;
					const fleetPassword = `Fleet-${crypto.randomUUID().slice(0, 8)}`;
					await controller.run(
						`/user/group/add name=${fleet} policy=read,write,test,reboot,api,rest-api`,
					);
					await controller.run(
						`/user/add name=${fleet} group=${fleet} password="${fleetPassword}"`,
					);
					const userAdd = await executeCmr({
						...login(via, { user: fleet, password: fleetPassword }),
						labels: client.identity,
						command: `/user/add name=${added} group=read password=centrs-cmr11-x`,
						yes: true,
					});
					expect(codes(userAdd)).toEqual(["ok"]);
					expect(
						(await client.read("/user")).some((u) => u["name"] === added),
					).toBe(true);
					await client.run(`/user/remove [find name=${added}]`);

					// CMR13. Plain execute on the controller: a relative-menu dashboard is
					// refused from its `:parse` return and never sent; a string that only
					// spells the words runs.
					const relative = await executeEnvelope({
						quickchr: controller.name,
						via,
						command: "/cmr/dev; dash",
						// Script-shaped, so write-gated before validation runs.
						yes: true,
					});
					expect(!relative.ok && relative.error.code).toBe("cmr/console-only");
					const spelled = await executeEnvelope({
						quickchr: controller.name,
						via,
						command: ':put "CMR device dashboard"',
					});
					expect(spelled.ok && (spelled.data as { ret: string }).ret).toBe(
						"CMR device dashboard",
					);

					// CMR14. `--cmr` pointed at the client (no `cmr` package)
					// names the missing package and the controller it is paired to.
					const atClient = await executeCmr({
						quickchr: client.name,
						via,
						labels: "all",
						command: ":put x",
					}).then(
						() => undefined,
						(error: { code?: string; context?: Record<string, unknown> }) =>
							error,
					);
					expect(atClient?.code).toBe("cmr/not-a-controller");
					expect(atClient?.context).toMatchObject({
						controllerIdentity: controller.identity,
					});
					expect(String(atClient?.context?.["version"])).toStartWith(
						client.version,
					);

					// CMR12. A multi-line command runs every line on the client.
					const lines = await run({
						labels: client.identity,
						command: ":put centrs-l1\n:put centrs-l2",
					});
					expect(codes(lines)).toEqual(["ok"]);
					const target = lines.data.targets[0];
					const ret = target?.ok ? (target.data as { ret: string }).ret : "";
					expect(ret.replaceAll("\r\n", "\n")).toBe("centrs-l1\ncentrs-l2\n");

					// CMR7. Labels that match nothing: empty success with a warning.
					const empty = await run({
						labels: "no-such-label",
						command: ":put x",
					});
					expect(empty.data.summary.total).toBe(0);
					expect(empty.warnings.map((w) => w.code)).toContain(
						"cmr/empty-selection",
					);
					// …and an error for a write, even with --yes (#460).
					const emptyWrite = await run({
						labels: "no-such-label",
						command: `/system/note/set note="centrs-cmr7-${via}"`,
						yes: true,
					}).catch((e) => e);
					expect(emptyWrite.code).toBe("cmr/empty-selection");
					expect(emptyWrite.context).toMatchObject({ write: true });
					expect(await note(client)).not.toBe(`centrs-cmr7-${via}`);

					// CMR15. RouterOS refuses run-script to a login that lacks any one of
					// write, test or reboot, for a read and for a write; nothing is
					// dispatched and the note is unchanged (#527).
					const note15 = await note(client);
					for (const { user, password } of restricted) {
						for (const command of [
							":put x",
							`/system/note/set note="centrs-cmr15-${via}"`,
						]) {
							const refusal = await executeCmr({
								...login(via, { user, password }),
								labels: client.identity,
								command,
								yes: true,
							}).then(
								() => undefined,
								(error: { code?: string; context?: object }) => error,
							);
							expect({
								user,
								command,
								code: refusal?.code,
								context: refusal?.context,
							}).toMatchObject({
								user,
								command,
								code: "routeros/permission-denied",
								context: {
									username: user,
									requiredPolicies: ["read", "write", "test", "reboot"],
								},
							});
						}
					}
					expect(await note(client)).toBe(note15);

					// CMR16. #453: the gate of a fleet command names the devices it
					// reaches, the controller's own row included. Nothing is sent.
					const reboot = await executeEnvelope({
						quickchr: controller.name,
						via,
						command: "/cmr/device/reboot labels=all",
						stdinIsTty: false,
					});
					expect(!reboot.ok && reboot.error.code).toBe(
						"usage/confirmation-required",
					);
					if (!reboot.ok) {
						expect(reboot.error.summary).toContain(
							`2 CMR device(s) through controller ${controller.identity}, the controller itself among them`,
						);
						const cmr = reboot.error.context?.["cmr"] as {
							devices: number;
							controllerIncluded: boolean;
							identities: string[];
						};
						expect(cmr.devices).toBe(2);
						expect(cmr.controllerIncluded).toBe(true);
						expect([...cmr.identities].sort()).toEqual(
							[controller.identity, client.identity].sort(),
						);
					}
					expect(reboot.warnings.map((w) => w.code)).toContain(
						"cmr/selection-includes-controller",
					);

					// api CMR1. The same gate on `POST /cmr/device/reboot`.
					const apiReboot = await apiEnvelope({
						quickchr: controller.name,
						via,
						endpoint: "/cmr/device/reboot",
						method: "POST",
						fields: { labels: client.identity },
						stdinIsTty: false,
					});
					expect(!apiReboot.ok && apiReboot.error.code).toBe(
						"usage/confirmation-required",
					);
					expect(
						!apiReboot.ok && apiReboot.error.context?.["cmr"],
					).toMatchObject({
						devices: 1,
						controllerIncluded: false,
						identities: [client.identity],
					});

					// CMR17. A VLAN rule with no labels and no port-labels warns, and
					// RouterOS refuses the add (the warning is centrs's). The removal half
					// uses a rule with only `port-labels`, added disabled so nothing is
					// provisioned: reading the rule, it does not warn every device.
					const marker17 = `centrs-cmr17-${via}`;
					const vlanRule = () =>
						controller
							.read("/cmr/vlan")
							.then((rules) => rules.find((r) => r["comment"] === marker17));
					const rule = await executeEnvelope({
						quickchr: controller.name,
						via,
						command: `/cmr/vlan/add vlan-ids=4001 disabled=yes comment=${marker17}`,
						yes: true,
					});
					expect(rule.warnings.map((w) => w.code)).toContain(
						"cmr/rule-selects-every-device",
					);
					expect(!rule.ok && rule.error.code).toBe(
						via === "native-api"
							? "routeros/api-trap"
							: "routeros/request-failed",
					);
					expect(!rule.ok && rule.error.context?.["detail"]).toBe(
						"missing =port-labels=",
					);
					expect(await vlanRule()).toBeUndefined();
					const narrowed = await executeEnvelope({
						quickchr: controller.name,
						via,
						command: `/cmr/vlan/add vlan-ids=4001 port-labels=${marker17} disabled=yes comment=${marker17}`,
						yes: true,
					});
					expect(narrowed.ok).toBe(true);
					expect(narrowed.warnings.map((w) => w.code)).not.toContain(
						"cmr/rule-selects-every-device",
					);
					const ruleId = (await vlanRule())?.[".id"];
					expect(ruleId).toBeDefined();
					const removed = await executeEnvelope({
						quickchr: controller.name,
						via,
						command: `/cmr/vlan/remove numbers=${ruleId}`,
						yes: true,
					});
					expect(removed.ok).toBe(true);
					const removedCodes = removed.warnings.map((w) => w.code);
					expect(removedCodes).not.toContain("cmr/rule-selects-every-device");
					expect(removedCodes).toContain("cmr/selection-includes-controller");
					expect(
						(await controller.read("/cmr/vlan")).some(
							(r) => r["comment"] === marker17,
						),
					).toBe(false);

					// CMR18. Fleet commands called directly: RouterOS refuses them to a
					// login that lacks one of the four policies, `test` included. The
					// reboot names the real client, which stays up.
					const runScript18 = `/cmr/device/run-script labels=${client.identity} script=":put centrs-cmr18"`;
					for (const { user, password } of restricted) {
						for (const command of [
							runScript18,
							`/cmr/device/reboot labels=${client.identity}`,
						]) {
							const direct = await executeEnvelope({
								...login(via, { user, password }),
								command,
								yes: true,
							});
							expect({
								user,
								command,
								code: !direct.ok && direct.error.code,
								detail: !direct.ok && direct.error.context?.["detail"],
							}).toEqual({
								user,
								command,
								code: "routeros/permission-denied",
								detail: "not enough permissions (9)",
							});
						}
					}
					const directAdmin = await executeEnvelope({
						quickchr: controller.name,
						via,
						command: runScript18,
						yes: true,
					});
					expect(directAdmin.ok).toBe(true);
					expect(directAdmin.warnings.map((w) => w.code)).toEqual([
						"cmr/client-script-not-validated",
					]);
				}

				await Bun.sleep(5_000);
				const elapsed = (Date.now() - uptimeReadAt) / 1_000;
				expect(await uptime()).toBeGreaterThan(uptimeBefore + elapsed - 5);

				// CMR8. The CLI reports a mixed result as exit code 2.
				const log = console.log;
				console.log = () => {};
				const exit = await runCli([
					"execute",
					"--quickchr",
					controller.name,
					"--cmr",
					"--labels",
					"all",
					"--json",
					"/cmr/device/print",
				]).finally(() => {
					console.log = log;
				});
				expect(exit).toBe(2);

				// CMR19. A client that lost its pairing (its CMR client was turned off
				// and on) is a failed member. CMR20. A client the controller never
				// approved (its row was removed, so it came back as a new one) is a
				// warning. RouterOS leaves both out without a word (#657).
				const unpairedRuns = async (marker: string) => {
					const runs = [];
					for (const via of ["native-api", "rest-api"] as const) {
						for (const command of [
							":put x",
							`/system/note/set note="${marker}-${via}"`,
						]) {
							const all = await executeCmr({
								quickchr: controller.name,
								via,
								labels: "all",
								command,
								yes: true,
							});
							const miss = await executeCmr({
								quickchr: controller.name,
								via,
								labels: controller.identity,
								command: ":put x",
							});
							runs.push({
								results: codes(all),
								warnings: all.warnings.map((w) => w.code),
								exit: fanoutExitCode(all),
								miss: [codes(miss), miss.warnings],
							});
						}
					}
					return runs;
				};
				const noteBefore = await note(client);
				await client.run("/cmr/client/set enabled=no");
				await Bun.sleep(2_000);
				await client.run("/cmr/client/set enabled=yes");
				await lab.waitUnpaired();
				const lost = await unpairedRuns("centrs-cmr19");
				expect(lost).toEqual(
					Array(4).fill({
						results: ["ok", "cmr/client-not-paired"],
						warnings: [],
						exit: 2,
						miss: [["ok"], []],
					}),
				);
				await controller.run(
					`/cmr/device/remove [find identity=${client.identity}]`,
				);
				await Bun.sleep(2_000);
				await lab.waitUnpaired();
				const unapproved = await unpairedRuns("centrs-cmr20");
				expect(unapproved).toEqual(
					Array(4).fill({
						results: ["ok"],
						warnings: ["cmr/client-not-paired"],
						exit: 0,
						miss: [["ok"], []],
					}),
				);
				expect(await note(client)).toBe(noteBefore);
				await lab.pair();
				const repaired = await executeCmr({
					quickchr: controller.name,
					labels: client.identity,
					command: ":put x",
				});
				expect(codes(repaired)).toEqual(["ok"]);
				const newId = (await lab.devices()).find(
					(d) => d["identity"] === client.identity,
				)?.[".id"];

				// CMR9. A client that is down is skipped, never sent the command.
				await client.stop();
				const deadline = Date.now() + 120_000;
				while (Date.now() < deadline) {
					const row = (await lab.devices()).find((d) => d[".id"] === newId);
					if (row?.["connected"] === "false") break;
					await Bun.sleep(2_000);
				}
				const down = await executeCmr({
					quickchr: controller.name,
					via: "native-api",
					labels: client.identity,
					command: ":put x",
				});
				expect(codes(down)).toEqual(["cmr/client-disconnected"]);
				expect(down.meta.operation?.cmr.dispatched).toBe(0);

				// CMR1–CMR7 and CMR10–CMR20 ran over both controller transports; CMR8
				// (CLI default) and CMR9 over native-api only. api CMR1 over both.
				const proven = {
					"native-api": [
						"CMR1",
						"CMR2",
						"CMR3",
						"CMR4",
						"CMR5",
						"CMR6",
						"CMR7",
						"CMR8",
						"CMR9",
						"CMR10",
						"CMR11",
						"CMR12",
						"CMR13",
						"CMR14",
						"CMR15",
						"CMR16",
						"CMR17",
						"CMR18",
						"CMR19",
						"CMR20",
					],
					"rest-api": [
						"CMR1",
						"CMR2",
						"CMR3",
						"CMR4",
						"CMR5",
						"CMR6",
						"CMR7",
						"CMR10",
						"CMR11",
						"CMR12",
						"CMR13",
						"CMR14",
						"CMR15",
						"CMR16",
						"CMR17",
						"CMR18",
						"CMR19",
						"CMR20",
					],
				};
				for (const [protocol, exampleIds] of Object.entries(proven)) {
					await recordIntegrationEvidence({
						suite: "execute-cmr",
						command: "execute --cmr",
						protocol,
						routerosVersion: `${controller.version} (controller), ${client.version} (client)`,
						quickChrName: controller.name,
						requestedVersion: CMR_LAB_VERSION,
						exampleIds,
					});
				}
				for (const protocol of ["native-api", "rest-api"]) {
					await recordIntegrationEvidence({
						suite: "execute-cmr",
						command: "api",
						protocol,
						routerosVersion: `${controller.version} (controller), ${client.version} (client)`,
						quickChrName: controller.name,
						requestedVersion: CMR_LAB_VERSION,
						exampleIds: ["CMR1"],
					});
				}
			} finally {
				await lab.remove();
			}
		},
		{ timeout: 900_000 },
	);

	test(
		"CMR-D8 native dashboard disconnect in an isolated lab",
		async () => {
			const lab = await startCmrLab(
				`centrs-cmr-dashboard-${crypto.randomUUID().slice(0, 6)}`,
			);
			try {
				const { controller, client } = lab;
				const clientId = (await lab.devices()).find(
					(device) => device["identity"] === client.identity,
				)?.[".id"];
				expect(clientId).toBeDefined();
				// CMR-D8. `dashboard` is console-only: over the native API it ends the
				// session (why centrs refuses it as `cmr/console-only`). REST is not
				// exercised: there it holds the controller's REST service for 10–30 s.
				const native = createProtocolAdapter({
					protocol: "native-api",
					host: "127.0.0.1",
					port: controller.ports.api,
					tls: false,
					baseUrl: `api://127.0.0.1:${controller.ports.api}`,
					username: controller.username,
					password: controller.password,
					timeoutMs: 15_000,
				});
				try {
					const dashboard = await native
						.apiRequest({
							verb: "run",
							path: "/cmr/device/dashboard",
							attributes: { numbers: clientId ?? "" },
						})
						.then(
							() => "returned",
							(e: { code?: string }) => e.code,
						);
					expect(dashboard).toBe("transport/connection-closed");
				} finally {
					await native.close();
				}
			} finally {
				await lab.remove();
			}
		},
		{ timeout: 900_000 },
	);
});
