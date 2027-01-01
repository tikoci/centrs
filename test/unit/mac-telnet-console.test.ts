import { describe, expect, test } from "bun:test";
import { sentWriteWarnings } from "../../src/core/fanout.ts";
import { parseRouterOsPosition } from "../../src/core/routeros-errors.ts";
import { CentrsError } from "../../src/errors.ts";
import { parseMac } from "../../src/protocols/mac-telnet.ts";
import {
	classifyParseResult,
	emulateScreen,
	extractCommandOutput,
	isParseRejection,
	MacTelnetConsole,
	ROUTEROS_PROMPT_RE,
} from "../../src/protocols/mac-telnet-console.ts";

import contextMatrixSlice from "../fixtures/explain/context-matrix.slice.json" with {
	type: "json",
};
import echoCaptures from "../fixtures/mac-telnet-console-echo.json" with {
	type: "json",
};
import fixtureSource from "../fixtures/parse-oracle.json" with { type: "json" };

type FixtureEntry = {
	caption: string;
	input: string;
	raw: string;
	expectedContains: string;
	expectedAlsoContains?: string;
	mustHavePosition?: boolean;
	verdict: string;
	/** Set when `raw` is a verbatim `parseil_results.il_text` corpus fragment. */
	corpusScript?: string;
	corpusVersions?: string;
};

/**
 * Fixtures are REAL console responses captured from stock CHR over
 * mac-telnet (lab probes from PR #15, a9f1cbf, on 7.23.1 — history), plus the
 * 7.23.3 parse-oracle sweep (lab research capture for GH#230, PR #261 —
 * history). `P` is the
 * prompt; `TAIL` reproduces RouterOS's trailing prompt redraw (4×CR, prompt,
 * space padding, CR, prompt) so the extractor is pinned against the device's
 * actual line discipline.
 */
const P = "[mt@CHR] > ";
const TAIL = `\r\r\r\r${P}${" ".repeat(61)}\r${P}`;

/** Build a captured response: `<echo>` then output lines, then the prompt redraw. */
function response(command: string, outputLines: string[]): string {
	const echo = `${command}\r${P}${command}\r\n`;
	const out = outputLines.map((line) => `\r${line}\r\n`).join("");
	return `${echo}${out}${TAIL}`;
}

describe("ROUTEROS_PROMPT_RE", () => {
	test("matches a root prompt", () => {
		expect(ROUTEROS_PROMPT_RE.test("[mt@CHR] >")).toBe(true);
		expect(ROUTEROS_PROMPT_RE.test("[admin@MikroTik] > ")).toBe(true);
	});

	test("matches a submenu prompt", () => {
		expect(ROUTEROS_PROMPT_RE.test("[mt@CHR] /ip/address>")).toBe(true);
	});

	test("does not match an echoed command line", () => {
		expect(ROUTEROS_PROMPT_RE.test("[mt@CHR] > /system/identity/print")).toBe(
			false,
		);
	});

	test("does not match the license prompt", () => {
		expect(
			ROUTEROS_PROMPT_RE.test(
				"Do you want to see the software license? [Y/n]: ",
			),
		).toBe(false);
	});
});

describe("emulateScreen", () => {
	test("collapses a CR-redrawn padded prompt into one line", () => {
		// The exact trailing redraw RouterOS sends.
		const lines = emulateScreen(TAIL).filter((l) => l.length > 0);
		expect(lines).toEqual(["[mt@CHR] >"]);
	});

	test("CR overwrites from column 0", () => {
		expect(emulateScreen("hello\rHELLO")).toEqual(["HELLO"]);
		expect(emulateScreen("hello world\rHELLO")).toEqual(["HELLO world"]);
	});

	test("strips the login ANSI size probe", () => {
		const probe = "\r\u001b[9999B\r\u001b[9999B\u001bZ  \u001b[6n";
		expect(emulateScreen(probe).join("")).toBe("");
	});

	test("keeps printable text across CRLF rows", () => {
		expect(emulateScreen("a\r\nb\r\nc")).toEqual(["a", "b", "c"]);
	});
});

