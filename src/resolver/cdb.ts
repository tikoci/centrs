/**
 * CDB identity + comment-kv override resolution.
 *
 * This is the transport-agnostic seam every command (`retrieve`, and later
 * `execute` / `devices`) shares for turning a `<router>` argument into a
 * concrete target plus per-device option overrides. It reuses the devices CDB
 * primitives (`loadCdb` / `lookupDeviceRecord`) so decode/decrypt logic lives in one
 * place, then layers the comment kv-soup contract on top.
 *
 * Comment-kv values arrive as RAW strings from {@link parseCommentKv}. This
 * module is where they are COERCED to typed settings and given `comment-kv`
 * provenance:
 *
 *   - `port`     → integer in 1..65535
 *   - `timeout`  → milliseconds (duration suffixes allowed)
 *   - `validate` → boolean
 *   - `via`      → a known `RouterOsProtocol`
 *   - `source`   → raw string (identity hint; not consumed yet — WP-2c seam)
 *
 * A malformed value is non-fatal: it emits a `cdb/invalid-option` warning
 * (carrying the offending key + raw value) and the override is dropped, so the
 * resolver falls through to the next precedence layer. The parser's own
 * `cdb/reserved-option` / `cdb/unknown-option` warnings are surfaced verbatim.
 *
 * ARP / MNDP identity fallback and group fanout are out of scope here
 * (WP-2c / WP-1b); the shape below leaves a clean seam for them.
 */

import { isIP } from "node:net";
import type { WinBoxCdbEntry } from "../data/winbox-cdb.ts";
import {
	chooseCdbFile,
	type DeviceRecordLookup,
	type DevicesWarning,
	type LoadedCdb,
	loadCdb,
	lookupDeviceRecord,
	parseMatchSelector,
	resolveDevicesSettings,
} from "../devices.ts";
import { CentrsError } from "../errors.ts";
import {
	parseVia,
	plannedProtocols,
	type RouterOsProtocol,
	type ViaChoice,
	viaAliasNames,
} from "../protocols/index.ts";
import {
	parseCommentKv,
	type ServicePortKey,
	servicePortKeys,
} from "./comment-kv.ts";
import { isMacAddress, normalizeMac } from "./mac.ts";
import {
	parseBoolean,
	parseDuration,
	type ResolvedSetting,
} from "./settings.ts";
import {
	assertNoTargetCredentials,
	assertNoTargetPassword,
	redactTargetInput,
} from "./target.ts";

const ENV_CDB_PASSWORD = "CENTRS_CDB_PASSWORD";
const ENV_CDB_PASSWORD_FILE = "CENTRS_CDB_PASSWORD_FILE";

/**
 * Whether the caller chose a CDB on purpose, so a missing file or a name the
 * registry lacks is an error rather than "no CDB in play". Every flag and the
 * password env key count, as does a CDB path from the environment or
 * `centrs.env` (an empty one is unset, {@link chooseCdbFile}). The env key
 * file counts only when the CDB exists: it is often an image-wide default
 * (#672), which must not make a first start without a CDB fail, but with a
 * CDB present it pins the lookup like `CENTRS_CDB_PASSWORD` does. Shared by
 * single-target ({@link resolveCdb}) and fan-out (`expandSelection`).
 */
export async function isExplicitCdb(
	input: { cdbFile?: string; cdbPassword?: string; cdbPasswordFile?: string },
	env: Record<string, string | undefined>,
	config: Record<string, string | undefined>,
	cdbPath: string,
): Promise<boolean> {
	if (
		chooseCdbFile({ cdbFile: input.cdbFile, env, config }).source.kind !==
			"default" ||
		input.cdbPassword !== undefined ||
		input.cdbPasswordFile !== undefined ||
		env[ENV_CDB_PASSWORD] !== undefined
	) {
		return true;
	}
	const keyFile = env[ENV_CDB_PASSWORD_FILE];
	return (
		keyFile !== undefined &&
		keyFile !== "" &&
		(await Bun.file(cdbPath).exists())
	);
}

