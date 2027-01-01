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
 *
 * An interactive console needs one more step, {@link consoleScript} (#761).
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

/** Well under the 65,464 bytes the APIs take and 65,510 over SSH (CHR 7.24.8). */
const MAX_MARKED_BYTES = 60_000;

/**
 * The marker to send with `script`, or `undefined` when it must be sent as
 * written.
 *
 * - A script that ends in a `\` continuation, a comment after it included, takes
 *   whatever follows into its last statement.
 * - After a stray `}` RouterOS drops the rest, so the marker would never print.
 *   Other broken scripts are refused with a position, which an appended line
 *   would move. The gate refuses all of these; `--no-validate` does not.
 * - RouterOS refuses a request over 64 KiB, which the added line could reach.
 * - Over SSH, a command that restarts the router ends the session: exit 0 as
 *   written, but `interrupted` when a statement follows it. Code that is not in
 *   the script can hold such a command. REST answers HTTP 400 either way.
 */
export function endMarkerFor(
	script: string,
	via: "rest-api" | "native-api" | "ssh" | "mac-telnet",
): string | undefined {
	// As JSON, because REST sends it that way and it is never shorter.
	if (Buffer.byteLength(JSON.stringify(script)) > MAX_MARKED_BYTES) {
		return undefined;
	}
	const lines = toLf(script);
	if (/\\\s*$/.test(maskComments(lines))) return undefined;
	const { defects, discardFrom } = segmentStatements(lines);
	if (discardFrom !== undefined || hasStructuralDefect(defects)) {
		return undefined;
	}
	if (via === "ssh") {
		const words = wordsIn(scriptCode(script));
		if (
			hasWord(words, RESTARTS) ||
			(hasWord(words, PACKAGE) && hasWord(words, PACKAGE_RESTARTS)) ||
			runsOtherCode(script)
		) {
			return undefined;
		}
	}
	return newEndMarker();
}

/**
 * Whether `script` may have ended early without failing. `:put a; :return 5`
 * returns `a` and `5` without the marker, and a stored script that ends in
 * `:return` does the same. A `:return` that did not run, or that ended only a
 * function, is not told apart here.
 */
export function mayHaveReturned(script: string): boolean {
	const words = wordsIn(scriptCode(script));
	return hasWord(words, RETURN) || runsStoredCode(words);
}

/**
 * Whether `script` may run a command that returns another command's output, itself
 * or in code that is not in its text. If that other command fails, its error is
 * returned as text and the script goes on to its end.
 */
export function mayRunJob(script: string): boolean {
	return hasWord(wordsIn(scriptCode(script)), JOBS) || runsOtherCode(script);
}

/**
 * `script` and its end marker as one block for an interactive console, such as
 * MAC-Telnet (#761). A console runs each line it is given on its own, so a
 * marker on a line after the script prints even when the script failed. In a
 * block the first error stops everything, and a `:local` reaches the next line.
 *
 * Only for a script that passed the `:parse` gate: with a syntax error inside,
 * the console prints the error, drops the block and then runs the marker line.
 */
export function consoleScript(script: string, marker: string): string {
	return `{\n${script}\n${endMarkerStatement(marker)}\n}`;
}

/**
 * Read what a console printed for a {@link consoleScript}, its echo and prompts
 * already removed. The marker is on a row of its own, so exactly one line break
 * before it is not the script's output.
 */
export function readConsoleScriptEnd(raw: string, marker: string): ScriptEnd {
	const { text, reachedEnd } = readScriptEnd(raw, marker, "");
	return { text: reachedEnd ? text.replace(/\r?\n$/, "") : text, reachedEnd };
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
 *
 * `ending` holds the characters the transport takes off the end of a reply,
 * which the marker has kept there.
 */
export function readScriptEnd(
	raw: string,
	marker: string | undefined,
	ending = LINE_BREAKS,
): ScriptEnd {
	if (marker === undefined) return { text: raw };
	const last = trimEnding(raw, LINE_BREAKS);
	const reachedEnd = last.endsWith(marker);
	const text = reachedEnd
		? trimEnding(last.slice(0, -marker.length), ending)
		: raw;
	return {
		text: text
			.replaceAll(endMarkerStatement(marker), "")
			.replaceAll(marker, ""),
		reachedEnd,
	};
}

/**
 * Output cut off by a timeout, without the start of a marker that was still
 * arriving. Only a piece that starts a line is removed, and not one shorter than
 * `centrs-`: anything else can be output.
 */
export function dropCutMarker(text: string, marker: string): string {
	for (let length = marker.length - 1; length >= "centrs-".length; length--) {
		if (!text.endsWith(marker.slice(0, length))) continue;
		const rest = text.slice(0, -length);
		return rest === "" || rest.endsWith("\n") ? rest : text;
	}
	return text;
}

const LINE_BREAKS = "\r\n";
/** What REST and the native API take off a reply; spaces stay (CHR 7.20.8 to 7.26rc4). */
export const API_ENDING = "\t\r\n";

function trimEnding(text: string, ending: string): string {
	let end = text.length;
	while (end > 0 && ending.includes(text[end - 1] ?? " ")) end--;
	return text.slice(0, end);
}

/** A command name, and the fewest letters this check takes for it. */
type CommandName = readonly [name: string, shortest: number];

const RETURN: readonly CommandName[] = [["return", 3]];
const IMPORT: readonly CommandName[] = [["import", 2]];
/** `:parse`, and `/system/script/environment`, which holds every global. */
const OTHER_CODE: readonly CommandName[] = [
	["parse", 2],
	["environment", 2],
];
/** `:execute … as-string`, and commands that run one on another host. */
const JOBS: readonly CommandName[] = [
	["execute", 3],
	["ssh-exec", 4],
	["fetch", 2],
	["run-script", 5],
];
const SCRIPT: readonly CommandName[] = [["script", 3]];
const RUN: readonly CommandName[] = [["run", 2]];
const RESTARTS: readonly CommandName[] = [
	["reboot", 3],
	["shutdown", 2],
	["reset-configuration", 4],
];
const PACKAGE: readonly CommandName[] = [["package", 2]];
/** In `/system/package`, where `a` is enough for `apply-changes`. */
const PACKAGE_RESTARTS: readonly CommandName[] = [
	["install", 1],
	["downgrade", 1],
	["apply-changes", 1],
];

// cspell:ignore retu glo
/** RouterOS takes a command by any unambiguous prefix: `:retu 5`, `/sys reb`. */
function hasWord(
	words: ReadonlySet<string>,
	commands: readonly CommandName[],
): boolean {
	return commands.some(([name, shortest]) => {
		for (let length = shortest; length <= name.length; length++) {
			if (words.has(name.slice(0, length))) return true;
		}
		return false;
	});
}

/**
 * The bare word that `:put`, `:global` or `:local` takes is not a command, and
 * `/certificate import` runs no script.
 */
const NOT_A_COMMAND =
	/(^|[;{[\n])[^\S\n]*(?:[:/][^\S\n]*)?(?:(?:put?|gl[a-z]*|loc[a-z]*)[^\S\n]+[\w-]+|certificate(?:[^\S\n]+|\/)import(?![\w-]))/gi;
/** Not `$name`, `name=`, `=value`, or a later value in a list. */
const WORD = /(?<![\w$=,!.-])[a-z][\w-]*(?![\w=-])/gi;

/**
 * Every word in `code` that could be a command. RouterOS has many spellings for
 * one (`/system\ script run`, `/system; script; run`), so this does not work out
 * which words are. An argument such as `:log info reboot` counts too, and then
 * the script is judged without the marker.
 */
function wordsIn(code: string): ReadonlySet<string> {
	return new Set(
		code
			.replace(NOT_A_COMMAND, "$1")
			.match(WORD)
			?.map((word) => word.toLowerCase()),
	);
}

/** `/import` or `/system script run`. */
function runsStoredCode(words: ReadonlySet<string>): boolean {
	return (
		hasWord(words, IMPORT) || (hasWord(words, SCRIPT) && hasWord(words, RUN))
	);
}

/**
 * Whether `script` may run code that is not in its own text. That is stored
 * code, code it builds with `:parse`, or a function in a global variable that
 * it does not define: `:global f; $f` runs what an earlier script stored. Such
 * a function can be copied to any other name first, so any call counts.
 */
export function runsOtherCode(script: string): boolean {
	const code = scriptCode(script);
	const words = wordsIn(code);
	return (
		runsStoredCode(words) ||
		hasWord(words, OTHER_CODE) ||
		(FUNCTION_CALL.test(code) && readsOuterGlobal(code))
	);
}

/** `$f`, `$"f"` or `($a->"f")` where code goes. */
const FUNCTION_CALL =
	/(?:^|[;{[\n]|(?<![\w-])(?:do|else|on-error|command|time|onerror[\s\\]+[\w-]+[\s\\]+in)[ \t=\\])(?:[^\S\n]|\\)*[$(]/i;
/** `:global f`, then `do={` or the end of the statement if either follows. */
const GLOBAL =
	/(?<![\w$=-])gl[a-z]*[\s\\]+([\w-]+|"")(?:[^\S\n]|\\)*(do[^\S\n]*(?:=[^\S\n]*)?\{|[;}\]\n]|$)?/gi;

/**
 * Whether `code` declares a global without a value, which gives it the one that
 * is already there. Not after a `do={…}` for it outside any block.
 */
function readsOuterGlobal(code: string): boolean {
	const own = new Set<string>();
	let depth = 0;
	let at = 0;
	for (const { 1: name = "", 2: next, index } of code.matchAll(GLOBAL)) {
		if (next === undefined) continue;
		if (!/^do/i.test(next)) {
			if (!own.has(name)) return true;
			continue;
		}
		for (; at < index; at++) {
			if ("{[(".includes(code[at] ?? "")) depth++;
			else if ("}])".includes(code[at] ?? "")) depth--;
		}
		if (depth === 0 && name !== '""') own.add(name);
	}
	return false;
}

/** Substitutions nested deeper than this are kept whole, strings included. */
const MAX_SUBSTITUTION_DEPTH = 64;

/**
 * The code of `script`: no comments, and `""` for each string. A `$[…]` or
 * `$(…)` in a string is code too, so each follows its string in brackets, where
 * it runs: `:put "$[:return 5]"` returns 5, and `"\$[:return 5]"` is only text.
 */
function scriptCode(script: string): string {
	return codeOf(maskComments(toLf(script)), 0).replace(/\\\n/g, " ");
}

/** RouterOS ends a line, and so a comment, at a CR as well. */
function toLf(script: string): string {
	return script.replace(/\r\n?/g, "\n");
}

function codeOf(masked: string, depth: number): string {
	if (depth > MAX_SUBSTITUTION_DEPTH) return masked;
	const code: string[] = [];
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
				code.push("[", codeOf(part.range.masked, depth + 1), "]");
				i = part.end;
			}
		}
		from = Math.max(end, open + 1);
	}
	code.push(masked.slice(from));
	return code.join("");
}
