/**
 * Create a directory for centrs's own files (the CDB, its backups and lock,
 * `centrs.env`) so that every level centrs creates is `0700`, whatever the
 * process umask is (#689).
 *
 * `mkdir(…, { recursive: true, mode })` applies the umask to `mode`, and
 * RouterOS `/container/shell` runs with umask 0000, so a plain recursive mkdir
 * there leaves `~/.config/tikoci` world-writable: anyone on the host can then
 * replace the CDB or add files beside it. Each level this call created is
 * given mode 0700 afterwards. A directory that already existed is left exactly
 * as it was; centrs never changes the mode of a user's existing `~/.config`.
 *
 * Windows ignores POSIX modes, so the chmod pass is skipped there.
 */

import { chmod, mkdir, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

export const PRIVATE_DIR_MODE = 0o700;

export async function mkdirPrivate(dir: string): Promise<void> {
	// Walk the path as given, never normalized: `stat` resolves each prefix the
	// way the kernel will, so `link/../new` follows the symlink as `mkdir` does
	// (`path.resolve` would drop `link/..` lexically and pick another
	// directory). The levels missing now are the ones this call creates. A `.`
	// or `..` level names a directory that exists once its parent does, so it is
	// never given mode 0700 here.
	const missing: string[] = [];
	for (let level = dir; ; level = dirname(level)) {
		if (await isDirectoryOrFile(level)) break;
		const name = basename(level);
		if (name !== "." && name !== "..") missing.push(level);
		if (dirname(level) === level) break;
	}
	await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
	if (process.platform === "win32") return;
	for (const level of missing.reverse()) {
		await chmod(level, PRIVATE_DIR_MODE);
	}
}

async function isDirectoryOrFile(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}
