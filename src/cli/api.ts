import {
	type ApiOutputFormat,
	type ApiRequest,
	apiEnvelope,
	apiOutputFormats,
	apiStream,
	apiVerboseLines,
	buildApiErrorEnvelope,
	normalizeApiEndpoint,
	removedListenError,
	renderApiEnvelope,
	renderApiStreamLine,
} from "../api.ts";
import {
	apiFanout,
	buildApiFanoutErrorEnvelope,
	renderApiFanoutEnvelope,
} from "../api-fanout.ts";
import { fanoutExitCode } from "../core/fanout.ts";
import {
	asCentrsError,
	CentrsError,
	formatCentrsErrorText,
} from "../errors.ts";
import { describeCentrs } from "../index.ts";
import {
	assertNoMatchInFanout,
	assertNoQuickchrOverrideConflict,
} from "../resolver/index.ts";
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

export const apiCommand: CliCommandMetadata = {
	name: "api",
	usage:
		"centrs api <router> <endpoint> [flags] | centrs api --host <host|url> <endpoint> [flags]",
	summary:
		"Structured RouterOS API passthrough (gh-api style) over REST or native API.",
	options: [
		{
			flag: "-X / --method",
			valueName: "<verb>",
			description:
				"HTTP method, default GET (case-insensitive). GET→print, PUT→add, PATCH→set, DELETE→remove, POST→run.",
		},
		{
			flag: "-f / --field",
			valueName: "<key=value>",
			description:
				"Body field, repeatable; assembled into the JSON body (verbatim string values).",
		},
		{
			flag: "-d / --data",
			valueName: "<json>",
			description: "Raw JSON request body. Conflicts with `-f` / `--input`.",
		},
		{
			flag: "--input",
			valueName: "<file|->",
			description: "Read the raw JSON body from a file or stdin (`-`).",
		},
		{
			flag: "--query / --filter",
			valueName: "<expr>",
			description:
				"Row filter written as after `print where` (`disabled`, `mtu>=1500 and !dynamic`), sent as query words; repeatable, AND-ed. No `~` or `in`.",
		},
		{
			flag: "--raw-query",
			valueName: "<word>",
			description:
				"Verbatim RouterOS query word (repeatable), e.g. has-property `name`, absence `-name`, or stack ops `#|` `#&` `#!`.",
		},
		{
			flag: "--attribute / --proplist",
			valueName: "<a,b>",
			description: "Property projection → `.proplist`.",
		},
		{
			flag: "--raw",
			description:
				"Strip the envelope; emit bare RouterOS JSON. Defaults `--validate` to false (an explicit `--validate=true` still runs the gate); does not imply `--yes`.",
		},
		{
			flag: "--yes",
			description:
				"Confirm a mutating (non-read) request in non-interactive runs.",
		},
		{
			flag: "--stream",
			description:
				"Stream the command's native replies (`!re` rows and `!empty`) as NDJSON: a `started` line, a line per reply, then a summary envelope. Never changes the command: a GET streams one print. To follow changes, request `<menu>/listen`, which implies it.",
		},
		{
			flag: "--count",
			valueName: "<n>",
			description:
				"Stop a `--stream` after N `!re` rows; `!empty` replies do not count (not the device count= argument).",
		},
		{
			flag: "--duration",
			valueName: "<dur>",
			description:
				"Stop a `--stream` after this wall-clock window (e.g. `5s`).",
		},
		{
			flag: "--via",
			valueName: "<protocol>",
			description:
				"Pin the transport (native-api or rest-api), with no fallback. `rest`, `http` (`www`), `https` (`www-ssl`), `api` and `api-ssl` are aliases; `http`, `https` and `api-ssl` also pin TLS off or on. Default native-api, falling back to rest-api when the API service cannot be reached (never with `--stream` or `/listen`); an `http(s)://` target or port 80/443 means rest-api, and any other given port native-api with no fallback.",
		},
		...selectionCommandOptions,
		{
			flag: "--host",
			valueName: "<host|url>",
			description:
				"Host or base URL to dial. With no <router> it is the target (no CDB lookup); with one it overrides the resolved host.",
		},
		{
			flag: "--port",
			valueName: "<port>",
			description: "Override the resolved management port.",
		},
		{
			flag: "--username / --user / -u",
			valueName: "<name>",
			description: "RouterOS username. Falls back to `CENTRS_USERNAME`.",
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
			flag: "--insecure",
			description:
				"Accept a self-signed `api-ssl`/REST TLS cert. Default verifies.",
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
				"Validate structured requests with `/console/inspect`; `/execute` scripts run offline analysis, then RouterOS :parse (default true; `--validate=false` disables both stages).",
		},
		{
			flag: "--format",
			valueName: "<json|ndjson|yaml|text>",
			description:
				"Output format. Defaults to json for api; `CENTRS_FORMAT` overrides.",
		},
		{
			flag: "--json",
			description: "Shortcut for `--format json`.",
		},
		{
			flag: "--verbose",
			description: "Include additional context in text output, on stderr.",
		},
	],
};

