/**
 * The one forward scan that knows both strings and comments.
 *
 * Where a string ends and where a comment is are one question. A `$[…]` or
 * `$(…)` substitution inside a string is code with comments of its own, and a
 * delimiter or quote in such a comment is not structure (#695, #701). So the
 * comment mask, the string skip, the substitution reader and the statement
 * index all take their answer from this scan rather than each modelling half of
 * it.
 *
 * It walks forward from its opener and stops at the matching close, so its cost
 * is the size of what it reads and never of the text behind it (#696). Each
 * string's end is remembered for the life of the scan, so the lookahead a
 * `name={…}` needs cannot make nested strings cost more than one read each.
 *
 * What makes a `{` a statement body is `scope-brace.ts`'s rule. It is passed in
 * as {@link BraceRule}, which keeps this module below that one.
 */

import { escapeLength, MAX_STRING_FRAME_DEPTH } from "./quoted-string.ts";

/** Where a double-quoted string ends, and whether it was closed at all. */
export interface QuotedStringScan {
	/** index just past the closing `"`, or the limit when unterminated. */
	end: number;
	closed: boolean;
}

/** A half-open run of source. */
export interface SourceSpan {
	start: number;
	end: number;
}

/**
 * How far a H5 `\<newline>` continuation still reaches (#215, CHR 7.23.3).
 *
 *   "none"    — no continuation pending.
 *   "escape"  — inside the `\<newline>` run itself. Blank and whitespace-only
 *               lines stay inside it (the device classes them `escaped`).
 *   "comment" — the run was ended by a continuation COMMENT line, which does
 *               not end the pending statement but does spend the run's reach:
 *               a following blank line now terminates.
 *
 * `Continuation` and the `lineStart` flag beside it are the vocabulary the
 * three parallel walkers (`CodeScanner`, `scanAscii`, `symbols.ts`) share, so
 * a change to the rule can be made in the same shape in each. #199 was two of
 * them drifting apart; this state is where the third one can.
 */
export type Continuation = "none" | "escape" | "comment";

/**
 * Length of the escaped whitespace at `i` in CODE, or 0 when there is none.
 *
 * A backslash before any whitespace reads as whitespace, and it opens a
 * continuation run even when the line break comes later: `\ <newline>` carries
 * the statement on exactly as `\<newline>` does, and a lone CR breaks a line
 * like LF. So `[\ # ]⏎:len 1]` still has its `#` where the command starts, and
 * `(1 + \ ⏎# )⏎2)` lowers to `(+ 1 2)` (CHR 7.25.3 `:parse`, #695, #701).
 */
export function escapedSpaceLength(text: string, i: number): 0 | 2 | 3 {
	if (text[i] !== "\\") return 0;
	const next = text[i + 1];
	if (next === "\r") return text[i + 2] === "\n" ? 3 : 2;
	return next === "\n" || next === " " || next === "\t" ? 2 : 0;
}

/** Whether `c` breaks a line inside a continuation run. */
export function breaksLine(c: string | undefined): boolean {
	return c === "\n" || c === "\r";
}

/** What a brace rule may know about one `{`, all of it behind the brace. */
export interface BraceFacts {
	/** Offset of the last statement boundary before it, or -1. */
	boundary: number;
	/** First non-blank offset after that boundary, or -1. */
	first: number;
	/** Last `=`, `[`, `(`, `$` or `"` before it, or -1. */
	forbidden: number;
	/** The open delimiter that boundary sits directly inside, or -1. */
	outer: number;
}

/** The source facts a brace rule asks for, by offset. */
export interface Lookback {
	factsAt(open: number): BraceFacts;
	/** End of the string opening at `at`, for the look into a brace body. */
	stringEnd(at: number): number;
	/** Exclusive bound of the brace body at `open`, as far as it is known. */
	bodyLimit(open: number): number;
}

/** Whether the `{` at `open` begins a context that bears statements. */
export type BraceRule = (
	text: string,
	open: number,
	floor: number,
	lookback: Lookback,
) => boolean;

/**
 * Whether the `#` at `at` opens a comment line inside an array literal (#503).
 *
 * `frame` is the innermost open delimiter. CHR 7.24.5 and 7.22.1 agree: inside
 * a `{…}` that is not a statement body, a `#` at column 0 comments out the
 * rest of its line, at any nesting depth and in argument values too
 * (`:local z {a=1;⏎# c⏎b=2}` → `value=a=1;b=2`, `:foreach i in={1;⏎# c⏎2}`).
 * An indented `#` (space or tab), a `#` after a value or `;` on the same line,
 * and a `#` directly inside `( … )` are still syntax errors. A comment-only
 * array is rejected, but so is `{}`: that is the empty-array rule, not this one.
 */
