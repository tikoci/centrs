/**
 * Grounded RouterOS error vocabulary.
 *
 * RouterOS surfaces faults as plain strings. Over REST those strings arrive in
 * the HTTP `detail` field (HTTP >=400); over the native API they arrive as the
 * `!trap` `message` attribute. Grounded on CHR 7.23, the two transports carry
 * the **same** text for the same fault, so one ordered rule table maps both.
 *
 * `mapRouterOsError` is the single place that turns a raw RouterOS string into a
 * typed `CentrsError`. New groundings are added by appending a rule to
 * `routerOsErrorRules`; the matcher is ordered, first-match-wins. Every mapping
 * preserves the original RouterOS string in `context.detail` so nothing is lost.
 *
 * The authoritative vocabulary is the live router's own strings (see
 * `docs/CONSTITUTION.md`, "Error model"). Ground new mappings on CHR evidence,
 * not on assumption.
 */

import {
	CentrsError,
	type CentrsErrorCode,
	type RouterOsErrorPosition,
} from "../errors.ts";

/**
 * Matches RouterOS's `(line N column M)` source location. Not anchored — the
 * console embeds it mid-string (e.g. `(evl bad parameter no-such-arg (line 1
 * column 28) /ip/address/add)`), so the location is found wherever it appears.
 */
const ROUTEROS_POSITION_RE = /\(line (\d+) column (\d+)\)/i;

/**
 * Extract RouterOS's `(line N column M)` parse position from a raw fault string,
 * or `undefined` when absent. The console `:parse` rejection carries it — either
 * bare (`bad parameter address (line 1 column 35)`) or embedded in the parsed
 * `(evl … (line N column M) /path)` form; REST/native `unknown parameter` strings
 * do not. `column` is RouterOS's authoritative 1-based **byte** offset — see
 * {@link RouterOsErrorPosition}.
 */
export function parseRouterOsPosition(
	text: string,
): RouterOsErrorPosition | undefined {
	const match = text.match(ROUTEROS_POSITION_RE);
	if (!match) {
		return undefined;
	}
	const line = Number.parseInt(match[1] ?? "", 10);
	const column = Number.parseInt(match[2] ?? "", 10);
	if (!Number.isFinite(line) || !Number.isFinite(column)) {
		return undefined;
	}
	return { line, column };
}

/** Transport that produced the raw RouterOS string. */
export type RouterOsErrorTransport =
	"rest-api" | "native-api" | "mac-telnet" | "ssh";

/** Options that refine how a raw RouterOS string is mapped. */
export interface MapRouterOsErrorOptions {
	/** Transport the string came from; selects the catch-all code. */
	transport?: RouterOsErrorTransport;
	/** HTTP status, when the string came from a REST `detail` body. */
	httpStatus?: number;
	/** Extra context merged into the resulting error (caller wins). */
	context?: Record<string, unknown>;
	/** The script that returned the text; one that reads the log may end like a failure. */
	script?: string;
	/** Whether that script is known to have run to its end (#756). */
	scriptEnded?: boolean;
}

/** What a rule's `build` step contributes to the resulting error. */
export interface RouterOsErrorRuleResult {
	summary: string;
	remediation: string;
	context?: Record<string, unknown>;
}

/**
 * One ordered grounding rule. `test` is matched (case-insensitively) against the
 * trimmed RouterOS string; the first rule whose `test` matches wins and its
 * `build` produces the normalized error fields.
 */
export interface RouterOsErrorRule {
	/** Normalized `routeros/*` code this rule yields. */
	code: CentrsErrorCode;
	/** One-line human description of the fault class (used for docs/tests). */
	description: string;
	/** Pattern matched against the trimmed RouterOS string. */
	test: RegExp;
	/**
	 * HTTP status the rule is limited to. When set, the rule matches only a REST
	 * reply with that status; a native trap or `/execute` text never matches it.
	 */
	httpStatus?: number;
	/**
	 * Anchored form safe for classifying a successful transport's returned text.
	 * Unlike an HTTP error body / native trap, `/execute as-string` also carries
	 * ordinary stdout, so substring matches would turn user output into failures.
	 */
	resultTest?: RegExp;
	/** Builds the normalized error fields from the regex match and raw string. */
	build: (match: RegExpMatchArray, raw: string) => RouterOsErrorRuleResult;
}

