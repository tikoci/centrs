/**
 * `explain` — the offline analysis, composed.
 *
 * Phase 0.5 promoted nine ratified analyzers into `src/explain/` with **no
 * caller**: segment, blocks, coordinates, pathresolve, verbsplit, write,
 * symbols, plus the internal menus/verbs tables. Each answers one lab question
 * and none of them knows the others exist. This module is the composition
 * (#202): one pass over one input producing the result shape
 * `commands/explain/README.md` → *Result shape* specifies, so a caller sequences
 * nothing and every fact carries its provenance.
 *
 * ## The two verdicts are different questions
 *
 *   `data.verdict` (`pass`/`warn`/`fail`) is the maximum DIAGNOSTIC SEVERITY. It
 *   exists to drive `--fail-on` and nothing else.
 *   `structure.statements[].resolution` (`resolved`/`ambiguous`/`unknown`) is
 *   what the CANONICALIZER decided about one statement.
 *
 *   They are deliberately not collapsed: a document can be perfectly well-formed
 *   (`verdict: "pass"`) and still be unreadable offline (`/system/reboot` is
 *   `ambiguous` — a menu and a no-argument command are the same text without a
 *   schema), and a document riddled with defects still returns `ok: true`
 *   because the diagnostics ARE the data.
 *
 * ## What the gate is, and what it is not
 *
 *   `data.canonical` reproduces `canonicalizeExecuteCommand` field for field.
 *   That function is centrs's script-vs-structured EXECUTION gate and widening
 *   it is a product regression (`docs/CONSTITUTION.md`); the richer analysis
 *   sits BESIDE it and never feeds back into it. Two consequences a reader will
 *   otherwise trip on:
 *
 *   - The gate wants the verb IN the path. `/ip/route/add dst-address=…` is
 *     `structured`; the CLI spelling `/ip/route add dst-address=…` is `script`,
 *     because `add` is a bare token with no `=`. `structure.statements[]` reads
 *     BOTH as `/ip/route` + `add`, and that disagreement is not a bug — the gate
 *     is answering "may this be sent as a structured REST call", the analysis is
 *     answering "what did the human write".
 *   - The gate reads a bare `/ip/route` as path `/ip` + verb `route`, while the
 *     analysis reads it as menu navigation (the #207 table confirms it). Again
 *     two different questions over the same bytes.
 *
 * ## Declared gaps (phase 1 offline)
 *
 *   - **Per-statement arguments are read where they are LITERAL** (#202c).
 *     `structure.statements[].command.args` and the ordered `arguments.tokens`
 *     beside it come from `explain/args.ts`, which decides every token of a
 *     statement or refuses the whole list with a reason — a partially-read list
 *     would silently change what a rendered command does. On the frozen corpus
 *     40% of CRUD-verb commands are read; the refusals are overwhelmingly a
 *     value only the device can compute (`[…]`, `$x`, `{…}`). The gate's
 *     `canonical.args` and a read list never contradict each other (measured:
 *     83 corpus statements where both decided, 0 contradictions), though the
 *     analysis may abstain where the gate decided.
 *   - **Transport classification is fail-closed.** `api-candidate` is emitted
 *     only for the nine Q8 shapes runtime-exercised on two CHR versions;
 *     script-shaped input routes to `execute`, and every other resolved command
 *     is `unknown` with a reason. Curl is rendered only when requested.
 *   - **`spans` covers what offline can PROVE**: comment runs and resolved
 *     variable occurrences (Q13 scored 100% precision on resolved bindings, and
 *     abstentions are omitted rather than guessed). The full Q12 vocabulary over
 *     path/verb/argument bytes needs device `highlight` as its oracle and is
 *     phase 2. A subset is not a claim that the vocabulary is closed.
 *   - **Value facts have three axes, and highlight supplies none of them.**
 *     Offline analysis now publishes non-authoritative lexical SHAPE hints. The
 *     hint list may carry several shapes, but it borrows RouterOS's own type
 *     names, so it must never spell one the device contradicts: `2.2` is an
 *     IPv4 shortcut (`2.0.0.2`), not a decimal, because RouterOS numbers are
 *     integers. The type OBSERVED from a live reading and the SCHEMA type have
 *     separate optional homes but no offline producer. Each fact has its own
 *     provenance; no hint validates a value or becomes a diagnostic. The
 *     decision and the probe matrix are #225; `op` is deliberately not a shape
 *     hint — `(> …)` abstains offline AND live, because identical syntax can
 *     be `op` or `array` and only `:typeof`, which live explain never sends,
 *     distinguishes them (#288, #225). This module is deliberately
 *     type-blind, which is why a verdict that looks wrong around a value is a
 *     type-axis question before it is a lexical one.
 *   - **`runtimeAcceptance` is always `"not-proven"`**, offline and live alike.
 *     It is the inspect-vs-runtime gap made machine-readable, not a placeholder.
 *
 * ## This module is the public offline entry — its imports are a contract
 *
 * `@tikoci/centrs/explain` resolves here, and the claim that offline analysis is a
 * LIBRARY capability rests on what this file imports: nothing in the graph below
 * it may open a connection, read CDB, or touch the filesystem, so the module
 * bundles and runs in a browser, a Worker, or an editor host (#312).
 *
 * That is easy to break with one line, and it was: `toYaml` and
 * `canonicalizeExecuteCommand` are pure, but importing them from `retrieve.ts`
 * and `execute.ts` pulled mac-telnet (`node:dgram`), native-api (`node:crypto`)
 * and ssh in behind them. Both now live in `src/core/`. **Before adding an
 * import here, check it is pure** — `bun run explain:browser-consumer` walks the
 * graph and names the offending edge, and
 * `test/unit/explain-browser-entry.test.ts` gates it. A pure helper that lives
 * in a transport-reaching module belongs in `src/core/`, not in an import here.
 */

import type {
	CentrsErrorEnvelope,
	CentrsSuccessEnvelope,
	CommonSettingsMeta,
	EnvelopeMeta,
} from "./core/envelope.ts";
import {
	buildTip,
	type EnvelopeValidationMeta,
	type Tip,
	type Warning,
} from "./core/envelope.ts";
import {
	type CanonicalExecuteCommand,
	canonicalizeExecuteCommand,
	isWriteShaped,
} from "./core/execute-command.ts";
import { toYaml } from "./core/yaml.ts";
import {
	CentrsError,
	formatCentrsErrorText,
	serializeCentrsError,
} from "./errors.ts";
import { argSpans } from "./explain/arg-tokens.ts";
import {
	type ArgumentKind,
	type Argument as ExplainArgument,
	invalidCommandBraceOffsets,
	lexArguments,
	lexArgumentTokens,
	lexValueAnchors,
	type ValueAnchorKind,
} from "./explain/args.ts";
import { scopeBlocks } from "./explain/blocks.ts";
import { braceSpans } from "./explain/brace-tokens.ts";
import { lookupPath } from "./explain/catalog.ts";
import {
	analyzeCoordinates,
	type CoordinateAnalysis,
	runAtByte,
} from "./explain/coordinates.ts";
import {
	type Defect,
	type DefectCode,
	isPositionalFact,
} from "./explain/defects.ts";
import { escapeSpans } from "./explain/escape-tokens.ts";
import { findGroupFaults, type GroupFault } from "./explain/group-faults.ts";
import { isKnownMenuPath } from "./explain/is-known-menu.ts";
import { operatorSpans } from "./explain/operator-tokens.ts";
import { pastedPromptTips } from "./explain/pasted-prompt.ts";
import { type PathTokenCandidate, pathSpans } from "./explain/path-tokens.ts";
import {
	isWholeBracket,
	type Resolution,
	rangeForResolution,
	resolveDocument,
	resolveStatements,
} from "./explain/pathresolve.ts";
import { walkStringEscapes } from "./explain/quoted-string.ts";
import { commentsInStrings } from "./explain/scope-brace.ts";
import {
	documentRange,
	type MaskedRange,
	nestedRange,
	rangeMask,
	segmentStatements,
} from "./explain/segment.ts";
import {
	findMissingSeparators,
	type MissingSeparator,
} from "./explain/separator.ts";
import { findSpacedPairs, type SpacedPair } from "./explain/spaced-args.ts";
import { stringSpans } from "./explain/string-tokens.ts";
import { augmentSymbolOccurrences } from "./explain/symbol-values.ts";
import {
	resolveSymbols,
	type SymbolClass,
	type SymbolRole,
} from "./explain/symbols.ts";
import {
	classifyExplainTransport,
	type ExplainTransport,
} from "./explain/transport.ts";
import { valueSpans } from "./explain/value-tokens.ts";
import {
	type ObservedValueType,
	type SchemaValueType,
	type ValueShape,
	valueShapeHints,
} from "./explain/values.ts";
import {
	type DocumentVerbSplit,
	resolveVerb,
	resolveVerbsFromStatements,
	VERBS,
	type VerbSplit,
} from "./explain/verbsplit.ts";
import {
	containsWriteFromAnalyses,
	type WriteVerdict,
} from "./explain/write.ts";
import {
	type ResolvedSetting,
	resolveStringSetting,
	toCoreSource,
} from "./resolver/settings.ts";

/** A half-open analyzed-byte span, the coordinate contract of `coordinates.ts`. */
export interface ExplainSpanRange {
	start: number;
	end: number;
}

/**
 * One run of the analyzed input mapped back to the original.
 *
 * Identity runs are retained (the spec's requirement) so a consumer needs no
 * second coordinate contract for un-normalized input. A run is coalesced only
 * while the mapping inside it is 1 byte : 1 UTF-16 unit; every non-ASCII code
 * point gets its own entry, because the mapping across a 4-byte/2-unit
 * character is not linear and a coalesced run could not be indexed into.
 */
export interface ExplainPositionMapEntry {
	analyzed: ExplainSpanRange;
	originalUtf16: ExplainSpanRange;
}

export interface ExplainInput {
	/** Length of the analyzed surface, in bytes. Equals the UTF-8 byte length. */
	bytes: number;
	/** True when normalization stood in for at least one non-ASCII byte. */
	normalized: boolean;
	/**
	 * Whether the ANALYZED INPUT was cut short. Always `false` in phase 1: there
	 * is no input size cap yet. It is not the `--full` smart-sizing flag, which
	 * bounds the RESULT.
	 */
	truncated: boolean;
	positionMap: ExplainPositionMapEntry[];
}

/** Maximum diagnostic severity. Drives `--fail-on`; nothing else. */
export type ExplainVerdict = "pass" | "warn" | "fail";

/** The whole-input execute gate, reproduced. */
export interface ExplainCanonical {
	mode: CanonicalExecuteCommand["mode"];
	path: string;
	verb: string;
	/** `CanonicalExecuteCommand.attributes` under the ratified envelope name. */
	args: Record<string, string>;
	queries: string[];
	/** `isWriteShaped(canonical)` — the write-confirmation predicate, verbatim. */
	writeShaped: boolean;
}

/** What the canonicalizer decided about one statement. */
export type ExplainResolution = "resolved" | "ambiguous" | "unknown";

/**
 * A resolved menu. Navigation names a menu and nothing else, so there is no
 * verb — not an absent one.
 */
export interface ExplainMenuReading {
	resolution: "resolved";
	kind: "menu";
	command: { path: string };
	/** Navigation names a menu and nothing else — there is no argument list. */
	arguments?: undefined;
	/** A menu is navigation, not a transportable command. */
	transport?: undefined;
	unresolved?: undefined;
}

/**
 * One argument token, located in DOCUMENT analyzed-byte space.
 *
 * The ordered list is the primary shape and {@link ExplainCommandReading.command}
 * `.args` is the object VIEW derived from it — the phase-0 normal form, which
 * requires order and multiplicity to survive somewhere a consumer can read them.
 */
export interface ExplainArgumentToken {
	kind: ArgumentKind;
	span: ExplainSpanRange;
	/** Attribute name / query word; absent on a positional. */
	name?: string;
	/**
	 * The token's LITERAL value, quotes removed — for an attribute the part after
	 * `=`, for a positional the whole token.
	 *
	 * **Absent means there is no literal value**, whatever the kind: the source
	 * spells a substitution, an expression, or an escape this phase does not
	 * decode. A consumer rendering a runnable command reads this, never `text`,
	 * and treats absence as "not renderable". A query is always absent.
	 */
	value?: string;
	/** Where the value sits, quotes INCLUDED. Absent whenever `value` is. */
	valueSpan?: ExplainSpanRange;
	/** The token verbatim. */
	text: string;
}

/**
 * What the statement-scope lexer decided about one command's arguments.
 *
 * All-or-nothing by construction (`src/explain/args.ts`): the consumer is a REST
 * rendering, and a partially-read argument list changes what the rendered
 * command DOES. `read: false` carries the reason, which the transport basis then
 * quotes rather than reporting a bare `unknown`.
 */
export type ExplainArguments =
	| {
			read: true;
			tokens: ExplainArgumentToken[];
			/** `?`-prefixed query words, in order. */
			queries: string[];
			/** Bare tokens, in order — an id (`*1`), a `where`, a `find` operand. */
			positional: string[];
	  }
	| { read: false; why: string };

/** A resolved command: a path AND the verb that was decided on it. */
export interface ExplainCommandReading {
	resolution: "resolved";
	kind: "command";
	/**
	 * `args` is present exactly when {@link arguments} read: it is that reading's
	 * object view (last occurrence wins), in the ratified sketch's place
	 * (`commands/explain/README.md` → *Result shape*). Absent is not `{}` — a
	 * command with no arguments reads as `{}`.
	 */
	command: { path: string; verb: string; args?: Record<string, string> };
	/**
	 * ABSENT rather than refused where no attempt was made — the same convention
	 * transport follows. Statements always carry it; a `[…]` subcommand does not,
	 * because its inner text has its own coordinate space that phase 1 does not
	 * rebase (see {@link ExplainSubcommand}).
	 */
	arguments?: ExplainArguments;
	/**
	 * Present on document statements after the #202c-2 transport pass. Absent on
	 * subcommands, whose inner argument coordinates phase 1 does not rebase.
	 */
	transport?: ExplainTransport;
	unresolved?: undefined;
}

/** A refusal. It carries its reason and nothing that would read as a reading. */
export interface ExplainRefusal {
	resolution: "ambiguous" | "unknown";
	kind?: undefined;
	command?: undefined;
	/** No command was read, so nothing here is an argument OF one. */
	arguments?: undefined;
	/** No command was read, so no transport can be classified. */
	transport?: undefined;
	/** Why the analyzer refused. */
	unresolved: string;
}

/**
 * What the analyzer read, as a discriminated union.
 *
 * `verbsplit` reports menu navigation as its own `navigation` resolution so
 * that `resolved` keeps meaning "a verb was decided" for its callers; the
 * envelope folds the two into `resolved` + `kind`, which is the ratified
 * vocabulary. The union rather than four independent optionals, because these
 * fields co-vary and the intended consumers (LSP, MCP) narrow on them:
 * `resolution === "resolved"` must yield a `command`, and `kind === "command"`
 * must yield a `verb`, at compile time. Independently optional fields also
 * describe three shapes that cannot occur — a resolved statement with no
 * command, a menu with a verb, a refusal with a command.
 *
 * Every variant declares the other variants' discriminants as `?: undefined`,
 * so `s.kind` and `s.command` stay readable without narrowing first.
 */
export type ExplainReading =
	ExplainMenuReading | ExplainCommandReading | ExplainRefusal;

/** Where a statement is, and how much the analyzer knew when it read it. */
export interface ExplainStatementFacts {
	span: ExplainSpanRange;
	/**
	 * Was the menu context in force BEFORE this statement known? A `false` here
	 * does not invalidate a `resolved` reading — the resolver already degrades
	 * every context-DEPENDENT statement when context is lost, so a statement that
	 * still resolved did not consume it (#192, #197).
	 */
	contextCertain: boolean;
	ev: string;
}

export type ExplainStatement = ExplainStatementFacts &
	ExplainReading & {
		/** Stable within this result: `s0`, `s1`, … in discovery order. */
		id: string;
		/** Owning statement's id; absent at top level. Source containment only. */
		parent?: string;
		/** Index of the innermost published `blocks[]` body containing this statement. */
		block?: number;
	};