describe("extractCommandOutput — real CHR 7.23.1 captures", () => {
	test("single-line output (/system/identity/print)", () => {
		const raw = response("/system/identity/print", ["  name: CHR"]);
		expect(extractCommandOutput(raw)).toBe("  name: CHR");
	});

	test(":put [:parse valid] → parsed (evl …) form", () => {
		const cmd =
			':put [:parse "/ip/address/add address=10.9.9.9/32 interface=ether1"]';
		const raw = response(cmd, [
			"(evl /ip/address/addaddress=10.9.9.9;32;interface=ether1)",
		]);
		expect(extractCommandOutput(raw)).toBe(
			"(evl /ip/address/addaddress=10.9.9.9;32;interface=ether1)",
		);
	});

	test(":put [:parse unknown-arg] → bad parameter in the parsed form", () => {
		const cmd = ':put [:parse "/ip/address/add no-such-arg=x"]';
		const raw = response(cmd, [
			"(evl bad parameter no-such-arg (line 1 column 28) /ip/address/add)",
		]);
		expect(extractCommandOutput(raw)).toContain("bad parameter no-such-arg");
	});

	test("a wrapped echo (command longer than a line) does not leak into output", () => {
		// The device wrapped the echoed command across two lines, then a successful
		// write returned straight to the prompt (no output).
		const cmd = "/ip/address/add address=10.9.9.9/32 interface=ether1";
		const split = 14;
		const part1 = cmd.slice(0, split);
		const part2 = cmd.slice(split);
		const raw = `${P}${part1}\r\n${part2}\r\n${TAIL}`;
		// The echo ends at CRLF + CR, so the wrap's bare CRLF stays inside it,
		// with or without the command (#575).
		expect(extractCommandOutput(raw)).toBe("");
		expect(extractCommandOutput(raw, cmd)).toBe("");
	});

	test("successful write produces empty output", () => {
		// A successful add prints nothing — straight back to the prompt.
		const raw = `/ip/address/add address=10.9.9.7/32 interface=ether1\r${P}/ip/address/add address=10.9.9.7/32 interface=ether1\r\n${TAIL}`;
		expect(extractCommandOutput(raw)).toBe("");
	});

	test("write with a bad parameter surfaces the console error string", () => {
		const cmd =
			"/ip/address/add address=10.9.9.6/32 interface=ether1 no-such-arg=x";
		const raw = response(cmd, ["bad parameter no-such-arg (line 1 column 65)"]);
		expect(extractCommandOutput(raw)).toBe(
			"bad parameter no-such-arg (line 1 column 65)",
		);
	});

	test("multi-row print output is preserved line by line", () => {
		const raw = response("/ip/address/print", [
			"Flags: D - DYNAMIC",
			"Columns: ADDRESS, NETWORK, INTERFACE, VRF",
			"#   ADDRESS       NETWORK   INTERFACE  VRF ",
			"0 D 10.0.2.15/24  10.0.2.0  ether1     main",
			"1   10.9.9.7/32   10.9.9.7  ether1     main",
		]);
		expect(extractCommandOutput(raw).split("\n")).toEqual([
			"Flags: D - DYNAMIC",
			"Columns: ADDRESS, NETWORK, INTERFACE, VRF",
			"#   ADDRESS       NETWORK   INTERFACE  VRF",
			"0 D 10.0.2.15/24  10.0.2.0  ether1     main",
			"1   10.9.9.7/32   10.9.9.7  ether1     main",
		]);
	});
});

