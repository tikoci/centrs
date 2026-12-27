/**
 * Transport selection for `retrieve`, `api` and `execute`, the three commands
 * that run over either native-api or rest-api. The rules are in
 * `docs/CONSTITUTION.md` → Protocol selection; this module is their one
 * implementation, in three steps:
 *
 * 1. {@link selectTransport} picks the transport from the request and settings.
 * 2. {@link resolveTransport} resolves its endpoint and, when native-api was
 *    only a default, the rest-api endpoint that may take over.
 * 3. {@link openTransport} connects on first use and moves to that endpoint if
 *    RouterOS never answered on the first one.
 *
 * A command is sent on one transport only: the switch happens before native
 * login completes, and never after it.
 */

import type { Warning } from "./core/envelope.ts";
import { CentrsError } from "./errors.ts";
import {
	createNativeApiConnector,
	createProtocolAdapter,
	type ProtocolAdapter,
	type ProtocolAdapterCapabilities,
	type ProtocolAdapterConfig,
	type ProtocolApiRequest,
	type ProtocolApiResult,
	type ProtocolExecuteRequest,
	type ProtocolExecuteResult,
	type ProtocolListenOptions,
	type ProtocolSendOptions,
	type ProtocolStreamReply,
	type RetrieveListOptions,
	type RetrieveReadOptions,
} from "./protocols/adapter.ts";
import {
	parseVia,
	type RouterOsProtocol,
	type ViaChoice,
} from "./protocols/index.ts";
import {
	NATIVE_API_PORT,
	NATIVE_API_TLS_PORT,
	type NativeConnectFailure,
	nativeConnectFailure,
} from "./protocols/native-api.ts";
import {
	type CdbResolution,
	effectiveHostCandidate,
	isMacAddress,
	parseHostCandidate,
	type QuickchrResolution,
	quickchrConnection,
	type ResolvedAuth,
	type ResolvedSetting,
	type ResolvedTarget,
	resolveAuth,
	resolveOptionalIntegerSetting,
	resolveStringSetting,
	resolveTarget,
	type SelectionMember,
	typedPort,
} from "./resolver/index.ts";
import { servicePortEnvKey } from "./resolver/settings.ts";

/** RouterOS ends a REST request after 60 s, so REST cannot honor a longer timeout. */
export const REST_TIMEOUT_CEILING_MS = 60_000;

/** The native TCP/TLS connect limit while rest-api could still take over. */
export const FALLBACK_CONNECT_TIMEOUT_MS = 3_000;

type Env = Record<string, string | undefined>;

/** The connection fields the three commands' requests share. */
export interface TransportRequest {
	targetInput?: string;
	quickchr?: string;
	via?: string;
	host?: string;
	port?: number;
	username?: string;
	password?: string;
	passwordFile?: string;
	sshKey?: string;
}

export interface TransportSelection {
	/** Not validated: each command refuses a `via` it does not run over. */
	via: ResolvedSetting<string>;
	/** rest-api may take over from native-api. */
	fallback: boolean;
	/** A given port that names no known service, tried as native-api. */
	unknownPort?: number;
	/** No generic port was given: each transport uses its own service port. */
	ownPorts?: true;
	/** rest-api because the settings name an HTTPS port: never plain HTTP. */
	httpsOnly?: true;
	/** The `via` name pinned TLS on or off, as `https` and `api-ssl` do. */
	tls?: boolean;
}

/**
 * Pick the transport. A `via` from any tier is a pin. Otherwise the target and
 * a given port decide, then a record that saves only an HTTPS port, and
 * native-api is the default. Only that last case may fall back.
 */
