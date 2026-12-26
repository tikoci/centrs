import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { populationScripts } from "../../scripts/corpus-db.ts";
import { cachePath, readPin, sha256File } from "../../scripts/corpus-fetch.ts";
import { resolveStatements } from "../../src/explain/pathresolve.ts";
import { type ExplainSpanRange, explainCommand } from "../../src/explain.ts";

const contains = (outer: ExplainSpanRange, inner: ExplainSpanRange): boolean =>
	outer.start <= inner.start && outer.end >= inner.end;

/** Independent interval oracle; production obtains ownership from traversal. */
function checkOwnership(input: string): void {
	const result = explainCommand(input, { tokens: true });
	const { statements, blocks, subcommands } = result.structure;
	const bytes = Buffer.from(input);
	const source = resolveStatements(input).statements;
	const ids = new Map(
		statements.map((statement, index) => [statement.id, index]),
	);
	expect(ids.size).toBe(statements.length);
	expect(result.structure.statementCount).toBe(statements.length);
	// Compare containment where the byte span agrees with the source text.
	const precise = new Set(
		statements
			.filter(
				(statement, index) =>
					bytes
						.subarray(statement.span.start, statement.span.end)
						.toString() === source[index]?.text,
			)
			.map((statement) => statement.id),
	);
	const ancestors = new Map<string, string[]>();
	for (const [index, statement] of statements.entries()) {
		expect(statement.id).toBe(`s${index}`);
		const parentAt =
			statement.parent === undefined ? undefined : ids.get(statement.parent);
		if (statement.parent !== undefined) {
			expect(parentAt).toBeDefined();
			expect(parentAt).toBeLessThan(index);
			const parent = statements[parentAt as number];
			expect(parent).toBeDefined();
			expect(contains((parent as typeof statement).span, statement.span)).toBe(
				true,
			);
		}
		const chain =
			statement.parent === undefined
				? []
				: [statement.parent, ...(ancestors.get(statement.parent) ?? [])];
		ancestors.set(statement.id, chain);
		if (statement.block !== undefined) {
			const block = blocks[statement.block];
			expect(block).toBeDefined();
			expect(chain).toContain(block?.owner ?? "");
		}
	}
	const stack: (typeof statements)[number][] = [];
	for (const statement of statements
		.filter((entry) => precise.has(entry.id))
		.sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end)) {
		while (
			stack.length > 0 &&
			!contains((stack.at(-1) as typeof statement).span, statement.span)
		)
			stack.pop();
		expect(ancestors.get(statement.id)?.find((id) => precise.has(id))).toBe(
			stack.at(-1)?.id,
		);
		stack.push(statement);
	}
	for (const subcommand of subcommands) {
		const ownerAt = ids.get(subcommand.owner);
		expect(ownerAt).toBeDefined();
		expect(
			contains(
				(statements[ownerAt as number] as (typeof statements)[number]).span,
				subcommand.span,
			),
		).toBe(true);
	}
	for (const block of blocks) {
		if (block.owner !== undefined) expect(ids.has(block.owner)).toBe(true);
	}
	expect(result.runtimeAcceptance).toBe("not-proven");
}

test("example 46: nested bodies link to their owning statements and published blocks", () => {
	const input =
		":if (true) do={ :foreach i in={1;2} do={ :put $i } } else={ :put 0 }; :put 3";
	const result = explainCommand(input);
	expect(
		result.structure.statements.map((statement) => [
			statement.id,
			statement.parent,
			statement.block,
		]),
	).toEqual([
		["s0", undefined, undefined],
		["s1", "s0", 0],
		["s2", "s1", 0],
		["s3", "s0", 1],
		["s4", undefined, undefined],
	]);
	expect(
		result.structure.blocks.map((block) => [block.name, block.owner]),
	).toEqual([
		["do", "s0"],
		["else", "s0"],
	]);
	checkOwnership(input);
});

