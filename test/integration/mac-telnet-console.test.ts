/**
 * `execute` over MAC-Telnet — console reader **and** full command path — against
 * a real CHR over a real L2 path.
 *
 * The transport/auth base (MTWEI login, MD5 refusal) is proven in
 * `mac-telnet.test.ts`. This proves the pieces that make mac-telnet an *execute*
 * surface, in one CHR boot:
 *
 *   A. {@link MacTelnetConsole} directly (callback sink): login + terminal-probe
 *      negotiation + license clear + prompt sync, clean command output, and the
 *      `:parse` validation gate.
 *   B. the **product command path** — `executeEnvelope()` over the resolver →
 *      `MacTelnetAdapter` → `createUdpMacTelnetTransport` (a real UDP socket) —
 *      with the bridge's UDP relay standing in for the L2 segment. This is the
 *      `commands/execute/examples.md` mac-telnet evidence (examples 20–24).
 *
 * The base flow is grounded on stock CHR 7.23.1 (see `mac-telnet-console.ts` and
 * `commands/execute/README.md`). REST is the source of truth for cross-checks.
 */

import { describe, expect, test } from "bun:test";
import {
	consoleScript,
	readConsoleScriptEnd,
} from "../../src/core/script-end.ts";
import type { CentrsError } from "../../src/errors.ts";
import { executeEnvelope } from "../../src/execute.ts";
import { parseMac } from "../../src/protocols/mac-telnet.ts";
import { MacTelnetConsole } from "../../src/protocols/mac-telnet-console.ts";
import {
	collapsePrintWrapping,
	isChrIntegrationEnabled,
	recordIntegrationEvidence,
	startIntegrationChr,
	VALIDATION_REJECT_CODES,
} from "./chr.ts";
import { HOST_MAC, startMacTelnetL2Bridge } from "./mactelnet-l2-bridge.ts";
import {
	DIAGNOSTIC_TEXT_SCRIPTS,
	parseRejections,
} from "./parse-check-cases.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

const MT_USER = "mt";
const MT_PASSWORD = "mt-secret";

function asRecord(value: unknown): Record<string, string> {
	return (value ?? {}) as Record<string, string>;
}
function asRecordArray(value: unknown): Record<string, string>[] {
	return Array.isArray(value) ? (value as Record<string, string>[]) : [];
}
function retOf(data: unknown): string {
	return asRecord(data)["ret"] ?? "";
}

/** A RouterOS script that builds a `count`-character string of `ch` in `$s`. */
function repeated(ch: string, count: number): string {
	return `:local s ""; :for i from=1 to=${count} do={:set s ($s . "${ch}")}`;
}

/**
 * Console reader cases (#575), grounded on CHR 7.23.8 and 7.24.5 at 512 columns
 * (`test/fixtures/mac-telnet-console-echo.json` holds the raw screens). Each is
 * `[label, command, expected output]`; none prints a table, so the 7.17+ pager
 * (#677) stays out of the way.
 */
const READER_CASES: [string, string, string][] = [
	["trailing newline", ':put "abc"\n', "abc"],
	["output equal to the command's tail", ':put "m0123"; # m0123', "m0123"],
	["multi-line script", ':put "one"\n:put "two"\n', "one\ntwo"],
	["block", '{\n:put "one"\n}\n', "one"],
	["prompt-like output", ':put "[u@h] >"\n:put "next"', "[u@h] >\nnext"],
	["empty line kept", ':put ""\n:put "after"', "\nafter"],
	// cspell:ignore Bafter beforeafter ABCDEFGHZ Eafter -- printed controls run into the words
	["printed ESC[9999B", ':put "before\\1B[9999Bafter"', "beforeafter"],
	["TAB kept", ':put "a\\tb"', "a\tb"],
	["TAB after CR moves past text", ':put "ABCDEFGH\\r\\tZ"', "ABCDEFGHZ"],
	["BS at the start of a row", ':put "abc\\n\\08XY"', "abc\nXY"],
	["bare ESC before a TAB", ':put "before\\1B\\tZ"', "before\tZ"],
	[
		"bare ESC before a 4-byte character",
		':put "before\\1B\\F0\\9D\\84\\9Eafter"',
		"before\u{1d11e}after",
	],
	[
		"BS at the start of a wrapped row",
		`${repeated("x", 513)}; :put ($s . "\\08YZ")`,
		`${"x".repeat(513)}YZ`,
	],
	[
		"TAB at the wrap edge, then BS",
		`${repeated("x", 512)}; :put ($s . "\\t\\08Y")`,
		`${"x".repeat(511)}Y\t`,
	],
	["1025-character line", `${repeated("x", 1025)}; :put $s`, "x".repeat(1025)],
	[
		"wide line after an embedded newline",
		`${repeated("y", 1100)}; :put ("head\\n" . $s)`,
		`head\n${"y".repeat(1100)}`,
	],
];
/**
 * `[script, output, whether it runs to its end]` (#761). Measured on CHR 7.20.8,
 * 7.25.3 and 7.26rc4.
 */
