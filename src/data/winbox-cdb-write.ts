/**
 * Crash-safe WinBox CDB writer.
 *
 * The CDB at `~/.config/tikoci/winbox.cdb` is the canonical device datastore —
 * there is no SQLite cache, so a partially-written CDB is data loss WinBox
 * would refuse to open. This module is the single seam that turns a record set
 * into bytes on disk, and it does so atomically:
 *
 *   1. Snapshot the current file to a timestamped backup beside it.
 *   2. Prune backups beyond the retention count (newest kept).
 *   3. Write the new bytes to a temp file in the SAME directory, `fsync` it.
 *   4. `rename()` the temp file over the target (atomic on one filesystem).
 *      A write that creates the file publishes with `link()` instead, which
 *      never replaces one that appeared meanwhile (`publishNew`).
 *
 * Serialization reuses {@link encodeOpenWinBoxCdb}, so unknown-tcode `rawTail`
 * fields round-trip byte-for-byte. When `encryptWith` is supplied, the open
 * bytes are wrapped via {@link encryptWinBoxCdb} (fresh random salt per write
 * unless the caller pins one for tests) before they hit disk; the backup
 * snapshot copies the existing on-disk bytes verbatim, so an encrypted CDB
 * stays encrypted across backup + write.
 *
 * A `target` that is a symlink is followed first: the lock, backup, temp file
 * and rename all use the real file, and the link stays a link. The link is read
 * again under the lock and just before the publish, so one that was pointed at
 * another file meanwhile fails `cdb/conflict` instead of updating the old file.
 * That is best effort: a link moved between the last check and the rename is not
 * noticed, and the write lands in the file it led to before.
 *
 * Concurrency (#581): pass `expectedRevision` (the revision the records were
 * loaded from) and the whole backup → write → rename sequence runs under the
 * cross-process lock in `winbox-cdb-lock.ts`, after re-reading the file and
 * refusing a stale snapshot with `cdb/conflict`. Without `expectedRevision` the
 * write is unsynchronized: a low-level primitive for callers that own the file
 * exclusively. Every centrs mutation passes it.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
	copyFile,
	link,
	lstat,
	open,
	readdir,
	realpath,
	rename,
	stat,
	unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { CentrsError } from "../errors.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { BrokenSymlinkError, resolveSymlinkTarget } from "./symlink-target.ts";
import {
	encodeOpenWinBoxCdb,
	encryptWinBoxCdb,
	type WinBoxCdbRecord,
} from "./winbox-cdb.ts";
import {
	assertWinBoxCdbRevision,
	closeAfter,
	isHardLinkUnsupported,
	setModeIfAllowed,
	siblingName,
	WINBOX_CDB_ABSENT_REVISION,
	type WinBoxCdbLockOptions,
	type WinBoxCdbRevision,
	withWinBoxCdbLock,
} from "./winbox-cdb-lock.ts";

/**
 * Default number of timestamped backups retained next to the CDB. Two since
 * #581: the write lock, not backups, now guards against concurrent writers;
 * the remaining backups are an undo for a mistaken mutation.
 */
export const WINBOX_CDB_DEFAULT_BACKUP_RETENTION = 2;

const BACKUP_INFIX = ".bak.";
const TEMP_INFIX = ".tmp.";

