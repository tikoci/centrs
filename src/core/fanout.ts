/**
 * Transport-agnostic fan-out engine.
 *
 * `retrieve` group fan-out (`src/retrieve-fanout.ts`) grew the reusable
 * machinery: a bounded worker pool, transport-aware concurrency defaults, a
 * retry allowlist with jittered backoff, and the ok/failed summary. `api` — and
 * any later fan-out command — needs the identical behavior, so it lives here as
 * one vocabulary. The command-specific orchestration (CDB group expansion,
 * per-target resolve, envelope shaping, text rendering) stays in each command's
 * fan-out module; this core only knows about generic items, concurrency, retry,
 * and counting.
 */

import {
	CentrsError,
	serializeCentrsError,
	terminalSafeLine,
} from "../errors.ts";
import type { RouterOsProtocol } from "../protocols/index.ts";
import type {
	CentrsEnvelope,
	CentrsErrorEnvelope,
	CentrsSuccessEnvelope,
	CommonSettingsMeta,
	EnvelopeTargetMeta,
	FanoutData,
	FanoutMemberOperation,
	FanoutSummary,
	SettingSource,
	ValidationTrace,
	Warning,
} from "./envelope.ts";

/** Transport-aware default worker-pool size (REST drops parallel POSTs above ~8). */
export const FANOUT_CONCURRENCY_DEFAULTS: Record<
	"rest-api" | "native-api",
	number
> = {
	"rest-api": 8,
	"native-api": 4,
};

/** Extra attempts after the first try (jittered backoff between them). */
export const FANOUT_MAX_RETRIES = 2;

/** Base backoff in milliseconds; doubled per attempt with up to +base jitter. */
export const FANOUT_BACKOFF_BASE_MS = 200;

/** RouterOS-style codes that are safe to retry under fan-out. */
export const FANOUT_RETRYABLE_CODES = [
	"transport/network",
	"transport/connection-closed",
] as const;

/** Resolve and validate the worker-pool size. */
export function resolveFanoutConcurrency(
	requested: number | undefined,
	via: RouterOsProtocol,
): number {
	if (requested !== undefined) {
		if (!Number.isInteger(requested) || requested < 1) {
			throw new CentrsError({
				code: "usage/invalid-concurrency",
				summary: `--concurrency must be an integer >= 1. Received: ${requested}`,
				remediation: "Pass a positive integer, e.g. `--concurrency 4`.",
				context: { concurrency: requested },
			});
		}
		return requested;
	}
	if (via === "native-api") {
		return FANOUT_CONCURRENCY_DEFAULTS["native-api"];
	}
	return FANOUT_CONCURRENCY_DEFAULTS["rest-api"];
}

/**
 * Classify a per-target failure as retryable. Only the locked allowlist retries:
 * generic transport/network failures and dropped/closed connections (including
 * REST 5xx mapped to `transport/connection-closed`). Router-side (`routeros/*`),
 * validation, auth, cdb, target, input, usage, timeout, TLS, connection-refused,
 * and DNS failures are deterministic and never retried.
 */
export function isRetryableFanoutError(error: unknown): boolean {
	if (!(error instanceof CentrsError)) {
		return false;
	}
	return (FANOUT_RETRYABLE_CODES as readonly string[]).includes(error.code);
}

/**
 * Transport failures that prove the request never reached RouterOS (or reached
 * it and was refused before running): the local client, connection, name,
 * route, trust or login failed. Any other transport failure after a send is
 * ambiguous. That includes `transport/tls-handshake-failed` over REST: Bun
 * reports one `EPROTO` for a failed handshake and for TLS that breaks after the
 * request went out. The native API records what it sent, so it needs no code.
 */
export const NOT_SENT_TRANSPORT_CODES: readonly string[] = [
	"transport/auth-failed",
	"transport/connection-refused",
	"transport/dns",
	"transport/edge-auth-failed",
	"transport/host-key-mismatch",
	"transport/insecure-trust",
	"transport/local-tool-missing",
	"transport/provider-trust",
	"transport/tls-certificate",
];

