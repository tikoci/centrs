/**
 * `centrs discover` CLI surface: command metadata, arg parsing, dispatch, and
 * error-to-envelope rendering. `discover` listens for MNDP neighbor
 * announcements and, with `--save`, persists them into the CDB through the
 * shared `devices` write layer.
 */

import {
	DISCOVER_DEFAULT_TIMEOUT_MS,
	type DiscoverOptions,
	type DiscoverOutputFormat,
	discover,
	discoverOutputFormats,
	MNDP_PORT,
	renderDiscoverEnvelope,
} from "../discover.ts";
import { asCentrsError, formatCentrsErrorText } from "../errors.ts";
import { describeCentrs, parseDuration } from "../index.ts";
import {
	type CliCommandMetadata,
	expandEqualsArgs,
	expectValue,
	helpRequested,
	printTextNotes,
	renderCommandHelp,
	unknownFlagError,
} from "./common.ts";

export const discoverCommand: CliCommandMetadata = {
	name: "discover",
	usage: "centrs discover [--timeout 15s] [--save] [flags]",
	summary:
		"Discover RouterOS neighbors over MNDP and optionally save them into the CDB.",
	options: [
		{
			flag: "--timeout",
			valueName: "<ms|15s>",
			description: "Listen window before results are returned. Default 15s.",
		},
		{
			flag: "--save",
			description:
				"Persist discovered neighbors into the CDB (`group=discovered`, `source=mndp`).",
		},
		{
			flag: "--group",
			valueName: "<name>",
			description: "`--save` group for new entries. Default `discovered`.",
		},
		{
			flag: "--port",
			valueName: "<port>",
			description: "UDP port to bind for MNDP. Default 5678.",
		},
		{
			flag: "--cdb-file",
			valueName: "<path>",
			description:
				"`--save` CDB path override (default `~/.config/tikoci/winbox.cdb`).",
		},
		{
			flag: "--cdb-password",
			valueName: "<secret>",
			description:
				"`--save` password for an encrypted CDB. Used to decrypt the existing CDB and re-encrypt on write.",
		},
		{
			flag: "--cdb-password-file",
			valueName: "<path>",
			description:
				"Read the CDB password from a file (one trailing newline ignored), e.g. a container secret under /run/secrets. Read on each CDB load; falls back to `CENTRS_CDB_PASSWORD_FILE`. Conflicts with `--cdb-password`.",
		},
		{
			flag: "--format",
			valueName: `<${discoverOutputFormats.join("|")}>`,
			description: "Output format for the CLI response.",
		},
		{
			flag: "--json",
			description: "Shortcut for `--format json`.",
		},
	],
};

interface DiscoverCliArgs {
	help?: boolean;
	timeoutMs?: number;
	save?: boolean;
	group?: string;
	port?: number;
	cdbFile?: string;
	cdbPassword?: string;
	cdbPasswordFile?: string;
	format?: DiscoverOutputFormat;
}

export function parseDiscoverCliArgs(args: readonly string[]): DiscoverCliArgs {
	if (helpRequested(args)) {
		return { help: true };
	}
	args = expandEqualsArgs(args, discoverCommand.options);
	const parsed: DiscoverCliArgs = {};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			continue;
		}
		switch (arg) {
			case "--help":
			case "-h":
				parsed.help = true;
				break;
			case "--timeout":
				parsed.timeoutMs = parseDuration(
					expectValue(args, ++index, arg, discoverCommand.options),
				);
				break;
			case "--save":
				parsed.save = true;
				break;
			case "--group":
				parsed.group = expectValue(args, ++index, arg, discoverCommand.options);
				break;
			case "--port": {
				const value = expectValue(args, ++index, arg, discoverCommand.options);
				const port = Number.parseInt(value, 10);
				if (!Number.isInteger(port) || port < 0 || port > 65535) {
					throw new Error(`--port must be an integer 0-65535; got ${value}.`);
				}
				parsed.port = port;
				break;
			}
			case "--cdb-file":
				parsed.cdbFile = expectValue(
					args,
					++index,
					arg,
					discoverCommand.options,
				);
				break;
			case "--cdb-password":
				parsed.cdbPassword = expectValue(
					args,
					++index,
					arg,
					discoverCommand.options,
				);
				break;
			case "--cdb-password-file":
				parsed.cdbPasswordFile = expectValue(
					args,
					++index,
					arg,
					discoverCommand.options,
				);
				break;
			case "--format": {
				const value = expectValue(args, ++index, arg, discoverCommand.options);
				if (!discoverOutputFormats.includes(value as DiscoverOutputFormat)) {
					throw new Error(
						`--format must be one of ${discoverOutputFormats.join(", ")}; got ${value}.`,
					);
				}
				parsed.format = value as DiscoverOutputFormat;
				break;
			}
			case "--json":
				parsed.format = "json";
				break;
			default:
				if (arg.startsWith("-")) {
					throw unknownFlagError("discover", arg, discoverCommand.options);
				}
				throw new Error(
					`\`centrs discover\` does not accept positional arguments; got: ${arg}.`,
				);
		}
	}
	return parsed;
}

/**
 * A 15s passive listen looks like a hang on an interactive terminal, so print a
 * one-line progress note to **stderr** for the human-facing text format on a
 * TTY. Skipped when piped/redirected (not a TTY) and for the `--format
 * json|yaml` structured modes, so machine consumers never see it. stderr is the
 * sanctioned channel for discover scan progress (`docs/CONSTITUTION.md` → Result
 * envelope).
 */
function emitDiscoverProgress(
	options: DiscoverOptions,
	format: DiscoverOutputFormat | undefined,
): void {
	if (format === "json" || format === "yaml" || !process.stderr.isTTY) {
		return;
	}
	const windowMs = options.timeoutMs ?? DISCOVER_DEFAULT_TIMEOUT_MS;
	const port = options.port ?? MNDP_PORT;
	const hint = options.save ? "" : " (add --save to populate the CDB)";
	process.stderr.write(
		`Listening for MNDP neighbors for ${Math.round(windowMs / 1000)}s on UDP ${port}…${hint}\n`,
	);
}

export async function runDiscoverCli(args: readonly string[]): Promise<number> {
	let parsed: DiscoverCliArgs | undefined;
	try {
		parsed = parseDiscoverCliArgs(args);
		if (parsed.help) {
			console.log(renderCommandHelp(describeCentrs(), discoverCommand));
			return 0;
		}

		const options: DiscoverOptions = {
			timeoutMs: parsed.timeoutMs,
			save: parsed.save,
			group: parsed.group,
			port: parsed.port,
			cdbFile: parsed.cdbFile,
			cdbPassword: parsed.cdbPassword,
			cdbPasswordFile: parsed.cdbPasswordFile,
			env: Bun.env,
		};
		emitDiscoverProgress(options, parsed.format);
		const envelope = await discover(options);
		const format = parsed.format ?? "text";
		const rendered = renderDiscoverEnvelope(envelope, format);
		if (envelope.ok) {
			console.log(rendered);
			if (format === "text") printTextNotes(envelope);
			return 0;
		}
		console.error(
			format === "json" || format === "yaml"
				? rendered
				: formatCentrsErrorText(envelope.error),
		);
		if (format === "text") printTextNotes(envelope);
		return 1;
	} catch (error) {
		const centrsError = asCentrsError(error, {
			code: "input/invalid-command",
			summary: error instanceof Error ? error.message : String(error),
			remediation:
				"Use `centrs discover --help` to inspect the supported flags.",
		});
		console.error(formatCentrsErrorText(centrsError));
		return 1;
	}
}