export function startsArrayCommentLine(
	text: string,
	at: number,
	frame: { char: string; statements: boolean } | undefined,
): boolean {
	return (
		text[at - 1] === "\n" && frame?.char === "{" && frame.statements === false
	);
}

/** One region of code: a document, or a substitution from its opener. */
export interface CodeRegion {
	/** Offset of the closing delimiter, or the limit when it never closed. */
	end: number;
	closed: boolean;
	/** Comments of this region's own code, in order. */
	comments: SourceSpan[];
	/** Comments in the code of the strings it holds, at any depth. */
	stringComments: SourceSpan[];
}

interface FrameUse {
	/** Most frames held at once, which is the budget this answer needs. */
	frames: number;
	/** The budget ran out, so the answer is an abstention. */
	capped: boolean;
}

interface StringRead extends QuotedStringScan, FrameUse {
	budget: number;
	comments: SourceSpan[];
}

/**
 * Comment-aware scan of `text` up to `limit`.
 *
 * Frame depth is capped because `explain` takes untrusted editor and MCP input.
 * Past {@link MAX_STRING_FRAME_DEPTH} a string is reported unclosed, the
 * direction every caller already handles. Reads past `limit` cannot change an
 * answer: each lookahead is one advance, and ends are reported clamped.
 */
export class CodeScanner {
	private readonly strings = new Map<number, StringRead>();

	constructor(
		private readonly text: string,
		private readonly limit: number,
		private readonly bearsStatements: BraceRule,
	) {}

	/** The whole text as code, from offset 0. */
	document(): CodeRegion {
		return this.code(-1, Number.POSITIVE_INFINITY);
	}

	/** The substitution whose `[` or `(` is at `open`. */
	substitution(open: number): CodeRegion {
		return this.code(open, MAX_STRING_FRAME_DEPTH - 1);
	}

	/** The string whose opening quote is at `open`. */
	string(open: number, budget = MAX_STRING_FRAME_DEPTH): StringRead {
		const known = this.strings.get(open);
		// An answer holds for every budget it fits in, and an abstention for
		// every budget no larger than the one that ran out.
		if (
			known !== undefined &&
			(known.capped ? budget <= known.budget : budget >= known.frames)
		)
			return known;
		const read = this.readString(open, budget);
		this.strings.set(open, read);
		return read;
	}

	private readString(open: number, budget: number): StringRead {
		const { text, limit } = this;
		let frames = 1;
		const comments: SourceSpan[] = [];
		const done = (end: number, closed: boolean, capped = false) => ({
			end: Math.min(end, limit),
			closed,
			frames,
			capped,
			budget,
			comments,
		});
		if (budget < 1) return done(limit, false, true);
		let i = open + 1;
		while (i < limit) {
			const c = text[i];
			if (c === '"') return done(i + 1, true);
			if (c === "\\") {
				i += escapeLength(text, i);
				continue;
			}
			if (c === "$" && (text[i + 1] === "[" || text[i + 1] === "(")) {
				if (i + 1 >= limit) break;
				const region = this.code(i + 1, budget - 1);
				frames = Math.max(frames, region.frames + 1);
				for (const span of region.comments) comments.push(span);
				for (const span of region.stringComments) comments.push(span);
				if (!region.closed) return done(limit, false, region.capped);
				i = region.end + 1;
				continue;
			}
			i++;
		}
		return done(limit, false);
	}

