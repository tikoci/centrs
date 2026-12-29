/**
 * Cross-process mutual exclusion and revision checks for WinBox CDB writes
 * (#581).
 *
 * Atomic rename keeps a CDB from being half-written, but it does not protect
 * the read–modify–write transaction: two callers can load the same file, both
 * mutate their snapshot, and the second rename silently drops the first
 * caller's change. A centrs mutation therefore carries the {@link
 * WinBoxCdbRevision} it was loaded from, and the writer re-reads the file and
 * compares revisions *while holding the lock* — so check and replacement are
 * one critical section.
 *
 * The lock is a sibling file `<cdb>.lock`. It appears atomically with its full
 * contents: the holder record is written to a private temp file, then
 * hard-linked into place, and `link()` refuses to replace an existing path. That
 * is the same no-clobber primitive `devices init` already relies on, and it maps
 * to `CreateHardLinkW` on Windows. No handle is held open while the lock is
 * held, so release (`unlink`) is not blocked by an open handle on Windows.
 * A filesystem without hard links (FAT/exFAT on a USB stick, some SMB shares)
 * gets an exclusive-create lock instead ({@link createLockExclusive}, #698).
 * Dead-holder recovery is serialized by a SQLite write transaction on the
 * persistent sibling `<cdb>.lock.guard`. SQLite releases that OS lock when a
 * breaker exits, including on a crash. Never unlink the guard: replacing its
 * inode would let two breakers lock different files.
 *
 * A lock is broken only when its holder recorded this host and this pid scope
 * (`winBoxCdbLockPidScope`) and that pid is no longer running — never by
 * age, since re-encrypting a large CDB can be slow. A hostname alone does not
 * prove the pid is visible here: two containers can share a hostname and a
 * volume but not a PID namespace (#703).
 * Windows recycles pids quickly; a recycled pid reads as alive, which keeps the
 * lock (the safe direction) and leaves `cdb/locked` remediation to name the
 * file. Writers that do not participate (WinBox itself, a script) are outside
 * this lock; the revision check still catches their writes made before the
 * check, but not one landing between the check and the rename.
 */

import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { chmod, link, open, readFile, unlink } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { CentrsError } from "../errors.ts";

/** Revision of a CDB on disk: a content hash, or `absent` when there is no file. */
export type WinBoxCdbRevision = `sha256:${string}` | "absent";

/** Revision recorded for a CDB path that does not exist. */
export const WINBOX_CDB_ABSENT_REVISION = "absent" satisfies WinBoxCdbRevision;

/** Default time to wait for another writer to release the lock. */
export const WINBOX_CDB_DEFAULT_LOCK_TIMEOUT_MS = 10_000;

const LOCK_SUFFIX = ".lock";
/** Owner read/write: the holder record names a pid and host, nothing secret. */
const LOCK_MODE = 0o600;

/** Holder record serialized into the lock file. */
export interface WinBoxCdbLockHolder {
	pid: number;
	hostname: string;
	createdAt: string;
	/** Random per-acquisition token; release only removes a lock it owns. */
	token: string;
	/**
	 * Where `pid` can be checked (`winBoxCdbLockPidScope`). Absent when the
	 * holder could not tell, or was written by centrs 0.1.10; such a lock is
	 * never broken automatically.
	 */
	pidScope?: string;
}

export interface WinBoxCdbLockOptions {
	/** Total time to wait for the lock before `cdb/locked`. */
	timeoutMs?: number;
	/** Test seams: identity of this process and the liveness probe. */
	pid?: number;
	hostname?: string;
	/** Test seam for this process's pid scope; `null` means none. */
	pidScope?: string | null;
	isProcessAlive?: (pid: number) => boolean;
}

let cachedPidScope: string | null | undefined;

