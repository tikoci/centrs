/**
 * Shared, reusable transport seam: the `ProtocolAdapter`.
 *
 * The adapter is the single boundary the command orchestrators (retrieve today,
 * execute in WP-1c) drive REST and native-api through. It exposes the read-shaped
 * `inspect`/`getSingleton`/`list` operations plus an `execute` seam for the
 * future write surface, so both transports share one validate → run pipeline and
 * one RouterOS error vocabulary.
 *
 * Dependency direction is `protocols ← retrieve`, never the reverse: this layer
 * must not import retrieve-specific types. Callers pass a small
 * {@link ProtocolAdapterConfig} describing the connection, not a resolved
 * request. Envelope assembly stays in the command layer; the adapter returns raw
 * protocol data.
 */

import { assertRestRequestPath } from "../core/menu-path.ts";
import {
	assertCapability,
	parseRouterOsVersion,
	probeDeviceVersion,
} from "../core/preflight.ts";
import { mapRouterOsError } from "../core/routeros-errors.ts";
import {
	API_ENDING,
	consoleScript,
	endMarkerStatement,
	readConsoleScriptEnd,
	readScriptEnd,
} from "../core/script-end.ts";
import { CentrsError } from "../errors.ts";
import { formatEndpoint } from "./endpoint.ts";
import type { RouterOsProtocol } from "./index.ts";
import {
	createUdpMacTelnetTransport,
	isBroadcastHost,
	type MacAddress,
	type MacTelnetTransport,
	parseMac,
	resolveMacTelnetRoute,
} from "./mac-telnet.ts";
import { MacTelnetConsole } from "./mac-telnet-console.ts";
import {
	type ApiReply,
	byteStringBytes,
	connectNativeApi,
	type NativeApiCommand,
	type NativeApiSession,
} from "./native-api.ts";
import { encodeSshScript, SshExecClient } from "./ssh.ts";

/** Connection inputs an adapter needs, free of retrieve-specific resolver types. */
export interface ProtocolAdapterConfig {
	/** Transport to build. `retrieve` uses `rest-api` or `native-api`. */
	protocol: RouterOsProtocol;
	/** Resolved host (literal address or DNS name). */
	host: string;
	/** Resolved port. */
	port: number;
	/** TLS transport (native-api over api-ssl). REST uses the base URL scheme. */
	tls: boolean;
	/** REST base URL, e.g. `http://host:port`. Also used as the native endpoint label. */
	baseUrl: string;
	/** RouterOS username, when provided. */
	username?: string;
	/** RouterOS password (empty string when none). */
	password: string;
	/** Per-command timeout in milliseconds. */
	timeoutMs: number;
	/** Abandon every operation, including validation and native connection/login. */
	signal?: AbortSignal;
	/** Target device MAC, for L2 transports (mac-telnet). */
	mac?: string;
	/** Client (in-packet source) MAC for mac-telnet; a synthetic one is used when omitted. */
	sourceMac?: string;
	/** SSH private-key path for the ssh/sftp transport (path only). */
	sshKey?: string;
	/**
	 * Opt out of peer verification: accept self-signed TLS certs (REST/native
	 * api-ssl) and disable strict SSH host-key checking. Default `false`
	 * (verify). The single `--insecure` knob across every transport.
	 */
	insecure?: boolean;
}

/** Projection/detail options for a menu `list`. */
export interface RetrieveListOptions extends RetrieveReadOptions {
	proplist?: readonly string[];
	detail?: boolean;
	/** Row filter in REST `.query` form (no leading `?`); native prefixes each with `?`. */
	query?: readonly string[];
}

/** Options every retrieve read takes. */
export interface RetrieveReadOptions {
	/**
	 * Abandon the read: REST aborts the HTTP request at once. Native reads
	 * share the session, so they end when the adapter is closed.
	 */
	signal?: AbortSignal;
}

/** What an adapter can do. Lets callers pick a transport per capability. */
export interface ProtocolAdapterCapabilities {
	retrieve: boolean;
	execute: boolean;
	inspect: boolean;
}

/**
 * A structured CLI-shaped command for the `execute` seam. WP-1c owns
 * canonicalization and validation; this is the minimal typed shape the
 * transports run. Supply `command` for structured path-POST / native `talk`, or
 * `script` for the `/rest/execute` script fallback.
 */
export interface ProtocolExecuteRequest {
	/** Slash-prefixed RouterOS path the command targets, e.g. `/ip/address`. */
	path: string;
	/** Verb appended to the path, e.g. `add`, `set`, `remove`, `print`. */
	command: string;
	/** `name=value` attributes for the command. */
	attributes?: Record<string, string>;
	/** `?query` words (already including the leading `?`), native-api only. */
	queries?: readonly string[];
	/** Raw CLI line for the `/rest/execute` script fallback. */
	script?: string;
	/**
	 * With `script`: print this as a last statement, take it out of `ret`, and
	 * report it as `reachedEnd` (`../core/script-end.ts`, #756). Honored by
	 * every transport; SSH throws when the script did not reach it.
	 */
	endMarker?: string;
	/**
	 * Attribute values and reply strings are byte strings, one code unit per
	 * byte (0–255), instead of UTF-8 text. RouterOS carries `/file` contents
	 * as raw bytes on both wires, so this is how `transfer` moves arbitrary
	 * bytes (#404); a non-ASCII value such as a file name must be passed as its
	 * UTF-8 byte string. Honored by REST and native-api; not with `script`.
	 */
	binary?: boolean;
}

/** Result of an `execute` round-trip. */
export interface ProtocolExecuteResult {
	/** `!re`-style records the command returned (may be empty). */
	records: Record<string, string>[];
	/** Scalar `ret` value from `/rest/execute`, when present. */
	ret?: string;
	/** Whether the script ran to its `endMarker`; absent when none was sent. */
	reachedEnd?: boolean;
}

/**
 * RouterOS verb the `api` orchestrator resolved from the HTTP method (the gh-api
 * `-X` map: `GET`→print, `PUT`→add, `PATCH`→set, `DELETE`→remove, `POST`→run).
 * `print` covers list, get-singleton, and get-one (disambiguated by `id`).
 */
export type ApiVerb = "print" | "add" | "set" | "remove" | "run";

/**
 * A normalized `api` request the orchestrator hands to a transport. It is
 * transport-agnostic: the REST adapter maps the verb to an HTTP method + URL
 * (id-in-path, `.query`/`.proplist` body), the native adapter maps it to a
 * tagged `talk` (`=.id=`, `?`-prefixed queries, `=.proplist=`). The orchestrator
 * owns method→verb, validation, and the write gate; the adapter only executes.
 */
export interface ProtocolApiRequest {
	verb: ApiVerb;
	/** Slash path without id, e.g. `/ip/address`. For `run`, the command target (`/interface/monitor-traffic`); ignored when `script` is set. */
	path: string;
	/** Object id (`*1`) for get-one/set/remove — REST puts it in the URL, native in `=.id=`. */
	id?: string;
	/** Body fields (string values), the JSON object for add/set or the args for a `run` command. */
	attributes?: Record<string, string>;
	/** Row filter in REST `.query` form (no leading `?`), e.g. `["type=ether", "#!"]`; native prefixes each with `?`. */
	query?: readonly string[];
	/** Property projection → REST `.proplist` / native `=.proplist=`. */
	proplist?: readonly string[];
	/** Raw console line for the `/execute` script form (`run`); when set, `path`/`attributes` are ignored. */
	script?: string;
	/**
	 * With `script`: as {@link ProtocolExecuteRequest.endMarker}. `stream` takes it
	 * out of the `!done` attributes and reports `reachedEnd` to `onDone`.
	 */
	endMarker?: string;
	/** `print` only: send the menu's `listen` command instead (the literal `<menu>/listen` endpoint). */
	listen?: boolean;
}

