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
 * A symlink that leads to no file is refused (`ENOENT`, `ENOTDIR` when part of
 * the path is a file, or `ELOOP` for links that lead to each other). It is more likely an unmounted volume or a typo than
 * a request to create the file there. Callers give it their own error code.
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
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
			throw error;
		}
		// The link can vanish meanwhile; keep the error that says why.
		const linkTarget = await readlink(path).catch(() => "an unknown path");
		throw new BrokenSymlinkError(path, linkTarget, code, error);
	}
}

/** A symlink that leads to no file. */
export class BrokenSymlinkError extends Error {
	constructor(
		readonly path: string,
		/** What the link says, as written in it. */
		readonly linkTarget: string,
		readonly code: "ENOENT" | "ENOTDIR" | "ELOOP",
		cause: unknown,
	) {
		super(
			code === "ELOOP"
				? `${path} is a symlink to ${linkTarget}, which leads back to itself`
				: `${path} is a symlink to ${linkTarget}, which does not exist`,
			{ cause },
		);
		this.name = "BrokenSymlinkError";
	}
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code: unknown }).code)
		: undefined;
}
