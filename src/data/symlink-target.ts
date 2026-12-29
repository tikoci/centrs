/**
 * Where an atomic replace must land when a file centrs owns (the CDB,
 * `centrs.env`) is reached through a symlink.
 *
 * `rename()` replaces the name it is given, so renaming a temp file over a
 * symlink swaps the link for a regular file and leaves the real file as it was:
 * the two then drift apart, and after `devices encrypt` the real one still
 * holds plaintext. Writers resolve the link first and work beside the real
 * file, so its temp file, backups and lock are the ones every other path to
 * that file uses.
 *
 * Only a symlink in the last component is followed. A symlinked directory needs
 * nothing: the temp file and the target are in the same real directory, and the
 * path in messages stays the one the user gave.
 *
 * A symlink to a missing file is refused (`ENOENT`). It is more likely an
 * unmounted volume or a typo than a request to create the file there.
 */

import { lstat, readlink, realpath } from "node:fs/promises";

export async function resolveSymlinkTarget(path: string): Promise<string> {
	try {
		if (!(await lstat(path)).isSymbolicLink()) return path;
	} catch (error) {
		// Nothing there yet: the write creates it at the path it was given.
		if (errorCode(error) === "ENOENT") return path;
		throw error;
	}
	try {
		return await realpath(path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		throw Object.assign(
			new Error(
				`ENOENT: ${path} is a symlink to ${await readlink(path)}, which does not exist`,
				{ cause: error },
			),
			{ code: "ENOENT", path },
		);
	}
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code: unknown }).code)
		: undefined;
}
