import { afterEach, describe, expect, test } from "bun:test";
import { lastRouterOsText } from "../../src/core/routeros-errors.ts";
import {
	API_ENDING,
	dropCutMarker,
	endMarkerFor,
	endMarkerStatement,
	mayHaveReturned,
	readScriptEnd,
	runsOtherCode,
} from "../../src/core/script-end.ts";
import type { CentrsError } from "../../src/errors.ts";
import { executeEnvelope } from "../../src/execute.ts";
import {
	encodeSentence,
	SentenceReader,
} from "../../src/protocols/native-api.ts";
import { SshExecClient, type SshExecResult } from "../../src/protocols/ssh.ts";
import { replyToEnd, sentEndMarker } from "./end-marker-reply.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

// cspell:ignore retu
const MARKER = "centrs-end-0123456789abcdef";

describe("endMarkerFor (#756)", () => {
	test("each script gets its own marker", () => {
		const [a, b] = [
			endMarkerFor(":put 1", "ssh"),
			endMarkerFor(":put 1", "ssh"),
		];
		expect(a).toMatch(/^centrs-end-[0-9a-f]{16}$/);
		expect(a).not.toBe(b);
	});

	test.each([
		":put a; # end",
		":put a;\n\n",
		'/log/print where message~"x"',
		":put é",
		'/system/backup/load name=x password="reboot"',
		":do { :put 1 } while=(false)",
		":put reboot; /put reboot; put shutdown; :pu reboot; :local install",
		"/system/script/add name=x policy=read,reboot comment=reboot",
		"/ip address add comment=x\n:local f do={:return 1}; :put [$f]",
		":global f do={:put 1}; :global f; $f",
		":global address; /ip/address/add address=$address",
		":local f do={:put 1}; :foreach i in={1;2} do={$f}",
		"/app/print",
		"# c:\\",
		":put a\n# c:\\",
		':put "run \\$[/system reboot]"',
		":global f do={ :global f; [$f] }; $f",
		":local f do={:put $1}; $f x; :put [$f y]",
		":put $f",
	])("%j carries one on every transport", (script) => {
		for (const via of ["rest-api", "native-api", "ssh"] as const) {
			expect(endMarkerFor(script, via)).toBeDefined();
		}
	});

	// The appended line would continue the `\`, be dropped after a stray `}`,
	// or move the position of the error.
	test.each([
		":put a \\\n",
		":put a \\\r\n\r\n",
		// A comment line does not end the statement it continues.
		":put a \\\n# note",
		":put a \\\n# note\n",
		"# before\r:put a \\\r# after",
		// RouterOS refuses a request over 64 KiB; quotes are escaped in JSON.
		`:local a "${"a".repeat(60_000)}"; :put b`,
		`:put 1;${':put "a";'.repeat(5_500)}`,
		":put a\\",
		":put a }",
		"{ :put a",
		':put "abc',
	])("%j is sent as written", (script) => {
		for (const via of ["rest-api", "native-api", "ssh"] as const) {
			expect(endMarkerFor(script, via)).toBeUndefined();
		}
	});

	// Unmarked, SSH ends these with exit 0; with a statement after them,
	// RouterOS prints `interrupted` (CHR 7.20.8 to 7.26rc4).
	test.each([
		"/system/reboot",
		":put a; /sys reb",
		"/system shutdown",
		"/system/reset-configuration no-defaults=yes",
		"/system/package/apply-changes",
		"/system/script/run nightly",
		"/system script; run nightly",
		"/import setup.rsc",
		"/system\nreboot",
		":if (true) do={ /system reboot }",
		':put "$[/system reboot]"',
		':local f [:parse "/system/reboot"]; $f',
		'[[:parse "/system/reboot"]]',
		":global f; $f",
		":global f; :put [$f 1]",
		':global "f"; $"f"',
		"/system\\ reboot",
		// Another definition, or none yet, when the function is called.
		":if (false) do={:local f do={:put 1}}; :global f; $f",
		":global f; $f; :global f do={:put 1}",
		':put "$[:global f; $f]"; :global f do={:put 1}',
		':put "a $[:put "$[:global f; $f]"]"; :global f do={:put 1}',
		':put "$[:global f do={:put 1}]"; :global f; $f',
		":local f do={:put 1}; :global f; $f",
		":global g; :global f do={:put 1}; :set f $g; $f",
		":global g; :global f do={:put 1}; :global f $g; $f",
		":global f; :if (true) do=$f",
		":global g; :local f do={:put 1}; :set $f $g; $f",
		":global g; :local f do={:put 1}; :foreach f in={$g} do={$f}",
		":global g; :local h do={[$1]}; $h $g",
		":local f do={ :global g; $g }; $f",
		":local f [/system/script/environment/get g value]; $f",
		":put a; /system/package/a",
		":global\\ g; $g",
		":global \\\n# note\ng; $g",
		":global g\\ ; $g",
		":global g;\\ $g",
		':global a; [($a->"f")]',
		// Not a restart, but not told apart.
		":log info shutdown",
	])("%j can restart the router, so SSH sends it as written", (script) => {
		expect(endMarkerFor(script, "ssh")).toBeUndefined();
		expect(endMarkerFor(script, "rest-api")).toBeDefined();
	});
});