describe("classifyParseResult surfaces error.position (JG-16; GH#230)", () => {
	test("unknown-attribute carries the console byte offset", () => {
		try {
			classifyParseResult(
				"bad parameter address (line 1 column 35)",
				"/ip/address/add comment=x",
			);
			throw new Error("expected classifyParseResult to throw");
		} catch (error) {
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe("validation/unknown-attribute");
			expect((error as CentrsError).position).toEqual({ line: 1, column: 35 });
		}
	});

	test("syntax error carries the console byte offset", () => {
		try {
			classifyParseResult("syntax error (line 1 column 9)", "/ip/ address");
			throw new Error("expected classifyParseResult to throw");
		} catch (error) {
			expect((error as CentrsError).code).toBe("validation/syntax");
			expect((error as CentrsError).position).toEqual({ line: 1, column: 9 });
		}
	});

	test("a rejection with no diagnostic wrapper is not treated as syntax", () => {
		// Before the GH#230 blocker fix this bare string was (incorrectly)
		// classified as validation/syntax. Real diagnostics are wrapped:
		//   (<%% bad command name ...) or ... (line N column M)
		// A bare failure to resolve a token during execution (no diagnostic
		// wrapper) must not be misclassified by the :parse gate — it belongs
		// to RouterOS execution errors, not parse validation.
		expect(() =>
			classifyParseResult("bad command name", "bogus"),
		).not.toThrow();
	});

	test("GH#230: (evl bad parameter …) inside the parsed value is still unknown-attribute", () => {
		// Grounded sweep (CHR 7.23.3): a bad parameter is reported *inside* the
		// `(evl …)` return value, not as a thrown error.
		try {
			classifyParseResult(
				"(evl bad parameter bogus-attr (line 1 column 29) /ip/address/print)",
				"/ip address print bogus-attr=1",
			);
			throw new Error("expected classifyParseResult to throw");
		} catch (error) {
			expect((error as CentrsError).code).toBe("validation/unknown-attribute");
			expect((error as CentrsError).position).toEqual({ line: 1, column: 29 });
			expect(
				((error as CentrsError).context as Record<string, unknown>)[
					"parameter"
				],
			).toBe("bogus-attr");
		}
	});

	test("GH#230: (<%% bad command name …) inside the return is a rejection", () => {
		try {
			classifyParseResult(
				"(<%% bad command name poe (line 1 column 21) poe;monitor)",
				"/interface ethernet poe monitor",
			);
			throw new Error("expected classifyParseResult to throw");
		} catch (error) {
			// GH#361: a published menu behind a hardware gate (PoE) is named as
			// such, not reported as a syntax fault.
			expect((error as CentrsError).code).toBe("validation/menu-unavailable");
			expect((error as CentrsError).position).toEqual({ line: 1, column: 21 });
		}
	});

	test("GH#230: bare (evl /canonical/path) is accepted (no throw)", () => {
		// Canonicalization too: abbreviated `addr` expands to `address` in the return.
		expect(() =>
			classifyParseResult("(evl /ip/address/print)", "/ip addr print"),
		).not.toThrow();
		expect(() =>
			classifyParseResult("(evl /interface/ethernet/print)", "/int eth print"),
		).not.toThrow();
	});

	test("validationSource records the actual via (REST / native-api in GH#230)", () => {
		try {
			classifyParseResult(
				"(evl bad parameter no-such-arg (line 1 column 28) /ip/address/add)",
				"/ip/address/add no-such-arg=x",
				"rest-api",
			);
			throw new Error("expected classifyParseResult to throw");
		} catch (error) {
			expect(
				((error as CentrsError).context as Record<string, unknown>)[
					"validationSource"
				],
			).toBe(":put [:parse ...] over rest-api");
		}
	});

	test("GH#230: empty/whitespace means unknown (the '/' / stray-} reach limit — classify itself stays literal)", () => {
		// `:` + `:put [:parse \"}\"]` returned `\"/\"` on CHR 7.23.3 — i.e. `:parse` does
		// NOT reject stray braces by itself. That is a reach-limit, not a gate to
		// add here (GH#230 cautions not to oversell `:parse`). The *classifier* for
		// the issue is literal: an empty return is not a `bad parameter`/`bad command
		// name`/`syntax error`, so classifyResult correctly returns (no throw).
		expect(() => classifyParseResult("", "/ip address print")).not.toThrow();
	});
});

