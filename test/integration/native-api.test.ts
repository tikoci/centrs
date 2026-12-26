import { describe, expect, test } from "bun:test";
import { CentrsError } from "../../src/errors.ts";
import {
	connectNativeApi,
	type NativeApiCommand,
	readAttribute,
} from "../../src/protocols/native-api.ts";
import {
	exampleIds,
	integrationChrSelection,
	isChrIntegrationEnabled,
	JSON_REPLIES_SINCE,
	prefetchedChrVersion,
	readEnv,
	recordIntegrationEvidence,
	routerOsAtLeast,
	splitQuickChrAuth,
	startIntegrationChr,
	withBootReadyRetry,
} from "./chr.ts";

const runFastIntegration = isChrIntegrationEnabled();
const describeFast = runFastIntegration ? describe : describe.skip;

describeFast("native API against CHR", () => {
	test("logs in and runs /system/resource over the binary API", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const chr = started.chr;
		expect(await chr.waitForBoot(180_000)).toBe(true);
		const auth = splitQuickChrAuth(
			readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
		);

		try {
			// The api service can lag the REST endpoint waitForBoot polls; retry the
			// cold connect past that boot-readiness race (see withBootReadyRetry).
			const { session } = await withBootReadyRetry(() =>
				connectNativeApi({
					host: "127.0.0.1",
					port: chr.ports.api,
					username: auth.username,
					password: auth.password,
				}),
			);

			try {
				const replies = await session.talk({
					command: "/system/resource/print",
				});
				const record = replies.find((reply) => reply.type === "!re");
				expect(record).toBeDefined();
				const version = record ? readAttribute(record, "version") : undefined;
				expect(typeof version).toBe("string");
				expect(version?.length ?? 0).toBeGreaterThan(0);

				const projected = await session.talk({
					command: "/system/resource/print",
					proplist: ["version", "board-name"],
				});
				const projectedRecord = projected.find((reply) => reply.type === "!re");
				expect(projectedRecord).toBeDefined();
				expect(
					projectedRecord
						? readAttribute(projectedRecord, "version")
						: undefined,
				).toBe(version);

				const boardName = projectedRecord
					? readAttribute(projectedRecord, "board-name")
					: undefined;

				await recordIntegrationEvidence({
					suite: "native API against CHR",
					command: "retrieve",
					protocol: "native-api",
					routerosVersion:
						typeof version === "string" ? version : chr.state.version,
					boardName,
					quickChrName: chr.name,
					requestedChannel: started.requestedChannel,
					requestedVersion: started.requestedVersion,
					exampleIds: exampleIds(2),
				});
			} finally {
				session.close();
			}
		} finally {
			await chr.destroy();
		}
	}, 300_000);

	const selection = integrationChrSelection();
	const version = selection.version ?? prefetchedChrVersion(selection, {});
	test.skipIf(
		Boolean(version && !routerOsAtLeast(version, JSON_REPLIES_SINCE)),
	)(
		`plain attributes agree with .json replies (RouterOS >= ${JSON_REPLIES_SINCE}, #684)`,
		async () => {
			const { chr, env } = await startIntegrationChr({});
			try {
				expect(await chr.waitForBoot(180_000)).toBe(true);
				if (!routerOsAtLeast(chr.state.version, JSON_REPLIES_SINCE)) {
					console.log(
						`Skipping .json replies on ${chr.state.version}, requires ${JSON_REPLIES_SINCE}`,
					);
					return;
				}
				const auth = splitQuickChrAuth(
					readEnv(env, "QUICKCHR_AUTH") ?? "admin:",
				);
				const { session } = await withBootReadyRetry(() =>
					connectNativeApi({
						host: "127.0.0.1",
						port: chr.ports.api,
						username: auth.username,
						password: auth.password,
					}),
				);
				try {
					// Project stable fields only. Durations and live counters differ across reads.
					const compare = async (
						request: NativeApiCommand,
						singleton = false,
					) => {
						const plain = await session.talk(request);
						const encoded = await session.talk({
							...request,
							attributes: {
								".json": "",
								".json.options": "no-string-conversion",
							},
						});
						expect(encoded).toHaveLength(1);
						const decoded = JSON.parse(encoded[0]?.attributes[".json"] ?? "");
						expect(Array.isArray(decoded)).toBe(!singleton);
						const rows: Record<string, unknown>[] = singleton
							? [decoded]
							: decoded;
						expect(plain.map((reply) => reply.attributes)).toEqual(
							rows.map((row) =>
								Object.fromEntries(
									Object.entries(row).map(([key, value]) => [
										key,
										Array.isArray(value) ? value.join(",") : String(value),
									]),
								),
							),
						);
						return plain;
					};
					const groups = await compare({
						command: "/user/group/print",
						proplist: ["name", "policy"],
					});
					expect(
						groups.some((r) => r.attributes["policy"]?.includes("!write")),
					).toBe(true);
					const command = "/ip/firewall/address-list/print";
					const comment = 'a "quoted" \\ back\tslash';
					await session.talk({
						command: "/ip/firewall/address-list/add",
						attributes: { list: "007", address: "192.0.2.1", comment },
					});
					const entries = await compare({ command, queries: ["?list=007"] });
					expect(entries).toHaveLength(1);
					expect(entries[0]?.attributes["comment"]).toBe(comment);
					expect(
						entries[0]?.words.filter((word) => word.startsWith("=dynamic=")),
					).toHaveLength(2);
					expect(
						await compare({ command, queries: ["?list=absent"] }),
					).toHaveLength(0);
					const interfaces = await compare({
						command: "/interface/print",
						proplist: ["name", "mtu", "mac-address", "running", "disabled"],
					});
					expect(interfaces.length).toBeGreaterThan(0);
					expect(
						await compare(
							{
								command: "/system/resource/print",
								proplist: ["version", "board-name", "cpu-count"],
							},
							true,
						),
					).toHaveLength(1);
				} finally {
					session.close();
				}
			} finally {
				await chr.destroy();
			}
		},
		300_000,
	);

	test("keeps RouterOS's !fatal reason on /quit (bare word, #659)", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const chr = started.chr;

		// The boot check sits inside the try so a failed boot still releases the lease.
		try {
			expect(await chr.waitForBoot(180_000)).toBe(true);
			const auth = splitQuickChrAuth(
				readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
			);
			const { session } = await withBootReadyRetry(() =>
				connectNativeApi({
					host: "127.0.0.1",
					port: chr.ports.api,
					username: auth.username,
					password: auth.password,
				}),
			);
			try {
				const error = await session
					.talk({ command: "/quit" })
					.catch((caught: unknown) => caught);
				expect(error).toBeInstanceOf(CentrsError);
				expect((error as CentrsError).code).toBe("routeros/api-fatal");
				expect((error as CentrsError).context?.["reason"]).toBe(
					"session terminated on request",
				);
			} finally {
				session.close();
			}
		} finally {
			await chr.destroy();
		}
	}, 300_000);

	test("maps bad credentials to transport/auth-failed", async () => {
		const started = await startIntegrationChr({}, { reuse: true });
		const chr = started.chr;
		expect(await chr.waitForBoot(180_000)).toBe(true);

		try {
			// Retry only the boot-readiness refusal; the expected `auth-failed` is not
			// transient, so it propagates on the first real login attempt.
			const attempt = withBootReadyRetry(() =>
				connectNativeApi({
					host: "127.0.0.1",
					port: chr.ports.api,
					username: "definitely-wrong",
					password: "definitely-wrong",
				}),
			);
			await expect(attempt).rejects.toBeInstanceOf(CentrsError);
			await attempt.catch((error: unknown) => {
				expect((error as CentrsError).code).toBe("transport/auth-failed");
			});
		} finally {
			await chr.destroy();
		}
	}, 300_000);
});