export function selectTransport(input: {
	request: TransportRequest;
	env: Env;
	config?: Env;
	cdb?: CdbResolution;
	/** The operation exists on native-api only (`--follow`, `--stream`, `/listen`). */
	nativeOnly?: boolean;
	/** `execute`: an unresolved bare MAC is reached over mac-telnet. */
	macTelnet?: boolean;
}): TransportSelection {
	const { request, env, cdb, config = {} } = input;
	const pinned = resolveStringSetting(
		request.via,
		env,
		"CENTRS_VIA",
		undefined,
		"via",
		undefined,
		cdb?.overrides.via,
		config,
	);
	if (pinned) {
		const choice = parseVia(pinned.value);
		if (choice === undefined) return { via: pinned, fallback: false };
		const tls = pinnedTls(choice, pinned.source, cdb?.overrides.viaTls);
		return {
			via: { ...pinned, value: choice.protocol },
			fallback: false,
			...(tls !== undefined ? { tls } : {}),
		};
	}

	const implied = (
		value: RouterOsProtocol,
		key: string,
		rest: Partial<TransportSelection> = {},
	): TransportSelection => ({
		via: { value, source: { kind: "default", key } },
		fallback: false,
		...rest,
	});
	if (input.nativeOnly) return implied("native-api", "via");
	// The descriptor supplies every endpoint, so no host or port setting counts.
	if (request.quickchr !== undefined) {
		return implied("native-api", "via", { fallback: true });
	}
	const candidate = effectiveHostCandidate({
		host: request.host,
		targetInput: request.targetInput,
		cdbTarget: cdb?.target,
		env,
		config,
	});
	const mac = candidate !== undefined && isMacAddress(candidate);
	if (mac && input.macTelnet) return implied("mac-telnet", "via");
	if (candidate !== undefined && /^https?:\/\//i.test(candidate)) {
		return implied("rest-api", "via:target-url");
	}

	const port = givenPort(input, mac ? undefined : candidate);
	if (port === undefined) {
		// Never send a login in plaintext to a router saved with only HTTPS.
		return namesOnlyHttps(env, cdb, config)
			? implied("rest-api", "via:www-ssl-port", {
					ownPorts: true,
					httpsOnly: true,
				})
			: implied("native-api", "via", { fallback: true, ownPorts: true });
	}
	// resolveTarget reads the same setting and reports it, for that target only:
	// a fan-out selects before it knows its members, and one may override it.
	if (port === "invalid") return implied("native-api", "via");
	if (port === 443) return implied("rest-api", "via:port", { httpsOnly: true });
	if (port === 80) return implied("rest-api", "via:port");
	return implied("native-api", "via", {
		unknownPort:
			port === NATIVE_API_PORT || port === NATIVE_API_TLS_PORT
				? undefined
				: port,
	});
}

/**
 * The TLS variant a `via` pins. One that names only the protocol keeps a
 * record's TLS, even for the other API: neither `--via rest-api` nor `--via
 * native-api` sends the login of a `via=https` record in plaintext.
 */
export function pinnedTls(
	choice: ViaChoice,
	source: ResolvedSetting<unknown>["source"],
	savedTls: boolean | undefined,
): boolean | undefined {
	if (source.kind === "comment-kv") return savedTls;
	if (choice.tls !== undefined) return choice.tls;
	const hasTls =
		choice.protocol === "rest-api" || choice.protocol === "native-api";
	return savedTls && hasTls ? true : undefined;
}

/**
 * The transport a fan-out's default worker count is sized for: rest-api only
 * when every member selects it. One that starts on native-api counts as
 * native-api, whether or not it falls back later.
 */
export function fanoutTransport(input: {
	request: TransportRequest;
	env: Env;
	config?: Env;
	members: readonly SelectionMember[];
	macTelnet?: boolean;
}): RouterOsProtocol {
	const { members, request, ...rest } = input;
	const chosen = (
		target: TransportRequest,
		cdb?: CdbResolution,
	): RouterOsProtocol =>
		selectTransport({ ...rest, request: { ...request, ...target }, cdb }).via
			.value as RouterOsProtocol;
	const pinned = request.via ?? input.env["CENTRS_VIA"];
	if (pinned !== undefined || members.length === 0) return chosen({});
	return members.every(
		(member) =>
			(member.kind === "cdb"
				? chosen({ targetInput: undefined }, member.resolution)
				: member.kind === "quickchr"
					? chosen({ quickchr: member.name })
					: chosen({ targetInput: member.input })) === "rest-api",
	)
		? "rest-api"
		: "native-api";
}

/**
 * The transport to judge a fan-out's shared settings by, before its members are
 * known. Only a `via` no member can override counts; each member checks its own.
 */
export function fanoutPinnedTransport(
	via: ResolvedSetting<RouterOsProtocol>,
): RouterOsProtocol {
	return via.source.kind === "explicit" || via.source.kind === "env"
		? via.value
		: "native-api";
}