describe("parse-oracle.json (GH#230 frozen fixtures, CHR 7.23.3)", () => {
	const oracle = fixtureSource as unknown as {
		chr: string;
		provenance: string;
		canonicalAccepted: FixtureEntry[];
		badParameter: FixtureEntry[];
		badCommandName: FixtureEntry[];
		syntaxExpected: FixtureEntry[];
		positionFixtures: ReadonlyArray<{
			caption: string;
			raw: string;
			line: number;
			column: number;
		}>;
	};

	test("isParseRejection is classifyParseResult's verdict as a boolean (#498)", () => {
		// Probes and censuses read the boolean; the gate reads the throw. One
		// grammar, so they cannot disagree about any captured return.
		const rows = [
			...oracle.canonicalAccepted,
			...oracle.badParameter,
			...oracle.badCommandName,
			...oracle.syntaxExpected,
		];
		expect(rows.length).toBeGreaterThan(10);
		for (const row of rows) {
			let threw = false;
			try {
				classifyParseResult(row.raw, row.input);
			} catch {
				threw = true;
			}
			expect(isParseRejection(row.raw)).toBe(threw);
		}
	});

	test("fixture shape carries the class vocabulary", () => {
		expect(oracle.chr).toMatch(/7\.23/);
		expect(Array.isArray(oracle.canonicalAccepted)).toBe(true);
		expect(Array.isArray(oracle.badParameter)).toBe(true);
		expect(Array.isArray(oracle.badCommandName)).toBe(true);
		expect(Array.isArray(oracle.syntaxExpected)).toBe(true);
	});

	test("each canonical-accepted raw is the frozen return and does not throw", () => {
		for (const row of oracle.canonicalAccepted) {
			expect(row.raw).toContain("(evl ");
			// The raw is the exact captured printed value; `expectedContains`
			// must be a true substring of it (catches misspelled fixtures).
			expect(row.raw).toContain(row.expectedContains);
			expect(() => classifyParseResult(row.raw, row.input)).not.toThrow();
		}
	});

	// GH#230 blocker: for script-shaped input RouterOS echoes the statement
	// body in the accepted return (corpus-verified), so a bare English word
	// like `expected` appearing in source text must NOT be treated as a reject.
	// This pins the false-positive class directly (firewall
	// connection-tracking `where expected`, variable names, log strings —
	// ~1.3% FP on the corpus before the fix).
	test("script-shaped `expected` in content does not throw (GH#230 FP)", () => {
		// Select on the captured return itself, not on caption prose — a caption
		// reworded to say "$Expected" must not silently drop a row from the guard.
		const rows = oracle.canonicalAccepted.filter(
			(r) => /expected/i.test(r.raw) && r.verdict === "accepted",
		);
		// Guard against a vacuous pass if the FP fixtures are ever removed.
		expect(rows.length).toBeGreaterThanOrEqual(3);
		for (const row of rows) {
			// The word is present but carries no `(line N column M)` position, so
			// it is body text, not a diagnostic.
			expect(row.raw).not.toMatch(/expected[^\n]*\(line \d+ column \d+\)/i);
			expect(() => classifyParseResult(row.raw, row.input)).not.toThrow();
		}
	});

	// Adversarial counterpart to the corpus rows. These `raw` values are
	// SYNTHETIC — the echo spelling frozen in parse-oracle.json
	// (`(evl /putmessage=…)`, `(evl /globalname=…;value=…)`, both verbatim from
	// corpus il_text) applied to a body that embeds a COMPLETE diagnostic
	// literal. They stay out of the oracle fixture, which holds device captures
	// only. The point: an accepted return echoes the body, so the matcher must
	// key on POSITION — the `(evl `/`(<%%` wrapper, or line-start plus the
	// trailing offset — and never on the words alone.
	//
	// Not covered, deliberately: a body containing the literal `(<%% bad command
	// name` is indistinguishable from a real diagnostic in the returned text.
	// Rejecting it is the safe direction, and no corpus script does it.
	test.each([
		[':put "bad parameter test"', "(evl /putmessage=bad parameter test)"],
		[
			':put "expected token (line 1 column 2)"',
			"(evl /putmessage=expected token (line 1 column 2))",
		],
		[
			':put "syntax error (line 1 column 9)"',
			"(evl /putmessage=syntax error (line 1 column 9))",
		],
		[
			':global msg "bad parameter address (line 1 column 35)"',
			"(evl /globalname=$msg;value=bad parameter address (line 1 column 35))",
		],
	])(
		"accepted content that mimics a diagnostic is not a verdict: %s",
		(cli, raw) => {
			expect(() => classifyParseResult(raw, cli, "rest")).not.toThrow();
		},
	);

	// The counterpart: RouterOS's three real `expected …` diagnostic spellings
	// must still be caught. These are what justify keeping `expected` in the
	// matcher at all, so freezing them is what makes the narrowing safe.
	test.each(oracle.syntaxExpected)("$caption", (row) => {
		expect(row.raw).toContain(row.expectedContains);
		try {
			classifyParseResult(row.raw, row.input);
			throw new Error(`expected classifyParseResult to throw: ${row.caption}`);
		} catch (e) {
			const err = e as CentrsError;
			expect(err.code).toBe("validation/syntax");
			if (row.mustHavePosition) {
				expect(err.position).toBeDefined();
				expect(typeof err.position?.column).toBe("number");
			}
		}
	});

	test("the three `expected …` diagnostic spellings are all frozen", () => {
		const spellings = new Set(
			oracle.syntaxExpected.map((r) => r.expectedContains),
		);
		expect(spellings).toEqual(
			new Set([
				"expected end of command",
				"expected command name",
				"expected input value",
			]),
		);
	});

	test.each(oracle.badParameter)("$caption", (row) => {
		expect(row.raw).toContain(row.expectedContains);
		if (row.expectedAlsoContains) {
			expect(row.raw).toContain(row.expectedAlsoContains);
		}
		try {
			classifyParseResult(row.raw, row.input);
			throw new Error(`expected classifyParseResult to throw: ${row.caption}`);
		} catch (e) {
			const err = e as CentrsError;
			expect(err.code).toBe("validation/unknown-attribute");
			if (row.mustHavePosition) {
				expect(err.position).toBeDefined();
				expect(typeof err.position?.column).toBe("number");
			}
		}
	});

	// GH#361: a bad command name RouterOS reports for a menu the device lacks is
	// named by the path catalog — hardware gates (`poe`, `lcd`, `partitions`,
	// `nochr` on `/system/license/output`) and a path no build has (`/zzz`).
	const BAD_COMMAND_CODES: Record<string, CentrsError["code"]> = {
		"/interface ethernet poe monitor": "validation/menu-unavailable",
		"/system license output": "validation/menu-unavailable",
		"/partitions print": "validation/menu-unavailable",
		"/lcd show": "validation/menu-unavailable",
		"/zzz qqq print": "validation/unknown-path",
	};

	test("each bad-command-name raw is rejected with a position", () => {
		for (const row of oracle.badCommandName) {
			expect(row.raw).toContain(row.expectedContains);
			try {
				classifyParseResult(row.raw, row.input);
				throw new Error(
					`expected classifyParseResult to throw: ${row.caption}`,
				);
			} catch (e) {
				expect((e as CentrsError).code).toBe(
					BAD_COMMAND_CODES[row.input] ?? "validation/syntax",
				);
				if (row.mustHavePosition) {
					expect((e as CentrsError).position).toBeDefined();
				}
			}
		}
	});

	test.each(oracle.syntaxExpected)("$caption", (row) => {
		expect(row.raw).toContain(row.expectedContains);
		// Genuine syntax diagnostics are line-anchored: `… (line N column M)`
		// (GH#230 blocker fix). The raw must carry that position.
		expect(row.raw).toMatch(/\(line \d+ column \d+\)/i);
		try {
			classifyParseResult(row.raw, row.input);
			throw new Error(`expected classifyParseResult to throw: ${row.caption}`);
		} catch (e) {
			const err = e as CentrsError;
			expect(err.code).toBe("validation/syntax");
			expect(err.position).toBeDefined();
		}
	});

	// #755: replies captured on CHR 7.20.8, 7.24.8, 7.25.3 and 7.26rc4, the same
	// over REST, native API, SSH and MAC-Telnet.
	test.each([
		["expected , (line 1 column 45)", 1, 45],
		["expected - (line 1 column 44)", 1, 44],
		["expected , (line 3 column 45)", 3, 45],
		["bad mode value x (line 1 column 50)", 1, 50],
		["expected values-to-hash value (line 1 column 65)", 1, 65],
		["missing closing brace (line 1 column 9)", 1, 9],
		["missing value for where (line 1 column 24)", 1, 24],
		["expected , (line 1 column 45)\r\n", 1, 45],
	])(
		"a whole reply that is a diagnostic is a rejection: %j",
		(raw, line, column) => {
			expect(isParseRejection(raw)).toBe(true);
			try {
				classifyParseResult(raw, "/x", "rest-api");
				throw new Error("expected classifyParseResult to throw");
			} catch (error) {
				expect((error as CentrsError).code).toBe("validation/syntax");
				expect((error as CentrsError).position).toEqual({ line, column });
			}
		},
	);

	// #755: an accepted return echoes strings with their line breaks, so a line
	// of one can be a complete diagnostic. Comments are not echoed.
	// cspell:ignore localdo
	test.each([
		["(evl /putmessage=expected , (line 1 column 45))"],
		["(evl /putmessage=first\nexpected value (line 1 column 45)\nlast)"],
		["(evl /putmessage=first\r\nexpected value (line 1 column 45)\r\nlast)"],
		["(evl /putmessage=first\nexpected , (line 1 column 45)\nlast)"],
		["(evl /putmessage=first\nmissing value (line 1 column 45)\nlast)"],
		["(evl /putmessage=first\nbad parameter foo (line 1 column 45)\nlast)"],
		["(evl /putmessage=\nexpected , (line 1 column 45)\n)"],
		[
			"(evl /localdo=;(evl / (evl /putmessage=\nsyntax error (line 1 column 45)\n));name=$f)",
		],
		["(evl /putmessage=a)"],
		["/"],
		["/ip/address/;(evl /ip/address/print);/ip/route/;(evl /ip/route/print)"],
	])("diagnostic text inside an accepted reply is not a verdict: %j", (raw) => {
		expect(isParseRejection(raw)).toBe(false);
		expect(() => classifyParseResult(raw, ":put x", "rest-api")).not.toThrow();
	});

	test("a rejection's position is its own, not one a string holds (#755)", () => {
		try {
			classifyParseResult(
				"(evl /putmessage=x\nexpected value (line 1 column 45)\ny);(evl bad parameter nope (line 3 column 27) /ip/address/add)",
				':put "x\nexpected value (line 1 column 45)\ny"; /ip/address/add nope=1',
			);
			throw new Error("expected classifyParseResult to throw");
		} catch (error) {
			expect((error as CentrsError).code).toBe("validation/unknown-attribute");
			expect((error as CentrsError).position).toEqual({ line: 3, column: 27 });
		}
	});

	// #755 review. The replies are CHR 7.26rc4's; the second script is one line.
	test.each([
		[
			':put "bad command name wrong (line 7 column 99)"; /container print',
			"(evl /putmessage=bad command name wrong (line 7 column 99));(<%% bad command name container (line 1 column 52) container;print)",
			52,
		],
		[
			'/container print; :put "(evl bad parameter example (line 3 column 4))"',
			"(<%% bad command name container (line 1 column 2) container;print);(evl /putmessage=(evl bad parameter example (line 3 column 4)))",
			2,
		],
	])(
		"the rejection is read apart from printed text: %s",
		(cli, raw, column) => {
			try {
				classifyParseResult(raw, cli, "rest-api");
				throw new Error("expected classifyParseResult to throw");
			} catch (error) {
				expect((error as CentrsError).code).toBe("validation/package-missing");
				expect((error as CentrsError).position).toEqual({ line: 1, column });
				expect((error as CentrsError).context?.["detail"]).toBe(raw);
			}
		},
	);

	test("a reply of two lines is no bare rejection for either helper (#755)", () => {
		const raw = "bad parameter\nfoo (line 1 column 1)";
		expect(isParseRejection(raw)).toBe(false);
		expect(() => classifyParseResult(raw, "/x")).not.toThrow();
	});

	for (const fx of oracle.positionFixtures) {
		test(`parse-oracle position: ${fx.caption}`, () => {
			expect(parseRouterOsPosition(fx.raw)).toEqual({
				line: fx.line,
				column: fx.column,
			});
		});
	}
});