/**
 * RouterOS errors that mean the router stopped answering a command it had
 * already started (#639), not that it refused it: a command's own reply limit
 * (`routeros/action-timed-out`, e.g. `/execute as-string` past ~60 s) and
 * REST's `routeros/session-closed`. The command may still be running, or may
 * have finished.
 */
const DROPPED_REPLY_CODES: readonly string[] = [
	"routeros/action-timed-out",
	"routeros/session-closed",
];

/**
 * #448: a write whose request was already sent when a transport failure ended
 * it may have run on the router. It is never retried, and its error envelope
 * says the outcome is unknown rather than implying nothing happened.
 *
 * #549: the same warning covers a dispatched multi-statement write refused
 * with `routeros/permission-denied`, which can be partly applied — statements
 * before the refused one already ran. A single refused statement did not run
 * (#541), so it stays silent; the caller passes whether the dispatch carried
 * more than one statement.
 *
 * #639: RouterOS dropping a dispatched command's reply is the same unknown
 * outcome (see {@link DROPPED_REPLY_CODES}).
 */
export function sentWriteWarnings(
	write: boolean,
	error: unknown,
	trace: ValidationTrace | undefined,
	multiStatement = false,
): Warning[] {
	if (!write || !trace?.dispatched) return [];
	if (!(error instanceof CentrsError)) return [];
	const code = sentAttemptCode(error);
	if (error.context?.["partialRunPossible"] === true) {
		// The transport says statements before the failure may have run: SSH
		// runs a script as one prompt, statement by statement, and stops at
		// the failing one, so earlier statements or loop iterations applied
		// (#576).
	} else if (code === "routeros/permission-denied") {
		if (!multiStatement) return [];
	} else if (DROPPED_REPLY_CODES.includes(code)) {
		// The router stopped answering; it did not refuse the command.
	} else if (
		!code.startsWith("transport/") ||
		NOT_SENT_TRANSPORT_CODES.includes(code)
	) {
		return [];
	}
	return [
		{
			code: "transport/write-outcome-unknown",
			message: `The write was sent before it failed with ${code}, so it may have run on the router. centrs does not retry a write it has sent; check the router's state before running it again.`,
			context: { cause: code },
		},
	];
}

/**
 * The code of the attempt that could have sent the command. When transport
 * selection tried two transports the error leads with the first, which never
 * got that far, and lists both in `context.attempts`.
 */
function sentAttemptCode(error: CentrsError): string {
	const attempts = error.context?.["attempts"];
	const last: unknown = Array.isArray(attempts) ? attempts.at(-1) : undefined;
	return typeof last === "object" &&
		last !== null &&
		"code" in last &&
		typeof last.code === "string"
		? last.code
		: error.code;
}

/** A fan-out retry veto: never replay a write whose request was sent (#448). */
export function mayRetryUnsentWrite(
	write: boolean,
	trace: ValidationTrace | undefined,
): boolean {
	return !write || trace?.dispatched !== true;
}

/** Count inner `ok`/`failed` across a completed target set. */
export function summarizeFanout(
	targets: readonly { ok: boolean }[],
): FanoutSummary {
	let ok = 0;
	let failed = 0;
	for (const target of targets) {
		if (target.ok) {
			ok += 1;
		} else {
			failed += 1;
		}
	}
	return { total: targets.length, ok, failed };
}

/**
 * Ordered bounded worker pool. Runs `worker` over `items` with at most
 * `concurrency` in flight, returning results in INPUT order regardless of
 * completion order.
 */
export async function runBoundedPool<I, O>(
	items: readonly I[],
	concurrency: number,
	worker: (item: I, index: number) => Promise<O>,
): Promise<O[]> {
	const results = new Array<O>(items.length);
	let next = 0;
	const width = Math.max(1, Math.min(concurrency, items.length));

	async function drain(): Promise<void> {
		for (;;) {
			const index = next;
			next += 1;
			if (index >= items.length) {
				return;
			}
			results[index] = await worker(items[index] as I, index);
		}
	}

	await Promise.all(Array.from({ length: width }, () => drain()));
	return results;
}