/**
 * A `[…]` command substitution, re-constituted against its enclosing menu.
 *
 * Same vocabulary as {@link ExplainStatement}, deliberately: an inner command is
 * a command, and a caller should not have to learn a second shape to read one.
 *
 * That means the verb boundary here is Q6's answer (`resolveVerb` over the
 * bracket's inner text), not Q3's `Resolution.path`. The two are not always the
 * same — Q3's `path` is documented as the greedy leading run, its "best guess",
 * and it reads `[/system/identity/get name]` as the menu
 * `/system/identity/get` where Q6 reads menu `/system/identity` + verb `get`.
 * Q6 is the module that decides verbs (and #211's R9 exists precisely so these
 * two stop contradicting each other), so it is what the envelope presents; Q3's
 * alternative readings survive as {@link candidates}. Where Q3 REFUSED, this
 * refuses too, whatever Q6 says — the fail-closed floor is not up for a second
 * opinion.
 */
export interface ExplainSubcommandFacts extends ExplainStatementFacts {
	/** Id of the statement containing this substitution, including nested brackets. */
	owner: string;
	/** Menu context in force at the bracket, `/` at document root. */
	context: string;
	/** Every path the inner command could resolve to, shortest first. */
	candidates: string[];
	/** Bracket nesting depth; 0 is directly inside a statement. */
	depth: number;
}

export type ExplainSubcommand = ExplainSubcommandFacts & ExplainReading;

/** A `{…}` scope at document level. */
export interface ExplainBlock {
	/** Owning statement's id, when the body belongs to a published statement. */
	owner?: string;
	/** The argument or directive that opened it (`do`, `on-error`, …). */
	name: string;
	/** The BODY's analyzed-byte span, braces excluded. */
	span: ExplainSpanRange;
	ev: string;
}

export interface ExplainStructure {
	/**
	 * `statements.length`, which counts BLOCK-BODY statements too — see
	 * {@link ExplainStructure.statements}. Not the number of top-level statements.
	 */
	statementCount: number;
	/**
	 * Every statement the analyzer read, in discovery order.
	 *
	 * A `do={…}` body's statements are flattened in after their parent (which is
	 * what RouterOS IL does to them), so a body statement's span is CONTAINED by
	 * its parent's rather than following it, and spans may overlap. Filter on an
	 * absent `parent` for the top level; use `id`/`parent` for source ancestry.
	 * Links assert no lexical inheritance, execution order, or shared environment.
	 */
	statements: ExplainStatement[];
	blocks: ExplainBlock[];
	/**
	 * The Q16 tristate. `"unknown"` is a real value, not a missing one: a
	 * write-shaped command outside the small version-stable write table
	 * (`/disk format-drive`) must never report `false`.
	 */
	containsWrite: boolean | "unknown";
	subcommands: ExplainSubcommand[];
	ev: string;
}

/**
 * A classified byte run.
 *
 * The vocabulary is centrs-owned (the ratified decision): consumers depend on
 * it rather than on raw RouterOS `highlight` classes, so cross-version drift in
 * those classes is centrs's problem to absorb. Name-coincident classes keep
 * their spelling; live classes outside this vocabulary remain unclassified
 * here and are preserved in the raw highlight observation.
 */
export type ExplainSpanClass =
	| "comment"
	| "variable-local"
	| "variable-global"
	| "variable-auto"
	| "variable-parameter"
	| "dir"
	| "cmd"
	| "arg"
	| "escaped"
	| "unclassified";

export interface ExplainSpan extends ExplainSpanRange {
	class: ExplainSpanClass;
	ev: string;
}

/**
 * One analyzer's contribution to the token partition.
 *
 * A fill is already-sorted, non-overlapping spans in document (analyzed-byte)
 * space. `buildTokens` takes fills **in order** — fill 0 claims first, fill 1
 * sees only the residual, and so on — so the argument order IS the fill order
 * (#290 design decision 1) and a structural ambiguity (`/` path sep vs `division`)
 * resolves by which analyzer came first rather than by a smarter byte scanner.
 *
 * A fill is typed as `ExplainToken[]` because B2 fills (path, argument, value,
 * then operator) introduce classes outside `ExplainSpanClass`; the proof-only
 * `spans[]` (ExplainSpan[]) remains a subtype and so fits the same slot.
 */
export type TokenFill = readonly ExplainToken[];

/**
 * A token in the total, gapless byte partition (B1).
 *
 * Every byte of the analyzed input belongs to exactly one token — a
 * contiguous, non-overlapping partition of `[0, input.bytes)` — sorted by
 * `start`, with no gaps and `tokens.map(t => slice).join("") === input`.
 * Byte-exact, inheriting the #215/#252 offset discipline. Offsets are on the
 * analyzed text; `input.positionMap` applies when normalized.
 *
 * `class` is the vocabulary #264 B5 settled (see below); it is not an LSP/SCIP
 * legend and does not try to be one. Every byte no analyzer claims becomes
 * `unclassified`, which is a first-class answer, not a placeholder to be
 * avoided.
 *
 * B2 so far: `dir` / `cmd` (resolved path and verb bytes, including valid path
 * slashes), `operator` (26 spellings + 2 aliases, `syntax-meta` is a residual
 * merge, never a source, #255), `arg` / `arg-sep` (argument names and the `=`
 * that binds each one to its value, both located by `args.ts`), and `value`
 * (argument value bytes and leaf array-literal members from
 * `data.values.occurrences`, quotes included, #295).
 *
 * **B5 settled which merges get their own name** (`commands/explain/README.md`
 * -> *The vocabulary, and what earns a class*, where the figures live beside
 * the generated blocks that keep them honest): a class is split only where a
 * consumer holding the whole envelope could not recover the distinction by
 * joining `tokens[]` to another published surface on byte offsets. `arg-sep` is
 * the one split that test forced, because a large minority of the `=` runs the
 * arg fill paints belong to a statement whose strict `arguments` reading
 * refused, so there is no `ExplainArgumentToken.valueSpan` to subtract one
 * from. The per-spelling `operator`, per-shape `value`, and scope-versus-array
 * `brace` merges all stay merged — the bytes, `data.values.occurrences[]`, and
 * `structure.blocks[]` already carry those distinctions.
 */
export type ExplainTokenClass =
	| ExplainSpanClass
	| "dir"
	| "cmd"
	| "operator"
	| "arg"
	/**
	 * The single `=` byte binding one argument name to its value (#264 B5).
	 *
	 * Never a comparison `=`, and the separation is fill order rather than a
	 * byte scan: the `arg` fill offers only the `=` its own located token names,
	 * so a comparison inside a `( )` group falls through to `operator`, and one
	 * inside a `[ … ]` substitution stays `unclassified` where the operator fill
	 * abstains (`src/explain/operator-tokens.ts`).
	 */
	| "arg-sep"
	| "value"
	| "string"
	/**
	 * One valid string-internal escape sequence — the `\` and the bytes it
	 * escapes (#264).
	 *
	 * The one split B5's rule admits that naming the `=` did not make. A valid
	 * escape is recoverable from no other published surface: only INVALID
	 * escapes appear elsewhere, as `bad-string-escape` diagnostics. Both come
	 * from the same walk (`walkStringEscapes`), so a token and a diagnostic
	 * cannot disagree about which bytes are an escape, and past the first
	 * invalid escape the walk stops claiming rather than guess.
	 */
	| "escaped"
	| "brace"
	| "unclassified";

export interface ExplainToken extends ExplainSpanRange {
	/**
	 * The vocabulary #264 B5 settled — see {@link ExplainTokenClass} for what
	 * earns a class and why the remaining merges are deliberate.
	 * `unclassified` means no analyzer claimed this byte.
	 */
	class: ExplainTokenClass;
	ev: string;
}

/** The Q13 class, or `null` where offline analysis must abstain. */
export type ExplainSymbolClass = Exclude<SymbolClass, "undefined"> | null;

export interface ExplainSymbolOccurrence {
	name: string;
	span: ExplainSpanRange;
	class: ExplainSymbolClass;
	role: SymbolRole;
	/** Stable only within this result; empty when no visible binding was decided. */
	bindingIds: string[];
	/** Whether the source used a `$`-sigilled reference spelling. */
	sigil: boolean;
	/** The resolver's reason for an abstention or special reading. */
	note?: string;
	ev: string;
	/**
	 * For a declaration/binding/assignment with a literal RHS in the same
	 * statement, the `ExplainValueOccurrence.id` that spells it. Absent when
	 * the RHS is a variable, substitution, expression, or absent.
	 *
	 * No RHS evaluation (#239 S2): only a directly literal positional value
	 * in the same statement is linked.
	 */
	valueId?: string;
	/**
	 * For a reference, the set of literal `valueId`s that may reach this
	 * program point (flow-sensitive, conservative). Linear code is
	 * last-write-wins (single element); a branch merge is a set; a loop merge
	 * or a non-literal assignment is `unknown`. Branch/loop bodies are scope
	 * blocks; an optional branch unions the pre-block and block-final values,
	 * while an exhaustive `if`/`else` unions the two arm-final values.
	 * `reachingUnknown` true means the set may be incomplete; callers should
	 * treat the shape as `unknown` rather than the listed ids.
	 */
	reachingValueIds?: string[];
	/** True when the reaching set is incomplete or otherwise unknown. */
	reachingUnknown?: boolean;
}

/** Semantic symbol facts; `spans` remains the token/LSP-oriented projection. */
export interface ExplainSymbols {
	occurrences: ExplainSymbolOccurrence[];
}

export interface ExplainValueShapeFact {
	/**
	 * A list because the axis admits overlap; the 7.23.3/7.24rc3-grounded V1
	 * lexicon happens to assign at most one shape per spelling, and abstains
	 * where it has no grounded member (#243) rather than widening a near miss.
	 */
	values: ValueShape[];
	ev: string;
}

/**
 * A type the device's parser visibly converted a bare literal to (#225).
 *
 * Only a conversion is evidence: `:parse` prints a string unquoted, so an
 * unchanged rendering (`123`, `1.1.1.1`, `"2.2"`) proves nothing and the fact
 * is absent. See `src/explain-live-types.ts`.
 */
export interface ExplainValueTypeFact {
	value: ObservedValueType;
	/** The device's own rendering of the literal (`2.2` → `2.0.0.2`). */
	rendered: string;
	ev: string;
}

/**
 * An argument's declared type, normalized from a schema source (#225).
 *
 * `values` are the leaf types the declaration mentions, not alternatives of
 * one value: `gateway` (`Address[%Interface][@VRF]`) lists `ip`, `ip6` and
 * `enum`, because inspect prints the interface names like keywords. `declared` is the source's own top-level term, verbatim,
 * so a consumer can tell a live `/console/inspect` declaration from a CLI
 * Reference `Type` cell by `ev` and still read the original.
 */
export interface ExplainSchemaTypeFact {
	values: SchemaValueType[];
	/** Present only when the declaration spells a repetition; absence is not a claim. */
	list?: true;
	declared: string;
	ev: string;
}

/** The three #225 axes; live producers add the latter two without reshaping. */
export interface ExplainValueFacts {
	shapeHints?: ExplainValueShapeFact;
	observedType?: ExplainValueTypeFact;
	schemaType?: ExplainSchemaTypeFact;
}

export interface ExplainValueOccurrence {
	/** Result-local identity for #239's later flow-sensitive references. */
	id: string;
	/** Literal source bytes, quotes included. */
	span: ExplainSpanRange;
	tokenSpan: ExplainSpanRange;
	/** `element` is one member of an array literal, located inside its container. */
	kind: ValueAnchorKind;
	/** An attribute's name, or an array member's key. */
	name?: string;
	quoted: boolean;
	/**
	 * The `id` of the array literal this value is a member of.
	 *
	 * Present only on `element` rows. Containment is a reference rather than
	 * nesting so the list stays flat and ordered, and so #239 can point a symbol
	 * at one member without re-walking a tree.
	 */
	parent?: string;
	facts: ExplainValueFacts;
}

export interface ExplainValues {
	occurrences: ExplainValueOccurrence[];
}

export type ExplainSeverity = "error" | "warning" | "info";

export interface ExplainDiagnostic {
	/** Slash-namespaced `explain/<source>/<slug>`. */
	code: string;
	severity: ExplainSeverity;
	message: string;
	span: ExplainSpanRange;
	ev: string;
}

/**
 * Where an analysis fact came from.
 *
 * Live probes add version, observation time, input identity and coverage. Their
 * outcome describes acquisition, never runtime acceptance.
 */
export interface ExplainEvidence {
	id: string;
	source: "canonicalizer" | "live-inspect";
	/** The analyzer that produced the facts citing this entry. */
	probe: string;
	/**
	 * `direct` — a deterministic reading of the bytes (the gate, the coordinate
	 * pass). `heuristic` — a ratified offline rule that a live probe could
	 * overturn (path resolution, the verb boundary, the write tristate, symbol
	 * classes). No offline fact is `derived`, which is reserved for a conclusion
	 * drawn from live responses.
	 */
	basis: "direct" | "heuristic" | "derived";
	outcome:
		| "ok"
		| "empty"
		| "timeout"
		| "transport-error"
		| "auth-error"
		| "unsupported"
		| "skipped"
		| "interrupted"
		| "invalid-response";
	/** Live observation provenance; absent on canonicalizer evidence. */
	version?: string;
	observedAt?: string;
	statementIds?: string[];
	path?: string;
	coverage?: ExplainSpanRange;
	inputSha256?: string;
	normalization?: "original-utf8" | "sub-per-non-ascii-byte";
	reason?: string;
	errorCode?: CentrsError["code"];
	/**
	 * The facet a live probe served; an `empty` facet answer is not a warning.
	 * `types` is the value-type probes (#225), which run on every live call.
	 */
	facet?: "schema" | "complete" | "types";
}

/** One `request=syntax` row, verbatim: the device's declared help for one argument. */
export interface ExplainSyntaxRow {
	symbol: string;
	/** RouterOS `symbol-type` (`definition`, `explanation`, …). */
	kind: string;
	text: string;
	/** RouterOS `nested` depth. */
	depth: number;
}

/** A menu or verb under a described menu, with counts when it was expanded. */
export interface ExplainSchemaChild {
	name: string;
	verbs?: number;
	menus?: number;
	arguments?: number;
	ev?: string;
}

export interface ExplainSchemaArgument {
	name: string;
	/** Argument-level `syntax` rows, present when within the probe budget. */
	syntax?: ExplainSyntaxRow[];
	ev?: string;
}

/**
 * `--schema`: what the device declares at one path (#492). `child` decides
 * the node; a menu lists verbs and submenus, a command its arguments, `print`
 * also its `.proplist`. Declared facts only — never print rows or state.
 */
export interface ExplainSchema {
	/** The `child` probe on the described path. */
	ev: string;
	path: string;
	statementId?: string;
	node: "menu" | "command" | "argument" | "unknown";
	verbs?: ExplainSchemaChild[];
	menus?: ExplainSchemaChild[];
	arguments?: ExplainSchemaArgument[];
	/** Output-field names a `print` can show; not print rows. */
	proplist?: {
		ev: string;
		source: "print-proplist" | "get-value-name";
		names: string[];
	};
	/** Argument node only: its `syntax` rows. */
	syntax?: ExplainSyntaxRow[];
	/** Full sizes as the device reported them, before any list was cut. */
	counts: {
		verbs?: number;
		menus?: number;
		arguments?: number;
		proplist?: number;
	};
	/** A list was cut or children were left unexpanded. */
	truncated: boolean;
	/** Narrower inputs that expand what this result left out. */
	next: string[];
	reason?: string;
}

export interface ExplainCompletionCandidate {
	text: string;
	/** `variable`: a name in a `where` clause, which RouterOS scopes as a variable. */
	kind: "menu" | "verb" | "argument" | "variable" | "value";
	/** `exact` when the typed prefix already spells the whole candidate. */
	match: "partial" | "exact";
	/** The input-completion probe that offered it. */
	ev: string;
}

/**
 * `--complete`: what may follow at the cursor (#492). Every candidate is an
 * observation: the device's input completion, cited by `ev`. It is never a
 * closed set, and a value may reflect configuration state (interface names).
 * Declared facts (`child`, argument `syntax`) live in {@link ExplainSchema}.
 */