const UNKNOWN_PATH_REMEDIATION =
	"Check the path and verb against the device's command tree with `centrs explain <router> '<command>'`. A menu path alone is not a command: add a verb such as `print`. A menu whose package is not installed is missing too.";

const NO_SUCH_ITEM_REMEDIATION =
	"The menu exists, but no item matches the `.id`, number or name given. List the items with `centrs retrieve <router> <menu>` and use an `.id` from that list; a number from an earlier `print` does not carry over to another session.";

function cleanToken(token: string): string {
	return token.replace(/^["'`]+|["'`.,;:]+$/g, "");
}

/**
 * Ordered RouterOS error groundings (CHR 7.23). First match wins. Append new
 * rules here; keep the most specific patterns above broader ones.
 */
export const routerOsErrorRules: readonly RouterOsErrorRule[] = [
	{
		code: "routeros/permission-denied",
		description:
			"RouterOS refused the command because the user's group lacks a policy it needs.",
		// Grounded on CHR 7.25. REST answers HTTP 500 with this as `detail`:
		// `not enough permissions (9)` for a write without `write`, and
		// `std failure: not allowed (9)` for any request (even a GET) when the
		// group has `rest-api` but not `api` (fixed in 7.26beta3). The native API traps with the
		// first string; `/execute as-string` returns it as text with a
		// `(<path>; line N)` suffix. In a multi-statement script the refusal is
		// the last line, after earlier statements' stdout (#549: `:put
		// "p5-first"; /system/identity/set …` as a read-only user returns HTTP
		// 200 with ret `p5-first\r\nnot enough permissions (9)
		// (/system/identity/set; line 1)`, identical on native-api), so the
		// trailed form matches too — with the location suffix required, so a
		// script that merely prints the bare phrase stays ordinary output (see
		// `mapRouterOsResultError`).
		test: /not enough permissions|not allowed \(9\)/i,
		resultTest:
			/^not enough permissions \(9\)(?: \(\/[^\s();]+; line \d+\))?$/i,
		build: (_match, raw) => ({
			summary: `RouterOS refused the command for lack of permission: ${raw.trim()}`,
			remediation:
				"Grant the missing policy to the RouterOS user's group (`/user/group`): `read` for reads, `write` for changes, and all of `read`, `write`, `test` and `reboot` for a CMR fleet command (`/cmr/device/run-script`, `reboot`, `upgrade`, `pair`). If every REST request fails with `not allowed (9)`, the group has `rest-api` without `api`; before RouterOS 7.26beta3, REST needs both. Retrying will not help.",
		}),
	},
	{
		code: "routeros/no-such-item",
		description:
			"The menu exists, but no item matches the id, number or name given ('no such item').",
		// Grounded on CHR 7.25.1 (#659). The native API traps with `no such
		// item` (`/system/script/run number=nosuch`), or `no such item (4)`
		// (`/ip/address/remove numbers=*FFFF`). `/execute as-string` returns
		// `no such item (4) (/ip/address/set; line 1)` as text on both transports.
		test: /no such item|no such entry/i,
		// Returned text matches only the whole grounded diagnostic, with its
		// optional `(4)` and `(<path>; line N)` suffixes, so stdout that merely
		// starts with the phrase stays ordinary output. After earlier output
		// RouterOS prints it as the last line, location included (`:put
		// before; /ip/address/set *FFFF comment=x` returns `before\r\nno such
		// item (4) (/ip/address/set; line 1)`, CHR 7.25.1, both transports);
		// `mapRouterOsResultError` handles that trailed form.
		resultTest:
			/^(?:failure:\s*)?no such (?:item|entry)(?: \(\d+\))?(?: \(\/[^\s();]+; line \d+\))?\s*$/i,
		build: (_match, raw) => ({
			summary: `RouterOS has no such item: ${raw.trim()}`,
			remediation: NO_SUCH_ITEM_REMEDIATION,
		}),
	},
	{
		code: "routeros/no-such-item",
		description:
			"REST answered HTTP 404: the menu exists, but no item matches the id, number or name given.",
		// Grounded on CHR 7.25.1 (#659). REST answers a missing item with a bare
		// `{"error":404,"message":"Not Found"}` and no `detail`, for a GET of
		// `/rest/ip/address/*FFFF` and a POST of `/system/script/run
		// number=nosuch`, `/ip/address/remove .id=*FFFF` or `/file/get
		// .id=<missing>`. An unknown path is HTTP 400, never 404.
		httpStatus: 404,
		test: /"error"\s*:\s*404\b/,
		build: () => ({
			summary: "RouterOS has no such item: REST answered HTTP 404 Not Found.",
			remediation: NO_SUCH_ITEM_REMEDIATION,
		}),
	},
	{
		code: "routeros/unknown-path",
		description: "RouterOS has no command at the path ('no such command ...').",
		// Grounded on CHR 7.25.1 (#659), the same text on REST `detail` (HTTP
		// 400) and the native `!trap`: `no such command prefix` for an unknown
		// menu under a known one, `no such command` for a menu or command with
		// no such verb (`/system/reboot/print`, a bare `/system/identity`), and
		// REST's `no such command or directory (<word>)` for an unknown top word.
		test: /no such command(?: prefix| or directory)?\b/i,
		resultTest:
			/^(?:failure:\s*)?no such command(?: prefix| or directory \([^\s()]+\))?(?: \(\/[^\s();]+; line \d+\))?\s*$/i,
		build: (_match, raw) => ({
			summary: `RouterOS has no command at this path: ${raw.trim()}`,
			remediation: UNKNOWN_PATH_REMEDIATION,
		}),
	},
	{
		code: "routeros/unknown-attribute",
		description: "RouterOS rejected an unknown parameter/attribute name.",
		// REST/native say "unknown parameter <name>"; the interactive console
		// (mac-telnet) says "bad parameter <name> (line N column M)" for the same
		// fault. Grounded on CHR 7.23.1.
		test: /(?:unknown|bad) parameter\s+(\S+)/i,
		resultTest: /^(?:failure:\s*)?(?:unknown|bad) parameter\s+\S+.*$/i,
		build: (match) => {
			const parameter = cleanToken(match[1] ?? "");
			return {
				summary: `RouterOS does not recognize the parameter "${parameter}".`,
				remediation:
					"Remove or rename the attribute; use `--list-attributes` to see the parameters this RouterOS path accepts.",
				context: { parameter },
			};
		},
	},
	{
		code: "routeros/unknown-path",
		description:
			"RouterOS console rejected the command word ('bad command name …').",
		// Console form (mac-telnet) of an unrecognized command/path word. A
		// script run from `/execute` prints it as the last line after earlier
		// output, with its position (`before\r\nbad command name nosuchverb
		// (line 1 column 18)`, CHR 7.25.1); `mapRouterOsResultError` handles
		// that trailed form.
		test: /bad command name/i,
		resultTest: /^(?:failure:\s*)?(?:\(<%%\s*)?bad command name\b.*$/i,
		build: (_match, raw) => ({
			summary: `RouterOS has no command at this path: ${raw.trim()}`,
			remediation: UNKNOWN_PATH_REMEDIATION,
		}),
	},
	{
		code: "routeros/invalid-value",
		description: "RouterOS rejected the value supplied for an argument.",
		test: /invalid value (?:for argument|of)\s+(\S+)/i,
		resultTest: /^(?:failure:\s*)?invalid value (?:for argument|of)\s+\S+.*$/i,
		build: (match) => {
			const argument = cleanToken(match[1] ?? "");
			return {
				summary: `RouterOS rejected the value supplied for "${argument}".`,
				remediation:
					"Supply a value that matches the argument's expected type/format for this RouterOS path.",
				context: { argument },
			};
		},
	},
	{
		code: "routeros/invalid-value",
		description:
			"RouterOS rejected a value because it does not match the accepted domain.",
		test: /input does not match/i,
		resultTest: /^(?:failure:\s*)?input does not match\b.*$/i,
		build: (_match, raw) => ({
			summary: `RouterOS rejected the supplied value: ${raw.trim()}`,
			remediation:
				"Check the accepted values for this command on the target RouterOS version, then retry with a matching value.",
		}),
	},
	{
		code: "routeros/session-closed",
		description:
			"RouterOS closed the REST session before the request completed (60-second cap).",
		test: /session closed/i,
		resultTest: /^(?:failure:\s*)?session closed\b.*$/i,
		build: () => ({
			summary: "RouterOS closed the session before the request completed.",
			remediation:
				"RouterOS ends a REST request after 60 seconds, or sooner when it is still busy with earlier requests, and `--timeout` cannot extend that. A command that was already sent may still be running or may have finished, so check the router's state before running it again. Keep each REST call under 60 seconds: start long work in the background (`:execute {…}` without `as-string` runs it as a `/system/script/job`) and poll for its result (`centrs retrieve … --wait 2m --until …`).",
		}),
	},
	{
		code: "routeros/action-timed-out",
		description:
			"RouterOS dropped the reply of a command with its own reply limit (native-API `action timed out (13)`).",
		// Grounded on CHR 7.24.6, 7.25 and 7.25.1 (#639): the native API traps
		// with `action timed out (13)` when `/execute as-string` finishes a
		// script that ran longer than about 60 s (7.24.6: at a fixed 60 s while
		// the script keeps running), and `/container/shell` traps at about 60 s
		// while its command keeps running. These are per-command limits;
		// structured native-API commands collect replies until `!done`.
		test: /\baction timed out\b/i,
		build: () => ({
			summary:
				"RouterOS dropped the reply for this command (action timed out): the command may still be running, or may have finished.",
			remediation:
				"This RouterOS command has its own reply limit of about 60 seconds (a script run through `/execute as-string`, `/container/shell`); centrs `--timeout` does not extend it. Check the router's state before running the command again. For long work, start it in the background (`:execute {…}` without `as-string` runs it as a `/system/script/job`) and poll for its result (`centrs retrieve … --wait 2m --until …`), or bound it with the command's own timeout where it has one (`/container/shell timeout=<seconds>`, bare seconds).",
		}),
	},
	{
		code: "routeros/command-failed",
		description:
			"Generic RouterOS command failure carrying a `failure: <msg>` string.",
		test: /^\s*failure:\s*(\S.*)$/i,
		resultTest: /^\s*failure:\s*\S.*$/i,
		build: (match) => {
			const failure = (match[1] ?? "").trim();
			return {
				summary: `RouterOS command failed: ${failure}`,
				remediation:
					"Inspect the RouterOS failure message, then adjust the path, attributes, or request shape accordingly.",
				context: { failure },
			};
		},
	},
	{
		code: "routeros/command-failed",
		description: "Generic RouterOS command failure carrying an error prefix.",
		test: /^\s*error:\s*(\S.*)$/i,
		resultTest: /^\s*error:\s*\S.*$/i,
		build: (match) => {
			const failure = (match[1] ?? "").trim();
			return {
				summary: `RouterOS command failed: ${failure}`,
				remediation:
					"Inspect the RouterOS error message, then adjust the script or request shape accordingly.",
				context: { failure },
			};
		},
	},
	{
		code: "routeros/command-failed",
		description:
			"RouterOS /execute as-string returned a script :error value with source location.",
		test: /^(.*\S)\s*\(:error; line \d+\)$/i,
		resultTest: /^.*\S\s*\(:error; line \d+\)$/i,
		build: (match) => {
			const failure = (match[1] ?? "").trim();
			return {
				summary: `RouterOS command failed: ${failure}`,
				remediation:
					"Inspect the RouterOS failure message, then adjust the script or request shape accordingly.",
				context: { failure },
			};
		},
	},
	{
		// `/system/backup/load` names a missing file, not a path (CHR 7.20.8).
		code: "routeros/command-failed",
		description: "RouterOS could not find a file the command named.",
		test: /^\s*file not found\b/i,
		build: (_match, raw) => ({
			summary: `RouterOS command failed: ${raw.trim()}`,
			remediation:
				"Check the file name against `/file/print`, then run the command again.",
			context: { failure: raw.trim() },
		}),
	},
	{
		// Bare path-shaped `<path> not found` (no `failure:` prefix). Placed AFTER
		// `routeros/command-failed` so a `failure: <object> not found` command
		// rejection is classified as a command failure, not a path mismatch.
		code: "routeros/unknown-path",
		description: "RouterOS reported a path-shaped 'not found'.",
		test: /not found/i,
		resultTest: /^\s*\/\S+\s+not found\s*$/i,
		build: (_match, raw) => ({
			summary: `RouterOS has no command at this path: ${raw.trim()}`,
			remediation: UNKNOWN_PATH_REMEDIATION,
		}),
	},
];

/**
 * Grounded result shapes that intentionally use the transport-specific
 * catch-all mapping. They are errors, but do not carry enough information for a
 * more specific normalized code. After earlier output RouterOS prints the
 * rejection last, with its position (`:put before; [:parse "/nosuch/thing"]`
 * returns `before\r\nsyntax error (line 1 column 8)`, CHR 7.25.1), so that
 * trailed form matches only with the position.
 */
const ROUTEROS_RESULT_CATCH_ALL =
	/^(?:syntax error|expected (?:end of command|command name|input value))\b[^\n]*$/i;

/**
 * The location RouterOS appends to a runtime diagnostic: `(<path>; line N)`
 * or `(line N column M)`. A diagnostic that follows earlier output counts only
 * with it, so a script that merely prints a fault phrase last stays output.
 */
const ROUTEROS_DIAGNOSTIC_LOCATION =
	/\((?:\/[^\s();]+; line \d+|line \d+ column \d+)\)$/;

/**
 * The command in the location that ends the text of a script that failed at run
 * time, on REST and the native API: `(:error; line 1)`, or with the argument it
 * refused, `(/ip/address/add (interface); line 1)`. Grounded on CHR 7.25.3 and
 * 7.26rc4 (#743).
 */
const ROUTEROS_SCRIPT_COMMAND = /^(?::[a-z-]+|\/[^\s();]+)$/;

/** What an import puts before the message of the line that failed. */
const IMPORT_FAILURE_PREFIX = "Script Error:";

/** `/import verbose=yes` echoes each line it runs under one of these. */
const VERBOSE_IMPORT_LINE = /^#line \d+\r?\n/m;

/**
 * A `/log/print` entry about a script. RouterOS logs a failed script with the
 * same location, so a log read just after a failure ends like one: ` 2026-12-29
 * 01:11:02 script,error boom (:error; line 2)` (CHR 7.25.3, 7.26rc4). An
 * `:error` message can copy the shape, so the script must print the log too.
 */
const ROUTEROS_SCRIPT_LOG_ENTRY =
	/^(?:\S+ )?\d{2}:\d{2}:\d{2} script,(?:debug|error|info|warning)(?:,[a-z]+)* /;
const LOG_PRINT = /(?:^|[^\w:=-])log[\s/{]+print\b/g;
// Nothing after the opening quote is required, so an unclosed string cannot
// make this backtrack.
const QUOTED_OR_COMMENT = /"(?:[^"\\]|\\[\s\S]?)*"?|(?:^|[;{])[^\S\n]*#.*$/gm;
const LINE_CONTINUATION = /\\\r?\n/g;

/** Whether `/log/print` is the last command of a script. */
function endsWithLogPrint(script: string): boolean {
	const code = script
		.replace(LINE_CONTINUATION, " ")
		.replace(QUOTED_OR_COMMENT, "");
	const print = [...code.matchAll(LOG_PRINT)].at(-1);
	if (print === undefined) return false;
	const rest = code.slice(print.index + print[0].length);
	const end = rest.search(/[;\n]/);
	return end < 0 || !/[^\s;}]/.test(rest.slice(end));
}

function isResultDiagnostic(text: string): boolean {
	return (
		ROUTEROS_RESULT_CATCH_ALL.test(text) ||
		routerOsErrorRules.some((rule) => rule.resultTest?.test(text))
	);
}

/**
 * Map text returned by a successful transport only when it matches a grounded,
 * stdout-safe result shape. Returns `undefined` for ordinary script output.
 *
 * A script that prints before it fails returns the diagnostic as its last
 * line, with its location (#549, #665). That line alone picks the rule and the
 * position, so a fault phrase in the earlier output cannot pick the code. The
 * error is still built from the whole output, so its summary and
 * `context.detail` show what the earlier statements printed (#549).
 *
 * REST and the native API say in no other way that a script failed, so there
 * the location is enough, whatever the message (#743). A script that prints
 * such text last, such as a caught error, is therefore reported as failed. SSH
 * does not use that rule, because it has its own failure signal
 * (`src/protocols/ssh.ts`). A MAC-Telnet console shows a location only from an
 * import or a job, and has two more texts for a failed import (#761).
 */
export function mapRouterOsResultError(
	raw: string,
	opts: MapRouterOsErrorOptions = {},
): CentrsError | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const last = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim();
	if (opts.transport !== undefined && opts.transport !== "ssh") {
		if (
			endsWithLogPrint(opts.script ?? "") &&
			ROUTEROS_SCRIPT_LOG_ENTRY.test(last)
		) {
			return undefined;
		}
		const failure =
			(opts.transport === "mac-telnet" && !opts.scriptEnded
				? consoleImportFailure(trimmed)
				: undefined) ?? scriptFailure(trimmed, last);
		if (failure !== undefined) {
			const rule = scriptFailureRule(failure);
			return rule
				? buildRouterOsError(raw, failure.message, opts, [rule])
				: scriptStoppedError(raw, last, failure.message, opts);
		}
	}
	if (isResultDiagnostic(trimmed)) return mapRouterOsError(raw, opts);
	return ROUTEROS_DIAGNOSTIC_LOCATION.test(last) && isResultDiagnostic(last)
		? buildRouterOsError(raw, last, opts)
		: undefined;
}

