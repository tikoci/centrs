/**
 * The quickchr named-live-provider (#134): resolve `--quickchr <name>` into the
 * neutral per-service connection facts (`./service-endpoint.ts`).
 *
 * quickchr is a *named-live-provider* (see `docs/CONSTITUTION.md` → Resolution
 * providers), not a selector-source: it is addressed only by an explicit flag,
 * never matched by `--group`/`--where`, and it owns an ephemeral endpoint. This
 * module produces the {@link ServiceEndpointMap} for a running machine and maps
 * quickchr's typed failures onto centrs' `quickchr/*` errors. Selection, fan-out,
 * `--via` choice, and the settings/`__default__` bypass live with the CLI plumbing
 * (#134 Phase 3+); this file is only the connection-fact origin.
 *
 * Boundaries (`tikoci/quickchr` `docs/centrs-interface.md`):
 *   - quickchr is imported through a **runtime specifier** (as in
 *     `scripts/qa-active-channels.ts` / `test/integration/chr.ts`), so the
 *     optional dependency's raw `.ts` never enters centrs' strict `tsc`, and a
 *     missing package is a friendly typed error rather than a build/import crash.
 *   - centrs reads quickchr's public API only (`QuickCHR.get(name).descriptor()`);
 *     it never touches `machine.json`, `quickchr.env`, or the credential store.
 *   - The descriptor is credential-bearing; its `auth` values are secret material
 *     and must never be logged.
 */

import { compareRouterOsVersion } from "../core/preflight.ts";
import { CentrsError } from "../errors.ts";
import { plannedProtocols, type RouterOsProtocol } from "../protocols/index.ts";
import type {
	AnyServiceEndpoint,
	ServiceEndpointMap,
	SshEndpointAuth,
} from "./service-endpoint.ts";
import { isEndpointAvailable } from "./service-endpoint.ts";
import type { ResolvedAuth, ResolvedTarget } from "./target.ts";
import { formatHostForUrl } from "./target.ts";

/** Highest quickchr descriptor schema version this centrs understands. */
export const SUPPORTED_DESCRIPTOR_VERSION = 1;

const QUICKCHR_MODULE = "@tikoci/quickchr";

/**
 * The narrow slice of quickchr's public API this consumer depends on. Declared
 * here (not imported) so the runtime-specifier `import()` keeps quickchr's types
 * out of `tsc`; the shapes mirror `@tikoci/quickchr` `docs/centrs-interface.md`.
 */
interface QuickChrInstance {
	// The descriptor crosses an optional-dependency boundary, so it is `unknown`
	// until validated by `validateDescriptor()` — never trust its runtime shape.
	descriptor(): Promise<unknown>;
	/** quickchr's machine state; only its live `paused`/`frozen` markers are read. */
	state?: unknown;
}

interface QuickChrModule {
	QuickCHR?: {
		get?(name: string): QuickChrInstance | null | undefined;
	};
}

/** The descriptor fields centrs reads. quickchr's `ServiceEndpoint` is structurally
 *  identical to centrs' neutral {@link AnyServiceEndpoint} (deliberately shared). */
interface QuickchrDescriptor {
	descriptorVersion: number;
	quickchr?: { packageVersion?: unknown };
	name: string;
	version: string;
	arch: string;
	services: Record<string, AnyServiceEndpoint>;
}

/** A quickchr error carries a typed `code` (`ErrorCode`) we can branch on. */
function quickchrErrorCode(error: unknown): string | undefined {
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof (error as { code: unknown }).code === "string"
	) {
		return (error as { code: string }).code;
	}
	return undefined;
}

/** Resolved quickchr connection facts for one running machine. */
export interface QuickchrResolution {
	/** The machine name quickchr reports (echoes the `--quickchr <name>` input). */
	name: string;
	/** Per-`--via` endpoints; only protocols quickchr forwards are present. */
	services: ServiceEndpointMap;
	/** The descriptor schema version quickchr emitted (≤ `SUPPORTED_DESCRIPTOR_VERSION`). */
	descriptorVersion: number;
	/** The `@tikoci/quickchr` package version that produced the descriptor, when reported. */
	packageVersion?: string;
	/** The RouterOS version the CHR is running. */
	routerOsVersion: string;
	/** The CHR architecture (e.g. `x86_64`). */
	arch: string;
	/**
	 * quickchr's live marker for a guest held by `quickchr pause` or a
	 * `--frozen` start. The descriptor still reads as running, but guest
	 * operations such as `set --secure-login` refuse until `quickchr continue`.
	 */
	held?: true;
}

async function loadQuickChr(): Promise<QuickChrModule> {
	return (await import(QUICKCHR_MODULE)) as unknown as QuickChrModule;
}

function packageUnavailable(cause: unknown): CentrsError {
	return new CentrsError({
		code: "quickchr/package-unavailable",
		summary: `The optional \`${QUICKCHR_MODULE}\` package is required for \`--quickchr\` targets but is not installed.`,
		remediation: `Install it with \`bun add ${QUICKCHR_MODULE}\` (it is an optional dependency), or target the device directly with \`--host\`/a CDB record instead of \`--quickchr\`.`,
		context: { module: QUICKCHR_MODULE },
		cause,
	});
}