export interface ResolverWarning {
	code: string;
	message: string;
	context?: Record<string, unknown>;
}

/** Comment-kv overrides, coerced and tagged with `comment-kv` provenance. */
export interface CommentKvOverrides {
	via?: ResolvedSetting<RouterOsProtocol>;
	/** `via=` named a TLS or plain variant, such as `https`. */
	viaTls?: boolean;
	/** Legacy all-transport `port=`. */
	port?: ResolvedSetting<number>;
	/** Per-service ports (`www-port=`, `api-ssl-port=`, …); valid values only. */
	servicePorts?: Partial<Record<ServicePortKey, ResolvedSetting<number>>>;
	timeoutMs?: ResolvedSetting<number>;
	validate?: ResolvedSetting<boolean>;
	/** Identity-source hint (e.g. `arp`); parsed but not consumed yet. */
	source?: ResolvedSetting<string>;
	/** Per-device SSH private-key path (`ssh-key=`), raw string (path only). */
	sshKey?: ResolvedSetting<string>;
	/** Per-device TLS / SSH host-key trust opt-out (`insecure=`), boolean. */
	insecure?: ResolvedSetting<boolean>;
}

export interface CdbResolution {
	/** Resolved target string from the CDB record (host / IP / base URL). */
	target: string;
	/**
	 * Human-facing device handle: the `identity=` comment lookup key (mirroring
	 * RouterOS `/system/identity`), falling back to the matched record's target
	 * when the comment carries no `identity=`. Deliberately may repeat across
	 * records.
	 */
	identity: string;
	/**
	 * The record's MAC, for L2 transports (mac-telnet): the `mac=` comment lookup
	 * key, or the `target` itself when that is a MAC. Lets `--via mac-telnet`
	 * address a device resolved by `identity=`/`ip=` whose `target` is not a MAC.
	 */
	mac?: string;
	username: string;
	password: string;
	recordIndex: number;
	overrides: CommentKvOverrides;
	warnings: readonly ResolverWarning[];
	/**
	 * Fallback credentials from the reserved `__default__` record, when present.
	 * {@link resolveAuth} fills a field from here only when the per-call args, env,
	 * and the matched device record all leave it unset (constitution: identity and
	 * CDB, `__default__`). Empty strings are treated as unset.
	 */
	defaults?: DefaultCreds;
}

/** Credentials carried by the reserved `__default__` CDB record. */
export interface DefaultCreds {
	username?: string;
	password?: string;
	/** CDB index of the `__default__` record, for provenance. */
	recordIndex: number;
}

/** The reserved CDB target that supplies fallback credentials + metadata. */
export const DEFAULT_RECORD_TARGET = "__default__";

/**
 * Find the reserved `__default__` record and return its credentials, or
 * `undefined` when no such record exists. Empty username/password become
 * `undefined` so {@link resolveAuth} treats them as unset.
 */
export function findDefaultCreds(cdb: LoadedCdb): DefaultCreds | undefined {
	for (let index = 0; index < cdb.entries.length; index += 1) {
		const entry = cdb.entries[index];
		if (entry && entry.target === DEFAULT_RECORD_TARGET) {
			return {
				username: entry.user || undefined,
				password: entry.password || undefined,
				recordIndex: index,
			};
		}
	}
	return undefined;
}

export interface CdbResolveInput {
	targetInput?: string;
	cdbFile?: string;
	cdbPassword?: string;
	cdbPasswordFile?: string;
	/**
	 * `--match` record selector (`user=<name>` or `target=<addr>`) for a `<router>` several CDB records share — the
	 * same selector `devices show --match` takes (#583). Given a `match`, the
	 * call must resolve a CDB record: no CDB, a literal host, or a
	 * `__default__`-only fallback fails `identity/no-match` instead of
	 * ignoring the selector.
	 */
	match?: string;
}

/**
 * `--match` picks one CDB record for one `<router>`; a fan-out selection
 * already visits every selected record. Shared by every command's fan-out
 * entry so the flag is never silently ignored (#583).
 */
