/**
 * `centrs retrieve` CLI surface: command metadata, arg parsing, dispatch, and
 * error-to-envelope rendering. Behavior, flags, exit codes, and output are
 * unchanged from the former monolithic `cli.ts`.
 */

import {
	asCentrsError,
	CentrsError,
	formatCentrsErrorText,
} from "../errors.ts";
import {
	buildRetrieveErrorEnvelope,
	buildRetrieveErrorEnvelopeFromResolved,
	buildRetrieveFanoutErrorEnvelope,
	describeCentrs,
	fanoutExitCode,
	isStreamDataLine,
	type ResolvedRetrieveRequest,
	type RetrieveOutputFormat,
	type RetrieveRequest,
	renderRetrieveEnvelope,
	renderRetrieveFanoutEnvelope,
	renderRetrieveStreamLine,
	resolveRetrieveOutputFormat,
	retrieve,
	retrieveFanout,
	retrieveFollow,
	retrieveOutputFormats,
	retrieveSample,
	retrieveVerboseLines,
	retrieveWait,
	type ValidationTrace,
	validateRetrieveRequestShape,
} from "../index.ts";
import { assertNoQuickchrOverrideConflict } from "../resolver/index.ts";
import {
	type CliCommandMetadata,
	expandEqualsArgs,
	expectValue,
	helpRequested,
	inferCliFormat,
	printTextHeader,
	printTextNotes,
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
	isFanoutMode,
	type SelectionFlags,
	selectionCommandOptions,
} from "./selection.ts";

export const retrieveCommand: CliCommandMetadata = {
	name: "retrieve",
	usage:
		"centrs retrieve <target> <routeros-path> [flags] | centrs retrieve <target...> <routeros-path> [flags] | centrs retrieve --host <host|url> <routeros-path> [flags] | centrs retrieve --group <name> <routeros-path> [flags]",
	summary:
		"Read RouterOS values through the shared core using the selected protocol.",
	options: [
		{
			flag: "--via",
			valueName: "<protocol>",
			description:
				"Pin the transport, with no fallback. `rest`, `http` (`www`), `https` (`www-ssl`), `api` and `api-ssl` are aliases; `http`, `https` and `api-ssl` also pin TLS off or on. Default native-api, falling back to rest-api when the API service cannot be reached (never under `--follow`); an `http(s)://` target or port 80/443 means rest-api, and any other given port native-api with no fallback.",
		},
		...selectionCommandOptions,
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
			flag: "--timeout",
			valueName: "<ms|5s>",
			description:
				"Per-request timeout, separate from --wait's overall deadline. REST currently rejects values above 60s.",
		},
		{
			flag: "--attribute",
			valueName: "<name>",
			description: "Project one attribute. May be repeated.",
		},
		{
			flag: "--attributes",
			valueName: "<a,b>",
			description: "Project a comma-separated attribute list.",
		},
		{
			flag: "--all-attributes",
			description: "Request the RouterOS detail/all-attributes shape.",
		},
		{
			flag: "--list-attributes / --list",
			description:
				"List inspect-derived attributes without running the data call.",
		},
		{
			flag: "--query / --filter",
			valueName: "<expr>",
			description:
				"Row filter written as after `print where` (`disabled`, `mtu>=1500 and !dynamic`), run on the router as an API query; repeatable, AND-ed. No `~` or `in`.",
		},
		{
			flag: "--follow",
			description:
				"Keep the menu's rows current over native-api `listen`: a `started` line, snapshot frames, a `synced` line, then a line per change, then a summary (NDJSON for json/yaml/ndjson). Single target, list menus whose print takes follow-only.",
		},
		{
			flag: "--sample",
			valueName: "<interval>",
			description:
				"Read the menu again every interval (with a unit, e.g. `5s`): a `started` line, one line per complete read, then a summary. With --wait, sets polling cadence and returns one final envelope. Sees counters and state listen never reports. Single target; rest-api or native-api.",
		},
		{
			flag: "--wait",
			valueName: "<deadline>",
			description:
				"Wait for a successful read or a condition until this overall deadline, with a unit (e.g. `2m`). Retries refused, closed, reset and timed-out connections and a down or unreachable host; other errors fail at once. One final envelope; single target.",
		},
		{
			flag: "--until",
			valueName: "<expr>",
			description:
				"With --wait: succeed when any selected row matches this --query grammar predicate; repeatable, AND-ed. Returns the matching rows. Already true succeeds on the initial read.",
		},
		{
			flag: "--until-empty",
			description:
				"With --wait: succeed on a completed read with zero rows selected by --query. Silence and failed reads never satisfy it.",
		},
		{
			flag: "--sweep",
			valueName: "<duration>",
			description:
				"`--follow` only: how often a membership sweep finds removals RouterOS does not send, including silent exits from --query. Needs a unit; default `10s`; `0` turns it off.",
		},
		{
			flag: "--count",
			valueName: "<n>",
			description:
				"`--follow`: stop after N live changes (snapshot frames and `synced` do not count). `--sample`: stop after N samples.",
		},
		{
			flag: "--duration",
			valueName: "<duration>",
			description:
				"`--follow`/`--sample`: stop after this wall-clock window (e.g. `30s`), counted from the end of validation.",
		},
		{
			flag: "--format",
			valueName: `<${retrieveOutputFormats.join("|")}>`,
			description:
				"Output format for the CLI response. Defaults to text; use --json or --format json for the structured envelope. `ndjson` prints each envelope as one compact line.",
		},
		{
			flag: "--json",
			description: "Shortcut for `--format json`.",
		},
		{
			flag: "--max-results",
			valueName: "<bytes>",
			description:
				"Fail instead of printing output larger than the given byte budget.",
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
			flag: "--validate / --no-validate",
			description: "Enable or disable inspect-backed preflight validation.",
		},
		{
			flag: "--verbose",
			description: "Show resolved setting sources in text output, on stderr.",
		},
	],
};