interface ApiCliArgs extends ApiRequest {
	help?: boolean;
	format?: ApiOutputFormat;
	/** Unresolved `--input` value (`-` or a path); read into `inputBody` in the runner. */
	inputPath?: string;
	/** Parsed target-selection flags (fan-out grammar). */
	selectionFlags?: SelectionFlags;
	/** Positionals before the endpoint — the fan-out target list. */
	targetPositionals?: string[];
}

export function parseApiCliArgs(args: readonly string[]): ApiCliArgs {
	if (helpRequested(args)) {
		return { endpoint: "", help: true };
	}
	args = expandEqualsArgs(args, apiCommand.options);
	const parsed: ApiCliArgs = { endpoint: "" };
	const positional: string[] = [];
	const positionalIndexes: number[] = [];
	const selectionFlags = emptySelectionFlags();
	let listenFlag = false;

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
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
			case "--raw":
				parsed.raw = true;
				break;
			case "--stream":
				parsed.stream = true;
				break;
			case "--listen":
				listenFlag = true;
				break;
			case "--validate":
				parsed.validate = true;
				break;
			case "--no-validate":
				parsed.validate = false;
				break;
			case "-X":
			case "--method":
				parsed.method = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "-f":
			case "--field": {
				const kv = expectValue(args, ++index, arg, apiCommand.options);
				const eq = kv.indexOf("=");
				if (eq <= 0) {
					throw new Error(`${arg} expects key=value; got ${kv}`);
				}
				parsed.fields = {
					...(parsed.fields ?? {}),
					[kv.slice(0, eq)]: kv.slice(eq + 1),
				};
				break;
			}
			case "-d":
			case "--data":
				parsed.data = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--input":
				parsed.inputPath = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--query":
			case "--filter":
				parsed.query = [
					...(parsed.query ?? []),
					expectValue(args, ++index, arg, apiCommand.options),
				];
				break;
			case "--raw-query":
				parsed.rawQuery = [
					...(parsed.rawQuery ?? []),
					expectValue(args, ++index, arg, apiCommand.options),
				];
				break;
			case "--attribute":
			case "--proplist":
				parsed.proplist = [
					...(parsed.proplist ?? []),
					expectValue(args, ++index, arg, apiCommand.options),
				];
				break;
			case "--duration":
				parsed.duration = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--count":
				parsed.count = parseIntegerFlag(
					expectValue(args, ++index, arg, apiCommand.options),
					arg,
				);
				break;
			case "--via":
				parsed.via = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--host":
				parsed.host = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--port":
				parsed.port = parseIntegerFlag(
					expectValue(args, ++index, arg, apiCommand.options),
					arg,
				);
				break;
			case "--user":
			case "-u":
			case "--username":
				parsed.username = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--password":
				parsed.password = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--password-file":
				parsed.passwordFile = expectValue(
					args,
					++index,
					arg,
					apiCommand.options,
				);
				break;
			case "--insecure":
				parsed.insecure = true;
				break;
			case "--cdb-file":
				parsed.cdbFile = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--cdb-password":
				parsed.cdbPassword = expectValue(
					args,
					++index,
					arg,
					apiCommand.options,
				);
				break;
			case "--cdb-password-file":
				parsed.cdbPasswordFile = expectValue(
					args,
					++index,
					arg,
					apiCommand.options,
				);
				break;
			case "--match":
				parsed.match = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--resolve":
				parsed.resolve = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--timeout":
				parsed.timeout = expectValue(args, ++index, arg, apiCommand.options);
				break;
			case "--format": {
				const value = expectValue(args, ++index, arg, apiCommand.options);
				if (!apiOutputFormats.includes(value as ApiOutputFormat)) {
					throw new Error(
						`--format must be one of ${apiOutputFormats.join(", ")}; got ${value}.`,
					);
				}
				parsed.format = value as ApiOutputFormat;
				break;
			}
			default: {
				const consumed = consumeSelectionFlag(
					args,
					index,
					selectionFlags,
					apiCommand.options,
				);
				if (consumed !== null) {
					index = consumed;
					break;
				}
				if (arg.startsWith("-")) {
					throw unknownFlagError("api", arg, apiCommand.options);
				}
				positional.push(arg);
				positionalIndexes.push(index);
				break;
			}
		}
	}
	if (listenFlag) {
		throw removedListenError(
			positional.at(-1) ?? "",
			"cli",
			listenReplacement(args, positionalIndexes.at(-1), parsed.method),
		);
	}

	// api/retrieve positional boundary: the FINAL positional is the endpoint; every
	// preceding positional is a fan-out target.
	parsed.endpoint = positional.at(-1) ?? "";
	parsed.targetPositionals = positional.slice(0, -1);
	parsed.selectionFlags = selectionFlags;
	parsed.targetInput = parsed.targetPositionals[0];
	parsed.stdinIsTty = process.stdin.isTTY;
	return parsed;
}