test("on-error bodies and a following statement keep distinct ownership", () => {
	const input =
		':do { :put [/system/resource/get uptime] } on-error={ :put "error" }; :put 2';
	const { structure } = explainCommand(input);
	expect(structure.statements.map((s) => s.parent)).toEqual([
		undefined,
		"s0",
		"s0",
		undefined,
	]);
	expect(structure.blocks.map((b) => [b.name, b.owner])).toEqual([
		["command", "s0"],
		["on-error", "s0"],
	]);
	expect(structure.subcommands.map((s) => s.owner)).toEqual(["s1"]);
	checkOwnership(input);
});

test("nested brackets and substitutions in different bodies name their statement owner", () => {
	const input =
		":put [ :pick [/ip/address/find] 0 ]; :if (true) do={ :put [ :len [/ip/address/find] ] }; :put [/system/resource/get uptime]";
	expect(
		explainCommand(input).structure.subcommands.map((s) => s.owner),
	).toEqual(["s0", "s0", "s2", "s2", "s3"]);
	checkOwnership(input);
});

test("menu containers retain their existing published statements without invented owners", () => {
	const input = "/ip { address { print } }; :put 1";
	const { structure } = explainCommand(input);
	expect(structure.statements.map((s) => s.parent)).toEqual([
		undefined,
		undefined,
		undefined,
	]);
	expect(structure.blocks).toEqual([]);
	checkOwnership(input);
});

test("Unicode siblings have distinct byte spans and retain traversal ownership", () => {
	const input =
		':if (true) do={ :put "é"; :put [/system/resource/get uptime] }; :put 3';
	const { structure } = explainCommand(input);
	expect(structure.statements.map((s) => s.parent)).toEqual([
		undefined,
		"s0",
		"s0",
		undefined,
	]);
	expect(structure.statements[1]?.span).toEqual({ start: 16, end: 25 });
	expect(structure.statements[2]?.span).toEqual({ start: 27, end: 61 });
	expect(structure.statements.map((s) => s.block)).toEqual([
		undefined,
		0,
		0,
		undefined,
	]);
	expect(structure.subcommands.map((s) => s.owner)).toEqual(["s2"]);
	checkOwnership(input);
});

test("published block indexes survive Unicode before and inside multiple bodies", () => {
	const input =
		':put "é"; :if (true) do={ :put "α"; :if (true) do={ :put 1 } } else={ :put 2 }; :do { :put 3 }';
	const { structure } = explainCommand(input);
	expect(structure.statements.map((s) => s.block)).toEqual([
		undefined,
		undefined,
		0,
		0,
		0,
		1,
		undefined,
		2,
	]);
	expect(structure.blocks.map((b) => b.owner)).toEqual(["s1", "s1", "s6"]);
	checkOwnership(input);
});

test("block spans select the original body bytes after Unicode and BOM (#523)", () => {
	for (const [prefix, first, second] of [
		["", " :put 1 ", " :put 2 "],
		["", ' :put "é🚀" ', ""],
		[':put "é"; ', " :put 1 ", ' :put "α" '],
		[':put "🚀"; ', ' :put "🧑‍🚀" ', ' :put "é" '],
		["\uFEFF", ' :put "é🚀" ', ""],
		['\uFEFF:put "é🚀";\r\n', ' :put "α"\r\n', ' :put "🚀" '],
	] as const) {
		const input = `${prefix}:if (true) do={${first}} else={${second}}`;
		const result = explainCommand(input, { tokens: true });
		expect(result.verdict).toBe(prefix.startsWith("\uFEFF") ? "warn" : "pass");
		expect(result.structure.blocks).toHaveLength(2);
		const bytes = Buffer.from(input);
		const doStart = Buffer.byteLength(`${prefix}:if (true) do={`);
		const elseStart = Buffer.byteLength(
			`${prefix}:if (true) do={${first}} else={`,
		);
		for (const [index, body, start] of [
			[0, first, doStart],
			[1, second, elseStart],
		] as const) {
			const block = result.structure.blocks[index];
			expect(block?.span).toEqual({
				start,
				end: start + Buffer.byteLength(body),
			});
			expect(
				bytes.subarray(block?.span.start, block?.span.end).toString(),
			).toBe(body);
			expect(block?.owner).toBe(prefix.includes(":put") ? "s1" : "s0");
		}
		checkOwnership(input);
	}
});