/**
 * Where this process's pids mean the same thing as another holder's, so a pid
 * that is not running here is really dead (#703). Linux containers can share a
 * hostname and a volume but not a PID namespace, so on Linux the scope is the
 * boot id (distinct per host and per boot; `/proc/sys/kernel/random/boot_id`)
 * plus the PID namespace (`/proc/self/ns/pid`). macOS has no PID namespaces,
 * so its boot session UUID (`sysctl kern.bootsessionuuid`, random per boot)
 * tells hosts with the same hostname apart. Windows has no identity centrs can
 * read that tells process-isolated containers apart, so there is no scope
 * there. Without a scope (Windows, other platforms, or an identity that cannot
 * be read), a lock this process leaves behind must be deleted by hand.
 */
export function winBoxCdbLockPidScope(): string | undefined {
	if (cachedPidScope === undefined) {
		cachedPidScope = readPidScope();
	}
	return cachedPidScope ?? undefined;
}

function readPidScope(): string | null {
	if (process.platform === "darwin") {
		return readDarwinPidScope();
	}
	if (process.platform !== "linux") {
		return null;
	}
	try {
		const bootId = readFileSync(
			"/proc/sys/kernel/random/boot_id",
			"utf8",
		).trim();
		const namespace = readlinkSync("/proc/self/ns/pid");
		return bootId && namespace ? `linux:${bootId}:${namespace}` : null;
	} catch {
		return null;
	}
}

function readDarwinPidScope(): string | null {
	try {
		const result = Bun.spawnSync(
			["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"],
			{ stdout: "pipe", stderr: "ignore" },
		);
		const uuid = result.success ? result.stdout.toString().trim() : "";
		return /^[0-9A-Fa-f-]{36}$/.test(uuid) ? `darwin:${uuid}` : null;
	} catch {
		return null;
	}
}

/** Path of the lock file guarding `target`. */
export function winBoxCdbLockPath(target: string): string {
	return `${target}${LOCK_SUFFIX}`;
}

/** Revision of raw CDB bytes as loaded (open or encrypted ciphertext). */
export function winBoxCdbRevisionOf(bytes: Uint8Array): WinBoxCdbRevision {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Read the current on-disk revision of `target`. */
export async function readWinBoxCdbRevision(
	target: string,
): Promise<WinBoxCdbRevision> {
	try {
		return winBoxCdbRevisionOf(new Uint8Array(await readFile(target)));
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return WINBOX_CDB_ABSENT_REVISION;
		}
		throw error;
	}
}

/**
 * Refuse a write whose source snapshot is no longer what is on disk. Call only
 * while holding the lock from {@link withWinBoxCdbLock}.
 */
export async function assertWinBoxCdbRevision(
	target: string,
	expected: WinBoxCdbRevision,
	/** The path to name in the error, when `target` is what a symlink led to. */
	shownPath: string = target,
): Promise<void> {
	const current = await readWinBoxCdbRevision(target);
	if (current === expected) {
		return;
	}
	throw new CentrsError({
		code: "cdb/conflict",
		summary: `The CDB at ${shownPath} changed after it was loaded; this write was refused so the other change is not lost.`,
		remediation:
			"Reload the CDB and re-apply the change. CLI and MCP add/set/remove and discover --save retry automatically; devices encrypt and direct library mutations do not. If WinBox has this file open, close it first.",
		context: { cdbFile: shownPath, expectedRevision: expected, current },
	});
}

/** Default liveness probe: signal 0 checks existence without signalling. */
export function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to someone else.
		return errorCode(error) !== "ESRCH";
	}
}

/**
 * Run `fn` while holding the exclusive lock for `target`. Waits with bounded
 * backoff, then fails `cdb/locked`. The lock is released even if `fn` throws.
 */
export async function withWinBoxCdbLock<T>(
	target: string,
	fn: () => Promise<T>,
	options: WinBoxCdbLockOptions = {},
	/** The path to name in errors, when `target` is what a symlink led to. */
	shownPath: string = target,
): Promise<T> {
	const holder = await acquireLock(target, options, shownPath);
	try {
		return await fn();
	} finally {
		await releaseLock(target, holder);
	}
}