describe("mayHaveReturned (#756)", () => {
	test.each([
		":put a; :return 5",
		"return 5",
		":retu 5",
		":if (true) do={:return 5}",
		':put "$[:return 5]"',
		"/system/script/run x",
		"/sys scr run x",
		"/system script\nrun x",
		"/import x.rsc",
		":put a; imp x.rsc",
		"/system; /return 5",
		"/ system script { run x }",
		"/ip address; .. .. system script run x",
		':put "a $[:len "b $[:return 5]"]"',
		"/system\\ script run x",
		"/certificate; /import x.rsc",
		// Not a return, but not told apart.
		"/system/script/print; :log info run",
	])("%j can", (script) => expect(mayHaveReturned(script)).toBe(true));

	test.each([
		':put ":return 5"; :put (1 / 0)',
		"# :return 5\n:put (1 / 0)",
		":put a; # /import x.rsc",
		"/certificate/import file-name=x",
		"/certificate import file-name=x",
		"/system/script/print",
		"/queue/simple/add name=q target=zz",
		":put $return",
		":local return 5",
		':put "\\$[:return 5]"',
		':put "return $[:len abc]"',
		":put script; :put run",
		"/put return",
		"/system/script/print; :put run",
		'/x add on-event=":return 5"',
	])("%j cannot", (script) => expect(mayHaveReturned(script)).toBe(false));

	test("a literal in deeply nested strings is not code", () => {
		let value = '"return"';
		for (let i = 0; i < 40; i++) value = `"$[:len ${value}]"`;
		expect(mayHaveReturned(`:put ${value}; :put (1 / 0)`)).toBe(false);
	});

	test("a long script is read in linear time", () => {
		const start = performance.now();
		for (const piece of [
			'"a";',
			'"$[a]";',
			"$[",
			";$f",
			"a ",
			":put $[",
			"im ",
			"\\\n",
			'\\"',
			"\n",
			" ",
			"\t:",
			":local f do ",
			":global f;",
			":global f do={",
			"onerror e ",
			"\\ ",
			"do =",
			"do=",
			"{",
			"# ",
		]) {
			const script = `:put 1;${piece.repeat(20_000)}`;
			mayHaveReturned(script);
			endMarkerFor(script, "ssh");
			runsOtherCode(script);
		}
		// One long run after a word that can start a match.
		for (const start of [
			":put a;",
			":global f do",
			"put",
			"$f;do",
			"onerror",
		]) {
			for (const long of [" ".repeat(200_000), `# ${"x".repeat(200_000)}`]) {
				runsOtherCode(`${start} ${long}z`);
			}
		}
		expect(performance.now() - start).toBeLessThan(3_000);
	});
});

