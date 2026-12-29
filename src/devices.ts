import { homedir } from "node:os";
import { join } from "node:path";
import type {
	CentrsEnvelope,
	CentrsSuccessEnvelope,
	EnvelopeMeta,
	EnvelopeTargetMeta,
	SettingSource,
	SettingSourceKind,
	Tip,
} from "./core/envelope.ts";
import { buildTip as tip } from "./core/envelope.ts";
import {
	buildWinBoxCdbEntryRecord,
	decodeWinBoxCdbEntries,
	decodeWinBoxCdbEntry,
	decryptWinBoxCdb,
	type EncryptedWinBoxCdbFile,
	nextWinBoxCdbRowId,
	parseWinBoxCdb,
	type WinBoxCdbEntry,
	type WinBoxCdbField,
	type WinBoxCdbRecord,
	WinBoxCdbWrongPasswordError,
	winBoxCdbFieldTag,
	winBoxCdbParseErrorContext,
} from "./data/winbox-cdb.ts";
import {
	WINBOX_CDB_ABSENT_REVISION,
	type WinBoxCdbRevision,
	winBoxCdbRevisionOf,
} from "./data/winbox-cdb-lock.ts";
import {
	resolveCdbTarget,
	type WriteWinBoxCdbOptions,
	type WriteWinBoxCdbResult,
	writeWinBoxCdb,
} from "./data/winbox-cdb-write.ts";
import { parseDeviceRecord } from "./devices-schema.ts";
import {
	CentrsError,
	formatCentrsErrorText,
	serializeCentrsError,
} from "./errors.ts";
import { parseVia, type RouterOsProtocol } from "./protocols/index.ts";
import {
	applyCommentKv,
	type CommentKvUpdate,
	commentKvAllowlist,
	commentKvGeoKeys,
	commentKvLookupKeys,
	commentKvReservedKeys,
	parseCommentKv,
	parseRawCommentFacts,
} from "./resolver/comment-kv.ts";
import { entryFacts, entryLocation, matchesWhere } from "./resolver/facts.ts";
import {
	type BboxPredicate,
	type DeviceLocation,
	deviceLocation,
	matchesBbox,
	matchesNear,
	type NearPredicate,
	parseAltitude,
	parseAltitudeType,
	parseLatLon,
} from "./resolver/geo.ts";
import { normalizeMac } from "./resolver/mac.ts";
import {
	CDB_PASSWORD_SECRET,
	chooseSecret,
	readSecretFile,
	secretFileExists,
} from "./resolver/secret-source.ts";

export type { SettingSource, SettingSourceKind };

export interface DevicesSettings {
	cdbFile: { value: string; source: SettingSource };
	cdbPassword: {
		value: string;
		source: SettingSource;
		provided: boolean;
		/**
		 * The file the password comes from (#672). `value` stays `""` until a
		 * load that needs the key reads it (`readCdbPasswordFile`).
		 */
		file?: string;
	};
}

export interface DevicesWarning {
	code: string;
	message: string;
	context?: Record<string, unknown>;
}

export interface DevicesListItem {
	target: string;
	group: string;
	user: string;
	cdbRecordIndex: number;
	source?: string;
	/** `identity=` / `mac=` / `ip=` comment lookup keys — the names `<router>` resolves by (issue #378). */
	identity?: string;
	mac?: string;
	ip?: string;
	sources?: Record<string, SettingSource>;
	/** GPS location, parsed from the `lat`/`lon`/`altitude`/`altitude-type` comment facts (issue #146). */
	location?: DeviceLocation;
}

/**
 * A CDB record as `devices show` / `add` / `set` return it. The record password
 * is withheld by default (#551): `passwordSet` says whether one is stored, and
 * only {@link DevicesShowItemWithPassword} (the `showPassword: true` opt-in)
 * carries the value. Not to be confused with `savedPassword`, the WinBox
 * "keep password" flag.
 */
export interface DevicesShowItem extends DevicesListItem {
	/** True when the record stores a non-empty password. Always present. */
	passwordSet: boolean;
	comment: string;
	commentMirror: string;
	profile: string;
	session: string;
	romonAgent: string;
	savedPassword: boolean;
	flags: number;
}

/** {@link DevicesShowItem} plus the cleartext record password (`showPassword: true`). */
export interface DevicesShowItemWithPassword extends DevicesShowItem {
	password: string;
}

export interface DevicesGroupSummary {
	group: string;
	members: number;
	memberEntries?: readonly { target: string; user: string }[];
}

export type DevicesCommand =
	| "init"
	| "encrypt"
	| "list"
	| "show"
	| "groups"
	| "add"
	| "edit"
	| "set"
	| "remove";

export interface DevicesOperationMeta {
	command: DevicesCommand;
	cdbFile: string;
	cdbPasswordProvided: boolean;
}

export type DevicesEnvelope<Data> = CentrsEnvelope<Data, DevicesOperationMeta>;

function devicesMeta(
	command: DevicesCommand,
	settings: DevicesSettings,
	target: EnvelopeTargetMeta = {},
): EnvelopeMeta<DevicesOperationMeta> {
	return {
		target,
		via: null,
		settings: {
			cdbFile: settings.cdbFile.source,
			cdbPassword: settings.cdbPassword.source,
		},
		operation: {
			command,
			cdbFile: settings.cdbFile.value,
			cdbPasswordProvided: settings.cdbPassword.provided,
		},
	};
}

export interface LoadCdbOptions {
	cdbFile?: string;
	cdbPassword?: string;
	/**
	 * `--cdb-password-file`: a file holding the CDB password, read on each load
	 * that needs it. Conflicts with `cdbPassword` (#672).
	 */
	cdbPasswordFile?: string;
	env?: Record<string, string | undefined>;
	/**
	 * The `centrs.env` config tier (`src/resolver/config-file.ts`). Only
	 * `CENTRS_CDB_FILE` reads it — `CENTRS_CDB_PASSWORD` deliberately never
	 * does, same reasoning as `CENTRS_USERNAME`/`CENTRS_PASSWORD` in
	 * `resolver/target.ts`'s `resolveAuth`.
	 */
	config?: Record<string, string | undefined>;
}

export interface LoadedCdb {
	entries: readonly WinBoxCdbEntry[];
	settings: DevicesSettings;
	warnings: readonly DevicesWarning[];
	/** True when the source file on disk was encrypted. */
	encrypted: boolean;
	/**
	 * Revision of the on-disk bytes this snapshot was loaded from (`absent`
	 * when there was no file). Every mutation re-checks it under the CDB lock
	 * and fails `cdb/conflict` when the file changed since (#581).
	 */
	revision: WinBoxCdbRevision;
}

const DEFAULT_CDB_RELATIVE = ".config/tikoci/winbox.cdb";
const ENV_HOME = "HOME";
const ENV_CDB_FILE = "CENTRS_CDB_FILE";

export function defaultCdbPath(
	env?: Record<string, string | undefined>,
): string {
	const home = env?.[ENV_HOME] ?? homedir();
	return join(home, DEFAULT_CDB_RELATIVE);
}

export function resolveDevicesSettings(
	options: LoadCdbOptions,
): DevicesSettings {
	const env = options.env ?? {};

	const choice = chooseSecret(
		CDB_PASSWORD_SECRET,
		{ value: options.cdbPassword, file: options.cdbPasswordFile },
		env,
	);
	const cdbPassword: DevicesSettings["cdbPassword"] =
		choice === undefined
			? {
					value: "",
					source: { kind: "default", key: "default" },
					provided: false,
				}
			: choice.kind === "value"
				? { value: choice.value, source: choice.source, provided: true }
				: {
						value: "",
						source: choice.source,
						provided: true,
						file: choice.path,
					};

	return {
		cdbFile: chooseCdbFile(options),
		cdbPassword,
	};
}

/**
 * Refuse an empty `--cdb-file` before anything treats it as a file that is not
 * there: a script's unset variable must not look like an empty CDB.
 */
export function assertCdbFileFlag(cdbFile: string | undefined): void {
	if (cdbFile !== "") return;
	throw new CentrsError({
		code: "cdb/not-found",
		summary: "The --cdb-file path is empty.",
		remediation:
			"Pass a path, or leave the flag out to use CENTRS_CDB_FILE, the `cdb-file` setting or the default CDB.",
		context: { cdbFile },
	});
}

/**
 * The one rule for which CDB a command uses (#746): the flag, then
 * `CENTRS_CDB_FILE` in the environment, then in `centrs.env` (`config`), then
 * the default path. An empty environment or `centrs.env` value counts as unset.
 * An empty flag does not: `--cdb-file "$UNSET"` must fail, not pick another CDB.
 */
export function chooseCdbFile(
	options: Pick<LoadCdbOptions, "cdbFile" | "env" | "config">,
): DevicesSettings["cdbFile"] {
	if (options.cdbFile !== undefined) {
		return {
			value: options.cdbFile,
			source: { kind: "cli", key: "--cdb-file" },
		};
	}
	const fromEnv = options.env?.[ENV_CDB_FILE];
	if (fromEnv) {
		return { value: fromEnv, source: { kind: "env", key: ENV_CDB_FILE } };
	}
	const fromConfig = options.config?.[ENV_CDB_FILE];
	if (fromConfig) {
		return { value: fromConfig, source: { kind: "config", key: ENV_CDB_FILE } };
	}
	return {
		value: defaultCdbPath(options.env ?? {}),
		source: { kind: "default", key: "default" },
	};
}

/**
 * Fill `cdbPassword.value` from its file when the source is a file (#672).
 * Called only where the key is needed, so a rotated or deleted file takes
 * effect at the next load. Throws `cdb/password-unavailable`.
 */
export function readCdbPasswordFile(
	settings: DevicesSettings,
): DevicesSettings {
	const { file } = settings.cdbPassword;
	if (file === undefined) return settings;
	const value = readSecretFile(CDB_PASSWORD_SECRET, {
		kind: "file",
		path: file,
		source: settings.cdbPassword.source,
	});
	return { ...settings, cdbPassword: { ...settings.cdbPassword, value } };
}

/** Where the CDB password came from, for messages: a flag, env key or file. */
function cdbPasswordWhere(settings: DevicesSettings): string {
	return settings.cdbPassword.source.key ?? "--cdb-password";
}

const CDB_PASSWORD_SOURCES =
	"--cdb-password, --cdb-password-file, CENTRS_CDB_PASSWORD or CENTRS_CDB_PASSWORD_FILE";

