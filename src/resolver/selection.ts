/**
 * Target-selection grammar (the full fan-out selector).
 *
 * Generalizes `expandCdbGroup` (a single `--group`) into the constitution's
 * one grammar for every non-terminal command: `<router>` positionals (one or
 * more), repeatable `--group`, `--all` (every CDB record), `--default` (the
 * reserved `__default__` record), and repeatable `--where <attr>=<value>` (a
 * device-class selector over CDB facts + core fields). The union is de-duped by
 * CDB record index (literals by normalized input) and ordered by record index so
 * repeated runs diff cleanly (see `docs/CONSTITUTION.md`, Target selection).
 *
 * Boundaries this module is careful about:
 *   - The CDB is loaded + decrypted ONCE for the whole expansion.
 *   - A positional is matched against the already-loaded entries with
 *     {@link lookupDeviceRecord} (the identity matcher), NOT `resolveCdb` — `resolveCdb`
 *     re-loads the CDB and, when a `__default__` record exists, returns a
 *     synthetic resolution for ANY unmatched target, which would collide two
 *     distinct ad-hoc literals on the default record's index. A non-matching
 *     positional stays a literal (de-duped by input); default credentials are
 *     applied later by the per-target resolver, not here.
 *   - `--all` / `--group` / `--where` never include the `__default__` record (it
 *     is a credential-fallback record, not a fleet member). Only `--default` (or
 *     an explicit `__default__` positional) selects it; the per-target resolver
 *     guards it from being dialed as the literal hostname `"__default__"`.
 *   - `allowAdhoc` is the surface policy: CLI passes `true` (literal positionals
 *     allowed); MCP passes `false`, so an unregistered literal is rejected with
 *     `cdb/target-not-registered` and selection cannot widen the CDB allowlist.
 */

import { WINBOX_CDB_ABSENT_REVISION } from "../data/winbox-cdb-lock.ts";
import {
	IDENTICAL_RECORDS_REMEDIATION,
	type LoadedCdb,
	loadCdb,
	lookupDeviceRecord,
	resolveDevicesSettings,
} from "../devices.ts";
import { CentrsError } from "../errors.ts";
import {
	type CdbResolution,
	DEFAULT_RECORD_TARGET,
	isExplicitCdb,
	type ResolverWarning,
	resolutionFromEntry,
} from "./cdb.ts";
import { entryFacts, entryLocation, matchesWhere } from "./facts.ts";
import {
	type BboxPredicate,
	matchesBbox,
	matchesNear,
	type NearPredicate,
} from "./geo.ts";
import {
	assertNoTargetCredentials,
	assertNoTargetPassword,
	redactTargetInput,
} from "./target.ts";

/** One `--where attr=value` device-class clause (exact-match, AND-combined). */
export interface SelectionWhereClause {
	key: string;
	value: string;
}

/** The parsed target selection a command hands to {@link expandSelection}. */
export interface TargetSelection {
	/** Literal/lookup positionals (NOT operation args — the caller splits those). */
	positionals: readonly string[];
	/** Repeatable `--group <name>`. */
	groups: readonly string[];
	/** `--all`: every CDB record except `__default__`. */
	all: boolean;
	/** `--default`: the reserved `__default__` record. */
	default: boolean;
	/** Repeatable `--where attr=value`, AND-combined. */
	where: readonly SelectionWhereClause[];
	/** `--near <lat>,<lon>,<radius>`: a geo union predicate (device GPS within radius). */
	near?: NearPredicate;
	/** `--bbox <south>,<west>,<north>,<east>`: a geo union predicate (device GPS in box). */
	bbox?: BboxPredicate;
	/**
	 * Repeatable `--quickchr <name>`: quickchr machine names (the named-live-
	 * provider, #134). Exclusive in v1 — a selection targets quickchr machines OR
	 * CDB/literals, never both; the CLI enforces the usage error before expansion
	 * and {@link expandSelection} re-asserts it.
	 */
	quickchr?: readonly string[];
}