/** Acquire a no-clobber lock, recovering dead holders within the wait budget. */
async function acquireLock(
	target: string,
	options: WinBoxCdbLockOptions,
	shownPath: string,
): Promise<WinBoxCdbLockHolder> {
	const lockPath = winBoxCdbLockPath(target);
	const timeoutMs = options.timeoutMs ?? WINBOX_CDB_DEFAULT_LOCK_TIMEOUT_MS;
	const isAlive = options.isProcessAlive ?? processIsAlive;
	const pidScope =
		options.pidScope === undefined
			? winBoxCdbLockPidScope()
			: (options.pidScope ?? undefined);
	const self: WinBoxCdbLockHolder = {
		pid: options.pid ?? process.pid,
		hostname: options.hostname ?? osHostname(),
		createdAt: new Date().toISOString(),
		token: randomUUID(),
		...(pidScope === undefined ? {} : { pidScope }),
	};
	const deadline = performance.now() + timeoutMs;
	let delayMs = 10;
	let lastHolder: WinBoxCdbLockHolder | undefined;
	for (;;) {
		if (await tryCreateLock(lockPath, self)) {
			return self;
		}
		const current = await readLockHolder(lockPath);
		lastHolder = current === "gone" ? undefined : current;
		if (
			current !== "gone" &&
			current !== undefined &&
			holderIsProvablyDead(current, self, isAlive)
		) {
			await breakDeadLock(lockPath, current, self, isAlive);
		}
		if (performance.now() >= deadline) {
			throw lockedError(shownPath, lockPath, lastHolder, self, timeoutMs);
		}
		const jitter = Math.random() * delayMs;
		await Bun.sleep(
			Math.max(0, Math.min(delayMs + jitter, deadline - performance.now())),
		);
		delayMs = Math.min(delayMs * 2, 250);
	}
}

/**
 * A holder may be broken only when its pid is checkable here and not running:
 * the same host and the same pid scope. A holder without a scope (centrs
 * 0.1.10, or a platform without one) is never provably dead.
 */
function holderIsProvablyDead(
	holder: WinBoxCdbLockHolder,
	self: WinBoxCdbLockHolder,
	isAlive: (pid: number) => boolean,
): boolean {
	return (
		holder.hostname === self.hostname &&
		holder.pidScope !== undefined &&
		holder.pidScope === self.pidScope &&
		holder.pid !== self.pid &&
		!isAlive(holder.pid)
	);
}

/**
 * `link()` error codes that mean the filesystem has no hard links, given that
 * the caller has just created the link's source file in the same directory.
 * That rules out a directory permission problem, which is why `EPERM` and
 * `EACCES` count: Linux returns `EPERM` for vfat and exfat, and SMB servers
 * answer with either. Windows maps `CreateHardLinkW`'s
 * `ERROR_INVALID_FUNCTION` on FAT32 to `EISDIR`. A wrong guess only sends the
 * caller to its no-clobber fallback, which is safe on its own and fails with
 * its own error if the cause was something else (#698).
 */
const HARD_LINK_UNSUPPORTED_CODES = new Set([
	"EPERM",
	"EACCES",
	"ENOTSUP",
	"EOPNOTSUPP",
	"ENOSYS",
	"EINVAL",
	"EISDIR",
]);

/** True when a `link()` failure means hard links are unsupported here. */
export function isHardLinkUnsupported(error: unknown): boolean {
	return HARD_LINK_UNSUPPORTED_CODES.has(errorCode(error) ?? "");
}

/** Codes an exclusive create fails with when the filesystem cannot do it. */
const EXCLUSIVE_CREATE_UNSUPPORTED_CODES = new Set([
	"ENOTSUP",
	"EOPNOTSUPP",
	"ENOSYS",
]);

