/**
 * RouterOS double-quoted string escapes, and the walk that validates them.
 *
 * Where a string ENDS is `code-scan.ts`'s question, because the code in a
 * `$[…]` or `$(…)` can hold comments (#695). This walk is told where they are.
 */

import { type Defect, defectAt } from "./defects.ts";

/** Analyzer resource bound, not a RouterOS grammar limit. */
export const MAX_STRING_FRAME_DEPTH = 256;

/**
 * Valid single-char escapes after `\` inside a RouterOS string.
 *
 * This is the DEVICE's set, not the manual's table. The manual's
 * "Constant Escape Sequences" list is a lower bound: it omits `\?`, which
 * RouterOS classes `escaped` and evaluates to `?`. Swept byte by byte on CHR
 * 7.23.3 — `:put "\<c>"` for every 0x20–0x7E plus TAB/LF/CRLF, scored on both
 * the `/console/inspect request=highlight` class and the runtime result — and
 * the accepted set is exactly these plus whitespace continuations plus
 * two-digit uppercase hex (#252). Re-derive with
 * `bun run explain:probe:escapes` (#186).
 */
const VALID_SINGLE = new Set([
	'"',
	"\\",
	"n",
	"r",
	"t",
	"$",
	"_",
	"a",
	"b",
	"f",
	"v",
	"?",
]);

function isHexUpper(c: string): boolean {
	return (c >= "0" && c <= "9") || (c >= "A" && c <= "F");
}

/**
 * `\` before whitespace is a line continuation INSIDE a string too, not only in
 * code: the device swallows the pair and emits nothing (`:put "a\ b"` -> `ab`,
 * and the same for TAB/CR/LF/CRLF). The manual states it under "Line joining" —
 * "A backslash does not continue a token except for string". Every multi-line
 * `source=`/`on-event=` script in the wild relies on it.
 */
function isContinuationWhitespace(c: string): boolean {
	return c === " " || c === "\t" || c === "\r" || c === "\n";
}

/**
 * Is the escape at `at` (where text[at] === `\`) inside a string valid?
 * Returns true for valid, false for invalid (unknown, lowercase hex, truncated).
 */
function isValidStringEscape(text: string, at: number): boolean {
	const next1 = text[at + 1];
	if (next1 === undefined) return false;
	if (VALID_SINGLE.has(next1)) return true;
	if (isContinuationWhitespace(next1)) return true;
	if (isHexUpper(next1)) {
		const next2 = text[at + 2];
		if (next2 !== undefined && isHexUpper(next2)) return true;
		return false;
	}
	return false;
}

/**
 * Bytes to skip past the escape at `at`. Always 2 or 3 so recovery advances
 * even when the escape is malformed: otherwise the closing quote is lost and
 * every later comment is swallowed (#199). CRLF is ONE continuation, so it is
 * the only non-hex three-byte escape.
 */
export function escapeLength(text: string, at: number): 2 | 3 {
	const next1 = text[at + 1];
	if (next1 === "\r" && text[at + 2] === "\n") return 3;
	if (
		next1 !== undefined &&
		isHexUpper(next1) &&
		isHexUpper(text[at + 2] ?? "")
	)
		return 3;
	return 2;
}

/**
 * Whether the byte after a string-phase `$` makes it a device error.
 *
 * Inside a string a `$` must start an interpolation: a name
 * (`"$v"`, `"$v_x"` is `$v` then `_x`), `$"…"`, `$(…)` or `$[…]`. Every other
 * follower is `syntax error` at that byte on CHR 7.24.5 and 7.23.8, swept with
 * `:parse` on a stored script source: `"a$ b"`, `"$-"`, `"$."`, `"$,"`, `"$_"`,
 * `"$;"`, `"$="`, `"${"`, `"$)"`, `"$\n"`, a TAB, and the same inside
 * `where`, an array, a group and a nested `$[…]` string (#506). A literal
 * dollar is `\$`.
 *
 * `$$` abstains: the device does not stop at the second `$` (`"$$"` is
 * rejected at the closing quote), so what it reads there is not known.
 *
 * `$"` abstains. The device reads it as a quoted variable name (`"a$"v""` is
 * `(. a $v)`), so the next `"` does not close the string, and every scanner in
 * `explain` closes it there; `"a$"` is a device rejection this cannot see. A
 * non-ASCII stand-in (`SUB`) abstains too: the byte it replaced is #371's.
 */