interface ScriptFailure {
	message: string;
	/** `:error` raised it, so the script wrote the message. */
	raised: boolean;
}

/** How a script failed at run time, or `undefined` for ordinary output. */
function scriptFailure(text: string, last: string): ScriptFailure | undefined {
	const imported = verboseImportFailure(text);
	// A location inside the script's own message is part of the message.
	if (imported?.raised) return imported;
	return locatedFailure(imported?.message ?? last) ?? imported;
}

/**
 * A last line that ends with the location of the command that failed. An
 * import adds its own location after that one; each is taken off from the end.
 */
function locatedFailure(last: string): ScriptFailure | undefined {
	let message = last;
	let command: string | undefined;
	let imported = false;
	while (command === undefined || command === ":import") {
		const at = message.lastIndexOf("; line ");
		if (at < 0 || !/^; line \d+\)$/.test(message.slice(at))) break;
		let head = message.slice(0, at);
		if (head.endsWith(")")) head = head.slice(0, head.lastIndexOf(" ("));
		const open = head.lastIndexOf("(");
		const name = head.slice(open + 1);
		if (open < 0 || !ROUTEROS_SCRIPT_COMMAND.test(name)) break;
		command = name;
		imported ||= name === ":import";
		message = head.slice(0, open).trimEnd();
	}
	if (command === undefined) return undefined;
	if (imported && message.startsWith(IMPORT_FAILURE_PREFIX)) {
		message = message.slice(IMPORT_FAILURE_PREFIX.length);
	}
	return { message: message.trim(), raised: command === ":error" };
}

