/**
 * Create a directory for centrs's own files (the CDB, its backups and lock,
 * `centrs.env`) so that every level centrs creates is `0700`, whatever the
 * process umask is (#689).
 *
 * A recursive `mkdir` with no `mode` creates each level `0777` minus the
 * umask, and RouterOS `/container/shell` runs with umask 0000, so
 * `~/.config/tikoci` came out world-writable: anyone on the host could then
 * replace the CDB or add files beside it. `mode: 0o700` alone is not enough
 * either: a umask that clears owner bits (`0200`) leaves a new level `0500`,
 * and the next level, or the CDB's temp file, then fails `EACCES`. So each
 * missing level is created on its own and set to `0700` before the next one.
 * A directory that already exists is left as it is; centrs never changes the
 * mode of a user's existing `~/.config`.
 *
 * The path is walked as given, never normalized: `stat` resolves each prefix
 * the way the kernel does, so `link/../new` follows the symlink as `mkdir`
 * does. A `.` or `..` level names a directory that exists once its parent
 * does, so it is never created or given a mode. Windows ignores the mode, so
 * the chmod is skipped there.
 */

import { chmod, mkdir, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

export const PRIVATE_DIR_MODE = 0o700;

export async function mkdirPrivate(dir: string): Promise<void> {
	const missing: string[] = [];
	for (let level = dir; ; level = dirname(level)) {
		if (await exists(level)) break;
		const name = basename(level);
		if (name !== "." && name !== "..") missing.push(level);
		if (dirname(level) === level) break;
	}
	for (const level of missing.reverse()) {
		try {
			await mkdir(level, { mode: PRIVATE_DIR_MODE });
		} catch (error) {
			// Another process created it first: it is not ours to chmod.
			if (errorCode(error) === "EEXIST") continue;
			throw error;
		}
		if (process.platform !== "win32") {
			await chmod(level, PRIVATE_DIR_MODE);
		}
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code: unknown }).code)
		: undefined;
}