export interface WriteWinBoxCdbOptions {
	/** Number of `*.bak.*` snapshots to keep; older ones are pruned. */
	backupRetention?: number;
	/** Clock injection for deterministic backup timestamps in tests. */
	now?: Date;
	/** Skip the backup snapshot entirely (used for first-time creation). */
	skipBackup?: boolean;
	/**
	 * When set, the serialized open bytes are wrapped via {@link encryptWinBoxCdb}
	 * before atomic write. `salt` is optional — omit to let the codec roll a
	 * fresh 32-byte salt per write (the normal path); pin it only in tests that
	 * need byte-exact output. The caller is responsible for matching the source
	 * password (centrs reads it from the loaded CDB's settings).
	 */
	encryptWith?: { password: string; salt?: Uint8Array };
	/**
	 * Revision the records were loaded from. When set, the write takes the CDB
	 * lock, re-reads the file, and fails `cdb/conflict` if it changed — so a
	 * stale snapshot can never silently drop another writer's change.
	 */
	expectedRevision?: WinBoxCdbRevision;
	/** Lock wait/identity options; only used with `expectedRevision`. */
	lock?: WinBoxCdbLockOptions;
	/** Platform override for the Windows rename retry (tests). */
	platform?: NodeJS.Platform;
	/**
	 * Test seam: runs after the temp file is written and synced, just before it
	 * is published. Lets a test create the target in the window between the
	 * revision check and the publish, which a writer outside the lock (WinBox)
	 * can hit.
	 */
	beforePublish?: () => Promise<void>;
	/**
	 * Test seam: runs after an absent-revision write's `link` publish, before
	 * its temp name is removed, so a test can make that removal fail.
	 */
	afterPublish?: () => Promise<void>;
}

export interface WriteWinBoxCdbResult {
	/** The target path as the caller gave it, also when it is a symlink. */
	path: string;
	/** Number of record(s) serialized. */
	recordCount: number;
	/** Number of bytes written to the target. */
	byteLength: number;
	/** Backup path created before the overwrite, when one was written. */
	backupPath?: string;
	/** Backup paths pruned by retention, in deletion order. */
	prunedBackups: readonly string[];
	/**
	 * A temp file this write published from but could not remove. It holds the
	 * same bytes as the CDB, credentials included; the write itself succeeded.
	 */
	leftoverTempPath?: string;
}

/** Filesystem-safe, lexicographically-sortable timestamp for backup names. */
function backupStamp(now: Date): string {
	return now.toISOString().replace(/[:.]/g, "-");
}

function backupPrefix(target: string): string {
	return `${basename(target)}${BACKUP_INFIX}`;
}

/**
 * List backups newest first: timestamp order, then numeric collision suffix.
 * For a symlinked CDB they are beside the real file. Backups that centrs made
 * beside the link itself, before it followed links (#745), are not listed.
 */
export async function listWinBoxCdbBackups(
	path: string,
): Promise<readonly string[]> {
	let target: string;
	try {
		target = await resolveSymlinkTarget(path);
	} catch (error) {
		if (!(error instanceof BrokenSymlinkError) || error.code !== "ENOENT") {
			return [];
		}
		// The CDB is gone, which is when its backups matter: look where the link
		// says it was. `ENOENT` rules out a loop, so a chain of links ends. The
		// path is joined as text: normalizing `a/../b` is wrong when `a` is a link.
		const next = isAbsolute(error.linkTarget)
			? error.linkTarget
			: `${dirname(path)}/${error.linkTarget}`;
		const dir = await realpath(dirname(next)).catch(() => undefined);
		return dir === undefined
			? []
			: listWinBoxCdbBackups(join(dir, basename(next)));
	}
	const dir = dirname(target);
	const prefix = backupPrefix(target);
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	return names
		.filter((name) => name.startsWith(prefix))
		.sort(compareBackupsNewestFirst)
		.map((name) => join(dir, name));
}

/** Order timestamps lexically and their collision suffixes numerically. */
function compareBackupsNewestFirst(a: string, b: string): number {
	const left = /^(.*Z)(?:-(\d+))?$/.exec(a);
	const right = /^(.*Z)(?:-(\d+))?$/.exec(b);
	if (left && right && left[1] === right[1]) {
		const l = BigInt(left[2] ?? "0");
		const r = BigInt(right[2] ?? "0");
		return l < r ? 1 : l > r ? -1 : 0;
	}
	return a < b ? 1 : a > b ? -1 : 0;
}

/** Check whether a target is accessible before attempting its backup. */
async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Write `records` to `path` atomically, snapshotting and pruning backups.
 *
 * The records are serialized with {@link encodeOpenWinBoxCdb}; pass the full
 * record set (including untouched records) so the whole file is rewritten.
 */
