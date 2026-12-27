import { fanoutExitCode } from "../core/fanout.ts";
import {
	asCentrsError,
	CentrsError,
	formatCentrsErrorText,
} from "../errors.ts";
import {
	buildExecuteErrorEnvelope,
	type ExecuteOutputFormat,
	type ExecuteRequest,
	executeEnvelope,
	executeOutputFormats,
	executeVerboseLines,
	renderExecuteEnvelope,
} from "../execute.ts";
import {
	buildExecuteCmrErrorEnvelope,
	executeCmr,
	renderExecuteCmrEnvelope,
} from "../execute-cmr.ts";
import {
	buildExecuteFanoutErrorEnvelope,
	executeFanout,
	renderExecuteFanoutEnvelope,
} from "../execute-fanout.ts";
import { describeCentrs } from "../index.ts";
import { assertNoQuickchrOverrideConflict } from "../resolver/index.ts";
import {
	type CliCommandMetadata,
	expandEqualsArgs,
	expectValue,
	helpRequested,
	inferCliFormat,
	printTextHeader,
	printTextNotes,
	rejectFlagsAfterSeparator,
	renderCommandHelp,
	unknownFlagError,
} from "./common.ts";
import {
	buildTargetSelectionTips,
	cdbFileFromArgs,
	formatTipsText,
	isMissingTargetError,
	missingTargetError,
	withTips,
} from "./missing-target.ts";
import {
	assertQuickchrExclusive,
	buildTargetSelection,
	consumeSelectionFlag,
	emptySelectionFlags,
	hasTargetSelector,
	isFanoutMode,
	type SelectionFlags,
	selectionCommandOptions,
} from "./selection.ts";

export const executeCommand: CliCommandMetadata = {
	name: "execute",
	usage:
		"centrs execute <target> <command> [flags] | centrs execute <target...> -- <command> [flags] | centrs execute --host <host|url> [--] <command> [flags] | centrs execute --group <name> <command> [flags]",
	summary:
		"Run a RouterOS read or write command via native API, REST, SSH, or mac-telnet.",
	options: [
		{
			flag: "--via",
			valueName: "<protocol>",
			description:
				"Pin the transport (native-api, rest-api, ssh or mac-telnet), with no fallback. `rest`, `http` (`www`), `https` (`www-ssl`), `api` and `api-ssl` are aliases; `http`, `https` and `api-ssl` also pin TLS off or on. Default native-api, falling back to rest-api when the API service cannot be reached (never with `--cmr`); an `http(s)://` target or port 80/443 means rest-api, any other given port native-api with no fallback, and a bare MAC target mac-telnet.",
		},
		...selectionCommandOptions,
		{
			flag: "--cmr",
			description:
				"Run on CMR clients through their controller: the <target> is the controller (RouterOS 7.26beta1+, `cmr` package). Needs `--labels`; native-api or rest-api only.",
		},
		{
			flag: "--labels",
			valueName: "<expr>",
			description:
				"With `--cmr`: RouterOS label expression selecting clients (comma list; plain = OR, `+` AND, `-` AND NOT, `all`).",
		},
		{
			flag: "--host",
			valueName: "<host|url>",
			description:
				"Host or base URL to dial. With no <target> it is the target (no CDB lookup); with one it overrides the resolved host.",
		},
		{
			flag: "--port",
			valueName: "<port>",
			description: "Override the resolved management port.",
		},
		{
			flag: "--username / --user / -u",
			valueName: "<name>",
			description:
				"RouterOS username (aliases `--user`, `-u`). Falls back to `CENTRS_USERNAME`.",
		},
		{
			flag: "--password",
			valueName: "<secret>",
			description: "RouterOS password. Falls back to `CENTRS_PASSWORD`.",
		},
		{
			flag: "--password-file",
			valueName: "<path>",
			description:
				"Read the RouterOS password from a file (one trailing newline ignored). Falls back to `CENTRS_PASSWORD_FILE`; outranks CDB records like `--password`. Conflicts with `--password`.",
		},
		{
			flag: "--ssh-key",
			valueName: "<path>",
			description:
				"`--via ssh`: explicit private-key path. Falls back to `CENTRS_SSH_KEY` / the `ssh-agent`.",
		},
		{
			flag: "--insecure",
			description:
				"Disable SSH host-key verification (`--via ssh`: accepts changed/impersonated keys, not just new) or accept a self-signed `api-ssl` TLS cert. Default verifies.",
		},
		{
			flag: "--cdb-file",
			valueName: "<path>",
			description: "Read target credentials from a WinBox CDB file.",
		},
		{
			flag: "--cdb-password",
			valueName: "<password>",
			description: "Decrypt an encrypted WinBox CDB file.",
		},
		{
			flag: "--cdb-password-file",
			valueName: "<path>",
			description:
				"Read the CDB password from a file (one trailing newline ignored), e.g. a container secret under /run/secrets. Read on each CDB load; falls back to `CENTRS_CDB_PASSWORD_FILE`. Conflicts with `--cdb-password`.",
		},
		{
			flag: "--match",
			valueName: "<user=name|target=addr|record-type>",
			description:
				"Pick one of several CDB records saved for <router> (as `devices show --match`); single target only.",
		},
		{
			flag: "--resolve",
			valueName: "<none|arp>",
			description:
				"Resolve a MAC-address target to an IP via the host ARP cache (default none).",
		},
		{
			flag: "--timeout",
			valueName: "<duration>",
			description: "Per-request timeout (for REST, max 60s).",
		},
		{
			flag: "--validate / --no-validate",
			description:
				"Run offline analysis, then RouterOS :parse, plus `/console/inspect` for structured commands over native API/REST (default true; `--validate=false` disables both stages).",
		},
		{
			flag: "--yes",
			description:
				"Confirm write-shaped add/set/remove commands in non-interactive runs.",
		},
		{
			flag: "--max-results",
			valueName: "<bytes>",
			description: "Fail if the rendered envelope exceeds this byte budget.",
		},
		{
			flag: "--format",
			valueName: "<text|json|yaml>",
			description:
				"Output format for the CLI response. Defaults to text; use --json or --format json for the structured envelope.",
		},
		{
			flag: "--json",
			description: "Shortcut for `--format json`.",
		},
		{
			flag: "--verbose",
			description: "Include additional context in text output, on stderr.",
		},
		{
			flag: "--",
			description:
				"End centrs option parsing: every following token is the literal RouterOS command (e.g. `-- /interface print where disabled=yes`). Put centrs flags before it; one of execute's own long flags after it is refused as `usage/flag-after-separator`.",
		},
	],
};