export interface ExplainCompletion {
	/** Analyzed byte offset; equals the device's UTF-8 byte offset. */
	cursor: number;
	/** The cursor in the original document: 0-based line, UTF-16 character. */
	at: { line: number; character: number };
	statementId?: string;
	context: "path" | "argument-name" | "variable" | "value" | "unsupported";
	/** Bytes a chosen candidate replaces; `end` is the cursor. */
	replace: ExplainSpanRange;
	prefix: string;
	/** The command at the cursor, when known (argument-name and value contexts). */
	path?: string;
	/** Value context: the argument (or `where` property) whose value is being completed. */
	argument?: string;
	/** Exact argument name: whether the device offers `=` at the cursor. */
	takesValue?: boolean;
	candidates: ExplainCompletionCandidate[];
	/** Argument value context: argument-level `syntax` rows (type information). */
	syntax?: ExplainSyntaxRow[];
	count: number;
	truncated: boolean;
	reason?: string;
}

export interface ExplainLiveData {
	environment?: {
		ev: string;
		version: string;
		architecture?: string;
		board?: string;
	};
	/** Exact parse output; absent when empty, skipped or unavailable. */
	parse?: {
		ev: string;
		output: string;
		rejected: boolean;
		position?: { line: number; column: number };
	};
	/** Raw device classes, retained separately from the centrs span vocabulary. */
	highlight?: { ev: string; classes: string[] };
	arguments: {
		ev: string;
		path: string;
		statementIds: string[];
		names: string[];
	}[];
}

export interface ExplainData {
	input: ExplainInput;
	verdict: ExplainVerdict;
	canonical: ExplainCanonical;
	structure: ExplainStructure;
	symbols: ExplainSymbols;
	values: ExplainValues;
	spans: ExplainSpan[];
	/** Read-only device observations, present only on live calls. */
	live?: ExplainLiveData;
	/** Live `--schema` only. */
	schema?: ExplainSchema;
	/** Live `--complete` only. */
	completion?: ExplainCompletion;
	/**
	 * Total, gapless token partition of `[0, input.bytes)`.
	 *
	 * Present only when `--tokens` is requested, matching the `--complete` /
	 * `--schema` / `--curl` facet pattern. Every byte belongs to exactly one
	 * token, sorted by `start`, with no gaps and no overlaps:
	 * `tokens.map(t => input.slice(t.start, t.end)).join("") === input`.
	 * `class` is the vocabulary #264 B5 settled ({@link ExplainTokenClass});
	 * every byte no analyzer claims is `unclassified`.
	 */
	tokens?: ExplainToken[];
	diagnostics: ExplainDiagnostic[];
	evidence: ExplainEvidence[];
	/**
	 * Always `"not-proven"`. `/console/inspect` accepts forms the runtime
	 * rejects, so no amount of offline or probe evidence proves acceptance.
	 */
	runtimeAcceptance: "not-proven";
}

export interface ExplainOperationMeta {
	command: "explain";
	/** Whether a target was consulted for read-only evidence. */
	mode: "offline" | "live";
	statementCount: number;
	verdict: ExplainVerdict;
}

export type ExplainEnvelope = CentrsSuccessEnvelope<
	ExplainData,
	ExplainOperationMeta
>;

/**
 * Stable evidence ids, one per analysis PASS.
 *
 * A pass is the finest distinction that is REAL offline: every fact a pass
 * produces has the same provenance, and a per-fact id would imply a granularity
 * the analyzers do not have. But it has to be the pass that actually produced
 * the fact — `statements` and `subcommands` are separate entries because they
 * come from different walks, and a defect is tagged where it is RAISED (below),
 * not with whichever analyzer happens to be merged first.
 */
const EV = {
	canonical: "e0",
	coordinates: "e1",
	segment: "e2",
	blocks: "e3",
	statements: "e4",
	subcommands: "e5",
	write: "e6",
	symbols: "e7",
	transport: "e8",
	values: "e9",
	operators: "e10",
	args: "e11",
	paths: "e12",
	strings: "e13",
	braces: "e14",
	separators: "e15",
	escapes: "e16",
	spaced: "e17",
	groups: "e18",
} as const;

type EvidenceKey = keyof typeof EV;

const EVIDENCE: Record<EvidenceKey, ExplainEvidence> = {
	canonical: {
		id: EV.canonical,
		source: "canonicalizer",
		probe: "canonicalizeExecuteCommand",
		basis: "direct",
		outcome: "ok",
	},
	coordinates: {
		id: EV.coordinates,
		source: "canonicalizer",
		probe: "analyzeCoordinates",
		basis: "direct",
		outcome: "ok",
	},
	segment: {
		id: EV.segment,
		source: "canonicalizer",
		probe: "segmentStatements",
		basis: "direct",
		outcome: "ok",
	},
	blocks: {
		id: EV.blocks,
		source: "canonicalizer",
		probe: "scopeBlocks",
		basis: "direct",
		outcome: "ok",
	},
	statements: {
		id: EV.statements,
		source: "canonicalizer",
		probe: "resolveVerbs",
		basis: "heuristic",
		outcome: "ok",
	},
	subcommands: {
		id: EV.subcommands,
		source: "canonicalizer",
		probe: "resolveDocument + resolveVerb",
		basis: "heuristic",
		outcome: "ok",
	},
	write: {
		id: EV.write,
		source: "canonicalizer",
		probe: "containsWrite",
		basis: "heuristic",
		outcome: "ok",
	},
	symbols: {
		id: EV.symbols,
		source: "canonicalizer",
		probe: "resolveSymbols",
		basis: "heuristic",
		outcome: "ok",
	},
	transport: {
		id: EV.transport,
		source: "canonicalizer",
		probe: "classifyExplainTransport",
		basis: "heuristic",
		outcome: "ok",
	},
	values: {
		id: EV.values,
		source: "canonicalizer",
		probe: "valueShapeHints",
		basis: "heuristic",
		outcome: "ok",
	},
	operators: {
		id: EV.operators,
		source: "canonicalizer",
		probe: "operatorSpans",
		basis: "heuristic",
		outcome: "ok",
	},
	/**
	 * `heuristic`, not `direct`, even though the span arithmetic is exact.
	 *
	 * `basis` describes the FACT, not the arithmetic. The fact here is "these
	 * bytes are an argument name and its `=`", and it rests on `argsAt` — the
	 * verb boundary, which `EV.statements` already records as `heuristic` and
	 * which this type's own doc names as the example of a rule a live probe
	 * could overturn. A misread boundary shifts every token this fill emits.
	 * `operatorSpans` sits at `heuristic` on identical grounds: deterministic
	 * byte arithmetic over a grounded table, downstream of an offline rule.
	 */
	args: {
		id: EV.args,
		source: "canonicalizer",
		probe: "argSpans",
		basis: "heuristic",
		outcome: "ok",
	},
	paths: {
		id: EV.paths,
		source: "canonicalizer",
		probe: "pathSpans",
		basis: "heuristic",
		outcome: "ok",
	},
	strings: {
		id: EV.strings,
		source: "canonicalizer",
		probe: "stringSpans",
		basis: "heuristic",
		outcome: "ok",
	},
	/**
	 * `heuristic`, and #252 is the reason rather than caution: the accepted
	 * escape set is a ratified offline rule that a live probe CAN overturn, and
	 * once did. The manual's "Constant Escape Sequences" table turned out to be
	 * a lower bound — the CHR byte sweep found `\?` missing from it — so the
	 * set pinned in `src/explain/quoted-string.ts` is the best current reading
	 * of a device's answer, not a deterministic reading of the input bytes.
	 * A future RouterOS could accept one more.
	 *
	 * Cited by the `escaped` tokens AND by `bad-string-escape`: one walk, one
	 * evidence entry. That defect used to cite `resolveSymbols`, which never
	 * produced it — `symbols.ts` raises the different `bad-escape` code.
	 */
	escapes: {
		id: EV.escapes,
		source: "canonicalizer",
		probe: "walkStringEscapes",
		basis: "heuristic",
		outcome: "ok",
	},
	braces: {
		id: EV.braces,
		source: "canonicalizer",
		probe: "braceSpans",
		basis: "heuristic",
		outcome: "ok",
	},
	/**
	 * `heuristic`: the run is decided from the frozen verb vocabulary and the
	 * shipped structure table, both of which a live probe could overturn on a
	 * menu the table does not list. The rejection it reports is device-grounded
	 * (`src/explain/separator.ts`); which byte runs are that shape is not.
	 */
	separators: {
		id: EV.separators,
		source: "canonicalizer",
		probe: "findMissingSeparators",
		basis: "heuristic",
		outcome: "ok",
	},
	/**
	 * `heuristic`: which adjacent operands could be the spaced spelling is read
	 * from the token shapes alone. That the device pairs them, and marks the gap
	 * `syntax-obsolete`, is grounded (`src/explain/spaced-args.ts`); which pairs
	 * it pairs is per-command schema.
	 */
	spaced: {
		id: EV.spaced,
		source: "canonicalizer",
		probe: "findSpacedPairs",
		basis: "heuristic",
		outcome: "ok",
	},
	/**
	 * `heuristic`: every rejection it reports is a `:parse` answer
	 * (`src/explain/group-faults.ts`), but which group is an array, an
	 * expression or a query, and which token a property's parser would read
	 * instead, rests on the brace-role and `where` readings a live probe could
	 * overturn.
	 */
	groups: {
		id: EV.groups,
		source: "canonicalizer",
		probe: "findGroupFaults",
		basis: "heuristic",
		outcome: "ok",
	},
};

/** Diagnostic rendering for each defect class. */
const DEFECT_DIAGNOSTICS: Record<
	DefectCode,
	{ severity: ExplainSeverity; message: (d: Defect) => string }
> = {
	unclosed: {
		severity: "error",
		message: (d) => `unclosed \`${d.detail ?? "delimiter"}\` — never closed`,
	},
	"unbalanced-close": {
		severity: "error",
		message: (d) => `stray \`${d.detail ?? "close"}\` closes nothing`,
	},
	"unterminated-string": {
		severity: "error",
		message: () => "unterminated string — no closing quote",
	},
	"bad-escape": {
		severity: "error",
		message: () =>
			"invalid escape: a backslash in code is valid only before whitespace",
	},
	"bad-string-escape": {
		severity: "error",
		message: () =>
			'invalid escape in string: unknown escape, truncated hex, or lowercase hex digit — use \\n \\r \\t \\" \\\\ \\$ \\_ \\? \\a \\b \\f \\v, \\XX with uppercase hex, or \\ before whitespace to continue the line',
	},
	// #506. The device's answer for every follower but a name, `"`, `(` and
	// `[` (`src/explain/quoted-string.ts`); the span is the `$` and that byte.
	"bad-string-variable": {
		severity: "error",
		message: () =>
			`\`$\` in a string must start a variable name (\`$v\`, \`$"v"\`), \`$(…)\` or \`$[…]\`, and RouterOS rejects it (\`syntax error\`) — write \`\\$\` for a literal dollar`,
	},
	"bad-sigil": {
		severity: "error",
		message: () => "invalid sigil: the run must be zero or one character",
	},
	"invalid-hash": {
		severity: "error",
		message: () =>
			"unquoted `#` is a syntax error here — quote it where a value is accepted, or move it to statement-leading position to start a comment",
	},
	// #355. Not a quote-balance rule: `name='abc'` and `:put 'abc'` are rejected
	// too. `'` simply is not a RouterOS token, so the remedy is the double quote,
	// never a matching apostrophe.
	"invalid-apostrophe": {
		severity: "error",
		message: () =>
			'`\'` is not a RouterOS token — only `"` opens a string; use `"` here, or put the apostrophe inside a `"`-string',
	},
	// centrs's own resource bound, not a RouterOS rule. The input may be entirely
	// legal; what is reported is that the analyzer stopped descending, so the
	// honest severity is a warning about incomplete analysis.
	"over-depth": {
		severity: "warning",
		message: () => "nesting past the analyzer's depth bound — not descended",
	},
	// Positional facts. `isPositionalFact` exists so these can never be given
	// error severity: `name="router-🚀"` is a legal command and non-ASCII occurs
	// in ~12% of the phase-0 corpus.
	bom: {
		severity: "info",
		message: () => "byte-order mark",
	},
	"non-ascii": {
		severity: "info",
		message: () => "non-ASCII bytes, normalized one-for-one for analysis",
	},
};

/**
 * Keep only the EARLIEST `invalid-apostrophe`, document-wide (#355).
 *
 * The rule suppresses repeats within one scan, but a nested scope body is a
 * SEPARATE scan — `segmentScopeBody` is called per block and its defects are
 * rebased in — so `:put 'a'; :if (true) do={ :put 'b' }` produced one from each.
 * The device reports one error and stops, so a second occurrence is not an
 * independent finding no matter which scope it sits in, and the contract is
 * stated document-wide.
 *
 * Collapsing HERE rather than threading a flag through the walkers is the point:
 * `segmentStatements` and `segmentScopeBody` stay pure per call, which is what
 * lets a body be segmented on its own. The other classes are deliberately
 * untouched — two `unclosed` delimiters ARE two findings.
 */
function collapseToFirstApostrophe(
	defects: readonly AttributedDefect[],
): AttributedDefect[] {
	let seen = false;
	const out: AttributedDefect[] = [];
	for (const entry of [...defects].sort(
		(a, b) => a.defect.start - b.defect.start,
	)) {
		if (entry.defect.code === "invalid-apostrophe") {
			if (seen) continue;
			seen = true;
		}
		out.push(entry);
	}
	return out;
}

/** A defect plus the analysis pass that raised it. */
interface AttributedDefect {
	defect: Defect;
	ev: string;
}

/**
 * De-duplicate the analyzers' defect lists, keeping each region's FIRST
 * attribution.
 *
 * `mergeDefects` answers "which regions are defective"; this also answers "who
 * said so", which the evidence table needs and cannot recover afterwards — once
 * the lists are concatenated a `bad-sigil` is indistinguishable from an
 * `unclosed`, and guessing by class is wrong for the three classes two analyzers
 * both raise.
 *
 * FIRST wins rather than "all who saw it", because a fact carries ONE `ev`. The
 * order is the argument order, and the coordinate pass is not in it at all: its
 * two classes are raised inside `segmentStatements`' result, so they are
 * re-tagged here by class — they are readings of the input as received, not of
 * any structural walk.
 *
 * Identity matches `mergeDefects`: the whole region plus `detail`, never the
 * code alone, so two `over-depth` events at different offsets stay two defects.
 */
function attributeDefects(
	sources: readonly (readonly [string, readonly Defect[]])[],
): AttributedDefect[] {
	const seen = new Map<string, AttributedDefect>();
	for (const [ev, list] of sources)
		for (const defect of list) {
			const key = JSON.stringify([
				defect.code,
				defect.start,
				defect.end,
				defect.detail,
			]);
			if (seen.has(key)) continue;
			seen.set(key, {
				defect,
				ev: isPositionalFact(defect.code) ? EV.coordinates : ev,
			});
		}
	return [...seen.values()].sort(
		(a, b) =>
			a.defect.start - b.defect.start ||
			a.defect.end - b.defect.end ||
			a.defect.code.localeCompare(b.defect.code),
	);
}

/** Build `input.positionMap`: coalesced identity runs, one entry per non-ASCII code point. */
function positionMap(a: CoordinateAnalysis): ExplainPositionMapEntry[] {
	// An all-ASCII input coalesces to the single identity run the loop below
	// would build, so say it rather than walk one object per character (#322).
	if (a.ascii)
		return a.original.length === 0
			? []
			: [
					{
						analyzed: { start: 0, end: a.original.length },
						originalUtf16: { start: 0, end: a.original.length },
					},
				];
	const out: ExplainPositionMapEntry[] = [];
	let run: ExplainPositionMapEntry | null = null;
	for (const r of a.runs) {
		const identity = r.ascii;
		if (
			identity &&
			run !== null &&
			run.analyzed.end === r.byteStart &&
			run.originalUtf16.end === r.utf16Start
		) {
			run.analyzed.end = r.byteStart + r.byteLen;
			run.originalUtf16.end = r.utf16Start + r.utf16Len;
			continue;
		}
		run = {
			analyzed: { start: r.byteStart, end: r.byteStart + r.byteLen },
			originalUtf16: { start: r.utf16Start, end: r.utf16Start + r.utf16Len },
		};
		out.push(run);
		if (!identity) run = null;
	}
	return out;
}

const SPAN_CLASS_OF_SYMBOL: Record<string, ExplainSpanClass> = {
	local: "variable-local",
	global: "variable-global",
	auto: "variable-auto",
	parameter: "variable-parameter",
};

