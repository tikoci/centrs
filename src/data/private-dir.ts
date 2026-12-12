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

import { chmod, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const PRIVATE_DIR_MODE = 0o700;

export async function mkdirPrivate(dir: string): Promise<void> {
	const target = resolve(dir);
	const first = await mkdir(target, {
		recursive: true,
		mode: PRIVATE_DIR_MODE,
	});
	if (first === undefined || process.platform === "win32") return;
	// `first` is the topmost level created; chmod it and every level below it.
	const created: string[] = [];
	for (let level = target; ; level = dirname(level)) {
		created.push(level);
		if (level === first || dirname(level) === level) break;
	}
	for (const level of created.reverse()) {
		await chmod(level, PRIVATE_DIR_MODE);
	}
}
