/**
 * `centrs settings` CLI surface: command metadata, subcommand parsing,
 * dispatch, and error-to-envelope rendering. Core logic lives in
 * `../settings.ts`; this file only does CLI-shaped plumbing, mirroring
 * `./devices.ts`'s pattern for the other transport-less command.
 *
 * Bare `centrs settings` (no subcommand) behaves like `print` regardless of
 * TTY — the interactive first-time-setup flow (`@clack/prompts`) is an
 * explicitly deferred later slice (`commands/settings/README.md`), not built
 * here.
 */

import { asCentrsError, formatCentrsErrorText } from "../errors.ts";
import { describeCentrs } from "../index.ts";
import { defaultSettingsPath } from "../resolver/index.ts";
import {
	buildSettingsErrorEnvelope,
	renderSettingsEnvelope,
	type SettingsCommand,
	type SettingsEnvelope,
	type SettingsOutputFormat,
	settingsGet,
	settingsOutputFormats,
	settingsPrint,
	settingsReset,
	settingsSet,
} from "../settings.ts";
import {
	type CliCommandMetadata,
	expandEqualsArgs,
	expectValue,
	helpRequested,
	inferCliFormat,
	printTextNotes,
	renderCommandHelp,
	unknownFlagError,
} from "./common.ts";

export const settingsCommand: CliCommandMetadata = {
	name: "settings",
	usage: "centrs settings [print|get|set|reset] [args] [flags]",
	summary:
		"Manage centrs's own global preferences (`centrs.env`) and inspect the `__default__` CDB record.",
	options: [
		{
			flag: "--all",
			description:
				"`print` only — also list unrecognized CENTRS_* lines found in the file.",
		},
		{
			flag: "--cdb-file",
			valueName: "<path>",
			description:
				"`print` only — CDB to probe for the `__default__` record summary (falls back to CENTRS_CDB_FILE, then the `cdb-file` setting).",
		},
		{
			flag: "--cdb-password",
			valueName: "<secret>",
			description: "`print` only — decrypt password for the probed CDB.",
		},
		{
			flag: "--cdb-password-file",
			valueName: "<path>",
			description:
				"Read the CDB password from a file (one trailing newline ignored), e.g. a container secret under /run/secrets. Read on each CDB load; falls back to `CENTRS_CDB_PASSWORD_FILE`. Conflicts with `--cdb-password`.",
		},
		{
			flag: "--skip-env-file",
			description:
				"`print` only — note that other commands in this environment would not see centrs.env (settings itself always reads the real file).",
		},
		{
			flag: "--format",
			valueName: `<${settingsOutputFormats.join("|")}>`,
			description: "Output format for the CLI response.",
		},
		{ flag: "--json", description: "Shortcut for `--format json`." },
		{ flag: "--help", description: "Show this help." },
	],
};

type SettingsSubcommand = SettingsCommand;

interface SettingsCliArgs {
	help?: boolean;
	subcommand: SettingsSubcommand;
	attr?: string;
	value?: string;
	all?: boolean;
	cdbFile?: string;
	cdbPassword?: string;
	cdbPasswordFile?: string;
	skipEnvFile?: boolean;
	format?: SettingsOutputFormat;
}