// cspell:ignore héllo hllo
/**
 * #575: committed CHR 7.24.5 raw screens from the #574 context-matrix slice,
 * replayed with the exact bytes `run()` was given. A trailing newline, or a
 * non-ASCII character the console drops at input, made the echo count run one
 * line long and swallow the output.
 */
describe("extractCommandOutput — #575 trailing-newline and non-ASCII sends (CHR 7.24.5)", () => {
	type SliceSubmission = { bytes: string; raw?: string };
	type SliceCell = { cell: string; submissions: SliceSubmission[] };
	const cells = (contextMatrixSlice as { cells: SliceCell[] }).cells;
	const submission = (cell: string, index: number) => {
		const found = cells.find((c) => c.cell === cell)?.submissions[index];
		if (!found?.raw)
			throw new Error(`slice has no raw screen for ${cell}[${index}]`);
		return {
			bytes: found.bytes,
			raw: (JSON.parse(found.raw) as { raw: string }).raw,
		};
	};

	const cases: [string, number, string][] = [
		["I2-semi-scope-session", 0, "a=2"],
		["I3-braces-1line-session", 0, "a=2"],
		["I5-global-session-split", 1, "g=11"],
		["I7-unicode-session", 0, "hllo574"],
		["I8-bom-session", 0, "bom574"],
		["I1-nl-scope-session-split", 2, "a="],
		// Multi-line sends: every line's echo is removed, every line's output kept.
		["I1-nl-scope-session", 0, "syntax error (line 1 column 6)\na="],
		["I4-braces-multi-session", 0, "a=2"],
	];
	for (const [cell, index, expected] of cases) {
		test(`${cell}[${index}] keeps "${expected}"`, () => {
			const { bytes, raw } = submission(cell, index);
			expect(extractCommandOutput(raw, bytes)).toBe(expected);
		});
	}

	test("a send with no output still extracts as empty", () => {
		const { bytes, raw } = submission("I5-global-session-split", 0);
		expect(extractCommandOutput(raw, bytes)).toBe("");
	});
});