export function assertNoMatchInFanout(match: string | undefined): void {
	if (match === undefined) {
		return;
	}
	throw new CentrsError({
		code: "usage/conflicting-flags",
		summary:
			"`--match` selects one CDB record for a single `<router>`; it cannot be combined with a fan-out selection.",
		remediation:
			"Drop `--match`, or target the one router positionally: `<router> --match user=<name>`. A fan-out already visits every selected record.",
		context: { flag: "--match", match },
	});
}

function matchWithoutRecord(input: CdbResolveInput, reason: string): never {
	// A selector centrs does not take is the first thing to fix.
	const target = redactTargetInput(input.targetInput);
	parseMatchSelector(input.match ?? "", target ?? "");
	throw new CentrsError({
		code: "identity/no-match",
		summary: `--match "${input.match}" needs a CDB record for "${target ?? ""}", but ${reason}.`,
		remediation:
			"Run `centrs devices list` to see the saved records and their users, then pass the `<router>` they are saved under with --match, or drop --match for an ad-hoc host.",
		context: { target, match: input.match },
	});
}

function warningFromDevices(warning: DevicesWarning): ResolverWarning {
	return {
		code: warning.code,
		message: warning.message,
		context: warning.context,
	};
}

/**
 * Resolve a `<router>` argument against the CDB.
 *
 * Returns `undefined` when no CDB is in play (no explicit CDB inputs and the
 * default file is absent, or the default CDB has no matching record) — the
 * caller then treats `<router>` as a literal host. An address-shaped
 * `<router>` (`isLiteralHostTarget`) that misses an explicit CDB is also a
 * literal host. Otherwise, with an explicit CDB, a missing file/record surfaces
 * as the underlying CDB error so the "name not found without credentials"
 * contract stays intact upstream.
 */
export async function resolveCdb(
	input: CdbResolveInput,
	env: Record<string, string | undefined>,
	config: Record<string, string | undefined> = {},
): Promise<CdbResolution | undefined> {
	if (!input.targetInput) {
		if (input.match !== undefined) {
			matchWithoutRecord(input, "no `<router>` was given");
		}
		return undefined;
	}
	// Before any lookup: a CDB miss echoes the target it was given (#478).
	assertNoTargetPassword(input.targetInput);

	const settings = resolveDevicesSettings({
		cdbFile: input.cdbFile,
		cdbPassword: input.cdbPassword,
		cdbPasswordFile: input.cdbPasswordFile,
		env,
		config,
	});
	// A user-configured `centrs.env` default CDB path counts as explicit, same
	// as an env var: it is an intentional choice, not the built-in fallback,
	// so a missing file there should surface as a real error rather than
	// silently degrading to "no CDB in play".
	const explicitCdb = await isExplicitCdb(
		input,
		env,
		config,
		settings.cdbFile.value,
	);
	if (!explicitCdb && !(await Bun.file(settings.cdbFile.value).exists())) {
		if (input.match !== undefined) {
			matchWithoutRecord(input, "no CDB file is in play");
		}
		return undefined;
	}

	let cdb: LoadedCdb;
	try {
		cdb = await loadCdb({
			cdbFile: input.cdbFile,
			cdbPassword: input.cdbPassword,
			cdbPasswordFile: input.cdbPasswordFile,
			env,
			config,
		});
	} catch (error) {
		if (
			!explicitCdb &&
			error instanceof CentrsError &&
			error.code === "cdb/not-found" &&
			input.match === undefined
		) {
			return undefined;
		}
		throw error;
	}

	const defaults = findDefaultCreds(cdb);

	try {
		// The raw record, not the `showDevice` envelope: that envelope withholds
		// the password (#551), and dialing needs the stored credential.
		const found = lookupDeviceRecord({
			cdb,
			target: input.targetInput,
			match: input.match,
		});
		return resolutionFromLookup(found, defaults);
	} catch (error) {
		// Preserve registered identities; mask credential-shaped lookup failures.
		if (redactTargetInput(input.targetInput) !== input.targetInput) {
			assertNoTargetCredentials(input.targetInput);
		}
		if (
			error instanceof CentrsError &&
			error.code === "cdb/not-found-target" &&
			input.match !== undefined
		) {
			matchWithoutRecord(input, "no CDB record matches it");
		}
		if (error instanceof CentrsError && error.code === "cdb/not-found-target") {
			// A `__default__` record supplies fallback credentials even when the
			// target has no record of its own. On the CLI/API this fills creds for
			// an ad-hoc target; on MCP the allowlist gate upstream still rejects
			// unregistered targets, so `__default__` never widens it. Without a
			// `__default__`: undefined (treat `<router>` as a literal host) for an
			// implicit CDB or an address-shaped target; rethrow a name miss in an
			// explicit CDB, since a name can't be told apart from a typo (#427).
			if (defaults) {
				return {
					target: input.targetInput,
					identity: input.targetInput,
					mac: normalizeMac(input.targetInput),
					username: "",
					password: "",
					recordIndex: defaults.recordIndex,
					overrides: {},
					warnings: [],
					defaults,
				};
			}
			if (!explicitCdb || isLiteralHostTarget(input.targetInput)) {
				return undefined;
			}
		}
		throw error;
	}
}

