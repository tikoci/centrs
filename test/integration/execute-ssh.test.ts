/**
 * `execute` over SSH against a real CHR SSH server.
 *
 * RouterOS grants no pseudo-tty, but `ssh user@host "<command>"` runs one console
 * command and returns clean output — so `execute / ssh` is a per-command
 * `SshExecClient` (one `ssh` invocation per command, like the SFTP batch client),
 * with the `:put [:parse …]` validation gate reused verbatim from mac-telnet.
 *
 * This drives the **product** path: `executeEnvelope()` → resolver (`--via ssh`) →
 * `SshExecAdapter` → host `ssh`, against the CHR's forwarded SSH port. The harness
 * mints an ed25519 keypair, imports the public half to the CHR user, and uses key
 * auth (`--insecure` accepts the ephemeral host key). Grounded on CHR 7.23.1; REST
 * is the source of truth for the cross-checks. Maps `commands/execute/examples.md`
 * (S1–S4, S6–S8).
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli.ts";
import { executeEnvelope } from "../../src/execute.ts";
import {
	collapsePrintWrapping,
	isChrIntegrationEnabled,
	readEnv,
	recordIntegrationEvidence,
	routerOsAtLeast,
	SSH_FAILED_EXIT_STATUS_SINCE,
	splitQuickChrAuth,
	startIntegrationChr,
	VALIDATION_REJECT_CODES,
} from "./chr.ts";
import {
	DIAGNOSTIC_TEXT_SCRIPTS,
	parseRejections,
} from "./parse-check-cases.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

function asRecord(value: unknown): Record<string, string> {
	return (value ?? {}) as Record<string, string>;
}
function asRecordArray(value: unknown): Record<string, string>[] {
	return Array.isArray(value) ? (value as Record<string, string>[]) : [];
}
function retOf(data: unknown): string {
	return asRecord(data)["ret"] ?? "";
}

/**
 * RouterOS before 7.26beta3 sometimes sends exit 0 for a failed script (#741),
 * so there the status may be either. The error itself is always required.
 */
function expectFailedExit(
	context: Record<string, unknown> | undefined,
	version: string,
): void {
	const reliable = routerOsAtLeast(version, SSH_FAILED_EXIT_STATUS_SINCE);
	expect(reliable ? [1] : [0, 1]).toContain(context?.["exitCode"] as number);
}

function spawnKeygen(path: string) {
	try {
		return Bun.spawn(
			["ssh-keygen", "-t", "ed25519", "-N", "", "-C", "centrs-it", "-f", path],
			{ stdout: "pipe", stderr: "pipe" },
		);
	} catch (cause) {
		// `ssh-keygen` not on PATH — Bun.spawn throws synchronously.
		throw new Error(
			"execute/ssh integration needs a local `ssh-keygen` to mint a test keypair. Install an OpenSSH client (macOS ships it; Debian/Ubuntu: openssh-client) or unset CENTRS_RUN_FAST_INTEGRATION to skip.",
			{ cause },
		);
	}
}

async function keygen(path: string): Promise<void> {
	const proc = spawnKeygen(path);
	if ((await proc.exited) !== 0) {
		throw new Error(
			`ssh-keygen failed to mint the execute/ssh test key: ${await new Response(proc.stderr).text()}`,
		);
	}
}

/**
 * A loopback TCP proxy to the CHR's SSH port. The first `forwardFirst`
 * connections are piped through; later ones are accepted and never forwarded,
 * so their SSH handshake stalls. `forwardFirst` defaults to every connection.
 */