/**
 * `/import verbose=yes` prints the failure last with no location, under the
 * echo of the line that failed: `#line 2`, `:error boom`, `Script Error: boom`
 * (CHR 7.25.3, 7.26rc4). The echo tells it from output that merely starts with
 * the words, and shows whether `:error` wrote the message. Only a script's own
 * message can have several lines; other text after `Script Error:` is output.
 * Only the last echo counts: an import that caught a failure and went on is not
 * a failed one. A message with a `#line N` line of its own is therefore missed.
 */
function verboseImportFailure(text: string): ScriptFailure | undefined {
	const blocks = text.split(VERBOSE_IMPORT_LINE);
	const block = blocks.at(-1) ?? "";
	const at = block.lastIndexOf(`\n${IMPORT_FAILURE_PREFIX}`);
	if (blocks.length < 2 || at < 0) return undefined;
	const message = block.slice(at + 1 + IMPORT_FAILURE_PREFIX.length).trim();
	const raised = /:error\b/.test(
		block.slice(0, at).replace(QUOTED_OR_COMMENT, ""),
	);
	return raised || !message.includes("\n") ? { message, raised } : undefined;
}

/** A failed import on a console, at the start of a line (CHR 7.20.8 to 7.26rc4). */
const CONSOLE_IMPORT_FAILURE =
	/^(?:Script Error: ?|(?=Cannot (?:open|read) import file\b))/im;