type RetrieveCliArgs = RetrieveRequest & {
	help?: boolean;
	selectionFlags?: SelectionFlags;
	targetPositionals?: readonly string[];
};

export async function runRetrieveCli(args: readonly string[]): Promise<number> {
	let request: RetrieveCliArgs | undefined;
	let resolved: ResolvedRetrieveRequest | undefined;
	const trace: ValidationTrace = {};

	try {
		request = parseRetrieveCliArgs(args);
		if (request.help) {
			console.log(renderCommandHelp(describeCentrs(), retrieveCommand));
			return 0;
		}

		// Fan-out mode (a selector flag present, or >1 positional target) has its own
		// envelope shape and granular exit code; a plain single-target call keeps the
		// single-target envelope.
		const selectionFlags = request.selectionFlags ?? emptySelectionFlags();
		const targetPositionals = request.targetPositionals ?? [];
		if (
			request.wait !== undefined ||
			request.follow ||
			request.sample !== undefined
		) {
			const mode =
				request.wait !== undefined
					? "--wait"
					: request.follow
						? "--follow"
						: "--sample";
			if (isFanoutMode(selectionFlags, targetPositionals.length)) {
				// A value-less `--wait` swallows the next flag and shifts a
				// positional into a second target, so report a flag-value error
				// before the fanout refusal names the wrong mistake (#445). Only
				// here: single-target streams report shape errors as their own
				// stdout envelope.
				validateRetrieveRequestShape(request);
				throw new CentrsError({
					code: "usage/fanout-not-supported",
					summary: `\`retrieve ${mode}\` watches one router and cannot fan out across multiple targets.`,
					remediation: `Watch a single router (no \`--group\`/\`--where\`/\`--all\`/\`--default\`/multiple positionals); run one \`${mode}\` per router to watch several.`,
				});
			}
			return request.wait !== undefined
				? await runRetrieveWaitCli(request, args)
				: await runRetrieveStreamCli(request, args);
		}
		if (isFanoutMode(selectionFlags, targetPositionals.length)) {
			return await runRetrieveFanoutCli(
				request,
				selectionFlags,
				targetPositionals,
				args,
			);
		}

		const envelope = await retrieve(request, Bun.env, {
			trace,
			onResolved: (value) => {
				resolved = value;
			},
		});
		const resolvedFormat =
			(
				envelope.meta.operation as {
					request?: { format?: RetrieveOutputFormat };
				}
			)?.request?.format ?? "text";
		const text = resolvedFormat === "text";
		if (text && request.verbose) {
			printTextHeader(retrieveVerboseLines(envelope));
		}
		console.log(
			renderRetrieveEnvelope(
				envelope as Parameters<typeof renderRetrieveEnvelope>[0],
				resolvedFormat,
				{ verbose: request.verbose },
			),
		);
		if (text) printTextNotes(envelope);
		return 0;
	} catch (error) {
		const format = inferRequestedFormat(args, request);
		const tips = isMissingTargetError(error)
			? await buildTargetSelectionTips({
					cdbFile:
						request?.cdbFile ?? cdbFileFromArgs(args, retrieveCommand.options),
					env: Bun.env,
				})
			: [];
		if (format !== "text") {
			// When parsing failed before a request existed, build the error envelope
			// from an empty request rather than reconstructing positionals from raw
			// args — a credential value (e.g. the token after `--password` /
			// `--cdb-password`) would otherwise be echoed as `meta.target.input`.
			// A failure after resolution keeps the resolved target, via and
			// setting sources (#433).
			const envelope = withTips(
				resolved
					? buildRetrieveErrorEnvelopeFromResolved(resolved, error, trace)
					: buildRetrieveErrorEnvelope(request ?? { path: "" }, error),
				tips,
			);
			console.error(
				renderRetrieveEnvelope(envelope, format, {
					verbose: request?.verbose ?? false,
				}),
			);
		} else {
			console.error(
				formatCentrsErrorText(
					asCentrsError(error, {
						code: "input/invalid-command",
						summary: error instanceof Error ? error.message : String(error),
						remediation:
							"Use `centrs retrieve --help` to inspect the supported command shape and flags.",
					}),
					{
						verbose: request?.verbose ?? args.includes("--verbose"),
					},
				) + formatTipsText(tips),
			);
		}
		return 1;
	}
}