/** Atomically create the lock with its contents; `false` when one exists. */
async function tryCreateLock(
	lockPath: string,
	holder: WinBoxCdbLockHolder,
): Promise<boolean> {
	const contents = serializeLockHolder(holder);
	const tempPath = siblingName(lockPath, `.${holder.token}.tmp`);
	// Exclusive, so a failed open never removes a file this call did not
	// create. Once it is ours, any failure (a full disk mid-write) removes it.
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(tempPath, "wx", LOCK_MODE);
	} catch (error) {
		if (EXCLUSIVE_CREATE_UNSUPPORTED_CODES.has(errorCode(error) ?? "")) {
			throw lockUnsupportedError(lockPath, tempPath, error);
		}
		throw error;
	}
	try {
		await closeAfter(handle, async () => {
			await ensureLockMode(handle);
			await handle.writeFile(contents);
		});
		try {
			await link(tempPath, lockPath);
			return true;
		} catch (error) {
			if (errorCode(error) === "EEXIST") {
				return false;
			}
			if (!isHardLinkUnsupported(error)) {
				throw error;
			}
		}
	} finally {
		await unlink(tempPath).catch(() => undefined);
	}
	return createLockExclusive(lockPath, contents);
}

/**
 * The lock on a filesystem without hard links: an exclusive create (`O_EXCL`),
 * which FAT, exFAT and SMB all support, then the holder record. Until the
 * record is written the lock is empty. A waiter reads an empty lock as a live
 * holder it cannot name and keeps waiting, which is the safe direction. A crash
 * in that gap leaves a lock nobody can prove dead, so it times out as
 * `cdb/locked`, whose remediation names the file to delete.
 */
async function createLockExclusive(
	lockPath: string,
	contents: string,
): Promise<boolean> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(lockPath, "wx", LOCK_MODE);
	} catch (error) {
		if (errorCode(error) === "EEXIST") {
			return false;
		}
		if (EXCLUSIVE_CREATE_UNSUPPORTED_CODES.has(errorCode(error) ?? "")) {
			throw lockUnsupportedError(lockPath, lockPath, error);
		}
		throw error;
	}
	try {
		await closeAfter(handle, async () => {
			await ensureLockMode(handle);
			await handle.writeFile(contents);
		});
	} catch (error) {
		// This lock is ours and no caller will release it: take it back.
		await unlink(lockPath).catch(() => undefined);
		throw error;
	}
	return true;
}

/**
 * The filesystem refused an exclusive create (`O_EXCL`), which every lock
 * path needs: the staging file before `link`, or the lock itself without
 * hard links. `file` names the create that was refused.
 */
function lockUnsupportedError(
	lockPath: string,
	file: string,
	cause: unknown,
): CentrsError {
	return new CentrsError({
		code: "cdb/lock-unsupported",
		summary: `The filesystem refused an exclusive create of ${file}, which the CDB lock needs, so the lock at ${lockPath} could not be taken; the CDB was not changed.`,
		remediation:
			"Move the CDB to a local filesystem (or a share that supports exclusive file creation), then select it with --cdb-file or CENTRS_CDB_FILE. Do not bypass the lock.",
		context: { lockFile: lockPath, file },
		cause,
	});
}

/** Longest file name, in bytes, that common filesystems accept. */
const MAX_NAME_BYTES = 255;

/**
 * A sibling of `path` named after it plus `suffix`. The copy of the name is
 * shortened when needed so the result fits {@link MAX_NAME_BYTES}: a CDB
 * name that works must not fail only because its temp file's name is longer.
 */
export function siblingName(path: string, suffix: string): string {
	const dir = dirname(path);
	let name = basename(path);
	const room = MAX_NAME_BYTES - Buffer.byteLength(suffix);
	while (name.length > 0 && Buffer.byteLength(name) > room) {
		// Drop a whole code point, never half of a surrogate pair.
		name = Array.from(name).slice(0, -1).join("");
	}
	return join(dir, `${name}${suffix}`);
}