/**
 * #575 review captures (CHR 7.24.5, 512 columns): TAB completion lists, a
 * trailing space, BOM and non-ASCII input, backspace, multi-line and block
 * sends, and echoes at and past the terminal width. `expected` is what the
 * screen shows as output; the source note in the fixture explains the one
 * leading blank line that is kept.
 */
describe("extractCommandOutput — console echo captures (#575 review)", () => {
	for (const capture of echoCaptures.captures) {
		test(capture.label, () => {
			const { cols } = capture as { cols?: number };
			expect(extractCommandOutput(capture.raw, capture.command, cols)).toBe(
				capture.expected,
			);
		});
	}
});

describe("extractCommandOutput — control characters and screen edits (#575 review)", () => {
	// A real CHR 7.24.5 reply for `:put "plain"`, with its output row replaced.
	const ascii = echoCaptures.captures.find((c) => c.label === "ascii");
	if (!ascii) throw new Error("fixture has no `ascii` capture");
	const withOutput = (row: string) =>
		ascii.raw.replace("\r\n\rplain\r\n", `\r\n\r${row}\r\n`);
	const cases: [string, string, string][] = [
		["BS overwrites the previous character", "ab\bX", "aX"],
		["BEL takes no column before a BS", "a\u0007\bX", "X\u0007"],
		["BEL between characters is kept", "a\u0007b", "a\u0007b"],
		["DEL takes no column before a CR", "ab\u007f\rX", "Xb\u007f"],
		["a trailing TAB is kept", "a\t", "a\t"],
		["a trailing VT is kept", "a\u000b", "a\u000b"],
		["padding spaces are trimmed", "a   ", "a"],
		["BS after a TAB lands inside its span", "\t\bX", "\tX"],
		["a TAB overwritten by CR leaves spaces", "\tab\rX", `X${" ".repeat(7)}ab`],
		// cspell:ignore ABCDEFGHZ
		["a TAB after CR moves past text", "ABCDEFGH\r\tZ", "ABCDEFGHZ"],
		["a TAB after CR fills only blank cells", "ABC\r\tZ", "ABC\tZ"],
		["BS at the start of a row after LF", "abc\n\bXY", "abc\nXY"],
		[
			"a bare ESC before a TAB drops only the ESC",
			"before\u001b\tZ",
			"before\tZ",
		],
		[
			"a bare ESC before a surrogate pair",
			"before\u001b\u{1d11e}after",
			"before\u{1d11e}after",
		],
		["a two-character escape is dropped whole", "a\u001byb", "ab"],
	];
	for (const [label, row, expected] of cases) {
		test(label, () => {
			expect(extractCommandOutput(withOutput(row), ascii.command)).toBe(
				expected,
			);
		});
	}
	test("BS at the start of a wrapped row (16 columns)", () => {
		const row = `${"x".repeat(17)}\r\n\bYZ`;
		expect(extractCommandOutput(withOutput(row), ascii.command, 16)).toBe(
			`${"x".repeat(17)}YZ`,
		);
	});
	test("a TAB at the wrap edge takes no column (16 columns)", () => {
		const row = `${"x".repeat(16)}\t\bY`;
		expect(extractCommandOutput(withOutput(row), ascii.command, 16)).toBe(
			`${"x".repeat(15)}Y\t`,
		);
	});
});