async function startStallProxy(upstreamPort: number) {
	const state = { forwardFirst: Number.POSITIVE_INFINITY, seen: 0 };
	const sockets: Socket[] = [];
	const server = createServer((client) => {
		sockets.push(client);
		client.on("error", () => {});
		state.seen++;
		if (state.seen > state.forwardFirst) return;
		const upstream = connect(upstreamPort, "127.0.0.1");
		sockets.push(upstream);
		upstream.on("error", () => client.destroy());
		client.pipe(upstream).pipe(client);
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return {
		state,
		port: (server.address() as AddressInfo).port,
		close() {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	};
}

describeFast("execute over ssh (per-command ssh host)", () => {
	test("read / write / validate-reject over a real CHR SSH server", async () => {
		const started = await startIntegrationChr();
		const chr = started.chr;
		try {
			expect(await chr.waitForBoot(180_000)).toBe(true);
			const auth = splitQuickChrAuth(
				readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
			);
			const tmp = await mkdtemp(join(tmpdir(), "centrs-exec-ssh-"));
			const key = join(tmp, "id");
			await keygen(key);

			// Import the public key for the admin so key auth works (RouterOS refuses
			// password login once a key is set, and the sftp/ssh client runs BatchMode).
			await runCli([
				"transfer",
				chr.restUrl,
				"--username",
				auth.username,
				"--password",
				auth.password,
				"upload",
				`${key}.pub`,
				"centrs_it.pub",
				"--json",
			]);
			await chr.exec(
				`/user ssh-keys import public-key-file=centrs_it.pub user=${auth.username}`,
			);

			const base = {
				targetInput: "127.0.0.1",
				via: "ssh" as const,
				port: chr.sshPort,
				username: auth.username,
				sshKey: key,
				insecure: true,
			};
			const identity =
				asRecord(await chr.rest("/system/identity"))["name"] ?? "";
			const version =
				asRecord(await chr.rest("/system/resource"))["version"] ?? "";

			// S1 — read a command; clean output cross-checked against REST.
			const read = await executeEnvelope({
				...base,
				command: "/system/identity/print",
			});
			expect(read.ok, read.ok ? "" : JSON.stringify(read.error)).toBe(true);
			if (!read.ok) return;
			expect(read.meta.via).toBe("ssh");
			// Asserted on the printed `name: <identity>` line, with the device's column
			// wrapping rejoined: a one-property `print`'s layout is not stable across
			// RouterOS builds (GH#352 — see collapsePrintWrapping).
			expect(collapsePrintWrapping(retOf(read.data))).toContain(
				`name: ${identity}`,
			);

			// S2 — a multi-line read returns the cleaned, column-aligned output.
			const resource = await executeEnvelope({
				...base,
				command: "/system/resource/print",
			});
			expect(resource.ok).toBe(true);
			if (!resource.ok) return;
			expect(retOf(resource.data)).toContain(version.split(" ")[0] ?? version);

			// S3 — write (add) with --yes; success prints nothing; verify via REST.
			const write = await executeEnvelope({
				...base,
				command: "/ip/address/add address=198.51.100.50/32 interface=ether1",
				yes: true,
			});
			expect(write.ok, write.ok ? "" : JSON.stringify(write.error)).toBe(true);
			const added = asRecordArray(await chr.rest("/ip/address"));
			expect(
				added.some((a) => (a["address"] ?? "").startsWith("198.51.100.50")),
				"address added over ssh missing from REST",
			).toBe(true);

			// S4 — the :parse gate over ssh rejects an unknown attribute pre-run.
			const reject = await executeEnvelope({
				...base,
				command:
					"/ip/address/add address=198.51.100.51/32 interface=ether1 bogus=x",
				yes: true,
			});
			expect(reject.ok).toBe(false);
			if (reject.ok) return;
			expect(VALIDATION_REJECT_CODES).toContain(reject.error.code);
			const after = asRecordArray(await chr.rest("/ip/address"));
			expect(
				after.some((a) => (a["address"] ?? "").startsWith("198.51.100.51")),
			).toBe(false);

			// S6 — a multi-line script runs as one unit over SSH. RouterOS ends
			// the exec prompt at every LF, so centrs sends line breaks as CR (#576):
			// menu context and `:local` carry across lines, and a failing line
			// stops the script with its diagnostic.
			await chr.exec(
				"/ip/firewall/address-list/add list=centrs-s6 address=192.0.2.66",
			);
			const menu = await executeEnvelope({
				...base,
				command: "/ip/firewall/address-list\nprint where list=centrs-s6\n",
				yes: true,
			});
			expect(menu.ok, menu.ok ? "" : JSON.stringify(menu.error)).toBe(true);
			if (!menu.ok) return;
			expect(retOf(menu.data)).toContain("192.0.2.66");

			const local = await executeEnvelope({
				...base,
				command: ":local x 17\n:put $x",
				yes: true,
			});
			expect(local.ok, local.ok ? "" : JSON.stringify(local.error)).toBe(true);
			if (!local.ok) return;
			expect(retOf(local.data)).toBe("17");

			// CRLF input (a Windows-edited script) is sent the same way: raw
			// CRLF ends the exec prompt like LF, so centrs sends CR.
			const crlfLocal = await executeEnvelope({
				...base,
				command: ":local x 17\r\n:put $x\r\n",
				yes: true,
			});
			expect(
				crlfLocal.ok,
				crlfLocal.ok ? "" : JSON.stringify(crlfLocal.error),
			).toBe(true);
			if (!crlfLocal.ok) return;
			expect(retOf(crlfLocal.data)).toBe("17");

			// `:error` passes `:parse` and fails at run time, on line 2.
			const stopped = await executeEnvelope({
				...base,
				command: ":put before\n:error boom\n:put after",
				yes: true,
			});
			expect(stopped.ok).toBe(false);
			if (stopped.ok) return;
			expect(stopped.error.code).toBe("routeros/command-failed");
			expect(stopped.error.context).toMatchObject({
				via: "ssh",
				partialRunPossible: true,
			});
			expectFailedExit(stopped.error.context, chr.state.version);
			const stoppedOutput = String(stopped.error.context?.["output"]);
			expect(stoppedOutput).toContain("before");
			expect(stoppedOutput).toContain("boom (:error; line 2)");
			expect(stoppedOutput).not.toContain("after");

			// A quote inside an inline comment opens no string: the script is
			// sent, and both lines run.
			const commented = await executeEnvelope({
				...base,
				command: ':put before; # a lone " in a comment\n:put after',
				yes: true,
			});
			expect(
				commented.ok,
				commented.ok ? "" : JSON.stringify(commented.error),
			).toBe(true);
			if (!commented.ok) return;
			expect(retOf(commented.data)).toContain("before");
			expect(retOf(commented.data)).toContain("after");

			// Statements on one line are a partial run too: the add before
			// `:error` is applied, so the write's outcome is unknown.
			const oneLine = await executeEnvelope({
				...base,
				command:
					"/ip/firewall/address-list/add list=centrs-s6 address=192.0.2.67; :error boom",
				yes: true,
			});
			expect(oneLine.ok).toBe(false);
			if (oneLine.ok) return;
			expect(oneLine.error.context).toMatchObject({
				via: "ssh",
				partialRunPossible: true,
			});
			expectFailedExit(oneLine.error.context, chr.state.version);
			expect(oneLine.warnings.map((w) => w.code)).toContain(
				"transport/write-outcome-unknown",
			);
			const s6List = asRecordArray(await chr.rest("/ip/firewall/address-list"));
			expect(s6List.some((a) => a["address"] === "192.0.2.67")).toBe(true);

			// Before 7.26beta3, a script that fails after reading a menu nobody
			// used since boot can come back with exit 0 (#741). It is the same
			// failure either way. `/radius` is untouched until here.
			const cold = await executeEnvelope({
				...base,
				command:
					"/ip/firewall/address-list/add list=centrs-s6 address=192.0.2.68; :put [:len [/radius/print as-value]]; :error boom",
				yes: true,
			});
			expect(cold.ok, JSON.stringify(cold)).toBe(false);
			if (cold.ok) return;
			expect(cold.error.code).toBe("routeros/command-failed");
			expect(cold.error.context).toMatchObject({
				via: "ssh",
				output: "0\nboom (:error; line 1)",
				partialRunPossible: true,
			});
			expectFailedExit(cold.error.context, chr.state.version);
			console.log(
				`  [ssh cold-menu failure] exit=${cold.error.context?.["exitCode"]}`,
			);
			expect(cold.warnings.map((w) => w.code)).toContain(
				"transport/write-outcome-unknown",
			);

			// A caught error that the script prints itself is output, though it
			// ends with the same location text.
			const caught = await executeEnvelope({
				...base,
				command: ":put before; :onerror e in={ :error inner } do={ :put $e }",
				yes: true,
			});
			expect(caught.ok, JSON.stringify(caught)).toBe(true);
			if (!caught.ok) return;
			expect(retOf(caught.data)).toBe("before\ninner (:error; line 1)");

			// A diagnostic RouterOS prints after earlier output is still
			// recognized: the duplicate add fails at run time, after `:put`.
			const dup = await executeEnvelope({
				...base,
				command:
					":put before\n/ip/firewall/address-list/add list=centrs-s6 address=192.0.2.67",
				yes: true,
			});
			expect(dup.ok).toBe(false);
			if (dup.ok) return;
			const dupOutput = String(dup.error.context?.["output"]);
			expect(dupOutput.startsWith("before\n")).toBe(true);
			expect(dup.error.context?.["detail"]).toBe(
				dupOutput.slice("before\n".length),
			);
			expect(dup.error.code).toBe("routeros/command-failed");
			expect(String(dup.error.context?.["failure"])).toContain(
				"already have such entry",
			);

			// A loop's one statement can apply on an earlier iteration than the
			// one that fails: the first adds the entry, the second fails on the
			// duplicate, so the write's outcome is unknown.
			const loop = await executeEnvelope({
				...base,
				command:
					":foreach i in={1;2} do={ /ip/firewall/address-list/add list=centrs-s6 address=192.0.2.200 }",
				yes: true,
			});
			expect(loop.ok).toBe(false);
			if (loop.ok) return;
			expect(loop.error.context).toMatchObject({
				via: "ssh",
				partialRunPossible: true,
			});
			expectFailedExit(loop.error.context, chr.state.version);
			expect(loop.warnings.map((w) => w.code)).toContain(
				"transport/write-outcome-unknown",
			);
			const loopList = asRecordArray(
				await chr.rest("/ip/firewall/address-list"),
			);
			expect(loopList.some((a) => a["address"] === "192.0.2.200")).toBe(true);

			// A CRLF comment inside a continued statement: one CR per line break,
			// so the continuation reaches `"after"`.
			const crlf = await executeEnvelope({
				...base,
				command: ':put \\\r\n# comment\r\n"after"',
				yes: true,
			});
			expect(crlf.ok, crlf.ok ? "" : JSON.stringify(crlf.error)).toBe(true);
			if (!crlf.ok) return;
			expect(retOf(crlf.data)).toBe("after");

			// S7 — the budget runs out mid-script: an execution timeout that names
			// the budget and keeps the output printed before the cutoff (#592).
			const cut = await executeEnvelope({
				...base,
				command: ":put begin; :delay 6s; :put end",
				timeout: "3s",
				yes: true,
			});
			expect(cut.ok).toBe(false);
			if (cut.ok) return;
			expect(cut.error.code).toBe("transport/timeout");
			expect(cut.error.summary).toContain("did not finish within 3s");
			expect(cut.error.context).toMatchObject({
				timeoutMs: 3000,
				sessionReached: true,
				partialOutput: "begin",
				outputComplete: false,
			});

			// S7 — a silent command is still an execution timeout: OpenSSH logged
			// this invocation's login (`LogLevel=VERBOSE`), so it reached RouterOS.
			const silent = await executeEnvelope({
				...base,
				command: ":delay 6s",
				timeout: "3s",
				yes: true,
			});
			expect(silent.ok).toBe(false);
			if (silent.ok) return;
			expect(silent.error.code).toBe("transport/timeout");
			expect(silent.error.summary).toContain("may still be running");
			expect(silent.error.context).toMatchObject({ sessionReached: true });

			// S7 — the `:parse` check answers, then the command's own handshake
			// stalls: each exec is a fresh login, so the earlier answer does not
			// make this a running command.
			const proxy = await startStallProxy(chr.sshPort);
			try {
				const viaProxy = { ...base, port: proxy.port };
				// A write, so the stalled run would carry the unknown-outcome
				// warning if it were counted as sent.
				const control = await executeEnvelope({
					...viaProxy,
					command:
						"/ip/firewall/address-list/add list=centrs-stall address=192.0.2.201",
					yes: true,
				});
				expect(
					control.ok,
					control.ok ? "" : JSON.stringify(control.error),
				).toBe(true);
				const connections = proxy.state.seen;
				expect(connections).toBeGreaterThanOrEqual(2);
				proxy.state.seen = 0;
				proxy.state.forwardFirst = connections - 1;
				const stalled = await executeEnvelope({
					...viaProxy,
					command:
						"/ip/firewall/address-list/add list=centrs-stall address=192.0.2.202",
					timeout: "1500ms",
					yes: true,
				});
				expect(stalled.ok).toBe(false);
				if (stalled.ok) return;
				expect(stalled.error.code).toBe("transport/timeout");
				expect(stalled.error.summary).not.toContain("may still be running");
				expect(stalled.error.context?.["sessionReached"]).not.toBe(true);
				// The command never left, so it is not reported as a sent write.
				expect(stalled.warnings.map((w) => w.code)).not.toContain(
					"transport/write-outcome-unknown",
				);
				const stallList = asRecordArray(
					await chr.rest("/ip/firewall/address-list"),
				);
				expect(stallList.some((a) => a["address"] === "192.0.2.202")).toBe(
					false,
				);
			} finally {
				proxy.close();
			}

			// Read here: the console crash below can also end REST's session.
			const res = asRecord(await chr.rest("/system/resource"));

			// V10 — the parse check reads the whole reply (#755).
			for (const { script, detail, position } of parseRejections("i755")) {
				const refused = await executeEnvelope({
					...base,
					command: script,
					yes: true,
				});
				expect(refused.ok, script).toBe(false);
				if (refused.ok) return;
				expect(refused.error.code).toBe("validation/syntax");
				expect(refused.error.context?.["detail"]).toBe(detail);
				expect(refused.error.position).toEqual(position);
				expect(refused.warnings).toEqual([]);
			}
			expect(
				asRecordArray(await chr.rest("/ip/firewall/address-list?list=i755")),
			).toEqual([]);
			for (const [command, lines] of DIAGNOSTIC_TEXT_SCRIPTS) {
				const ran = await executeEnvelope({ ...base, command, yes: true });
				expect(ran.ok, ran.ok ? "" : JSON.stringify(ran.error)).toBe(true);
				if (!ran.ok) return;
				expect(retOf(ran.data).split("\n"), command).toEqual(lines);
			}

			// S8 — the end marker (#756): text that looks like an error is output
			// when the script ran to its end, and a script that stops early fails.
			for (const [command, ret] of [
				[":onerror e in={:error boom} do={:put $e}", "boom (:error; line 1)"],
				[':put ""', ""],
				[":put a; # end", "a"],
				[":put a \\\n# note", "a"],
				[':put "a\\n"', "a"],
				// The longest command RouterOS takes over SSH.
				[`:local body "${"a".repeat(65_477)}"; :put [:len $body]`, "65477"],
			] as const) {
				const ran = await executeEnvelope({ ...base, command, yes: true });
				expect(ran.ok && ran.data, command).toEqual({ ret });
			}
			// A stored function's job fails, and the script goes on to its end. It
			// is sent without the marker, so the failure does not say what ran.
			for (const [command, ok] of [
				[
					":global i756job do={:return [:execute {:error boom} as-string]}",
					true,
				],
				[
					":global i756job; :local out [$i756job]; /system/note/set note=i756; :put $out",
					false,
				],
			] as const) {
				const ran = await executeEnvelope({ ...base, command, yes: true });
				expect(ran.ok, command).toBe(ok);
				expect(ran.warnings, command).toEqual([]);
				if (ran.ok) continue;
				expect(ran.error.code).toBe("routeros/command-failed");
				expect(ran.error.context?.["partialRunPossible"]).toBeUndefined();
			}
			if (!routerOsAtLeast(version, SSH_FAILED_EXIT_STATUS_SINCE)) {
				// A function that calls itself crashes the console, which prints no
				// error and exits 0. On 7.26rc4 the session hangs instead.
				const crashed = await executeEnvelope({
					...base,
					command:
						":put before; :global i756 do={ :global i756; [$i756] }; $i756",
					yes: true,
				});
				expect(crashed.ok).toBe(false);
				if (crashed.ok) return;
				expect(crashed.error.code).toBe("routeros/command-failed");
				expect(crashed.error.context).toMatchObject({
					output: "before",
					partialRunPossible: true,
				});
			}

			// Last, because it ends the router: a restart is still a success.
			const reboot = await executeEnvelope({
				...base,
				command: ":put a; /system/reboot",
				yes: true,
			});
			expect(reboot.ok && reboot.data).toEqual({ ret: "a" });
			await recordIntegrationEvidence({
				suite: "execute over ssh (per-command ssh host)",
				command: "execute",
				protocol: "ssh",
				routerosVersion: res["version"] ?? chr.state.version,
				boardName: res["board-name"],
				quickChrName: chr.name,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
				exampleIds: [1, 2, 3, 4, "S6", "S7", "S8"],
			});
		} finally {
			await chr.destroy();
		}
	}, 300_000);
});
