/**
 * The end marker (#756): a last statement that prints a random word, so the
 * reply shows whether RouterOS reached the end of a script.
 *
 * REST and the native API return a script's text and nothing else, and many
 * RouterOS errors carry no location, so the text alone cannot say whether the
 * script failed: on 7.20.8 `:put (1 / 0)` and `:put "division by zero"` return
 * the same bytes. RouterOS stops a script at the first uncaught error, so a
 * reply that ends with the marker is a script that ran to its end.
 *
 * A missing marker is not always a failure: `:return` skips it, and so does a
 * command that restarts the router. This module decides which scripts can
 * carry one and what a missing one means. Measured on CHR 7.20.8, 7.24.8,
 * 7.25.3 and 7.26rc4, and over SSH on 6.49.24 too.
 */

import { hasStructuralDefect } from "../explain/defects.ts";
import {
	maskComments,
	scanQuotedString,
	segmentStatements,
} from "../explain/segment.ts";

/** A new marker. Random, so no script can print it by accident. */
function newEndMarker(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	return `centrs-end-${Buffer.from(bytes).toString("hex")}`;
}

/** The statement that prints `marker`. The caller puts a line break before it. */
export function endMarkerStatement(marker: string): string {
	return `:put "${marker}"`;
}

/**
 * The marker to send with `script`, or `undefined` when it must be sent as
 * written.
 *
 * - A script that ends in `\` continues into whatever follows it.
 * - After a stray `}` RouterOS drops the rest, so the marker would never print.
 *   Other broken scripts are refused with a position, which an appended line
 *   would move. The gate refuses all of these; `--no-validate` does not.
 * - Over SSH, a command that restarts the router ends the session: exit 0 as
 *   written, but `interrupted` when a statement follows it. Stored code can
 *   hold such a command. REST answers HTTP 400 either way.
 */
export function endMarkerFor(
	script: string,
	via: "rest-api" | "native-api" | "ssh",
): string | undefined {
	if (/\\\s*$/.test(script)) return undefined;
	const { defects, discardFrom } = segmentStatements(script);
	if (discardFrom !== undefined || hasStructuralDefect(defects)) {
		return undefined;
	}
	if (via === "ssh") {
		const code = scriptCode(script);
		if (runsStoredCode(code) || namesCommand(code, RESTARTS)) return undefined;
	}
	return newEndMarker();
}

/**
 * Whether `script` can end early without failing: `:put a; :return 5` returns
 * `a` and `5`, and a stored script that ends in `:return` does the same. A
 * `:return` in a function body ends only the function, but it is not told
 * apart here.
 */
export function mayReturnEarly(script: string): boolean {
	const code = scriptCode(script);
	return namesCommand(code, RETURN) || runsStoredCode(code);
}

export interface ScriptEnd {
	/** The output without the marker. */
	text: string;
	/** Whether the script printed the marker last, or `undefined` without one. */
	reachedEnd?: boolean;
}

/**
 * Read a reply to a script sent with `marker`. All line breaks before a printed
 * marker go too: how many RouterOS puts there depends on the last command, and
 * REST and the native API end no reply with one. Any other copy of the marker,
 * such as a command that prints the running script, is removed as well.
 */
export function readScriptEnd(
	raw: string,
	marker: string | undefined,
): ScriptEnd {
	if (marker === undefined) return { text: raw };
	const last = trimLineBreaks(raw);
	const reachedEnd = last.endsWith(marker);
	const text = reachedEnd ? trimLineBreaks(last.slice(0, -marker.length)) : raw;
	return {
		text: text
			.replaceAll(endMarkerStatement(marker), "")
			.replaceAll(marker, ""),
		reachedEnd,
	};
}

function trimLineBreaks(text: string): string {
	let end = text.length;
	while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
	return text.slice(0, end);
}

/** A command name, and the fewest letters RouterOS or this check accepts. */
type CommandName = readonly [name: string, shortest: number];

const RETURN: readonly CommandName[] = [["return", 3]];
const SCRIPT: readonly CommandName[] = [["script", 3]];
const RUN: readonly CommandName[] = [["run", 2]];
const RESTARTS: readonly CommandName[] = [
	["reboot", 3],
	["shutdown", 2],
	["reset-configuration", 4],
	["install", 3],
	["downgrade", 3],
	["apply-changes", 3],
];

/** `/import` and `:import` at the root, not `/certificate/import`. */
const IMPORT =
	/(?:^|[;{[(\n]|(?<![\w-])[:/])[^\S\n]*im(?:p(?:o(?:rt?)?)?)?(?![\w=-])/im;
const WORD = /(?<![\w$.-])[a-z][a-z-]*(?![\w=-])/gi;

// cspell:ignore retu
/** RouterOS takes a command by any unambiguous prefix: `:retu 5`, `/sys reb`. */
function namesCommand(code: string, names: readonly CommandName[]): boolean {
	for (const [word] of code.matchAll(WORD)) {
		const lower = word.toLowerCase();
		if (
			names.some(
				([name, shortest]) =>
					lower.length >= shortest && name.startsWith(lower),
			)
		) {
			return true;
		}
	}
	return false;
}

function runsStoredCode(code: string): boolean {
	return (
		IMPORT.test(code) || (namesCommand(code, SCRIPT) && namesCommand(code, RUN))
	);
}

/**
 * `script` without comments and strings. A string with a `$[…]` or `$(…)` in it
 * is kept, because that part is code: `:put "$[:return 5]"` returns 5.
 */
function scriptCode(script: string): string {
	const masked = maskComments(script);
	const pieces: string[] = [];
	let from = 0;
	for (
		let open = masked.indexOf('"');
		open >= 0;
		open = masked.indexOf('"', from)
	) {
		const { end } = scanQuotedString(masked, open);
		const literal = masked.slice(open, end);
		pieces.push(
			masked.slice(from, open),
			/\$[[(]/.test(literal) ? literal : '""',
		);
		from = Math.max(end, open + 1);
	}
	pieces.push(masked.slice(from));
	return pieces.join("").replace(/\\\r?\n/g, " ");
}