/**
 * Create an empty CDB at `path` without clobbering an existing file. It is an
 * ordinary first write: it takes the CDB lock, so it waits for (and cannot
 * race) a centrs mutation creating the same file, and publishes the way that
 * write does, never half-written and never over a file that appeared meanwhile,
 * with or without hard links (#698). Mode `0o600` keeps the CDB (device
 * credentials) unreadable by other local users. Resolves `undefined` when a CDB
 * was already there; otherwise the write result, whose `leftoverTempPath` names
 * a temp file that could not be removed.
 */
async function createEmptyCdbNoClobber(
	path: string,
	password?: string,
): Promise<WriteWinBoxCdbResult | undefined> {
	try {
		return await writeWinBoxCdb(path, [], {
			expectedRevision: WINBOX_CDB_ABSENT_REVISION,
			...(password !== undefined ? { encryptWith: { password } } : {}),
		});
	} catch (error) {
		if (error instanceof CentrsError && error.code === "cdb/conflict") {
			return undefined;
		}
		throw error;
	}
}

export interface DevicesInitData {
	cdbFile: string;
	/** False when a readable CDB was already there; nothing was written. */
	created: boolean;
	/** Actual mode of the newly created or verified existing CDB. */
	encrypted: boolean;
	recordCount: number;
}

export interface InitCdbOptions extends LoadCdbOptions {
	/** Require encryption; an existing open CDB is refused, never converted. */
	encrypt?: boolean;
}

/**
 * `devices init`: create an empty CDB (open by default, encrypted with
 * `encrypt: true`) at the resolved path, the
 * explicit counterpart of the default path's create-on-first-write (#690). Never
 * clobbers: like `git init`, re-running on an existing, readable CDB succeeds
 * with a `cdb/file-exists` warning and writes nothing, so a workspace bootstrap
 * script can run it unconditionally. An existing file that does not load
 * (not a CDB, or encrypted without a password) fails with the load error.
 */
export async function initCdb(
	options: InitCdbOptions,
): Promise<CentrsSuccessEnvelope<DevicesInitData, DevicesOperationMeta>> {
	assertCdbFileFlag(options.cdbFile);
	const resolved = resolveDevicesSettings(options);
	const settings = options.encrypt
		? requireEncryptionPassword(resolved)
		: resolved;
	const cdbFile = settings.cdbFile.value;
	const existingResult = async () => {
		const existing = await loadCdb(options);
		if (options.encrypt && !existing.encrypted) {
			throw new CentrsError({
				code: "input/invalid-command",
				summary: `An open CDB already exists at ${cdbFile}; encrypted initialization wrote nothing.`,
				remediation: `Run \`centrs devices encrypt --cdb-file ${cdbFile}\` to convert the existing CDB explicitly.`,
				context: { cdbFile },
			});
		}
		return {
			ok: true as const,
			data: {
				cdbFile,
				created: false,
				encrypted: existing.encrypted,
				recordCount: existing.entries.length,
			},
			warnings: [
				...existing.warnings,
				{
					code: "cdb/file-exists",
					message: `A CDB already exists at ${cdbFile} (${existing.entries.length} record(s)); nothing was written.`,
				},
			],
			tips: [],
			meta: devicesMeta("init", settings),
		};
	};
	// Check first: an existing CDB in a read-only directory is still an
	// idempotent success, although no temp file could be created beside it.
	// A `false` from the create covers a creator that wins the race after this.
	if (await Bun.file(cdbFile).exists()) {
		return existingResult();
	}
	let created: WriteWinBoxCdbResult | undefined;
	try {
		created = await createEmptyCdbNoClobber(
			cdbFile,
			options.encrypt ? settings.cdbPassword.value : undefined,
		);
	} catch (cause) {
		// A lock timeout keeps its own code; a filesystem error is a create
		// failure.
		if (cause instanceof CentrsError) throw cause;
		throw new CentrsError({
			code: "cdb/create-failed",
			summary: `Could not create a CDB at ${cdbFile}.`,
			remediation:
				"Check that the directory is writable, or pass --cdb-file PATH to a writable location.",
			context: { cdbFile },
			cause,
		});
	}
	if (created === undefined) {
		return existingResult();
	}
	// A key given to a plain `init` is unused, as on an open-CDB load.
	const warnings: DevicesWarning[] =
		!options.encrypt && settings.cdbPassword.provided
			? [cdbPasswordNotNeeded(settings)]
			: [];
	if (created.leftoverTempPath !== undefined) {
		warnings.push(tempFileLeftWarning(cdbFile, created.leftoverTempPath));
	}
	return {
		ok: true,
		data: {
			cdbFile,
			created: true,
			encrypted: options.encrypt === true,
			recordCount: 0,
		},
		warnings,
		tips: [],
		meta: devicesMeta("init", settings),
	};
}

/** `cdb/temp-file-left`: a write succeeded, but its temp file is still there. */
function tempFileLeftWarning(cdbFile: string, path: string): DevicesWarning {
	return {
		code: "cdb/temp-file-left",
		message: `The CDB was written, but its temp file ${path} could not be removed. It holds the same records, credentials included: delete it.`,
		context: { cdbFile, path },
	};
}

function requireEncryptionPassword(unread: DevicesSettings): DevicesSettings {
	if (!unread.cdbPassword.provided) {
		throw new CentrsError({
			code: "cdb/password-required",
			summary: "CDB encryption requires a non-empty password.",
			remediation: `Give a non-empty CDB password with one of ${CDB_PASSWORD_SOURCES}.`,
		});
	}
	const settings = readCdbPasswordFile(unread);
	if (settings.cdbPassword.value.length === 0) {
		throw new CentrsError({
			code: "cdb/password-required",
			summary: "CDB encryption requires a non-empty password.",
			remediation: `Give a non-empty CDB password with one of ${CDB_PASSWORD_SOURCES}.`,
		});
	}
	return settings;
}

export interface EncryptCdbOptions extends LoadCdbOptions {
	/**
	 * Skip the plaintext pre-conversion snapshot. Existing backups are still
	 * retained untouched; without the snapshot a forgotten password is final.
	 */
	skipBackup?: boolean;
	/** CDB lock wait options (tests shorten the timeout). */
	lock?: WriteWinBoxCdbOptions["lock"];
}

export interface DevicesEncryptData {
	cdbFile: string;
	encrypted: true;
	/** False when the CDB was already encrypted and the password verified. */
	changed: boolean;
	recordCount: number;
	/** Plaintext pre-conversion snapshot; absent when unchanged or `skipBackup`. */
	backupPath?: string;
}

/**
 * Explicitly convert an existing open CDB with a fresh salt and atomic replacement.
 * Retain all backups: converting the active file does not protect old plaintext.
 * Runs under the CDB lock with a revision check, so a concurrent centrs write is
 * refused with `cdb/conflict` rather than lost (#581). Close WinBox first: it
 * does not take the lock.
 * Already-encrypted files are verified with the supplied password and left untouched.
 * `skipBackup` omits the new plaintext snapshot; it never deletes older backups.
 */
export async function encryptCdb(
	options: EncryptCdbOptions,
): Promise<CentrsSuccessEnvelope<DevicesEncryptData, DevicesOperationMeta>> {
	const settings = requireEncryptionPassword(resolveDevicesSettings(options));
	const cdbFile = settings.cdbFile.value;
	// Pin even the default path so conversion never implicitly creates a file.
	// A missing default CDB has nothing to convert: `init --encrypt` starts one.
	if (
		settings.cdbFile.source.kind === "default" &&
		!(await Bun.file(cdbFile).exists())
	) {
		await resolveCdbTarget(cdbFile);
		throw new CentrsError({
			code: "cdb/not-found",
			summary: `No CDB at the default path to encrypt: ${cdbFile}`,
			remediation:
				"Run `centrs devices init --encrypt` with the same CDB key to start an encrypted CDB there. A first `devices add` with the key configured also creates it encrypted.",
			context: { cdbFile },
		});
	}
	const cdb = await loadCdb({ ...options, cdbFile });
	let backupPath: string | undefined;
	if (!cdb.encrypted) {
		try {
			const written = await writeWinBoxCdb(
				cdbFile,
				cdb.entries.map((entry) => entry.record),
				{
					encryptWith: { password: settings.cdbPassword.value },
					backupRetention: -1,
					skipBackup: options.skipBackup === true,
					expectedRevision: cdb.revision,
					...(options.lock ? { lock: options.lock } : {}),
				},
			);
			backupPath = written.backupPath;
		} catch (cause) {
			// A stale snapshot or a held lock keeps its own actionable code.
			if (cause instanceof CentrsError) throw cause;
			throw new CentrsError({
				code: "cdb/encrypt-failed",
				summary: `Could not encrypt the CDB at ${cdbFile}.`,
				remediation:
					"Check directory permissions and available disk space; retain the original and any backups before retrying.",
				context: { cdbFile },
				cause,
			});
		}
	}
	return {
		ok: true,
		data: {
			cdbFile,
			encrypted: true,
			changed: !cdb.encrypted,
			recordCount: cdb.entries.length,
			...(backupPath ? { backupPath } : {}),
		},
		warnings: [
			...cdb.warnings.filter(
				(warning) => warning.code !== "cdb/password-not-needed",
			),
			{
				code: "cdb/plaintext-backups",
				message:
					"Backups may contain plaintext credentials. Encryption protects only the active CDB; no backups were deleted or encrypted.",
			},
		],
		tips: [],
		meta: devicesMeta("encrypt", settings),
	};
}

/**
 * The open-CDB warning for a configured but unneeded password. A file source
 * is not read; the message says whether it exists, so a missing secret mount
 * is visible without failing work that needs no key (#672).
 */
function cdbPasswordNotNeeded(settings: DevicesSettings): DevicesWarning {
	const { file } = settings.cdbPassword;
	const where = cdbPasswordWhere(settings);
	if (file === undefined) {
		return {
			code: "cdb/password-not-needed",
			message: `A CDB password was given (${where}) but the CDB is not encrypted; the password was ignored.`,
		};
	}
	const exists = secretFileExists(file);
	return {
		code: "cdb/password-not-needed",
		message: exists
			? `${where} names ${file}, but the CDB is not encrypted; the file was not read.`
			: `${where} names ${file}, which does not exist; the CDB is not encrypted, so no key was needed.`,
		context: { source: where, path: file, exists },
	};
}