/**
 * The exact command `--listen` meant (#402): a GET becomes the menu's
 * `/listen` endpoint, anything else keeps its command and streams. Secrets in
 * the original arguments are not echoed back. Any value can carry one (a
 * `-f script=` body holds whole commands), so every request value is a
 * placeholder: `-f`/query values keep their key and operator, a `-d` body and
 * passwords are replaced whole. Flag names, the method and the endpoint stay.
 */
function listenReplacement(
	args: readonly string[],
	endpointIndex: number | undefined,
	method: string | undefined,
): string {
	const get = (method ?? "GET").toUpperCase() === "GET";
	const words: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] as string;
		if (arg === "--listen") {
			if (!get) words.push("--stream");
			continue;
		}
		if (index === endpointIndex && get && !normalizeApiEndpoint(arg).listen) {
			words.push(shellWord(`${arg.replace(/\/+$/, "")}/listen`));
			continue;
		}
		words.push(shellWord(arg));
		const value = args[index + 1];
		const placeholder =
			value === undefined ? undefined : redactedValue(arg, value);
		if (placeholder !== undefined) {
			words.push(placeholder);
			index += 1;
		}
	}
	return `centrs api ${words.join(" ")}`;
}

/**
 * The placeholder that stands in for a request value, or `undefined` for a
 * flag whose value is echoed (method, transport, bounds, names). Placeholders
 * are left unquoted, like `<router>`.
 */
function redactedValue(flag: string, value: string): string | undefined {
	switch (flag) {
		case "--password":
		case "--cdb-password":
			return "<password>";
		case "-d":
		case "--data":
			return "<json>";
		case "-f":
		case "--field":
		case "--query":
		case "--filter":
		case "--raw-query": {
			// Keep `key` plus its operator (`=`, `!=`, `<`, `>`); a bare word
			// such as `#|` or `name` carries no value and is echoed.
			let at = 0;
			while (at < value.length && !"=<>".includes(value.charAt(at))) at += 1;
			if (at === value.length) return shellWord(value);
			return `${shellWord(value.slice(0, at + 1))}<value>`;
		}
		default:
			return undefined;
	}
}

