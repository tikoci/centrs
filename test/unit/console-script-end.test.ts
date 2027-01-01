import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	consoleScript,
	endMarkerFor,
	readConsoleScriptEnd,
} from "../../src/core/script-end.ts";
import { executeEnvelope } from "../../src/execute.ts";
import { MacTelnetConsole } from "../../src/protocols/mac-telnet-console.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

const MARKER = "centrs-end-0123456789abcdef";

describe("the end marker on an interactive console (#761)", () => {
	test("the script and its marker go in one block, as written", () => {
		expect(consoleScript(":put a\n# note", MARKER)).toBe(
			`{\n:put a\n# note\n:put "${MARKER}"\n}`,
		);
	});

	// Output as the console reader returns it, rows joined with LF.
	test.each([
		["a silent write", MARKER, ""],
		['`:put ""`', `\n${MARKER}`, ""],
		["one line", `a\n${MARKER}`, "a"],
		["an empty last line", `a\n\n${MARKER}`, "a\n"],
		["output without a line break", `a${MARKER}`, "a"],
		["an error's text", `division by zero\n${MARKER}`, "division by zero"],
	])("%s reached its end", (_label, raw, text) => {
		expect(readConsoleScriptEnd(raw, MARKER)).toEqual({
			text,
			reachedEnd: true,
		});
	});

	test("output without the marker is unchanged", () => {
		expect(readConsoleScriptEnd("before\nboom", MARKER)).toEqual({
			text: "before\nboom",
			reachedEnd: false,
		});
	});
});

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

/** `execute` on a console that prints `reply(sent)` for the command. */
async function run(
	command: string,
	reply: string | ((marker: string) => string),
	extra: { validate?: boolean; maxResultsBytes?: number } = {},
) {
	const sent: string[] = [];
	spies.push(
		spyOn(MacTelnetConsole.prototype, "open").mockResolvedValue(undefined),
		spyOn(MacTelnetConsole.prototype, "run").mockImplementation(
			async (cli: string) => {
				if (cli.startsWith(":put [:parse ")) {
					expect(cli).not.toContain("centrs-end-");
					return { output: "(evl /put)", raw: "" };
				}
				sent.push(cli);
				const marker = /:put "(centrs-end-[0-9a-f]{16})"\n\}$/.exec(cli)?.[1];
				const output =
					typeof reply === "string" ? reply : reply(marker ?? "unmarked");
				return { output, raw: "" };
			},
		),
	);
	const envelope = await executeEnvelope(
		{
			targetInput: "02:00:00:00:00:02",
			host: "127.0.0.1",
			via: "mac-telnet",
			username: "admin",
			password: "",
			yes: true,
			command,
			...extra,
		},
		HERMETIC_ENV,
	);
	expect(sent).toHaveLength(1);
	expect(JSON.stringify(envelope)).not.toContain("centrs-end-");
	return { envelope, sent: sent[0] ?? "" };
}

const WRITE = "/ip/firewall/address-list/add list=p address=192.0.2.9; ";