interface ExecuteCliArgs extends ExecuteRequest {
	help?: boolean;
	cmr?: boolean;
	labels?: string;
	format?: ExecuteOutputFormat;
	selectionFlags?: SelectionFlags;
	targetPositionals?: readonly string[];
}

export function parseExecuteCliArgs(args: readonly string[]): ExecuteCliArgs {
	if (helpRequested(args)) {
		return { command: "", help: true };
	}
	args = expandEqualsArgs(args, executeCommand.options);
	rejectFlagsAfterSeparator("execute", args, executeCommand.options);
	const parsed: ExecuteCliArgs = { command: "" };
	const selectionFlags = emptySelectionFlags();
	const positional: string[] = [];
	const afterDashDash: string[] = [];
	let endOfOptions = false;

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			continue;
		}
		// A bare `--` ends centrs option parsing: every later token is part of the
		// literal RouterOS command, even flag-shaped ones. Lets a command carry
		// tokens like `--` / `-foo` (or a value that looks like a flag) without the
		// parser claiming them. `--` itself is consumed, not added to the command.
		if (endOfOptions) {
			afterDashDash.push(arg);
			continue;
		}
		if (arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (arg.startsWith("--validate=")) {
			parsed.validate = parseBooleanFlag(arg.slice("--validate=".length), arg);
			continue;
		}
		switch (arg) {
			case "--help":
			case "-h":
				parsed.help = true;
				break;
			case "--json":
				parsed.format = "json";
				break;
			case "--verbose":
				parsed.verbose = true;
				break;
			case "--yes":
				parsed.yes = true;
				break;
			case "--cmr":
				parsed.cmr = true;
				break;
			case "--labels":
				parsed.labels = expectValue(args, ++index, arg, executeCommand.options);
				break;
			case "--validate":
				parsed.validate = true;
				break;
			case "--no-validate":
				parsed.validate = false;
				break;
			case "--via":
				parsed.via = expectValue(args, ++index, arg, executeCommand.options);
				break;
			case "--host":
				parsed.host = expectValue(args, ++index, arg, executeCommand.options);
				break;
			case "--port":
				parsed.port = parseIntegerFlag(
					expectValue(args, ++index, arg, executeCommand.options),
					arg,
				);
				break;
			case "--user":
			case "-u":
			case "--username":
				parsed.username = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--password":
				parsed.password = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--password-file":
				parsed.passwordFile = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--ssh-key":
				parsed.sshKey = expectValue(args, ++index, arg, executeCommand.options);
				break;
			case "--insecure":
				parsed.insecure = true;
				break;
			case "--cdb-file":
				parsed.cdbFile = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--cdb-password":
				parsed.cdbPassword = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--cdb-password-file":
				parsed.cdbPasswordFile = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--match":
				parsed.match = expectValue(args, ++index, arg, executeCommand.options);
				break;
			case "--resolve":
				parsed.resolve = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--timeout":
				parsed.timeout = expectValue(
					args,
					++index,
					arg,
					executeCommand.options,
				);
				break;
			case "--max-results":
				parsed.maxResultsBytes = parseIntegerFlag(
					expectValue(args, ++index, arg, executeCommand.options),
					arg,
				);
				break;
			case "--format": {
				const value = expectValue(args, ++index, arg, executeCommand.options);
				if (!executeOutputFormats.includes(value as ExecuteOutputFormat)) {
					throw new Error(
						`--format must be one of ${executeOutputFormats.join(", ")}; got ${value}.`,
					);
				}
				parsed.format = value as ExecuteOutputFormat;
				break;
			}
			default: {
				const consumed = consumeSelectionFlag(
					args,
					index,
					selectionFlags,
					executeCommand.options,
				);
				if (consumed !== null) {
					index = consumed;
					break;
				}
				if (arg.startsWith("-")) {
					throw unknownFlagError("execute", arg, executeCommand.options);
				}
				positional.push(arg);
				break;
			}
		}
	}

	parsed.selectionFlags = selectionFlags;
	// Positional boundary for execute (see `docs/CONSTITUTION.md` → Target selection):
	//   - `--` present: targets are the positionals BEFORE it, command is AFTER it.
	//   - selector flag (or `--quickchr`) present, no `--`: every positional is the
	//     command (targets come from the flag).
	//   - `--host` flag with a lone positional, no `--`: that positional is the
	//     command and `--host` stands in for `<router>` (#428). Two or more keep
	//     the legacy split, so `execute <mac> <cmd> --host <udp-endpoint>` (the
	//     mac-telnet delivery override) still parses. `CENTRS_HOST` never counts.
	//   - otherwise (no `--`, no selector): legacy single-target split — first
	//     positional is the target, the rest is the command. Multiple positional
	//     targets therefore REQUIRE `--`.
	const hasSelector = hasTargetSelector(selectionFlags);
	if (endOfOptions) {
		parsed.targetPositionals = positional;
		parsed.command = afterDashDash.join(" ");
	} else if (hasSelector) {
		parsed.targetPositionals = [];
		parsed.command = positional.join(" ");
	} else if (parsed.host !== undefined && positional.length === 1) {
		parsed.targetPositionals = [];
		parsed.command = positional[0] ?? "";
	} else {
		parsed.targetPositionals =
			positional[0] !== undefined ? [positional[0]] : [];
		parsed.command = positional.slice(1).join(" ");
	}
	parsed.targetInput = parsed.targetPositionals[0];
	parsed.stdinIsTty = process.stdin.isTTY;
	return parsed;
}