/**
 * Run `run`, retrying only {@link isRetryableFanoutError} failures up to
 * `maxRetries` times with jittered backoff. `mayRetry` vetoes a retry the
 * allowlist would allow, e.g. a write that was already sent (#448). A
 * non-retryable error, or the final exhausted attempt, is converted to a value
 * via `recover` (so a fan-out target yields an inner error envelope instead of
 * throwing out of the batch).
 */
export async function runWithRetry<T>(
	run: () => Promise<T>,
	recover: (error: unknown) => T,
	options: {
		sleep?: (ms: number) => Promise<void>;
		maxRetries?: number;
		mayRetry?: (error: unknown) => boolean;
	} = {},
): Promise<T> {
	const sleep = options.sleep ?? defaultFanoutSleep;
	const maxRetries = options.maxRetries ?? FANOUT_MAX_RETRIES;
	let attempt = 0;
	for (;;) {
		try {
			return await run();
		} catch (error) {
			if (
				attempt < maxRetries &&
				isRetryableFanoutError(error) &&
				(options.mayRetry?.(error) ?? true)
			) {
				attempt += 1;
				await sleep(fanoutBackoffMs(attempt));
				continue;
			}
			return recover(error);
		}
	}
}

/** Backoff for attempt N: base·2^(N-1) plus up to +base jitter. */
export function fanoutBackoffMs(attempt: number): number {
	const base = FANOUT_BACKOFF_BASE_MS * 2 ** (attempt - 1);
	return base + Math.floor(Math.random() * FANOUT_BACKOFF_BASE_MS);
}

/** Real timer sleep; tests inject a no-op. */
export function defaultFanoutSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The per-command fan-out loop, generic over the selection member, the resolved
 * per-target plan, and the inner envelope type. Mirrors the original
 * `retrieveGroup` worker exactly: resolve each member (a resolve failure becomes
 * an inner error envelope, never a throw out of the batch); run the resolved
 * request through {@link runWithRetry} (a retryable transient drop is retried
 * unless `mayRetry` vetoes it, everything else recovers to an inner error
 * envelope). Results are returned in input (record-index) order via
 * {@link runBoundedPool}.
 */
export async function runFanout<Member, Resolved, Env>(opts: {
	members: readonly Member[];
	concurrency: number;
	resolve: (member: Member) => Promise<Resolved> | Resolved;
	onResolveError: (member: Member, error: unknown) => Env;
	execute: (resolved: Resolved, member: Member) => Promise<Env>;
	onExecuteError: (resolved: Resolved, member: Member, error: unknown) => Env;
	/** Veto a retry for this target, e.g. a write that was already sent. */
	mayRetry?: (resolved: Resolved, error: unknown) => boolean;
	sleep?: (ms: number) => Promise<void>;
}): Promise<Env[]> {
	return runBoundedPool(opts.members, opts.concurrency, async (member) => {
		let resolved: Resolved;
		try {
			resolved = await opts.resolve(member);
		} catch (error) {
			return opts.onResolveError(member, error);
		}
		return runWithRetry<Env>(
			() => opts.execute(resolved, member),
			(error) => opts.onExecuteError(resolved, member, error),
			{
				sleep: opts.sleep,
				mayRetry: opts.mayRetry
					? (error) => opts.mayRetry?.(resolved, error) ?? true
					: undefined,
			},
		);
	});
}

/**
 * The uniform fan-out process exit code (granular 0/2/1; see
 * `docs/CONSTITUTION.md`, Target selection). `0` = every target ok (or an empty
 * selection); `2` = partial (some ok, some failed); `1` = orchestration error
 * (outer `ok: false`) OR every target failed. Decoupled from the envelope's
 * outer `ok`, which only reports orchestration success.
 */