export async function writeWinBoxCdb(
	path: string,
	records: readonly WinBoxCdbRecord[],
	options: WriteWinBoxCdbOptions = {},
): Promise<WriteWinBoxCdbResult> {
	// Resolved before the lock, so writers that reach one CDB through a link and
	// through its real path take the same lock.
	const target = await resolveCdbTarget(path);
	const written = await writeResolved(path, target, records, options);
	return { ...written, path };
}

/**
 * The real file behind a CDB path. A symlink that leads to no file is
 * `cdb/not-found`, naming the link: `devices init` cannot help there.
 */
export async function resolveCdbTarget(path: string): Promise<string> {
	try {
		return await resolveSymlinkTarget(path);
	} catch (cause) {
		if (!(cause instanceof BrokenSymlinkError)) throw cause;
		throw new CentrsError({
			code: "cdb/not-found",
			summary: `The CDB path leads to no file: ${cause.message}.`,
			remediation:
				"Restore or mount what the symlink points to, or correct the link. centrs never replaces a link or creates the file behind it.",
			context: { cdbFile: path, linkTarget: cause.linkTarget },
			cause,
		});
	}
}

/** Refuse a write when `path` no longer leads to the file being written. */
async function assertSameTarget(path: string, target: string): Promise<void> {
	let current: string;
	let cause: unknown;
	try {
		current = await resolveSymlinkTarget(path);
		if (current === target) return;
	} catch (error) {
		if (!(error instanceof BrokenSymlinkError)) throw error;
		current = error.linkTarget;
		cause = error;
	}
	throw new CentrsError({
		code: "cdb/conflict",
		summary: `The CDB at ${path} now leads to a different file; this write was refused.`,
		remediation:
			"Check where the path leads, then reload the CDB and re-apply the change.",
		context: { cdbFile: path, expectedTarget: target, currentTarget: current },
		cause,
	});
}

/** Write to the real file, under the lock when a revision is given. */
async function writeResolved(
	path: string,
	target: string,
	records: readonly WinBoxCdbRecord[],
	options: WriteWinBoxCdbOptions,
): Promise<WriteWinBoxCdbResult> {
	const expected = options.expectedRevision;
	if (expected === undefined) {
		return writeUnlocked(path, target, records, options);
	}
	await mkdirPrivate(dirname(target));
	return withWinBoxCdbLock(
		target,
		async () => {
			await assertSameTarget(path, target);
			await assertWinBoxCdbRevision(target, expected, path);
			return writeUnlocked(path, target, records, options);
		},
		options.lock,
		path,
	);
}