/** A `quickchr/unsupported` for an old/malformed descriptor the provider can't trust. */
function malformedDescriptor(
	name: string,
	detail: string,
	extra?: { context?: Record<string, unknown>; cause?: unknown },
): CentrsError {
	return new CentrsError({
		code: "quickchr/unsupported",
		summary: `quickchr described machine "${name}" with a descriptor centrs cannot use: ${detail}.`,
		remediation: `Upgrade to a \`${QUICKCHR_MODULE}\` release that emits descriptor v${SUPPORTED_DESCRIPTOR_VERSION} (0.5.4+); check the machine with \`quickchr inspect ${name}\`.`,
		context: { module: QUICKCHR_MODULE, machine: name, ...extra?.context },
		cause: extra?.cause,
	});
}

/**
 * Distinguish a *missing* optional package from one that is installed but failed
 * to evaluate. Only a failure to resolve `@tikoci/quickchr` **itself** is
 * `quickchr/package-unavailable`; an installed quickchr whose own transitive
 * import is missing carries the same `ERR_MODULE_NOT_FOUND` code but names a
 * different specifier — that is a real load fault (→ `quickchr/unsupported`,
 * cause preserved), not a missing optional dep. Mislabeling it would send the
 * user to reinstall the wrong package.
 */
function isModuleNotFound(cause: unknown): boolean {
	const message = cause instanceof Error ? cause.message : String(cause);
	// The loader quotes the specifier it could not resolve, e.g.
	// `Cannot find module '@tikoci/quickchr'` (top-level, missing) vs
	// `Cannot find package 'left-pad' imported from …/@tikoci/quickchr/…` (transitive).
	const missing = message.match(
		/cannot find (?:module|package)\s+['"]([^'"]+)['"]/i,
	)?.[1];
	if (missing !== undefined) {
		return missing === QUICKCHR_MODULE;
	}
	// No parseable specifier: fall back to the not-found code, but only when the
	// message references our module and not a nested (`imported from`) resolution.
	const code = quickchrErrorCode(cause);
	const isNotFoundCode =
		code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
	return (
		isNotFoundCode &&
		message.includes(QUICKCHR_MODULE) &&
		!/imported from|from\s+['"]/i.test(message)
	);
}

/**
 * Validate the untrusted descriptor an optional-dependency call returned into the
 * shape centrs reads. Every malformed/old/newer case becomes an actionable
 * `quickchr/unsupported` — never a raw `TypeError` from a later field access, and
 * never a silent empty `services` map (that would hide a provider contract
 * violation and defer the failure to a `--via` lookup).
 */
function validateDescriptor(raw: unknown, name: string): QuickchrDescriptor {
	if (typeof raw !== "object" || raw === null) {
		throw malformedDescriptor(
			name,
			"quickchr returned a non-object descriptor",
		);
	}
	const d = raw as Partial<QuickchrDescriptor>;
	if (typeof d.descriptorVersion !== "number") {
		throw malformedDescriptor(
			name,
			"it has no numeric `descriptorVersion` (pre-v1 or malformed)",
		);
	}
	if (d.descriptorVersion > SUPPORTED_DESCRIPTOR_VERSION) {
		throw new CentrsError({
			code: "quickchr/unsupported",
			summary: `quickchr emitted descriptor v${d.descriptorVersion}, but this centrs understands only v${SUPPORTED_DESCRIPTOR_VERSION}.`,
			remediation:
				"Upgrade centrs to a release that supports the newer quickchr descriptor version.",
			context: {
				machine: name,
				descriptorVersion: d.descriptorVersion,
				supported: SUPPORTED_DESCRIPTOR_VERSION,
			},
		});
	}
	if (typeof d.services !== "object" || d.services === null) {
		throw malformedDescriptor(
			name,
			"it has no `services` map (the quickchr contract requires one)",
		);
	}
	if (
		typeof d.name !== "string" ||
		typeof d.version !== "string" ||
		typeof d.arch !== "string"
	) {
		throw malformedDescriptor(
			name,
			"it is missing required `name`/`version`/`arch` fields",
		);
	}
	return d as QuickchrDescriptor;
}

/**
 * Map quickchr's `services` map onto the neutral {@link ServiceEndpointMap}. Only
 * keys that are known centrs `--via` protocols are carried; unknown future service
 * keys are ignored (the descriptor's additive-only forward-compat policy). The
 * endpoint objects are structurally centrs' own shape, so no per-field rewrite is
 * needed here — provider-specific auth mapping (e.g. `privateKeyPath` → `sshKey`)
 * happens later when an endpoint is turned into a `ResolvedAuth` for a chosen `--via`.
 */
function mapServices(
	services: Record<string, AnyServiceEndpoint>,
): ServiceEndpointMap {
	const map: ServiceEndpointMap = {};
	const known = new Set<string>(plannedProtocols);
	for (const [key, endpoint] of Object.entries(services)) {
		if (known.has(key)) {
			// The per-key map narrows `ssh` to SshServiceEndpoint; the provider-supplied
			// endpoint is structurally correct per the descriptor contract, so assign
			// through a widened view rather than re-validating each field here.
			(map as Record<RouterOsProtocol, AnyServiceEndpoint>)[
				key as RouterOsProtocol
			] = endpoint;
		}
	}
	return map;
}

/** Whether quickchr's untrusted machine state carries a `paused` or `frozen` marker. */
function isHeld(state: unknown): boolean {
	if (typeof state !== "object" || state === null) return false;
	const { paused, frozen } = state as { paused?: unknown; frozen?: unknown };
	return paused === true || frozen === true;
}

/**
 * Resolve a `--quickchr <name>` target into its live connection facts. Throws a
 * typed `quickchr/*` error for every failure mode — a missing package, an
 * unsupported/old quickchr, an unknown machine name, or a stopped machine — never
 * a silent fallback. The `load` seam is for unit tests; production passes nothing.
 */
export async function resolveQuickchrTarget(
	name: string,
	load: () => Promise<QuickChrModule> = loadQuickChr,
): Promise<QuickchrResolution> {
	let mod: QuickChrModule;
	try {
		mod = await load();
	} catch (cause) {
		// A CentrsError from the loader (or downstream) passes through unchanged.
		if (cause instanceof CentrsError) {
			throw cause;
		}
		// Only a genuine module-not-found is "package not installed"; an installed
		// package that throws while loading is a real fault, not a missing optional dep.
		if (isModuleNotFound(cause)) {
			throw packageUnavailable(cause);
		}
		throw new CentrsError({
			code: "quickchr/unsupported",
			summary: `The \`${QUICKCHR_MODULE}\` package is installed but failed to load.`,
			remediation: `Reinstall it (\`bun add ${QUICKCHR_MODULE}\`) or inspect the underlying load error; target the device with \`--host\`/a CDB record to bypass \`--quickchr\`.`,
			context: { module: QUICKCHR_MODULE },
			cause,
		});
	}
	if (typeof mod?.QuickCHR?.get !== "function") {
		throw new CentrsError({
			code: "quickchr/unsupported",
			summary: `The installed \`${QUICKCHR_MODULE}\` does not expose the \`QuickCHR.get()\` descriptor API centrs needs.`,
			remediation: `Upgrade to a \`${QUICKCHR_MODULE}\` release that ships descriptor v${SUPPORTED_DESCRIPTOR_VERSION} (0.5.4+).`,
			context: { module: QUICKCHR_MODULE },
		});
	}

	let instance: QuickChrInstance | null | undefined;
	try {
		instance = mod.QuickCHR.get(name);
	} catch (cause) {
		// quickchr 0.10 folds name case, so two saved machines that differ only
		// in case throw `STATE_ERROR` here; so does an unreadable machine.json.
		// quickchr's own hint can name `quickchr remove <name>`, which an
		// unquoted legacy name turns into removing a different machine, so it
		// travels as data and the remediation is centrs' own: look first.
		const hint = (cause as { installHint?: unknown } | null)?.installHint;
		throw new CentrsError({
			code: "quickchr/lookup-failed",
			summary: `quickchr could not look up machine "${name}": ${cause instanceof Error ? cause.message : String(cause)}`,
			remediation:
				"Run `quickchr list` and `quickchr doctor` to see the saved machines, including unreadable ones and names that differ only in case. Pass the exact spelling quickchr shows, and inspect a machine's `machine.json` before removing anything.",
			context: {
				machine: name,
				quickchrCode: quickchrErrorCode(cause),
				...(typeof hint === "string" ? { quickchrHint: hint } : {}),
			},
			cause,
		});
	}
	if (instance === null || instance === undefined) {
		throw new CentrsError({
			code: "quickchr/machine-not-found",
			summary: `No quickchr machine named "${name}" is registered.`,
			remediation:
				"List machines with `quickchr list` and pass an existing name, or start it with `quickchr start`.",
			context: { machine: name },
		});
	}

	let raw: unknown;
	try {
		raw = await instance.descriptor();
	} catch (cause) {
		const code = quickchrErrorCode(cause);
		if (code === "MACHINE_STOPPED") {
			throw new CentrsError({
				code: "quickchr/machine-stopped",
				summary: `The quickchr machine "${name}" is not running, so it has no live connection facts.`,
				remediation: `Start it with \`quickchr start ${name}\` (or by name), then retry \`--quickchr ${name}\`.`,
				context: { machine: name },
				cause,
			});
		}
		if (code === "MACHINE_NOT_FOUND") {
			throw new CentrsError({
				code: "quickchr/machine-not-found",
				summary: `No quickchr machine named "${name}" is registered.`,
				remediation:
					"List machines with `quickchr list` and pass an existing name, or start it with `quickchr start`.",
				context: { machine: name },
				cause,
			});
		}
		throw new CentrsError({
			code: "quickchr/unsupported",
			summary: `quickchr failed to describe machine "${name}".`,
			remediation:
				"Check `quickchr inspect <name>` directly; the machine may be in a transient state.",
			context: { machine: name, quickchrCode: code },
			cause,
		});
	}

	const descriptor = validateDescriptor(raw, name);

	return {
		name: descriptor.name,
		services: mapServices(descriptor.services),
		descriptorVersion: descriptor.descriptorVersion,
		// Optional metadata: a non-string value is dropped rather than trusted.
		packageVersion:
			typeof descriptor.quickchr?.packageVersion === "string"
				? descriptor.quickchr.packageVersion
				: undefined,
		routerOsVersion: descriptor.version,
		arch: descriptor.arch,
		...(isHeld(instance.state) ? { held: true as const } : {}),
	};
}

/**
 * The `--quickchr` ↔ direct-override conflict (#134 "Initial override rule"):
 * a named-live-provider owns its ephemeral endpoint, so explicit `--host` /
 * `--port` / `--username` / `--password` / `--ssh-key` values have nothing to
 * override and are rejected up front rather than silently ignored. Env/config
 * values for the same fields are NOT a conflict — the provider simply bypasses
 * the settings ladder for connection facts (`docs/CONSTITUTION.md` →
 * Resolution providers).
 */
export function assertNoQuickchrOverrideConflict(
	request: {
		host?: string;
		port?: number;
		username?: string;
		password?: string;
		passwordFile?: string;
		sshKey?: string;
		/** `--match` picks a CDB record; a quickchr target has none (#583). */
		match?: string;
	},
	machine: string,
): void {
	const conflicts: string[] = [];
	if (request.match !== undefined) {
		conflicts.push("--match");
	}
	if (request.host !== undefined) {
		conflicts.push("--host");
	}
	if (request.port !== undefined) {
		conflicts.push("--port");
	}
	if (request.username !== undefined) {
		conflicts.push("--username");
	}
	if (request.password !== undefined) {
		conflicts.push("--password");
	}
	if (request.passwordFile !== undefined) {
		conflicts.push("--password-file");
	}
	if (request.sshKey !== undefined) {
		conflicts.push("--ssh-key");
	}
	if (conflicts.length === 0) {
		return;
	}
	throw new CentrsError({
		code: "usage/conflicting-flags",
		summary: `\`--quickchr ${machine}\` supplies host/port/auth from the live VM descriptor and cannot be combined with ${conflicts.join(", ")}.`,
		remediation:
			"Drop the override flag(s) and let quickchr supply the connection facts, or drop `--quickchr` and target the device directly.",
		context: { machine, conflicts },
	});
}

/** The connection facts a chosen `--via` extracts from a quickchr resolution. */
export interface QuickchrConnection {
	target: ResolvedTarget;
	auth: ResolvedAuth;
	/**
	 * True when centrs must relax peer verification to use the endpoint: the
	 * descriptor prefers the VM's TLS forwards (https / api-ssl), whose
	 * certificate is the CHR's own self-signed one, and an SSH endpoint's host
	 * key is ephemeral (regenerated per VM). The endpoint is trusted **by
	 * provenance** — quickchr vouches for its loopback-forwarded port — so the
	 * command resolver applies `insecure` with `provider` provenance and surfaces
	 * {@link warnings} rather than demanding `--insecure` for every lab call.
	 */
	insecure: boolean;
	/** Envelope warnings the consuming resolver must carry (provider-trust note). */
	warnings: readonly { code: string; message: string }[];
}

export interface QuickchrConnectionOptions {
	/**
	 * The command can log in to SSH with a password (`transfer`, #750), so a
	 * machine with no verified key is usable through its stored login.
	 */
	passwordLogin?: boolean;
}

/**
 * True when the SSH endpoint's advertised auth can actually complete a batch
 * (non-interactive) handoff: `agent-or-config`, or `private-key` **with** a
 * `privateKeyPath` to hand to the client. A bare `private-key` batch mode with
 * no path would silently fall back to whatever ambient agent/config offers —
 * an unintended trust widening — so it does not count as usable.
 */
function hasUsableSshAuth(auth: SshEndpointAuth | undefined): boolean {
	return (
		(auth?.batchModes ?? []).includes("agent-or-config") ||
		hasVerifiedSshKey(auth)
	);
}

function hasVerifiedSshKey(auth: SshEndpointAuth | undefined): boolean {
	return (
		(auth?.batchModes ?? []).includes("private-key") &&
		auth?.privateKeyPath !== undefined
	);
}

/**
 * The machine's stored password for its SSH login. The SSH endpoint only says
 * that one exists; the value is on the REST and native-API endpoints, and is
 * the SSH login's only when the user is the same.
 */
function storedSshPassword(
	resolution: QuickchrResolution,
	auth: SshEndpointAuth,
): string | undefined {
	if (auth.passwordAvailable !== true) return undefined;
	for (const via of ["rest-api", "native-api"] as const) {
		const service = resolution.services[via];
		if (
			service?.available &&
			service.auth?.username === auth.username &&
			service.auth.password !== undefined
		) {
			return service.auth.password;
		}
	}
	return undefined;
}

function noStoredPasswordDetail(
	resolution: QuickchrResolution,
	auth: SshEndpointAuth | undefined,
): string {
	if (auth?.passwordAvailable !== true) {
		return "has no verified SSH key, and quickchr has no stored password for that SSH user";
	}
	const forwarded = (["rest-api", "native-api"] as const).some(
		(via) => resolution.services[via]?.available,
	);
	return forwarded
		? "has no verified SSH key, and its REST and API services carry no password for that SSH user"
		: "has no verified SSH key, and quickchr passes on its stored password only with a forwarded REST or API service, which this machine does not have";
}

function unsupportedVia(
	resolution: QuickchrResolution,
	via: RouterOsProtocol,
	detail: string,
	context: Record<string, unknown> = {},
	/** The name that reaches the live endpoint of `via` itself, on a TLS mismatch. */
	sameService?: string,
): CentrsError {
	// Alternatives must be actually dialable: never re-suggest the `--via` that
	// just failed, and only advertise `ssh` when its auth passes the same batch
	// gate {@link buildConnection} enforces.
	const available = (
		Object.entries(resolution.services) as [
			RouterOsProtocol,
			AnyServiceEndpoint,
		][]
	)
		.filter(
			([id, endpoint]) =>
				id !== via &&
				endpoint.available &&
				(id !== "ssh" ||
					hasUsableSshAuth(endpoint.auth as SshEndpointAuth | undefined)),
		)
		.map(([id]) => id as string);
	if (sameService !== undefined) available.unshift(sameService);
	return new CentrsError({
		code: "quickchr/unsupported-via",
		summary: `quickchr machine "${resolution.name}" cannot serve \`--via ${via}\`: ${detail}.`,
		remediation:
			available.length > 0
				? `Pick one of the machine's live services with \`--via ${available.join("` / `--via ")}\`, or target the device directly without \`--quickchr\`.`
				: `The machine reports no live services; check it with \`quickchr inspect ${resolution.name}\`.`,
		context: {
			machine: resolution.name,
			via,
			availableServices: available,
			...context,
		},
	});
}

/**
 * The execute-capable non-SSH service a caller can install its own SSH key
 * over: `native-api` (execute's default) first, else `rest-api`. `undefined`
 * when the machine forwards neither, so no install command can be offered.
 */
export function quickchrKeyInstallVia(
	availableServices: readonly string[],
): "native-api" | "rest-api" | undefined {
	if (availableServices.includes("native-api")) return "native-api";
	if (availableServices.includes("rest-api")) return "rest-api";
	return undefined;
}

/**
 * The bring-your-own-key install command for a quickchr machine. `--via` is
 * always pinned to a service the machine forwards: execute's default
 * (`native-api`, or a `CENTRS_VIA` setting) may not be one of them.
 */
export function quickchrKeyInstallCommand(
	machine: string,
	username: string,
	via: "native-api" | "rest-api",
): string {
	return `centrs execute --quickchr ${machine} --via ${via} '/user/ssh-keys/add user=${username} key="<public key>"' --yes`;
}

/** First quickchr release with `quickchr set <name> --secure-login` (#280 there). */
export const QUICKCHR_SET_SECURE_LOGIN_SINCE = "0.10.0";
/**
 * quickchr refuses its managed login, at first boot (its provisioning floor)
 * and through `setSecureLogin()`, on RouterOS before this build.
 */
export const QUICKCHR_SET_SECURE_LOGIN_ROUTEROS_SINCE = "7.20.8";

/** Single-quote a shell argument a user copies, unless it is plain. */
function shellArg(token: string): string {
	return /^[\w/:=.,@%+-]+$/.test(token)
		? token
		: `'${token.replaceAll("'", `'\\''`)}'`;
}

/**
 * quickchr's `set` command for one machine. A legacy name that starts with
 * `-` could parse as a flag (`--all`) or as help (`-h`), so it goes after
 * quickchr's `--` separator.
 */
function quickchrSetSecureLoginCommand(machine: string): string {
	return machine.startsWith("-")
		? `quickchr set --secure-login -- ${shellArg(machine)}`
		: `quickchr set ${shellArg(machine)} --secure-login`;
}

/**
 * How to resume a held guest. quickchr 0.10's `continue` strips a `-T`
 * argument as its `--timeout-extra` alias even after `--`, so a machine named
 * exactly `-T` gets the library call instead.
 */
function quickchrContinueRoute(machine: string): string {
	if (machine === "-T")
		return '`QuickCHR.get("-T")?.continue()` in quickchr\'s library (its CLI reads `-T` as a flag)';
	return machine.startsWith("-")
		? `\`quickchr continue -- ${shellArg(machine)}\``
		: `\`quickchr continue ${shellArg(machine)}\``;
}

/**
 * Parse a SemVer 2.0.0 version into its numeric core and whether it is a
 * prerelease, or undefined when it is not valid SemVer (leading zeros, empty
 * identifiers). Each piece is checked on its own, so no identifier length is
 * capped and no pattern backtracks.
 */
function parseSemver(
	version: string,
): { core: [number, number, number]; prerelease: boolean } | undefined {
	const plus = version.indexOf("+");
	const build = plus === -1 ? undefined : version.slice(plus + 1);
	const main = plus === -1 ? version : version.slice(0, plus);
	const dash = main.indexOf("-");
	const pre = dash === -1 ? undefined : main.slice(dash + 1);
	const core = (dash === -1 ? main : main.slice(0, dash)).split(".");
	const numeric = (id: string) => /^(?:0|[1-9][0-9]*)$/.test(id);
	const ids = (part: string) => part.split(".");
	if (core.length !== 3 || !core.every(numeric)) return undefined;
	if (
		pre !== undefined &&
		!ids(pre).every(
			(id) =>
				/^[0-9A-Za-z-]+$/.test(id) && (!/^[0-9]+$/.test(id) || numeric(id)),
		)
	)
		return undefined;
	if (
		build !== undefined &&
		!ids(build).every((id) => /^[0-9A-Za-z-]+$/.test(id))
	)
		return undefined;
	return {
		core: core.map(Number) as [number, number, number],
		prerelease: pre !== undefined,
	};
}

/**
 * True when `version` is valid SemVer at or past the release `since`. A
 * prerelease of `since` itself sorts before it and does not count; a
 * prerelease of a later version does. Anything that is not valid SemVer does
 * not count: centrs offers a command only when it knows the loaded quickchr
 * has it.
 */
function semverAtLeast(version: string, since: string): boolean {
	const have = parseSemver(version);
	const want = parseSemver(since);
	if (have === undefined || want === undefined) return false;
	for (const [i, part] of have.core.entries()) {
		const diff = part - (want.core[i] ?? 0);
		if (diff !== 0) return diff > 0;
	}
	return !have.prerelease;
}

/** A RouterOS version string as quickchr records one: `7.20.8`, `7.21beta3`, `7.22rc1`. */
function isRouterOsVersion(version: string): boolean {
	return /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?(?:(?:beta|rc)\d{1,4})?$/.test(
		version,
	);
}

/**
 * How a machine with no verified SSH key gets quickchr's managed one. quickchr
 * 0.10 can add it to the running machine (`quickchr set <name>
 * --secure-login`); older releases provision it only on a first boot with
 * `--secure-login`. Both need RouterOS 7.20.8+. The set route also logs in over
 * the machine's plain HTTP forward with the login quickchr stores, so it needs
 * both. The descriptor's `packageVersion` names the quickchr centrs loaded; an
 * absent or malformed one is treated as older. `command` is set only when the
 * set route applies.
 */
export function quickchrSecureLoginRoute(resolution: QuickchrResolution): {
	text: string;
	command?: string;
} {
	const firstBoot =
		"`quickchr add/start --secure-login` on its first boot, or `QuickCHR.start({ secureLogin: true })`";
	const command = quickchrSetSecureLoginCommand(resolution.name);
	const floor = QUICKCHR_SET_SECURE_LOGIN_ROUTEROS_SINCE;
	const quickchrHasSet =
		resolution.packageVersion !== undefined &&
		semverAtLeast(resolution.packageVersion, QUICKCHR_SET_SECURE_LOGIN_SINCE);
	const routerOsKnown = isRouterOsVersion(resolution.routerOsVersion);
	const routerOsHasSet =
		routerOsKnown &&
		compareRouterOsVersion(resolution.routerOsVersion, floor) >= 0;
	// quickchr resolves `rest-api` plain-first, so a plain endpoint with a port
	// means the machine forwards HTTP; an HTTPS-only one means the http forward
	// was excluded. The endpoint still echoes that port when quickchr has no
	// usable login for it (admin disabled, or the stored password missing), and
	// marks it unavailable: the set route needs both.
	const rest = resolution.services["rest-api"];
	const hasHttpForward =
		rest !== undefined && rest.tls === false && typeof rest.port === "number";
	const hasRestLogin = hasHttpForward && rest.available;

	if (!routerOsKnown) {
		return {
			text:
				quickchrHasSet && hasRestLogin
					? `quickchr's managed key needs RouterOS ${floor}+, and centrs cannot read this machine's version ("${resolution.routerOsVersion}"). On ${floor}+, run \`${command}\`; otherwise recreate the machine on ${floor}+ with ${firstBoot}.`
					: `quickchr's managed key needs RouterOS ${floor}+, and centrs cannot read this machine's version ("${resolution.routerOsVersion}"); recreate the machine on ${floor}+ with ${firstBoot}.`,
		};
	}
	if (!routerOsHasSet) {
		return {
			text: `quickchr's managed key needs RouterOS ${floor}+, both on a running machine and at first boot, and this one runs ${resolution.routerOsVersion}; recreate the machine on ${floor}+ with ${firstBoot}.`,
		};
	}
	if (!hasHttpForward) {
		return {
			text: `quickchr installs its managed key over the machine's plain HTTP forward, which this machine excludes; recreate it without excluding the http port, with ${firstBoot}.`,
		};
	}
	const reason = rest.available ? "" : ` (${rest.unavailableReason})`;
	// Checked before the login: a held guest refuses `set --secure-login`
	// whatever else is fixed, so the resume step leads.
	if (quickchrHasSet && resolution.held === true) {
		const login = hasRestLogin
			? ""
			: `, store a known working login again (\`saveInstanceCredentials()\` in quickchr's library; it has none it can use${reason})`;
		return {
			text: `The machine is paused or frozen, and quickchr adds its managed key only to a running guest: resume it with ${quickchrContinueRoute(resolution.name)}${login}, then run \`${command}\` and retry.`,
		};
	}
	if (!hasRestLogin) {
		const restore =
			"Storing a known working login again (`saveInstanceCredentials()` in quickchr's library) brings REST back";
		return {
			text: quickchrHasSet
				? `quickchr installs its managed key over REST with the login it stores for this machine, and it has none it can use${reason}. ${restore}; then run \`${command}\`. Or recreate the machine with ${firstBoot}.`
				: `quickchr has no REST login it can use for this machine${reason}, and the quickchr centrs loaded (${resolution.packageVersion ?? "version not reported"}) provisions a verified key only with ${firstBoot}. ${restore}, but a managed key still needs the machine recreated that way, or quickchr ${QUICKCHR_SET_SECURE_LOGIN_SINCE}+ and \`${command}\`.`,
		};
	}
	if (quickchrHasSet) {
		return {
			text: `Give the running machine quickchr's managed key with \`${command}\`, then retry; it logs in over REST with the login quickchr stores, adds the \`quickchr\` user and makes it the stored login.`,
			command,
		};
	}
	return {
		text: `The quickchr centrs loaded (${resolution.packageVersion ?? "version not reported"}) provisions a verified key only with ${firstBoot}; recreate the machine that way, or upgrade quickchr to ${QUICKCHR_SET_SECURE_LOGIN_SINCE}+ and run \`${command}\`.`,
	};
}

/**
 * The machine forwards SSH, but quickchr vouches for no key centrs can hand to
 * the client (#610). Distinct from {@link unsupportedVia} so an agent can
 * branch on "this machine needs a managed key" without parsing prose: the fix
 * is on the machine (quickchr's first-boot `--secure-login`), not the `--via`.
 * The context carries the endpoint facts an agent needs to build a direct
 * `--host` call with its own key — never a password, which is not read here.
 * `detail` replaces the default summary reason (terminal's stricter
 * provider-key requirement uses it).
 */
export function quickchrSshAuthUnavailable(
	resolution: QuickchrResolution,
	endpoint: { host: string; port: number },
	auth: SshEndpointAuth | undefined,
	detail = "has no verified SSH key, and centrs never password-prompts for a provider target",
): CentrsError {
	const machine = resolution.name;
	const username = auth?.username ?? "admin";
	const otherServices = (
		Object.entries(resolution.services) as [
			RouterOsProtocol,
			AnyServiceEndpoint,
		][]
	)
		.filter(([id, service]) => id !== "ssh" && service.available)
		.map(([id]) => id);
	const installVia = quickchrKeyInstallVia(otherServices);
	const directCall = `\`--host ${endpoint.host} --port ${endpoint.port} --username ${username} --ssh-key <private key> --insecure\``;
	const ownKeyRoute =
		installVia !== undefined
			? ` Or install your own key (\`${quickchrKeyInstallCommand(machine, username, installVia)}\`) and target the endpoint directly: ${directCall}.`
			: ` The machine forwards no REST or API service to install your own key over, so secure login is the only provider route.`;
	const secureLogin = quickchrSecureLoginRoute(resolution);
	return new CentrsError({
		code: "quickchr/ssh-auth-unavailable",
		summary: `quickchr machine "${machine}" forwards SSH but ${detail}.`,
		remediation: `${secureLogin.text}${ownKeyRoute}${otherServices.length > 0 ? ` Commands that do not need SSH can use \`--via ${otherServices.join("` / `--via ")}\`.` : ""}`,
		context: {
			machine,
			via: "ssh",
			host: endpoint.host,
			port: endpoint.port,
			username,
			modes: auth?.modes ?? [],
			batchModes: auth?.batchModes ?? [],
			availableServices: otherServices,
			...(installVia !== undefined ? { keyInstallVia: installVia } : {}),
			...(secureLogin.command !== undefined
				? { secureLoginCommand: secureLogin.command }
				: {}),
		},
	});
}

/**
 * Materialize the connection facts for one chosen `--via` from a resolved
 * quickchr machine — the named-live-provider consumption seam (#134 Phase 4).
 * Substitutes for `resolveTarget`/`resolveAuth`: host/port/TLS/auth come ONLY
 * from the descriptor's per-service endpoint (never the CDB, env, or the
 * `__default__` ladder), stamped with `provider` provenance.
 *
 * Failure modes are typed, never a silent fallback: a `--via` the descriptor
 * does not forward (quickchr v1 forwards `rest-api`/`native-api`/`ssh` only)
 * or an endpoint quickchr marked unavailable is `quickchr/unsupported-via`; an
 * SSH endpoint with no batch-capable (non-interactive) auth is
 * `quickchr/ssh-auth-unavailable` — centrs must not password-prompt
 * mid-fan-out — unless `options.passwordLogin` lets it use the stored password. `tls` is the variant a `via` alias pinned; an endpoint of the
 * other kind is `quickchr/unsupported-via` too.
 */
export function quickchrConnection(
	resolution: QuickchrResolution,
	via: RouterOsProtocol,
	tls?: boolean,
	options: QuickchrConnectionOptions = {},
): QuickchrConnection {
	const endpoint = resolution.services[via];
	if (endpoint === undefined) {
		throw unsupportedVia(
			resolution,
			via,
			"the descriptor does not forward that service (quickchr v1 forwards rest-api/native-api/ssh)",
		);
	}
	const connection = buildConnection(resolution, via, endpoint, options);
	if (tls !== undefined && via !== "ssh" && endpoint.tls !== tls) {
		const live =
			via === "native-api"
				? endpoint.tls
					? "api-ssl"
					: "api"
				: endpoint.tls
					? "https"
					: "http";
		throw unsupportedVia(
			resolution,
			via,
			`its endpoint is ${endpoint.tls ? "over TLS" : "not over TLS"}, and the chosen \`via\` pins the other`,
			{ tls: endpoint.tls },
			live,
		);
	}
	return connection;
}