test("navigation, uncertainty and string interpolation preserve bracket statement indexes", () => {
	for (const [input, owners] of [
		["/ip) address\n:put [/system/resource/get uptime]", ["s1"]],
		[
			"/terminal/cuu\n:put [/system/resource/get uptime]; /ip/address; :if (true) do={ :put [find] }",
			["s1", "s4"],
		],
		[
			'/ip/address; :put "$[:len [find]]"; :if (true) do={ :put "$[:len [find]]" }',
			["s1", "s1", "s3", "s3"],
		],
	] as const) {
		expect(
			explainCommand(input).structure.subcommands.map((s) => s.owner),
		).toEqual([...owners]);
		checkOwnership(input);
	}
});

test("example 47: stored script and callback bodies stay opaque in the statement tree", () => {
	for (const input of [
		"/system/script/add name=proof source={ :local x 1; :put $x }; :put 2",
		"/system/scheduler/add name=proof on-event={ :local x 1; :put $x }; :put 2",
		"/tool/netwatch/add host=192.0.2.1 down-script={ :local x 1; :put $x }; :put 2",
	]) {
		const { structure } = explainCommand(input);
		expect(structure.statements.map((s) => s.id)).toEqual(["s0", "s1"]);
		expect(structure.statements.map((s) => s.parent)).toEqual([
			undefined,
			undefined,
		]);
		expect(structure.blocks).toEqual([]);
		checkOwnership(input);
	}
});

function inputsIn(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(inputsIn);
	if (value === null || typeof value !== "object") return [];
	const object = value as Record<string, unknown>;
	return [
		...(typeof object["input"] === "string" ? [object["input"]] : []),
		...Object.values(object).flatMap(inputsIn),
	];
}

test("source ownership agrees with interval containment over segmentation and scope fixtures", () => {
	for (const name of ["segments", "pathresolve", "blocks"]) {
		const fixture = JSON.parse(
			readFileSync(
				new URL(`../fixtures/explain/${name}.json`, import.meta.url),
				"utf8",
			),
		);
		for (const input of inputsIn(fixture)) checkOwnership(input);
	}
});

// The corpus CI job fetches the exact pinned DB and enables this test. The
// ordinary unit tier needs no download; absence is explicit in its skip report.
test.skipIf(process.env["CENTRS_CHECK_CORPUS"] !== "1")(
	"source ownership agrees with interval containment over the pinned study population",
	() => {
		const pin = readPin();
		const path = cachePath(pin);
		expect(sha256File(path)).toBe(pin.sha256);
		const db = new Database(path, { readonly: true });
		try {
			const rows = populationScripts(db);
			expect(rows.length).toBe(pin.scripts);
			for (const row of rows) checkOwnership(row.text);
			console.log(
				`#497 ownership contract: ${rows.length} study inputs; snapshot ${pin.sha256.slice(0, 12)}`,
			);
		} finally {
			db.close();
		}
	},
	120_000,
);

// #572: a bracketed subcommand the verb reader cannot place gets the warning
// its top-level form gets, spanned on the substitution, never an error.
test.each([
	[
		":local varID [nosuchcmd where name=x]",
		"explain/canonicalizer/unresolved-statement",
		{ start: 13, end: 37 },
	],
	[
		":put [nosuchcmd]",
		"explain/canonicalizer/unresolved-statement",
		{ start: 5, end: 16 },
	],
	[
		":put [/ip/address/nosuchverb]",
		"explain/canonicalizer/ambiguous-statement",
		{ start: 5, end: 29 },
	],
	[
		":put [/ip/$menu/nosuchcmd]",
		"explain/canonicalizer/unresolved-statement",
		{ start: 5, end: 26 },
	],
	[
		':put "$[nosuchcmd]"',
		"explain/canonicalizer/unresolved-statement",
		{ start: 6, end: 18 },
	],
])(
	"a bracketed abstention warns like its statement: %s",
	(input, code, span) => {
		const result = explainCommand(input);
		expect(result.verdict).toBe("warn");
		expect(
			result.diagnostics.map((d) => ({
				code: d.code,
				severity: d.severity,
				span: d.span,
			})),
		).toEqual([{ code, severity: "warning", span }]);
	},
);