/**
 * Complement of claimed spans within `[0, len)` — the residual runs a fill
 * sees.
 *
 * Factored out of `buildTokens` so every fill can compute it and so tests can
 * assert it directly. `claimed` need not be sorted; the result is sorted and
 * coalesced with no gaps or overlaps relative to the claimed set.
 */
export function residualRanges(
	len: number,
	claimed: readonly ExplainSpanRange[],
): { start: number; end: number }[] {
	if (len === 0) return [];
	const sorted = [...claimed].sort(
		(a, b) => a.start - b.start || a.end - b.end,
	);
	let cursor = 0;
	const out: { start: number; end: number }[] = [];
	for (const r of sorted) {
		if (cursor < r.start) out.push({ start: cursor, end: r.start });
		cursor = Math.max(cursor, r.end);
	}
	if (cursor < len) out.push({ start: cursor, end: len });
	return out;
}

/**
 * Build the total, gapless token partition (B1).
 *
 * Every byte of `[0, bytes)` belongs to exactly one token: `spans` are
 * placed sorted, no gaps become `unclassified`, and the result is sorted by
 * `start` with no overlaps and `join(slice) === input`. See
 * {@link ExplainTokenClass} for what `class` may be and why.
 *
 * B2: `buildTokens` now takes an **ordered list of fills**. Fill 0 claims
 * first, fill 1 sees only the residual of fill 0, and so on — the argument
 * order IS the fill order (#290 design decision 1). An overlap across fills is
 * a hard throw (structural impossibility is achieved by callers offering only
 * residual; the throw is the safety net). For backward compatibility a single
 * fill may be passed as a flat span array.
 */
export function buildTokens(
	analyzed: string,
	spansOrFills: readonly ExplainSpan[] | readonly TokenFill[],
): ExplainToken[] {
	const len = analyzed.length;
	// Normalize the overload: a flat span array is one fill.
	let fills: readonly TokenFill[];
	if (spansOrFills.length === 0) {
		fills = [];
	} else {
		const first = spansOrFills[0] as unknown as Record<string, unknown>;
		const isFlatSpan =
			first !== null &&
			typeof first === "object" &&
			"class" in first &&
			"ev" in first &&
			"start" in first;
		fills = isFlatSpan
			? ([spansOrFills] as unknown as readonly TokenFill[])
			: (spansOrFills as readonly TokenFill[]);
	}
	// Validate each fill internally (non-integer, bounds, overlap within fill).
	for (const fill of fills) {
		const sorted = [...fill].sort((a, b) => a.start - b.start || a.end - b.end);
		let prev = 0;
		for (const s of sorted) {
			if (!Number.isInteger(s.start) || !Number.isInteger(s.end))
				throw new Error(
					`buildTokens: non-integer span [${s.start},${s.end}) for length ${len}`,
				);
			if (s.start < 0 || s.end <= s.start || s.end > len)
				throw new Error(
					`buildTokens: span out of bounds [${s.start},${s.end}) for length ${len}`,
				);
			if (s.start < prev)
				throw new Error(
					`buildTokens: overlapping spans at [${s.start},${s.end})`,
				);
			prev = Math.max(prev, s.end);
		}
	}
	const flat: ExplainToken[] = fills.flatMap((fill) => [...fill]);
	const sorted = [...flat].sort((a, b) => a.start - b.start || a.end - b.end);
	// Cross-fill overlap is also a hard throw — callers achieve impossibility by
	// offering only residual; this is the safety net.
	let prev = 0;
	for (const s of sorted) {
		if (s.start < prev)
			throw new Error(
				`buildTokens: overlapping spans at [${s.start},${s.end})`,
			);
		prev = Math.max(prev, s.end);
	}
	if (len === 0) return [];
	const out: ExplainToken[] = [];
	let cursor = 0;
	for (const s of sorted) {
		if (cursor < s.start) {
			out.push({
				start: cursor,
				end: s.start,
				class: "unclassified",
				// The pass that produced an UNCLAIMED byte is the one that produced
				// the analyzed surface it sits on — `analyzeCoordinates`, not the
				// execute canonicalizer. A B2 fill replaces this with the pass that
				// claimed the byte.
				ev: EV.coordinates,
			});
		}
		out.push({ start: s.start, end: s.end, class: s.class, ev: s.ev });
		cursor = s.end;
	}
	if (cursor < len) {
		out.push({
			start: cursor,
			end: len,
			class: "unclassified",
			ev: EV.coordinates, // see above
		});
	}
	return out;
}

/** Source order, with the most severe finding first at the same byte. */
export function compareExplainDiagnostics(
	a: ExplainDiagnostic,
	b: ExplainDiagnostic,
): number {
	return (
		a.span.start - b.span.start ||
		severityRank(b.severity) - severityRank(a.severity)
	);
}

function severityRank(s: ExplainSeverity): number {
	return s === "error" ? 2 : s === "warning" ? 1 : 0;
}

export function verdictOf(
	diagnostics: readonly ExplainDiagnostic[],
): ExplainVerdict {
	let worst = 0;
	for (const d of diagnostics)
		worst = Math.max(worst, severityRank(d.severity));
	return worst === 2 ? "fail" : worst === 1 ? "warn" : "pass";
}

/**
 * Extensible analysis options.
 *
 * ONE additive bag, which is why the previous no-options signature could be
 * widened without a second shape: phase 2 puts `target` and the live facets
 * here, and `curl` stays orthogonal to both — it asks for a rendering of a
 * result, not for more evidence. A caller can still tell an honored option from
 * an ignored one, because every field here changes the result.
 */
export interface ExplainCommandOptions {
	/** Include a ready-to-edit REST curl on API-candidate statements. */
	curl?: boolean;
	/**
	 * Emit the total, gapless token partition behind `data.tokens[]`.
	 *
	 * Mirrors `--complete` / `--schema` / `--curl`: an opt-in facet whose
	 * presence changes the result. See {@link ExplainTokenClass} for the
	 * vocabulary `class` draws on (#264 B5).
	 */
	tokens?: boolean;
}

/**
 * Analyze one RouterOS input offline. Never throws, never contacts a device.
 *
 * Curl rendering is an opt-in presentation concern. It adds a shell-safe view
 * of an already-classified request and does not alter canonical analysis.
 */
export function explainCommand(
	input: string,
	options: ExplainCommandOptions = {},
): ExplainData {
	const coordinates = analyzeCoordinates(input);
	// The ANALYZED text is what arguments are lexed from: it is pure ASCII with
	// one byte standing in for every non-ASCII one, so an index into it IS a
	// document byte offset. Decoding it once here keeps `statementOf` and the
	// string-escape walk from re-deriving the same string.
	const analyzed = coordinates.ascii
		? input
		: new TextDecoder().decode(coordinates.analyzed);
	// The whole document as a masked range, in `analyzed` coordinates, derived
	// ONCE.
	//
	// Four passes below read the same statement — the strict argument reading,
	// the tolerant token stream, the brace diagnostic and the value anchors —
	// and each masked that statement's text for itself. A statement's text
	// carries its whole nested `do={…}` subtree, so on a 60 KiB document nested
	// 64 deep those four passes masked 15.8 MB between them. A statement's mask
	// is this mask restricted to its span (see `segment.ts` → `MaskedRange`), and
	// `analyzed` is ASCII by construction, so the offsets need no coordinate test.
	const analyzedRange = documentRange(analyzed, coordinates.ascii);
	const segmented = segmentStatements(input);
	if (segmented.discardFrom !== undefined)
		return withDiscardedTail(
			explainCommand(
				input.slice(
					0,
					runAtByte(coordinates, segmented.discardFrom).utf16Start,
				),
				options,
			),
			coordinates,
			segmented.discardFrom,
		);
	const statementAnalysis = resolveStatements(input);
	const sourceRange = coordinates.ascii ? analyzedRange : undefined;
	const verbs = resolveVerbsFromStatements(statementAnalysis, sourceRange);
	const brackets = resolveDocument(input);
	const write = containsWriteFromAnalyses(
		statementAnalysis,
		brackets,
		sourceRange,
	);
	const symbols = resolveSymbols(input);

	// ONE escape walk, read twice (#264): its invalid half is a
	// `bad-string-escape` diagnostic and its valid half is the `escaped` token
	// fill further down. Walking separately for each would let the diagnostics
	// and the token stream disagree about which bytes are an escape.
	//
	// A string's own substitution code has comments too, and a quote in one is
	// no string (#695); the segmenter's list has only the document's.
	//
	// The third argument only decides whether the valid spans are RETAINED, not
	// whether they are validated, so gating it on the token facet cannot change
	// a diagnostic — it just stops a caller who never asked for `data.tokens`
	// from paying for a span object per escape.
	const nestedComments = commentsInStrings(analyzed);
	const stringEscapes = walkStringEscapes(
		analyzed,
		nestedComments.length === 0
			? segmented.comments
			: [...segmented.comments, ...nestedComments].sort(
					(a, b) => a.start - b.start,
				),
		options.tokens === true,
	);

	// Every analyzer re-derives the document's defects from its own walk, so a
	// defect two analyzers both see must be reported once — and tagged with the
	// analyzer that RAISED it, not with whichever list was merged first. The
	// classes do not partition: `unclosed`/`unbalanced-close`/`unterminated-string`
	// come from the segmenter AND the symbol scan, while `bad-escape`/`bad-sigil`
	// are the symbol scan alone (they are lexical rules, hence `heuristic`, where
	// the segmenter's delimiter stack is a `direct` reading). Attributing all of
	// them to the segmenter said "direct/segmentStatements" about a fact the
	// segmenter cannot produce.
	//
	// `bad-string-escape` is the same mistake one module over, and #264 is what
	// made it fixable: it cited `resolveSymbols`, which never produced it —
	// `symbols.ts` raises the DIFFERENT `bad-escape` code. Until the escape walk
	// had an evidence entry of its own there was nothing truer to cite; now
	// there is, and the token and the diagnostic cite the same one.
	const defects = collapseToFirstApostrophe(
		attributeDefects([
			[EV.segment, segmented.defects],
			[EV.statements, verbs.defects],
			[EV.subcommands, brackets.defects],
			[EV.write, write.defects],
			[EV.symbols, symbols.defects],
			[EV.escapes, stringEscapes.defects],
		]),
	);

	// From the SPLITS, not from the segmentation. The resolver flattens `do={…}`
	// bodies in after their parent, so its list is longer than the top-level
	// segments and pairing the two by index attaches the wrong span to every statement after
	// the first block. Each split carries its own document-space span.
	//
	// A bracketed command that cannot be placed warns like its statement form
	// (#572). A bracket with no command in it — a `[$f]` call, a `[(…)]`
	// expression, a pasted prompt — gets no command warning. Device evidence
	// covers only `[$f]` in a selector (fixture rows `trailing-selector*`, which
	// pass). A pasted prompt is still rejected by the device; its syntax
	// diagnostic comes from elsewhere, not from this bracket.
	const bracketReadings = brackets.resolutions.map((r) => ({
		read: !bracketHasNoCommand(r),
		subcommand: subcommandOf(r),
	}));
	const subcommands = bracketReadings.map(({ subcommand }) => subcommand);
	const bracketDiagnostics = bracketReadings.flatMap(({ read, subcommand }) =>
		read ? abstentionDiagnostics(subcommand) : [],
	);
	// Statements that are nothing but one warned bracket, by source identity:
	// display spans widen on a non-ASCII line (#693), so they cannot tell
	// `( "é" . [bad] )` from `[bad]`.
	const wholeBracketStatements = statementsThatAreOneBracket(
		verbs.splits,
		brackets.resolutions.filter((_, index) => {
			const reading = bracketReadings[index];
			return (
				reading?.read === true &&
				abstentionDiagnostics(reading.subcommand).length > 0
			);
		}),
	);
	const readStatements: ExplainStatement[] = verbs.splits.map((split, index) =>
		statementOf(
			split,
			analyzed,
			analyzedRange,
			index,
			statementAnalysis.statements[index]?.ownership?.parent,
		),
	);
	const canonical = canonicalizeExecuteCommand(input);
	// The skip-tolerant token stream every TOKEN-LEVEL rule reads (#316), one
	// list per split. It is not `statement.arguments`: that reading stays
	// all-or-nothing because its consumer renders a runnable request, and a token
	// carrying `undecided` has no value to render. These two never disagree about
	// where a token starts or ends — `args.ts` owns the one boundary walk.
	const argumentTokens = readStatements.map((statement, index) => {
		const split = verbs.splits[index];
		return split === undefined || statement.kind !== "command"
			? []
			: argumentTokensOf(split, analyzed, analyzedRange);
	});
	// #311: the second command-shaped run is found on the statement's OWN
	// argument tokens, then the reading is degraded — in that order, because the
	// tokens are the evidence for the diagnostic and the refusal both. Transport
	// runs after, so it classifies the degraded reading rather than a list the
	// device never accepted.
	const separators = readStatements.map((statement, index) =>
		statement.resolution === "resolved"
			? findMissingSeparators(argumentTokens[index] ?? [])
			: [],
	);
	// #350: the same order for the space-for-`=` spelling. Root directives are
	// excluded because their operands are positional by grammar
	// (`src/explain/spaced-args.ts`).
	const spaced = readStatements.map((statement, index) =>
		statement.resolution === "resolved" &&
		statement.kind === "command" &&
		statement.command.path !== "/"
			? findSpacedPairs(argumentTokens[index] ?? [])
			: [],
	);
	const gated = enforceGateParity(readStatements, canonical);
	const statements = gated.map((statement, index) => {
		const runs = separators[index] ?? [];
		const pairs = spaced[index] ?? [];
		const separated = withoutSeparatedArguments(statement, runs);
		const unpaired = withoutSpacedArguments(separated, pairs);
		return withStatementTransport(
			unpaired,
			verbs.splits[index]?.text ?? "",
			options,
			runs.length === 0 ? undefined : rejectedBySeparator(runs),
			// Only a reading this step withdrew. One the lexer already refused
			// (`source {…}`, `[find]`) keeps the `execute` line it had.
			unpaired === separated ? undefined : unpairedBySpacing(pairs),
		);
	});

	const braceDiagnostics = invalidCommandBraceDiagnostics(
		verbs.splits,
		analyzed,
		analyzedRange,
	);
	const diagnostics: ExplainDiagnostic[] = [
		...defects.map(({ defect: d, ev }) => {
			const render = DEFECT_DIAGNOSTICS[d.code];
			return {
				code: `explain/canonicalizer/${d.code}`,
				severity: render.severity,
				message: render.message(d),
				span: { start: d.start, end: d.end },
				ev,
			};
		}),
		...braceDiagnostics,
		...groupFaultDiagnostics(
			findGroupFaults(
				analyzed,
				analyzedRange.masked,
				defects.find(({ defect }) => defect.code === "bom")?.defect.end,
			),
			braceDiagnostics,
		),
		...separators.flatMap((runs) => runs.map(missingSeparatorDiagnostic)),
		...spaced.flatMap((pairs) =>
			pairs.filter((pair) => pair.valueShaped).map(spacedArgumentDiagnostic),
		),
		...statements.flatMap((s, index) =>
			diagnosticsForStatement(s).filter(
				(d) => !(wholeBracketStatements.has(index) && restatesBracket(d)),
			),
		),
		...bracketDiagnostics,
	].sort(compareExplainDiagnostics);

	const valueFacts = valuesOf(
		verbs.splits,
		analyzed,
		analyzedRange,
		separators,
	);
	const spans: ExplainSpan[] = [
		...segmented.comments.map((c) => ({
			start: c.start,
			end: c.end,
			class: "comment" as const,
			ev: EV.segment,
		})),
		...symbols.occurrences.flatMap((o) => {
			const cls = o.cls === null ? undefined : SPAN_CLASS_OF_SYMBOL[o.cls];
			// An abstention (`cls: null`) and the device-only `undefined` class are
			// omitted rather than rendered as a guess.
			return cls === undefined
				? []
				: [{ start: o.start, end: o.end, class: cls, ev: EV.symbols }];
		}),
	].sort((a, b) => a.start - b.start || a.end - b.end);
	const symbolFacts: ExplainSymbols = {
		occurrences: augmentSymbolOccurrences(
			analyzed,
			symbols.occurrences,
			valueFacts.occurrences,
			verbs.splits,
		),
	};

	const blocks: ExplainBlock[] = scopeBlocks(input).map((b) => ({
		name: b.name,
		span: { start: b.start, end: b.start + b.body.length },
		ev: EV.blocks,
	}));
	// Link the existing outer-block inventory in UTF-16 source coordinates.
	// Q4's traversal supplies parentage even when Unicode widened descendant spans.
	const sourceOffset = (byte: number): number =>
		coordinates.ascii
			? byte
			: byte === coordinates.analyzed.length
				? input.length
				: runAtByte(coordinates, byte).utf16Start;
	const roots = statements.filter(
		(statement) => statement.parent === undefined,
	);
	let rootAt = 0;
	const blockIndexes = new Map<number, number>();
	for (const [index, block] of blocks.entries()) {
		blockIndexes.set(block.span.start, index);
		while (
			roots[rootAt] !== undefined &&
			sourceOffset((roots[rootAt] as ExplainStatement).span.end) <
				block.span.start
		)
			rootAt++;
		const owner = roots[rootAt];
		if (
			owner !== undefined &&
			sourceOffset(owner.span.start) <= block.span.start &&
			sourceOffset(owner.span.end) >= block.span.end
		)
			block.owner = owner.id;
	}
	for (const [index, statement] of statements.entries()) {
		const ownership = statementAnalysis.statements[index]?.ownership;
		if (ownership === undefined) continue;
		const parent = statements[ownership.parent] as ExplainStatement;
		const block =
			parent.block ??
			(parent.parent === undefined
				? blockIndexes.get(
						sourceOffset(parent.span.start) + ownership.bodyStart,
					)
				: undefined);
		if (block !== undefined) statement.block = block;
	}
	// Publish analyzed-byte spans only after ownership has used source offsets.
	// Shallow blocks are disjoint and ordered, so one forward walk maps both
	// boundaries without scanning or encoding a source prefix for every body.
	if (!coordinates.ascii) {
		let runAt = 0;
		const byteOffset = (offset: number): number => {
			while ((coordinates.runs[runAt]?.utf16Start ?? Infinity) < offset)
				runAt++;
			return coordinates.runs[runAt]?.byteStart ?? coordinates.analyzed.length;
		};
		for (const block of blocks)
			block.span = {
				start: byteOffset(block.span.start),
				end: byteOffset(block.span.end),
			};
	}
	const structure: ExplainStructure = {
		statementCount: statements.length,
		statements,
		blocks,
		containsWrite: renderWriteVerdict(write.verdict),
		subcommands,
		// `containsWrite` is the fact `structure` itself asserts; the statements
		// and subcommands beside it carry their own.
		ev: EV.write,
	};

	// B2/B3 fill order — the argument order IS the order (#290 design decision 1).
	// `spans` (proof-only: comment + variables) claims first; path, argument,
	// escape, value, then string/brace, then operator fills each see only the
	// residual left before them. Structural ambiguity (`/` path vs division, `=` arg sep
	// vs comparison) therefore resolves by the analyzer that already proved
	// ownership, not by a wider byte scanner. The operator scanner keeps its
	// conservative guards for bytes no earlier fill can decide.
	//
	// Gate the scan on `options.tokens` — no residual work when the caller
	// did not ask for `data.tokens`. Future fills belong inside this branch.
	let tokens: ExplainToken[] | undefined;
	if (options.tokens === true) {
		const residual0 = residualRanges(analyzed.length, spans);
		const pathCandidates: PathTokenCandidate[] = [
			...verbs.splits.map((split) => ({
				text: split.text,
				span: split.span,
				split,
				ev: EV.paths,
			})),
			...brackets.resolutions.flatMap((resolution) => {
				if (resolution.unresolved !== undefined || resolution.path === null)
					return [];
				const command = resolution.inner.slice(
					resolution.command.start,
					resolution.command.end,
				);
				return [
					{
						text: command,
						// `commandSpan`, never `span ± 1`: `span` covers `[…]` for a bare
						// substitution but `$[…]` for an interpolated one, so the
						// arithmetic was one byte early inside a string and `pathSpans`
						// dropped every such candidate on its text check — leaving a
						// resolved command to the string fill (#325).
						span: resolution.commandSpan,
						split: resolveVerb(
							command,
							resolution.context,
							rangeForResolution(resolution) ?? documentRange(command),
						),
						ev: EV.paths,
					},
				];
			}),
		];
		const pathSpansList = pathSpans(analyzed, residual0, pathCandidates);
		const residual1 = residualRanges(analyzed.length, [
			...spans,
			...pathSpansList,
		]);
		// Every WITHDRAWN reading contributes nothing, exactly as before #316: a
		// second command-shaped run (`withoutSeparatedArguments`) and a gate-parity
		// disagreement (`enforceGateParity`) both mean centrs cannot say which
		// bytes are this command's arguments, and painting `name=` runs inside one
		// would be that claim in lexical clothing. Everything else now paints from
		// the tolerant stream, so `gateway=$g` gets its name and `=` claimed where
		// the strict reading left the whole statement `unclassified`.
		const argCandidates = gated.flatMap((statement, index) =>
			(separators[index]?.length ?? 0) > 0 ||
			(readStatements[index]?.arguments?.read === true &&
				statement.arguments?.read !== true)
				? []
				: (argumentTokens[index] ?? []),
		);
		const argSpansList = argSpans(analyzed, residual1, argCandidates);
		const residual2 = residualRanges(analyzed.length, [
			...spans,
			...pathSpansList,
			...argSpansList,
		]);
		// An escape is interior to a quoted run, so it claims BEFORE the two
		// fills that would otherwise swallow it whole (#264) — it takes the
		// residual `value` used to see, and `value` and `string` then fragment
		// around what it claimed.
		const escapeSpansList = escapeSpans(
			analyzed,
			residual2,
			stringEscapes.escapes,
		);
		const residual3 = residualRanges(analyzed.length, [
			...spans,
			...pathSpansList,
			...argSpansList,
			...escapeSpansList,
		]);
		const valueSpansList = valueSpans(
			analyzed,
			residual3,
			valueFacts.occurrences,
		);
		const residual4 = residualRanges(analyzed.length, [
			...spans,
			...pathSpansList,
			...argSpansList,
			...escapeSpansList,
			...valueSpansList,
		]);
		const stringSpansList = stringSpans(analyzed, residual4);
		const residual5 = residualRanges(analyzed.length, [
			...spans,
			...pathSpansList,
			...argSpansList,
			...escapeSpansList,
			...valueSpansList,
			...stringSpansList,
		]);
		const braceSpansList = braceSpans(analyzed, residual5);
		const residual6 = residualRanges(analyzed.length, [
			...spans,
			...pathSpansList,
			...argSpansList,
			...escapeSpansList,
			...valueSpansList,
			...stringSpansList,
			...braceSpansList,
		]);
		const opSpans = operatorSpans(analyzed, residual6);
		const fills: TokenFill[] = [
			spans,
			pathSpansList,
			argSpansList,
			escapeSpansList,
			valueSpansList,
			stringSpansList,
			braceSpansList,
			opSpans,
		];
		tokens = buildTokens(analyzed, fills);
	}

	return {
		input: {
			bytes: coordinates.analyzed.length,
			normalized: !coordinates.ascii,
			truncated: false,
			positionMap: positionMap(coordinates),
		},
		verdict: verdictOf(diagnostics),
		canonical: {
			mode: canonical.mode,
			path: canonical.path,
			verb: canonical.verb,
			args: canonical.attributes,
			queries: canonical.queries,
			writeShaped: isWriteShaped(canonical),
		},
		structure,
		symbols: symbolFacts,
		values: valueFacts,
		spans,
		...(tokens === undefined ? {} : { tokens }),
		diagnostics,
		evidence: citedEvidence(
			structure,
			diagnostics,
			spans,
			symbolFacts,
			valueFacts,
			tokens,
		),
		runtimeAcceptance: "not-proven",
	};
}

