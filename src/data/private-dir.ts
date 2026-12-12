/**
 * Create a directory for centrs's own files (the CDB, its backups and lock,
 * `centrs.env`) so that every level centrs creates is `0700`, whatever the
 * process umask is (#689).
 *
 * A recursive `mkdir` with no `mode` creates each level `0777` minus the
 * umask, and RouterOS `/container/shell` runs with umask 0000, so
 * `~/.config/tikoci` came out world-writable: anyone on the host could then
 * replace the CDB or add files beside it. Passing `mode: 0o700` fixes that for
 * every level the call creates, because a umask only ever clears bits. A
 * directory that already exists is left as it is; centrs never changes the mode
 * of a user's existing `~/.config`.
 *
 * The path is passed through unnormalized, so `link/../new` follows the
 * symlink the way the kernel does. Windows ignores the mode.
 */

import { mkdir } from "node:fs/promises";

export const PRIVATE_DIR_MODE = 0o700;

export async function mkdirPrivate(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}