/** chmod codes meaning "this filesystem or mount does not let you set modes". */
const MODE_REFUSED_CODES = new Set([
	"EPERM",
	"EACCES",
	"ENOTSUP",
	"EOPNOTSUPP",
	"ENOSYS",
]);

/**
 * Set `mode` where the filesystem lets this process. FAT and exFAT take modes
 * from the mount, and refuse `chmod` (`EPERM`) when the mount's `uid` is not
 * the writer; some SMB mounts refuse it too. A refusal never leaves a file
 * wider than asked: `open` already applied `mode` minus the umask, which can
 * only remove bits. Any other error is real and is thrown.
 */
export async function setModeIfAllowed(
	file: string | Awaited<ReturnType<typeof open>>,
	mode: number,
): Promise<void> {
	try {
		if (typeof file === "string") {
			await chmod(file, mode);
		} else {
			await file.chmod(mode);
		}
	} catch (error) {
		if (!MODE_REFUSED_CODES.has(errorCode(error) ?? "")) {
			throw error;
		}
	}
}

/**
 * Run `fn` on an open handle, then close it. A close that fails after `fn`
 * failed is ignored, so the caller sees why the write failed; a close that
 * fails after `fn` succeeded is reported, since it can mean the data never
 * reached the disk (a network share flushes on close).
 */
export async function closeAfter(
	handle: Awaited<ReturnType<typeof open>>,
	fn: () => Promise<void>,
): Promise<void> {
	try {
		await fn();
	} catch (error) {
		await handle.close().catch(() => undefined);
		throw error;
	}
	await handle.close();
}

/**
 * Give the lock owner read/write whatever the umask (a umask such as 0477
 * leaves it write-only), or release cannot read its token back and the lock
 * outlives the write. Best effort: a filesystem that ignores or refuses modes
 * (FAT, some SMB mounts) must not block the write over it.
 */
async function ensureLockMode(
	file: string | Awaited<ReturnType<typeof open>>,
): Promise<void> {
	try {
		if (typeof file === "string") {
			await chmod(file, LOCK_MODE);
		} else {
			await file.chmod(LOCK_MODE);
		}
	} catch {
		// See above: the mode is a guard, not a requirement.
	}
}

/**
 * The lock record is `{ "format": 2, "holder": { … } }`. centrs 0.1.10 wrote
 * the holder fields at the top level and recovered on a hostname match alone,
 * so it must not be able to read a newer record: it reads this shape as
 * unreadable and never breaks it, even from another PID namespace (#703).
 */
const LOCK_FORMAT = 2;

function serializeLockHolder(holder: WinBoxCdbLockHolder): string {
	return `${JSON.stringify({ format: LOCK_FORMAT, holder })}\n`;
}

/** Parsed holder, `undefined` when unreadable, `"gone"` when released meanwhile. */
async function readLockHolder(
	lockPath: string,
): Promise<WinBoxCdbLockHolder | undefined | "gone"> {
	let text: string;
	try {
		text = await readFile(lockPath, "utf8");
	} catch (error) {
		return errorCode(error) === "ENOENT" ? "gone" : undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		// An unparseable lock is never broken automatically.
		return undefined;
	}
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const record = value as { format?: unknown; holder?: unknown };
	if (record.format === LOCK_FORMAT) {
		return parseHolderFields(record.holder, true);
	}
	// A centrs 0.1.10 record: its scope is unknown, whatever it says.
	return record.format === undefined
		? parseHolderFields(value, false)
		: undefined;
}