/** The code the execute gate refuses although it is a warning (#504). */
export const DISCARDED_CLOSE_CODE = "explain/canonicalizer/discarded-close";

/**
 * The reading of a script RouterOS stops reading early (#504).
 *
 * A `}` or `]` that closes nothing at the top level ends the program on the
 * device: it accepts the script and silently discards that byte and everything
 * after it (`segment.ts` → `discardFrom`). So `read` is the analysis of the
 * prefix the device runs. What is added back is the whole input's coordinate
 * facts, the tail's one `unclassified` token, and a `warning` that spans the
 * discarded bytes. It is a warning because nothing was rejected; it is refused
 * by the execute gate all the same, because running a script that is not the
 * one the operator wrote is what validation exists to stop.
 */
function withDiscardedTail(
	read: ExplainData,
	coordinates: CoordinateAnalysis,
	from: number,
): ExplainData {
	const bytes = coordinates.analyzed.length;
	const close = String.fromCharCode(coordinates.analyzed[from] as number);
	const diagnostics = [
		...read.diagnostics,
		{
			code: DISCARDED_CLOSE_CODE,
			severity: "warning" as const,
			message: `stray \`${close}\` closes nothing: RouterOS accepts the script but stops reading here, silently discarding the \`${close}\` and everything after it — remove it, or add the opener it was meant to close`,
			span: { start: from, end: bytes },
			ev: EV.segment,
		},
	];
	let tokens = read.tokens;
	if (tokens !== undefined) {
		const last = tokens.at(-1);
		tokens =
			last?.class === "unclassified" && last.end === from
				? [...tokens.slice(0, -1), { ...last, end: bytes }]
				: [
						...tokens,
						{
							start: from,
							end: bytes,
							class: "unclassified",
							ev: EV.coordinates,
						},
					];
	}
	return {
		...read,
		input: {
			bytes,
			normalized: !coordinates.ascii,
			truncated: false,
			positionMap: positionMap(coordinates),
		},
		verdict: verdictOf(diagnostics),
		...(tokens === undefined ? {} : { tokens }),
		diagnostics,
		evidence: citedEvidence(
			read.structure,
			diagnostics,
			read.spans,
			read.symbols,
			read.values,
			tokens,
		),
	};
}

/** Attach transport only after the gate-parity guard has had the final word. */
function withStatementTransport(
	statement: ExplainStatement,
	source: string,
	options: ExplainCommandOptions,
	rejected?: string,
	unpaired?: string,
): ExplainStatement {
	if (statement.kind !== "command" || statement.arguments === undefined)
		return statement;
	return {
		...statement,
		transport: classifyExplainTransport(
			{
				command: statement.command,
				arguments: statement.arguments,
				source,
				...(rejected === undefined ? {} : { rejected }),
				...(unpaired === undefined ? {} : { unpaired }),
			},
			{ renderCurl: options.curl, evidenceId: EV.transport },
		),
	};
}

/**
 * One statement, in the envelope's vocabulary.
 *
 * The fold that happens here: `verbsplit` reports menu navigation as its own
 * `navigation` resolution, because for ITS callers `resolved` has to keep
 * meaning "a verb was decided". The envelope's ratified vocabulary is
 * `resolved` + `kind`, and the mapping is total — `navigation` → menu,
 * `resolved` → command, and the two refusals carry no kind at all.
 *
 * The span comes from the split itself, because the resolver FLATTENS block
 * bodies into its statement list — a body statement's span is contained by its
 * parent's rather than following it, and the list is longer than the top-level
 * segmentation. That is why `statements[]` may overlap, and why the count is not
 * the number of top-level statements.
 */
function statementOf(
	split: DocumentVerbSplit,
	analyzed: string,
	analyzedRange: MaskedRange,
	index: number,
	parent?: number,
): ExplainStatement {
	const reading = readingOf(split);
	return {
		id: `s${index}`,
		...(parent === undefined ? {} : { parent: `s${parent}` }),
		span: { start: split.span.start, end: split.span.end },
		...(reading.kind === "command"
			? withArguments(reading, split, analyzed, analyzedRange)
			: reading),
		contextCertain: split.contextCertain,
		ev: EV.statements,
	};
}

/**
 * Attach the statement's argument reading, rebased into document space.
 *
 * The **span check** is the load-bearing line. `argsAt` indexes the statement's
 * OWN text, and the document offsets come from `span` — so the two are only
 * compatible when `span` really is where that text sits. It is not always:
 * `pathresolve.ts`'s `Loc` widens a nested body statement's span to the
 * enclosing statement when interior offsets cannot be mapped, and a non-ASCII
 * statement's original text is shorter than its analyzed byte range. Both would
 * lex the wrong bytes and report confident arguments for them, which is the one
 * failure a fail-closed lexer must not have. Comparing the analyzed slice with
 * the resolver's own text catches both at once and costs one string compare.
 */
function withArguments(
	reading: ExplainCommandReading,
	split: DocumentVerbSplit,
	analyzed: string,
	analyzedRange: MaskedRange,
): ExplainCommandReading {
	const read = argumentsOf(split, analyzed, analyzedRange);
	return {
		...reading,
		command:
			read.args === undefined
				? reading.command
				: { ...reading.command, args: read.args },
		arguments: read.arguments,
	};
}

/**
 * The statement's argument reading, plus the object view that goes on
 * `command.args`.
 *
 * The two travel together because the LEXER owns the object view: it builds a
 * last-wins map while it walks the tokens, and recomputing that here from the
 * rebased tokens would be a second implementation of one rule — free to diverge
 * from the lexer's, and so from `canonicalizeExecuteCommand`'s, which is the
 * duplicate-name agreement this module's header asserts. Raised in review of
 * #202c-1.
 */
function argumentsOf(
	split: DocumentVerbSplit,
	analyzed: string,
	analyzedRange: MaskedRange,
): { arguments: ExplainArguments; args?: Record<string, string> } {
	if (split.argsAt === null)
		return {
			arguments: {
				read: false,
				why: "the verb is not the last token of the leading path run, so what follows the run is not this command's argument list",
			},
		};
	const { start, end } = split.span;
	const text = analyzed.slice(start, end);
	if (text !== split.text)
		return {
			arguments: {
				read: false,
				why: "this statement's bytes are not addressable: its text was normalized (non-ASCII), or its span was widened to the enclosing statement",
			},
		};
	const lexed = lexArguments(
		text,
		split.argsAt,
		nestedRange(analyzedRange, start, end),
	);
	if (!lexed.read) return { arguments: lexed };
	return {
		args: lexed.args,
		arguments: {
			read: true,
			tokens: lexed.tokens.map((token) => ({
				...token,
				span: { start: start + token.span.start, end: start + token.span.end },
				...(token.valueSpan === undefined
					? {}
					: {
							valueSpan: {
								start: start + token.valueSpan.start,
								end: start + token.valueSpan.end,
							},
						}),
			})),
			queries: lexed.queries,
			positional: lexed.positional,
		},
	};
}

/**
 * The statement's skip-tolerant argument token stream, rebased into document
 * space (#316).
 *
 * Same two guards as {@link argumentsOf}, for the same reason: `argsAt` indexes
 * the statement's own text, so offsets are only rebased when the analyzed
 * slice really is that text. What differs is only the reading — the tokens come
 * back with the undecodable ones located rather than the whole list discarded.
 * A statement that is not addressable, or has no verb, yields no tokens at all, which is the
 * same silence the strict reading gives it.
 */
function argumentTokensOf(
	split: DocumentVerbSplit,
	analyzed: string,
	analyzedRange: MaskedRange,
): ExplainArgument[] {
	if (split.argsAt === null) return [];
	const { start, end } = split.span;
	const text = analyzed.slice(start, end);
	if (text !== split.text) return [];
	return lexArgumentTokens(
		text,
		split.argsAt,
		nestedRange(analyzedRange, start, end),
	).tokens.map((token) => ({
		...token,
		span: { start: start + token.span.start, end: start + token.span.end },
		...(token.valueSpan === undefined
			? {}
			: {
					valueSpan: {
						start: start + token.valueSpan.start,
						end: start + token.valueSpan.end,
					},
				}),
	}));
}

/**
 * A second command-shaped run, said out loud (#311).
 *
 * `error`, not `warning`: the abstention vocabulary is for input with several
 * valid schema-free readings, and this one has none — RouterOS answers every
 * probed spelling of this shape with `bad parameter <token>` or
 * `expected end of command` (`src/explain/separator.ts`). What the message may
 * claim is bounded by the same head-dependence: it says the bytes READ as a
 * second command, which is centrs's own heuristic reading, and that RouterOS
 * rejects the statement, which is the grounded part. It does not say which byte
 * the device will name, because that is per-menu schema — on a head whose value
 * slot takes a bare positional the path is absorbed into it and the VERB is
 * refused instead (`:put /ip/route print` → `/putmessage=/ip/route` plus
 * `bad parameter print`, CHR 7.24.2). The span is the whole second run so an
 * editor can highlight what has to move; `insertAt` is where the separator
 * goes, which is that span's start.
 */