export interface SelectionResolveInput {
	cdbFile?: string;
	cdbPassword?: string;
	cdbPasswordFile?: string;
	/** CLI: true (literal positionals allowed). MCP: false (CDB is the allowlist). */
	allowAdhoc: boolean;
}

/**
 * One resolved selection member: a CDB record or an ad-hoc literal target.
 *
 * This is the connection-fact origin ("Axis B") the fan-out callers consume. The
 * selector-source (CDB) and literal arms carry a single endpoint materialized
 * later by `./target.ts`. The `quickchr` arm is the named-live-provider (#134):
 * it carries only the machine NAME here — the live descriptor is resolved in the
 * per-member fan-out `resolve()` path (via `resolveQuickchrTarget`), so a
 * stopped/unknown machine is an inner per-target failure, not an expansion
 * error — see `docs/CONSTITUTION.md` → Resolution providers.
 */
export type SelectionMember =
	| { kind: "cdb"; resolution: CdbResolution; recordIndex: number }
	| { kind: "literal"; input: string }
	| { kind: "quickchr"; name: string };

export interface SelectionExpansion {
	/** Members ordered by record index; literals appended in positional order. */
	targets: readonly SelectionMember[];
	warnings: readonly ResolverWarning[];
	/** True when nothing matched (an error only for a write; see `emptyWriteSelectionError`). */
	empty: boolean;
}

/**
 * An empty selection for a write-shaped fan-out (#460). A read over it is
 * `ok: true` with the expansion's warning, so a poller over an occasionally
 * empty group stays quiet. A write is an error, as RouterOS refuses an empty
 * CMR selection (`no devices selected`): a misspelled group must not look like
 * a successful bulk write. The code is the expansion's own empty warning.
 */
export function emptyWriteSelectionError(
	expansion: Pick<SelectionExpansion, "warnings">,
	action: string,
): CentrsError {
	const warning = expansion.warnings.findLast(
		(w) => w.code === "cdb/empty-group" || w.code === "cdb/empty-selection",
	);
	return new CentrsError({
		code:
			warning?.code === "cdb/empty-group"
				? "cdb/empty-group"
				: "cdb/empty-selection",
		summary: `${warning?.message ?? "The target selection matched no CDB records."} Nothing ran: a write-shaped ${action} must select at least one router.`,
		remediation:
			"Check the selector against `centrs devices list` and `centrs devices groups` (groups and `--where` values match as written), then re-run. A read over the same selection succeeds with a warning instead.",
		context: { ...warning?.context, write: true },
	});
}

/** True when a resolved target is the reserved credential-fallback record. */
export function isDefaultRecordTarget(target: string): boolean {
	return target === DEFAULT_RECORD_TARGET;
}

/**
 * Expand a {@link TargetSelection} into N resolved members. The CDB is loaded
 * once; selectors and positionals union into a record-index set (plus literals),
 * de-duped, ordered by record index. Empty/unknown selection → `empty: true`
 * with a warning, never an error. A decrypt/parse failure throws (the fan-out's
 * outer envelope reports it).
 *
 * When no CDB exists and none was requested explicitly, the expansion proceeds
 * over an empty registry — so a pure-literal selection (`api r1 r2 …`) still
 * fans out (mirroring single-target `resolveCdb`, which treats a `<router>` as a
 * literal host when no CDB is present). An explicit `--cdb-file` that is missing
 * still throws.
 */
export async function expandSelection(
	selection: TargetSelection,
	input: SelectionResolveInput,
	env: Record<string, string | undefined>,
	config: Record<string, string | undefined> = {},
): Promise<SelectionExpansion> {
	const quickchrNames = selection.quickchr ?? [];
	if (quickchrNames.length > 0) {
		return expandQuickchrSelection(selection, input, quickchrNames);
	}
	const settings = resolveDevicesSettings({
		cdbFile: input.cdbFile,
		cdbPassword: input.cdbPassword,
		cdbPasswordFile: input.cdbPasswordFile,
		env,
		config,
	});
	const explicitCdb = await isExplicitCdb(
		input,
		env,
		config,
		settings.cdbFile.value,
	);
	const emptyCdb = (): LoadedCdb => ({
		entries: [],
		warnings: [],
		encrypted: false,
		revision: WINBOX_CDB_ABSENT_REVISION,
		settings,
	});
	let cdb: LoadedCdb;
	// Mirror `resolveCdb`: an absent, non-explicit default CDB is an empty registry,
	// NOT an error and NOT a freshly created file (`loadCdb` reads an absent
	// default CDB the same way since #690).
	if (!explicitCdb && !(await Bun.file(settings.cdbFile.value).exists())) {
		cdb = emptyCdb();
	} else {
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
				error.code === "cdb/not-found"
			) {
				cdb = emptyCdb();
			} else {
				throw error;
			}
		}
	}
	return expandLoadedSelection(selection, input, cdb);
}