function parseHolderFields(
	value: unknown,
	withScope: boolean,
): WinBoxCdbLockHolder | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const fields = value as Partial<Record<keyof WinBoxCdbLockHolder, unknown>>;
	if (
		typeof fields.pid !== "number" ||
		!Number.isSafeInteger(fields.pid) ||
		fields.pid <= 0 ||
		typeof fields.hostname !== "string" ||
		typeof fields.createdAt !== "string" ||
		typeof fields.token !== "string" ||
		fields.token.length === 0 ||
		(fields.pidScope !== undefined && typeof fields.pidScope !== "string")
	) {
		return undefined;
	}
	return {
		pid: fields.pid,
		hostname: fields.hostname,
		createdAt: fields.createdAt,
		token: fields.token,
		...(withScope && typeof fields.pidScope === "string"
			? { pidScope: fields.pidScope }
			: {}),
	};
}

/**
 * Re-read and remove a dead holder only while holding the recovery mutex.
 * A second lock file with PID-based recovery would just repeat the original
 * race. SQLite's non-blocking BEGIN IMMEDIATE instead supplies a cross-process
 * mutex whose crash recovery is owned by the OS. No database contents or
 * journal are needed; the persistent empty guard file only supplies an inode.
 */
async function breakDeadLock(
	lockPath: string,
	dead: WinBoxCdbLockHolder,
	self: WinBoxCdbLockHolder,
	isAlive: (pid: number) => boolean,
): Promise<void> {
	const guardPath = `${lockPath}.guard`;
	// Only SQLite may open this inode: closing an unrelated fd for it can drop
	// this process's POSIX advisory locks while another connection is using it.
	const guard = new Database(guardPath);
	try {
		guard.run("PRAGMA busy_timeout = 0");
		try {
			guard.run("BEGIN IMMEDIATE");
		} catch (error) {
			if (errorCode(error) === "SQLITE_BUSY") return;
			throw error;
		}
		const current = await readLockHolder(lockPath);
		if (
			current !== "gone" &&
			current !== undefined &&
			current.token === dead.token &&
			holderIsProvablyDead(current, self, isAlive)
		) {
			await unlink(lockPath);
		}
	} finally {
		guard.close();
	}
}

/** Release only this acquisition's token, preserving an unrelated holder. */
async function releaseLock(
	target: string,
	holder: WinBoxCdbLockHolder,
): Promise<void> {
	const lockPath = winBoxCdbLockPath(target);
	const current = await readLockHolder(lockPath);
	if (current !== "gone" && current?.token === holder.token) {
		await unlink(lockPath).catch(() => undefined);
	}
}

/** Describe a lock timeout without exposing the holder's private token. */
function lockedError(
	target: string,
	lockPath: string,
	holder: WinBoxCdbLockHolder | undefined,
	self: WinBoxCdbLockHolder,
	timeoutMs: number,
): CentrsError {
	const who = holder
		? `pid ${holder.pid} on ${holder.hostname} since ${holder.createdAt}`
		: "an unreadable holder";
	// Same hostname, but the pid could not be checked from here (#703).
	const unchecked =
		holder !== undefined &&
		holder.hostname === self.hostname &&
		(holder.pidScope === undefined || holder.pidScope !== self.pidScope)
			? " Its holder recorded this hostname, but whether it is still running cannot be checked from here: it may be in another container or on another host with the same hostname, or the lock was written by centrs 0.1.10 or on a platform without a pid scope (Windows). Such a lock is never removed automatically."
			: "";
	return new CentrsError({
		code: "cdb/locked",
		summary: `Another writer holds the CDB lock for ${target} (${who}); gave up after ${timeoutMs} ms.`,
		remediation: `Retry once the other centrs command finishes. If no centrs writer that uses this CDB is running, on this machine or on any other host or container that shares the file, the lock is left over from a crash: delete ${lockPath} and retry.${unchecked}`,
		context: {
			cdbFile: target,
			lockFile: lockPath,
			timeoutMs,
			...(holder
				? {
						holder: {
							pid: holder.pid,
							hostname: holder.hostname,
							createdAt: holder.createdAt,
						},
					}
				: {}),
		},
	});
}

/** Read a filesystem or SQLite error code without assuming an Error subtype. */
function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code: unknown }).code)
		: undefined;
}