test("a bracket under a variable path warns on itself and its child (#572)", () => {
	// Q3 refuses the outer bracket (variable path segment) and so loses the
	// inner one's menu context; both are commands, so both abstain out loud.
	const result = explainCommand(":put [/interface/$type/get [nosuchcmd]]");
	expect(result.verdict).toBe("warn");
	expect(result.diagnostics.map((d) => [d.code, d.span])).toEqual([
		["explain/canonicalizer/unresolved-statement", { start: 5, end: 39 }],
		["explain/canonicalizer/unresolved-statement", { start: 27, end: 38 }],
	]);
});

test("an escaped `\\$[` in a string is text, not a substitution (#572)", () => {
	const result = explainCommand(':put "\\$[nosuchcmd]"');
	expect(result.structure.subcommands).toEqual([]);
	expect(result.verdict).toBe("pass");
});

test("an escaped backslash before `$[` leaves the substitution active (#572)", () => {
	// RouterOS reads `\\$[` as an escaped backslash, then an active `$[`. A
	// scanner that only checks the character before `$` would miss this.
	const result = explainCommand(':put "\\\\$[nosuchcmd]"');
	expect(result.structure.subcommands).toHaveLength(1);
	expect(result.verdict).toBe("warn");
	expect(result.diagnostics.map((d) => [d.code, d.span])).toEqual([
		["explain/canonicalizer/unresolved-statement", { start: 8, end: 20 }],
	]);
});

test("a bracket with no command head stays silent (#572)", () => {
	// `[$f]`, `[$f arg=1]` and `[(…)]` have no command head for the reader:
	// a call and an expression. Device evidence covers `[$f]` only, inside a
	// selector (corrected-anchors rows `trailing-selector*`).
	for (const input of [":put [$f]", ":put [$f arg=1]", ":put [($a . $b)]"]) {
		const result = explainCommand(input);
		expect(result.structure.subcommands[0]?.resolution).toBe("unknown");
		expect(result.verdict).toBe("pass");
	}
});

test("a leading comment line in a bracket body is not its command head (#680)", () => {
	// `$[…]` keeps its raw body for display; the verb reader reads the masked
	// one, as `[…]` always did.
	for (const input of [
		':put [\n# note\n:len "a"]',
		':put "$[\n# note\n:len "a"]"',
	]) {
		const result = explainCommand(input);
		expect(result.verdict).toBe("pass");
		expect(result.diagnostics).toEqual([]);
	}
	const unknown = explainCommand(':put "$[\n# note\nnosuchcmd]"');
	expect(unknown.diagnostics.map((d) => [d.code, d.span])).toEqual([
		["explain/canonicalizer/unresolved-statement", { start: 6, end: 26 }],
	]);
});

test("a leading comment line does not hide an absolute bracket head (#680)", () => {
	// After lost context, an absolute head still resolves; the comment masks to
	// whitespace and must not make `/system/…` read as relative.
	for (const input of [
		'/ip/$menu/print; :put "$[\n# note\n/system/resource/get uptime]"',
		"/ip/$menu/print; :put [\n# note\n/system/resource/get uptime]",
	]) {
		const result = explainCommand(input);
		expect(
			result.diagnostics.map((d) => [d.code, d.severity, d.span?.start]),
		).toEqual([
			["explain/canonicalizer/unresolved-statement", "warning", 0],
			["explain/canonicalizer/context-lost", "info", 17],
		]);
	}
});