/**
 * Every `--follow`/`--sample` envelope goes to stdout, one per line, errors
 * included; any failure sets exit 1, even after successful lines. In text,
 * stdout is data (#470, #473): only `frame`/`sample` rows go there, and the
 * status lines, tips, warnings and errors go to stderr. Ctrl-C asks for a
 * bounded stop that still ends with a summary.
 */
async function runRetrieveStreamCli(
	request: RetrieveCliArgs,
	args: readonly string[],
): Promise<number> {
	// Resolved once, up front: a config-file `CENTRS_FORMAT` is not in `args`,
	// and follow frame lines carry no request (#462). An invalid format is
	// reported by the stream's own error line, rendered as the args ask.
	const format = await resolveRetrieveOutputFormat(request, Bun.env).catch(() =>
		inferRequestedFormat(args, request),
	);
	const controller = new AbortController();
	const onSigint = (): void => controller.abort();
	process.on("SIGINT", onSigint);
	let exitCode = 0;
	try {
		const stream = request.follow ? retrieveFollow : retrieveSample;
		for await (const envelope of stream(request, Bun.env, {
			signal: controller.signal,
		})) {
			const line = renderRetrieveStreamLine(envelope, format);
			if (format !== "text" || isStreamDataLine(envelope)) {
				console.log(line);
			} else {
				// `started` renders its own tips; the summary repeats them.
				if (line) console.error(line);
				printTextNotes({ warnings: envelope.warnings, tips: [] });
			}
			if (!envelope.ok) exitCode = 1;
		}
	} finally {
		process.off("SIGINT", onSigint);
	}
	return exitCode;
}

async function runRetrieveWaitCli(
	request: RetrieveCliArgs,
	args: readonly string[],
): Promise<number> {
	const controller = new AbortController();
	const onSigint = (): void => controller.abort();
	process.on("SIGINT", onSigint);
	try {
		const envelope = await retrieveWait(request, Bun.env, {
			signal: controller.signal,
		});
		const format =
			envelope.meta.operation?.request.format ??
			inferRequestedFormat(args, request);
		const text = format === "text";
		if (text && request.verbose) {
			printTextHeader(retrieveVerboseLines(envelope));
		}
		console.log(
			renderRetrieveEnvelope(envelope, format, { verbose: request.verbose }),
		);
		if (text) printTextNotes(envelope);
		return envelope.ok ? 0 : 1;
	} finally {
		process.off("SIGINT", onSigint);
	}
}