function invalidStringSigil(next: string | undefined): boolean {
	if (next === undefined || next === '"' || next === "$" || next === "\x1a")
		return false;
	return !/[A-Za-z0-9[(]/.test(next);
}

/**
 * One step of the escape walk's frame machine: a `"` frame is string phase,
 * anything else is code phase where brackets nest until matched. Returns bytes
 * to advance, a Defect, or 0 when the depth cap is hit (the caller must stop).
 */
function stepFrame(
	text: string,
	i: number,
	frames: string[],
	onStringEscape: (at: number) => number | Defect,
): number | Defect {
	if (frames.length > MAX_STRING_FRAME_DEPTH) return 0;
	const top = frames[frames.length - 1] as string | undefined;
	const c = text[i] as string;
	if (top === '"') {
		if (c === "\\") return onStringEscape(i);
		if (c === '"') {
			frames.pop();
			return 1;
		}
		if (c === "$" && (text[i + 1] === "[" || text[i + 1] === "(")) {
			frames.push(text[i + 1] as string);
			return 2;
		}
		if (c === "$" && invalidStringSigil(text[i + 1]))
			return { code: "bad-string-variable", start: i, end: i + 2 };
		return 1;
	}
	if (c === '"') {
		frames.push('"');
		return 1;
	}
	if (c === "[" || c === "(" || c === "{") {
		frames.push(c);
		return 1;
	}
	if (c === "]" || c === ")" || c === "}") {
		const want = c === "]" ? "[" : c === ")" ? "(" : "{";
		if (top === want) frames.pop();
		return 1;
	}
	return 1;
}

/**
 * Locate defect at the escaped byte the device marks `error`.
 * For `\q` it's `q`; for `\0a` it's `a`.
 * For truncated `\0` before `"` the device marks the closing quote;
 * centrs reports at the backslash instead, because that byte is stable
 * when the string is unterminated (#252).
 */
function stringEscapeValidated(text: string, at: number): number | Defect {
	if (!isValidStringEscape(text, at)) {
		const next1 = text[at + 1];
		let defectAtOffset: number;
		if (next1 === undefined) defectAtOffset = at;
		else if (isHexUpper(next1)) {
			const next2 = text[at + 2];
			if (next2 === undefined) defectAtOffset = at;
			else if (!isHexUpper(next2)) defectAtOffset = at + 2;
			else defectAtOffset = at;
		} else defectAtOffset = at + 1;
		return defectAt("bad-string-escape", defectAtOffset);
	}
	return escapeLength(text, at);
}

/** One string-internal escape: `[start, end)` over the `\` and what it escapes. */
export interface StringEscapeSpan {
	start: number;
	end: number;
}

/**
 * What one document-wide escape walk found: the valid escapes, and the first
 * invalid one if the walk hit one.
 */
export interface StringEscapeWalk {
	/** Valid escapes in document order, up to (not including) the first invalid one. */
	escapes: StringEscapeSpan[];
	/** At most one defect, at the first invalid escape. */
	defects: Defect[];
}

/**
 * Walk every string-internal escape in `text`, once.
 *
 * Same frame model as `code-scan.ts`, validating each `\` inside a string
 * frame against the documented escape table (capital hex, truncated, unknown).
 * Comment spans are skipped: a `"` inside a comment is not a string. They must
 * include the ones in a string's own substitution code
 * (`scope-brace.ts` → `commentsInStrings`), in source order.
 *
 * The walk yields BOTH answers because they are the same reading (#264): a
 * valid escape becomes an `escaped` token and an invalid one becomes a
 * `bad-string-escape` diagnostic, and deriving them from two walks would let
 * the token stream and the diagnostics disagree about which bytes are an
 * escape. It stops at the first invalid escape, so the escapes list is the
 * prefix the validator actually vouched for — past a malformed escape the
 * string boundaries themselves are in doubt, and painting `escaped` there
 * would be a claim this walk cannot support.
 *
 * `collectEscapes: false` validates without retaining the valid spans. The
 * default `explainCommand` path consumes only `defects`, and materializing a
 * span per escape for a caller that never asked for `data.tokens` is the kind
 * of cost #313/#317/#320 were about — work nobody requested. Validation is identical
 * either way — only the retention differs, so the two callers cannot diverge
 * on what counts as an escape.
 */
export function walkStringEscapes(
	text: string,
	comments: readonly { start: number; end: number }[] = [],
	collectEscapes = true,
): StringEscapeWalk {
	const escapes: StringEscapeSpan[] = [];
	const frames: string[] = [];
	let i = 0;
	let ci = 0;
	while (i < text.length) {
		// Skip comment spans (analyzed-byte offsets, same space as `text`).
		while (
			ci < comments.length &&
			i >= (comments[ci] as { start: number; end: number }).end
		)
			ci++;
		if (ci < comments.length) {
			const c = comments[ci] as { start: number; end: number };
			if (i >= c.start && i < c.end) {
				i = c.end;
				continue;
			}
		}
		const res = stepFrame(text, i, frames, (at) => {
			const step = stringEscapeValidated(text, at);
			if (collectEscapes && typeof step === "number")
				escapes.push({ start: at, end: at + step });
			return step;
		});
		if (typeof res !== "number") return { escapes, defects: [res] };
		if (res === 0) break;
		i += res;
	}
	return { escapes, defects: [] };
}

/**
 * Collect the first invalid string-internal escape in `text`, if any.
 *
 * The defect half of {@link walkStringEscapes}, retaining no escape spans.
 * Callers that also need the valid escapes should call the walk directly
 * rather than walking twice.
 */
export function collectStringEscapeDefects(
	text: string,
	comments: readonly { start: number; end: number }[] = [],
): Defect[] {
	return walkStringEscapes(text, comments, false).defects;
}