test.each([
	["LF", "\n"],
	["CRLF", "\r\n"],
])(
	"a line continuation right after `[` is not a command head (%s, #680)",
	(_, eol) => {
		const call = explainCommand(
			`:global f do={ :put $a }; :put [\\${eol}$f a=1]`,
		);
		expect(call.verdict).toBe("pass");
		expect(call.diagnostics).toEqual([]);
		// A real command after the continuation still reads as one.
		const command = explainCommand(`:put [\\${eol}/ip/address/nosuchverb]`);
		expect(command.diagnostics.map((d) => [d.code, d.span])).toEqual([
			[
				"explain/canonicalizer/ambiguous-statement",
				{ start: 5, end: 30 + eol.length },
			],
		]);
	},
);

test("a statement that is only a bracket warns once, with the bracket's reason (#680)", () => {
	const whole = explainCommand("[nosuchcmd]");
	expect(whole.diagnostics.map((d) => [d.span, d.message])).toEqual([
		[{ start: 0, end: 11 }, "bare-word head is not a known verb"],
	]);
	// Distinct heads keep both warnings.
	const two = explainCommand("bad [other]");
	expect(two.diagnostics.map((d) => d.span)).toEqual([
		{ start: 0, end: 11 },
		{ start: 4, end: 11 },
	]);
});

test.each([
	["LF", "\n"],
	["CRLF", "\r\n"],
])(
	"a continuation after a leading comment in `$[…]` is not a command head (%s, #680)",
	(_, eol) => {
		// The bare `[…]` form already passed; trimming must use the masked body
		// so the interpolated form agrees. 7.25.2 `:parse` lowers `/len` here.
		const result = explainCommand(
			`:put "$[${eol}# note${eol}\\${eol}:len "a"]"`,
		);
		expect(result.verdict).toBe("pass");
		expect(result.diagnostics).toEqual([]);
		expect(result.structure.subcommands[0]?.resolution).toBe("resolved");
	},
);

test("a commented variable-path `$[…]` does not hand its child a menu (#680)", () => {
	// The child `[find]` must abstain as in the bare form, not resolve at root.
	for (const input of [
		':put "$[\n# note\n/ip/$menu/get [find]]"',
		":put [/ip/$menu/get [find]]",
	]) {
		const result = explainCommand(input);
		const child = result.structure.subcommands[1];
		expect(child?.resolution).toBe("unknown");
		expect(child?.contextCertain).toBe(false);
	}
});

test("write analysis reads the same masked `$[…]` body (#680)", () => {
	for (const input of [
		':put "$[\n# note\n/ip/address/remove [find]]"',
		":put [/ip/address/remove [find]]",
	])
		expect(explainCommand(input).structure.containsWrite).toBe(true);
});

test("a parenthesized expression keeps its own warning on a non-ASCII line (#680)", () => {
	for (const input of ['( "é" . [bad] )', '( "e" . [bad] )']) {
		const messages = explainCommand(input)
			.diagnostics.filter((d) => d.severity === "warning")
			.map((d) => d.message);
		expect(messages).toEqual([
			"dynamic or substitution-headed statement",
			"bare-word head is not a known verb",
		]);
	}
	// A whole-bracket statement still warns once, BOM-free or not.
	expect(
		explainCommand('"é"\n[nosuchcmd]').diagnostics.map((d) => d.message),
	).not.toContain("dynamic or substitution-headed statement");
});

test("a `$[` in a comment inside `$(…)` code is not a substitution (#680)", () => {
	// CHR 7.25.3 `:parse` lowers only the `put` commands and `len`.
	for (const input of [
		':put "$([\n# $[bad]\n:len "a"])"',
		':put "$([:put "$([\n# $[bad]\n:len "a"])"])"',
	]) {
		const result = explainCommand(input);
		expect(result.verdict).toBe("pass");
		expect(result.diagnostics).toEqual([]);
	}
});

test("a string `$(…)` does not silence the brackets around it (#695)", () => {
	// #680 recorded these without warning, because a comment in `$(…)` could
	// misplace a string boundary. The scan reads those comments now.
	for (const [input, span] of [
		[':put "$(1) $[nosuchcmd]"', { start: 11, end: 23 }],
		[':put "$[nosuchcmd] $(1)"', { start: 6, end: 18 }],
		[':put "$(1)"\n:put [nosuchcmd]', { start: 17, end: 28 }],
		[':put [nosuchcmd]\n:put "$(1)"', { start: 5, end: 16 }],
		[':put "$([nosuchcmd])"', { start: 8, end: 19 }],
	] as const)
		expect(
			explainCommand(input).diagnostics.map((d) => [d.message, d.span]),
		).toEqual([["bare-word head is not a known verb", span]]);
});