/**
 * A failed `/import` on a console (#761): `Cannot open import file, file does
 * not exist`, or `Script Error:`, the message and mostly the location in the
 * file. centrs cannot tell from the missing end marker alone that an import
 * failed, so this text decides. RouterOS also prints `Script Error: 5` for a file
 * that ends in `:return 5`.
 */
function consoleImportFailure(text: string): ScriptFailure | undefined {
	const match = CONSOLE_IMPORT_FAILURE.exec(text);
	if (!match) return undefined;
	const message = text.slice(match.index + match[0].length).trim();
	return locatedFailure(message) ?? { message, raised: false };
}

/**
 * The rule for a message RouterOS itself produced. A script's own `:error` text
 * has none, whatever words it uses. Neither has `session closed`: the session
 * that returned this text is the one that rule is about.
 */
function scriptFailureRule({
	message,
	raised,
}: ScriptFailure): RouterOsErrorRule | undefined {
	if (raised) return undefined;
	return routerOsErrorRules.find(
		(rule) =>
			rule.code !== "routeros/session-closed" && rule.resultTest?.test(message),
	);
}

/**
 * The last message in a script's output, on one line. Some errors continue in
 * indented lines under the first, and a failed `/system/backup/save` or `load`
 * with a statement after it prints `interrupted` under its `Failed to …`
 * message (CHR 7.20.8).
 */