export async function loadCdb(options: LoadCdbOptions): Promise<LoadedCdb> {
	assertCdbFileFlag(options.cdbFile);
	let settings = resolveDevicesSettings(options);
	const warnings: DevicesWarning[] = [];

	const file = Bun.file(settings.cdbFile.value);
	if (!(await file.exists())) {
		// At the default path with no explicit --cdb-file/env override, a missing
		// CDB is the first-run case, not an error: it reads as an empty CDB and
		// nothing is written (#690). A read never leaves a file behind; the
		// first mutation creates it, encrypted when a CDB key is configured
		// (see `persistRecords`). An explicit missing path stays an error (typo
		// protection).
		if (settings.cdbFile.source.kind === "default") {
			return {
				entries: [],
				settings,
				warnings,
				encrypted: false,
				revision: WINBOX_CDB_ABSENT_REVISION,
			};
		} else {
			// A broken symlink says so instead: `init` would refuse it.
			await resolveCdbTarget(settings.cdbFile.value);
			throw new CentrsError({
				code: "cdb/not-found",
				summary: `CDB file not found: ${settings.cdbFile.value}`,
				remediation: `To start a new CDB there, run \`centrs devices init --cdb-file ${settings.cdbFile.value}\`. Otherwise check the path; an explicit --cdb-file, CENTRS_CDB_FILE or \`cdb-file\` setting is never created implicitly.`,
				context: { cdbFile: settings.cdbFile.value },
			});
		}
	}

	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(await file.arrayBuffer());
	} catch (cause) {
		throw new CentrsError({
			code: "cdb/unreadable",
			summary: `The CDB file ${settings.cdbFile.value} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}.`,
			remediation:
				"Check the file's owner and permissions, then retry as a user who can read it.",
			context: { cdbFile: settings.cdbFile.value },
			cause,
		});
	}
	let parsed: ReturnType<typeof parseWinBoxCdb>;
	try {
		parsed = parseWinBoxCdb(bytes);
	} catch (cause) {
		throw new CentrsError({
			code: "cdb/parse-failed",
			summary:
				cause instanceof Error ? cause.message : "Failed to parse CDB file.",
			remediation:
				"Verify the file is a WinBox CDB and not truncated; restore from a backup if necessary.",
			context: {
				cdbFile: settings.cdbFile.value,
				...winBoxCdbParseErrorContext(cause),
			},
			cause,
		});
	}

	let openBytes: Uint8Array;
	if (parsed.mode === "open") {
		if (settings.cdbPassword.provided) {
			warnings.push(cdbPasswordNotNeeded(settings));
		}
		openBytes = bytes;
	} else {
		if (!settings.cdbPassword.provided) {
			throw new CentrsError({
				code: "cdb/password-required",
				summary: "CDB is encrypted; a CDB password is required.",
				remediation: `Give the CDB password with one of ${CDB_PASSWORD_SOURCES}.`,
				context: { cdbFile: settings.cdbFile.value },
			});
		}
		settings = readCdbPasswordFile(settings);
		try {
			openBytes = decryptCdb(parsed, settings.cdbPassword.value);
		} catch (cause) {
			if (cause instanceof WinBoxCdbWrongPasswordError) {
				throw new CentrsError({
					code: "cdb/decrypt-failed",
					summary:
						"CDB decryption produced an invalid open-CDB magic; the password is likely wrong.",
					remediation: `Re-check the CDB password from ${cdbPasswordWhere(settings)} against the value used when the CDB was saved.`,
					context: { cdbFile: settings.cdbFile.value },
					cause,
					causeData: { reason: "open-magic-mismatch" },
				});
			}
			throw new CentrsError({
				code: "cdb/decrypt-failed",
				summary:
					cause instanceof Error
						? cause.message
						: "Failed to decrypt CDB file.",
				remediation: `Verify the CDB password from ${cdbPasswordWhere(settings)} is correct and the file is a WinBox-encrypted CDB.`,
				context: { cdbFile: settings.cdbFile.value },
				cause,
			});
		}
	}

	let entries: WinBoxCdbEntry[];
	try {
		const openFile = parseWinBoxCdb(openBytes);
		if (openFile.mode !== "open") {
			throw new CentrsError({
				code: "cdb/parse-failed",
				summary: "Decrypted CDB did not parse as an open file.",
				remediation:
					"Re-check --cdb-password; the bytes after decryption are malformed.",
				context: { cdbFile: settings.cdbFile.value },
			});
		}
		entries = decodeWinBoxCdbEntries(openFile);
	} catch (cause) {
		if (cause instanceof CentrsError) {
			throw cause;
		}
		throw new CentrsError({
			code: "cdb/parse-failed",
			summary:
				cause instanceof Error
					? cause.message
					: "Failed to decode the decrypted CDB.",
			remediation:
				"Re-check --cdb-password; the bytes after decryption are malformed.",
			context: {
				cdbFile: settings.cdbFile.value,
				...winBoxCdbParseErrorContext(cause),
			},
			cause,
		});
	}
	for (const entry of entries) {
		const tags = unknownTcodeTags(entry.record);
		if (tags.length > 0) {
			// `passwordSet` reports the password centrs decoded and would dial
			// with. When the undecoded tail may hold one, say so here rather than
			// let `passwordSet: false` read as certain.
			const mayContainPassword =
				passwordBearingRawTailIndex(entry.record) !== -1;
			warnings.push({
				code: "cdb/unknown-field",
				message: `Entry ${entry.target || "(unnamed)"} contains ${tags.length} field(s) with unknown tcodes; preserved verbatim.${mayContainPassword ? " The undecoded bytes may contain the record password, so passwordSet may under-report it." : ""}`,
				context: {
					target: entry.target,
					tags,
					...(mayContainPassword ? { mayContainPassword: true } : {}),
				},
			});
		}
	}

	return {
		entries,
		settings,
		warnings,
		encrypted: parsed.mode === "encrypted",
		revision: winBoxCdbRevisionOf(bytes),
	};
}

function decryptCdb(
	encrypted: EncryptedWinBoxCdbFile,
	password: string,
): Uint8Array {
	return decryptWinBoxCdb(encrypted, password);
}

function unknownTcodeTags(record: WinBoxCdbRecord): readonly number[] {
	const tags: number[] = [];
	for (const field of record.fields) {
		if (field.rawTail) {
			tags.push(field.tag);
		}
	}
	return tags;
}

/** Reserved CDB target supplying fallback creds (mirrors the resolver constant). */
const DEFAULT_RECORD_TARGET = "__default__";

/** Tip for an empty registry — the first-run / no-records-yet pointer. */
function noDevicesTips(entries: readonly WinBoxCdbEntry[]): Tip[] {
	if (entries.length > 0) {
		return [];
	}
	return [
		tip(
			"tip/no-devices",
			"The CDB has no device records yet.",
			"Add one with `centrs devices add <target> --user … --password …`.",
		),
	];
}

/** Tip when a resolved device carries no usable stored credentials. */
function credentialsMissingTips(
	entry: WinBoxCdbEntry,
	entries: readonly WinBoxCdbEntry[],
): Tip[] {
	const hasDefault = entries.some((e) => e.target === DEFAULT_RECORD_TARGET);
	if (entry.password !== "" || entry.savedPassword || hasDefault) {
		return [];
	}
	return [
		tip(
			"tip/credentials-missing",
			`Device "${entry.target}" has no stored password.`,
			"Pass --password at call time, set it with `centrs devices set`, or add a `__default__` record for fallback credentials.",
		),
	];
}

/** One `--where attr=value` device-class clause for `devices list` (exact-match, AND-combined). */
export interface DevicesWhereClause {
	key: string;
	value: string;
}

export interface ListDevicesArgs {
	cdb: LoadedCdb;
	group?: string;
	/** Repeatable `--where attr=value`, AND-combined (constitution: target selection grammar). */
	where?: readonly DevicesWhereClause[];
	/** `--near <lat>,<lon>,<radius>`: keep devices whose GPS is within radius. */
	near?: NearPredicate;
	/** `--bbox <south>,<west>,<north>,<east>`: keep devices whose GPS is in the box. */
	bbox?: BboxPredicate;
}

export function listDevices(
	args: ListDevicesArgs,
): CentrsSuccessEnvelope<readonly DevicesListItem[], DevicesOperationMeta> {
	const warnings = [...args.cdb.warnings];
	let entries = args.cdb.entries;
	let indices = entries.map((_, index) => index);

	// Each selector narrows the working (entries, indices) pair (AND-combined —
	// `devices list` is a *filter* surface, distinct from the fan-out resolver's
	// union). `--where` uses the shared `entryFacts`/`matchesWhere` from
	// `src/resolver/facts.ts`, so the list filter and the fan-out selector match
	// against identical device-class facts.
	const narrow = (keep: (entry: WinBoxCdbEntry) => boolean): void => {
		const filtered: { entry: WinBoxCdbEntry; index: number }[] = [];
		for (let position = 0; position < entries.length; position += 1) {
			const entry = entries[position];
			if (entry && keep(entry)) {
				filtered.push({ entry, index: indices[position] ?? -1 });
			}
		}
		entries = filtered.map((item) => item.entry);
		indices = filtered.map((item) => item.index);
	};

	if (args.group !== undefined) {
		const wanted = args.group;
		narrow((entry) => entry.group === wanted);
		if (entries.length === 0) {
			warnings.push({
				code: "cdb/empty-group",
				message: `No entries matched group "${wanted}".`,
				context: { group: wanted },
			});
		}
	}

	if (args.where && args.where.length > 0) {
		const where = args.where;
		narrow((entry) =>
			matchesWhere(entryFacts(entry.comment, entry.target, entry.group), where),
		);
	}

	if (args.near !== undefined || args.bbox !== undefined) {
		const { near, bbox } = args;
		// Geo predicates union among themselves (near OR bbox, like the fan-out
		// resolver), then AND-compose with group/where above. A geo-less device
		// carries no location and is silently excluded (not an error).
		narrow((entry) => {
			const loc = entryLocation(entry.comment);
			if (loc === undefined) {
				return false;
			}
			return (
				(near !== undefined && matchesNear(loc, near)) ||
				(bbox !== undefined && matchesBbox(loc, bbox))
			);
		});
	}

	const data: DevicesListItem[] = entries.map((entry, position) =>
		entryToListItem(entry, indices[position] ?? -1),
	);

	return {
		ok: true,
		data,
		warnings,
		tips: noDevicesTips(args.cdb.entries),
		meta: devicesMeta("list", args.cdb.settings),
	};
}

export interface ShowDeviceArgs {
	cdb: LoadedCdb;
	target: string;
	explain?: boolean;
	via?: string;
	/**
	 * Disambiguator when `<router>` matches more than one CDB entry. One of:
	 * `user=<name>` or `target=<addr>`. It cannot select between two entries
	 * that share both.
	 */
	match?: string;
	env?: Record<string, string | undefined>;
	/**
	 * Return the record password in cleartext (`--show-password`). Default
	 * `false`: the entry carries `passwordSet` and no `password`, and the
	 * `explain` record has its password field value replaced.
	 */
	showPassword?: boolean;
}

export interface DevicesShowEnvelopeData<
	Entry extends DevicesShowItem = DevicesShowItem,