describe("execute over mac-telnet (#761)", () => {
	// Terminal replies of CHR 7.20.8, 7.25.3 and 7.26rc4.
	test.each([
		[
			"/interface/ethernet/set ether1 mtu=99999999",
			"value of mtu out of range (0..65536)",
			"routeros/command-failed",
		],
		["/system/clock/set date=foo", "invalid date", "routeros/command-failed"],
		[
			"/queue/simple/add name=q target=zz",
			"invalid value for argument target:\n    input does not match any value of target-interface",
			"routeros/command-failed",
		],
		[
			"/interface/set nosuch disabled=yes",
			"no such item",
			"routeros/no-such-item",
		],
		[":error boom", "boom", "routeros/command-failed"],
		[":put a; :error boom", "a\nboom", "routeros/command-failed"],
		[
			":put before; :global f do={ :global f; [$f] }; $f",
			"before\nConsole has crashed, attempting to reconnect... success",
			"routeros/command-failed",
		],
	])("%j fails", async (command, text, code) => {
		const { envelope } = await run(WRITE + command, text);
		expect(envelope.ok).toBe(false);
		if (envelope.ok) return;
		expect(envelope.error.code).toBe(code as typeof envelope.error.code);
		expect(envelope.error.context).toMatchObject({
			via: "mac-telnet",
			detail: text,
			partialRunPossible: true,
		});
		expect(envelope.warnings.map((w) => w.code)).toContain(
			"transport/write-outcome-unknown",
		);
	});

	test.each([
		[':put "division by zero"', "division by zero"],
		[":onerror e in={:error boom} do={:put $e}", "boom"],
		[':put "no such item"', "no such item"],
		[':put "a"; :put ""', "a\n"],
		["/log/print", " 01:11:02 script,error boom (:error; line 2)"],
	])("%j reached its end", async (command, text) => {
		const { envelope } = await run(command, (marker) => `${text}\n${marker}`);
		expect(envelope).toMatchObject({ ok: true, data: { ret: text } });
	});

	test("`:return` is no failure", async () => {
		const { envelope } = await run(":put before; :return 5", "before\n5");
		expect(envelope).toMatchObject({ ok: true, data: { ret: "before\n5" } });
	});

	// An import can end early with `:return`, so here the text decides.
	test.each([
		[
			"Cannot open import file, file does not exist",
			"routeros/command-failed",
			"RouterOS command failed: Cannot open import file, file does not exist",
		],
		[
			"a\nScript Error: boom (:error; line 2)",
			"routeros/command-failed",
			"RouterOS command failed: boom",
		],
		// The words of a script's own `:error` pick no other code.
		[
			"Script Error: no such item (:error; line 1)",
			"routeros/command-failed",
			"RouterOS command failed: no such item",
		],
		[
			"Script Error: x\ny (:error; line 1)",
			"routeros/command-failed",
			"RouterOS command failed: x\ny",
		],
		[
			"#line 1\n:put a\na\n#line 2\n:error boom\nScript Error: boom",
			"routeros/command-failed",
			"RouterOS command failed: boom",
		],
		// What RouterOS prints for a file that ends in `:return 5`.
		[
			"a\nScript Error: 5",
			"routeros/command-failed",
			"RouterOS command failed: 5",
		],
		[
			"a\nScript Error: input does not match any value of interface (/ip/address/add (interface); line 2)",
			"routeros/invalid-value",
			undefined,
		],
		[
			"a\nScript Error: expected message value (line 3 column 1)",
			"routeros/command-failed",
			"RouterOS command failed: expected message value (line 3 column 1)",
		],
	])("a failed import: %j", async (text, code, summary) => {
		const { envelope } = await run("/import x.rsc", text);
		expect(envelope.ok).toBe(false);
		if (envelope.ok) return;
		expect(envelope.error.code).toBe(code as typeof envelope.error.code);
		if (summary) expect(envelope.error.summary).toBe(summary);
		expect(envelope.error.context).toMatchObject({ detail: text });
	});

	test("a stored script that ended early with `:return` is not a failure", async () => {
		const { envelope } = await run("/system/script/run x", "a\n5");
		expect(envelope).toMatchObject({ ok: true, data: { ret: "a\n5" } });
	});

	// In a block the console prints the error and then runs the marker line.
	test("without the gate the script goes as written", async () => {
		const text = "expected end of command (line 1 column 8)";
		const { envelope, sent } = await run(":put a # note", text, {
			validate: false,
		});
		expect(sent).toBe(":put a # note");
		expect(envelope.ok).toBe(false);
	});

	test("the size limit does not count the marker", async () => {
		const reply = (marker: string) => `abc\n${marker}`;
		const { envelope } = await run(":put abc", reply, { maxResultsBytes: 1 });
		expect(envelope.ok).toBe(false);
	});

	test("a script that would swallow the marker is sent as written", () => {
		expect(endMarkerFor(":put a \\\n", "mac-telnet")).toBeUndefined();
	});

	// It asks `Reboot, yes? [y/N]:` with or without the marker.
	test("a restart command carries the marker, unlike over SSH", () => {
		expect(endMarkerFor("/system/reboot", "mac-telnet")).toBeDefined();
	});
});