/**
 * True when `<router>` is an address rather than a name: an IPv4 or IPv6 literal
 * (with an optional `:port`, IPv6 as `[…]:port`), an `http(s)://` URL, or a MAC.
 * A miss on one of these in an explicit CDB can't be a mistyped record name, so
 * {@link resolveCdb} lets it through as a literal host. A DNS name or identity
 * keeps failing closed with `cdb/not-found-target`.
 */
export function isLiteralHostTarget(value: string): boolean {
	const trimmed = value.trim();
	if (isMacAddress(trimmed) || /^https?:\/\//i.test(trimmed)) {
		return true;
	}
	const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed)?.[1];
	const host = bracketed ?? trimmed.replace(/^([^:]+):\d+$/, "$1");
	return isIP(host) !== 0;
}

/** A single CDB group member resolved for fanout. */
export interface CdbGroupTarget {
	resolution: CdbResolution;
	recordIndex: number;
}

export interface CdbGroupExpansion {
	/** Group members ordered by CDB record index, de-duped. */
	targets: readonly CdbGroupTarget[];
	/** CDB load warnings plus a `cdb/empty-group` warning when empty. */
	warnings: readonly ResolverWarning[];
	/** True when no entry matched the group (unknown and empty are the same). */
	empty: boolean;
}

export interface CdbGroupResolveInput {
	group: string;
	cdbFile?: string;
	cdbPassword?: string;
	cdbPasswordFile?: string;
}

/**
 * Expand a `--group` selector into N resolved CDB members for fanout. The CDB
 * is loaded + decrypted ONCE; every matching entry is turned into a
 * {@link CdbResolution} (identity + comment-kv overrides) ordered by record
 * index and de-duped by index. CDB groups are derived from entries, so an
 * unknown group is indistinguishable from an empty one — both return
 * `empty: true` with a `cdb/empty-group` warning rather than an error. A decrypt
 * or parse failure throws (the fanout's outer envelope reports it).
 */
export async function expandCdbGroup(
	input: CdbGroupResolveInput,
	env: Record<string, string | undefined>,
): Promise<CdbGroupExpansion> {
	const cdb: LoadedCdb = await loadCdb({
		cdbFile: input.cdbFile,
		cdbPassword: input.cdbPassword,
		cdbPasswordFile: input.cdbPasswordFile,
		env,
	});

	const warnings: ResolverWarning[] = cdb.warnings.map(warningFromDevices);
	const targets: CdbGroupTarget[] = [];
	const seen = new Set<number>();

	for (let index = 0; index < cdb.entries.length; index += 1) {
		const entry = cdb.entries[index];
		if (!entry || entry.group !== input.group || seen.has(index)) {
			continue;
		}
		seen.add(index);
		targets.push({
			recordIndex: index,
			resolution: resolutionFromEntry(entry, index),
		});
	}

	targets.sort((a, b) => a.recordIndex - b.recordIndex);

	if (targets.length === 0) {
		warnings.push({
			code: "cdb/empty-group",
			message: `No CDB entries matched group "${input.group}".`,
			context: { group: input.group },
		});
		return { targets: [], warnings, empty: true };
	}

	return { targets, warnings, empty: false };
}