> {
	entry: Entry;
	record?: WinBoxCdbRecord;
}

/** Placeholder written over a withheld password in an `explain` record. */
export const REDACTED_PASSWORD_VALUE = "<redacted>";

/**
 * Canonical form for `<router>` comparison: a MAC is normalized (case /
 * separator / zero-pad insensitive via {@link normalizeMac}); everything else is
 * compared verbatim after trimming. Used for both `target` and the comment
 * lookup keys so `aa-b-cc-...` and `AA:0B:CC:...` resolve the same record.
 */
function canonicalRouterKey(value: string): string {
	const trimmed = value.trim();
	return normalizeMac(trimmed) ?? trimmed;
}

/**
 * Every identifier a record answers to: its `target` plus the `identity=` /
 * `mac=` / `ip=` comment lookup keys, each canonicalized. See
 * `commands/devices/README.md` (Identity model).
 */
function entryRouterKeys(entry: WinBoxCdbEntry): string[] {
	const keys = [canonicalRouterKey(entry.target)];
	const { lookups } = parseCommentKv(entry.comment);
	for (const value of [lookups.identity, lookups.mac, lookups.ip]) {
		if (value !== undefined && value.trim().length > 0) {
			keys.push(canonicalRouterKey(value));
		}
	}
	return keys;
}

/**
 * Find every CDB entry that `<router>` resolves to — by `target` or by an
 * `identity=` / `mac=` / `ip=` comment lookup key. The candidate set feeds the
 * ambiguity / `--match` selection in {@link showDevice} and the mutation path.
 */
function matchRouter(
	entries: readonly WinBoxCdbEntry[],
	router: string,
): EntryMatch[] {
	const want = canonicalRouterKey(router);
	const matches: EntryMatch[] = [];
	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		if (entry && entryRouterKeys(entry).includes(want)) {
			matches.push({ entry, index });
		}
	}
	return matches;
}

interface RouterMatchSelector {
	user?: string;
	target?: string;
}

/**
 * Parse a `--match` token into a selector: `user=<name>` or `target=<addr>`.
 * Anything else throws `input/invalid-match`, including the record-type tokens
 * (`ipAdmin`, `macTarget`, …) accepted before 0.2.0, which matched WinBox's row
 * number and could pick the wrong record (#734).
 */
export function parseMatchSelector(
	match: string,
	contextTarget: string,
): RouterMatchSelector {
	const eq = match.indexOf("=");
	if (eq > 0) {
		const key = match.slice(0, eq);
		const value = match.slice(eq + 1);
		if (key === "user") {
			return { user: value };
		}
		if (key === "target") {
			return { target: canonicalRouterKey(value) };
		}
		throw new CentrsError({
			code: "input/invalid-match",
			summary: `--match key "${key}" is not supported.`,
			remediation: "Use --match user=<name> or --match target=<addr>.",
			context: { target: contextTarget, match },
		});
	}
	throw new CentrsError({
		code: "input/invalid-match",
		summary: `--match "${match}" is not a selector.`,
		remediation:
			"Use --match user=<name> or --match target=<addr>. Record types such as ipAdmin are no longer accepted.",
		context: { target: contextTarget, match },
	});
}

function applyMatchSelector(
	matches: readonly EntryMatch[],
	selector: RouterMatchSelector,
): EntryMatch[] {
	return matches.filter(({ entry }) => {
		if (selector.user !== undefined && entry.user !== selector.user) {
			return false;
		}
		if (
			selector.target !== undefined &&
			canonicalRouterKey(entry.target) !== selector.target
		) {
			return false;
		}
		return true;
	});
}

function describeMatches(matches: readonly EntryMatch[]): {
	cdbRecordIndex: number;
	target: string;
	user: string;
}[] {
	return matches.map(({ entry, index }) => ({
		cdbRecordIndex: index,
		target: entry.target,
		user: entry.user,
	}));
}

/**
 * The raw CDB record `<router>` resolves to, password included. INTERNAL: for
 * callers that dial or gate on the record (the resolver, the MCP allowlist),
 * never for output. It is deliberately absent from `src/index.ts`; the public
 * {@link showDevice} envelope withholds the password by default (#551).
 */
export interface DeviceRecordLookup {
	entry: WinBoxCdbEntry;
	cdbRecordIndex: number;
	/** CDB load warnings plus the record's comment-kv / `via` warnings. */
	warnings: DevicesWarning[];
	tips: Tip[];
	target: EnvelopeTargetMeta;
}

/**
 * Resolve `<router>` to its raw CDB record (see {@link DeviceRecordLookup}).
 * Same matcher, `--match` selection and errors as {@link showDevice}.
 */
export function lookupDeviceRecord(
	args: Omit<ShowDeviceArgs, "explain" | "showPassword">,
): DeviceRecordLookup {
	const match = requireSingleMatch(args.cdb.entries, args.target, args.match);
	const resolved = resolveDeviceShowTargetMeta(match.entry, match.index, args);
	return {
		entry: match.entry,
		cdbRecordIndex: match.index,
		warnings: [...args.cdb.warnings, ...resolved.warnings],
		tips: credentialsMissingTips(match.entry, args.cdb.entries),
		target: resolved.target,
	};
}

export function showDevice(
	args: ShowDeviceArgs & { showPassword: true },
): CentrsSuccessEnvelope<
	DevicesShowEnvelopeData<DevicesShowItemWithPassword>,
	DevicesOperationMeta
>;
export function showDevice(
	args: ShowDeviceArgs,
): CentrsSuccessEnvelope<DevicesShowEnvelopeData, DevicesOperationMeta>;
export function showDevice(
	args: ShowDeviceArgs,
): CentrsSuccessEnvelope<DevicesShowEnvelopeData, DevicesOperationMeta> {
	const found = lookupDeviceRecord(args);
	const showPassword = args.showPassword === true;
	const data: DevicesShowEnvelopeData = {
		entry: projectShowItem(
			entryToShowItem(found.entry, found.cdbRecordIndex),
			showPassword,
		),
	};
	if (args.explain) {
		data.record = showPassword
			? found.entry.record
			: redactRecordPassword(found.entry.record);
	}

	return {
		ok: true,
		data,
		warnings: found.warnings,
		tips: found.tips,
		meta: devicesMeta("show", args.cdb.settings, found.target),
	};
}

/**
 * The shared output redaction for a device entry (#551): drop `password`, keep
 * `passwordSet`. The CLI, the library envelopes and MCP all return entries
 * through this, so they withhold the secret the same way.
 */
export function redactDeviceEntry(
	entry: DevicesShowItemWithPassword,
): DevicesShowItem {
	const { password, ...rest } = entry;
	return { ...rest, passwordSet: password.length > 0 };
}

function projectShowItem(
	entry: DevicesShowItemWithPassword,
	showPassword: boolean,
): DevicesShowItem {
	return showPassword ? entry : redactDeviceEntry(entry);
}

/**
 * Replace the password field value in an `explain` record. The record is a
 * debugging view of the CDB bytes; it must not become a side door around the
 * entry redaction.
 */
function redactRecordPassword(record: WinBoxCdbRecord): WinBoxCdbRecord {
	const tailIndex = passwordBearingRawTailIndex(record);
	if (tailIndex === -1 && !record.fields.some(isPasswordField)) {
		return record;
	}
	return {
		...record,
		fields: record.fields.map((field, index) => {
			if (index === tailIndex) {
				const length =
					field.value instanceof Uint8Array ? field.value.length : 0;
				return { ...field, value: redactedRawTailValue(length) };
			}
			return isPasswordField(field)
				? { ...field, value: REDACTED_PASSWORD_VALUE }
				: field;
		}),
	};
}

/**
 * Index of a `rawTail` field whose bytes may hold the password, or -1. The
 * decoder folds everything after an unknown tcode into one opaque tail, so
 * when no decoded password field (tag 3) precedes the tail, the password — if
 * the record has one — is somewhere inside those bytes (or the tail is tag 3
 * itself).
 */
function passwordBearingRawTailIndex(record: WinBoxCdbRecord): number {
	for (const [index, field] of record.fields.entries()) {
		if (field.rawTail) {
			return index;
		}
		if (field.tag === winBoxCdbFieldTag.password) {
			return -1;
		}
	}
	return -1;
}

function redactedRawTailValue(length: number): string {
	return `<redacted: ${length} bytes, may contain password>`;
}

function isPasswordField(field: WinBoxCdbField): boolean {
	return (
		field.tag === winBoxCdbFieldTag.password &&
		!field.rawTail &&
		typeof field.value === "string" &&
		field.value.length > 0
	);
}

function entryToListItem(
	entry: WinBoxCdbEntry,
	cdbRecordIndex: number,
): DevicesListItem {
	const parsed = parseCommentKv(entry.comment);
	const sources: Record<string, SettingSource> = {
		target: { kind: "cdb", key: `record:${cdbRecordIndex}:target` },
		user: { kind: "cdb", key: `record:${cdbRecordIndex}:user` },
		group: { kind: "cdb", key: `record:${cdbRecordIndex}:group` },
	};
	const item: DevicesListItem = {
		target: entry.target,
		group: entry.group,
		user: entry.user,
		cdbRecordIndex,
		sources,
	};
	if (parsed.values.source !== undefined) {
		item.source = parsed.values.source;
		sources["source"] = {
			kind: "comment-kv",
			key: `record:${cdbRecordIndex}:source`,
		};
	}
	for (const key of commentKvLookupKeys) {
		const value = parsed.lookups[key];
		// Same non-blank rule as `entryRouterKeys`: never advertise a key that
		// does not resolve.
		if (value !== undefined && value.trim().length > 0) {
			item[key] = value;
			sources[key] = {
				kind: "comment-kv",
				key: `record:${cdbRecordIndex}:${key}`,
			};
		}
	}
	const location = deviceLocation(parseRawCommentFacts(entry.comment));
	if (location !== undefined) {
		item.location = location;
	}
	return item;
}

interface ResolvedDeviceTargetMeta {
	target: EnvelopeTargetMeta;
	warnings: DevicesWarning[];
}

