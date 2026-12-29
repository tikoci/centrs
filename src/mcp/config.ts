/**
 * Runtime configuration for the centrs MCP server.
 *
 * The MCP surface is an adapter over the same validated core the CLI/API use;
 * its authorization boundary is the CDB (the device allowlist). This module
 * resolves where that CDB lives and the two global toggles the server honors,
 * with the usual centrs precedence: explicit args → environment → built-in
 * default.
 */

import { assertCdbFileFlag, chooseCdbFile } from "../devices.ts";
import { loadEnvFileDefaultsSync } from "../resolver/config-file.ts";
import {
	CDB_PASSWORD_SECRET,
	chooseSecret,
} from "../resolver/secret-source.ts";

/**
 * Reserved CDB record name (future work, not yet honored) that will supply
 * fallback metadata + credentials for a resolved device that has none of its
 * own. Precedence once implemented: per-call args → ENV → matched device
 * record → this `__default__` record → built-in default. Tracked in
 * `commands/mcp/README.md` (Future work) and `docs/MATRIX.md`.
 */
export const DEFAULT_DEVICE_NAME = "__default__";

/** Environment variable reserved for future inline host+credential targets. */
export const ENV_ALLOW_ADHOC = "CENTRS_MCP_ALLOW_ADHOC";

export interface CentrsMcpConfig {
	/** Absolute path to the CDB that is the device allowlist. */
	cdbFile: string;
	/** True when `--cdb-file`, `CENTRS_CDB_FILE` or `cdb-file` set the path. */
	cdbFileExplicit: boolean;
	/** CDB decrypt password, when the CDB on disk is encrypted. */
	cdbPassword?: string;
	/**
	 * A file holding the CDB password (`--cdb-password-file` or
	 * `CENTRS_CDB_PASSWORD_FILE`). Only the path is kept: every CDB load reads
	 * it again, so rotating or deleting the file takes effect at the next call
	 * (#672). Set at most one of this and `cdbPassword`.
	 */
	cdbPasswordFile?: string;
	/**
	 * Off-by-default escape hatch reserved for future MCP schemas that accept
	 * inline host+credentials. Phase 1 tools expose only CDB target strings.
	 */
	allowAdhocTargets: boolean;
	/** Environment snapshot the core resolvers read (defaults to `Bun.env`). */
	env: Record<string, string | undefined>;
}

export interface ResolveMcpConfigArgs {
	cdbFile?: string;
	cdbPassword?: string;
	cdbPasswordFile?: string;
	allowAdhocTargets?: boolean;
	env?: Record<string, string | undefined>;
	/**
	 * The `centrs.env` config tier (`src/resolver/config-file.ts`), loaded by
	 * the caller: `resolveMcpConfig` reads only what it is given. The server
	 * entry points use {@link defaultMcpConfig} when they get no config. `CENTRS_CDB_PASSWORD`
	 * and `CENTRS_CDB_PASSWORD_FILE` deliberately never read it, same as
	 * `resolveAuth`'s credential fields.
	 */
	config?: Record<string, string | undefined>;
}

/**
 * The config of a server started with none: the process and `centrs.env`. The
 * file is read only for the CDB path, so one that cannot be read does not stop a
 * server whose environment names the CDB. (`CENTRS_MCP_ALLOW_ADHOC`, the other
 * key it could hold, does nothing yet.)
 */
export function defaultMcpConfig(): CentrsMcpConfig {
	return resolveMcpConfig({
		config: Bun.env["CENTRS_CDB_FILE"] ? {} : loadEnvFileDefaultsSync(),
	});
}

export function resolveMcpConfig(
	args: ResolveMcpConfigArgs = {},
): CentrsMcpConfig {
	const env = args.env ?? Bun.env;
	const config = args.config ?? {};
	assertCdbFileFlag(args.cdbFile);
	const cdbFile = chooseCdbFile({ cdbFile: args.cdbFile, env, config });
	const allowAdhocTargets =
		args.allowAdhocTargets ??
		(env[ENV_ALLOW_ADHOC] ?? config[ENV_ALLOW_ADHOC]) === "1";
	// Choose the key's source once, so a value-and-file conflict fails at
	// startup; a file is only named here and read on each CDB load.
	const key = chooseSecret(
		CDB_PASSWORD_SECRET,
		{ value: args.cdbPassword, file: args.cdbPasswordFile },
		env,
	);
	return {
		cdbFile: cdbFile.value,
		cdbFileExplicit: cdbFile.source.kind !== "default",
		...(key?.kind === "value" ? { cdbPassword: key.value } : {}),
		...(key?.kind === "file" ? { cdbPasswordFile: key.path } : {}),
		allowAdhocTargets,
		env,
	};
}