/** Preserve lookup warnings and defaults when the allowlist already matched the record. */
export function resolutionFromLookup(
	found: DeviceRecordLookup,
	defaults?: DefaultCreds,
): CdbResolution {
	const resolution = resolutionFromEntry(found.entry, found.cdbRecordIndex);
	return {
		...resolution,
		warnings: [
			...found.warnings.map(warningFromDevices),
			...resolution.warnings,
		],
		...(defaults ? { defaults } : {}),
	};
}

export function resolutionFromEntry(
	entry: WinBoxCdbEntry,
	recordIndex: number,
): CdbResolution {
	const recordWarnings: ResolverWarning[] = [];
	const overrides = coerceCommentKv(entry.comment, recordIndex, recordWarnings);
	return {
		target: entry.target,
		identity: identityFromComment(entry.comment, entry.target),
		mac: macFromComment(entry.comment, entry.target),
		username: entry.user,
		password: entry.password,
		recordIndex,
		overrides,
		warnings: recordWarnings,
	};
}

/**
 * The human-facing device handle for a record: the `identity=` comment lookup
 * key when present, else the record's `target`. Mirrors RouterOS
 * `/system/identity`; deliberately non-unique (collisions resolve through the
 * ambiguity path). See `commands/devices/README.md` (Identity model).
 */
export function identityFromComment(comment: string, target: string): string {
	// The record's target is shown as its handle; never with a password (#478).
	return parseCommentKv(comment).lookups.identity ?? redactTargetInput(target);
}

/**
 * The record's MAC for L2 addressing: the `mac=` comment lookup key when present,
 * else the `target` when it is itself a MAC. Normalized; `undefined` when neither
 * is a MAC (the record is reachable only over IP transports).
 */
export function macFromComment(
	comment: string,
	target: string,
): string | undefined {
	const lookup = parseCommentKv(comment).lookups.mac;
	return normalizeMac(lookup ?? "") ?? normalizeMac(target);
}

/**
 * Parse + coerce the comment kv-soup of a single CDB record. Mutates
 * `warnings` with parser warnings and any `cdb/invalid-option` coercion
 * failures.
 */
export function coerceCommentKv(
	comment: string,
	recordIndex: number,
	warnings: ResolverWarning[],
): CommentKvOverrides {
	const parsed = parseCommentKv(comment);
	for (const warning of parsed.warnings) {
		warnings.push({
			code: warning.code,
			message: warning.message,
			context: warning.context,
		});
	}

	const overrides: CommentKvOverrides = {};
	const keyFor = (key: string): string => `record:${recordIndex}:${key}`;

	const via = coerceVia(parsed.values.via, recordIndex, warnings);
	if (via !== undefined) {
		overrides.via = {
			value: via.protocol,
			source: { kind: "comment-kv", key: keyFor("via") },
		};
		if (via.tls !== undefined) overrides.viaTls = via.tls;
	}

	const port = coercePort("port", parsed.values.port, recordIndex, warnings);
	if (port !== undefined) {
		overrides.port = {
			value: port,
			source: { kind: "comment-kv", key: keyFor("port") },
		};
	}

	for (const key of servicePortKeys) {
		const value = coercePort(key, parsed.values[key], recordIndex, warnings);
		if (value !== undefined) {
			overrides.servicePorts ??= {};
			overrides.servicePorts[key] = {
				value,
				source: { kind: "comment-kv", key: keyFor(key) },
			};
		}
	}

	const timeoutMs = coerceTimeout(parsed.values.timeout, recordIndex, warnings);
	if (timeoutMs !== undefined) {
		overrides.timeoutMs = {
			value: timeoutMs,
			source: { kind: "comment-kv", key: keyFor("timeout") },
		};
	}

	const validate = coerceValidate(
		parsed.values.validate,
		recordIndex,
		warnings,
	);
	if (validate !== undefined) {
		overrides.validate = {
			value: validate,
			source: { kind: "comment-kv", key: keyFor("validate") },
		};
	}

	if (parsed.values.source !== undefined) {
		overrides.source = {
			value: parsed.values.source,
			source: { kind: "comment-kv", key: keyFor("source") },
		};
	}

	if (parsed.values["ssh-key"] !== undefined) {
		overrides.sshKey = {
			value: parsed.values["ssh-key"],
			source: { kind: "comment-kv", key: keyFor("ssh-key") },
		};
	}

	const insecure = coerceInsecure(
		parsed.values.insecure,
		recordIndex,
		warnings,
	);
	if (insecure !== undefined) {
		overrides.insecure = {
			value: insecure,
			source: { kind: "comment-kv", key: keyFor("insecure") },
		};
	}

	return overrides;
}