export function lastRouterOsText(output: string): string {
	const lines = output.trimEnd().split(/\r?\n/);
	let from = lines.length - 1;
	if (
		lines[from] === "interrupted" &&
		/^Failed to (?:save|restore) system configuration/.test(
			lines[from - 1] ?? "",
		)
	) {
		from--;
	}
	while (from > 0 && /^\s/.test(lines[from] ?? "")) from--;
	return lines
		.slice(from)
		.map((line) => line.trim())
		.join(" ");
}

/**
 * A script RouterOS stopped before its end marker, with text that matches no
 * known error (#756). RouterOS prints the error last, but a crashed console
 * prints none, so the text can be ordinary output.
 */
export function mapRouterOsEarlyStop(
	raw: string,
	opts: MapRouterOsErrorOptions = {},
): CentrsError {
	const last = lastRouterOsText(raw);
	return new CentrsError({
		code: "routeros/command-failed",
		summary: last
			? `RouterOS stopped the script before its end. The last text it returned: ${last}`
			: "RouterOS stopped the script before its end and returned no text.",
		remediation:
			"RouterOS stops a script at its first error, so the statements before that one have already run, and the ones after it have not. Check the router's state, then fix the failing statement.",
		context: { detail: raw, ...opts.context },
		causeData: raw,
	});
}