function resolveDeviceShowTargetMeta(
	entry: WinBoxCdbEntry,
	cdbRecordIndex: number,
	args: Pick<ShowDeviceArgs, "target" | "via" | "env">,
): ResolvedDeviceTargetMeta {
	const parsed = parseCommentKv(entry.comment);
	const warnings: DevicesWarning[] = parsed.warnings.map((warning) => ({
		code: warning.code,
		message: warning.message,
		context: warning.context,
	}));
	const sources: Record<string, SettingSource> = {
		target: { kind: "cdb", key: `record:${cdbRecordIndex}:target` },
		user: { kind: "cdb", key: `record:${cdbRecordIndex}:user` },
		password: { kind: "cdb", key: `record:${cdbRecordIndex}:password` },
		group: { kind: "cdb", key: `record:${cdbRecordIndex}:group` },
	};

	const commentVia = parseProtocolOption(
		parsed.values.via,
		"via",
		cdbRecordIndex,
		warnings,
	);
	const envVia = parseProtocolOption(
		args.env?.["CENTRS_VIA"],
		"CENTRS_VIA",
		cdbRecordIndex,
		warnings,
	);
	const cliVia = parseProtocolOption(
		args.via,
		"--via",
		cdbRecordIndex,
		warnings,
	);
	const via = cliVia ?? envVia ?? commentVia;
	if (via !== undefined) {
		sources["via"] =
			cliVia !== undefined
				? { kind: "cli", key: "--via" }
				: envVia !== undefined
					? { kind: "env", key: "CENTRS_VIA" }
					: { kind: "comment-kv", key: `record:${cdbRecordIndex}:via` };
	}
	if (commentVia !== undefined && via !== commentVia) {
		warnings.push({
			code: "cdb/override-applied",
			message: `Device property "via=${commentVia}" was overridden by ${sources["via"]?.kind ?? "a higher-precedence source"}.`,
			context: {
				target: entry.target,
				key: "via",
				commentValue: commentVia,
				winner: via,
				source: sources["via"],
			},
		});
	}
	if (parsed.values.validate !== undefined) {
		sources["validate"] = {
			kind: "comment-kv",
			key: `record:${cdbRecordIndex}:validate`,
		};
	}
	if (parsed.values.source !== undefined) {
		sources["source"] = {
			kind: "comment-kv",
			key: `record:${cdbRecordIndex}:source`,
		};
	}

	const target: EnvelopeTargetMeta = {
		input: args.target,
		target: entry.target,
		resolvedTarget: entry.target,
		host: entry.target,
		identity: parsed.lookups.identity ?? entry.target,
		recordIndex: cdbRecordIndex,
		cdbRecordIndex,
		user: entry.user,
		group: entry.group,
		source: { kind: "cdb", key: `record:${cdbRecordIndex}` },
		sources,
	};
	if (via !== undefined) {
		target.via = via;
	}
	if (parsed.values.validate !== undefined) {
		target.validate = parsed.values.validate !== "false";
	}
	if (parsed.values.source !== undefined) {
		target.discoverySource = parsed.values.source;
	}
	return { target, warnings };
}

function parseProtocolOption(
	value: string | undefined,
	key: string,
	recordIndex: number,
	warnings: DevicesWarning[],
): RouterOsProtocol | undefined {
	if (value === undefined) {
		return undefined;
	}
	const choice = parseVia(value);
	if (choice !== undefined) return choice.protocol;
	warnings.push({
		code: "cdb/invalid-option",
		message: `Device property "${key}=${value}" is invalid (unknown protocol); it is ignored.`,
		context: { key, value, recordIndex },
	});
	return undefined;
}

function entryToShowItem(
	entry: WinBoxCdbEntry,
	cdbRecordIndex: number,
): DevicesShowItemWithPassword {
	const item: DevicesShowItemWithPassword = {
		target: entry.target,
		group: entry.group,
		user: entry.user,
		password: entry.password,
		passwordSet: entry.password.length > 0,
		session: entry.session,
		comment: entry.comment,
		commentMirror: entry.commentMirror,
		profile: entry.profile,
		romonAgent: entry.romonAgent,
		savedPassword: entry.savedPassword,
		flags: entry.flags,
		cdbRecordIndex,
	};
	const location = deviceLocation(parseRawCommentFacts(entry.comment));
	if (location !== undefined) {
		item.location = location;
	}
	return item;
}

export interface ListGroupsArgs {
	cdb: LoadedCdb;
	withMembers?: boolean;
}

export function listGroups(
	args: ListGroupsArgs,
): CentrsSuccessEnvelope<readonly DevicesGroupSummary[], DevicesOperationMeta> {
	const buckets = new Map<string, { entry: WinBoxCdbEntry; index: number }[]>();
	for (let index = 0; index < args.cdb.entries.length; index += 1) {
		const entry = args.cdb.entries[index];
		if (!entry || entry.group === "") {
			continue;
		}
		const bucket = buckets.get(entry.group) ?? [];
		bucket.push({ entry, index });
		buckets.set(entry.group, bucket);
	}

	const sorted = [...buckets.entries()].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	const data: DevicesGroupSummary[] = sorted.map(([group, members]) => {
		const summary: DevicesGroupSummary = {
			group,
			members: members.length,
		};
		if (args.withMembers) {
			summary.memberEntries = members.map(({ entry }) => ({
				target: entry.target,
				user: entry.user,
			}));
		}
		return summary;
	});

	return {
		ok: true,
		data,
		warnings: args.cdb.warnings,
		tips: [],
		meta: devicesMeta("groups", args.cdb.settings),
	};
}

// ---------------------------------------------------------------------------
// Mutation (CDB write) surface
// ---------------------------------------------------------------------------

/**
 * Result payload shared by every mutating devices command. `entry` is the
 * resulting record (absent for `remove`); `preservedUnknownTags` lists any
 * unknown/`rawTail` field tags carried over verbatim from the prior record.
 */
export interface DevicesMutationData<
	Entry extends DevicesShowItem = DevicesShowItem,
> {
	action: "add" | "edit" | "set" | "remove";
	target: string;
	cdbRecordIndex: number;
	replaced: boolean;
	recordCount: number;
	backupPath?: string;
	prunedBackups: readonly string[];
	preservedUnknownTags?: readonly number[];
	/** The resulting record; the password is withheld unless `showPassword`. */
	entry?: Entry;
}

export type DevicesMutationEnvelope<
	Entry extends DevicesShowItem = DevicesShowItem,
> = CentrsSuccessEnvelope<DevicesMutationData<Entry>, DevicesOperationMeta>;

const KNOWN_FIELD_TAGS = new Set<number>(Object.values(winBoxCdbFieldTag));

interface EntryMatch {
	entry: WinBoxCdbEntry;
	index: number;
}

/**
 * Entries whose (target, user) pair matches — the natural CDB record identity
 * (WinBox keys "Save to list" on address + user, so the same address under a
 * different user is a second record, not an update). `target` is canonicalized
 * so a MAC compares case/separator-insensitively; `user` is exact (empty string
 * when unset). See `commands/devices/README.md` (Identity model) and
 * `docs/CONSTITUTION.md` (Identity and CDB).
 */
function matchTargetUser(
	entries: readonly WinBoxCdbEntry[],
	target: string,
	user: string,
): EntryMatch[] {
	const want = canonicalRouterKey(target);
	const matches: EntryMatch[] = [];
	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		if (
			entry &&
			canonicalRouterKey(entry.target) === want &&
			entry.user === user
		) {
			matches.push({ entry, index });
		}
	}
	return matches;
}

/** Fields the canonical builder does not emit and must be preserved verbatim. */
function extraFields(record: WinBoxCdbRecord): readonly WinBoxCdbField[] {
	return record.fields.filter(
		(field) => field.rawTail === true || !KNOWN_FIELD_TAGS.has(field.tag),
	);
}

/**
 * Field-tag order to reuse when REWRITING an existing record. The builder's
 * canonicalFieldOrder is one of several layouts WinBox writes, so reusing it
 * would reshape other records on disk. Deriving the order from the prior record
 * keeps its layout intact. The numeric row id (tag 1 with a non-string value) is
 * dropped because the builder re-emits it unconditionally; rawTail/unknown fields are carried
 * separately via {@link extraFields}. Any tag in `newlySet` that the prior layout
 * lacked is appended so freshly supplied values are still encoded.
 */
function preservedFieldOrder(
	record: WinBoxCdbRecord,
	newlySet: readonly number[] = [],
): readonly number[] {
	const order: number[] = [];
	const seen = new Set<number>();
	for (const field of record.fields) {
		if (field.rawTail === true || !KNOWN_FIELD_TAGS.has(field.tag)) {
			continue;
		}
		if (
			field.tag === winBoxCdbFieldTag.target &&
			typeof field.value !== "string"
		) {
			continue;
		}
		if (!seen.has(field.tag)) {
			seen.add(field.tag);
			order.push(field.tag);
		}
	}
	for (const tag of newlySet) {
		if (!seen.has(tag)) {
			seen.add(tag);
			order.push(tag);
		}
	}
	return order;
}

/**
 * Resolves the saved-password flag for an edit. An explicit `savedPassword`
 * argument wins; otherwise a newly supplied password re-derives the flag from
 * its length, and an unchanged password preserves the prior flag bit (so a
 * comment-only edit never flips it).
 */
function resolveSavedPassword(
	explicit: boolean | undefined,
	newPassword: string | undefined,
	prior: boolean,
): boolean {
	if (explicit !== undefined) {
		return explicit;
	}
	if (newPassword !== undefined) {
		return newPassword.length > 0;
	}
	return prior;
}

function preservedTags(
	fields: readonly WinBoxCdbField[],
): readonly number[] | undefined {
	if (fields.length === 0) {
		return undefined;
	}
	return fields.map((field) => field.tag);
}

/**
 * When the CDB was loaded from encrypted bytes, derive the `encryptWith` option
 * for {@link writeWinBoxCdb} from the password we already have in settings, so
 * the round-trip re-encrypts with the same secret. Returns `undefined` for an
 * open CDB so the writer keeps emitting open bytes.
 *
 * A CDB that does not exist yet (the default path on first run) is created by
 * this write. A configured CDB key (value, env or file) then encrypts it, so a
 * password file set for the CDB is never silently ignored (#690); without one
 * it is created open, as before.
 */
function encryptWithFor(cdb: LoadedCdb): { password: string } | undefined {
	if (cdb.revision === WINBOX_CDB_ABSENT_REVISION) {
		if (!cdb.settings.cdbPassword.provided) return undefined;
		return {
			password: requireEncryptionPassword(cdb.settings).cdbPassword.value,
		};
	}
	if (!cdb.encrypted) {
		return undefined;
	}
	return { password: cdb.settings.cdbPassword.value };
}

/** `--match` compares target and user, so it cannot separate these records. */
export const IDENTICAL_RECORDS_REMEDIATION =
	"These records have the same target and user, so --match cannot tell them apart. If one has its own identity=, mac= or ip= key, pass that as `<router>`; otherwise delete or edit the extra one in WinBox, then re-run.";