export function fanoutExitCode(envelope: {
	ok: boolean;
	data?: { summary?: FanoutSummary };
}): 0 | 1 | 2 {
	if (!envelope.ok) {
		return 1;
	}
	const summary = envelope.data?.summary;
	if (!summary || summary.total === 0 || summary.failed === 0) {
		return 0;
	}
	if (summary.ok === 0) {
		return 1;
	}
	return 2;
}

/**
 * One target's transport-selection warnings, as indented report lines. The text
 * report otherwise prints outer warnings only, and a target that changed
 * transport must say so.
 */
export function targetTransportLines(target: {
	warnings: readonly Warning[];
}): string[] {
	return target.warnings
		.filter((warning) => warning.code.startsWith("transport/fallback"))
		.map((warning) =>
			terminalSafeLine(`        warning [${warning.code}]: ${warning.message}`),
		);
}

/** Collapse per-target `via` to one value, or `null` when targets disagree. */
export function commonVia(
	targets: readonly { meta: { via: RouterOsProtocol | null } }[],
): RouterOsProtocol | null {
	let via: RouterOsProtocol | null | undefined;
	for (const target of targets) {
		const candidate = target.meta.via;
		if (via === undefined) {
			via = candidate;
		} else if (via !== candidate) {
			return null;
		}
	}
	return via ?? null;
}

/** The part of an outer fan-out `operation` its targets may share. */
interface SharedOperation {
	request?: unknown;
	auth?: unknown;
}

/**
 * Write shared meta once (#461): the outer envelope keeps the run's settings,
 * request and auth, and each target keeps only what differs from them. A
 * settings key the outer envelope lacks, and the `auth`, move out when every
 * target that reached an operation agrees on them. A target's `settings`
 * keeps the keys whose source differs from the outer key's; its
 * `request`/`auth` are dropped when equal to the outer ones.
 */
export function compactFanoutTargets<Data, Op, OuterOp extends object>(
	settings: CommonSettingsMeta,
	operation: OuterOp,
	targets: readonly CentrsEnvelope<Data, Op>[],
): {
	settings: CommonSettingsMeta;
	operation: OuterOp;
	targets: CentrsEnvelope<Data, FanoutMemberOperation<Op>>[];
} {
	// A target that failed before it had an operation (a resolve failure)
	// has no settings or auth to agree or disagree with.
	const reached = targets.flatMap((target) => {
		const inner = target.meta.operation as SharedOperation | undefined;
		return inner ? [{ settings: target.meta.settings, auth: inner.auth }] : [];
	});
	const agreed = (value: (member: (typeof reached)[number]) => unknown) => {
		const first = reached[0] && value(reached[0]);
		return first !== undefined &&
			reached.every((member) => Bun.deepEquals(value(member), first))
			? first
			: undefined;
	};
	const outerSettings: CommonSettingsMeta = { ...settings };
	for (const key of Object.keys(reached[0]?.settings ?? {})) {
		if (outerSettings[key] !== undefined) continue;
		const source = agreed((member) => member.settings[key]);
		if (source !== undefined) outerSettings[key] = source as SettingSource;
	}
	const outer = operation as SharedOperation;
	const auth = outer.auth === undefined ? agreed((m) => m.auth) : undefined;
	const shared: SharedOperation =
		auth === undefined ? outer : { ...outer, auth };
	return {
		settings: outerSettings,
		operation: shared as OuterOp,
		targets: targets.map((target) => {
			const own: CommonSettingsMeta = {};
			// An `undefined` source is never written: JSON drops it, so a direct
			// and a serialized reader would disagree on what the target inherits.
			for (const [key, source] of Object.entries(target.meta.settings)) {
				if (source !== undefined && !Bun.deepEquals(source, outerSettings[key]))
					own[key] = source;
			}
			const meta = { ...target.meta, settings: own };
			const inner = target.meta.operation as
				| (Record<string, unknown> & SharedOperation)
				| undefined;
			if (inner) {
				const { request, auth, ...rest } = inner;
				// `auth` is shared only when every reached target has the same
				// defined one, and every inner operation type requires `request`,
				// so an omitted field always means "equal to the outer one".
				const differs = (value: unknown, outer: unknown) =>
					value !== undefined && !Bun.deepEquals(value, outer);
				meta.operation = {
					...rest,
					...(differs(request, shared.request) ? { request } : {}),
					...(differs(auth, shared.auth) ? { auth } : {}),
				} as Op;
			}
			return { ...target, meta } as CentrsEnvelope<
				Data,
				FanoutMemberOperation<Op>
			>;
		}),
	};
}