function pagerConsole(redraw: boolean) {
	const cons = new MacTelnetConsole({
		sink: { send: () => {}, close: () => {} },
		sourceMac: parseMac("02:00:00:00:00:01"),
		destinationMac: parseMac("02:00:00:00:00:02"),
		username: "admin",
		password: "",
		settleMs: 1,
	});
	const sent: string[] = [];
	const inner = cons as unknown as {
		ready: boolean;
		session: { sendInput(bytes: Uint8Array): void };
		onData(bytes: Uint8Array): void;
	};
	const reply = (text: string) =>
		queueMicrotask(() => inner.onData(new TextEncoder().encode(text)));
	inner.ready = true;
	inner.session.sendInput = (bytes) => {
		const input = new TextDecoder().decode(bytes);
		sent.push(input);
		if (input === "Q") reply("\r\n[admin@CHR] > ");
		else if (input === "\x1b[D" && !redraw)
			setTimeout(() => reply("\r\n[admin@CHR] > "), 10);
		else {
			const echo = sent.length === 1 ? `[admin@CHR] > ${input}\n` : "";
			reply(`${echo}0 row\r\n-- [Q quit|D dump|down]\x1b[K\r`);
		}
	};
	return { cons, sent };
}

test("a delayed prompt after a literal pager line preserves output without quitting", async () => {
	const { cons, sent } = pagerConsole(false);
	const result = cons.run(":put 1");
	expect((await result).output).toContain("-- [Q quit|D dump|down]");
	expect(sent).toEqual([":put 1\r", "\x1b[D"]);
});

test("a paged command quits the pager and reports that a write may have run (#677)", async () => {
	const { cons, sent } = pagerConsole(true);
	const command = "/ip/address/add address=192.0.2.1/32; /interface/print";
	const error = await cons.run(command).catch((e: unknown) => e);
	expect(error).toMatchObject({ code: "routeros/mac-telnet-pager" });
	expect(sent).toEqual([`${command}\r`, "\x1b[D", "Q"]);
	const trace = { dispatched: true };
	expect(sentWriteWarnings(true, error, trace).map((w) => w.code)).toEqual([
		"transport/write-outcome-unknown",
	]);
	expect(sentWriteWarnings(false, error, trace)).toEqual([]);
});
