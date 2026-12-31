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
	scanStringInterpolation,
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
 * - A script that ends in a `\` continuation, a comment after it included, takes
 *   whatever follows into its last statement.
 * - After a stray `}` RouterOS drops the rest, so the marker would never print.
 *   Other broken scripts are refused with a position, which an appended line
 *   would move. The gate refuses all of these; `--no-validate` does not.
 * - Over SSH, a command that restarts the router ends the session: exit 0 as
 *   written, but `interrupted` when a statement follows it. Code that is not in
 *   the script can hold such a command. REST answers HTTP 400 either way.
 */
export function endMarkerFor(
	script: string,
	via: "rest-api" | "native-api" | "ssh",
): string | undefined {
	if (/\\\s*$/.test(maskComments(script))) return undefined;
	const { defects, discardFrom } = segmentStatements(script);
	if (discardFrom !== undefined || hasStructuralDefect(defects)) {
		return undefined;
	}
	if (via === "ssh") {
		const restarts = commandsIn(scriptCode(script)).some((words) =>
			words.some((word) => names(word, RESTARTS)),
		);
		if (restarts || runsOtherCode(script)) return undefined;
	}
	return newEndMarker();
}

/**
 * Whether `script` may have ended early without failing, when it returned
 * `text` without its marker. `:put a; :return 5` returns `a` and `5`, and a
 * stored script that ends in `:return` does the same. A `:return` in a function
 * body ends only the function, but it is not told apart here. A `/quit` ends a
 * script too, and is a failure.
 */
export function mayHaveReturned(script: string, text: string): boolean {
	const commands = commandsIn(scriptCode(script));
	const quit =
		/(?:^|\n)interrupted\s*$/.test(text) &&
		commands.some((words) => names(words[0], QUIT));
	return (
		!quit &&
		(commands.some((words) => names(words[0], RETURN)) ||
			runsStoredCode(commands))
	);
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

/**
 * Output cut off by a timeout, without the start of a marker that was still
 * arriving. A shorter piece than `centrs-` is left: it can be output.
 */
export function dropCutMarker(text: string, marker: string): string {
	for (let length = marker.length - 1; length >= "centrs-".length; length--) {
		if (text.endsWith(marker.slice(0, length))) return text.slice(0, -length);
	}
	return text;
}

function trimLineBreaks(text: string): string {
	let end = text.length;
	while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
	return text.slice(0, end);
}

/** A command name, and the fewest letters this check takes for it. */
type CommandName = readonly [name: string, shortest: number];

const RETURN: readonly CommandName[] = [["return", 3]];
const QUIT: readonly CommandName[] = [["quit", 2]];
const IMPORT: readonly CommandName[] = [["import", 2]];
const PARSE: readonly CommandName[] = [["parse", 2]];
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

// cspell:ignore retu
/** RouterOS takes a command by any unambiguous prefix: `:retu 5`, `/sys reb`. */
function names(
	word: string | undefined,
	commands: readonly CommandName[],
): boolean {
	return (
		word !== undefined &&
		commands.some(
			([name, shortest]) => word.length >= shortest && name.startsWith(word),
		)
	);
}

const COMMAND =
	/(?:^|[;{[\n])[^\S\n]*(:|\/|)[^\S\n]*((?:[a-z][\w-]*|\.\.)(?![\w=-])(?:[ \t/]+(?:[a-z][\w-]*|\.\.)(?![\w=-]))*)/gi;

/**
 * The command at the start of each statement, block and substitution. The words
 * after a `:command` are its arguments: `:put reboot` restarts nothing. After a
 * menu path they can be either, so all are kept.
 */
function commandsIn(code: string): string[][] {
	return [...code.matchAll(COMMAND)].map(([, sigil, text = ""]) => {
		const words = text.toLowerCase().split(/[ \t/]+/);
		return sigil === ":" ? words.slice(0, 1) : words;
	});
}

/** `/import`, or `/system script run`, which can also go to the menu first. */
function runsStoredCode(commands: readonly string[][]): boolean {
	const inScript = commands.some((words) =>
		words.some((word) => names(word, SCRIPT)),
	);
	return commands.some((words) => {
		if (names(words[0], IMPORT)) return true;
		const script = words.findIndex((word) => names(word, SCRIPT));
		return script >= 0
			? words.slice(script + 1).some((word) => names(word, RUN))
			: inScript && names(words[0], RUN);
	});
}

/**
 * Whether `script` runs code that is not in its own text: stored code, code it
 * builds with `:parse`, or a function it does not define with a literal
 * `do={…}`. `:global f; $f` runs what an earlier script stored.
 */
export function runsOtherCode(script: string): boolean {
	const code = scriptCode(script);
	const commands = commandsIn(code);
	if (
		runsStoredCode(commands) ||
		commands.some((words) => names(words[0], PARSE))
	) {
		return true;
	}
	const defined = new Set(
		[...code.matchAll(FUNCTION_DEFINITION)].map(([, name]) => name),
	);
	return [...code.matchAll(FUNCTION_CALL)].some(
		([, name]) => name === undefined || !defined.has(name),
	);
}

const FUNCTION_DEFINITION =
	/:(?:global|local)[ \t]+([\w-]+)[ \t]+do[ \t]*=?[ \t]*\{/gi;
/** `$f` or `$"f"` where a command goes. A quoted name is not kept. */
const FUNCTION_CALL = /(?:^|[;{[\n])[^\S\n]*\$(?:([\w-]+)|"")/g;

/** Substitutions nested deeper than this are kept whole, strings included. */
const MAX_SUBSTITUTION_DEPTH = 16;

/**
 * The code of `script`: no comments, and `""` for each string. A `$[…]` or
 * `$(…)` in a string is code too, so each follows on a line of its own:
 * `:put "$[:return 5]"` returns 5, and `"\$[:return 5]"` is only text.
 */
function scriptCode(script: string): string {
	return codeOf(maskComments(script.replace(/\r\n?/g, "\n")), 0).replace(
		/\\\n/g,
		" ",
	);
}

function codeOf(masked: string, depth: number): string {
	if (depth > MAX_SUBSTITUTION_DEPTH) return masked;
	const code: string[] = [];
	const inner: string[] = [];
	let from = 0;
	for (
		let open = masked.indexOf('"');
		open >= 0;
		open = masked.indexOf('"', from)
	) {
		const { end } = scanQuotedString(masked, open);
		code.push(masked.slice(from, open), '""');
		for (let i = open + 1; i < end; i++) {
			if (masked[i] === "\\") i++;
			else if (masked[i] === "$" && /[[(]/.test(masked[i + 1] ?? "")) {
				const part = scanStringInterpolation(masked, i + 1, end);
				inner.push("\n", codeOf(part.range.masked, depth + 1));
				i = part.end;
			}
		}
		from = Math.max(end, open + 1);
	}
	code.push(masked.slice(from), ...inner);
	return code.join("");
}