/** Serialize, back up, and replace a CDB after the caller establishes exclusivity. */
async function writeUnlocked(
	path: string,
	target: string,
	records: readonly WinBoxCdbRecord[],
	options: WriteWinBoxCdbOptions,
): Promise<WriteWinBoxCdbResult> {
	const retention =
		options.backupRetention ?? WINBOX_CDB_DEFAULT_BACKUP_RETENTION;
	const dir = dirname(target);
	await mkdirPrivate(dir);

	const bytes = options.encryptWith
		? encryptWinBoxCdb(
				encodeOpenWinBoxCdb(records),
				options.encryptWith.password,
				options.encryptWith.salt ? { salt: options.encryptWith.salt } : {},
			)
		: encodeOpenWinBoxCdb(records);

	let backupPath: string | undefined;
	const prunedBackups: string[] = [];
	// A write that creates the CDB found no file under the lock, so it has
	// nothing to back up. A file that appeared since (WinBox) is not this
	// write's to snapshot or prune around: the publish refuses it instead.
	const creating = options.expectedRevision === WINBOX_CDB_ABSENT_REVISION;
	const targetExists = !creating && (await pathExists(target));
	// The backup and the replacement both carry the CDB's mode (a new CDB gets
	// 0600): the file holds device credentials, and neither a plain open nor
	// `copyFile` is guaranteed to keep it narrower than the umask default,
	// e.g. 0644 (#382 review).
	const mode = targetExists ? (await stat(target)).mode & 0o777 : 0o600;
	if (targetExists && !options.skipBackup) {
		backupPath = await copyToUniqueBackup(
			target,
			join(
				dir,
				`${backupPrefix(target)}${backupStamp(options.now ?? new Date())}`,
			),
		);
		try {
			// Where the mount refuses modes (FAT/exFAT owned by another uid),
			// the backup has the mount's mode, as the CDB does.
			await setModeIfAllowed(backupPath, mode);
		} catch (error) {
			await unlink(backupPath).catch(() => undefined);
			throw error;
		}

		if (retention >= 0) {
			const backups = await listWinBoxCdbBackups(target);
			for (const stale of backups.slice(retention)) {
				try {
					await unlink(stale);
					prunedBackups.push(stale);
				} catch {
					// A backup that vanished concurrently is already "pruned".
				}
			}
		}
	}

	let leftoverTempPath: string | undefined;
	// Bounded: a CDB name near the 255-byte limit must still get a temp file.
	const tempPath = siblingName(
		target,
		`${TEMP_INFIX}${process.pid}.${randomUUID()}`,
	);
	// A fresh name, created exclusively: an existing file is never truncated
	// or adopted. From here on, any failure before the publish removes the
	// temp file: it holds the serialized CDB, credentials included.
	const handle = await open(tempPath, "wx", mode);
	try {
		await closeAfter(handle, async () => {
			await setModeIfAllowed(handle, mode);
			// writeFile loops until every byte is written; a single write()
			// may write fewer and would publish a truncated CDB.
			await handle.writeFile(bytes);
			await handle.sync();
		});
		await options.beforePublish?.();
		if (creating) {
			// The caller loaded no file, so this write creates it, and must not
			// replace a CDB that WinBox (or another writer that skips the lock)
			// created after the revision check, possibly with plaintext over an
			// encrypted file. A collision becomes `cdb/conflict`, and a retrying
			// caller reloads the new file and its encryption (#697 review).
			if (await publishNew(tempPath, target, path, options.platform)) {
				// Linked: drop the temp name, which holds the same bytes,
				// credentials included. A failure here must not report the write
				// as failed (a caller would retry a committed write), but Windows
				// can hold the name briefly, so retry as the rename does, then
				// report what is left.
				await options.afterPublish?.();
				if (!(await unlinkWithRetry(tempPath, options.platform))) {
					leftoverTempPath = tempPath;
				}
			}
		} else {
			await renameReplacing(tempPath, target, options.platform, () =>
				assertSameTarget(path, target),
			);
		}
	} catch (error) {
		await unlink(tempPath).catch(() => undefined);
		throw error;
	}

	await syncDirectory(dir);

	return {
		path: target,
		recordCount: records.length,
		byteLength: bytes.length,
		backupPath,
		prunedBackups,
		...(leftoverTempPath !== undefined ? { leftoverTempPath } : {}),
	};
}

/**
 * Copy `target` to `base`, or `base-1`, `base-2`, … when a backup with that
 * timestamp already exists. Start after the greatest surviving suffix: filling
 * a gap left by retention would make the newest snapshot look like the oldest
 * and immediately prune it. Numeric ordering also keeps -10 newer than -9.
 */
async function copyToUniqueBackup(
	target: string,
	base: string,
): Promise<string> {
	const latest = (await listWinBoxCdbBackups(target)).find(
		(path) =>
			path === base ||
			(path.startsWith(`${base}-`) &&
				/^\d+$/.test(path.slice(base.length + 1))),
	);
	let sequence =
		latest === undefined
			? 0n
			: BigInt(latest.slice(base.length + 1) || "0") + 1n;
	for (let attempt = 0; ; attempt += 1) {
		const candidate = sequence === 0n ? base : `${base}-${sequence}`;
		try {
			await copyFile(target, candidate, fsConstants.COPYFILE_EXCL);
			return candidate;
		} catch (error) {
			if (errorCode(error) !== "EEXIST" || attempt >= 99) {
				throw error;
			}
			sequence += 1n;
		}
	}
}