const API_SERVICE_PORT_KEYS = [
	"api-port",
	"api-ssl-port",
	"www-port",
	"www-ssl-port",
] as const;
type ApiServicePortKey = (typeof API_SERVICE_PORT_KEYS)[number];

/** The REST and native API service ports one settings tier names. */
type NamedPorts = readonly ApiServicePortKey[];

function recordNames(cdb: CdbResolution | undefined): NamedPorts {
	const ports = cdb?.overrides.servicePorts;
	return API_SERVICE_PORT_KEYS.filter((key) => ports?.[key] !== undefined);
}

function settingsName(tier: Env): NamedPorts {
	return API_SERVICE_PORT_KEYS.filter(
		(key) => tier[servicePortEnvKey(key)] !== undefined,
	);
}

/** Whether a tier names REST over TLS and says nothing about the native API. */
function onlyHttps(named: NamedPorts): boolean {
	return (
		named.includes("www-ssl-port") &&
		!named.includes("api-port") &&
		!named.includes("api-ssl-port")
	);
}

/**
 * Whether the environment or the record names only an HTTPS port, or
 * `centrs.env` does and neither of those names any.
 */
function namesOnlyHttps(
	env: Env,
	cdb: CdbResolution | undefined,
	config: Env,
): boolean {
	const process = settingsName(env);
	const record = recordNames(cdb);
	return (
		onlyHttps(process) ||
		onlyHttps(record) ||
		(process.length === 0 &&
			record.length === 0 &&
			onlyHttps(settingsName(config)))
	);
}

/**
 * The port that names one service: `--port`, `CENTRS_PORT`, one typed in the
 * target, a legacy CDB `port=`, or a configured one. A port inside a
 * matched record's target is not one, because it is WinBox's. A tier that names
 * a port per service has no generic one.
 */
function givenPort(
	input: {
		request: TransportRequest;
		env: Env;
		config?: Env;
		cdb?: CdbResolution;
	},
	candidate: string | undefined,
): number | "invalid" | undefined {
	const { request, env, cdb, config = {} } = input;
	const envNames = settingsName(env).length > 0;
	const setting = (commentKv?: ResolvedSetting<number>, file: Env = {}) => {
		try {
			return resolveOptionalIntegerSetting(
				request.port,
				envNames ? {} : env,
				"CENTRS_PORT",
				"port",
				commentKv,
				file,
			)?.value;
		} catch {
			return "invalid";
		}
	};
	const direct = setting();
	if (direct !== undefined) return direct;
	const callerTyped =
		request.host !== undefined ||
		env["CENTRS_HOST"] !== undefined ||
		(cdb === undefined
			? // Otherwise the host is the configured one, below a configured port.
				request.targetInput !== undefined ||
				(config["CENTRS_PORT"] === undefined &&
					settingsName(config).length === 0)
			: cdb.recordIndex === cdb.defaults?.recordIndex);
	if (candidate !== undefined && callerTyped) {
		try {
			const typed = typedPort(candidate, parseHostCandidate(candidate));
			if (typed !== undefined) return typed;
		} catch {
			return undefined; // resolveTarget reports an unusable target
		}
	}
	if (recordNames(cdb).length > 0) return undefined;
	return setting(
		cdb?.overrides.port,
		envNames || settingsName(config).length > 0 ? {} : config,
	);
}

/** One transport with everything needed to dial it. */
interface TransportRoute {
	via: ResolvedSetting<RouterOsProtocol>;
	target: ResolvedTarget;
	auth: ResolvedAuth;
	insecure?: ResolvedSetting<boolean>;
	/** Warnings that hold only for this route (quickchr's provider trust). */
	warnings: readonly Warning[];
}

/** What {@link openTransport} needs to know about an implied native-api. */
export interface TransportState {
	/** Takes over if native-api never answers; dropped once native login succeeds. */
	fallback?: TransportRoute;
	/** Why there is no `fallback` although selection allowed one. */
	skipped?: { reason: "timeout" | "plaintext"; detail: string };
	unknownPort?: number;
	/** Set while rest-api is in use after native-api failed. */
	hop?: {
		native: TransportRoute;
		error: CentrsError;
		reason: NativeConnectFailure;
		warning: Warning;
		/** RouterOS answered over REST, so the switch is final. */
		answered: boolean;
	};
}