export async function runExecuteCli(args: readonly string[]): Promise<number> {
	let parsed: ExecuteCliArgs | undefined;
	try {
		parsed = parseExecuteCliArgs(args);
		if (parsed.help) {
			console.log(renderCommandHelp(describeCentrs(), executeCommand));
			return 0;
		}

		// Fan-out mode (a selector flag, or >1 positional target before `--`) has its
		// own envelope shape, single up-front write-confirm, and granular exit code.
		const selectionFlags = parsed.selectionFlags ?? emptySelectionFlags();
		const targetPositionals = parsed.targetPositionals ?? [];
		assertQuickchrExclusive(selectionFlags, targetPositionals.length);
		// Direct connection overrides conflict with `--quickchr` globally: reject
		// before fan-out dispatch so a repeated `--quickchr` gets one usage error
		// (exit 1), never per-member failures. The resolver re-checks for library
		// callers.
		if (selectionFlags.quickchr.length > 0) {
			assertNoQuickchrOverrideConflict(
				parsed,
				selectionFlags.quickchr[0] ?? "",
			);
		}
		if (parsed.cmr || parsed.labels !== undefined) {
			return await runExecuteCmrCli(
				parsed,
				selectionFlags,
				targetPositionals,
				args,
			);
		}
		if (isFanoutMode(selectionFlags, targetPositionals.length)) {
			return await runExecuteFanoutCli(
				parsed,
				selectionFlags,
				targetPositionals,
				args,
			);
		}
		// A single `--quickchr <name>` is single-target mode: the machine name is
		// the target (resolved from the live descriptor inside the resolver).
		if (selectionFlags.quickchr.length === 1) {
			parsed.quickchr = selectionFlags.quickchr[0];
		}

		// No positional at all: lead with the missing-target guidance (CDB picker /
		// discover) rather than the missing-command error — there is nothing to run
		// without a device. A lone positional is treated as the target, so the
		// "requires a command" path still fires for `execute <target>`. The
		// `--host` flag is a target of its own, with no CDB lookup.
		if (
			!parsed.targetInput &&
			parsed.quickchr === undefined &&
			parsed.host === undefined
		) {
			throw missingTargetError({
				command: "execute",
				summary: "`centrs execute` requires a <target> and a RouterOS command.",
				remediation:
					'Pass the router host/identity then the command, e.g. `centrs execute 192.0.2.10 "/system/resource/print"`, or name the host with `--host <host|url>`.',
			});
		}

		const envelope = await executeEnvelope(parsed);
		const resolvedFormat =
			(
				envelope.meta.operation as {
					request?: { format?: ExecuteOutputFormat };
				}
			)?.request?.format ??
			parsed.format ??
			"text";
		const text = resolvedFormat === "text";
		if (text && parsed.verbose) {
			printTextHeader(executeVerboseLines(envelope));
		}
		const rendered = renderExecuteEnvelope(envelope, resolvedFormat, {
			verbose: parsed.verbose,
		});
		if (envelope.ok) {
			console.log(rendered);
		} else {
			console.error(rendered);
		}
		if (text) printTextNotes(envelope);
		return envelope.ok ? 0 : 1;
	} catch (error) {
		// Parse/usage errors land here too: surface them through the same typed
		// envelope as every other runner (no raw message, no exit code 2).
		const format = inferExecuteFormat(args, parsed);
		const tips = isMissingTargetError(error)
			? await buildTargetSelectionTips({
					cdbFile:
						parsed?.cdbFile ?? cdbFileFromArgs(args, executeCommand.options),
					env: Bun.env,
				})
			: [];
		if (format === "json" || format === "yaml") {
			const envelope = withTips(
				buildExecuteErrorEnvelope(parsed ?? { command: "" }, error),
				tips,
			);
			console.error(
				renderExecuteEnvelope(envelope, format, {
					verbose: parsed?.verbose ?? false,
				}),
			);
		} else {
			console.error(
				formatCentrsErrorText(
					asCentrsError(error, {
						code: "input/invalid-command",
						summary: error instanceof Error ? error.message : String(error),
						remediation:
							"Use `centrs execute --help` to inspect the supported command shape and flags.",
					}),
					{ verbose: parsed?.verbose ?? args.includes("--verbose") },
				) + formatTipsText(tips),
			);
		}
		return 1;
	}
}