function shellWord(word: string): string {
	return /^[\w@%+=:,./*-]+$/.test(word)
		? word
		: `'${word.replaceAll("'", "'\\''")}'`;
}

export async function runApiCli(args: readonly string[]): Promise<number> {
	let parsed: ApiCliArgs | undefined;
	try {
		parsed = parseApiCliArgs(args);
		if (parsed.help) {
			console.log(renderCommandHelp(describeCentrs(), apiCommand));
			return 0;
		}
		// Selection-shape usage errors fire before `--input` is read: a bad
		// `--quickchr` combination must not block on stdin (`--input -`) or
		// degrade into per-member fan-out failures. The resolver re-checks the
		// override conflict for library callers.
		const selectionFlags = parsed.selectionFlags ?? emptySelectionFlags();
		const targetPositionals = parsed.targetPositionals ?? [];
		assertQuickchrExclusive(selectionFlags, targetPositionals.length);
		if (selectionFlags.quickchr.length > 0) {
			assertNoQuickchrOverrideConflict(
				parsed,
				selectionFlags.quickchr[0] ?? "",
			);
		}
		// `--match` + fan-out is refused here too, before `--input -` can block
		// on stdin; `apiFanout` keeps the same check for library callers (#583).
		if (isFanoutMode(selectionFlags, targetPositionals.length)) {
			assertNoMatchInFanout(parsed.match);
		}

		// Resolve `--input` (file / stdin) before handing the body to the orchestrator.
		if (parsed.inputPath !== undefined) {
			const inputPath = parsed.inputPath;
			try {
				parsed.inputBody =
					inputPath === "-"
						? await Bun.stdin.text()
						: await Bun.file(inputPath).text();
			} catch (error) {
				throw new CentrsError({
					code: "input/local-file-not-found",
					summary: `Cannot read the --input body from ${inputPath === "-" ? "stdin" : inputPath}.`,
					remediation:
						"Check the path and read permissions, or pipe the JSON body into `--input -`.",
					context: { input: inputPath },
					cause: error,
				});
			}
		}

		// Fan-out mode (selector flag present, or >1 positional target) has its own
		// envelope shape, guards, and granular exit code. It runs first and rejects
		// `--stream` + fan-out itself (single-session is exclusive).
		if (isFanoutMode(selectionFlags, targetPositionals.length)) {
			return await runApiFanoutCli(
				parsed,
				selectionFlags,
				targetPositionals,
				args,
			);
		}
		// A single `--quickchr <name>` is single-target mode (streaming included):
		// the machine name is the target, resolved from the live descriptor.
		if (selectionFlags.quickchr.length === 1) {
			parsed.quickchr = selectionFlags.quickchr[0];
		}

		// A stream (`--stream`, or a `/listen` endpoint) consumes
		// the NDJSON envelope stream instead of a single one-shot envelope.
		const streaming =
			parsed.stream === true ||
			(parsed.endpoint.length > 0 &&
				normalizeApiEndpoint(parsed.endpoint).listen);
		if (streaming) {
			return await runApiStreamCli(parsed, args);
		}

		// The `--host` flag stands in for a missing `<router>` (#428), with no CDB
		// lookup; `CENTRS_HOST` never counts.
		if (
			!parsed.targetInput &&
			parsed.quickchr === undefined &&
			parsed.host === undefined
		) {
			throw missingTargetError({
				command: "api",
				summary: "`centrs api` requires a <router> and an <endpoint>.",
				remediation:
					"Pass the router host/identity then the endpoint, e.g. `centrs api 192.0.2.10 ip/address`, or name the host with `--host <host|url>`.",
			});
		}

		const envelope = await apiEnvelope(parsed);
		const resolvedFormat =
			(
				envelope.meta.operation as {
					request?: { format?: ApiOutputFormat };
				}
			)?.request?.format ??
			parsed.format ??
			"json";
		// `--raw` is a bare payload by contract; `--json` carries the notes.
		const text = resolvedFormat === "text" && !parsed.raw;
		if (text && parsed.verbose) {
			printTextHeader(apiVerboseLines(envelope));
		}
		const rendered = renderApiEnvelope(envelope, resolvedFormat, {
			raw: parsed.raw,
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
		const format = inferApiFormat(args, parsed);
		const tips = isMissingTargetError(error)
			? await buildTargetSelectionTips({
					cdbFile: parsed?.cdbFile ?? cdbFileFromArgs(args, apiCommand.options),
					env: Bun.env,
				})
			: [];
		if (parsed?.raw) {
			// `--raw` defines a compact JSON error contract (code/message → stderr);
			// keep that machine shape on the pre-envelope failure path too (e.g. a
			// missing `--input` file) instead of falling back to plain text.
			const envelope = withTips(buildApiErrorEnvelope(parsed, error), tips);
			console.error(
				renderApiEnvelope(envelope, format, {
					raw: true,
					verbose: parsed.verbose ?? false,
				}),
			);
		} else if (format !== "text") {
			const envelope = withTips(
				buildApiErrorEnvelope(parsed ?? { endpoint: "" }, error),
				tips,
			);
			console.error(
				renderApiEnvelope(envelope, format, {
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
							"Use `centrs api --help` to inspect the supported endpoint shape and flags.",
					}),
					{ verbose: parsed?.verbose ?? args.includes("--verbose") },
				) + formatTipsText(tips),
			);
		}
		return 1;
	}
}

async function runApiFanoutCli(
	parsed: ApiCliArgs,
	selectionFlags: SelectionFlags,
	targetPositionals: readonly string[],
	args: readonly string[],
): Promise<number> {
	const selection = buildTargetSelection(selectionFlags, targetPositionals);
	const format = inferApiFormat(args, parsed);
	try {
		// `--raw` strips the envelope; incompatible with per-target envelopes.
		if (parsed.raw) {
			throw new CentrsError({
				code: "usage/conflicting-flags",
				summary:
					"`--raw` cannot combine with a multi-target selection; fan-out needs per-target envelopes.",
				remediation:
					"Drop `--raw` to fan out, or target a single router for the bare RouterOS body.",
				context: { flags: ["--raw", "fanout"] },
			});
		}
		// `--stream` is single-session.
		const listenRequested =
			(parsed.stream ?? false) || endpointInfersListen(parsed.endpoint);
		if (listenRequested) {
			throw new CentrsError({
				code: "usage/fanout-not-supported",
				summary:
					"`api --stream` is single-session and cannot fan out across multiple targets.",
				remediation:
					"Follow a stream against a single router (no `--group`/`--where`/`--all`/`--default`/multiple positionals).",
				context: { capability: "listen" },
			});
		}
		const envelope = await apiFanout(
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
			renderApiFanoutEnvelope(envelope, resolvedFormat, {
				verbose: parsed.verbose ?? false,
			}),
		);
		return fanoutExitCode(envelope);
	} catch (error) {
		const envelope = buildApiFanoutErrorEnvelope(
			parsed,
			selection,
			error,
			Bun.env,
		);
		console.error(
			renderApiFanoutEnvelope(envelope, format, {
				verbose: parsed.verbose ?? false,
			}),
		);
		return 1;
	}
}

/** Whether an endpoint's trailing `listen` segment implies `--stream` (without throwing). */
function endpointInfersListen(endpoint: string): boolean {
	try {
		return normalizeApiEndpoint(endpoint).listen;
	} catch {
		return false;
	}
}

/**
 * Emit all structured stream outcomes on stdout. Any failure sets exit 1,
 * including a terminal error after successful rows. Text puts only frame rows
 * on stdout; raw mode retains its stderr error contract; Ctrl-C requests
 * bounded cancellation.
 */
async function runApiStreamCli(
	parsed: ApiCliArgs,
	args: readonly string[],
): Promise<number> {
	const format = inferApiFormat(args, parsed);
	const controller = new AbortController();
	const onSigint = (): void => controller.abort();
	process.on("SIGINT", onSigint);
	let exitCode = 0;
	try {
		for await (const envelope of apiStream(
			parsed,
			Bun.env,
			controller.signal,
		)) {
			const kind = envelope.ok
				? envelope.meta.operation?.stream?.kind
				: undefined;
			// `--raw` is bare payloads only; `started` has none.
			if (parsed.raw && kind === "started") continue;
			const line = renderApiStreamLine(envelope, format, {
				raw: parsed.raw,
				verbose: parsed.verbose,
			});
			if (parsed.raw) {
				if (envelope.ok) console.log(line);
				else console.error(line);
			} else if (format !== "text" || kind === "frame") {
				console.log(line);
			} else {
				// Text stdout is data (#470, #473): status lines, tips, warnings
				// and errors go to stderr. `started` renders its own tips.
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

function inferApiFormat(
	args: readonly string[],
	parsed?: ApiCliArgs,
): ApiOutputFormat {
	if (parsed?.format) {
		return parsed.format;
	}
	// Honor CENTRS_FORMAT on the parse-time error path so the catch render matches
	// buildApiErrorEnvelope's env-aware `meta.operation.request.format`. CLI flags
	// above still win. api is machine-first: default to the structured json
	// envelope, not text.
	return inferCliFormat(
		args,
		apiCommand.options,
		apiOutputFormats,
		"json",
		Bun.env["CENTRS_FORMAT"],
	);
}

function parseIntegerFlag(value: string, flag: string): number {
	// Validate the whole token: `Number.parseInt` would silently accept prefixes
	// like `8728ms` / `10abc` and send a request to the wrong port/count.
	if (!/^-?\d+$/.test(value.trim())) {
		throw new Error(`${flag} must be an integer; got ${value}.`);
	}
	return Number.parseInt(value, 10);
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