/** The part of a resolved request this module reads, and updates on a switch. */
export interface TransportResolved {
	via: ResolvedSetting<RouterOsProtocol>;
	target: ResolvedTarget;
	auth: ResolvedAuth;
	timeoutMs: ResolvedSetting<number>;
	insecure?: ResolvedSetting<boolean>;
	warnings: readonly Warning[];
	/**
	 * Fallback bookkeeping for {@link openTransport}; not part of the library API.
	 * @hidden
	 */
	transport?: TransportState;
}

/** Resolve the selected transport's endpoint and login, and its fallback's. */
export function resolveTransport(input: {
	selection: Omit<TransportSelection, "via"> & {
		via: ResolvedSetting<RouterOsProtocol>;
	};
	request: TransportRequest;
	env: Env;
	config?: Env;
	cdb?: CdbResolution;
	macResolution?: { mac: string; ip: string };
	quickchr?: QuickchrResolution;
	timeoutMs: number;
	insecure?: ResolvedSetting<boolean>;
}): Omit<TransportResolved, "timeoutMs"> {
	const { selection, quickchr } = input;
	const restVia: ResolvedSetting<RouterOsProtocol> = {
		value: "rest-api",
		source: { kind: "default", key: "via:fallback" },
	};
	const overCeiling = input.timeoutMs > REST_TIMEOUT_CEILING_MS;
	const timeoutSkip = {
		reason: "timeout" as const,
		detail: `the ${input.timeoutMs}ms timeout is over the ${REST_TIMEOUT_CEILING_MS / 1000}s RouterOS allows a REST request`,
	};

	if (quickchr) {
		const route = (via: ResolvedSetting<RouterOsProtocol>): TransportRoute => {
			const connection = quickchrConnection(quickchr, via.value, selection.tls);
			return {
				via,
				target: connection.target,
				auth: connection.auth,
				insecure: connection.insecure
					? {
							value: true,
							source: { kind: "provider", key: `quickchr:${quickchr.name}` },
						}
					: input.insecure,
				warnings: connection.warnings,
			};
		};
		let native: TransportRoute;
		try {
			native = route(selection.via);
		} catch (error) {
			if (!selection.fallback || !isUnsupportedVia(error)) throw error;
			return unavailableEndpointHop(
				error,
				() => route(restVia),
				overCeiling ? timeoutSkip.detail : undefined,
			);
		}
		if (!selection.fallback) return native;
		let rest: TransportRoute;
		try {
			rest = route(restVia);
		} catch (error) {
			if (isUnsupportedVia(error)) return { ...native, transport: {} };
			throw error;
		}
		return {
			...native,
			transport: overCeiling
				? { skipped: timeoutSkip }
				: native.target.tls && !rest.target.tls
					? {
							skipped: {
								reason: "plaintext",
								detail:
									"native-api was over TLS and the machine's rest-api endpoint is not",
							},
						}
					: { fallback: rest },
		};
	}

	const { request, env, cdb, macResolution, config = {} } = input;
	const auth = resolveAuth(
		{
			username: request.username,
			password: request.password,
			passwordFile: request.passwordFile,
			sshKey: request.sshKey,
			// Batch ssh (`BatchMode=yes`) sends no password (PR #674).
			sendsNoPassword: selection.via.value === "ssh",
		},
		env,
		cdb,
		config,
	);
	const target = (
		via: RouterOsProtocol,
		ladder: { cdb?: CdbResolution; env: Env; config: Env },
		options: { secure?: boolean } = {},
	): ResolvedTarget =>
		resolveTarget(
			{
				targetInput: request.targetInput,
				host: request.host,
				port: request.port,
				macResolution,
				restScheme: options.secure ? "secure" : "by-port",
				tls: selection.tls,
				viaImplied: selection.via.source.kind === "default",
			},
			ladder.env,
			via,
			ladder.cdb,
			ladder.config,
		);
	const base = {
		via: selection.via,
		auth,
		insecure: input.insecure,
		warnings: [] as const,
	};
	// With no generic port given, each transport gets its own: a per-service port
	// or the service default. One still set here was outranked by service keys.
	const portless = ({ CENTRS_PORT: _outranked, ...rest }: Env): Env => rest;
	const ladder = selection.ownPorts
		? {
				env: portless(env),
				config: portless(config),
				cdb: cdb && {
					...cdb,
					overrides: { ...cdb.overrides, port: undefined },
				},
			}
		: { env, config, cdb };
	if (!selection.fallback) {
		const only = target(selection.via.value, ladder, {
			secure: selection.httpsOnly,
		});
		// A per-service port may have replaced the unknown one.
		const unknownPort =
			only.port === selection.unknownPort ? selection.unknownPort : undefined;
		return {
			...base,
			target: only,
			...(unknownPort !== undefined ? { transport: { unknownPort } } : {}),
		};
	}
	const native = target("native-api", ladder);
	if (overCeiling) {
		return { ...base, target: native, transport: { skipped: timeoutSkip } };
	}
	const rest = target("rest-api", ladder, { secure: native.tls });
	return {
		...base,
		target: native,
		transport: { fallback: { ...base, via: restVia, target: rest } },
	};
}