describe("readScriptEnd (#756)", () => {
	test.each([
		["a\r\n", "a"],
		["a\n\r\n", "a"],
		["\r\n\r\n", ""],
		["", ""],
		["*1A\r\n", "*1A"],
		[" a \r\n", " a "],
	])("takes the marker and the breaks before it from %j", (before, text) => {
		for (const after of ["", "\r\n"]) {
			expect(readScriptEnd(`${before}${MARKER}${after}`, MARKER)).toEqual({
				text,
				reachedEnd: true,
			});
		}
	});

	test("the APIs take tabs off the end too, and keep spaces", () => {
		const read = (text: string) =>
			readScriptEnd(`${text}\r\n${MARKER}`, MARKER, API_ENDING).text;
		expect(read("a\tb\t")).toBe("a\tb");
		expect(read("a\n\t\n")).toBe("a");
		expect(read("a  \t ")).toBe("a  \t ");
		expect(readScriptEnd(`a\t\r\n${MARKER}`, MARKER).text).toBe("a\t");
	});

	test("a reply without the marker is unchanged, its ending included", () => {
		expect(readScriptEnd("a\r\nboom\n", MARKER)).toEqual({
			text: "a\r\nboom\n",
			reachedEnd: false,
		});
	});

	test("a copy printed by the script is removed and proves nothing", () => {
		const source = `:put [/x get script]\n${endMarkerStatement(MARKER)}`;
		const { text, reachedEnd } = readScriptEnd(`${source}\r\nboom`, MARKER);
		expect(reachedEnd).toBe(false);
		expect(text).toBe(":put [/x get script]\n\r\nboom");
	});
});

describe("dropCutMarker (#756)", () => {
	test.each([
		["a\r\ncentrs-end-0123", "a\r\n"],
		["a\r\ncentrs-", "a\r\n"],
		["a\r\ncentrs", "a\r\ncentrs"],
		["section-centrs-", "section-centrs-"],
		["a\r\nb-centrs-end-", "a\r\nb-centrs-end-"],
		["centrs-end-", ""],
		["b centrs-end-0", "b centrs-end-0"],
		["a\r\ncentrs-end-9", "a\r\ncentrs-end-9"],
		["a", "a"],
	])("%j", (text, rest) => expect(dropCutMarker(text, MARKER)).toBe(rest));
});

describe("lastRouterOsText", () => {
	test.each([
		[
			"before\r\ninvalid value for argument target:\r\n    input does not match\r\n        value of ip-address must contain '/'",
			"invalid value for argument target: input does not match value of ip-address must contain '/'",
		],
		[
			"a\r\nFailed to save system configuration backup\r\ninterrupted",
			"Failed to save system configuration backup interrupted",
		],
		["a\r\ninterrupted", "interrupted"],
		["Failed to connect\r\ninterrupted", "interrupted"],
		[
			"Failed to restore system configuration\r\ninterrupted",
			"Failed to restore system configuration interrupted",
		],
		["interrupted", "interrupted"],
		["before\r\ncannot make shallow copy", "cannot make shallow copy"],
		["  only indented", "only indented"],
		["", ""],
	])("%j", (output, last) => expect(lastRouterOsText(output)).toBe(last));
});

/** RouterOS behind REST or the native API: `run` answers each script but `:parse`. */
type Run = (script: string) => string;
const servers: { stop(force: boolean): void }[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

const answer = (script: string, run: Run, sent: string[]): string => {
	if (script.startsWith(":put [:parse ")) {
		// The check reads the script as the user wrote it.
		expect(script).not.toContain("centrs-end-");
		return "(evl /put)";
	}
	sent.push(script);
	return run(script);
};

function restRouter(run: Run, sent: string[]): number {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { script } = (await request.json()) as { script: string };
			return Response.json({ ret: answer(script, run, sent) });
		},
	});
	servers.push(server);
	return server.port as number;
}

function nativeRouter(run: Run, sent: string[]): number {
	const readers = new WeakMap<object, SentenceReader>();
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open: (socket) => void readers.set(socket, new SentenceReader()),
			data(socket, chunk) {
				for (const words of readers.get(socket)?.push(new Uint8Array(chunk)) ??
					[]) {
					const tag = words.find((word) => word.startsWith(".tag=")) ?? "";
					const script = words.find((word) => word.startsWith("=script="));
					const ret = script && answer(script.slice(8), run, sent);
					socket.write(
						encodeSentence(["!done", ...(ret ? [`=ret=${ret}`] : []), tag]),
					);
				}
			},
		},
	});
	servers.push(listener);
	return listener.port;
}