/**
 * The inverse of {@link compactFanoutTargets}: a target's full meta, read as
 * `target ?? outer` (per key for settings). A target that failed before it
 * had an operation gets no operation.
 */
export function expandFanoutTarget<Data, Op>(
	outer: { meta: { settings: CommonSettingsMeta; operation?: unknown } },
	target: CentrsEnvelope<Data, FanoutMemberOperation<Op>>,
): CentrsEnvelope<Data, Op> {
	const shared = (outer.meta.operation ?? {}) as SharedOperation;
	const inner = target.meta.operation as
		| (Record<string, unknown> & SharedOperation)
		| undefined;
	const settings: CommonSettingsMeta = { ...outer.meta.settings };
	for (const [key, source] of Object.entries(target.meta.settings)) {
		if (source !== undefined) settings[key] = source;
	}
	const operation = inner && {
		...inner,
		...(inner.request === undefined && shared.request !== undefined
			? { request: shared.request }
			: {}),
		...(inner.auth === undefined && shared.auth !== undefined
			? { auth: shared.auth }
			: {}),
	};
	return {
		...target,
		meta: { ...target.meta, settings, ...(operation ? { operation } : {}) },
	} as CentrsEnvelope<Data, Op>;
}

/**
 * Assemble the locked fan-out success envelope: `data = { summary, targets }`,
 * outer `ok: true` = orchestration succeeded. The command owns its outer
 * `operation` meta shape and passes it in; shared meta is hoisted out of the
 * targets by {@link compactFanoutTargets}. `target` is the outer target, set
 * only when the fan-out runs through one router (a CMR controller).
 */
export function buildFanoutEnvelope<Data, Op, OuterOp extends object>(input: {
	summary: FanoutSummary;
	targets: readonly CentrsEnvelope<Data, Op>[];
	warnings: readonly Warning[];
	settings: CommonSettingsMeta;
	via: RouterOsProtocol | null;
	operation: OuterOp;
	target?: EnvelopeTargetMeta;
}): CentrsSuccessEnvelope<FanoutData<Data, Op>, OuterOp> {
	const { settings, operation, targets } = compactFanoutTargets(
		input.settings,
		input.operation,
		input.targets,
	);
	return {
		ok: true,
		data: { summary: input.summary, targets },
		warnings: input.warnings,
		tips: [],
		meta: {
			target: input.target ?? {},
			via: input.via,
			settings,
			operation,
		},
	};
}

/**
 * Build an INNER per-target error envelope for a member that failed to resolve
 * (before any transport attempt). Carries the member's target meta so the
 * fan-out output identifies which device failed.
 */
export function buildFanoutResolveFailure<Op = unknown>(input: {
	error: unknown;
	target: EnvelopeTargetMeta;
	warnings?: readonly Warning[];
	summary?: string;
}): CentrsErrorEnvelope<Op> {
	const centrsError =
		input.error instanceof CentrsError
			? input.error
			: new CentrsError({
					code: "internal/unhandled",
					summary: input.summary ?? "Failed to resolve a fanout target.",
					cause: input.error,
				});
	return {
		ok: false,
		error: serializeCentrsError(centrsError),
		warnings: input.warnings ?? [],
		tips: [],
		meta: {
			target: input.target,
			via: null,
			settings: {},
		},
	};
}