export function parseSettingsCliArgs(args: readonly string[]): SettingsCliArgs {
	if (helpRequested(args)) {
		return { help: true, subcommand: "print" };
	}
	args = expandEqualsArgs(args, settingsCommand.options);
	const positional: string[] = [];
	let help = false;
	let all = false;
	let cdbFile: string | undefined;
	let cdbPassword: string | undefined;
	let cdbPasswordFile: string | undefined;
	let skipEnvFile = false;
	let format: SettingsOutputFormat | undefined;

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			continue;
		}
		switch (arg) {
			case "--help":
			case "-h":
				help = true;
				break;
			case "--all":
				all = true;
				break;
			case "--cdb-file":
				cdbFile = expectValue(args, ++index, arg, settingsCommand.options);
				break;
			case "--cdb-password":
				cdbPassword = expectValue(args, ++index, arg, settingsCommand.options);
				break;
			case "--cdb-password-file":
				cdbPasswordFile = expectValue(
					args,
					++index,
					arg,
					settingsCommand.options,
				);
				break;
			case "--skip-env-file":
				skipEnvFile = true;
				break;
			case "--format": {
				const value = expectValue(args, ++index, arg, settingsCommand.options);
				if (!settingsOutputFormats.includes(value as SettingsOutputFormat)) {
					throw new Error(
						`--format must be one of ${settingsOutputFormats.join(", ")}; got ${value}.`,
					);
				}
				format = value as SettingsOutputFormat;
				break;
			}
			case "--json":
				format = "json";
				break;
			default:
				// A negative-integer value (e.g. `settings set max-results -1`) looks
				// like a flag but is a legitimate positional — `settings` has no flag
				// shaped like a bare negative number, so this is unambiguous.
				if (arg.startsWith("-") && !/^-\d+$/.test(arg)) {
					throw unknownFlagError("settings", arg, settingsCommand.options);
				}
				positional.push(arg);
				break;
		}
	}

	const result: SettingsCliArgs = {
		help,
		subcommand: "print",
		all,
		cdbFile,
		cdbPassword,
		cdbPasswordFile,
		skipEnvFile,
		format,
	};
	if (help) {
		return result;
	}

	const [rawSub, ...rest] = positional;
	// Bare `centrs settings` (no subcommand at all) behaves like `print`.
	if (rawSub === undefined) {
		return result;
	}

	const subcommands: readonly SettingsSubcommand[] = [
		"print",
		"get",
		"set",
		"reset",
	];
	if (!subcommands.includes(rawSub as SettingsSubcommand)) {
		throw new Error(
			`Unknown settings subcommand: ${rawSub}. Use print, get, set, or reset (or omit the subcommand for print).`,
		);
	}
	result.subcommand = rawSub as SettingsSubcommand;

	if (result.subcommand === "print" || result.subcommand === "reset") {
		if (rest.length > 1) {
			throw new Error(
				`\`centrs settings ${result.subcommand}\` accepts at most one <attr>.`,
			);
		}
		result.attr = rest[0];
	} else if (result.subcommand === "get") {
		if (rest.length !== 1) {
			throw new Error("`centrs settings get` requires exactly one <attr>.");
		}
		result.attr = rest[0];
	} else if (result.subcommand === "set") {
		if (rest.length !== 2) {
			throw new Error("`centrs settings set` requires exactly <attr> <value>.");
		}
		result.attr = rest[0];
		result.value = rest[1];
	}

	// A blank <attr> is the caller's input, so reject it here; after parsing,
	// an untyped throw is reported as internal/* (#587).
	if (result.attr !== undefined && result.attr.trim() === "") {
		throw new Error(
			`\`centrs settings ${result.subcommand}\` requires a non-empty <attr>.`,
		);
	}

	return result;
}

export async function runSettingsCli(args: readonly string[]): Promise<number> {
	let parsed: SettingsCliArgs | undefined;
	let envSnapshot: Record<string, string | undefined> | undefined;
	try {
		parsed = parseSettingsCliArgs(args);
		if (parsed.help) {
			console.log(renderCommandHelp(describeCentrs(), settingsCommand));
			return 0;
		}

		envSnapshot = Bun.env;
		let envelope: SettingsEnvelope<unknown>;
		switch (parsed.subcommand) {
			case "print":
				envelope = await settingsPrint({
					attr: parsed.attr,
					all: parsed.all,
					env: envSnapshot,
					skipEnvFile: parsed.skipEnvFile,
					cdbFile: parsed.cdbFile,
					cdbPassword: parsed.cdbPassword,
					cdbPasswordFile: parsed.cdbPasswordFile,
				});
				break;
			case "get":
				if (!parsed.attr) {
					throw new Error("Missing <attr> for settings get.");
				}
				envelope = await settingsGet({ attr: parsed.attr, env: envSnapshot });
				break;
			case "set":
				if (!parsed.attr || parsed.value === undefined) {
					throw new Error("Missing <attr> <value> for settings set.");
				}
				envelope = await settingsSet({
					attr: parsed.attr,
					value: parsed.value,
					env: envSnapshot,
				});
				break;
			case "reset":
				envelope = await settingsReset({
					attr: parsed.attr,
					env: envSnapshot,
				});
				break;
			default:
				throw new Error("Unreachable settings subcommand.");
		}

		const format = parsed.format ?? "text";
		console.log(renderSettingsEnvelope(envelope, format));
		if (format === "text") printTextNotes(envelope);
		return 0;
	} catch (error) {
		const format = parsed?.format ?? inferSettingsFormat(args);
		const settingsFile = defaultSettingsPath(envSnapshot ?? Bun.env);
		const summary = error instanceof Error ? error.message : String(error);
		// Only argument parsing reports the caller's input. Once the arguments
		// parsed, an untyped throw (a core or renderer fault) is a centrs bug,
		// not something `--help` can fix (#587).
		const centrsError = asCentrsError(
			error,
			parsed === undefined
				? {
						code: "input/invalid-command",
						summary,
						remediation:
							"Use `centrs settings --help` to inspect the supported subcommands and flags.",
					}
				: {
						code: "internal/settings-failed",
						summary,
						remediation:
							"This is a centrs bug; re-run with `--json` and report the command and the error.",
					},
		);
		const envelope = buildSettingsErrorEnvelope(
			parsed?.subcommand ?? "print",
			settingsFile,
			[],
			centrsError,
		);
		if (format === "json" || format === "yaml") {
			console.error(renderSettingsEnvelope(envelope, format));
		} else {
			console.error(formatCentrsErrorText(centrsError));
			printTextNotes(envelope);
		}
		return 1;
	}
}

function inferSettingsFormat(args: readonly string[]): SettingsOutputFormat {
	return inferCliFormat(
		args,
		settingsCommand.options,
		settingsOutputFormats,
		"text",
	);
}