function invalidOption(
	key: string,
	value: string,
	recordIndex: number,
	detail: string,
	warnings: ResolverWarning[],
): undefined {
	warnings.push({
		code: "cdb/invalid-option",
		message: `Device property "${key}=${value}" is invalid (${detail}); it is ignored.`,
		context: { key, value, recordIndex },
	});
	return undefined;
}

function coerceVia(
	raw: string | undefined,
	recordIndex: number,
	warnings: ResolverWarning[],
): ViaChoice | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const choice = parseVia(raw);
	if (choice !== undefined) return choice;
	return invalidOption(
		"via",
		raw,
		recordIndex,
		`unknown protocol; expected one of ${[...plannedProtocols, ...viaAliasNames].join(", ")}`,
		warnings,
	);
}

function coercePort(
	key: "port" | ServicePortKey,
	raw: string | undefined,
	recordIndex: number,
	warnings: ResolverWarning[],
): number | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (!/^\d+$/.test(raw.trim())) {
		return invalidOption(
			key,
			raw,
			recordIndex,
			"expected an integer 1-65535",
			warnings,
		);
	}
	const parsed = Number.parseInt(raw.trim(), 10);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
		return invalidOption(
			key,
			raw,
			recordIndex,
			"out of range 1-65535",
			warnings,
		);
	}
	return parsed;
}

function coerceTimeout(
	raw: string | undefined,
	recordIndex: number,
	warnings: ResolverWarning[],
): number | undefined {
	if (raw === undefined) {
		return undefined;
	}
	let parsed: number;
	try {
		parsed = parseDuration(raw);
	} catch {
		return invalidOption(
			"timeout",
			raw,
			recordIndex,
			"expected ms or a suffix like 5s / 500ms",
			warnings,
		);
	}
	if (parsed <= 0) {
		return invalidOption(
			"timeout",
			raw,
			recordIndex,
			"must be greater than zero",
			warnings,
		);
	}
	return parsed;
}

function coerceValidate(
	raw: string | undefined,
	recordIndex: number,
	warnings: ResolverWarning[],
): boolean | undefined {
	if (raw === undefined) {
		return undefined;
	}
	try {
		return parseBoolean(raw, "validate");
	} catch {
		return invalidOption(
			"validate",
			raw,
			recordIndex,
			"expected a boolean (true/false, yes/no, on/off, 1/0)",
			warnings,
		);
	}
}

function coerceInsecure(
	raw: string | undefined,
	recordIndex: number,
	warnings: ResolverWarning[],
): boolean | undefined {
	if (raw === undefined) {
		return undefined;
	}
	try {
		return parseBoolean(raw, "insecure");
	} catch {
		return invalidOption(
			"insecure",
			raw,
			recordIndex,
			"expected a boolean (true/false, yes/no, on/off, 1/0)",
			warnings,
		);
	}
}