async function runExecuteFanoutCli(
	parsed: ExecuteCliArgs,
	selectionFlags: SelectionFlags,
	targetPositionals: readonly string[],
	args: readonly string[],
): Promise<number> {
	const selection = buildTargetSelection(selectionFlags, targetPositionals);
	const format = inferExecuteFormat(args, parsed);
	try {
		const envelope = await executeFanout(
			parsed,
			selection,
			Bun.env,
			{},
			{
				concurrency: selectionFlags.concurrency,
				allowAdhoc: true,
			},
		);
		const resolvedFormat = envelope.meta.operation?.request.format ?? format;
		console.log(
			renderExecuteFanoutEnvelope(envelope, resolvedFormat, {
				verbose: parsed.verbose ?? false,
			}),
		);
		// Granular exit contract: 0 all-ok / 2 partial / 1 all-failed.
		return fanoutExitCode(envelope);
	} catch (error) {
		const envelope = buildExecuteFanoutErrorEnvelope(parsed, error);
		console.error(
			renderExecuteFanoutEnvelope(envelope, format, {
				verbose: parsed.verbose ?? false,
			}),
		);
		return 1;
	}
}

/**
 * `execute --cmr`: the single target is the CMR controller; `--labels` picks
 * the clients. Fan-out selectors would mix two selection sources, so they are
 * refused rather than combined (#450).
 */