function missingSeparatorDiagnostic(run: MissingSeparator): ExplainDiagnostic {
	return {
		code: "explain/canonicalizer/missing-statement-separator",
		severity: "error",
		message: `missing statement separator: \`${run.path}\` is a menu path and \`${run.verb}\` a command verb, so this reads as a second command with no separator before it, and RouterOS rejects the statement (\`bad parameter\` or \`expected end of command\`, on a token that depends on the head's own argument names) — insert \`;\` or a newline before \`${run.path}\``,
		span: { start: run.span.start, end: run.span.end },
		ev: EV.separators,
	};
}

/**
 * Withdraw an argument reading the second run contradicts (#311).
 *
 * Same move `enforceGateParity` makes, for the same reason: the argument list is
 * all-or-nothing because a partially-read one changes what the rendered command
 * means. Reporting `gateway=` as an attribute of `/ip/address add` is the false
 * confident reading #311 names, and the device says the withdrawal is right
 * rather than merely cautious — `/ip/address add interface=ether1 /ip/route add
 * placeholder` lowers to `address=placeholder;;interface=ether1` on CHR 7.24.2, a phantom
 * attribute the source never wrote, because the second run's words can
 * abbreviate the HEAD's argument names. Which head arguments exist is schema,
 * so offline cannot predict when that happens and must not publish either
 * reading.
 *
 * The statement itself stays `resolved`: `/ip/address add` really is the head,
 * the device highlight agrees, and the source is one invalid statement rather
 * than two fabricated valid ones.
 */
function withoutSeparatedArguments(
	statement: ExplainStatement,
	runs: readonly MissingSeparator[],
): ExplainStatement {
	if (runs.length === 0 || statement.kind !== "command") return statement;
	if (statement.arguments?.read !== true) return statement;
	const { args: _dropped, ...command } = statement.command;
	return {
		...statement,
		command,
		arguments: { read: false, why: rejectedBySeparator(runs) },
	};
}

/** The one sentence both the withdrawn argument list and transport refuse on. */
function rejectedBySeparator(runs: readonly MissingSeparator[]): string {
	const first = runs[0];
	return `a second command-shaped run (\`${first?.path} ${first?.verb}\`) sits in this operand stream with no \`;\` or newline before it, so this is not one accepted statement`;
}

/**
 * Withdraw an argument reading that may be the spaced spelling (#350).
 *
 * `read: true` with `args: {}` and the operands as positionals is an
 * affirmative claim that the list was read and names no argument, and the
 * device contradicts it: `comment "something" regexp 1.1` is
 * `comment=something;regexp=1.1`. Which adjacent words pair is per-command
 * schema, so neither reading is published. The statement stays `resolved`;
 * only the argument list is withdrawn, as #311 does.
 */
function withoutSpacedArguments(
	statement: ExplainStatement,
	pairs: readonly SpacedPair[],
): ExplainStatement {
	if (pairs.length === 0 || statement.kind !== "command") return statement;
	if (statement.arguments?.read !== true) return statement;
	const { args: _dropped, ...command } = statement.command;
	return {
		...statement,
		command,
		arguments: { read: false, why: unpairedBySpacing(pairs) },
	};
}

/** The one sentence both the withdrawn argument list and transport give. */
function unpairedBySpacing(pairs: readonly SpacedPair[]): string {
	const first = pairs[0];
	return `\`${first?.name} ${first?.value}\` may be an argument and its value with the \`=\` left out, which RouterOS accepts; offline has no per-command argument list to tell an argument name from a positional operand or a value-less flag`;
}

/**
 * The spaced spelling, said out loud where the value proves it is not a flag.
 *
 * `warning`, not `error`: RouterOS accepts the form, but its own highlighter
 * marks the gap `syntax-obsolete`, which is RouterOS calling the spelling
 * deprecated. "Possible" because the name is unconfirmed offline;
 * `/system/script add zzznotanarg "beep"` is the same shape and the device
 * rejects it. A live `request=child` probe (#491) confirms the name.
 */
function spacedArgumentDiagnostic(pair: SpacedPair): ExplainDiagnostic {
	return {
		code: "explain/canonicalizer/possible-spaced-argument",
		severity: "warning",
		message: `possible obsolete spelling: \`${pair.name} ${pair.value}\` reads as \`${pair.name}=${pair.value}\` if \`${pair.name}\` is an argument of this command — RouterOS accepts a space for the \`=\` but marks it obsolete; write \`${pair.name}=${pair.value}\``,
		span: { start: pair.span.start, end: pair.span.end },
		ev: EV.spaced,
	};
}

const INVALID_COMMAND_BRACE =
	"brace arrays are not valid in command arguments — use a parenthesized comma list such as `(1,2)`, or a bare comma list where the argument schema accepts one";

/**
 * A `name={` with a script-like body that is not a proven script slot (#525).
 *
 * `warning`, not `error`: `down={ :beep }` lowers to `down-script=` on CHR
 * 7.24.5 and 7.23.8, while `comment={ :beep }` is a `syntax error` there, and
 * telling them apart needs the command's argument list, which is schema. The
 * brace is read as a body; the device decides the slot.
 */
function possibleScriptBodyMessage(name: string): string {
	return `possible script-body abbreviation: \`${name}=\` with a \`{…}\` body may be a script-valued argument or abbreviate one; offline has no per-command argument list to confirm the slot, so the brace is read as a script body — device validation decides`;
}

/**
 * The group faults as diagnostics (#505, #509, #511, #512).
 *
 * All `error`: each is a `:parse` rejection on CHR 7.24.5 and 7.23.8. An
 * empty `{}` that `invalidCommandBraceDiagnostics` already rejects as a brace
 * array in a command argument is one defect, so it is reported once, as that.
 * The span is the token the fault is about (the operator, the separator, the
 * `@`, or the whole empty group); the device's column is the byte after an
 * empty group or a dangling operator.
 */
function groupFaultDiagnostics(
	faults: readonly GroupFault[],
	braces: readonly ExplainDiagnostic[],
): ExplainDiagnostic[] {
	const braceAt = new Set(braces.map((d) => d.span.start));
	return faults
		.filter(
			(f) =>
				!(
					f.code === "empty-group" &&
					f.detail === "{" &&
					braceAt.has(f.start)
				) &&
				!(
					(f.code === "named-value-brace" || f.code === "glued-token") &&
					braceAt.has(f.start)
				),
		)
		.map((f) => ({
			code:
				f.code === "named-value-brace"
					? "explain/canonicalizer/invalid-command-brace"
					: `explain/canonicalizer/${f.code}`,
			severity: "error",
			message: groupFaultMessage(f),
			span: { start: f.start, end: f.end },
			ev: f.code === "named-value-brace" ? EV.values : EV.groups,
		}));
}

function groupFaultMessage(f: GroupFault): string {
	switch (f.code) {
		case "empty-group":
			return f.detail === "("
				? "empty expression: `()` has nothing to evaluate, and RouterOS rejects it (`syntax error`)"
				: "empty array: RouterOS rejects a `{}` that is the whole value of a statement or an argument (`syntax error`); a nested `{}` (`{1;{}}`) or one in parentheses (`({})`) parses";
		case "misplaced-separator":
			if (f.group === "{")
				return "`;` with no array element before it on its line: RouterOS rejects it (`syntax error`) — a `;` must follow an element, and a newline already separates elements";
			return f.detail === ";"
				? "`;` inside `( … )`: an expression cannot hold a statement separator, and RouterOS rejects it (`syntax error`)"
				: "a newline inside `( … )` ends the statement in the middle of the expression, and RouterOS rejects it (`syntax error`) — join the lines, or end the line with `\\` to continue it";
		case "missing-operand":
			return `operator \`${f.detail}\` is missing an operand, and RouterOS rejects it (\`syntax error\`) — only \`-\`, \`!\`, \`>\`, \`~\` and \`any\` take a single operand after them; every other operator needs one on each side`;
		case "invalid-at-sign":
			return "unquoted `@` is a syntax error in a command word, an array or an expression — RouterOS accepts it only inside an argument value (`comment=a@b`); quote it, and drop a pasted console prompt such as `[admin@MikroTik] >`";
		case "named-value-brace":
			return INVALID_COMMAND_BRACE;
		case "glued-token":
			return 'nothing may follow a closed string, `$name` or group in the same token, and a bare word may not run into a `"`, `$` or bracket: RouterOS rejects it (`expected end of command`) — put a space between the two arguments, or join them inside an expression such as `("a" . $v)`';
		case "invalid-variable":
			return '`$` must be followed by a variable name (letters and digits) or `"name"`, and RouterOS rejects it here (`syntax error`) — quote a literal dollar (`"\\$"`)';
		case "invalid-name":
			return 'a variable name is letters and digits only, and RouterOS rejects any other byte in it (`expected end of command`) — quote the name (`:local "a_b"`) to use other characters';
		case "unquoted-non-ascii":
		case "unquoted-reserved-byte":
			return unquotedByteMessage(f);
	}
}

/**
 * The unquoted-byte faults (#358, #371). The remedy follows the site: a value
 * can be quoted, an argument name must be corrected, and a path, command or
 * `$name` must lose the byte (a variable name may be quoted, `$"café"`).
 */
function unquotedByteMessage(f: GroupFault): string {
	const what =
		f.code === "unquoted-non-ascii"
			? "a non-ASCII character outside a string"
			: f.detail === "="
				? "a second `=` in a bare argument"
				: `an unquoted \`${f.detail}\``;
	if (f.site === "argument-name")
		return `${what} in an argument name: RouterOS rejects the name at its first byte (\`expected end of command\`) — correct the argument name; no RouterOS argument name holds this byte`;
	if (f.site === "head-word")
		return `${what} in a path or command word: RouterOS rejects it (\`expected command name\` or \`expected end of command\`) — remove or retype the byte (a \`?\` is the console's help key, and a pasted non-breaking space or curly quote only looks like ASCII); a variable name may be quoted (\`$"café"\`)`;
	if (f.code === "unquoted-non-ascii")
		return `${what}: RouterOS reads only ASCII in a bare word, name or value, and rejects it (\`expected end of command\`) — quote it (\`name="café"\`, \`$"café"\`), or retype a pasted non-breaking space, curly quote or ellipsis`;
	return f.detail === "="
		? `${what} value: RouterOS rejects it (\`expected end of command\`) — quote the value (\`comment="a=b"\`), as a base64 key ending in \`=\` needs`
		: `${what} is never part of a bare word, and RouterOS rejects it (\`expected end of command\`) — quote the value (\`url="http://x/a?b"\`)`;
}

function invalidCommandBraceDiagnostics(
	splits: readonly DocumentVerbSplit[],
	analyzed: string,
	analyzedRange: MaskedRange,
): ExplainDiagnostic[] {
	const out: ExplainDiagnostic[] = [];
	for (const split of splits) {
		if (split.resolution !== "resolved" || split.argsAt === null) continue;
		const { start, end } = split.span;
		const text = analyzed.slice(start, end);
		if (text !== split.text) continue;
		// The segmenter flattens a relative submenu block only where the source
		// alone names the menu (#351, `menuBlockPath`): not after a navigation
		// statement (`/ip⏎address { … }`), and not for an abbreviated or
		// digit-led menu word. Those still reach here as one split. Do not
		// reinterpret a known submenu's leading `{` as an argument value, but
		// retain diagnostics for rejected braces later in the same split.
		// Require evidence that the brace actually opens a menu container, so
		// `/ip/route/print {1;2}` and `/ip { firewall/filter/print {1;2} }` still
		// diagnose the `{1;2}` array.
		//
		// A verb the vocabulary or the catalog names is no menu, so its leading
		// brace is a positional operand: `/system/script add { :beep }` and
		// `/system/reboot { :beep }` are rejected on CHR 7.24.5 (#496).
		const argsText = text.slice(split.argsAt);
		const leadingBraceAt = argsText.search(/\S/);
		const verbIsCommand =
			VERBS.has(split.verb) ||
			lookupPath([...split.path.split("/").filter(Boolean), split.verb])
				?.kind === "command";
		let menuBraceAt: number | null = null;
		if (
			!verbIsCommand &&
			leadingBraceAt >= 0 &&
			argsText[leadingBraceAt] === "{" &&
			split.candidates.some((candidate) =>
				isKnownMenuPath(candidate.split("/").filter(Boolean)),
			)
		) {
			const braceAt = split.argsAt + leadingBraceAt;
			const structural = rangeMask(nestedRange(analyzedRange, start, end));
			const trimmed = structural.slice(braceAt + 1).trimStart();
			if (trimmed.length === 0 || trimmed[0] === "}") {
				menuBraceAt = braceAt;
			} else if (trimmed[0] === ":" || trimmed[0] === "/") {
				// A menu block body is a statement list, and a statement may be a
				// scripting directive or an ABSOLUTE command — neither of which the
				// enclosing menu can vouch for, and neither of which any array literal
				// can start with. `/interface { ethernet { :put x } }` is the shape of
				// corpus script `forum/amm0/topic-184067-routeros-lsp-for-better-syntax-checking-command-completion-in-editors-like-vscod/post-0014-snippet-02.rsc`,
				// accepted on 7.21.5/7.23.5/7.24.2/7.25beta3 as
				// `(evl /interface/ethernet/ (evl /putmessage=…))` — #348.
				menuBraceAt = braceAt;
			} else {
				const match = /^([A-Za-z][A-Za-z0-9._-]*)/.exec(trimmed);
				if (match) {
					const firstWord = match[1] as string;
					// A menu block's body may open with a SUBMENU (`/ip { firewall …`)
					// or with a COMMAND of the menu itself (`/ip { address { print } }`,
					// whose inner brace is a body over `/ip/address`) — #348. Requiring
					// a submenu rejected the second shape, and the device accepts it:
					// `:parse` lowers it to `(evl (evl (evl /ip/address/print)))` on
					// 7.21.5 and 7.24.2, and `/interface { ethernet { print } }` the same
					// way, while `/ip { zzznotamenu { print } }` is rejected there.
					//
					// The command half asks the FROZEN verb vocabulary and the catalog,
					// never a per-menu schema: `VERBS` is the thirteen CRUD verbs that
					// exist at essentially every configuration menu (`verbs.ts`), and
					// `lookupPath` names the menu-specific commands. The catalog carries
					// no `/ip/address/print` row and never will — that is decision 3, not
					// a gap to fill. An array literal opens with a digit or a quote and
					// never reaches this identifier branch at all, so `{1;2}` is still
					// diagnosed.
					const isMenuContainer = split.candidates.some((candidate) => {
						const segments = candidate.split("/").filter(Boolean);
						if (!isKnownMenuPath(segments)) return false;
						return (
							isKnownMenuPath([...segments, firstWord]) ||
							VERBS.has(firstWord) ||
							lookupPath([...segments, firstWord])?.kind === "command"
						);
					});
					if (isMenuContainer) menuBraceAt = braceAt;
				}
			}
		}
		for (const finding of invalidCommandBraceOffsets(
			text,
			split.argsAt,
			split.path === "/" ? split.verb : undefined,
			nestedRange(analyzedRange, start, end),
		)) {
			if (finding.at === menuBraceAt) continue;
			if (finding.ambiguous) {
				out.push({
					code: "explain/canonicalizer/possible-script-body-abbreviation",
					severity: "warning",
					message: possibleScriptBodyMessage(finding.name ?? "name"),
					span: { start: start + finding.at, end: start + finding.at + 1 },
					ev: EV.values,
				});
				continue;
			}
			out.push({
				code: "explain/canonicalizer/invalid-command-brace",
				severity: "error",
				message: INVALID_COMMAND_BRACE,
				span: { start: start + finding.at, end: start + finding.at + 1 },
				ev: EV.values,
			});
		}
	}
	return out;
}

/**
 * Compose safely located literals into the three-axis #225 value surface.
 *
 * `separators` is indexed by split, and its first run is a CUT (#311): from that
 * byte on, the operand stream belongs to a second command the device never let
 * start, so no value there can be attributed. On the two probed rows the device
 * itself draws the line in the same place — `/ip/address add interface=ether1
 * /ip/route add gateway=…` is read with `gateway` as the VALUE of `address=`
 * (never as an attribute name), while the head's own `interface=ether1` survives
 * into the IL, and `/system/note set note=hello /ip/route add …` likewise keeps
 * `note=hello`. So the cut withdraws what the run contradicts and keeps what it
 * does not.
 *
 * Not "every value in a degraded statement": `values` is deliberately an axis of
 * its own rather than a projection of `arguments`, and the value census pins a
 * large retained population in statements whose strict REST reading abstains
 * (`commands/explain/README.md`, generated block). Widening this to the whole
 * statement would contradict that measured contract.
 */