/** A script stopped with a message no rule classifies. */
function scriptStoppedError(
	raw: string,
	last: string,
	failure: string,
	opts: MapRouterOsErrorOptions,
): CentrsError {
	return new CentrsError({
		code: "routeros/command-failed",
		summary: failure
			? `RouterOS command failed: ${failure}`
			: `RouterOS stopped the script with an error that has no message: \`${last}\`.`,
		remediation: opts.scriptEnded
			? "The script itself ran to its end. The error is in the output of a command that it ran, such as an `:execute` job or a stored script. Fix that command."
			: "RouterOS stopped the script at this error, so the statements before it have already run. Check their effect, then fix the failing statement.",
		context: { detail: raw, failure, ...opts.context },
		causeData: raw,
	});
}

/**
 * Maps a raw RouterOS error string to a normalized {@link CentrsError}.
 *
 * Matching is case-insensitive and tolerant of leading/trailing whitespace and
 * an optional `failure: ` prefix. When no rule matches, the catch-all depends on
 * the transport: native API yields `routeros/api-trap`, REST yields
 * `routeros/request-failed`. The original string is always preserved in
 * `context.detail` (and `cause` for the catch-all).
 */
export function mapRouterOsError(
	raw: string,
	opts: MapRouterOsErrorOptions = {},
): CentrsError {
	return buildRouterOsError(raw, raw, opts);
}