async function runExecuteCmrCli(
	parsed: ExecuteCliArgs,
	selectionFlags: SelectionFlags,
	targetPositionals: readonly string[],
	args: readonly string[],
): Promise<number> {
	const format = inferExecuteFormat(args, parsed);
	const controller = new AbortController();
	// First Ctrl-C cancels (unsent members become `cmr/cancelled`); a second
	// one exits at once in case a controller call does not end promptly.
	const onSigint = (): void => {
		if (controller.signal.aborted) process.exit(130);
		controller.abort();
	};
	process.on("SIGINT", onSigint);
	try {
		if (!parsed.cmr) {
			throw new CentrsError({
				code: "usage/conflicting-flags",
				summary:
					"`--labels` selects CMR clients and only applies with `--cmr`.",
				remediation:
					"Add `--cmr` and name the controller as the target, or drop `--labels`.",
			});
		}
		if (
			hasTargetSelector({ ...selectionFlags, quickchr: [] }) ||
			selectionFlags.quickchr.length > 1 ||
			targetPositionals.length > 1
		) {
			throw new CentrsError({
				code: "usage/conflicting-flags",
				summary:
					"`--cmr` takes one controller target; CDB fan-out selectors and several targets cannot be combined with it.",
				remediation:
					"Name one controller (a positional, `--host` or one `--quickchr`) and pick clients with `--labels`.",
				context: {
					positionals: targetPositionals.length,
					quickchr: selectionFlags.quickchr.length,
				},
			});
		}
		if (selectionFlags.quickchr.length === 1) {
			parsed.quickchr = selectionFlags.quickchr[0];
		}
		if (
			!parsed.targetInput &&
			parsed.quickchr === undefined &&
			parsed.host === undefined
		) {
			throw missingTargetError({
				command: "execute",
				summary:
					"`centrs execute --cmr` requires the CMR controller as its <target>.",
				remediation:
					'Name the controller, e.g. `centrs execute ctl --cmr --labels all -- ":put ok"`.',
			});
		}
		const envelope = await executeCmr({
			...parsed,
			labels: parsed.labels ?? "",
			concurrency: selectionFlags.concurrency,
			signal: controller.signal,
		});
		const resolvedFormat = envelope.meta.operation?.request.format ?? format;
		console.log(
			renderExecuteCmrEnvelope(envelope, resolvedFormat, {
				verbose: parsed.verbose ?? false,
			}),
		);
		return fanoutExitCode(envelope);
	} catch (error) {
		console.error(
			renderExecuteCmrEnvelope(
				buildExecuteCmrErrorEnvelope(
					{ targetInput: parsed.targetInput, via: parsed.via },
					error,
				),
				format,
				{
					verbose: parsed.verbose ?? false,
				},
			),
		);
		return 1;
	} finally {
		process.off("SIGINT", onSigint);
	}
}

/**
 * The output format for an error that may have struck before parsing finished.
 * Reads the argv the way the parser does: only tokens before `--` (after it is
 * RouterOS input), last format flag wins, and a value-taking flag's value is
 * skipped, so `--format yaml -- '/x' --json` renders YAML.
 */
function inferExecuteFormat(
	args: readonly string[],
	parsed?: ExecuteCliArgs,
): ExecuteOutputFormat {
	if (parsed?.format) {
		return parsed.format;
	}
	return inferCliFormat(
		args,
		executeCommand.options,
		executeOutputFormats,
		"text",
	);
}

function parseIntegerFlag(value: string, flag: string): number {
	const parsed = Number.parseInt(value, 10);
	if (!Number.isInteger(parsed)) {
		throw new Error(`${flag} must be an integer; got ${value}.`);
	}
	return parsed;
}

function parseBooleanFlag(value: string, flag: string): boolean {
	if (["true", "1", "yes", "on"].includes(value.toLowerCase())) {
		return true;
	}
	if (["false", "0", "no", "off"].includes(value.toLowerCase())) {
		return false;
	}
	throw new Error(`${flag} must be true or false; got ${value}.`);
}
