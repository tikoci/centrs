import { describe, expect, spyOn, test } from "bun:test";
import * as pathresolve from "../../src/explain/pathresolve.ts";
import * as scopeBrace from "../../src/explain/scope-brace.ts";
import { explainCommand } from "../../src/explain.ts";
import fixture from "../fixtures/explain/comment-scan.json";

/**
 * Comments inside `[…]`, `$[…]` and `$(…)`, against the device rows they were
 * grounded on (#695, #700, #701), and the cost of reading them (#696, #702).
 * `test/integration/explain-comment-scan.test.ts` holds the device to the same
 * fixture.
 */

interface Row {
	issue: string;
	input: string;
	device: "accept" | "reject";
	il?: string;
	parse?: string;
	verdict: "pass" | "warn" | "fail";
	containsWrite: boolean | "unknown";
}

const rows = fixture.rows as Row[];

describe("explain comments in substitutions (#695, #700, #701)", () => {
	for (const row of rows)
		test(`${row.issue} ${row.device}s ${JSON.stringify(row.input.replace(/ {9,}/g, " … "))}`, () => {
			const data = explainCommand(row.input);
			expect({
				verdict: data.verdict,
				containsWrite: data.structure.containsWrite,
			}).toEqual({ verdict: row.verdict, containsWrite: row.containsWrite });
		});

	test("no accepted row fails, and no lowered write goes unreported", () => {
		const writes = rows.filter((row) =>
			/\/system\/identity\/set|\/ip\/address\/remove/.test(row.il ?? ""),
		);
		expect(writes.length).toBeGreaterThan(20);
		for (const row of writes)
			expect([row.input, row.containsWrite]).toEqual([
				row.input,
				row.issue === "unread" ? "unknown" : true,
			]);
		for (const row of rows)
			if (row.device === "accept")
				expect([row.input, row.verdict]).not.toEqual([row.input, "fail"]);
	});

	test("code offline does not read abstains, and padding does not", () => {
		const write = "/system/identity/set name=x";
		for (const [input, expected] of [
			// A `\` behind a `#` is comment text, so the CR still ends the line.
			[`# note \\\r${write}`, "unknown"],
			[`:put 1\r\n# note\r${write}`, "unknown"],
			[`:put [:len "a";; ${write}]`, "unknown"],
			[`:put {[:do { ${write} }]}`, "unknown"],
			[`:put [:len "a"\n${write}]`, "unknown"],
			[`:put "$[:len "a"\r\n${write}]"`, "unknown"],
			// A comment line spends the reach of a `\`, so a blank line ends it.
			[`:put [:put 1\\\n#\n\n${write}]`, "unknown"],
			[`:put "$([:put 1\\\r\n# c\r\n \r\n${write}])"`, "unknown"],
			[':put [:len \\\n# a\n# b\n "a"]', false],
			[`:put [{ ${write} }]`, "unknown"],
			[`:put "$([{ ${write} }])"`, "unknown"],
			[`${write}\r:put 1`, true],
			[':put [:len \\\n\n "a"]', false],
			[":put [:len {a=1;b=2}]", false],
			[':put "$({a=1})"', false],
			[':put [:len "a"; \\\n ;]', false],
			[":put 1\r", false],
			[":put 1 \r \r\n\r\n:put 2", false],
			['/ip/address/print where disabled=no \\\n  comment ~ "x"', false],
			["/ip/address/print where disabled=no \\\n  comment != x", false],
			// Nothing here is a write the verb check knows, so only the unread scope
			// or word can make it abstain.
			[":do \\ \n{put 1; /system/reboot}", "unknown"],
			[":if (true) do=\\ \n{\n  $f\n  /system/reboot\n}", "unknown"],
			[":do {:put 1} on-error=\\\n{ system reboot }", "unknown"],
			["/system\n:do \\ \n{reboot}", "unknown"],
			[":import\\ \nx", "unknown"],
			["system\\ \nreboot", "unknown"],
			[":do {ip\\ \naddress a address=1.1.1.1/8}", "unknown"],
			["/interface\n6to4 add name=x", "unknown"],
		] as const)
			expect([input, explainCommand(input).structure.containsWrite]).toEqual([
				input,
				expected,
			]);
	});

	test("no write verb in command position is reported as `false`", () => {
		const write = "/system/identity/set name=x";
		// A body the walks take for a value, in every spelling the #713 review
		// found, and a `}` that is comment text (CHR 7.25.3 runs each write).
		for (const gap of ["\\ \n", "\\\n", "\\\r\n", "\\\t\r\n", "\\ \n# c\n"])
			for (const input of [
				`:do ${gap}{${write}}`,
				`:if (true) do=${gap}{${write}}`,
				`:if (true) do={:put 1} else=${gap}{${write}}`,
				`:do {:put 1} on-error=${gap}{${write}}`,
				`:do ${gap}{/system/reboot}`,
			])
				expect([
					input,
					explainCommand(input).structure.containsWrite,
				]).not.toEqual([input, false]);
		for (const input of [
			`:\\ \n #}\nput \n${write}`,
			`:do { :\\ \n #}\nput # }\n${write} }`,
		])
			expect(explainCommand(input).structure.containsWrite).toBe("unknown");
		// Not in command position, so still a confident `false`.
		for (const input of [
			"/ip/address/print where comment=x",
			"/ip/address/print detail where comment",
			":put set",
			":local add 1",
			"# /ip/address/add address=192.0.2.1/24",
			':put "please set it"',
			":put 1 }\n/system/identity/set name=x",
		])
			expect([input, explainCommand(input).structure.containsWrite]).toEqual([
				input,
				false,
			]);
	});

	test("a `;` in a bracket changes neither the path nor the span (#700)", () => {
		for (const [open, close, start] of [
			["[", "]", 5],
			['"$[', ']"', 6],
		] as const)
			for (const body of [
				"/ip/address/print",
				"/ip/address/print;",
				"/ip/address/print ;",
				"; /ip/address/print",
			]) {
				const input = `:put ${open}${body}${close}`;
				const data = explainCommand(input);
				expect(data.diagnostics).toEqual([]);
				expect(
					data.structure.subcommands.map((s) => [s.resolution, s.span]),
				).toEqual([
					["resolved", { start, end: input.length - close.length + 1 }],
				]);
			}
	});

	test("an unknown command before a `;` still warns (#700)", () => {
		for (const input of [":put [nosuchcmd;]", ':put "$[nosuchcmd;]"'])
			expect(explainCommand(input).diagnostics.map((d) => d.message)).toEqual([
				"bare-word head is not a known verb",
			]);
	});

	test("a padded continuation is no argument of the command it joins (#695)", () => {
		// CHR lowers it to `/ip/address/add address=…;interface=ether1`.
		const read = explainCommand(
			"/ip/address/add \\ \n# note\naddress=192.0.2.1/24 interface=ether1",
		).structure.statements;
		expect(read).toHaveLength(1);
		expect(read[0]?.arguments).toMatchObject({
			read: true,
			positional: [],
			tokens: [{ name: "address" }, { name: "interface" }],
		});
	});

	test("a string escape in a comment of `$(…)` code is not a defect (#695)", () => {
		expect(
			explainCommand(':put "$([\n# "\\q" \\z\n:len 1])"').diagnostics,
		).toEqual([]);
	});
});