	/**
	 * Walk code from the opener at `open`, or the whole text when it is -1.
	 *
	 * Comments follow H4 and H5 of `segment.ts`: a `#` opens one where a
	 * statement starts, at the start of a line a continuation carried into, and
	 * at column 0 of an array line. A mismatched close is content.
	 */
	private code(open: number, budget: number): CodeRegion & FrameUse {
		const { text, limit } = this;
		const whole = open < 0;
		const comments: SourceSpan[] = [];
		const stringComments: SourceSpan[] = [];
		const contexts: { char: string; statements: boolean }[] = [];
		let frames = 0;
		const done = (end: number, closed: boolean, capped = false) => ({
			end,
			closed,
			comments,
			stringComments,
			frames,
			capped,
		});
		// The same facts `scope-brace.ts`'s statement index keeps per offset, kept
		// only where a brace rule can ask.
		const floor = whole ? 0 : open + 1;
		let boundary = whole ? -1 : open;
		let outer = whole ? -1 : open;
		let first = -1;
		let forbidden = -1;
		const opens: number[] = [];
		const facts = new Map<number, BraceFacts>();
		const lookback: Lookback = {
			factsAt: (at) =>
				facts.get(at) ?? { boundary, first, forbidden, outer: -1 },
			stringEnd: (at) =>
				this.string(at, whole ? undefined : budget - contexts.length).end,
			bodyLimit: () => limit,
		};

		let atLead = true;
		let cont: Continuation = "none";
		let contLineStart = false;
		let i = floor;
		if (!whole) {
			if (budget < 1) return done(limit, false, true);
			const char = text[open] as string;
			contexts.push({ char, statements: char === "[" });
			opens.push(open);
			atLead = char === "[";
			frames = 1;
		}
		while (i < limit) {
			const c = text[i] as string;
			const contComment = c === "#" && cont !== "none" && contLineStart;
			if (cont !== "none" && !contComment) {
				if (c === " " || c === "\t") contLineStart = false;
				else if (c === "\r") contLineStart = cont === "escape";
				else if (c === "\n" && cont === "escape") {
					contLineStart = true;
					boundary = i;
					outer = opens.at(-1) ?? -1;
					first = -1;
					i++;
					continue; // a blank line inside the `\` run is still the run
				} else {
					// Real content, or the blank line that spends a comment run's reach.
					cont = "none";
					contLineStart = false;
				}
			}
			if (c === '"') {
				const str = this.string(
					i,
					whole ? undefined : budget - contexts.length,
				);
				frames = Math.max(frames, contexts.length + str.frames);
				for (const span of str.comments) stringComments.push(span);
				if (!str.closed && !whole) return done(limit, false, str.capped);
				atLead = false;
				if (first < 0) first = i;
				forbidden = i;
				i = str.end;
				continue;
			}
			if (
				c === "#" &&
				(atLead ||
					contComment ||
					startsArrayCommentLine(text, i, contexts.at(-1)))
			) {
				const start = i;
				while (i < limit && text[i] !== "\n") i++;
				comments.push({ start, end: i });
				if (contComment && i < limit) {
					// The comment line does not end the statement: step over its newline
					// with the continuation still pending.
					cont = "comment";
					contLineStart = true;
					boundary = i;
					outer = opens.at(-1) ?? -1;
					first = -1;
					i++;
				}
				continue;
			}
			const escaped = escapedSpaceLength(text, i);
			if (escaped > 0) {
				// `atLead` survives: `do={\` + newline + `:local x 1` still reads
				// `:local` as the statement head, and `[\ # ]` still opens a comment.
				cont = "escape";
				contLineStart = breaksLine(text[i + 1]);
				if (text[i + escaped - 1] === "\n") {
					boundary = i + escaped - 1;
					outer = opens.at(-1) ?? -1;
					first = -1;
				}
				i += escaped;
				continue;
			}
			const blank = c === " " || c === "\t" || c === "\r" || c === "\n";
			// Recorded before `first` moves: a brace is not content ahead of itself.
			if (c === "{") facts.set(i, { boundary, first, forbidden, outer });
			if (first < 0 && !blank) first = i;
			if (c === "{" || c === "[" || c === "(") {
				if (contexts.length >= budget) return done(limit, false, true);
				const statements =
					c === "[" ||
					(c === "{" &&
						(contexts.at(-1)?.statements ?? true) &&
						this.bearsStatements(text, i, floor, lookback));
				contexts.push({ char: c, statements });
				opens.push(i);
				frames = Math.max(frames, contexts.length);
				// A bracket is a nested statement context too: `[# c\n:put 1]` starts
				// with a real comment, while `[:put #value]` consumes the lead on `:put`
				// and keeps the hash as that command's value.
				atLead = statements;
				if (c === "(") forbidden = i;
				else {
					if (c === "[") forbidden = i;
					boundary = i;
					outer = i;
					first = -1;
				}
			} else if (c === "}" || c === "]" || c === ")") {
				const want = c === "}" ? "{" : c === "]" ? "[" : "(";
				if (contexts.at(-1)?.char === want) {
					contexts.pop();
					opens.pop();
					if (!whole && contexts.length === 0) return done(i, true);
				}
				atLead = false;
			} else if (c === ";" || c === "\n") {
				atLead = contexts.at(-1)?.statements ?? true;
				boundary = i;
				outer = opens.at(-1) ?? -1;
				first = -1;
			} else if (!blank) {
				atLead = false;
				if (c === "=" || c === "$") forbidden = i;
			}
			i++;
		}
		return done(limit, false);
	}
}

/** `text` with each span in `comments` blanked, or `text` itself when none. */
export function blankSpans(
	text: string,
	comments: readonly SourceSpan[],
	offset = 0,
): string {
	// Built from whole slices, and only when there is something to blank:
	// `split("")` allocated one string per character of every call (#313).
	if (comments.length === 0) return text;
	const pieces: string[] = [];
	let copied = 0;
	for (const { start, end } of comments) {
		pieces.push(
			text.slice(copied, start - offset),
			" ".repeat(Math.max(end - start, 0)),
		);
		copied = end - offset;
	}
	pieces.push(text.slice(copied));
	return pieces.join("");
}