/**
 * One reply of an incremental native command, as RouterOS sent it: an `!re`
 * row, or an `!empty` (zero rows: an empty finite read, a zero-row
 * `print interval=` tick, or a listen cancelled before it sent anything).
 */
export interface ProtocolStreamReply {
	type: "re" | "empty";
	/** The row's attributes; always `{}` for `!empty`. */
	attributes: Record<string, string>;
	/** The reply arrived after `options.signal` aborted (see `ApiReply.afterStop`). */
	afterStop?: true;
}

/** Result of an `apiRequest` round-trip: the response body shaped for the envelope. */
export interface ProtocolApiResult {
	/** REST returns the body verbatim (array / object / scalar); native re-maps `!re` records to the same rest-style shape. */
	data: unknown;
	/** Whether the script ran to its `endMarker`; absent when none was sent. */
	reachedEnd?: boolean;
}

/**
 * Options for a single `execute`/`apiRequest` call. `onSent` fires once the
 * command itself is about to leave for the router: after a native or console
 * login, never during it. A failure before it fired cannot have run the
 * command (#448).
 */
export interface ProtocolSendOptions {
	onSent?: () => void;
}

/** Options for incremental native command replies. */
export interface ProtocolListenOptions {
	/** Abort the listen (sends `/cancel`); the generator then ends cleanly. */
	signal?: AbortSignal;
	/**
	 * Fired once the subscription is on the wire (connection up, listen sentence
	 * written) — a real "listening" barrier for callers/tests that must act only
	 * after the follow is established, instead of a blind timer.
	 */
	onListening?: () => void;
	/**
	 * How long to wait for RouterOS to acknowledge `/cancel` after `signal`
	 * aborts before ending the listen locally. Native API defaults to the
	 * adapter's `timeoutMs`, the same bound as any other reply wait.
	 */
	cancelGraceMs?: number;
	/** Fired when that wait expires without the router's acknowledgement. */
	onCancelUnacknowledged?: () => void;
	/**
	 * Attributes carried by the command's terminal `!done`, not a row frame, and
	 * whether a script ran to its `endMarker` (absent when none was sent).
	 */
	onDone?: (attributes: Record<string, string>, reachedEnd?: boolean) => void;
	/**
	 * Every reply (`re`, `empty`, `trap`, `done`), called synchronously in wire
	 * order as it arrives, before the generator yields it. Concurrent streams
	 * on one connection can be ordered against each other only this way; the
	 * generators' own interleaving depends on microtask scheduling.
	 */
	onReply?: (reply: ProtocolTappedReply) => void;
}

/** A reply seen by {@link ProtocolListenOptions.onReply}. */
export interface ProtocolTappedReply {
	type: "re" | "empty" | "trap" | "done";
	attributes: Record<string, string>;
}

/**
 * Runtime transport seam. The orchestrator drives validation and data fetch
 * through these operations so REST and native-api share the same pipeline and
 * envelope shape.
 */