describe("explain substitution work (#696, #702)", () => {
	// Characters handed to the comment mask, which is one forward read of each.
	// A call count alone would miss a re-mask of everything behind the bracket.
	const maskedBytes = (input: string): number => {
		const mask = spyOn(scopeBrace, "maskDocument");
		const read = spyOn(scopeBrace, "scanSubstitution");
		try {
			expect(explainCommand(input).structure.statements.length).toBeGreaterThan(
				0,
			);
			return (
				mask.mock.calls.reduce((sum, [text]) => sum + text.length, 0) +
				read.mock.results.reduce(
					(sum, result) =>
						sum + (result.value as { source: string }).source.length,
					0,
				)
			);
		} finally {
			mask.mockRestore();
			read.mockRestore();
		}
	};

	test("sequential `$[…]` in one string read in linear work (#696)", () => {
		for (const group of ["$[a]", "$[/ip/address/print]", "$([a])"]) {
			const input = (n: number) => `:put "${group.repeat(n)}"`;
			const [small, large] = [500, 4_000].map((n) => maskedBytes(input(n)));
			// Eight times the input, so eight times the work. Quadratic is 64.
			expect((large as number) / (small as number)).toBeLessThan(12);
		}
	});

	test("8,000 sequential `$[…]` finish without a quadratic wait (#696)", () => {
		// Quadratic work took over 30 s here; the bound is generous on purpose.
		const input = `:put "${"$[a]".repeat(8_000)}"`;
		const started = performance.now();
		const data = explainCommand(input);
		expect(performance.now() - started).toBeLessThan(5_000);
		expect(data.structure.subcommands).toHaveLength(8_000);
	});

	test("the whole-bracket check reads no nested scope body (#702)", () => {
		// It decides from the statement's lead, so a budget far below the 64 KiB
		// body proves the body is never read, whatever the nesting.
		const whole = (text: string, budget: number) => {
			let reads = 0;
			const watched = new Proxy(
				{ length: text.length },
				{
					get(target, key) {
						if (key === "length") return target.length;
						if (key === "slice")
							return (start?: number, end?: number) => {
								reads += (end ?? text.length) - (start ?? 0);
								if (reads > budget) throw new Error("read the scope body");
								return text.slice(start, end);
							};
						if (typeof key === "string" && /^\d+$/.test(key)) {
							if (++reads > budget) throw new Error("read the scope body");
							return text[Number(key)];
						}
						throw new Error(`Unmeasured string operation: ${String(key)}`);
					},
				},
			) as unknown as string;
			return pathresolve.isWholeBracket(watched);
		};
		const body = ":put 1; ".repeat(8_192);
		expect(whole(`:if (true) do={${body}}`, 256)).toBe(false);
		expect(whole(`[nosuchcmd] ${body}`, 256)).toBe(false);
		expect(whole("[nosuchcmd]", 256)).toBe(true);
	});

	test("nested scopes add no mask work per level (#702)", () => {
		// Each scope owns a warned bracket, so each asks whether its statement is
		// that bracket alone, over text that holds every scope inside it.
		const nested = (depth: number) => {
			const shell = `${':if ([len "x"] > 0) do={ '.repeat(depth)}:put "`;
			const tail = `"${" }".repeat(depth)}`;
			return shell.padEnd(64 * 1024 - tail.length, "x") + tail;
		};
		expect(maskedBytes(nested(64))).toBeLessThan(maskedBytes(nested(4)) * 2);
	});
});