/** Expand selectors against the same snapshot used for authorization. */
export function expandLoadedSelection(
	selection: TargetSelection,
	input: SelectionResolveInput,
	cdb: LoadedCdb,
): SelectionExpansion {
	const warnings: ResolverWarning[] = cdb.warnings.map((warning) => ({
		code: warning.code,
		message: warning.message,
		context: warning.context,
	}));

	const groupSet = new Set(selection.groups);
	const indices = new Set<number>();

	for (let index = 0; index < cdb.entries.length; index += 1) {
		const entry = cdb.entries[index];
		if (!entry || entry.target === DEFAULT_RECORD_TARGET) {
			continue;
		}
		if (selection.all) {
			indices.add(index);
			continue;
		}
		if (groupSet.size > 0 && groupSet.has(entry.group)) {
			indices.add(index);
			continue;
		}
		if (
			selection.where.length > 0 &&
			matchesWhere(
				entryFacts(entry.comment, entry.target, entry.group),
				selection.where,
			)
		) {
			indices.add(index);
			continue;
		}
		// Geo predicates are additional OR-union terms (like `--group`/`--where`):
		// an entry matches when its GPS falls in `--near`'s radius OR `--bbox`.
		// Geo-less entries carry no location, so they never match (not an error).
		if (selection.near !== undefined || selection.bbox !== undefined) {
			const loc = entryLocation(entry.comment);
			if (
				loc !== undefined &&
				((selection.near !== undefined && matchesNear(loc, selection.near)) ||
					(selection.bbox !== undefined && matchesBbox(loc, selection.bbox)))
			) {
				indices.add(index);
			}
		}
	}

	if (selection.default) {
		const defaultIndex = cdb.entries.findIndex(
			(entry) => entry?.target === DEFAULT_RECORD_TARGET,
		);
		if (defaultIndex >= 0) {
			indices.add(defaultIndex);
		} else {
			warnings.push({
				code: "cdb/empty-selection",
				message: "No `__default__` record exists to select with `--default`.",
				context: { selector: "--default" },
			});
		}
	}

	const literals: SelectionMember[] = [];
	const seenLiteral = new Set<string>();
	for (const positional of selection.positionals) {
		assertNoTargetPassword(positional);
		try {
			const shown = lookupDeviceRecord({ cdb, target: positional });
			indices.add(shown.cdbRecordIndex);
		} catch (error) {
			// Preserve registered identities; mask credential-shaped lookup failures.
			if (redactTargetInput(positional) !== positional) {
				assertNoTargetCredentials(positional);
			}
			if (
				error instanceof CentrsError &&
				error.code === "cdb/not-found-target"
			) {
				if (!input.allowAdhoc) {
					throw new CentrsError({
						code: "cdb/target-not-registered",
						summary: `"${positional}" is not a registered CDB target.`,
						remediation:
							"Register the device with `centrs devices add`, or select registered targets via `--group` / `--where` / `--all`.",
						context: { target: positional },
					});
				}
				const key = positional.trim().toLowerCase();
				if (!seenLiteral.has(key)) {
					seenLiteral.add(key);
					literals.push({ kind: "literal", input: positional });
				}
				continue;
			}
			// The devices remediation names `--match`, which a fan-out refuses
			// (it picks one record for one `<router>`, #583). For records only WinBox
			// can separate, it already says so.
			if (
				error instanceof CentrsError &&
				error.code === "identity/ambiguous" &&
				error.remediation !== IDENTICAL_RECORDS_REMEDIATION
			) {
				throw new CentrsError({
					code: error.code,
					summary: error.summary,
					remediation: `In a fan-out each positional must name one CDB record. Run "${positional}" on its own with --match user=<name> or --match target=<addr>, or select the records with --group / --where instead.`,
					context: error.context,
					cause: error,
				});
			}
			throw error;
		}
	}

	const cdbMembers: SelectionMember[] = [...indices]
		.sort((a, b) => a - b)
		.map((index) => ({
			kind: "cdb",
			resolution: resolutionFromEntry(
				cdb.entries[index] as NonNullable<(typeof cdb.entries)[number]>,
				index,
			),
			recordIndex: index,
		}));

	const targets = [...cdbMembers, ...literals];
	if (targets.length === 0) {
		const groupOnly =
			groupSet.size > 0 &&
			selection.positionals.length === 0 &&
			!selection.all &&
			!selection.default &&
			selection.where.length === 0 &&
			selection.near === undefined &&
			selection.bbox === undefined;
		warnings.push(
			groupOnly
				? {
						code: "cdb/empty-group",
						message: `No CDB entries matched group ${[...groupSet].map((g) => `"${g}"`).join(", ")}.`,
						context: { groups: [...groupSet] },
					}
				: {
						code: "cdb/empty-selection",
						message: "The target selection matched no CDB records.",
						context: {
							groups: [...groupSet],
							all: selection.all,
							default: selection.default,
							where: selection.where.length,
							near: selection.near !== undefined,
							bbox: selection.bbox !== undefined,
							positionals: selection.positionals.length,
						},
					},
		);
		return { targets: [], warnings, empty: true };
	}

	return { targets, warnings, empty: false };
}