function ambiguousTargetError(
	target: string,
	matches: readonly EntryMatch[],
): CentrsError {
	return new CentrsError({
		code: "identity/ambiguous",
		summary: `Target "${target}" matches ${matches.length} CDB entries; refusing to mutate an ambiguous target.`,
		remediation: IDENTICAL_RECORDS_REMEDIATION,
		context: {
			target,
			matches: matches.map(({ entry, index }) => ({
				cdbRecordIndex: index,
				target: entry.target,
				user: entry.user,
			})),
		},
	});
}

/** Attempts {@link retryOnCdbConflict} makes before surfacing `cdb/conflict`. */
export const CDB_CONFLICT_MAX_ATTEMPTS = 5;

/**
 * Run a CDB mutation; on `cdb/conflict`, reload and replay it, up to
 * {@link CDB_CONFLICT_MAX_ATTEMPTS} attempts in total. The CLI, MCP, and
 * `discover --save` use this so independent processes all land their changes:
 * writes are serialized by the CDB lock, so every round has a winner and N
 * simultaneous writers need at most N attempts. The replay re-runs normal
 * validation against the fresh snapshot, so `cdb/already-exists` /
 * `cdb/not-found-target` stay honest. Direct library callers holding an old
 * snapshot get the `cdb/conflict` and decide for themselves.
 */
export async function retryOnCdbConflict<T>(
	cdb: LoadedCdb,
	reload: () => Promise<LoadedCdb>,
	mutate: (cdb: LoadedCdb) => Promise<T>,
	maxAttempts: number = CDB_CONFLICT_MAX_ATTEMPTS,
): Promise<T> {
	let snapshot = cdb;
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await mutate(snapshot);
		} catch (error) {
			if (
				!(error instanceof CentrsError) ||
				error.code !== "cdb/conflict" ||
				attempt >= maxAttempts
			) {
				throw error;
			}
		}
		// Jitter so replaying writers do not re-collide in lockstep.
		await Bun.sleep(Math.random() * 20 * attempt);
		snapshot = await reload();
	}
}

/** Persist a mutation against its loaded revision and build the shared result. */
async function persistRecords(
	cdb: LoadedCdb,
	records: readonly WinBoxCdbRecord[],
	options: WriteWinBoxCdbOptions | undefined,
	action: DevicesMutationData["action"],
	target: string,
	cdbRecordIndex: number,
	replaced: boolean,
	resultEntry: DevicesShowItem | undefined,
	preserved: readonly number[] | undefined,
	warnings: readonly DevicesWarning[],
): Promise<DevicesMutationEnvelope> {
	const encryptWith = encryptWithFor(cdb);
	// Every mutation is checked against the revision it was loaded from, under
	// the CDB lock: a stale snapshot fails `cdb/conflict` instead of silently
	// dropping another writer's change (#581).
	const writeOptions: WriteWinBoxCdbOptions = {
		...(options ?? {}),
		...(encryptWith ? { encryptWith } : {}),
		expectedRevision: cdb.revision,
	};
	const creating = cdb.revision === WINBOX_CDB_ABSENT_REVISION;
	let written: Awaited<ReturnType<typeof writeWinBoxCdb>>;
	try {
		written = await writeWinBoxCdb(
			cdb.settings.cdbFile.value,
			records,
			writeOptions,
		);
	} catch (cause) {
		// A lock or conflict keeps its own code. A filesystem error on the write
		// that would create the default CDB is a create failure, not a usage
		// error.
		if (!creating || cause instanceof CentrsError) throw cause;
		throw new CentrsError({
			code: "cdb/create-failed",
			summary: `Could not create a CDB at ${cdb.settings.cdbFile.value}.`,
			remediation:
				"Check that ~/.config/tikoci (or its parent) is writable, or pass --cdb-file PATH to a CDB you created with `centrs devices init --cdb-file PATH`.",
			context: { cdbFile: cdb.settings.cdbFile.value },
			cause,
		});
	}
	const createdWarnings: readonly DevicesWarning[] = !creating
		? warnings
		: [
				...warnings,
				{
					code: "cdb/created",
					message: `No CDB was at the default path; this ${action} created ${writeOptions.encryptWith ? "an encrypted" : "an open"} CDB at ${cdb.settings.cdbFile.value}.`,
					context: {
						cdbFile: cdb.settings.cdbFile.value,
						encrypted: writeOptions.encryptWith !== undefined,
					},
				},
			];
	const allWarnings: readonly DevicesWarning[] =
		written.leftoverTempPath === undefined
			? createdWarnings
			: [
					...createdWarnings,
					tempFileLeftWarning(
						cdb.settings.cdbFile.value,
						written.leftoverTempPath,
					),
				];
	const data: DevicesMutationData = {
		action,
		target,
		cdbRecordIndex,
		replaced,
		recordCount: written.recordCount,
		prunedBackups: written.prunedBackups,
	};
	if (written.backupPath !== undefined) {
		data.backupPath = written.backupPath;
	}
	if (preserved !== undefined) {
		data.preservedUnknownTags = preserved;
	}
	if (resultEntry !== undefined) {
		data.entry = resultEntry;
	}
	return {
		ok: true,
		data,
		warnings: allWarnings,
		tips: [],
		meta: devicesMeta(action, cdb.settings),
	};
}

const ALLOWLIST_SET = new Set<string>(commentKvAllowlist);
const RESERVED_SET = new Set<string>(commentKvReservedKeys);
const LOOKUP_SET = new Set<string>(commentKvLookupKeys);
const GEO_SET = new Set<string>(commentKvGeoKeys);

/**
 * The `usage/not-implemented` error raised by `devices edit`, whose interactive
 * (clack/TUI) editor is reserved for the future. Field/metadata changes go
 * through `devices set`. Shared by the CLI and MCP so both surfaces agree.
 */
export function editInteractiveOnlyError(): CentrsError {
	return new CentrsError({
		code: "usage/not-implemented",
		summary:
			"`devices edit` is the interactive editor, which is not implemented yet.",
		remediation:
			"Use `centrs devices set <target> [--user …] [--password …] [k=v …]` for non-interactive field and metadata changes.",
	});
}

/**
 * Validate + (for the one enum field) normalize a single geo update's value.
 * `lat`/`lon`/`altitude` are validated but returned verbatim (stored exactly
 * as typed); `altitude-type` is validated AND canonicalized to upper case,
 * since it is a closed two-value enum rather than a freeform/numeric field
 * (see `src/resolver/geo.ts`). Throws `input/invalid-coordinate` /
 * `input/invalid-altitude` on a bad value; a `value: null` removal passes
 * through untouched (nothing to validate).
 */
function normalizeGeoUpdate(update: CommentKvUpdate): CommentKvUpdate {
	if (update.value === null) {
		return update;
	}
	switch (update.key) {
		case "lat":
			parseLatLon(update.value, "lat");
			return update;
		case "lon":
			parseLatLon(update.value, "lon");
			return update;
		case "altitude":
			parseAltitude(update.value);
			return update;
		case "altitude-type":
			return { key: update.key, value: parseAltitudeType(update.value) };
		default:
			return update;
	}
}

/**
 * `lat`/`lon` must land together: setting one without the other, when the
 * other is not already on the record, is `input/incomplete-gps` (also catches
 * removing one half of an existing pair). Checked against the MERGE of
 * `baseComment` (the record's existing comment for `set`, or the base
 * `--comment` for `add`) and `updates`, so an already-complete record editing
 * an unrelated key never trips this.
 */
function validateGeoPairing(
	baseComment: string,
	updates: readonly CommentKvUpdate[],
	target: string,
): void {
	const priorFacts = parseRawCommentFacts(baseComment);
	let lat = priorFacts["lat"];
	let lon = priorFacts["lon"];
	for (const update of updates) {
		if (update.key === "lat") {
			lat = update.value === null ? undefined : update.value;
		} else if (update.key === "lon") {
			lon = update.value === null ? undefined : update.value;
		}
	}
	const hasLat = lat !== undefined;
	const hasLon = lon !== undefined;
	if (hasLat === hasLon) {
		return;
	}
	throw new CentrsError({
		code: "input/incomplete-gps",
		summary: `Target "${target}" would end up with only ${hasLat ? "lat" : "lon"} set; lat and lon must be set together.`,
		remediation:
			"Pass both --lat and --lon (or lat=... and lon=... together), or use --gps <lat>,<lon>[,<altitude>[,<altitude-type>]] to set both at once.",
		context: { target, hasLat, hasLon },
	});
}

/**
 * Validate the `k=v` comment positionals shared by `add` and `set`. First-class
 * CDB fields are reserved and throw `cdb/reserved-key` (use the matching flag);
 * tokens outside the recognized override + lookup + geo keys throw
 * `cdb/unknown-option` under `strict`, else append a `cdb/unknown-option`
 * warning. Removing an unknown key (`value: null`) is always allowed. Recognized keys (allowlist overrides, `identity`/`mac`/`ip`
 * lookups, `lat`/`lon`/`altitude`/`altitude-type` geo facts) pass silently.
 * Geo values are further validated (range/enum) and checked for `lat`/`lon`
 * pairing via `src/resolver/geo.ts`; returns the updates with `altitude-type`
 * normalized to its canonical upper-case form (the only geo field that is not
 * stored verbatim — see `normalizeGeoUpdate`).
 */
function validateCommentKvUpdates(
	updates: readonly CommentKvUpdate[],
	target: string,
	strict: boolean | undefined,
	warnings: DevicesWarning[],
	baseComment = "",
): CommentKvUpdate[] {
	const reserved = updates
		.map((update) => update.key)
		.filter((key) => RESERVED_SET.has(key));
	if (reserved.length > 0) {
		throw new CentrsError({
			code: "cdb/reserved-key",
			summary: `Cannot set ${reserved.join(", ")} as key=value: ${reserved.length === 1 ? "it is a record field with its own flag" : "they are record fields with their own flags"}.`,
			remediation: `Set ${reserved.join(", ")} with the matching flag (--user, --password-stdin, --group, --profile, --session). key=value is for device properties: ${commentKvAllowlist.join(", ")}, plus identity/mac/ip/${commentKvGeoKeys.join("/")}.`,
			context: { target, reservedKeys: reserved },
		});
	}

	const normalized = updates.map((update) =>
		GEO_SET.has(update.key) ? normalizeGeoUpdate(update) : update,
	);

	for (const { key, value } of updates) {
		if (ALLOWLIST_SET.has(key) || LOOKUP_SET.has(key) || GEO_SET.has(key)) {
			continue;
		}
		// Removing an unknown key (`key=` → `value: null`) only cleans the
		// comment up, so `--strict` allows it and no warning is due (#623).
		// Only adding or changing an unknown key is refused.
		if (value === null) {
			continue;
		}
		if (strict) {
			throw new CentrsError({
				code: "cdb/unknown-option",
				summary: `"${key}" is not a centrs device property; rejected under --strict.`,
				remediation: `Drop --strict to write it verbatim, or use a device property: ${[...commentKvAllowlist, ...commentKvLookupKeys, ...commentKvGeoKeys].join(", ")}.`,
				context: { target, key },
			});
		}
		warnings.push({
			code: "cdb/unknown-option",
			message: `"${key}" is not a centrs device property; it is saved verbatim but has no effect. To change a RouterOS setting, use \`centrs execute\`.`,
			context: { target, key },
		});
	}

	// Only enforce lat/lon pairing when THIS update actually touches a coordinate
	// (add or remove). Otherwise an unrelated `set timeout=…` on a record that
	// already carries a legacy/hand-edited incomplete pair would spuriously fail
	// with `input/incomplete-gps`; leave a pre-existing pair untouched.
	if (
		normalized.some((update) => update.key === "lat" || update.key === "lon")
	) {
		validateGeoPairing(baseComment, normalized, target);
	}
	return normalized;
}