const END_MARKER_CASES: [string, string, boolean][] = [
	[
		"/interface/ethernet/set ether1 mtu=99999999",
		"value of mtu out of range (0..65536)",
		false,
	],
	["/system/clock/set date=foo", "invalid date", false],
	[":put before; :error boom", "before\nboom", false],
	[":put a\n:error boom\n:put c", "a\nboom", false],
	[":put before; :return 5", "before\n5", false],
	["/import nosuch.rsc", "Cannot open import file, file does not exist", false],
	[
		"/import mt761.rsc",
		"a\nScript file loaded and executed successfully",
		true,
	],
	[':put "division by zero"', "division by zero", true],
	[":onerror e in={:error boom} do={:put $e}", "boom", true],
	[":put a\n# note", "a", true],
	[':put ""', "", true],
	[':put "a"; :put ""', "a\n", true],
	[":put a\n:put b", "a\nb", true],
];
const ENVELOPE_CASES = [
	"trailing newline",
	"multi-line script",
	"1025-character line",
];

describeFast("execute over mac-telnet (console reader + command path)", () => {
	test("console reader + executeEnvelope run/write/validate over real L2", async () => {
		const bridge = await startMacTelnetL2Bridge();
		let chr: Awaited<ReturnType<typeof startIntegrationChr>>["chr"] | undefined;
		let cons: MacTelnetConsole | undefined;
		try {
			const started = await startIntegrationChr({
				name: `centrs-mt-exec-${Date.now()}`,
				networks: ["user", { type: "socket-connect", port: bridge.tcpPort }],
			});
			chr = started.chr;
			expect(await chr.waitForBoot(180_000)).toBe(true);
			expect(await bridge.waitForConnection(10_000)).toBe(true);

			await chr.exec("/tool/mac-server set allowed-interface-list=all");
			await chr.exec(
				`/user/add name=${MT_USER} password=${MT_PASSWORD} group=full`,
			);

			const eths = asRecordArray(await chr.rest("/interface/ethernet"));
			const ether2 =
				eths.find((e) => e["name"] === "ether2") ?? eths[eths.length - 1];
			const targetMac = ether2?.["mac-address"] as string;
			const dst = parseMac(targetMac);
			const identityRest = asRecord(await chr.rest("/system/identity"))["name"];

			// ── A. console reader directly (callback sink) ──────────────────────
			cons = new MacTelnetConsole({
				rows: 24,
				sink: { send: (b) => bridge.inject(b), close: () => {} },
				sourceMac: HOST_MAC,
				destinationMac: dst,
				username: MT_USER,
				password: MT_PASSWORD,
			});
			bridge.onPacket((p) => cons?.handlePacket(new Uint8Array(p)));

			const primeStart = Date.now();
			await cons.open();
			const primeMs = Date.now() - primeStart;
			expect(cons.isReady).toBe(true);

			// Asserted on the printed `name: <identity>` line, with the device's column
			// wrapping rejoined: a one-property `print`'s layout is not stable across
			// RouterOS builds (GH#352 — see collapsePrintWrapping).
			expect(
				collapsePrintWrapping(
					(await cons.run("/system/identity/print")).output,
				),
			).toContain(`name: ${identityRest ?? ""}`);
			// #575: output is read from the console's framing, not the command text.
			for (const [label, command, expected] of READER_CASES) {
				expect((await cons.run(command)).output, label).toBe(expected);
			}
			// #677. Force the pager on a short terminal regardless of line wrapping.
			await chr.exec(
				':for i from=1 to=14 do={ /system/script/add name=("wide" . $i) source=":put 1" }',
			);
			let pagerError: unknown;
			try {
				await cons.run("/system/script print");
			} catch (error) {
				pagerError = error;
			}
			expect((pagerError as CentrsError)?.code).toBe(
				"routeros/mac-telnet-pager",
			);
			expect((pagerError as CentrsError)?.remediation).toContain(
				"without-paging",
			);
			expect((await cons.run(':put "after-pager"')).output).toBe("after-pager");
			expect(
				(await cons.run("/system/script print without-paging")).output,
			).toContain("wide");
			const validCli =
				"/ip/address/add address=198.51.100.30/32 interface=ether1";
			await cons.parseGate(validCli); // valid → no throw
			let parseErr: unknown;
			try {
				await cons.parseGate(`${validCli} no-such-arg=x`);
			} catch (error) {
				parseErr = error;
			}
			expect(VALIDATION_REJECT_CODES).toContain(
				(parseErr as CentrsError)?.code ?? "",
			);
			// V10 — the parse check reads the whole reply (#755).
			const rejections = parseRejections("i755");
			for (const { script, detail, position } of rejections) {
				let refused: unknown;
				try {
					await cons.parseGate(script);
				} catch (error) {
					refused = error;
				}
				expect((refused as CentrsError)?.code, script).toBe(
					"validation/syntax",
				);
				expect((refused as CentrsError).context?.["detail"]).toBe(detail);
				expect((refused as CentrsError).position).toEqual(position);
			}
			for (const [command, lines] of DIAGNOSTIC_TEXT_SCRIPTS) {
				await cons.parseGate(command); // valid → no throw
				expect((await cons.run(command)).output, command).toBe(
					lines.join("\n"),
				);
			}
			// 23 — the end marker: every one of these failures prints only its text.
			await chr.exec('/file/add name=mt761.rsc contents=":put a"');
			const marker = "centrs-end-0123456789abcdef";
			for (const [command, text, reachedEnd] of END_MARKER_CASES) {
				const { output } = await cons.run(consoleScript(command, marker));
				expect(readConsoleScriptEnd(output, marker), command).toEqual({
					text: reachedEnd ? (await cons.run(command)).output : text,
					reachedEnd,
				});
				if (reachedEnd) {
					expect(readConsoleScriptEnd(output, marker).text, command).toBe(text);
				}
			}
			// Longer than one datagram; the whole script used to get no reply.
			const long = `${":local a 1;\n".repeat(150)}:put done`;
			expect((await cons.run(consoleScript(long, marker))).output).toBe(
				`done\n${marker}`,
			);
			cons.close();
			cons = undefined;
			// Detach the (now closed) console from the bridge; section B drives the
			// device over the UDP relay instead.
			bridge.onPacket(() => {});

			// ── B. product command path: executeEnvelope over the UDP transport ──
			const base = {
				targetInput: targetMac,
				via: "mac-telnet" as const,
				host: "127.0.0.1",
				port: bridge.udpPort,
				username: MT_USER,
				password: MT_PASSWORD,
			};

			// 19 — read a command, clean output, cross-checked against REST.
			const read = await executeEnvelope({
				...base,
				command: "/system/identity/print",
			});
			expect(read.ok, read.ok ? "" : JSON.stringify(read.error)).toBe(true);
			if (!read.ok) return;
			expect(read.meta.via).toBe("mac-telnet");
			expect(collapsePrintWrapping(retOf(read.data))).toContain(
				`name: ${identityRest ?? ""}`,
			);

			// #575 through the product path: the same reader feeds `ret`.
			for (const [label, command, expected] of READER_CASES.filter(([l]) =>
				ENVELOPE_CASES.includes(l),
			)) {
				const env = await executeEnvelope({ ...base, command, yes: true });
				expect(env.ok, env.ok ? "" : JSON.stringify(env.error)).toBe(true);
				if (!env.ok) return;
				expect(retOf(env.data), label).toBe(expected);
			}

			// 20 — write (add) with --yes; success prints nothing; verify via REST.
			const write = await executeEnvelope({
				...base,
				command: "/ip/address/add address=198.51.100.40/32 interface=ether1",
				yes: true,
			});
			expect(write.ok, write.ok ? "" : JSON.stringify(write.error)).toBe(true);
			if (!write.ok) return;
			const addresses = asRecordArray(await chr.rest("/ip/address"));
			expect(
				addresses.some((a) => (a["address"] ?? "").startsWith("198.51.100.40")),
				"address added over mac-telnet command path missing from REST",
			).toBe(true);

			// 21 — validation rejects an unknown attribute via the console :parse gate.
			const reject = await executeEnvelope({
				...base,
				command:
					"/ip/address/add address=198.51.100.41/32 interface=ether1 no-such-arg=x",
				yes: true,
			});
			expect(reject.ok).toBe(false);
			if (reject.ok) return;
			expect(VALIDATION_REJECT_CODES).toContain(reject.error.code);
			// The rejected address must NOT have been written.
			const after = asRecordArray(await chr.rest("/ip/address"));
			expect(
				after.some((a) => (a["address"] ?? "").startsWith("198.51.100.41")),
			).toBe(false);

			// V10 — the same through the product path. One script each, because
			// every envelope logs in again, at about 11 s a login.
			for (const { script, detail, position } of rejections.slice(0, 1)) {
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
			for (const [command, lines] of DIAGNOSTIC_TEXT_SCRIPTS.slice(0, 1)) {
				const ran = await executeEnvelope({ ...base, command, yes: true });
				expect(ran.ok, ran.ok ? "" : JSON.stringify(ran.error)).toBe(true);
				if (!ran.ok) return;
				expect(retOf(ran.data).split("\n"), command).toEqual(lines);
			}

			// 23 — a write, then a refused command, through the product path.
			const failed = await executeEnvelope({
				...base,
				command:
					"/ip/firewall/address-list/add list=mt761 address=192.0.2.9; /queue/simple/add name=q target=zz",
				yes: true,
			});
			expect(failed.ok).toBe(false);
			if (failed.ok) return;
			expect(failed.error.code).toBe("routeros/command-failed");
			expect(failed.error.context).toMatchObject({ partialRunPossible: true });
			expect(failed.error.context?.["detail"]).toStartWith(
				"invalid value for argument target:\n",
			);
			expect(failed.warnings.map((w) => w.code)).toContain(
				"transport/write-outcome-unknown",
			);
			expect(JSON.stringify(failed)).not.toContain("centrs-end-");
			expect(
				asRecordArray(await chr.rest("/ip/firewall/address-list?list=mt761")),
			).toHaveLength(1);
			const noImport = await executeEnvelope({
				...base,
				command: "/import nosuch.rsc",
				yes: true,
			});
			expect(noImport.ok).toBe(false);
			if (noImport.ok) return;
			expect(noImport.error.summary).toBe(
				"RouterOS command failed: Cannot open import file, file does not exist",
			);

			// 24 — several lines run as one script, and text alone is no failure.
			const lines = await executeEnvelope({
				...base,
				command: ':local x "division by zero"\n:put $x',
				yes: true,
			});
			expect(lines).toMatchObject({
				ok: true,
				data: { ret: "division by zero" },
			});

			const resource = asRecord(await chr.rest("/system/resource"));
			console.log(
				`  mac-telnet execute: routeros=${resource["version"]} primeMs=${primeMs} ` +
					`identity="${(identityRest ?? "").trim()}" added=198.51.100.40`,
			);
			await recordIntegrationEvidence({
				suite: "execute over mac-telnet (console reader + command path)",
				command: "execute",
				protocol: "mac-telnet",
				routerosVersion: resource["version"] ?? chr.state.version,
				boardName: resource["board-name"],
				quickChrName: chr.name,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
				exampleIds: [20, 21, 22, 23, 24, "V10"],
			});
		} finally {
			cons?.close();
			await chr?.destroy();
			await bridge.close();
		}
	}, 300_000);
});