/**
 * Expand a quickchr-only selection. No CDB is loaded — a named-live-provider
 * member never touches the registry, the `__default__` ladder, or the selector
 * grammar. Members carry only the machine name (de-duped by exact name, flag
 * order preserved); the live descriptor resolves per member inside the fan-out.
 *
 * Two guards are load-bearing:
 *   - Exclusivity (v1): mixing `--quickchr` with selectors/positionals is a
 *     usage error. The CLI throws first with flag-level wording; this re-assert
 *     protects library/MCP callers that build a {@link TargetSelection} directly.
 *   - `allowAdhoc: false` (the MCP surface) rejects quickchr members entirely:
 *     the CDB is the MCP allowlist, and a live provider must not widen it (#134
 *     non-goal).
 */
function expandQuickchrSelection(
	selection: TargetSelection,
	input: SelectionResolveInput,
	names: readonly string[],
): SelectionExpansion {
	if (!input.allowAdhoc) {
		throw new CentrsError({
			code: "cdb/target-not-registered",
			summary:
				"quickchr targets are not available on this surface; the CDB is the allowlist.",
			remediation:
				"Register the device with `centrs devices add` and select it by identity, or use the CLI for `--quickchr` targets.",
			context: { quickchr: [...names] },
		});
	}
	if (
		selection.positionals.length > 0 ||
		selection.groups.length > 0 ||
		selection.all ||
		selection.default ||
		selection.where.length > 0 ||
		selection.near !== undefined ||
		selection.bbox !== undefined
	) {
		throw new CentrsError({
			code: "usage/conflicting-flags",
			summary:
				"`--quickchr` is exclusive: a command targets quickchr machines or CDB/literal targets, not both.",
			remediation:
				"Drop the positional/selector (or the `--quickchr` flag) so the selection has one target source.",
			context: {
				quickchr: [...names],
				positionals: selection.positionals.length,
				groups: selection.groups.length,
				all: selection.all,
				default: selection.default,
				where: selection.where.length,
			},
		});
	}
	const seen = new Set<string>();
	const targets: SelectionMember[] = [];
	for (const name of names) {
		if (!seen.has(name)) {
			seen.add(name);
			targets.push({ kind: "quickchr", name });
		}
	}
	return { targets, warnings: [], empty: false };
}