function isUnsupportedVia(error: unknown): error is CentrsError {
	return (
		error instanceof CentrsError && error.code === "quickchr/unsupported-via"
	);
}

/** quickchr has no native-api endpoint to dial, so rest-api is used from the start. */
function unavailableEndpointHop(
	error: CentrsError,
	rest: () => TransportRoute,
	skipped: string | undefined,
): Omit<TransportResolved, "timeoutMs"> {
	if (skipped !== undefined) {
		throw withRemediation(
			error,
			`rest-api was not tried because ${skipped}. Lower \`--timeout\` to use it.`,
		);
	}
	let route: TransportRoute;
	try {
		route = rest();
	} catch (restError) {
		if (!isUnsupportedVia(restError)) throw restError;
		throw new CentrsError({
			code: error.code,
			summary: error.summary,
			remediation: error.remediation,
			context: {
				...error.context,
				attempts: [
					{ via: "native-api", code: error.code, summary: error.summary },
					{
						via: "rest-api",
						code: restError.code,
						summary: restError.summary,
					},
				],
			},
		});
	}
	const detail = error.context?.["unavailableReason"];
	return {
		...route,
		warnings: [
			...route.warnings,
			{
				code: "transport/fallback",
				message: `Used rest-api because the quickchr machine has no usable native-api endpoint${typeof detail === "string" ? ` (${detail})` : ""}. Pin \`via\` to choose one transport.`,
				context: {
					from: "native-api",
					to: "rest-api",
					reason: "endpoint-unavailable",
					cause: error.code,
					toEndpoint: route.target.baseUrl,
				},
			},
		],
	};
}

const REASON_TEXT: Record<NativeConnectFailure, string> = {
	"connection-refused": "refused the connection",
	"connect-timeout": "did not accept a connection in time",
	"connection-closed": "closed the connection before answering",
	unreachable: "was unreachable",
};

function useRoute(
	resolved: TransportResolved,
	to: TransportRoute,
	drop: readonly Warning[],
	add: readonly Warning[],
): void {
	resolved.via = to.via;
	resolved.target = to.target;
	resolved.auth = to.auth;
	resolved.insecure = to.insecure;
	resolved.warnings = [
		...resolved.warnings.filter((warning) => !drop.includes(warning)),
		...add,
	];
}

/** The adapter {@link openTransport} returns. */
export interface TransportAdapter extends ProtocolAdapter {
	/**
	 * Connect now, so that `resolved` names the transport the first command will
	 * use. Absent when the transport is already fixed. A failure rejects here and
	 * again on that command.
	 */
	ready?(): Promise<void>;
}

/**
 * An adapter for a resolved request. It connects on first use, so a command's
 * offline checks still run before anything is dialed.
 *
 * On a switch it updates `resolved` in place (`via`, `target`, `auth`,
 * `insecure`, `warnings`), so an envelope built afterwards, success or error,
 * reports the transport that was used. Open it again to retry: a switch that
 * RouterOS never answered starts over from native-api, an answered one stays.
 */
export function openTransport(
	resolved: TransportResolved,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): TransportAdapter {
	const state = resolved.transport;
	if (state?.hop && !state.hop.answered) {
		const { native, warning } = state.hop;
		useRoute(
			resolved,
			native,
			[...(state.fallback?.warnings ?? []), warning],
			native.warnings,
		);
		state.hop = undefined;
	}
	const connect = (signal: AbortSignal | undefined): ProtocolAdapterConfig => ({
		protocol: resolved.via.value,
		host: resolved.target.host,
		port: resolved.target.port,
		tls: resolved.target.tls,
		baseUrl: resolved.target.baseUrl,
		username: resolved.auth.username,
		password: resolved.auth.password,
		timeoutMs: options.timeoutMs ?? resolved.timeoutMs.value,
		mac: resolved.target.mac,
		sshKey: resolved.auth.sshKey,
		insecure: resolved.insecure?.value,
		signal,
	});
	return state === undefined || state.hop
		? createProtocolAdapter(connect(options.signal))
		: new ImpliedTransport(resolved, state, connect, options.signal);
}