test("a comment the quote scanner misreads in `$(…)` exposes no bracket warning (#680)", () => {
	// CHR 7.25.3 `:parse` lowers only `put` and `len`. The scanner ends the
	// string at the comment's `])"`, so `[bad]` looks like a bare bracket.
	const result = explainCommand(':put "$([\n# ])" [bad] "\n:len 1])"');
	expect(result.verdict).toBe("pass");
	expect(result.diagnostics).toEqual([]);
	// The same, with the group in a body the bracket scan skips: a literal
	// with no bracket in view, or a scope in a bracket. CHR 7.25.3 lowers only
	// `(+ 1 2)`, and only `do`, `put` and `len`.
	for (const input of [
		':put { "$(1 + \\\n# )" }; :put [bad]; :put { "\n2)" }',
		':put [:do { :put "$([\n# ])" }; [bad]; :do { :put "\n:len 1])" }]',
	]) {
		const skipped = explainCommand(input);
		expect(skipped.verdict).toBe("pass");
		expect(skipped.diagnostics).toEqual([]);
	}
});

test("a substitution inside `$(…)` reads as it does outside one (#695)", () => {
	// #680 recorded these without a warning. The group's comments are read now,
	// so a reading there is as good as the bare bracket's.
	const messages = (input: string) =>
		explainCommand(input).diagnostics.map((d) => d.message);
	const nested = ':put "$(:put "$[/ip/$menu/get [nosuchcmd]]")"';
	expect(explainCommand(nested).structure.subcommands).toHaveLength(2);
	expect(messages(nested)).toEqual([
		"variable path segment",
		"context lost to an earlier unreadable statement",
	]);
	expect(messages(':put "$[/ip/$menu/get [nosuchcmd]]"')).toEqual(
		messages(nested),
	);
	expect(
		explainCommand(':put "$(:put "$[/ip/address/remove [find]]")"').structure
			.containsWrite,
	).toBe(true);
});

test("sequential `$(…)` groups in one string scan in linear time (#680)", () => {
	// Each group used to re-mask the rest of the string: 20,000 groups is
	// seconds of work when that is quadratic and milliseconds when it is not.
	const started = performance.now();
	explainCommand(`:put "${"$(1)".repeat(20_000)}"`);
	expect(performance.now() - started).toBeLessThan(2_000);
});

test("a `]` in a trailing continuation comment does not make a statement one bracket (#680)", () => {
	// `arg=1` is outside `[bad]`, so the statement keeps its own warning.
	for (const input of ["[bad] arg=1 \\\n# ]", "[bad] arg=1 \\\n# note"])
		expect(explainCommand(input).diagnostics.map((d) => d.message)).toEqual([
			"dynamic or substitution-headed statement",
			"bare-word head is not a known verb",
		]);
	// A lone bracket with only a dangling continuation after it still warns
	// once, also at the end of input, where the splitter trims the newline.
	for (const input of [
		"[nosuchcmd] \\\n# ]",
		"[nosuchcmd] \\\n",
		"[nosuchcmd] \\\r\n",
	])
		expect(explainCommand(input).diagnostics.map((d) => d.message)).toEqual([
			"bare-word head is not a known verb",
		]);
});