function valuesOf(
	splits: readonly DocumentVerbSplit[],
	analyzed: string,
	analyzedRange: MaskedRange,
	separators: readonly (readonly MissingSeparator[])[],
): ExplainValues {
	const occurrences: ExplainValueOccurrence[] = [];
	for (const [splitIndex, split] of splits.entries()) {
		if (split.resolution !== "resolved" || split.argsAt === null) continue;
		const cut = separators[splitIndex]?.[0]?.insertAt;
		const { start, end } = split.span;
		const text = analyzed.slice(start, end);
		if (text !== split.text) continue;
		const anchored = lexValueAnchors(text, split.argsAt, {
			range: nestedRange(analyzedRange, start, end),
			// A `{…}` array literal is legal only in a ROOT scripting directive's
			// value slot; `/ip/dns/set servers={…}` and `:log info message={…}` are
			// both device syntax errors at the `{`. `path` is how that position is
			// spelled offline: `:local`/`:put`/`:foreach` resolve to `/`, while
			// `:log info` resolves to `/log` — and the device agrees with the split.
			...(split.path === "/" ? { directiveVerb: split.verb } : {}),
		});
		// Prefix completeness is intentionally not an envelope fact: shape hints are
		// advisory and never turn the later refusal reason into a diagnostic.
		const ids = new Map<number, string>();
		for (const [index, anchor] of anchored.anchors.entries()) {
			// A token that reaches into the second run is not this statement's to
			// name. Token spans never straddle the cut — the run's path is its own
			// positional token, so a `{…}` or quoted value either ends before it or
			// starts after it — which is why a dropped array cannot orphan a member.
			if (cut !== undefined && start + anchor.tokenSpan.end > cut) continue;
			const hints: ValueShape[] =
				// A source-proved shape wins outright: the delimiters prove `array`,
				// and an `=` that binds no key proves `str` or `bool` (#258). None is
				// recoverable from the decoded scalar `valueShapeHints` reads.
				anchor.sourceShape !== undefined
					? [anchor.sourceShape]
					: valueShapeHints(anchor.value, {
							quoted: anchor.quoted,
							allowBareString: anchor.kind === "attribute",
							context: anchor.kind === "element" ? "array-member" : "argument",
						});
			if (hints.length === 0) continue;
			const span = {
				start: start + anchor.valueSpan.start,
				end: start + anchor.valueSpan.end,
			};
			const id = `v${occurrences.length}`;
			ids.set(index, id);
			const parent =
				anchor.parent === undefined ? undefined : ids.get(anchor.parent);
			occurrences.push({
				id,
				span,
				tokenSpan: {
					start: start + anchor.tokenSpan.start,
					end: start + anchor.tokenSpan.end,
				},
				kind: anchor.kind,
				...(anchor.name === undefined ? {} : { name: anchor.name }),
				quoted: anchor.quoted,
				...(parent === undefined ? {} : { parent }),
				facts: { shapeHints: { values: hints, ev: EV.values } },
			});
		}
	}
	return { occurrences };
}

/**
 * The last line of the "never two confident answers" rule: where the gate and
 * the analysis read the SAME bytes and disagree about the arguments, the
 * analysis abstains.
 *
 * `args.ts` guards the characters centrs's two readers are known to differ on,
 * and that is where a specific, quotable reason belongs. But a token-level guard
 * can only see what reaches the lexer, and the gate reads the RAW INPUT while
 * the analysis reads a SEGMENTED statement — so a byte segmentation removes is
 * invisible to every such guard. A trailing `;` is exactly that: the gate keeps
 * it (`comment=x;` → the value `x;`), the segmenter strips it as the statement
 * terminator (`x`), and no character rule in `args.ts` can be written to catch
 * it, because by then it is gone.
 *
 * So the invariant is ENFORCED here rather than claimed. It is checkable only in
 * the one case where the two readers genuinely share bytes — the gate read the
 * whole input as `structured`, and there is exactly one statement — which is
 * also the only case where a consumer could see both answers side by side. A
 * multi-statement document makes the gate `script` with empty args, so there is
 * nothing to compare and the token-level guards are what protect each
 * statement's own reading.
 *
 * Abstaining is again not a concession that the gate is right: on `;` the
 * ANALYSIS is device-correct (`;` ends a statement in RouterOS; it is not part
 * of a value). The gate is locked, so neither value is published.
 *
 * Cost, measured: a printable-ASCII differential over 8 templates finds 675
 * cases where both decide and 0 surviving mismatches with this in place, and the
 * corpus parity probe is unchanged at 83 both-decided, 0 contradictions — so
 * this fires on `;` and nothing else that has been found. Raised as a P1 in
 * review of #202c-1, after three character-level guards each closed only what
 * had been reported.
 */
function enforceGateParity(
	statements: readonly ExplainStatement[],
	canonical: CanonicalExecuteCommand,
): ExplainStatement[] {
	const out = [...statements];
	if (canonical.mode !== "structured" || out.length !== 1) return out;
	const only = out[0];
	if (only?.kind !== "command" || only.arguments?.read !== true) return out;
	const same =
		JSON.stringify([only.command.args ?? {}, only.arguments.queries]) ===
		JSON.stringify([canonical.attributes, canonical.queries]);
	if (same) return out;
	const { args: _dropped, ...command } = only.command;
	out[0] = {
		...only,
		command,
		arguments: {
			read: false,
			why: "centrs's execute gate reads these bytes as a different argument list, and offline cannot prove which reading a device would apply",
		},
	};
	return out;
}

/** Q3 refused the bracket, so the verb reader never sees it. */
function bracketRefused(r: Resolution): boolean {
	return r.unresolved !== undefined || r.path === null;
}

/**
 * Q3 found no command head: a `[$f]` call, a `[(…)]` expression, a pasted
 * prompt, bare root navigation `[/]` (its one token is empty), or a body of
 * separators only (`[;]`). CHR 7.25.3 lowers the last two to `(evl /)`. A
 * variable path segment or a lost context still has a head.
 */
function bracketHasNoCommand(r: Resolution): boolean {
	if (r.path === null && r.tokens.length === 0) return true;
	const range = rangeForResolution(r);
	const body = (range === undefined ? r.inner : rangeMask(range)).trim();
	if (/^[\t\n\v\f\r ;]*$/.test(body)) return true;
	return r.tokens.length === 1 && r.tokens[0] === "" && body === "/";
}

/**
 * The verb reader over a bracket's body. It reads the comment-masked view, as
 * Q3 did: a `$[…]` body keeps its raw `inner` for display, and a leading
 * `# comment` line there is not the command head (#680).
 */
function resolveBracketVerb(r: Resolution): VerbSplit {
	const range = rangeForResolution(r) ?? documentRange(r.inner);
	return resolveVerb(
		range.masked.slice(range.start, range.end),
		r.context,
		range,
	);
}

/** One `[…]` substitution in the envelope's vocabulary. See {@link ExplainSubcommand}. */
function subcommandOf(r: Resolution): ExplainSubcommand {
	// Q3 refused: the bracket is unreadable and Q6's reading of the same text
	// cannot promote it.
	const reading = bracketRefused(r)
		? {
				resolution: "unknown" as const,
				unresolved: r.unresolved ?? "no reading of this substitution",
			}
		: readingOf(resolveBracketVerb(r));
	return {
		owner: `s${r.owner}`,
		span: { start: r.span.start, end: r.span.end },
		context: r.context,
		...reading,
		candidates: r.candidates,
		contextCertain: r.contextCertain,
		depth: r.depth,
		ev: EV.subcommands,
	};
}

/**
 * The `resolution`/`kind`/`command` fold, shared by statements and subcommands.
 *
 * Total over `VerbSplit` with no null-guard, because that module's union states
 * what each resolution carries: `navigation` has a path, `resolved` has a path
 * and a verb, a refusal has neither. A guard here would be an unreachable
 * branch pretending the invariant is unknown.
 */
function readingOf(split: VerbSplit): ExplainReading {
	if (split.resolution === "navigation")
		return {
			resolution: "resolved",
			kind: "menu",
			command: { path: split.path },
		};
	if (split.resolution === "resolved")
		return {
			resolution: "resolved",
			kind: "command",
			command: { path: split.path, verb: split.verb },
		};
	return { resolution: split.resolution, unresolved: split.why };
}

/** The tristate as the envelope renders it: a real `"unknown"`, never a boolean. */
function renderWriteVerdict(verdict: WriteVerdict): boolean | "unknown" {
	return verdict === "unknown" ? "unknown" : verdict === "true";
}

/**
 * A statement that is only a `[…]` substitution (`[nosuchcmd]`) refuses over
 * the same command the bracket's own, more specific warning covers; that one
 * says why (#680). The statement's reason varies ("substitution-headed", or
 * "no leading path token" after a leading `\<newline>`), but its head IS the
 * bracket, so any unresolved-statement refusal of it restates the bracket. The
 * caller applies this only to such statements; one with its own head
 * (`bad [other]`, `( "é" . [bad] )`) keeps both.
 */
function restatesBracket(d: ExplainDiagnostic): boolean {
	return d.code === "explain/canonicalizer/unresolved-statement";
}

/**
 * Indices of the statements whose whole text is one bracket in `warned`.
 *
 * Decided on the statement's own text, never on display spans: those widen to
 * the statement on a non-ASCII or BOM line, and a parenthesized expression
 * would then look like its bracket. A statement whose code is exactly one
 * `[…]` owns one depth-0 bracket, and that is the one that warned. Each
 * statement is tested once, so this stays linear in the document.
 */
function statementsThatAreOneBracket(
	splits: readonly DocumentVerbSplit[],
	warned: readonly Resolution[],
): Set<number> {
	const tested = new Map<number, boolean>();
	for (const r of warned) {
		if (r.depth !== 0 || tested.has(r.owner)) continue;
		const text = splits[r.owner]?.text;
		tested.set(r.owner, text !== undefined && isWholeBracket(text));
	}
	return new Set([...tested].filter(([, whole]) => whole).map(([i]) => i));
}

/** Per-statement diagnostics: the abstentions plus the #192 context signal. */
function diagnosticsForStatement(s: ExplainStatement): ExplainDiagnostic[] {
	const out = abstentionDiagnostics(s);
	// The #192 signal: a reading that is CORRECT while the document context was
	// already lost. Info severity — the statement resolved without consuming the
	// context, so nothing about it is wrong; a consumer ranking readings or
	// offering completions is the one that needs to know.
	if (s.resolution === "resolved" && !s.contextCertain)
		out.push({
			code: "explain/canonicalizer/context-lost",
			severity: "info",
			message:
				"resolved without the document's menu context, which an earlier unreadable statement destroyed",
			span: s.span,
			ev: s.ev,
		});
	return out;
}

/**
 * The abstentions, said out loud — for a statement or a `[…]` subcommand alike.
 *
 * A refusal is a first-class result, not an error: `ambiguous` and `unknown` are
 * the ratified vocabulary for "the input has several valid schema-free readings"
 * and "analysis cannot safely recover one". They are WARNINGS, never errors, so
 * the default `--fail-on error` does not fail a document whose only sin is being
 * unreadable without a schema — which is most of RouterOS scripting. The same
 * refusal inside brackets is the same abstention (#572), so it gets the same
 * code, spanned on the substitution.
 */
function abstentionDiagnostics(
	s: ExplainStatement | ExplainSubcommand,
): ExplainDiagnostic[] {
	const out: ExplainDiagnostic[] = [];
	if (s.resolution === "ambiguous")
		out.push({
			code: "explain/canonicalizer/ambiguous-statement",
			severity: "warning",
			message:
				s.unresolved ??
				"menu or no-argument command: the same text offline, decidable only against a schema",
			span: s.span,
			ev: s.ev,
		});
	if (s.resolution === "unknown")
		out.push({
			code: "explain/canonicalizer/unresolved-statement",
			severity: "warning",
			message: s.unresolved ?? "no safe reading of this statement",
			span: s.span,
			ev: s.ev,
		});
	return out;
}

/**
 * Only evidence something cites.
 *
 * A dangling entry would claim a probe ran for a fact that is not in the result
 * — the opposite of what the provenance table is for.
 */