export interface AddDeviceArgs {
	cdb: LoadedCdb;
	target: string;
	user?: string;
	password?: string;
	group?: string;
	profile?: string;
	session?: string;
	comment?: string;
	/** `k=v` comment positionals upserted on top of `comment` (symmetric with set). */
	commentKvUpdates?: readonly CommentKvUpdate[];
	savedPassword?: boolean;
	force?: boolean;
	strict?: boolean;
	writeOptions?: WriteWinBoxCdbOptions;
	/** Return the stored password in `data.entry` (`--show-password`). Default `false`. */
	showPassword?: boolean;
}

export function addDevice(
	args: AddDeviceArgs & { showPassword: true },
): Promise<DevicesMutationEnvelope<DevicesShowItemWithPassword>>;
export function addDevice(
	args: AddDeviceArgs,
): Promise<DevicesMutationEnvelope>;
export async function addDevice(
	args: AddDeviceArgs,
): Promise<DevicesMutationEnvelope> {
	const user = args.user ?? "";
	const matches = matchTargetUser(args.cdb.entries, args.target, user);
	if (matches.length > 1) {
		throw ambiguousTargetError(args.target, matches);
	}
	const existing = matches[0];
	if (existing && !args.force) {
		throw new CentrsError({
			code: "cdb/already-exists",
			summary: `A CDB entry for target "${args.target}" under user "${user}" already exists.`,
			remediation:
				"Pass --force to overwrite it, add it under a different --user, or use `centrs devices set` to change fields.",
			context: { target: args.target, user, cdbRecordIndex: existing.index },
		});
	}

	const warnings: DevicesWarning[] = [...args.cdb.warnings];
	const updates = validateCommentKvUpdates(
		args.commentKvUpdates ?? [],
		args.target,
		args.strict,
		warnings,
		args.comment ?? "",
	);
	const comment =
		updates.length > 0 || args.comment !== undefined
			? applyCommentKv(args.comment ?? "", updates)
			: undefined;

	const carried = existing ? extraFields(existing.entry.record) : [];
	// Validate the logical record against the canonical schema before rendering
	// it to CDB bytes — a blank target or wrong field type fails here for every
	// caller (CLI, MCP, direct API), not just the CLI's own guards.
	const validated = parseDeviceRecord({
		target: args.target,
		user: args.user,
		password: args.password,
		session: args.session,
		comment,
		group: args.group,
		profile: args.profile,
		savedPassword: args.savedPassword,
	});
	const record = buildWinBoxCdbEntryRecord({
		rowId: existing?.entry.rowId ?? nextWinBoxCdbRowId(args.cdb.entries),
		target: validated.target,
		user: validated.user,
		password: validated.password,
		session: validated.session,
		comment,
		group: validated.group,
		profile: validated.profile,
		savedPassword: validated.savedPassword,
		extraFields: carried.length > 0 ? carried : undefined,
	});

	const records = args.cdb.entries.map((entry) => entry.record);
	let cdbRecordIndex: number;
	if (existing) {
		records[existing.index] = record;
		cdbRecordIndex = existing.index;
	} else {
		cdbRecordIndex = records.length;
		records.push(record);
	}

	const preserved = preservedTags(carried);
	appendUnknownFieldWarning(warnings, args.cdb.settings, preserved);
	return persistRecords(
		args.cdb,
		records,
		args.writeOptions,
		"add",
		args.target,
		cdbRecordIndex,
		existing !== undefined,
		projectShowItem(
			entryToShowItem(decodeWinBoxCdbEntry(record), cdbRecordIndex),
			args.showPassword === true,
		),
		preserved,
		warnings,
	);
}

export interface SetDeviceArgs {
	cdb: LoadedCdb;
	target: string;
	/** Disambiguator passed through to `requireSingleMatch`. */
	match?: string;
	/** `k=v` comment positionals (overrides + identity/mac/ip lookups). */
	updates?: readonly CommentKvUpdate[];
	user?: string;
	password?: string;
	group?: string;
	profile?: string;
	session?: string;
	savedPassword?: boolean;
	strict?: boolean;
	writeOptions?: WriteWinBoxCdbOptions;
	/** Return the stored password in `data.entry` (`--show-password`). Default `false`. */
	showPassword?: boolean;
}

/**
 * Modify an existing CDB record (the `set` verb). Symmetric with {@link addDevice}:
 * first-class fields change via flags, comment override/lookup keys via `k=v`
 * positionals. Resolves `<router>` (target or lookup key) to a single record via
 * `requireSingleMatch`; a missing target throws `cdb/not-found-target`.
 * Unchanged fields and the comment's free-form prose are preserved verbatim.
 */
export function setDevice(
	args: SetDeviceArgs & { showPassword: true },
): Promise<DevicesMutationEnvelope<DevicesShowItemWithPassword>>;
export function setDevice(
	args: SetDeviceArgs,
): Promise<DevicesMutationEnvelope>;
export async function setDevice(
	args: SetDeviceArgs,
): Promise<DevicesMutationEnvelope> {
	const match = requireSingleMatch(args.cdb.entries, args.target, args.match);
	const prior = match.entry;
	if (args.user !== undefined && args.user !== prior.user) {
		// A second record with this (target, user) could not be selected again.
		const collisions = matchTargetUser(
			args.cdb.entries,
			prior.target,
			args.user,
		);
		const taken = collisions[0];
		if (taken) {
			throw new CentrsError({
				code: "cdb/already-exists",
				summary: `A CDB entry for target "${prior.target}" under user "${args.user}" already exists.`,
				remediation:
					collisions.length > 1
						? IDENTICAL_RECORDS_REMEDIATION
						: "Edit that entry with `centrs devices set` and --match user=<name>, or remove one of the two first.",
				context: {
					target: prior.target,
					user: args.user,
					cdbRecordIndex: taken.index,
				},
			});
		}
	}
	const warnings: DevicesWarning[] = [...args.cdb.warnings];
	const updates = validateCommentKvUpdates(
		args.updates ?? [],
		args.target,
		args.strict,
		warnings,
		prior.comment,
	);

	const comment = applyCommentKv(prior.comment, updates);
	const carried = extraFields(prior.record);

	const newlySet: number[] = [];
	if (args.user !== undefined) newlySet.push(winBoxCdbFieldTag.user);
	if (args.password !== undefined) newlySet.push(winBoxCdbFieldTag.password);
	if (args.session !== undefined) newlySet.push(winBoxCdbFieldTag.session);
	if (args.group !== undefined) newlySet.push(winBoxCdbFieldTag.group);
	if (args.profile !== undefined) newlySet.push(winBoxCdbFieldTag.profile);
	if (updates.length > 0) {
		newlySet.push(winBoxCdbFieldTag.comment, winBoxCdbFieldTag.commentMirror);
	}

	const savedPassword = resolveSavedPassword(
		args.savedPassword,
		args.password,
		prior.savedPassword,
	);
	// Validate the merged record (prior fields + this edit) against the canonical
	// schema, to catch a wrong field type from a non-CLI caller.
	parseDeviceRecord({
		target: prior.target,
		user: args.user ?? prior.user,
		password: args.password ?? prior.password,
		session: args.session ?? prior.session,
		comment,
		group: args.group ?? prior.group,
		profile: args.profile ?? (prior.profile || undefined),
		savedPassword,
	});
	const record = buildWinBoxCdbEntryRecord({
		rowId: prior.rowId,
		target: prior.target,
		user: args.user ?? prior.user,
		password: args.password ?? prior.password,
		session: args.session ?? prior.session,
		comment,
		group: args.group ?? prior.group,
		profile: args.profile ?? (prior.profile || undefined),
		romonAgent: prior.romonAgent || undefined,
		savedPassword,
		fieldOrder: preservedFieldOrder(prior.record, newlySet),
		declaredFieldCount: prior.record.declaredFieldCount,
		extraFields: carried.length > 0 ? carried : undefined,
	});

	const records = args.cdb.entries.map((entry) => entry.record);
	records[match.index] = record;

	const preserved = preservedTags(carried);
	appendUnknownFieldWarning(warnings, args.cdb.settings, preserved);
	return persistRecords(
		args.cdb,
		records,
		args.writeOptions,
		"set",
		args.target,
		match.index,
		true,
		projectShowItem(
			entryToShowItem(decodeWinBoxCdbEntry(record), match.index),
			args.showPassword === true,
		),
		preserved,
		warnings,
	);
}

export interface RemoveDeviceArgs {
	cdb: LoadedCdb;
	target: string;
	/** Disambiguator passed through to `requireSingleMatch`. */
	match?: string;
	writeOptions?: WriteWinBoxCdbOptions;
}

export async function removeDevice(
	args: RemoveDeviceArgs,
): Promise<DevicesMutationEnvelope> {
	const match = requireSingleMatch(args.cdb.entries, args.target, args.match);
	const records = args.cdb.entries
		.map((entry) => entry.record)
		.filter((_, index) => index !== match.index);

	return persistRecords(
		args.cdb,
		records,
		args.writeOptions,
		"remove",
		args.target,
		match.index,
		false,
		undefined,
		undefined,
		[...args.cdb.warnings],
	);
}

/**
 * Resolve `<router>` to exactly one CDB entry — the shared selection used by
 * `show` and the mutating verbs (`set`/`remove`). Matches by `target` or an
 * `identity=`/`mac=`/`ip=` lookup key, then narrows duplicates with the optional
 * `--match` selector (`user=`/`target=`). Throws
 * `cdb/not-found-target`, `identity/no-match`, or `identity/ambiguous`.
 */