test("comment text in `$(…)` cannot hide a write or forge a substitution (#680)", () => {
	// CHR 7.25.3 `:parse` lowers `/ip/address/remove` and `/ip/address/find`
	// here: the `"` lines are comments, not string boundaries.
	const hidden = explainCommand(
		':put "$([\n# "\n:len "$[/ip/address/remove [find]]"\n# "\n])"',
	);
	// The `[…]` group, the `$[…]` in its string, and the `[find]` in that.
	expect(hidden.structure.subcommands).toHaveLength(3);
	expect(hidden.structure.containsWrite).toBe(true);
	// CHR parses these as `:len 1`, a netwatch `down=` script and `(+ 1 2)`:
	// each `)` or `$[bad]` is on a comment line. None warns.
	for (const input of [
		':put "$([\n# ]) $[bad]\n:len 1])"',
		`:put "$([/tool/netwatch/add host=127.0.0.1 down={\n # }]) $[bad]\n${" ".repeat(260)}:beep }])"`,
		':put "$(1 + \\ \n# ) $[bad]\n2)"',
	]) {
		const codes = explainCommand(input).diagnostics.map((d) => d.code);
		expect(codes).not.toContain("explain/canonicalizer/unresolved-statement");
	}
});

test("commented `$(…)` groups in one string still scan in linear time (#680)", () => {
	const started = performance.now();
	explainCommand(`:put "${"$([\n# x\n:len 1])".repeat(20_000)}"`);
	expect(performance.now() - started).toBeLessThan(2_000);
});

test.each([
	["space, LF", " \n"],
	["tab, LF", "\t\n"],
	["space, CRLF", " \r\n"],
])(
	"a padded continuation right after `[` is not a command head (%s, #680)",
	(_, tail) => {
		// CHR 7.25.3 `:parse` lowers each to `/len value=x`.
		const result = explainCommand(`:put [\\${tail}:len "x"]`);
		expect(result.verdict).toBe("pass");
		expect(result.diagnostics).toEqual([]);
	},
);

test("a leading continuation does not stop a statement being one bracket (#680)", () => {
	expect(
		explainCommand("\\\n[bad]").diagnostics.map((d) => [d.message, d.span]),
	).toEqual([["bare-word head is not a known verb", { start: 2, end: 7 }]]);
});

test.each([
	["space", " "],
	["tab", "\t"],
	["lone CR", "\r"],
])(
	"escaped whitespace before a bracket command is not its head (%s, #680)",
	(_, ws) => {
		// CHR 7.25.3 `:parse` lowers each to `len`. A `#` after the escape
		// still opens a comment, since that is where the command starts.
		for (const input of [
			`:put [\\${ws}:len "a"]`,
			`:put "$[\\${ws}:len "a"]"`,
			`:put [\\${ws}# note\n:len 1]`,
			`:put "$[\\${ws}# note\n:len 1]"`,
		]) {
			const result = explainCommand(input);
			expect(result.verdict).toBe("pass");
			expect(result.diagnostics).toEqual([]);
		}
	},
);

test("bare root navigation `[/]` has no command head (#680)", () => {
	// CHR 7.25.3 `:parse` lowers each body to `(evl /)`: escaped trailing
	// whitespace and a separator-only body add no command.
	for (const input of [
		":put [/]",
		":put [/ \\\n]",
		":put [/ \\ ]",
		":put [;]",
		':put "$[;]"',
	])
		expect(explainCommand(input).diagnostics).toEqual([]);
	// A trailing continuation does not make a known menu ambiguous.
	expect(explainCommand(":put [/ip/address \\\n]").diagnostics).toEqual([]);
	// Anything after the `/` is still read.
	expect(explainCommand(":put [/ $x]").verdict).toBe("warn");
});

test("bracket warnings and subcommands identify the same UTF-8 bytes (#693)", () => {
	for (const input of [
		':put ("é" . [bad1] . [bad2])',
		"\uFEFF:put ([bad1] . [bad2])",
		':if (true) do={ :put ("🚀" . [bad1] . [bad2]) }',
	]) {
		const bytes = Buffer.from(input);
		const slice = ({ start, end }: { start: number; end: number }) =>
			bytes.subarray(start, end).toString();
		const result = explainCommand(input);
		expect(result.structure.subcommands.map((s) => slice(s.span))).toEqual([
			"[bad1]",
			"[bad2]",
		]);
		expect(
			result.diagnostics
				.filter((d) => d.message === "bare-word head is not a known verb")
				.map((d) => slice(d.span)),
		).toEqual(["[bad1]", "[bad2]"]);
	}
});