const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_RETRY_DELAYS_MS = [20, 50, 100, 200, 400];

/**
 * `rename()` over the CDB. On Windows the replace fails transiently while
 * another process (antivirus, the search indexer, WinBox) has the target open,
 * so retry briefly there before surfacing the error. POSIX renames do not have
 * this failure mode and are not retried.
 */
async function renameReplacing(
	from: string,
	to: string,
	platform: NodeJS.Platform = process.platform,
	beforeAttempt?: () => Promise<void>,
): Promise<void> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			await beforeAttempt?.();
			await rename(from, to);
			return;
		} catch (error) {
			const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
			const code = errorCode(error);
			if (
				platform !== "win32" ||
				delay === undefined ||
				code === undefined ||
				!WINDOWS_RENAME_RETRY_CODES.has(code)
			) {
				throw error;
			}
			await Bun.sleep(delay);
		}
	}
}

/**
 * Publish a new CDB at `target` without replacing one that is there. `link`
 * fails EEXIST instead of replacing; true means it linked, and the temp name
 * still exists. A filesystem without hard links (FAT/exFAT, some SMB shares)
 * gets a check under the lock and then a rename, and false: the temp name is
 * gone. The rename still never shows a half-written CDB. The check runs again
 * before every Windows rename retry, so the gap stays one check-then-rename
 * wide, and only a writer that skips the lock (WinBox) can land in it (#698).
 */
async function publishNew(
	tempPath: string,
	target: string,
	shownPath: string,
	platform: NodeJS.Platform | undefined,
): Promise<boolean> {
	try {
		await link(tempPath, target);
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") {
			await refuseExisting(target, shownPath, error);
		}
		if (!isHardLinkUnsupported(error)) {
			throw error;
		}
	}
	await renameReplacing(tempPath, target, platform, async () => {
		if (await entryExists(target)) {
			await refuseExisting(
				target,
				shownPath,
				Object.assign(
					new Error(`EEXIST: file already exists, rename -> '${target}'`),
					{ code: "EEXIST" },
				),
			);
		}
	});
	return false;
}

/**
 * Refuse to publish over an existing entry at `target`: a CDB that appeared
 * is `cdb/conflict`; anything else that is not a readable file (a dangling
 * symlink, say) throws `cause`, the EEXIST that found it.
 */
async function refuseExisting(
	target: string,
	shownPath: string,
	cause: unknown,
): Promise<never> {
	await assertWinBoxCdbRevision(target, WINBOX_CDB_ABSENT_REVISION, shownPath);
	throw cause;
}

/**
 * True when a directory entry exists at `path`, without following a symlink:
 * a dangling symlink is an entry the rename would replace.
 */
async function entryExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

/**
 * Best-effort unlink, retried on Windows sharing errors; never throws. True
 * when the name is gone.
 */
async function unlinkWithRetry(
	path: string,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			await unlink(path);
			return true;
		} catch (error) {
			const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
			const code = errorCode(error);
			if (
				platform !== "win32" ||
				delay === undefined ||
				code === undefined ||
				!WINDOWS_RENAME_RETRY_CODES.has(code)
			) {
				return code === "ENOENT";
			}
			await Bun.sleep(delay);
		}
	}
}

/** Read an operating-system error code for collision and retry decisions. */
function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code: unknown }).code)
		: undefined;
}

/** Best-effort directory fsync so the rename is durable across a crash. */
async function syncDirectory(dir: string): Promise<void> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(dir, "r");
		await handle.sync();
	} catch {
		// Directory fsync is unsupported on some platforms; the rename itself is
		// still atomic, so this is best-effort durability only.
	} finally {
		await handle?.close();
	}
}