function citedEvidence(
	structure: ExplainStructure,
	diagnostics: readonly ExplainDiagnostic[],
	spans: readonly ExplainSpan[],
	symbols: ExplainSymbols,
	values: ExplainValues,
	tokens?: readonly ExplainToken[] | readonly ExplainSpan[] | undefined,
): ExplainEvidence[] {
	// `canonical` and `input` carry no `ev` of their own — they are whole-result
	// fields, not entries in a list — so their two passes are seeded here.
	const cited = new Set<string>([EV.canonical, EV.coordinates, structure.ev]);
	for (const s of structure.statements) cited.add(s.ev);
	for (const s of structure.statements)
		if (s.kind === "command" && s.transport !== undefined)
			cited.add(s.transport.ev);
	for (const s of structure.subcommands) cited.add(s.ev);
	for (const b of structure.blocks) cited.add(b.ev);
	for (const d of diagnostics) cited.add(d.ev);
	for (const s of spans) cited.add(s.ev);
	for (const occurrence of symbols.occurrences) cited.add(occurrence.ev);
	for (const occurrence of values.occurrences) {
		if (occurrence.facts.shapeHints !== undefined)
			cited.add(occurrence.facts.shapeHints.ev);
		if (occurrence.facts.observedType !== undefined)
			cited.add(occurrence.facts.observedType.ev);
		if (occurrence.facts.schemaType !== undefined)
			cited.add(occurrence.facts.schemaType.ev);
	}
	if (tokens !== undefined) for (const t of tokens) cited.add(t.ev);
	return Object.values(EVIDENCE)
		.filter((e) => cited.has(e.id))
		.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The offline envelope.
 *
 * `ok: true` whenever the analysis RAN, mirroring `check`: the diagnostics are
 * the data, and `ok: false` is reserved for genuine command failure (an
 * unresolvable target, a usage error). `via` is `null` because the offline
 * classifier plans each statement but does not open a protocol connection.
 */
export function explainEnvelope(
	input: string,
	options: ExplainEnvelopeOptions = {},
): ExplainEnvelope {
	const data = explainCommand(input, {
		curl: options.curl,
		tokens: options.tokens,
	});
	const tips: Tip[] = [
		buildTip(
			"tip/explain-offline-only",
			"No router was given, so this is the canonicalizer's reading alone.",
			"Add a router (`centrs explain <router> '<input>'`) for read-only parse, highlight and argument-name evidence; `--schema` and `--complete` then describe paths and complete at the cursor.",
		),
		...pastedPromptTips(input),
		...(options.tips ?? []),
	];
	const warnings: Warning[] = [...(options.warnings ?? [])];
	const meta: EnvelopeMeta<ExplainOperationMeta> = {
		target: {},
		via: null,
		settings: settingsMeta(options.format),
		validation: explainValidationMeta(),
		operation: {
			command: "explain",
			mode: "offline",
			statementCount: data.structure.statementCount,
			verdict: data.verdict,
		},
	};
	return { ok: true, data, warnings, tips, meta };
}

/**
 * The facets that need a device, requested offline.
 *
 * `--complete` and `--schema` are enumeration, and enumeration is live evidence:
 * offline has no schema snapshot to consult (the ratified no-static-snapshot
 * decision), so the honest answer is an empty result plus a tip naming what
 * would answer it. Fabricating candidates from a bundled table is exactly the
 * failure mode the decision exists to prevent.
 */
export function buildExplainFacetTip(facets: readonly string[]): Tip {
	const named = facets.join(" and ");
	return buildTip(
		"tip/explain-live-facets",
		`${named} enumerate what a device accepts, and no router was given — so nothing is enumerated here.`,
		"Name a router (`centrs explain <router> '<input>' --schema`) to ask the device; use `rosetta` for documented RouterOS schema facts.",
	);
}

export const explainOutputFormats = ["text", "json", "yaml"] as const;
export type ExplainOutputFormat = (typeof explainOutputFormats)[number];

/**
 * Envelope-level options. Curl is forwarded to the analysis as an opt-in
 * rendering; the remaining fields are invocation metadata the analysis does
 * not need. Phase 2's `{ target, facets }` remains a separate live concern.
 */
export interface ExplainEnvelopeOptions {
	format?: ResolvedSetting<ExplainOutputFormat>;
	/** Include curl rendering for API-candidate statements. */
	curl?: boolean;
	/**
	 * Include the gapless token partition behind `data.tokens[]`.
	 *
	 * Mirrors `--complete` / `--schema` / `--curl` facet pattern. The vocabulary
	 * is `ExplainTokenClass` (#264 B5).
	 */
	tokens?: boolean;
	tips?: readonly Tip[];
	/** Facts about the INVOCATION, not the analysis (e.g. an ignored stdin). */
	warnings?: readonly Warning[];
}

/**
 * The host process environment, or an empty one where there is no host.
 *
 * A bare `Bun.env` default parameter is what a browser consumer of this module
 * trips over (#312): the reference is evaluated on the first settings-ladder
 * call, and `Bun` does not exist there. `typeof` is safe on an undeclared
 * identifier, so the guard costs nothing and changes nothing under Bun — the
 * ladder still reads the real environment, and a browser caller that never
 * passes one gets the documented "no env tier" behavior rather than a crash.
 *
 * Only the offline analysis entry runs outside Bun; the other commands keep
 * their `Bun.env` defaults because they open connections regardless.
 */
function hostEnv(): Record<string, string | undefined> {
	return typeof Bun === "undefined" ? {} : Bun.env;
}

function settingsMeta(
	format: ResolvedSetting<ExplainOutputFormat> | undefined,
): CommonSettingsMeta {
	return format === undefined ? {} : { format: toCoreSource(format.source) };
}

/**
 * Resolve the render format across the settings ladder: `centrs.env` config <
 * `CENTRS_FORMAT` env < the CLI flag (`docs/CONSTITUTION.md` → Settings
 * precedence). Throws `settings/invalid-format` on a bad value from ANY tier —
 * a typo in `centrs.env` that silently rendered text would be the same silent
 * fallback the constitution forbids on the CLI.
 */
export function resolveExplainFormat(
	explicit: string | undefined,
	env: Record<string, string | undefined> = hostEnv(),
	config: Record<string, string | undefined> = {},
): ResolvedSetting<ExplainOutputFormat> {
	return resolveStringSetting(
		explicit,
		env,
		"CENTRS_FORMAT",
		"text",
		"format",
		parseExplainOutputFormat,
		undefined,
		config,
	) as ResolvedSetting<ExplainOutputFormat>;
}

function parseExplainOutputFormat(value: string): ExplainOutputFormat {
	if ((explainOutputFormats as readonly string[]).includes(value))
		return value as ExplainOutputFormat;
	throw new CentrsError({
		code: "settings/invalid-format",
		summary: `Unsupported explain output format: ${value}`,
		remediation: `Choose one of ${explainOutputFormats.join(", ")}.`,
		context: { format: value },
	});
}

/** `--fail-on` thresholds, in the order the CLI documents them. */
export const explainFailOnLevels = ["error", "warning", "never"] as const;
export type ExplainFailOn = (typeof explainFailOnLevels)[number];

/**
 * Exit `2` when the verdict meets the threshold, `0` otherwise — the `check`
 * pattern (`commands/explain/README.md` → Surface).
 *
 * Note what `--fail-on error` does NOT fail on: an `ambiguous`/`unknown`
 * statement is a warning by construction, so a script that is merely unreadable
 * without a schema still exits `0`. That is the whole reason the two verdicts
 * are separate — a resolution is not a severity.
 */
export function explainExitCode(
	verdict: ExplainVerdict,
	failOn: ExplainFailOn,
): 0 | 2 {
	if (failOn === "never") return 0;
	if (failOn === "warning") return verdict === "pass" ? 0 : 2;
	return verdict === "fail" ? 2 : 0;
}

export type ExplainErrorEnvelope = CentrsErrorEnvelope<ExplainOperationMeta>;

/**
 * A usage failure, in the same envelope. No `operation` block: nothing was
 * analyzed, so there is no statement count or verdict to report, and an
 * invented one would read as an analysis that ran.
 */
export function buildExplainErrorEnvelope(
	error: unknown,
	tips: readonly Tip[] = [],
	format?: ResolvedSetting<ExplainOutputFormat>,
): ExplainErrorEnvelope {
	const centrs =
		error instanceof CentrsError
			? error
			: new CentrsError({
					code: "internal/unhandled",
					summary: error instanceof Error ? error.message : String(error),
					remediation:
						"This is a centrs bug; re-run with --verbose and file an issue with the printed code.",
				});
	return {
		ok: false,
		error: serializeCentrsError(centrs),
		warnings: [],
		tips,
		meta: {
			target: {},
			via: null,
			settings: settingsMeta(format),
			validation: explainValidationMeta(),
		},
	};
}

/**
 * explain is not a gate: it never runs the input, so there is no gate verdict
 * to report, offline or live. Its verdict is `data.verdict` (#535).
 */
export function explainValidationMeta(): EnvelopeValidationMeta {
	return { enabled: false };
}

export function renderExplainEnvelope(
	envelope: ExplainEnvelope | ExplainErrorEnvelope,
	format: ExplainOutputFormat,
): string {
	if (format === "json") return JSON.stringify(envelope, null, 2);
	if (format === "yaml") return toYaml(envelope);
	return renderExplainText(envelope);
}

function span(s: ExplainSpanRange): string {
	return `[${s.start},${s.end})`;
}

/** Tips in the shared text shape (`src/cli/missing-target.ts` renders the same block). */
function tipLines(tips: readonly Tip[]): string[] {
	if (tips.length === 0) return [];
	const lines = ["", "Tips:"];
	for (const tip of tips) {
		lines.push(`  - [${tip.code}] ${tip.message}`);
		if (tip.fix) lines.push(`    fix: ${tip.fix}`);
	}
	return lines;
}

/**
 * One statement or subcommand: what it resolved to, or why it did not.
 *
 * `path=`/`verb=` rather than a bare `<path> <verb>`, because a scripting
 * command resolves to path `/` plus its verb (`:foreach` is `/` + `foreach`)
 * and `/ foreach` reads like a typo, while `/foreach` reads like a menu.
 */
function renderReading(reading: ExplainReading): string {
	if (reading.resolution !== "resolved")
		return `${reading.resolution.padEnd(9)}  ${reading.unresolved}`;
	return reading.kind === "menu"
		? `resolved  menu     path=${reading.command.path}`
		: `resolved  command  path=${reading.command.path} verb=${reading.command.verb}`;
}

function renderSymbol(occurrence: ExplainSymbolOccurrence): string {
	const binding =
		occurrence.bindingIds.length === 0
			? ""
			: ` bindings=${occurrence.bindingIds.join(",")}`;
	const value =
		occurrence.valueId !== undefined ? ` value=${occurrence.valueId}` : "";
	const reaching =
		occurrence.reachingValueIds !== undefined
			? ` reaching=[${occurrence.reachingValueIds.join(",")}]${occurrence.reachingUnknown ? "+unknown" : ""}`
			: occurrence.reachingUnknown
				? " reaching=unknown"
				: "";
	const note = occurrence.note === undefined ? "" : `  (${occurrence.note})`;
	return `${(occurrence.class ?? "unknown").padEnd(9)} ${occurrence.role.padEnd(11)} name=${JSON.stringify(occurrence.name)}${binding}${value}${reaching}${note}`;
}

function renderValue(occurrence: ExplainValueOccurrence): string {
	const name = occurrence.name === undefined ? "" : ` name=${occurrence.name}`;
	const shapes = occurrence.facts.shapeHints?.values.join("|") ?? "unknown";
	const parent =
		occurrence.parent === undefined ? "" : ` in=${occurrence.parent}`;
	const observed = occurrence.facts.observedType;
	const schema = occurrence.facts.schemaType;
	const live = `${observed ? ` observed=${observed.value}(${observed.rendered})` : ""}${schema ? ` schema=${schema.values.join("|")}${schema.list ? "[list]" : ""}` : ""}`;
	return `${occurrence.kind.padEnd(10)}${name}${parent} shapes=${shapes}${live}`;
}

function renderLiveSummary(live: ExplainLiveData): string {
	const device = live.environment
		? `${live.environment.version}${live.environment.architecture ? ` ${live.environment.architecture}` : ""}`
		: "device unavailable";
	const parse = live.parse
		? `parse ${live.parse.rejected ? "rejected" : "accepted"}${live.parse.position ? ` at ${live.parse.position.line}:${live.parse.position.column}` : ""}`
		: "parse unavailable";
	const highlight = live.highlight
		? `highlight ${live.highlight.classes.length} byte(s)`
		: "highlight unavailable";
	const names = live.arguments.reduce(
		(total, entry) => total + entry.names.length,
		0,
	);
	return `live: ${device} · ${parse} · ${highlight} · arguments ${live.arguments.length} path(s), ${names} name(s)`;
}

/** Names only, at most a dozen per line; `--json` keeps every fact. */
function renderSchemaSummary(schema: ExplainSchema): string[] {
	const list = (label: string, names: readonly string[], total?: number) =>
		`  ${label} (${total ?? names.length}): ${names.slice(0, 12).join(", ")}${(total ?? names.length) > Math.min(names.length, 12) ? ", …" : ""}`;
	const lines = [
		`schema: ${schema.path} is ${schema.node === "unknown" ? "unknown to the device" : `a ${schema.node}`}${schema.truncated ? " (truncated)" : ""}${schema.reason ? ` — ${schema.reason}` : ""}`,
	];
	if (schema.verbs)
		lines.push(
			list(
				"verbs",
				schema.verbs.map((v) => v.name),
				schema.counts.verbs,
			),
		);
	if (schema.menus?.length)
		lines.push(
			list(
				"menus",
				schema.menus.map((m) => m.name),
				schema.counts.menus,
			),
		);
	if (schema.arguments)
		lines.push(
			list(
				"arguments",
				schema.arguments.map((a) => a.name),
				schema.counts.arguments,
			),
		);
	if (schema.proplist)
		lines.push(list("proplist", schema.proplist.names, schema.counts.proplist));
	if (schema.syntax)
		for (const row of schema.syntax)
			lines.push(`  ${row.symbol ? `${row.symbol}: ` : ""}${row.text}`);
	return lines;
}

function renderCompletionSummary(completion: ExplainCompletion): string {
	const head = `complete @${completion.cursor}: ${completion.context}${completion.argument ? ` ${completion.argument}=` : ""}${completion.prefix ? ` "${completion.prefix}"` : ""}`;
	if (completion.reason && completion.candidates.length === 0)
		return `${head} — ${completion.reason}`;
	const shown = completion.candidates
		.slice(0, 12)
		.map((c) => (c.match === "exact" ? `${c.text}*` : c.text));
	const value =
		completion.takesValue === undefined
			? ""
			: completion.takesValue
				? " (takes a value: `=`)"
				: " (flag, no value)";
	const syntax = completion.syntax?.length
		? ` [${completion.syntax.map((row) => row.text || row.symbol).join("; ")}]`
		: "";
	return `${head} → ${completion.count === 0 ? "no candidates" : `${shown.join(", ")}${completion.count > shown.length ? ", …" : ""}`}${value}${syntax}`;
}

/**
 * The human format.
 *
 * Deliberately not a pretty-print of `data`: the text surface answers "what did
 * I write and what is wrong with it", so it leads with the two verdicts and the
 * gate, and drops empty sections. `--json` is the complete shape.
 */
function renderExplainText(
	envelope: ExplainEnvelope | ExplainErrorEnvelope,
): string {
	const lines: string[] = [];
	if (!envelope.ok) {
		lines.push(formatCentrsErrorText(envelope.error));
		lines.push(...tipLines(envelope.tips));
		return lines.join("\n");
	}

	const { data } = envelope;
	const { canonical, structure } = data;
	lines.push(
		`verdict: ${data.verdict} — ${structure.statementCount} statement(s), ${data.diagnostics.length} diagnostic(s)`,
	);
	const argCount = Object.keys(canonical.args).length;
	lines.push(
		`gate: ${canonical.mode}${canonical.path ? ` ${canonical.path}` : ""}${canonical.verb ? ` ${canonical.verb}` : ""} · ${argCount} arg(s)${canonical.writeShaped ? " · write-shaped" : ""}`,
	);
	lines.push(`write: ${structure.containsWrite}`);
	if (data.live) lines.push(renderLiveSummary(data.live));
	if (data.schema) lines.push(...renderSchemaSummary(data.schema));
	if (data.completion) lines.push(renderCompletionSummary(data.completion));
	if (data.input.normalized)
		lines.push(
			`input: ${data.input.bytes} byte(s), normalized (non-ASCII stood in for one-for-one)`,
		);
	if (structure.statements.length > 0) {
		lines.push("statements:");
		for (const s of structure.statements) {
			lines.push(
				`  ${span(s.span).padEnd(12)} ${renderReading(s)}${s.kind === "command" && s.transport !== undefined ? `  via=${s.transport.classification}` : ""}${s.contextCertain ? "" : "  (context lost)"}`,
			);
			if (s.kind === "command" && s.transport?.centrs !== undefined)
				lines.push(`    centrs: ${s.transport.centrs}`);
			if (s.kind === "command" && s.transport?.curl !== undefined)
				lines.push(`    curl: ${s.transport.curl}`);
			// A refusal must say why in the DEFAULT surface. `api-candidate` and
			// `execute` render the command they chose, which is the reason; only
			// `unknown` renders nothing, and the basis is the actionable half.
			if (s.kind === "command" && s.transport?.classification === "unknown")
				lines.push(`    why: ${s.transport.basis}`);
		}
	}
	if (structure.subcommands.length > 0) {
		lines.push("subcommands:");
		for (const s of structure.subcommands)
			lines.push(
				`  ${span(s.span).padEnd(12)} ${renderReading(s)}  (in ${s.context}, depth ${s.depth})`,
			);
	}
	if (structure.blocks.length > 0) {
		lines.push("blocks:");
		for (const b of structure.blocks)
			lines.push(`  ${span(b.span).padEnd(12)} ${b.name}`);
	}
	const comments = data.spans.filter((entry) => entry.class === "comment");
	if (comments.length > 0) {
		lines.push("comments:");
		for (const comment of comments)
			lines.push(`  ${span(comment).padEnd(12)} comment`);
	}
	if (data.symbols.occurrences.length > 0) {
		lines.push("symbols:");
		for (const occurrence of data.symbols.occurrences)
			lines.push(
				`  ${span(occurrence.span).padEnd(12)} ${renderSymbol(occurrence)}`,
			);
	}
	if (data.values.occurrences.length > 0) {
		lines.push("values:");
		for (const occurrence of data.values.occurrences)
			lines.push(
				`  ${span(occurrence.span).padEnd(12)} ${renderValue(occurrence)}`,
			);
	}
	// `--tokens` is opt-in, so it must CHANGE this surface — a flag that only
	// moves `--json` reads as a no-op from the default format. The header is the
	// #289 deliverable (a coverage number) for this one input; the rows are the
	// partition itself, `unclassified` runs included.
	if (data.tokens !== undefined) {
		const classified = data.tokens.reduce(
			(sum, t) => sum + (t.class === "unclassified" ? 0 : t.end - t.start),
			0,
		);
		const bytes = data.input.bytes;
		const pct = bytes === 0 ? 0 : (classified / bytes) * 100;
		lines.push(
			`tokens: ${data.tokens.length} token(s), ${classified}/${bytes} byte(s) classified (${pct.toFixed(1)}%)`,
		);
		for (const t of data.tokens)
			lines.push(`  ${span(t).padEnd(12)} ${t.class}`);
	}
	if (data.diagnostics.length > 0) {
		lines.push("diagnostics:");
		for (const d of data.diagnostics)
			lines.push(
				`  ${d.severity.padEnd(7)} ${span(d.span).padEnd(12)} ${d.code}: ${d.message}`,
			);
	}
	lines.push(
		`evidence: ${data.evidence.map((e) => `${e.id} ${e.probe} (${e.basis})`).join(", ")}`,
	);
	lines.push(`runtimeAcceptance: ${data.runtimeAcceptance}`);
	for (const w of envelope.warnings)
		lines.push(`warning: [${w.code}] ${w.message}`);
	lines.push(...tipLines(envelope.tips));
	return lines.join("\n");
}