function buildConnection(
	resolution: QuickchrResolution,
	via: RouterOsProtocol,
	endpoint: AnyServiceEndpoint,
	options: QuickchrConnectionOptions,
): QuickchrConnection {
	if (!isEndpointAvailable(endpoint)) {
		throw unsupportedVia(
			resolution,
			via,
			`the service is not available (${endpoint.unavailableReason})`,
			{ unavailableReason: endpoint.unavailableReason },
		);
	}

	const source = {
		kind: "provider" as const,
		key: `quickchr:${resolution.name}`,
	};
	const hostForUrl = formatHostForUrl(endpoint.host);
	let baseUrl: string;
	let scheme: "http" | "https";
	if (via === "ssh") {
		scheme = "http";
		baseUrl = `ssh://${hostForUrl}:${endpoint.port}`;
	} else if (via === "native-api") {
		scheme = endpoint.tls ? "https" : "http";
		baseUrl = `${endpoint.tls ? "api-ssl" : "api"}://${hostForUrl}:${endpoint.port}`;
	} else {
		scheme = endpoint.tls ? "https" : "http";
		baseUrl = `${scheme}://${hostForUrl}:${endpoint.port}/rest`;
	}

	const target: ResolvedTarget = {
		input: resolution.name,
		host: endpoint.host,
		port: endpoint.port,
		scheme,
		tls: endpoint.tls,
		baseUrl,
		identity: resolution.name,
		source,
		hostSource: source,
		portSource: source,
		sources: { host: source, port: source },
	};

	// Trust-by-provenance: a TLS endpoint presents the CHR's self-signed cert
	// and an SSH endpoint an ephemeral host key, and the descriptor carries no
	// trust material — so the provider's voucher for its loopback forward is the
	// trust anchor, surfaced as a warning (see QuickchrConnection.insecure).
	const insecure = via === "ssh" || endpoint.tls;
	const warnings = insecure
		? [
				{
					code: "transport/provider-trust",
					message:
						via === "ssh"
							? `quickchr machine "${resolution.name}": strict SSH host-key checking is relaxed for the ephemeral VM (loopback forward vouched by the provider).`
							: `quickchr machine "${resolution.name}": the ${via} endpoint uses the VM's self-signed TLS certificate; peer verification is relaxed (loopback forward vouched by the provider).`,
				},
			]
		: [];

	if (via === "ssh") {
		// The contract guarantees `auth` on an available SSH endpoint; treat a
		// malformed descriptor (missing auth / batchModes / a `private-key` batch
		// mode with no key path) as batch-incapable rather than crashing on a
		// field access or letting the SSH client fall back to ambient config.
		const auth = endpoint.auth as SshEndpointAuth | undefined;
		if (options.passwordLogin && !hasVerifiedSshKey(auth)) {
			const password = auth && storedSshPassword(resolution, auth);
			if (auth && password !== undefined) {
				return {
					target,
					auth: {
						username: auth.username,
						usernameSource: { ...source, key: `${source.key}:username` },
						password,
						passwordProvided: true,
						passwordSource: { ...source, key: `${source.key}:password` },
						// An agent or configured key would widen trust past the descriptor.
						passwordOnly: true,
					},
					insecure,
					warnings,
				};
			}
			throw quickchrSshAuthUnavailable(
				resolution,
				endpoint,
				auth,
				noStoredPasswordDetail(resolution, auth),
			);
		}
		if (auth === undefined || !hasUsableSshAuth(auth)) {
			throw quickchrSshAuthUnavailable(resolution, endpoint, auth);
		}
		return {
			target,
			auth: {
				username: auth.username,
				usernameSource: { ...source, key: `${source.key}:username` },
				password: "",
				passwordProvided: false,
				sshKey: auth.privateKeyPath,
				sshKeySource:
					auth.privateKeyPath !== undefined
						? { ...source, key: `${source.key}:ssh-key` }
						: undefined,
			},
			insecure,
			warnings,
		};
	}

	const auth = endpoint.auth as
		| { username: string; password?: string }
		| undefined;
	return {
		target,
		auth: {
			username: auth?.username,
			usernameSource:
				auth?.username !== undefined
					? { ...source, key: `${source.key}:username` }
					: undefined,
			password: auth?.password ?? "",
			passwordProvided: auth?.password !== undefined,
			passwordSource:
				auth?.password !== undefined
					? { ...source, key: `${source.key}:password` }
					: undefined,
		},
		insecure,
		warnings,
	};
}