/** native-api as a default: connects lazily, and may become rest-api once. */
class ImpliedTransport implements TransportAdapter {
	readonly capabilities: ProtocolAdapterCapabilities = {
		retrieve: true,
		execute: true,
		inspect: true,
	};
	private opening?: Promise<ProtocolAdapter>;
	private adapter?: ProtocolAdapter;
	private readonly closing = new AbortController();

	constructor(
		private readonly resolved: TransportResolved,
		private readonly state: TransportState,
		private readonly config: (
			signal: AbortSignal | undefined,
		) => ProtocolAdapterConfig,
		private readonly signal: AbortSignal | undefined,
	) {}

	get protocol(): RouterOsProtocol {
		return this.resolved.via.value;
	}

	async ready(): Promise<void> {
		await this.open();
	}

	inspect(
		request: "child" | "completion" | "highlight" | "syntax",
		path: string,
		input?: string,
	): Promise<unknown[]> {
		return this.run((adapter) => adapter.inspect(request, path, input));
	}

	getSingleton(path: string, options?: RetrieveReadOptions): Promise<unknown> {
		return this.run((adapter) => adapter.getSingleton(path, options));
	}

	list(path: string, options: RetrieveListOptions): Promise<unknown[]> {
		return this.run((adapter) => adapter.list(path, options));
	}