function requireSingleMatch(
	entries: readonly WinBoxCdbEntry[],
	router: string,
	match?: string,
): EntryMatch {
	// Before the lookup, so a bad selector is reported even for an unsaved target.
	const selector =
		match === undefined ? undefined : parseMatchSelector(match, router);
	const matches = matchRouter(entries, router);
	if (matches.length === 0) {
		throw new CentrsError({
			code: "cdb/not-found-target",
			summary: `No CDB entry matches "${router}".`,
			remediation:
				"Run `centrs devices list` to see the available targets; `<router>` resolves by target, identity=, mac=, or ip=. Check spelling and address family.",
			context: { target: router },
		});
	}

	let selected = matches;
	if (selector !== undefined) {
		selected = applyMatchSelector(matches, selector);
		if (selected.length === 0) {
			throw new CentrsError({
				code: "identity/no-match",
				summary: `"${router}" has no CDB entry matching --match "${match}".`,
				remediation:
					"Run `centrs devices list` to see each candidate's target and user, then pass a --match that exists.",
				context: { target: router, match, matches: describeMatches(matches) },
			});
		}
	}

	if (selected.length > 1) {
		const pairs = new Set(
			selected.map(({ entry }) =>
				JSON.stringify([canonicalRouterKey(entry.target), entry.user]),
			),
		);
		throw new CentrsError({
			code: "identity/ambiguous",
			summary: `"${router}" matches ${selected.length} CDB entries.`,
			remediation:
				pairs.size === 1
					? IDENTICAL_RECORDS_REMEDIATION
					: "Re-run with --match user=<name> or --match target=<addr> to select among the duplicates, or remove the duplicate CDB entry.",
			context: { target: router, matches: describeMatches(selected) },
		});
	}

	const match0 = selected[0];
	if (!match0) {
		throw new CentrsError({
			code: "internal/unreachable",
			summary: "Match list collapsed unexpectedly.",
		});
	}
	return match0;
}

function appendUnknownFieldWarning(
	warnings: DevicesWarning[],
	settings: DevicesSettings,
	preserved: readonly number[] | undefined,
): void {
	if (preserved && preserved.length > 0) {
		warnings.push({
			code: "cdb/unknown-field",
			message: `Preserved ${preserved.length} unknown CDB field(s) verbatim on the rewritten record.`,
			context: { cdbFile: settings.cdbFile.value, tags: preserved },
		});
	}
}

export function buildDevicesErrorEnvelope(
	command: DevicesCommand,
	settings: DevicesSettings,
	warnings: readonly DevicesWarning[],
	error: unknown,
): CentrsEnvelope<never, DevicesOperationMeta> {
	const centrsError =
		error instanceof CentrsError
			? error
			: new CentrsError({
					code: "internal/devices-failed",
					summary: error instanceof Error ? error.message : String(error),
					cause: error,
				});
	return {
		ok: false,
		error: serializeCentrsError(centrsError),
		warnings,
		tips: [],
		meta: devicesMeta(command, settings),
	};
}

export type DevicesOutputFormat = "text" | "json" | "yaml";
export const devicesOutputFormats: readonly DevicesOutputFormat[] = [
	"text",
	"json",
	"yaml",
];

export function renderDevicesEnvelope(
	envelope: DevicesEnvelope<unknown>,
	format: DevicesOutputFormat,
): string {
	if (format === "json") {
		return JSON.stringify(envelope, jsonReplacer, 2);
	}
	if (format === "yaml") {
		return renderYaml(envelope);
	}
	return renderText(envelope);
}

function jsonReplacer(_key: string, value: unknown): unknown {
	if (value instanceof Uint8Array) {
		return { $bytes: Array.from(value) };
	}
	return value;
}

function renderYaml(value: unknown, indent = ""): string {
	if (value === null || value === undefined) {
		return `${indent}null`;
	}
	if (typeof value === "string") {
		return JSON.stringify(value);
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	if (value instanceof Uint8Array) {
		return `[${Array.from(value).join(", ")}]`;
	}
	if (Array.isArray(value)) {
		if (value.length === 0) {
			return "[]";
		}
		return value
			.map((item) => `${indent}- ${renderYamlInline(item, `${indent}  `)}`)
			.join("\n");
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) {
			return "{}";
		}
		return entries
			.map(([k, v]) => {
				const inline = renderYamlInline(v, `${indent}  `);
				if (inline.includes("\n")) {
					return `${indent}${k}:\n${inline}`;
				}
				return `${indent}${k}: ${inline}`;
			})
			.join("\n");
	}
	return String(value);
}

function renderYamlInline(value: unknown, indent: string): string {
	if (Array.isArray(value) || (value !== null && typeof value === "object")) {
		return `\n${renderYaml(value, indent)}`;
	}
	return renderYaml(value, indent);
}

function renderText(envelope: DevicesEnvelope<unknown>): string {
	const lines: string[] = [];
	if (!envelope.ok) {
		return formatCentrsErrorText(envelope.error);
	}

	switch (envelope.meta.operation?.command) {
		case "init": {
			const data = envelope.data as DevicesInitData;
			lines.push(
				data.created
					? `created ${data.cdbFile}`
					: `exists ${data.cdbFile} (${data.recordCount} record(s))`,
			);
			lines.push(`encrypted:     ${data.encrypted}`);
			break;
		}
		case "encrypt": {
			const data = envelope.data as DevicesEncryptData;
			lines.push(
				data.changed
					? `encrypted ${data.cdbFile}`
					: `verified encrypted ${data.cdbFile} (unchanged)`,
			);
			lines.push(`records:       ${data.recordCount}`);
			if (data.backupPath) lines.push(`backup:        ${data.backupPath}`);
			break;
		}
		case "list":
			renderListText(lines, envelope.data as readonly DevicesListItem[]);
			break;
		case "show":
			renderShowText(lines, envelope.data as DevicesShowEnvelopeData);
			break;
		case "groups":
			renderGroupsText(lines, envelope.data as readonly DevicesGroupSummary[]);
			break;
		case "add":
		case "edit":
		case "set":
		case "remove":
			renderMutationText(lines, envelope.data as DevicesMutationData);
			break;
	}

	return lines.join("\n");
}

function renderMutationText(lines: string[], data: DevicesMutationData): void {
	const verb =
		data.action === "remove" ? "removed" : data.replaced ? "updated" : "added";
	lines.push(`${verb} ${data.target} (cdb-index ${data.cdbRecordIndex})`);
	lines.push(`records:       ${data.recordCount}`);
	if (data.backupPath) {
		lines.push(`backup:        ${data.backupPath}`);
	}
	if (data.prunedBackups.length > 0) {
		lines.push(`pruned-backups: ${data.prunedBackups.length}`);
	}
	if (data.preservedUnknownTags && data.preservedUnknownTags.length > 0) {
		lines.push(
			`preserved-unknown-tags: ${data.preservedUnknownTags.join(", ")}`,
		);
	}
	if (data.entry) {
		lines.push(`user:          ${data.entry.user || "-"}`);
		lines.push(passwordLine(data.entry));
		lines.push(`group:         ${data.entry.group || "-"}`);
		lines.push(`comment:       ${data.entry.comment || "-"}`);
	}
}

function renderListText(
	lines: string[],
	items: readonly DevicesListItem[],
): void {
	if (items.length === 0) {
		lines.push("(no entries)");
		return;
	}
	lines.push(["INDEX", "TARGET", "IDENTITY", "USER", "GROUP"].join("\t"));
	for (const item of items) {
		lines.push(
			[
				String(item.cdbRecordIndex),
				item.target,
				item.identity || "-",
				item.user || "-",
				item.group || "-",
			].join("\t"),
		);
	}
}

function renderShowText(lines: string[], data: DevicesShowEnvelopeData): void {
	const entry = data.entry;
	lines.push(`target:        ${entry.target}`);
	lines.push(`cdb-index:     ${entry.cdbRecordIndex}`);
	lines.push(`user:          ${entry.user || "-"}`);
	lines.push(passwordLine(entry));
	lines.push(`saved-password: ${entry.savedPassword ? "yes" : "no"}`);
	lines.push(`group:         ${entry.group || "-"}`);
	lines.push(`profile:       ${entry.profile || "-"}`);
	lines.push(`session:       ${entry.session || "-"}`);
	lines.push(`comment:       ${entry.comment || "-"}`);
	if (entry.location) {
		const { lat, lon, altitude, altitudeType } = entry.location;
		const altitudePart =
			altitude !== undefined
				? ` altitude=${altitude}${altitudeType ? ` (${altitudeType})` : ""}`
				: "";
		lines.push(`location:      lat=${lat} lon=${lon}${altitudePart}`);
	}
	if (entry.romonAgent) {
		lines.push(`romon-agent:   ${entry.romonAgent}`);
	}
	if (data.record) {
		lines.push("");
		lines.push("record:");
		for (const field of data.record.fields) {
			lines.push(`  - ${describeField(field)}`);
		}
	}
}

/**
 * The `password:` text line. The cleartext value appears only when the entry
 * carries it (`--show-password`); otherwise it reads `(set, hidden)` or
 * `(not set)`.
 */
function passwordLine(entry: DevicesShowItem): string {
	const shown = (entry as Partial<DevicesShowItemWithPassword>).password;
	if (typeof shown === "string") {
		// An empty password reads `(not set)`, never `-`, which is a valid password.
		return `password:      ${shown === "" ? "(not set)" : shown}`;
	}
	return `password:      ${entry.passwordSet ? "(set, hidden)" : "(not set)"}`;
}

function describeField(field: WinBoxCdbField): string {
	const head = `tag=${field.tag} marker=0x${field.marker.toString(16).padStart(2, "0")} tcode=0x${field.tcode.toString(16).padStart(2, "0")}`;
	if (field.rawTail) {
		if (typeof field.value === "string") {
			// Withheld by `redactRecordPassword`: the tail may hold the password.
			return `${head} rawTail ${field.value}`;
		}
		const bytes = field.value instanceof Uint8Array ? field.value : null;
		const preview = bytes
			? Array.from(bytes.subarray(0, 16))
					.map((b) => b.toString(16).padStart(2, "0"))
					.join(" ")
			: "<non-bytes>";
		const len = bytes ? bytes.length : 0;
		return `${head} rawTail bytes=${len} preview=${preview}`;
	}
	return `${head} value=${JSON.stringify(field.value)}`;
}

function renderGroupsText(
	lines: string[],
	items: readonly DevicesGroupSummary[],
): void {
	if (items.length === 0) {
		lines.push("(no groups)");
		return;
	}
	for (const item of items) {
		lines.push(`${item.group}\t${item.members}`);
		if (item.memberEntries) {
			for (const member of item.memberEntries) {
				lines.push(`  - ${member.target} (${member.user || "-"})`);
			}
		}
	}
}