export interface ProtocolAdapter {
	/** Transport this adapter speaks. */
	readonly protocol: RouterOsProtocol;
	/** Capability flags describing what this adapter supports. */
	readonly capabilities: ProtocolAdapterCapabilities;
	/** `/console/inspect` discovery, completion, syntax help or byte highlight. */
	/** `input` is CLI text for completion or highlight. */
	inspect(
		request: "child" | "completion" | "highlight" | "syntax",
		path: string,
		input?: string,
	): Promise<unknown[]>;
	/** Read a single record (singleton menu) as an object. */
	getSingleton(path: string, options?: RetrieveReadOptions): Promise<unknown>;
	/** Read a menu as an array of records, optionally projected/detailed. */
	list(path: string, options: RetrieveListOptions): Promise<unknown[]>;
	/** Run a CLI-shaped command (WP-1c write surface). */
	execute(
		request: ProtocolExecuteRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolExecuteResult>;
	/** Run a normalized structured `api` request (the gh-api passthrough surface). */
	apiRequest(
		request: ProtocolApiRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolApiResult>;
	/**
	 * Incremental native replies to the literal command (the same mapping as
	 * `apiRequest`; never rewritten into a `listen`). Yields each `!re` and
	 * `!empty` as it arrives, until natural completion, cancellation, or
	 * failure. REST and console transports reject with
	 * `transport/capability-unsupported`.
	 */
	stream(
		request: ProtocolApiRequest,
		options: ProtocolListenOptions,
	): AsyncIterable<ProtocolStreamReply>;
	/** Release any underlying connection. Safe to call when never connected. */
	close(): Promise<void>;
}

/**
 * Build the adapter for the configured protocol. `retrieve` only ever asks for
 * `rest-api` or `native-api`; anything else is treated as REST today.
 */
export function createProtocolAdapter(
	config: ProtocolAdapterConfig,
): ProtocolAdapter {
	if (config.protocol === "native-api") {
		return new NativeApiAdapter(config);
	}
	if (config.protocol === "mac-telnet") {
		return new MacTelnetAdapter(config);
	}
	if (config.protocol === "ssh") {
		return new SshExecAdapter(config);
	}
	return new RestAdapter(config);
}

/** A native adapter whose connection and login can be made before its first command. */
export interface NativeApiConnector extends ProtocolAdapter {
	/**
	 * Connect and log in now. The session is the one later calls use. A failure
	 * is what {@link connectNativeApi} threw, unchanged.
	 */
	open(options?: { connectTimeoutMs?: number }): Promise<void>;
}

export function createNativeApiConnector(
	config: ProtocolAdapterConfig,
): NativeApiConnector {
	return new NativeApiAdapter(config);
}

interface RestResponse {
	status: number;
	text: string;
	data: unknown;
}

class RestAdapter implements ProtocolAdapter {
	readonly protocol: RouterOsProtocol;
	readonly capabilities: ProtocolAdapterCapabilities = {
		retrieve: true,
		execute: true,
		inspect: true,
	};

	constructor(private readonly config: ProtocolAdapterConfig) {
		this.protocol = config.protocol;
	}

	async inspect(
		request: "child" | "completion" | "highlight" | "syntax",
		path: string,
		input?: string,
	): Promise<unknown[]> {
		return this.restPost<unknown[]>(
			"/console/inspect",
			input === undefined ? { request, path } : { request, input },
		);
	}

	async getSingleton(
		path: string,
		options: RetrieveReadOptions = {},
	): Promise<unknown> {
		return this.restGet(path, options.signal);
	}

	async list(path: string, options: RetrieveListOptions): Promise<unknown[]> {
		const hasBody =
			(options.proplist?.length ?? 0) > 0 ||
			(options.query?.length ?? 0) > 0 ||
			options.detail === true;
		if (!hasBody) {
			return (await this.restGet(path, options.signal)) as unknown[];
		}
		const body: {
			".proplist"?: readonly string[];
			".query"?: readonly string[];
			detail?: string;
		} = {};
		if (options.proplist && options.proplist.length > 0) {
			body[".proplist"] = options.proplist;
		}
		if (options.query && options.query.length > 0) {
			body[".query"] = options.query;
		}
		if (options.detail) {
			body.detail = "true";
		}
		return this.restPost<unknown[]>(
			`${path.replace(/\/$/, "")}/print`,
			body,
			options.signal,
		);
	}

	async execute(
		request: ProtocolExecuteRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolExecuteResult> {
		// REST has no session to open first: the request is the command.
		options?.onSent?.();
		if (request.script !== undefined) {
			const data = await this.restPost<unknown>("/execute", {
				script: markedScript(request.script, request.endMarker),
				"as-string": "",
			});
			return readMarkedResult(normalizeRestExecute(data), request.endMarker);
		}
		const target = `${request.path.replace(/\/$/, "")}/${request.command}`;
		if (request.binary) {
			// RouterOS stores the UTF-8 encoding of each JSON code point, so a
			// `\u0080` escape lands as `c2 80`; only raw bytes in the body are
			// exact. Replies carry 0x80–0xff unescaped too (CHR, #404).
			const response = await this.fetchRest(
				target,
				{
					method: "POST",
					body: byteStringBytes(JSON.stringify(request.attributes ?? {})),
					headers: { "Content-Type": "application/json" },
				},
				true,
			);
			return normalizeRestExecute(response.data);
		}
		const data = await this.restPost<unknown>(target, request.attributes ?? {});
		return normalizeRestExecute(data);
	}

	async apiRequest(
		request: ProtocolApiRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolApiResult> {
		options?.onSent?.();
		const base = request.path.replace(/\/$/, "");
		switch (request.verb) {
			case "print": {
				const hasQuery = (request.query?.length ?? 0) > 0;
				const hasProplist = (request.proplist?.length ?? 0) > 0;
				if (request.id && !hasQuery && !hasProplist) {
					// GET one by id: RouterOS REST addresses a single object in the URL.
					return {
						data: await this.requestRest("GET", `${base}/${request.id}`),
					};
				}
				if (request.id || hasQuery || hasProplist) {
					// A GET cannot carry a body, so `.query`/`.proplist` projection (and an
					// id, folded into `.query` as `.id=`) rides a POST to the `/print`
					// sub-endpoint — the documented REST idiom, matching native's `?`-words.
					const data = await this.requestRest(
						"POST",
						`${base}/print`,
						restQueryBody(request),
					);
					// An id addresses one row → unwrap to a single object, matching the
					// GET-by-id shape and native's `?.id=` read.
					if (request.id && Array.isArray(data)) {
						return { data: data[0] ?? null };
					}
					return { data };
				}
				return { data: await this.requestRest("GET", base) };
			}
			case "add":
				return {
					data: await this.requestRest("PUT", base, request.attributes ?? {}),
				};
			case "set":
				return {
					data: await this.requestRest(
						"PATCH",
						`${base}/${request.id}`,
						request.attributes ?? {},
					),
				};
			case "remove":
				return {
					data: await this.requestRest("DELETE", `${base}/${request.id}`),
				};
			case "run": {
				if (request.script !== undefined) {
					// Sync script run: `as-string` makes `/rest/execute` block and return the
					// captured output rather than scheduling an async job (CHR-grounded).
					const body = await this.requestRest("POST", "/execute", {
						script: markedScript(request.script, request.endMarker),
						"as-string": "",
					});
					const { ret, records, reachedEnd } = readMarkedResult(
						normalizeRestExecute(body),
						request.endMarker,
					);
					return { data: ret ?? records, reachedEnd };
				}
				return {
					data: await this.requestRest("POST", base, {
						...request.attributes,
						...restQueryBody(request),
					}),
				};
			}
			default:
				return exhaustiveApiVerb(request.verb);
		}
	}

	// REST cannot hold an open-ended follow (the 60s cap); streaming is native-only.
	// biome-ignore lint/correctness/useYield: a throw-only async generator yields nothing.
	async *stream(): AsyncGenerator<ProtocolStreamReply> {
		throw new CentrsError({
			code: "transport/capability-unsupported",
			summary: "REST cannot follow an open-ended `--stream` (60s cap).",
			remediation:
				"Open-ended follow is native-api only: use `--via native-api`, or drop `--stream` for a bounded one-shot.",
			context: { protocol: this.protocol, capability: "stream" },
		});
	}

	async close(): Promise<void> {
		// REST is stateless; nothing to release.
	}

	private async requestRest(
		method: string,
		path: string,
		body?: Record<string, unknown>,
	): Promise<unknown> {
		const init: RequestInit =
			body === undefined
				? { method }
				: {
						method,
						body: JSON.stringify(body),
						headers: { "Content-Type": "application/json" },
					};
		const response = await this.fetchRest(path, init);
		return response.data;
	}

	private async restGet(path: string, signal?: AbortSignal): Promise<unknown> {
		const response = await this.fetchRest(path, { method: "GET", signal });
		return response.data;
	}

	private async restPost<T = unknown>(
		path: string,
		body: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<T> {
		const response = await this.fetchRest(path, {
			method: "POST",
			body: JSON.stringify(body),
			headers: { "Content-Type": "application/json" },
			signal,
		});
		return response.data as T;
	}

	private async fetchRest(
		path: string,
		init: RequestInit,
		binary = false,
	): Promise<RestResponse> {
		const url = joinRestUrl(this.config.baseUrl, path);
		const headers = new Headers(init.headers);
		if (this.config.username) {
			headers.set(
				"Authorization",
				`Basic ${Buffer.from(`${this.config.username}:${this.config.password}`, "utf8").toString("base64")}`,
			);
		}

		const controller = new AbortController();
		const timeoutHandle = setTimeout(
			() => controller.abort("timeout"),
			this.config.timeoutMs,
		);

		// Unified TLS trust: verify by default, accept self-signed only when the
		// caller opted in with `--insecure` (RouterOS ships self-signed www-ssl
		// certs). Bun honors a `tls` field on the fetch init at runtime.
		const fetchInit: RequestInit & {
			tls?: { rejectUnauthorized?: boolean };
		} = {
			...init,
			headers,
			// RouterOS REST never redirects. Following one could resend a write in
			// plaintext, or lose track of whether the first server got it.
			redirect: "manual",
			// A caller's signal abandons the request; the timeout still applies.
			signal: AbortSignal.any([
				controller.signal,
				...[init.signal, this.config.signal].filter(
					(signal): signal is AbortSignal =>
						signal !== undefined && signal !== null,
				),
			]),
			tls: { rejectUnauthorized: this.config.insecure !== true },
		};

		let status: number | undefined;
		try {
			const response = await fetch(url, fetchInit);
			status = response.status;
			if (status >= 300 && status <= 399) {
				// The headers decide it; the body may never end.
				void response.body?.cancel().catch(() => {});
				throw this.redirectError(status, path, response.headers);
			}
			// A binary reply decodes as a byte string through Buffer's latin1;
			// WHATWG latin1 is windows-1252 and loses 0x80–0x9f. Errors stay UTF-8
			// text for the message.
			const text = Buffer.from(await response.arrayBuffer()).toString(
				binary && response.ok ? "latin1" : "utf8",
			);
			const data = parseResponseBody(text);
			if (!response.ok) {
				throw this.mapHttpFailure(
					response.status,
					text,
					data,
					path,
					response.headers,
				);
			}

			return { status: response.status, text, data };
		} catch (error) {
			if (error instanceof CentrsError) {
				throw error;
			}
			throw this.mapTransportFailure(error, path, status);
		} finally {
			clearTimeout(timeoutHandle);
		}
	}

	private redirectError(
		status: number,
		path: string,
		headers: Headers,
	): CentrsError {
		const { protocol, host, port, baseUrl } = this.config;
		const location = redirectOrigin(headers, baseUrl);
		const toHttps =
			baseUrl.startsWith("http://") && location?.startsWith("https://");
		return new CentrsError({
			code: "transport/redirect-refused",
			summary: `${formatEndpoint(host, port)} answered with a redirect (HTTP ${status}), which centrs does not follow.`,
			remediation: `RouterOS REST does not redirect, so a proxy or another web server answered. Target the router's own REST service, or fix the proxy.${toHttps ? " If the router serves REST over HTTPS at this address, use `--via https` without `http://` in the target." : ""}`,
			context: {
				via: protocol,
				host,
				port,
				path,
				status,
				...(location !== undefined ? { location } : {}),
			},
		});
	}

	private mapHttpFailure(
		status: number,
		text: string,
		data: unknown,
		path: string,
		headers: Headers,
	): CentrsError {
		const { protocol, host, port } = this.config;
		if (status === 401 || status === 403) {
			if (!isRouterOsAuthReply(status, data, headers)) {
				return new CentrsError({
					code: "transport/edge-auth-failed",
					summary: `An HTTP layer in front of RouterOS at ${formatEndpoint(host, port)} refused the request (HTTP ${status}); RouterOS did not answer it.`,
					remediation:
						"An auth proxy, tunnel edge, or WAF wants its own credentials, and centrs sends only RouterOS Basic auth. Point `--host` at an address that reaches RouterOS directly, or at a local proxy that authenticates to that layer for you. Changing the RouterOS username or password will not help.",
					context: {
						via: protocol,
						host,
						port,
						path,
						status,
						...edgeEvidence(headers),
					},
					causeData: data ?? text,
				});
			}
			return new CentrsError({
				code: "transport/auth-failed",
				summary: `RouterOS rejected the REST credentials for ${formatEndpoint(host, port)}.`,
				remediation:
					"Check `--username` / `--password` or the matching `CENTRS_*` environment variables. RouterOS answers the same 401 when the user's group lacks the `rest-api` policy or the user's `address` excludes this client.",
				context: { via: protocol, host, port, path, status },
				causeData: data ?? text,
			});
		}

		const detail = isPlainObject(data)
			? readRecordString(data, "detail")
			: undefined;
		if (detail !== undefined) {
			// RouterOS reports a policy refusal as HTTP 500 with a `(9)` detail.
			// It is a deterministic router answer, not a dropped connection, so it
			// must not reach the 5xx retry path below.
			const mapped = mapRouterOsError(detail, {
				transport: "rest-api",
				httpStatus: status,
				context: { via: protocol, host, port, path, status },
			});
			if (mapped.code === "routeros/permission-denied") {
				return mapped;
			}
		}

		if (status >= 500 && status <= 599) {
			// A 5xx is a transient server/connection drop (RouterOS REST under
			// fanout load drops a fraction of parallel POSTs). Classify it as a
			// transport drop, not a `routeros/*` request failure, so the fanout
			// retry allowlist can retry it without blanket-retrying real
			// router-side rejections.
			return new CentrsError({
				code: "transport/connection-closed",
				summary: `RouterOS REST returned HTTP ${status} for ${path}; the connection was dropped before a result.`,
				remediation:
					"Retry the request; if it persists, reduce fanout concurrency or check RouterOS REST service health.",
				context: { via: protocol, host, port, path, status },
				causeData: data ?? text,
			});
		}

		const rawRouterOsError = detail ?? text;
		return mapRouterOsError(rawRouterOsError, {
			transport: "rest-api",
			httpStatus: status,
			context: { via: protocol, host, port, path, status },
		});
	}

	/** `status` is set when the reply had started: the router answered, then stalled. */
	private mapTransportFailure(
		error: unknown,
		path: string,
		status?: number,
	): CentrsError {
		const { protocol, host, port, timeoutMs } = this.config;
		const answered = status === undefined ? {} : { status };
		const signals = collectTransportSignals(error);
		const codes = signals.codes.map((code) => code.toLowerCase());
		const messages = signals.messages.map((message) => message.toLowerCase());
		if (
			codes.includes("abort_err") ||
			messages.some((candidate) => candidate.includes("timeout"))
		) {
			return new CentrsError({
				code: "transport/timeout",
				summary: `Timed out waiting for ${protocol} to respond from ${formatEndpoint(host, port)}.`,
				remediation:
					"Increase `--timeout` within the REST ceiling, or confirm the host and port are reachable.",
				context: { via: protocol, host, port, path, timeoutMs, ...answered },
				cause: error,
			});
		}

		if (
			codes.some(
				(code) => code === "econnrefused" || code === "connectionrefused",
			) ||
			messages.some(
				(candidate) =>
					candidate.includes("econnrefused") ||
					candidate.includes("connection refused") ||
					candidate.includes("unable to connect"),
			)
		) {
			return new CentrsError({
				code: "transport/connection-refused",
				summary: `Connection refused by ${formatEndpoint(host, port)} over ${protocol}.`,
				remediation:
					"Check that the RouterOS REST service is enabled on that port and that any local forwarding or firewall rules are correct.",
				context: { via: protocol, host, port, path },
				cause: error,
			});
		}

		if (
			codes.some((code) => ["enotfound", "eai_again", "dns"].includes(code)) ||
			messages.some(
				(candidate) =>
					candidate.includes("enotfound") ||
					candidate.includes("eai_again") ||
					candidate.includes("dns") ||
					candidate.includes("could not resolve") ||
					candidate.includes("name lookup"),
			)
		) {
			return new CentrsError({
				code: "transport/dns",
				summary: `Could not resolve ${host} for ${protocol}.`,
				remediation:
					"Check the host spelling, DNS configuration, or pass a literal address with `--host`.",
				context: { via: protocol, host, port, path },
				cause: error,
			});
		}

		if (messages.some((candidate) => candidate.includes("certificate"))) {
			return new CentrsError({
				code: "transport/tls-certificate",
				summary: `TLS certificate validation failed for ${formatEndpoint(host, port)}.`,
				remediation:
					"RouterOS ships a self-signed certificate by default. Install a trusted chain, or pass `--insecure` (`CENTRS_INSECURE=1`) to accept it; an HTTP URL also avoids TLS.",
				context: { via: protocol, host, port, path },
				cause: error,
			});
		}

		// Once a reply has started, the handshake is long done.
		if (codes.includes("eproto") && status === undefined) {
			return new CentrsError({
				code: "transport/tls-handshake-failed",
				summary: `${formatEndpoint(host, port)} did not complete a TLS handshake for REST.`,
				remediation:
					"Either the port belongs to a plaintext service, or `www-ssl` has no certificate (`/ip/service/set www-ssl certificate=<name>`). Use the `www-ssl` port, or `--via http` with the `www` port and no `https://` in the target, which sends the login unencrypted.",
				context: { via: protocol, host, port, path, tls: true },
				cause: error,
			});
		}

		if (codes.includes("malformed_http_response")) {
			return new CentrsError({
				code: "transport/network",
				summary: `${formatEndpoint(host, port)} answered, but not with HTTP.`,
				remediation:
					"The port may belong to another service: use `--via https` without `http://` in the target for a `www-ssl` port, or `--via native-api` for an API port (the `api-ssl` one if a CDB record saves `via=https` or `via=api-ssl`).",
				context: { via: protocol, host, port, path, ...answered },
				cause: error,
			});
		}

		return new CentrsError({
			code: "transport/network",
			summary: `Network request to ${formatEndpoint(host, port)} failed over ${protocol}.`,
			remediation:
				"Check the host, port, and service availability, then re-run with `--format json` if you need the structured cause data.",
			context: { via: protocol, host, port, path, ...answered },
			cause: error,
		});
	}
}

/** One native sentence shape for one-shot and incremental API requests. */
function nativeCommandFor(request: ProtocolApiRequest): NativeApiCommand {
	const base = request.path.replace(/\/$/, "");
	const command: NativeApiCommand = {
		command:
			request.script !== undefined
				? "/execute"
				: request.verb === "run"
					? base
					: request.verb === "print" && request.listen
						? `${base}/listen`
						: `${base}/${request.verb}`,
		attributes:
			request.script !== undefined
				? {
						script: markedScript(request.script, request.endMarker),
						"as-string": "",
					}
				: { ...request.attributes },
	};
	if (request.verb === "set" || request.verb === "remove") {
		command.attributes = { ...command.attributes, ".id": request.id ?? "" };
	}
	const queries = (request.query ?? []).map((word) => `?${word}`);
	if (request.id && request.verb === "print")
		queries.push(`?.id=${request.id}`);
	if (queries.length > 0) command.queries = queries;
	if (request.proplist?.length) command.proplist = request.proplist;
	return command;
}

class NativeApiAdapter implements NativeApiConnector {
	readonly protocol: RouterOsProtocol;
	readonly capabilities: ProtocolAdapterCapabilities = {
		retrieve: true,
		execute: true,
		inspect: true,
	};
	private session?: NativeApiSession;
	private readonly onAbort = (): void => {
		this.session?.close();
	};

	constructor(private readonly config: ProtocolAdapterConfig) {
		this.protocol = config.protocol;
		config.signal?.addEventListener("abort", this.onAbort, { once: true });
	}

	async inspect(
		request: "child" | "completion" | "highlight" | "syntax",
		path: string,
		input?: string,
	): Promise<unknown[]> {
		const replies = await this.talk({
			command: "/console/inspect",
			attributes: input === undefined ? { request, path } : { request, input },
		});
		return repliesToRecords(replies);
	}

	async getSingleton(path: string): Promise<unknown> {
		const replies = await this.talk({
			command: `${path.replace(/\/$/, "")}/print`,
		});
		const records = repliesToRecords(replies);
		return records[0] ?? {};
	}

	async list(path: string, options: RetrieveListOptions): Promise<unknown[]> {
		const command: NativeApiCommand = {
			command: `${path.replace(/\/$/, "")}/print`,
		};
		if (options.proplist && options.proplist.length > 0) {
			command.proplist = options.proplist;
		}
		if (options.detail) {
			command.attributes = { detail: "" };
		}
		if (options.query && options.query.length > 0) {
			command.queries = options.query.map((word) => `?${word}`);
		}
		const replies = await this.talk(command);
		return repliesToRecords(replies);
	}

	async execute(
		request: ProtocolExecuteRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolExecuteResult> {
		if (request.script !== undefined) {
			const { script, endMarker } = request;
			return readMarkedResult(
				normalizeNativeExecute(
					await this.executeScript(markedScript(script, endMarker), options),
				),
				endMarker,
			);
		}
		const command: NativeApiCommand = {
			command: `${request.path.replace(/\/$/, "")}/${request.command}`,
		};
		if (request.attributes && Object.keys(request.attributes).length > 0) {
			command.attributes = request.attributes;
		}
		if (request.queries && request.queries.length > 0) {
			command.queries = request.queries;
		}
		if (request.binary) {
			command.binary = true;
		}
		const replies = await this.talk(command, options);
		return { records: repliesToRecords(replies) };
	}

	/**
	 * Run a script through native `/execute` with `as-string`, the sole shared
	 * path for both the CLI-shaped `execute` command and the `api` run+script
	 * verb: without `as-string` the native API schedules a background job and
	 * returns only its id rather than the captured output (CHR-grounded —
	 * mirrors REST `/rest/execute`).
	 */
	private async executeScript(
		script: string,
		options?: ProtocolSendOptions,
	): Promise<Record<string, string>[]> {
		const replies = await this.talk(
			{
				command: "/execute",
				attributes: { script, "as-string": "" },
			},
			options,
		);
		return repliesToRecords(replies);
	}

	async apiRequest(
		request: ProtocolApiRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolApiResult> {
		const replies = await this.talk(nativeCommandFor(request), options);
		const records = repliesToRecords(replies);
		switch (request.verb) {
			case "print": {
				const plain = !request.query?.length && !request.proplist?.length;
				if (request.id) {
					// REST answers a plain GET of an absent row with 404.
					if (plain && !request.listen && records.length === 0) {
						throw mapRouterOsError("no such item", {
							transport: "native-api",
							context: { path: request.path, id: request.id },
						});
					}
					return { data: records[0] ?? null };
				}
				// A plain GET of a singleton is an object over REST. Native sends one
				// row for it, and only a singleton's row has no `.id` (CHR 7.25.3:
				// every readable menu compared, 81 singletons, no exception).
				const [only] = records;
				return {
					data:
						plain && records.length === 1 && only && !(".id" in only)
							? only
							: records,
				};
			}
			case "add":
			case "set": {
				const data = restStyleMutationData(records);
				const id =
					request.verb === "set"
						? request.id
						: isPlainObject(data)
							? readRecordString(data, ".id")
							: undefined;
				return { data: (await this.readBack(request.path, id)) ?? data };
			}
			case "remove":
				return { data: restStyleMutationData(records) };
			case "run": {
				if (request.script !== undefined) {
					const { ret, reachedEnd } = readMarkedResult(
						normalizeNativeExecute(records),
						request.endMarker,
					);
					return { data: ret ?? restStyleRunData(records), reachedEnd };
				}
				return {
					data:
						// A scalar command answers in `!done` alone, which REST
						// returns as one object (`{"ret": …}`).
						replies.length === 1 && replies[0]?.type === "!done"
							? (records[0] ?? records)
							: records,
				};
			}
			default:
				return exhaustiveApiVerb(request.verb);
		}
	}

	/**
	 * The row an add or set wrote. REST answers both with the whole row and
	 * native with at most its id, so native reads it on the same session (equal
	 * to REST's reply on seven menus, CHR 7.25.3). The write already succeeded:
	 * a failed read only costs the caller the extra fields.
	 */
	private async readBack(
		path: string,
		id: string | undefined,
	): Promise<Record<string, string> | undefined> {
		if (id === undefined) return undefined;
		try {
			const replies = await this.talk(
				nativeCommandFor({ verb: "print", path, id }),
			);
			return repliesToRecords(replies)[0];
		} catch {
			return undefined;
		}
	}

	async *stream(
		request: ProtocolApiRequest,
		options: ProtocolListenOptions,
	): AsyncGenerator<ProtocolStreamReply> {
		if (options.signal?.aborted) return;
		const session = await this.connect();
		const { onReply, onDone } = options;
		const readDone = (attributes: Record<string, string>) =>
			readMarkedDone(attributes, request.endMarker);
		for await (const reply of session.listen(nativeCommandFor(request), {
			...options,
			cancelGraceMs: options.cancelGraceMs ?? this.config.timeoutMs,
			onDone: onDone
				? (done) => {
						const { attributes, reachedEnd } = readDone(done);
						onDone(attributes, reachedEnd);
					}
				: undefined,
			onReply: onReply
				? (reply) =>
						onReply({
							type: reply.type.slice(1) as ProtocolTappedReply["type"],
							attributes:
								reply.type === "!done"
									? readDone(reply.attributes).attributes
									: { ...reply.attributes },
						})
				: undefined,
		})) {
			yield {
				type: reply.type === "!empty" ? "empty" : "re",
				attributes: { ...reply.attributes },
				...(reply.afterStop ? { afterStop: true as const } : {}),
			};
		}
	}

	async close(): Promise<void> {
		this.config.signal?.removeEventListener("abort", this.onAbort);
		this.session?.close();
		this.session = undefined;
	}

	async open(options: { connectTimeoutMs?: number } = {}): Promise<void> {
		await this.connect(options.connectTimeoutMs);
	}

	private async connect(connectTimeoutMs?: number): Promise<NativeApiSession> {
		this.config.signal?.throwIfAborted();
		if (this.session) {
			return this.session;
		}
		const { session } = await connectNativeApi({
			host: this.config.host,
			port: this.config.port,
			username: this.config.username ?? "",
			password: this.config.password,
			tls: this.config.tls,
			// Unified TLS trust: verify api-ssl peers by default; `--insecure` accepts
			// RouterOS's self-signed cert. (Previously native-api always accepted.)
			rejectUnauthorized: this.config.insecure !== true,
			timeoutMs: this.config.timeoutMs,
			connectTimeoutMs,
			signal: this.config.signal,
		});
		if (this.config.signal?.aborted) {
			session.close();
			this.config.signal.throwIfAborted();
		}
		this.session = session;
		return session;
	}

	private async talk(
		command: NativeApiCommand,
		options?: ProtocolSendOptions,
	): Promise<ApiReply[]> {
		// Connecting logs in lazily; only the sentence after `/login` is the command.
		const session = await this.connect();
		options?.onSent?.();
		try {
			return await this.withTimeout(session.talk(command));
		} catch (error) {
			// v6 rejects these generated sentences before evaluating the user's input.
			if (
				error instanceof CentrsError &&
				((command.command === "/console/inspect" &&
					error.code === "routeros/unknown-path") ||
					(command.command === "/execute" &&
						command.attributes?.["as-string"] !== undefined &&
						error.code === "routeros/api-trap" &&
						error.context?.["detail"] === "unknown parameter"))
			) {
				// A failed diagnostic read must preserve the initial fault.
				const device = await probeDeviceVersion(this).catch(() => undefined);
				// A 7.0 prerelease sorts below 7.0 but is not a v6 device.
				if (!device || parseRouterOsVersion(device.version)?.major !== 6)
					throw error;
				assertCapability(
					{
						capability: "native-console-validation",
						summary:
							"use native API console validation or capture script output",
						supported: [{ min: "7.0" }],
						remediation:
							"For a known read on RouterOS 6, use a structured command such as `/system/identity/print` with `--no-validate`. Scripts still require RouterOS 7.",
					},
					device,
				);
			}
			throw error;
		}
	}

	private async withTimeout<T>(promise: Promise<T>): Promise<T> {
		const timeoutMs = this.config.timeoutMs;
		let handle: ReturnType<typeof setTimeout> | undefined;
		const endpoint = this.config.baseUrl;
		// Swallow the eventual rejection from the raced command so that closing
		// the session below (which rejects the in-flight talk) cannot surface as
		// an unhandled rejection once the timeout has already won the race.
		promise.catch(() => undefined);
		const timeout = new Promise<never>((_resolve, reject) => {
			handle = setTimeout(() => {
				// Reject with the timeout error first so it wins the race, then
				// tear down the connection (which rejects the pending talk with
				// transport/connection-closed — now harmlessly ignored).
				reject(
					new CentrsError({
						code: "transport/timeout",
						summary: `The RouterOS API command to ${endpoint} timed out after ${timeoutMs}ms.`,
						remediation:
							"Raise `--timeout`, or confirm the api service is responsive.",
						context: { via: "native-api", endpoint, timeoutMs },
					}),
				);
				this.session?.close();
				this.session = undefined;
			}, timeoutMs);
		});
		try {
			return await Promise.race([promise, timeout]);
		} finally {
			if (handle !== undefined) {
				clearTimeout(handle);
			}
		}
	}
}

/**
 * MAC-Telnet execute adapter: drives a {@link MacTelnetConsole} over a UDP
 * datagram transport. Unlike REST/native this is a console transport, so it is
 * **execute-only** — `retrieve`/`inspect` are not mac-telnet capabilities
 * (matrix: retrieve/mac-telnet is out of scope), and `execute` runs the raw CLI
 * line over the console and returns the captured output as `ret`. Validation
 * over mac-telnet is the console `:parse` gate (see `execute.ts`).
 */
class MacTelnetAdapter implements ProtocolAdapter {
	readonly protocol: RouterOsProtocol = "mac-telnet";
	readonly capabilities: ProtocolAdapterCapabilities = {
		retrieve: false,
		execute: true,
		inspect: false,
	};
	private readonly destinationMac: MacAddress;
	/** Explicit client MAC from config; when unset, connect() resolves the real egress MAC. */
	private readonly explicitSourceMac?: MacAddress;
	private transport?: MacTelnetTransport;
	private console?: MacTelnetConsole;
	private opening?: Promise<MacTelnetConsole>;

	constructor(private readonly config: ProtocolAdapterConfig) {
		if (!config.mac) {
			throw new CentrsError({
				code: "internal/unhandled",
				summary: "The mac-telnet adapter was built without a target MAC.",
				remediation:
					"Report this bug; resolveTarget must set target.mac for mac-telnet.",
			});
		}
		this.destinationMac = parseMac(config.mac);
		this.explicitSourceMac = config.sourceMac
			? parseMac(config.sourceMac)
			: undefined;
	}

	private unsupported(operation: string): CentrsError {
		return new CentrsError({
			code: "transport/capability-unsupported",
			summary: `mac-telnet does not support ${operation}.`,
			remediation:
				"mac-telnet is an execute/terminal (console) transport; use `--via rest-api`/`native-api` to read structured data.",
			context: { via: "mac-telnet", operation },
		});
	}

	inspect(): Promise<unknown[]> {
		return Promise.reject(this.unsupported("/console/inspect"));
	}

	getSingleton(): Promise<unknown> {
		return Promise.reject(this.unsupported("singleton reads"));
	}

	list(): Promise<unknown[]> {
		return Promise.reject(this.unsupported("menu reads"));
	}

	async execute(
		request: ProtocolExecuteRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolExecuteResult> {
		const cli = request.script;
		if (cli === undefined) {
			throw new CentrsError({
				code: "internal/unhandled",
				summary:
					"mac-telnet execute requires a raw CLI line (script), not a structured path command.",
				remediation:
					"Report this bug; runCommand must pass the raw command as `script` for mac-telnet.",
			});
		}
		const console = await this.open();
		options?.onSent?.();
		const { endMarker } = request;
		if (endMarker === undefined) {
			const { output } = await console.run(cli);
			return { records: [], ret: output };
		}
		const { output } = await console.run(consoleScript(cli, endMarker), cli);
		const { text, reachedEnd } = readConsoleScriptEnd(output, endMarker);
		return { records: [], ret: text, reachedEnd };
	}

	apiRequest(): Promise<ProtocolApiResult> {
		return Promise.reject(this.unsupported("structured api requests"));
	}

	// biome-ignore lint/correctness/useYield: a reject-only async generator yields nothing.
	async *stream(): AsyncGenerator<ProtocolStreamReply> {
		throw this.unsupported("incremental native replies");
	}

	async close(): Promise<void> {
		this.console?.close();
		this.transport?.close();
		this.console = undefined;
		this.transport = undefined;
		this.opening = undefined;
	}

	private open(): Promise<MacTelnetConsole> {
		if (this.console?.isReady) {
			return Promise.resolve(this.console);
		}
		if (!this.opening) {
			// On failure, tear down any partial socket/console and clear `opening` so
			// a later call can retry cleanly rather than re-await a rejected promise.
			this.opening = this.connect().catch((error) => {
				this.console?.close();
				this.transport?.close();
				this.console = undefined;
				this.transport = undefined;
				this.opening = undefined;
				throw error;
			});
		}
		return this.opening;
	}

	private async connect(): Promise<MacTelnetConsole> {
		const { sourceMac, host } = await this.resolveRoute();
		const transport = createUdpMacTelnetTransport({
			host,
			port: this.config.port,
			broadcast: isBroadcastHost(host),
		});
		await transport.ready();
		const console = new MacTelnetConsole({
			sink: transport,
			sourceMac,
			destinationMac: this.destinationMac,
			username: this.config.username ?? "",
			password: this.config.password,
			primeTimeoutMs: Math.max(this.config.timeoutMs, 30_000),
			commandTimeoutMs: this.config.timeoutMs,
		});
		transport.onMessage((bytes) => console.handlePacket(bytes));
		this.transport = transport;
		this.console = console;
		await console.open();
		return console;
	}

	/**
	 * Decide the in-packet source MAC and UDP delivery host. RouterOS only replies
	 * to a SESSIONSTART whose in-packet source MAC is the sending interface's real
	 * MAC, so a synthetic MAC is only a last resort.
	 *
	 * - An explicit configured source MAC always wins (keeps the configured host).
	 * - The default delivery host (the `255.255.255.255` sentinel) means "find the
	 *   device": spray every interface's directed broadcast and use the one that
	 *   answers — the only path that reaches a device on a non-default-route NIC
	 *   (e.g. ZeroTier), where WinBox's MAC connection also works.
	 * - An explicit host is honored, using that interface's real egress MAC.
	 */
	private resolveRoute(): Promise<{ sourceMac: MacAddress; host: string }> {
		return resolveMacTelnetRoute({
			destinationMac: this.destinationMac,
			host: this.config.host,
			port: this.config.port,
			timeoutMs: this.config.timeoutMs,
			explicitSourceMac: this.explicitSourceMac,
		});
	}
}

/**
 * Execute over SSH. RouterOS grants no pseudo-tty, but `ssh host "<command>"`
 * runs one single-line console command and returns clean output, so this is a
 * per-command batch adapter (like the SFTP client) — no persistent session,
 * `close()` is a no-op. It is a console transport: only the raw-CLI (`script`)
 * execute path applies; structured reads/inspect are unsupported (use
 * rest-api/native-api). Validation rides the shared `:put [:parse …]` gate the
 * orchestrator runs through `execute({ script })`.
 */
class SshExecAdapter implements ProtocolAdapter {
	readonly protocol: RouterOsProtocol = "ssh";
	readonly capabilities: ProtocolAdapterCapabilities = {
		retrieve: false,
		execute: true,
		inspect: false,
	};
	private readonly client: SshExecClient;

	constructor(config: ProtocolAdapterConfig) {
		this.client = new SshExecClient({
			host: config.host,
			port: config.port,
			username: config.username,
			sshKey: config.sshKey,
			insecure: config.insecure,
			timeoutMs: config.timeoutMs,
		});
	}

	private unsupported(operation: string): CentrsError {
		return new CentrsError({
			code: "transport/capability-unsupported",
			summary: `ssh does not support ${operation}.`,
			remediation:
				"ssh is an execute/terminal (console) transport; use `--via rest-api`/`native-api` to read structured data.",
			context: { via: "ssh", operation },
		});
	}

	inspect(): Promise<unknown[]> {
		return Promise.reject(this.unsupported("/console/inspect"));
	}

	getSingleton(): Promise<unknown> {
		return Promise.reject(this.unsupported("singleton reads"));
	}

	list(): Promise<unknown[]> {
		return Promise.reject(this.unsupported("menu reads"));
	}

	async execute(
		request: ProtocolExecuteRequest,
		options?: ProtocolSendOptions,
	): Promise<ProtocolExecuteResult> {
		const cli = request.script;
		if (cli === undefined) {
			throw new CentrsError({
				code: "internal/unhandled",
				summary:
					"ssh execute requires a raw CLI line (script), not a structured path command.",
				remediation:
					"Report this bug; runCommand must pass the raw command as `script` for ssh.",
			});
		}
		// A script SSH cannot carry is refused before anything is sent (#576).
		const wire = encodeSshScript(cli);
		// One `ssh` process spans connect, login and the command, so the client
		// fires `onSent` from this invocation's evidence that it reached
		// RouterOS, not before connecting. Without `onSent` this is a check.
		const { endMarker } = request;
		const output = await this.client.exec(wire, { ...options, endMarker });
		return {
			records: [],
			ret: output,
			...(endMarker === undefined ? {} : { reachedEnd: true }),
		};
	}

	apiRequest(): Promise<ProtocolApiResult> {
		return Promise.reject(this.unsupported("structured api requests"));
	}

	// biome-ignore lint/correctness/useYield: a reject-only async generator yields nothing.
	async *stream(): AsyncGenerator<ProtocolStreamReply> {
		throw this.unsupported("incremental native replies");
	}

	close(): Promise<void> {
		return Promise.resolve();
	}
}

/** REST `.query` / `.proplist` projection body for a POST `/print`. */
function restQueryBody(request: ProtocolApiRequest): Record<string, unknown> {
	const body: Record<string, unknown> = {};
	// Fold an id into `.query` as `.id=<id>` so id+query/proplist reads work over
	// REST exactly as they do over native (`?.id=` plus the `?`-words).
	const query = [
		...(request.id ? [`.id=${request.id}`] : []),
		...(request.query ?? []),
	];
	if (query.length > 0) {
		body[".query"] = query;
	}
	if (request.proplist && request.proplist.length > 0) {
		body[".proplist"] = request.proplist;
	}
	return body;
}

/**
 * Re-map a native add/set/remove reply to the rest-style shape. `add` returns the
 * new id in `=ret=`; surface it as `{".id": ret}`, which is the result only when
 * the row cannot be read back. `set`/`remove` reply with a bare `!done` (no records) → no
 * meaningful body, mirrored as `null`.
 */
function restStyleMutationData(
	records: readonly Record<string, string>[],
): unknown {
	if (records.length === 0) {
		return null;
	}
	const record = records[0] ?? {};
	const ret = record["ret"];
	if (typeof ret === "string" && /^\*[0-9A-F]+$/i.test(ret)) {
		return { ".id": ret };
	}
	return records.length === 1 ? record : records;
}

/** Re-map a native `/execute` reply: prefer the captured `ret` string, else the records. */
function restStyleRunData(records: readonly Record<string, string>[]): unknown {
	const ret = records.length === 1 ? records[0]?.["ret"] : undefined;
	if (typeof ret === "string") {
		return ret;
	}
	return records.length === 1 ? records[0] : records;
}

function exhaustiveApiVerb(verb: never): never {
	throw new Error(`Unhandled api verb: ${String(verb)}`);
}

function markedScript(script: string, endMarker: string | undefined): string {
	return endMarker === undefined
		? script
		: `${script}\n${endMarkerStatement(endMarker)}`;
}

function readMarkedResult(
	result: ProtocolExecuteResult,
	endMarker: string | undefined,
): ProtocolExecuteResult {
	if (endMarker === undefined) return result;
	if (result.ret === undefined) return { ...result, reachedEnd: false };
	const { text, reachedEnd } = readScriptEnd(result.ret, endMarker, API_ENDING);
	return { ...result, ret: text, reachedEnd };
}

/** {@link readMarkedResult} for the `!done` that ends a streamed script. */
function readMarkedDone(
	done: Record<string, string>,
	endMarker: string | undefined,
): { attributes: Record<string, string>; reachedEnd?: boolean } {
	const { ret, reachedEnd } = readMarkedResult(
		{ records: [], ret: done["ret"] },
		endMarker,
	);
	return {
		attributes: ret === undefined ? { ...done } : { ...done, ret },
		reachedEnd,
	};
}

/** Re-map an `as-string` native `/execute` reply into `ProtocolExecuteResult`,
 * mirroring `normalizeRestExecute`'s `ret`-vs-records split. */
function normalizeNativeExecute(
	records: readonly Record<string, string>[],
): ProtocolExecuteResult {
	const ret = records.length === 1 ? records[0]?.["ret"] : undefined;
	if (typeof ret === "string") {
		return { records: [], ret };
	}
	return { records: [...records] };
}

function normalizeRestExecute(data: unknown): ProtocolExecuteResult {
	if (Array.isArray(data)) {
		return { records: data.filter(isPlainObject) as Record<string, string>[] };
	}
	if (isPlainObject(data)) {
		const { ret } = data as { ret?: unknown };
		if (typeof ret === "string") {
			return { records: [], ret };
		}
		return { records: [data as Record<string, string>] };
	}
	if (typeof data === "string") {
		return { records: [], ret: data };
	}
	return { records: [] };
}

function repliesToRecords(
	replies: readonly ApiReply[],
): Record<string, string>[] {
	return replies
		.filter(
			(reply) =>
				reply.type === "!re" ||
				(reply.type === "!done" && Object.keys(reply.attributes).length > 0),
		)
		.map((reply) => ({ ...reply.attributes }));
}

function joinRestUrl(baseUrl: string, path: string): string {
	assertRestRequestPath(path);
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	return `${baseUrl}${normalizedPath}`;
}

function parseResponseBody(text: string): unknown {
	if (text.length === 0) {
		return null;
	}

	try {
		return JSON.parse(text) as unknown;
	} catch {
		return text;
	}
}

interface TransportSignals {
	codes: string[];
	messages: string[];
}

function collectTransportSignals(error: unknown): TransportSignals {
	const signals: TransportSignals = { codes: [], messages: [] };
	collectTransportSignalsInto(error, signals, new Set<unknown>());
	return signals;
}

function collectTransportSignalsInto(
	error: unknown,
	signals: TransportSignals,
	seen: Set<unknown>,
): void {
	if (error === null || error === undefined || seen.has(error)) {
		return;
	}
	if (typeof error !== "object") {
		signals.messages.push(String(error));
		return;
	}
	seen.add(error);

	if (error instanceof Error && error.message.length > 0) {
		signals.messages.push(error.message);
	} else if ("message" in error && typeof error.message === "string") {
		signals.messages.push(error.message);
	}
	if ("code" in error && typeof error.code === "string") {
		signals.codes.push(error.code);
	}
	if ("errno" in error && typeof error.errno === "string") {
		signals.codes.push(error.errno);
	}
	if ("cause" in error) {
		collectTransportSignalsInto(error.cause, signals, seen);
	}
	if ("errors" in error && Array.isArray(error.errors)) {
		for (const nested of error.errors) {
			collectTransportSignalsInto(nested, signals, seen);
		}
	}
}

/**
 * True when a REST 401/403 reply has RouterOS's own shape. RouterOS answers
 * every auth refusal (wrong password, no `rest-api` policy, `address`
 * mismatch) with a JSON body `{"error":401,...}`, adding
 * `WWW-Authenticate: Basic` only when no credentials were sent. Measured on
 * CHR 7.12.1, 7.16.2, 7.23.8, 7.25, 7.26beta1 and 7.26beta3. Any other body,
 * or a challenge for another scheme (Cloudflare Access sends `Bearer`), came
 * from a layer in front of RouterOS. A `cf-ray` header alone proves nothing:
 * a tunnel passes RouterOS's own 401 through with it.
 */
function isRouterOsAuthReply(
	status: number,
	data: unknown,
	headers: Headers,
): boolean {
	const challenge = headers.get("www-authenticate");
	if (challenge !== null && !/^\s*basic\b/i.test(challenge)) {
		return false;
	}
	return isPlainObject(data) && data["error"] === status;
}

/** Non-secret header facts that show which layer refused a request. */
function edgeEvidence(headers: Headers): {
	challengeScheme?: string;
	server?: string;
	contentType?: string;
	cfRay?: "present";
} {
	const evidence: ReturnType<typeof edgeEvidence> = {};
	const scheme = headers.get("www-authenticate")?.trim().split(/\s+/)[0];
	if (scheme) evidence.challengeScheme = scheme;
	const server = headers.get("server");
	if (server) evidence.server = server;
	const contentType = headers.get("content-type");
	if (contentType) evidence.contentType = contentType;
	if (headers.has("cf-ray")) evidence.cfRay = "present";
	return evidence;
}

/** Where a redirect points, without its path or query: those can hold tokens. */
function redirectOrigin(headers: Headers, base: string): string | undefined {
	const location = headers.get("location");
	if (location === null || !URL.canParse(location, base)) return undefined;
	const { protocol, host } = new URL(location, base);
	return `${protocol}//${host}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecordString(
	value: Record<string, unknown>,
	key: string,
): string | undefined {
	const candidate = value[key];
	return typeof candidate === "string" ? candidate : undefined;
}