async function runRetrieveFanoutCli(
	request: RetrieveCliArgs,
	selectionFlags: SelectionFlags,
	targetPositionals: readonly string[],
	args: readonly string[],
): Promise<number> {
	const selection = buildTargetSelection(selectionFlags, targetPositionals);
	const format = inferRequestedFormat(args, request);
	try {
		const envelope = await retrieveFanout(
			request,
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
			renderRetrieveFanoutEnvelope(envelope, resolvedFormat, {
				verbose: request.verbose ?? false,
			}),
		);
		// Granular exit contract: 0 all-ok / 2 partial / 1 all-failed.
		return fanoutExitCode(envelope);
	} catch (error) {
		const envelope = buildRetrieveFanoutErrorEnvelope(request, error);
		console.error(
			renderRetrieveFanoutEnvelope(envelope, format, {
				verbose: request.verbose ?? false,
			}),
		);
		return 1;
	}
}

export function parseRetrieveCliArgs(args: readonly string[]): RetrieveCliArgs {
	if (helpRequested(args)) {
		return { path: "", help: true };
	}
	args = expandEqualsArgs(args, retrieveCommand.options);
	const request: RetrieveCliArgs = {
		path: "",
	};
	const selectionFlags = emptySelectionFlags();
	const positional: string[] = [];

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			continue;
		}
		switch (arg) {
			case "--help":
			case "-h":
				request.help = true;
				break;
			case "--via":
				request.via = expectValue(args, ++index, arg, retrieveCommand.options);
				break;
			case "--host":
				request.host = expectValue(args, ++index, arg, retrieveCommand.options);
				break;
			case "--port":
				request.port = Number.parseInt(
					expectValue(args, ++index, arg, retrieveCommand.options),
					10,
				);
				break;
			case "--user":
			case "-u":
			case "--username":
				request.username = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--password":
				request.password = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--password-file":
				request.passwordFile = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--timeout":
				request.timeout = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--format":
				request.format = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--json":
				request.format = "json";
				break;
			case "--attribute": {
				const value = expectValue(args, ++index, arg, retrieveCommand.options);
				request.attribute = [
					...(Array.isArray(request.attribute) ? request.attribute : []),
					value,
				];
				break;
			}
			case "--attributes":
				request.attributes = [
					...(Array.isArray(request.attributes) ? request.attributes : []),
					expectValue(args, ++index, arg, retrieveCommand.options),
				];
				break;
			case "--all-attributes":
				request.allAttributes = true;
				break;
			case "--list":
			case "--list-attributes":
				request.listAttributes = true;
				break;
			case "--filter":
			case "--query":
				request.query = [
					...[request.query ?? []].flat(),
					expectValue(args, ++index, arg, retrieveCommand.options),
				];
				break;
			case "--max-results":
				request.maxResultsBytes = Number.parseInt(
					expectValue(args, ++index, arg, retrieveCommand.options),
					10,
				);
				break;
			case "--cdb-file":
				request.cdbFile = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--cdb-password":
				request.cdbPassword = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--cdb-password-file":
				request.cdbPasswordFile = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--match":
				request.match = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--resolve":
				request.resolve = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--validate":
				request.validate = true;
				break;
			case "--no-validate":
				request.validate = false;
				break;
			case "--verbose":
				request.verbose = true;
				break;
			case "--follow":
				request.follow = true;
				break;
			case "--sample":
				request.sample = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--sweep":
				request.sweep = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--count":
				request.count = parseCountFlag(
					expectValue(args, ++index, arg, retrieveCommand.options),
				);
				break;
			case "--duration":
				request.duration = expectValue(
					args,
					++index,
					arg,
					retrieveCommand.options,
				);
				break;
			case "--wait":
				request.wait = expectValue(args, ++index, arg, retrieveCommand.options);
				break;
			case "--until":
				request.until = [
					...[request.until ?? []].flat(),
					expectValue(args, ++index, arg, retrieveCommand.options),
				];
				break;
			case "--until-empty":
				request.untilEmpty = true;
				break;
			default: {
				const consumed = consumeSelectionFlag(
					args,
					index,
					selectionFlags,
					retrieveCommand.options,
				);
				if (consumed !== null) {
					index = consumed;
					break;
				}
				if (arg.startsWith("-")) {
					throw unknownFlagError("retrieve", arg, retrieveCommand.options);
				}
				positional.push(arg);
				break;
			}
		}
	}

	request.selectionFlags = selectionFlags;

	if (request.help) {
		return request;
	}

	// api/retrieve positional boundary: the FINAL positional is the routeros-path;
	// every preceding positional is a fan-out target.
	const path = positional.at(-1) ?? "";
	const targetPositionals = positional.slice(0, -1);
	request.path = path;
	request.targetPositionals = targetPositionals;
	assertQuickchrExclusive(selectionFlags, targetPositionals.length);
	// Direct connection overrides conflict with `--quickchr` globally: reject at
	// parse time so a repeated `--quickchr` gets one usage error (exit 1), never
	// per-member failures. The resolver re-checks for library callers.
	if (selectionFlags.quickchr.length > 0) {
		assertNoQuickchrOverrideConflict(request, selectionFlags.quickchr[0] ?? "");
	}

	if (isFanoutMode(selectionFlags, targetPositionals.length)) {
		if (positional.length === 0 || path.length === 0) {
			throw new CentrsError({
				code: "input/invalid-command",
				summary:
					"`centrs retrieve` fan-out requires a <routeros-path> after the selectors/targets.",
				remediation:
					"Add the RouterOS menu path as the final positional, e.g. `centrs retrieve --group prod /system/resource`.",
				context: { command: "retrieve", missingPath: true },
			});
		}
		return request;
	}

	// A single `--quickchr <name>` is single-target mode: the machine name is the
	// target (resolved from the live descriptor inside the resolver); the lone
	// positional is the routeros-path. The `--host` flag stands in for a missing
	// `<router>` the same way (#428), with no CDB lookup; `CENTRS_HOST` never
	// counts.
	const quickchr = selectionFlags.quickchr[0];
	const hostOnly =
		quickchr === undefined &&
		targetPositionals.length === 0 &&
		request.host !== undefined;
	if (quickchr !== undefined || hostOnly) {
		if (path.length === 0) {
			const flag = hostOnly ? "--host" : "--quickchr";
			const example = hostOnly ? "--host 192.0.2.10" : "--quickchr lab";
			throw new CentrsError({
				code: "input/invalid-command",
				summary: `\`centrs retrieve ${flag}\` requires a <routeros-path>.`,
				remediation: `Add the RouterOS menu path as the final positional, e.g. \`centrs retrieve ${example} /system/resource\`.`,
				context: { command: "retrieve", missingPath: true },
			});
		}
		if (quickchr !== undefined) {
			request.quickchr = quickchr;
		}
		return request;
	}

	if (positional.length === 0 || targetPositionals.length === 0) {
		throw missingTargetError({
			command: "retrieve",
			summary: "`centrs retrieve` requires a <target> and a <routeros-path>.",
			remediation:
				"Pass the router host/identity then the RouterOS path, e.g. `centrs retrieve 192.0.2.10 /system/resource`, or name the host with `--host <host|url>`.",
		});
	}
	// Single-target: exactly one target positional (more would be fan-out mode).
	request.targetInput = targetPositionals[0];
	return request;
}

function parseCountFlag(value: string): number {
	// The whole token: `parseInt` would accept `10abc` as 10.
	if (!/^\d+$/.test(value.trim())) {
		throw new CentrsError({
			code: "settings/invalid-integer",
			summary: `\`--count\` must be a positive integer. Received: ${value}`,
			remediation:
				"Pass how many live changes (`--follow`) or samples (`--sample`) to wait for, e.g. `--count 1`.",
			context: { flag: "--count" },
		});
	}
	return Number.parseInt(value, 10);
}

function inferRequestedFormat(
	args: readonly string[],
	request?: RetrieveRequest,
): RetrieveOutputFormat {
	if (request?.format) {
		return request.format as RetrieveOutputFormat;
	}
	return inferCliFormat(
		args,
		retrieveCommand.options,
		retrieveOutputFormats,
		"text",
		process.env["CENTRS_FORMAT"],
	);
}