const WRITE = "/ip/firewall/address-list/add list=p address=192.0.2.9; ";

for (const [via, start] of [
	["rest-api", restRouter],
	["native-api", nativeRouter],
] as const) {
	describe(`execute over ${via} with an end marker (#756)`, () => {
		async function run(
			command: string,
			reply: Run,
			extra: { maxResultsBytes?: number; validate?: boolean } = {},
		) {
			const sent: string[] = [];
			const envelope = await executeEnvelope(
				{
					targetInput: "127.0.0.1",
					port: start(reply, sent),
					via,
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
			return { envelope, script: sent[0] ?? "" };
		}

		// CHR replies, the long ones shortened: the first three on 7.20.8 to
		// 7.26rc4, `order-by` on 7.24.8 and later, the last two on 7.20.8.
		test.each([
			[
				"/queue/simple/add name=q target=zz",
				"invalid value for argument target:\r\n    input does not match any value of target-interface",
			],
			[
				"/snmp/community/add name=c addresses=zz",
				"invalid value for argument address:\r\n    value of ipv6 expects IPv6 prefix",
			],
			[":local a 5; :set ($a->1) 5", "cannot make shallow copy"],
			[
				"/interface/print order-by=a,b,c,d",
				"ambiguous value of value-name, more than one possible value matches input",
			],
			[":put (1 / 0)", "division by zero"],
			[
				'/system/backup/save name="a/b/c" password=x',
				"Failed to save system configuration backup\r\ninterrupted",
			],
		])("%j fails after a write", async (failing, text) => {
			const { envelope } = await run(WRITE + failing, () => text);
			expect(envelope.ok).toBe(false);
			if (envelope.ok) return;
			expect(envelope.error.code).toBe("routeros/command-failed");
			expect(envelope.error.context).toMatchObject({
				via,
				detail: text,
				partialRunPossible: true,
			});
			expect(envelope.warnings.map((w) => w.code)).toContain(
				"transport/write-outcome-unknown",
			);
			expect(envelope.error.summary).toContain(text.split("\r\n")[0] ?? "");
		});

		test("a known error keeps its code", async () => {
			const { envelope } = await run(
				`${WRITE}/interface/set nosuch comment=x`,
				() => "no such item (/interface/set; line 1)",
			);
			expect(!envelope.ok && envelope.error.code).toBe("routeros/no-such-item");
			expect(
				envelope.ok || envelope.error.context?.["partialRunPossible"],
			).toBe(true);
		});

		test("a refused loop applied nothing on an earlier pass (#549)", async () => {
			const { envelope } = await run(
				":foreach i in={1;2} do={ /user/remove $i }",
				() => "not enough permissions (9) (/user/remove; line 1)",
			);
			expect(!envelope.ok && envelope.error.code).toBe(
				"routeros/permission-denied",
			);
			expect(envelope.warnings).toEqual([]);
		});

		test("a script RouterOS refuses to parse applied nothing", async () => {
			const text = "expected command name (line 2 column 7)";
			const off = { validate: false };
			const refused = await run(`${WRITE}\n:put (`, () => text, off);
			expect(refused.script).toBe(`${WRITE}\n:put (`);
			const wrong = await run(
				`${WRITE}\nnosuch`,
				() => "bad command name nosuch (line 2 column 1)",
				off,
			);
			expect(!wrong.envelope.ok && wrong.envelope.error.context).toMatchObject({
				detail: "bad command name nosuch (line 2 column 1)",
			});
			for (const { envelope } of [refused, wrong]) {
				expect(JSON.stringify(envelope)).not.toContain("partialRunPossible");
				expect(envelope.warnings).toEqual([]);
			}
			// The same text from a `:parse` that ran after the write.
			const later = await run(
				`${WRITE}[:parse "nosuch"]`,
				() => "bad command name nosuch (line 1 column 1)",
				off,
			);
			expect(later.envelope.warnings.map((w) => w.code)).toEqual([
				"transport/write-outcome-unknown",
			]);
		});

		test("escaped or literal text is not a :return", async () => {
			for (const command of [
				':put "\\$[:return 5]"; :put (1 / 0)',
				':put "return $[:len abc]"; :put (1 / 0)',
			]) {
				const { envelope } = await run(command, () => "x\r\ndivision by zero");
				expect(envelope.ok, command).toBe(false);
			}
		});

		test("a failed job's error fails a script that ran to its end (#743)", async () => {
			const job = (text: string) =>
				run(":put [:execute {:error boom} as-string]", (sent) =>
					replyToEnd(sent, text),
				);
			const failed = (await job("boom (:error; line 1)")).envelope;
			expect(!failed.ok && failed.error.code).toBe("routeros/command-failed");
			expect((await job("success")).envelope.ok).toBe(true);
			// The job can also be in code that the script does not show.
			for (const command of [
				"/system/script/run x",
				'[[:parse ":put 1"]]',
				":global f; $f",
				':put "$[:global f; $f]"; :global f do={:put 1}',
				':put ([/system/ssh-exec command="x" as-value]->"output")',
				':put ([/tool/fetch url="x" output=user as-value]->"data")',
				`${WRITE}:put [:execute {:error boom} as-string]`,
			]) {
				const { envelope } = await run(command, (sent) =>
					replyToEnd(sent, "boom (:error; line 1)"),
				);
				expect(envelope.ok, command).toBe(false);
				expect(envelope.ok || envelope.error.remediation).toContain(
					"ran to its end",
				);
				expect(JSON.stringify(envelope)).not.toContain("partialRunPossible");
				expect(envelope.warnings).toEqual([]);
			}
		});

		test("a script that stops without text fails", async () => {
			const { envelope } = await run(":put [/x]", () => "");
			expect(!envelope.ok && envelope.error.summary).toBe(
				"RouterOS stopped the script before its end and returned no text.",
			);
		});

		test("/quit is a failure", async () => {
			const { envelope } = await run(":put a; /quit", () => "a\r\ninterrupted");
			expect(!envelope.ok && envelope.error.code).toBe(
				"routeros/command-failed",
			);
		});

		test.each([
			[':put "division by zero"', "division by zero", {}],
			[':put ""', "", {}],
			[":put *1A", "*1A", { ".id": "*1A" }],
			// Text that is a known failure without the marker.
			[":onerror e in={:error boom} do={:put $e}", "boom (:error; line 1)", {}],
			[
				":put 1; /log/print",
				" 2026-12-31 05:24:00 script,error boom (:error; line 1)",
				{},
			],
			[':put "no such item"', "no such item", {}],
		])("%j is a success", async (command, ret, more) => {
			const { envelope, script } = await run(command, (sent) =>
				replyToEnd(sent, ret),
			);
			expect(sentEndMarker(script)).toBeDefined();
			expect(envelope).toMatchObject({ ok: true, data: { ret, ...more } });
			expect(envelope.ok && envelope.data).toEqual({ ret, ...more });
			expect(envelope.meta.operation?.request.command).toBe(command);
		});

		test.each([
			":put before; :return 5",
			":put before; /system/script/run returns-5",
		])("%j ends early and is a success", async (command) => {
			const { envelope } = await run(command, () => "before\r\n5");
			expect(envelope.ok && envelope.data).toEqual({ ret: "before\r\n5" });
		});

		test("a script that ends in a backslash is sent as written", async () => {
			const { envelope, script } = await run(":put a \\\n", () => "a");
			expect(script).toBe(":put a \\\n");
			expect(envelope.ok && envelope.data).toEqual({ ret: "a" });
		});

		test("a failure without the marker does not say what ran", async () => {
			const command = `:local out [:execute {:error boom} as-string]; ${WRITE}:put $out \\\n# end`;
			const { envelope, script } = await run(
				command,
				() => "boom (:error; line 1)",
			);
			expect(script).toBe(command);
			expect(!envelope.ok && envelope.error.code).toBe(
				"routeros/command-failed",
			);
			expect(JSON.stringify(envelope)).not.toContain("partialRunPossible");
			expect(envelope.warnings).toEqual([]);
		});

		test("the marker does not count toward the size limit", async () => {
			const reply: Run = (sent) => replyToEnd(sent, "ok");
			const { envelope } = await run(":put ok", reply, { maxResultsBytes: 1 });
			expect(!envelope.ok && envelope.error.code).toBe(
				"input/max-results-exceeded",
			);
			const required = envelope.ok
				? 0
				: Number(envelope.error.context?.["requiredBytes"]);
			expect(
				(await run(":put ok", reply, { maxResultsBytes: required })).envelope
					.ok,
			).toBe(true);
			expect(required).toBe(JSON.stringify({ ret: "ok" }, null, 2).length);
		});
	});
}

describe("SshExecClient with an end marker (#756)", () => {
	async function run(
		stdout: string,
		more: Partial<SshExecResult> = {},
		command = ":put a; :put b",
	) {
		let sent: string | undefined;
		const result = await new SshExecClient({
			host: "127.0.0.1",
			port: 9272,
			username: "admin",
			timeoutMs: 10_000,
			runner: async (argv) => {
				sent = argv.at(-1);
				return { exitCode: 0, stdout, stderr: "", ...more };
			},
		})
			.exec(command, { onSent: () => {}, endMarker: MARKER })
			.catch((error) => error as CentrsError);
		expect(sent).toBe(`${command}\r:put "${MARKER}"`);
		if (typeof result === "string") {
			expect(result).not.toContain("centrs-end-");
		} else {
			expect(
				JSON.stringify([result.summary, result.context, result.causeData]),
			).not.toContain("centrs-end-");
		}
		return result;
	}

	test.each([
		["a\r\nb\r\n", "a\nb"],
		["", ""],
		// A caught error printed last.
		["boom (:error; line 1)\r\n", "boom (:error; line 1)"],
		// A value that ends in a bare LF.
		["a\n\r\n", "a"],
	])("%j before the marker is output", async (before, output) => {
		expect(await run(`${before}${MARKER}\r\n`)).toBe(output);
	});

	// CHR 7.20.8 to 7.25.3: a crashed console prints nothing and exits 0.
	test("a script that stops with exit 0 and no error line fails", async () => {
		const error = (await run("before\r\n")) as CentrsError;
		expect(error.code).toBe("routeros/command-failed");
		expect(error.summary).toBe(
			"RouterOS stopped the SSH command before its end, but sent exit 0. The last text it printed: before",
		);
		expect(error.context).toMatchObject({
			exitCode: 0,
			output: "before",
			partialRunPossible: true,
		});
		expect(((await run("")) as CentrsError).summary).toContain(
			"printed nothing",
		);
	});

	// CHR 7.20.8, with exit 0 when the script is the first to use a menu.
	test("a failed backup fails, and names its message", async () => {
		const command = '/system/backup/save name="a/b/c" password=x';
		const error = (await run(
			"Failed to save system configuration backup\r\ninterrupted\n",
			{},
			command,
		)) as CentrsError;
		expect(error.code).toBe("routeros/command-failed");
		expect(error.summary).toContain(
			"Failed to save system configuration backup",
		);
		// The added statement is not one of the user's.
		expect(error.context?.["partialRunPossible"]).toBeUndefined();
	});

	test("a timeout after the marker keeps the output without it", async () => {
		const error = (await run(`a\r\n${MARKER}\r\n`, {
			exitCode: 143,
			timedOut: true,
		})) as CentrsError;
		expect(error.code).toBe("transport/timeout");
		expect(error.context?.["partialOutput"]).toBe("a");
	});

	test("a timeout inside the marker leaves no piece of it", async () => {
		const error = (await run(`before\r\n${MARKER.slice(0, 15)}`, {
			exitCode: 143,
			timedOut: true,
		})) as CentrsError;
		expect(error.context?.["partialOutput"]).toBe("before");
	});

	test("a script with no output that times out still ran", async () => {
		const error = (await run(`${MARKER}\r\n`, {
			exitCode: 143,
			timedOut: true,
		})) as CentrsError;
		expect(error.context?.["sessionReached"]).toBe(true);
	});
});