/**
 * Like {@link mapRouterOsError}, for output already known to be a failure whose
 * diagnostic is one line of it: that line picks the code and the position, so a
 * fault phrase printed earlier cannot, and the whole output is kept.
 */
export function mapRouterOsDiagnostic(
	raw: string,
	diagnostic: string,
	opts: MapRouterOsErrorOptions = {},
): CentrsError {
	return buildRouterOsError(raw, diagnostic, opts);
}

/**
 * Build the error for `raw`, choosing the rule and the position from
 * `diagnostic`: all of `raw`, or the diagnostic line that ends it.
 */
function buildRouterOsError(
	raw: string,
	diagnostic: string,
	opts: MapRouterOsErrorOptions,
	rules: readonly RouterOsErrorRule[] = routerOsErrorRules,
): CentrsError {
	const trimmed = raw.trim();
	const classified = diagnostic.trim();
	const position = parseRouterOsPosition(diagnostic);
	const baseContext: Record<string, unknown> = {
		detail: raw,
		...(opts.httpStatus !== undefined ? { httpStatus: opts.httpStatus } : {}),
	};

	for (const rule of rules) {
		if (rule.httpStatus !== undefined && rule.httpStatus !== opts.httpStatus) {
			continue;
		}
		const match = classified.match(rule.test);
		if (!match) {
			continue;
		}
		const result = rule.build(match, raw);
		return new CentrsError({
			code: rule.code,
			summary: result.summary,
			remediation: result.remediation,
			context: { ...baseContext, ...result.context, ...opts.context },
			...(position ? { position } : {}),
			causeData: raw,
		});
	}

	const catchAllCode: CentrsErrorCode =
		opts.transport === "rest-api" ||
		opts.transport === "mac-telnet" ||
		opts.transport === "ssh"
			? "routeros/request-failed"
			: "routeros/api-trap";

	return new CentrsError({
		code: catchAllCode,
		summary: trimmed
			? `RouterOS reported an error: ${trimmed}`
			: "RouterOS reported an unspecified error.",
		remediation:
			"RouterOS reported an error, and its message is the reason. The command may have partly run: before repeating a write, check the router's state, since a rerun repeats every step before the error. If the message names part of the input (a path, parameter or value), fix that; otherwise the router may be busy or the operation unavailable right now.",
		context: { ...baseContext, ...opts.context },
		...(position ? { position } : {}),
		causeData: raw,
	});
}