	execute(
		request: ProtocolExecuteRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolExecuteResult> {
		return this.run((adapter) => adapter.execute(request, options));
	}

	apiRequest(
		request: ProtocolApiRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolApiResult> {
		return this.run((adapter) => adapter.apiRequest(request, options));
	}

	async *stream(
		request: ProtocolApiRequest,
		options: ProtocolListenOptions,
	): AsyncGenerator<ProtocolStreamReply> {
		yield* (await this.open()).stream(request, options);
	}

	async close(): Promise<void> {
		// Ends a connect still in progress, so it cannot switch after the close.
		if (!this.adapter) this.closing.abort(closedByCaller());
		await this.adapter?.close();
	}

	private async run<T>(
		operation: (adapter: ProtocolAdapter) => Promise<T>,
	): Promise<T> {
		const adapter = await this.open();
		const { hop } = this.state;
		if (!hop || hop.answered) return operation(adapter);
		try {
			const result = await operation(adapter);
			hop.answered = true;
			return result;
		} catch (error) {
			if (this.signal?.aborted || hop.answered) throw error;
			if (error instanceof CentrsError && isConnectionFailure(error)) {
				throw bothFailed(hop, error, this.resolved.target.baseUrl);
			}
			hop.answered = true;
			throw error;
		}
	}

	private open(): Promise<ProtocolAdapter> {
		this.opening ??= this.connect().then((adapter) => {
			this.adapter = adapter;
			return adapter;
		});
		return this.opening;
	}

	private async connect(): Promise<ProtocolAdapter> {
		const { resolved, state } = this;
		const signal = this.signal
			? AbortSignal.any([this.signal, this.closing.signal])
			: this.closing.signal;
		const config = this.config(signal);
		const native = createNativeApiConnector(config);
		try {
			await native.open({
				connectTimeoutMs: state.fallback
					? Math.min(FALLBACK_CONNECT_TIMEOUT_MS, config.timeoutMs)
					: undefined,
			});
			// Fixed from here on, a reconnect included.
			state.fallback = undefined;
			state.skipped = undefined;
			state.unknownPort = undefined;
			return native;
		} catch (error) {
			await native.close();
			const reason = signal.aborted ? undefined : nativeConnectFailure(error);
			if (
				reason === undefined ||
				!state.fallback ||
				!(error instanceof CentrsError)
			) {
				throw signal.aborted ? error : this.explain(error, reason);
			}
			const from: TransportRoute = {
				via: resolved.via,
				target: resolved.target,
				auth: resolved.auth,
				insecure: resolved.insecure,
				warnings: resolved.warnings.filter(
					(warning) => warning.code === "transport/provider-trust",
				),
			};
			const to = state.fallback;
			const warning: Warning = {
				code: "transport/fallback",
				message: `Used rest-api at ${to.target.baseUrl} because native-api at ${from.target.baseUrl} ${REASON_TEXT[reason]}. Pin \`via\` to choose one transport.`,
				context: {
					from: "native-api",
					to: "rest-api",
					reason,
					cause: error.code,
					fromEndpoint: from.target.baseUrl,
					toEndpoint: to.target.baseUrl,
				},
			};
			useRoute(resolved, to, from.warnings, [...to.warnings, warning]);
			state.hop = { native: from, error, reason, warning, answered: false };
			return createProtocolAdapter(this.config(this.signal));
		}
	}

	/** Say why nothing else was tried, when that is what the caller can change. */
	private explain(
		error: unknown,
		reason: NativeConnectFailure | undefined,
	): unknown {
		if (!(error instanceof CentrsError)) return error;
		const { fallback, skipped, unknownPort } = this.state;
		if (skipped && reason !== undefined) {
			const warning: Warning = {
				code: "transport/fallback-skipped",
				message: `rest-api was not tried after native-api failed: ${skipped.detail}.`,
				context: {
					from: "native-api",
					to: "rest-api",
					reason: skipped.reason,
					cause: error.code,
				},
			};
			this.resolved.warnings = [
				...this.resolved.warnings.filter(
					(earlier) => earlier.code !== warning.code,
				),
				warning,
			];
		}
		// Broader than `reason`: another service on that port may also answer
		// with bytes that are not the API's, or not answer the login at all.
		if (
			unknownPort !== undefined &&
			(isConnectionFailure(error) || error.code === "routeros/api-protocol")
		) {
			return withRemediation(
				error,
				`A port with no \`via\` means native-api. If ${unknownPort} is the REST port, pass \`--via rest-api\`, or save \`via=rest-api\` or \`www-port=${unknownPort}\` (\`www-ssl-port=\` for https) on the CDB record.`,
			);
		}
		// Silence is not a refusal, so it does not move to REST by itself.
		if (fallback && error.context?.["phase"] === "login") {
			return withRemediation(
				error,
				"rest-api was not tried, because the router accepted this connection. To use it, pass `--via rest-api`.",
			);
		}
		return error;
	}
}

function closedByCaller(): CentrsError {
	return new CentrsError({
		code: "transport/connection-closed",
		summary: "The connection was closed by the caller before it was ready.",
		remediation: "Open a new connection before sending more commands.",
	});
}

/** A failure to reach the service, as opposed to an answer from it. */
function isConnectionFailure(error: CentrsError): boolean {
	return (
		[
			"transport/connection-closed",
			"transport/connection-refused",
			"transport/network",
			"transport/timeout",
		].includes(error.code) &&
		// An HTTP status is an answer, even a 5xx or one whose body never ended.
		error.context?.["status"] === undefined
	);
}

/**
 * Neither transport reached RouterOS. The native error leads, since that is the
 * transport the caller gets by default. `context.attempts` is in order; its
 * last entry is what `sentWriteWarnings` judges a sent write by.
 */
function bothFailed(
	hop: NonNullable<TransportState["hop"]>,
	rest: CentrsError,
	restEndpoint: string,
): CentrsError {
	const native = hop.error;
	return new CentrsError({
		code: native.code,
		summary: `${native.summary} rest-api was tried next: ${rest.summary}`,
		remediation: native.remediation,
		context: {
			...native.context,
			attempts: [
				{
					via: "native-api",
					endpoint: hop.native.target.baseUrl,
					code: native.code,
					reason: hop.reason,
					summary: native.summary,
				},
				{
					via: "rest-api",
					endpoint: restEndpoint,
					code: rest.code,
					summary: rest.summary,
				},
			],
		},
		cause: native.cause,
		causeData: native.causeData,
	});
}

function withRemediation(error: CentrsError, lead: string): CentrsError {
	return new CentrsError({
		code: error.code,
		summary: error.summary,
		remediation: error.remediation ? `${lead} ${error.remediation}` : lead,
		context: error.context,
		position: error.position,
		cause: error.cause,
		causeData: error.causeData,
	});
}
