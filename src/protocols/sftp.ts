/**
 * SFTP transfer client over the **host OpenSSH** `sftp` binary.
 *
 * Why shell out instead of an in-process SSH library: the host `sftp` (OpenSSH)
 * already inherits `~/.ssh/config`, the ssh-agent, `known_hosts`, and the full
 * algorithm negotiation RouterOS needs (rsa-sha2-256/512, ed25519,
 * `strong-crypto`) — for free, with zero new dependencies. RouterOS's SSH server
 * has **no pseudo-tty** (and a single-line `ssh host "cmd"` exec — used by
 * `execute / ssh` — is not a file channel), so the reliable SSH file path is the
 * **SFTP subsystem**; this client speaks exactly that. See
 * `commands/transfer/README.md` (SFTP vs SCP) and `commands/terminal/README.md`
 * (RouterOS SSH surface).
 *
 * Each high-level method runs one `sftp -b -` batch invocation (commands fed on
 * stdin) so errors attribute cleanly to the operation. The runner is injectable
 * so unit tests pin behavior without spawning a real `sftp`. **Backup plan:** if
 * the batch I/O / `ls -l` parsing proves brittle on a real device, the swap to
 * the `ssh2` npm library happens *behind this same interface* — nothing above
 * `SftpClient` changes.
 *
 * Login order (#750): a selected `sshKey` is used alone. Otherwise the agent and
 * OpenSSH configuration are tried first, and when that login is refused and a
 * password was resolved, one more connection logs in with the password only
 * (`./ssh-password.ts`). It is a second connection because RouterOS disconnects
 * (reason 14) after several refused keys, before a password is asked for. That
 * connection is shared by the client's later calls until `close()`.
 *
 * Grounding note: the OpenSSH `ls -l` long-name format is server-influenced, so
 * the size column is parsed **best-effort** (existence + name + type are the
 * load-bearing signals; SFTP `put`/`get` carry any size in one call and do not
 * need it). The exact RouterOS long-name shape is pinned by a CHR integration
 * finding, not assumed.
 */

import { CentrsError } from "../errors.ts";
import { formatEndpoint } from "./endpoint.ts";
import {
	isSshAuthFailure,
	isSshLoginRefusal,
	sshCommonOptions,
	sshUserHost,
} from "./ssh.ts";
import {
	collectText,
	controlPathOption,
	isSendablePassword,
	openSshPasswordConnection,
	parseSshLoginFacts,
	type SshPasswordConnection,
	type SshPasswordNotSent,
	settlesWithin,
	sshEnvironment,
	stopProcess,
	supportsForcedAskpass,
} from "./ssh-password.ts";

/** A directory entry as parsed from an `sftp` `ls -l` long-name line. */
export interface SftpFileEntry {
	name: string;
	type: "file" | "directory" | "other";
	/** Best-effort byte size from the long-name listing; may be `undefined`. */
	size?: number;
}

/** Raw result of one `sftp -b -` batch run. */
export interface SftpBatchResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** Injectable batch runner (the default spawns the host `sftp`). */
export type SftpBatchRunner = (
	argv: readonly string[],
	batch: string,
	timeoutMs: number,
) => Promise<SftpBatchResult>;

/** A login `auth/failed` can name in `context.loginsTried`. */
export type SftpLogin = "ssh-key" | "agent-or-config" | "password";

export interface SftpPassword {
	/** Read only when the password is about to be sent; may throw. */
	read: () => string;
	/**
	 * A provider target's stored password. Offer no agent key and read no OpenSSH
	 * configuration: a key there is not one the provider vouched for, and a
	 * `HostName` or `ProxyJump` for the loopback address would send the password
	 * to another server.
	 */
	only?: boolean;
}

export interface SftpClientConfig {
	host: string;
	port: number;
	username?: string;
	/** Private-key path (`-i`); when unset, the agent / `~/.ssh/config` is used. */
	sshKey?: string;
	/**
	 * Read no OpenSSH configuration with `sshKey`, whose `IdentityFile` entries
	 * would otherwise be offered too: a provider vouches for its own key only.
	 */
	sshKeyOnly?: boolean;
	/**
	 * Used after the agent / configuration login is refused; never with `sshKey`.
	 * A client given one must be closed with {@link SftpClient.close}.
	 */
	password?: SftpPassword;
	/**
	 * Opt out of strict host-key checking. Default (false) is `accept-new`
	 * (trust-on-first-use into the user's `known_hosts`); `true` disables checking
	 * and uses an ephemeral hosts file.
	 */
	insecure?: boolean;
	/** Per-operation timeout (also the connect timeout, in whole seconds). */
	timeoutMs: number;
	/** Override the `known_hosts` file (tests / ephemeral runs). */
	knownHostsFile?: string;
	/** Override the `sftp` binary path (tests). */
	binary?: string;
	/** Injected batch runner (tests); defaults to {@link spawnSftpBatch}. */
	runner?: SftpBatchRunner;
	/** Override the `ssh` binary path used for a password login (tests). */
	sshBinary?: string;
	/** Override the host platform (tests). */
	platform?: NodeJS.Platform;
}

type PasswordPlan =
	| { password: string; prompts: readonly string[]; canFork: boolean }
	| { notSent: SshPasswordNotSent }
	| { timedOut: true };

export class SftpClient {
	private readonly run: SftpBatchRunner;
	private readonly loginsTried: SftpLogin[] = [];
	private passwordNotSent?: SshPasswordNotSent;
	/** The password login ended unsent, whatever `ssh` printed about it. */
	private passwordLoginStopped = false;
	/** The password login, once it worked; later calls share it. */
	private connection?: SshPasswordConnection;

	constructor(private readonly config: SftpClientConfig) {
		this.run = config.runner ?? spawnSftpBatch;
	}

	/** Existence + best-effort size for one remote path; `undefined` if absent. */
	async stat(remote: string): Promise<SftpFileEntry | undefined> {
		const base = basename(remote);
		// `-ls` ignores the per-command error so a missing path does not abort the
		// batch with a non-zero exit (which we could not tell from auth failures).
		const result = await this.batch([`-ls -l ${quote(remote)}`]);
		this.throwIfConnectFailed(result, "stat");
		for (const entry of parseLsOutput(result.stdout)) {
			if (entry.name === base || entry.name === remote) {
				return { ...entry, name: remote };
			}
		}
		return undefined;
	}

	/** List a remote directory. */
	async readdir(remote: string): Promise<SftpFileEntry[]> {
		const target = remote.length > 0 ? remote : ".";
		const result = await this.batch([`-ls -l ${quote(target)}`]);
		this.throwIfConnectFailed(result, "readdir");
		return parseLsOutput(result.stdout).filter(
			(entry) => entry.name !== "." && entry.name !== "..",
		);
	}

	/** Upload a local file to a remote path (SFTP `put`). */
	async put(localPath: string, remote: string): Promise<void> {
		const result = await this.batch([
			`put ${quote(localPath)} ${quote(remote)}`,
		]);
		this.throwIfFailed(result, "put", remote);
	}

	/** Download a remote path to a local file (SFTP `get`). */
	async get(remote: string, localPath: string): Promise<void> {
		const result = await this.batch([
			`get ${quote(remote)} ${quote(localPath)}`,
		]);
		this.throwIfFailed(result, "get", remote);
	}

	/** Create a remote directory. */
	async mkdir(remote: string): Promise<void> {
		const result = await this.batch([`mkdir ${quote(remote)}`]);
		this.throwIfFailed(result, "mkdir", remote);
	}

	/** Remove a remote file. */
	async remove(remote: string): Promise<void> {
		const result = await this.batch([`rm ${quote(remote)}`]);
		this.throwIfFailed(result, "remove", remote);
	}

	/** Rename / move a remote path. */
	async rename(from: string, to: string): Promise<void> {
		const result = await this.batch([`rename ${quote(from)} ${quote(to)}`]);
		this.throwIfFailed(result, "rename", from);
	}

	/** End the password login's connection, if there is one. */
	async close(): Promise<void> {
		const connection = this.connection;
		this.connection = undefined;
		await connection?.close();
	}

	private async batch(commands: readonly string[]): Promise<SftpBatchResult> {
		const batch = `${commands.join("\n")}\n`;
		const { password, sshKey, timeoutMs } = this.config;
		if (this.connection) return this.sharedBatch(this.connection, batch);
		if (password?.only === true) return this.passwordBatch(batch);
		this.tried(sshKey ? "ssh-key" : "agent-or-config");
		const result = await this.run(this.argv(), batch, timeoutMs);
		if (
			password === undefined ||
			result.exitCode === 0 ||
			startedBatch(result) ||
			!isSshLoginRefusal(result.stderr.toLowerCase())
		) {
			return result;
		}
		if (sshKey) {
			this.passwordNotSent = "ssh-key-selected";
			return result;
		}
		return this.passwordBatch(batch, result);
	}

	/**
	 * Log in with the password only, then run the batch on that connection.
	 * `refused` is the key login's result, returned when the password cannot be
	 * sent; without one, a provider target's SSH `none` login (an empty password)
	 * is tried instead.
	 */
	private async passwordBatch(
		batch: string,
		refused?: SftpBatchResult,
	): Promise<SftpBatchResult> {
		const { timeoutMs } = this.config;
		const plan = await this.passwordPlan();
		if ("timedOut" in plan) {
			return { exitCode: 255, stdout: "", stderr: "`ssh -G` timed out" };
		}
		if ("notSent" in plan) {
			this.passwordNotSent = plan.notSent;
			// OpenSSH asks for the `none` login first on every connection, which is
			// how RouterOS admits an empty password. The key login included it.
			return (
				refused ?? this.run(this.argv({ keyless: true }), batch, timeoutMs)
			);
		}
		const login = await openSshPasswordConnection({
			ssh: this.ssh,
			sshOptions: this.sshOptions(),
			destination: sshUserHost(this.config),
			password: plan.password,
			prompts: plan.prompts,
			canFork: plan.canFork,
			timeoutMs,
		});
		if (login.answered) this.tried("password");
		if (login.connection) {
			this.connection = login.connection;
			return this.sharedBatch(login.connection, batch);
		}
		if (!login.answered) {
			if (login.refused) this.passwordNotSent = "other-prompt";
			else if (login.stderr.includes("ssh_askpass:")) {
				this.passwordNotSent = "helper-failed";
			} else if (isSshLoginRefusal(login.stderr.toLowerCase())) {
				this.passwordNotSent = "not-offered";
			}
		}
		this.passwordLoginStopped = this.passwordNotSent !== undefined;
		return { exitCode: login.exitCode, stdout: "", stderr: login.stderr };
	}

	private async sharedBatch(
		connection: SshPasswordConnection,
		batch: string,
	): Promise<SftpBatchResult> {
		const result = await this.run(
			this.argv({ keyless: true, controlPath: connection.controlPath }),
			batch,
			this.config.timeoutMs,
		);
		if (result.exitCode === 0) return result;
		const reason = await connection.closedReason();
		return reason === undefined
			? result
			: { ...result, stderr: `${result.stderr}\n${reason}`.trim() };
	}

	private get ssh(): string {
		return this.config.sshBinary ?? "ssh";
	}

	/** `ssh` options for the password login; no BatchMode, which forbids one. */
	private sshOptions(): string[] {
		return [
			...this.configOptions(),
			"-p",
			String(this.config.port),
			...sshCommonOptions({ ...this.config, interactive: true }),
		];
	}

	/** A provider target is reached without the user's OpenSSH configuration. */
	private configOptions(): string[] {
		const { password, sshKey, sshKeyOnly } = this.config;
		return (sshKey && sshKeyOnly) || password?.only ? ["-F", "none"] : [];
	}

	/** The password and the prompts to answer, or why it cannot be sent. */
	private async passwordPlan(): Promise<PasswordPlan> {
		// The helper is a shell script; Windows OpenSSH is untested with one.
		const windows = (this.config.platform ?? process.platform) === "win32";
		if (windows && this.config.password?.only !== true) {
			return { notSent: "windows" };
		}
		const password = this.config.password?.read() ?? "";
		if (password === "") return { notSent: "empty" };
		if (windows) return { notSent: "windows" };
		if (!isSendablePassword(password)) return { notSent: "not-sendable" };
		const { timeoutMs } = this.config;
		// Neither opens a connection.
		const [version, facts] = await Promise.all([
			probe([this.ssh, "-V"], timeoutMs),
			probe(
				// `-N` as in the login: without it, `ForkAfterAuthentication` is an error.
				[
					this.ssh,
					"-G",
					"-N",
					...this.sshOptions(),
					"--",
					sshUserHost(this.config),
				],
				timeoutMs,
			),
		]);
		if (version.timedOut || facts.timedOut) return { timedOut: true };
		const supported = supportsForcedAskpass(
			`${version.stdout}\n${version.stderr}`,
		);
		if (supported === false) return { notSent: "openssh-too-old" };
		const login =
			facts.exitCode === 0 ? parseSshLoginFacts(facts.stdout) : undefined;
		if (supported === undefined || login === undefined) {
			return { notSent: "openssh-unreadable" };
		}
		if (!login.passwordAllowed) return { notSent: "ssh-config" };
		return { password, prompts: login.prompts, canFork: login.canFork };
	}

	private tried(login: SftpLogin): void {
		if (!this.loginsTried.includes(login)) this.loginsTried.push(login);
	}

	/**
	 * Build the `sftp` argv (one place so tests can assert it). `keyless` offers
	 * no key and no password; `controlPath` shares the password login.
	 */
	argv(login: { keyless?: boolean; controlPath?: string } = {}): string[] {
		// `sftp` takes the port as `-P` (vs `ssh -p`); the `-i`/`-o` trust + batch
		// options are shared with the ssh execute client via `sshCommonOptions`.
		// Unlike `ssh`, `sftp` reads `host:path`, so an IPv6 host must be bracketed
		// (`x@::1` is "Missing hostname"; `ssh x@[::1]` fails to resolve).
		const { host: bare } = this.config;
		const host =
			bare.includes(":") && !bare.startsWith("[") ? `[${bare}]` : bare;
		// OpenSSH keeps the first value of an option.
		const loginOptions = [
			...(login.keyless ? ["PreferredAuthentications=password"] : []),
			...(login.controlPath
				? ["ControlMaster=no", controlPathOption(login.controlPath)]
				: []),
		].flatMap((option) => ["-o", option]);
		return [
			this.config.binary ?? "sftp",
			...this.configOptions(),
			...loginOptions,
			"-b",
			"-",
			"-P",
			String(this.config.port),
			...sshCommonOptions(this.config),
			"--",
			sshUserHost({ ...this.config, host }),
		];
	}

	/** Connect/auth/host-key failures happen before the batch runs. */
	private throwIfConnectFailed(result: SftpBatchResult, op: string): void {
		if (result.exitCode !== 0) {
			throw this.mapError(result, op);
		}
	}

	private throwIfFailed(
		result: SftpBatchResult,
		op: string,
		remote: string,
	): void {
		if (result.exitCode !== 0) {
			throw this.mapError(result, op, remote);
		}
	}

	private mapError(
		result: SftpBatchResult,
		op: string,
		remote?: string,
	): CentrsError {
		const { host, port } = this.config;
		const stderr = result.stderr.trim();
		const lower = stderr.toLowerCase();
		const context = {
			via: "ssh",
			host,
			port,
			op,
			...(remote ? { remote } : {}),
		};

		if (lower.includes("host key verification failed")) {
			return new CentrsError({
				code: "transport/host-key-mismatch",
				summary: `The SSH host key for ${host} did not match a known key.`,
				remediation:
					"The device's host key changed (or is impersonated). Remove the stale `known_hosts` entry after verifying the device, or pass `--insecure` to skip the check.",
				context,
				causeData: stderr,
			});
		}
		const loggedIn = this.connection !== undefined || startedBatch(result);
		if (isSshAuthFailure(lower, loggedIn) || this.passwordLoginStopped) {
			const sshKeySelected = Boolean(this.config.sshKey);
			return new CentrsError({
				code: "auth/failed",
				summary: `SSH authentication to ${host} failed.`,
				remediation: sftpAuthRemediation(
					this.loginsTried,
					this.passwordNotSent,
				),
				context: {
					...context,
					sshKeySelected,
					loginsTried: [...this.loginsTried],
					...(this.passwordNotSent
						? { passwordNotSent: this.passwordNotSent }
						: {}),
				},
				causeData: stderr,
			});
		}
		if (lower.includes("connection refused")) {
			return new CentrsError({
				code: "transport/connection-refused",
				summary: `SSH connection to ${formatEndpoint(host, port)} was refused.`,
				remediation:
					"Enable the RouterOS SSH service (`/ip service enable ssh`) and confirm the port / firewall.",
				context,
				causeData: stderr,
			});
		}
		if (
			lower.includes("timed out") ||
			lower.includes("operation timed out") ||
			lower.includes("connection timed out")
		) {
			return new CentrsError({
				code: "transport/timeout",
				summary: `SSH connection to ${formatEndpoint(host, port)} timed out.`,
				remediation:
					"Raise `--timeout`, or confirm the host and port are reachable.",
				context,
				causeData: stderr,
			});
		}
		if (
			lower.includes("could not resolve") ||
			lower.includes("name or service not known") ||
			lower.includes("nodename nor servname")
		) {
			return new CentrsError({
				code: "transport/dns",
				summary: `Could not resolve ${host} for SSH.`,
				remediation:
					"Check the host spelling / DNS, or pass a literal address with `--host`.",
				context,
				causeData: stderr,
			});
		}
		// After login: RouterOS refused the operation for the user's policy
		// (`dest open`, `remote mkdir`, `remote delete` — CHR 7.24.5, no `write`).
		if (lower.includes("permission denied")) {
			return new CentrsError({
				code: "routeros/command-failed",
				summary: `RouterOS refused SFTP ${op}${remote ? ` of ${remote}` : ""} on ${host}: permission denied.`,
				remediation:
					"The user logged in, but its group lacks the policy for this operation: upload, mkdir and remove need `write`. `/user print` shows the user's group and `/user group print` its policies.",
				context,
				causeData: stderr,
			});
		}
		// SSH disconnect reason 7 (service not available): RouterOS refuses the
		// SFTP subsystem to a user whose group lacks `ftp` (CHR 7.24.5).
		if (/received disconnect from .* port \d+:7:/.test(lower)) {
			return new CentrsError({
				code: "routeros/session-closed",
				summary: `${host} refused the SFTP session (SSH disconnect reason 7, service not available).`,
				remediation:
					"RouterOS does this when the user's group lacks the `ftp` policy SFTP needs. `/user print` shows the user's group and `/user group print` its policies.",
				context,
				causeData: stderr,
			});
		}
		if (lower.includes("no such file") || lower.includes("not found")) {
			return new CentrsError({
				code: "routeros/command-failed",
				summary: `SFTP ${op} failed: ${remote ?? "path"} not found on ${host}.`,
				remediation:
					"Check the remote path (RouterOS file names have no leading slash); `transfer list` shows what is present.",
				context,
				causeData: stderr,
			});
		}
		return new CentrsError({
			code: "transport/network",
			summary: `SFTP ${op} failed against ${formatEndpoint(host, port)} (exit ${result.exitCode}).`,
			remediation:
				"Re-run with `--format json` for the structured cause, and confirm SSH/SFTP access to the device.",
			context,
			causeData: stderr || `exit ${result.exitCode}`,
		});
	}
}

const LOGIN_LABELS: Record<SftpLogin, string> = {
	"ssh-key": "the selected SSH key",
	"agent-or-config": "keys from the SSH agent and OpenSSH configuration",
	password: "the resolved password",
};

/** What to do about each reason a resolved password was not sent. */
export const passwordNotSentText: Record<SshPasswordNotSent, string> = {
	"ssh-key-selected":
		"A selected SSH key is used alone, so the password was not sent. To log in with the password, unset the key: `meta.settings.sshKey` names where it was set.",
	empty:
		"The resolved password is empty, and the router refused a login without one.",
	windows:
		"centrs cannot send a password over SFTP from Windows yet; use an SSH key.",
	"not-sendable":
		"OpenSSH cannot take this password: it holds a line break or is longer than 1023 bytes. Use an SSH key.",
	"openssh-too-old":
		"Sending a password needs OpenSSH 8.4 or later on this host (`ssh -V`); update it, or use an SSH key.",
	"openssh-unreadable":
		"centrs could not read this host's `ssh -V` and `ssh -G` output, so it did not send the password. Check that `ssh` on PATH is OpenSSH 8.4 or later.",
	"ssh-config":
		"Your OpenSSH configuration sets `PasswordAuthentication no` for this host, so the password was not sent. Change it for this host, or use an SSH key.",
	"not-offered":
		"The router does not offer password login to this user, so the password was not sent. On RouterOS 7.21+, `/ip/ssh password-authentication` (default `yes-if-no-key`) turns it off for a user who has an SSH key: use that key, remove it (`/user/ssh-keys print`), or set the option to `yes`.",
	"other-prompt":
		"Something other than the router asked for a password or confirmation, such as a `ProxyJump` host, and centrs does not answer it. Set up key login to the jump host first.",
	"helper-failed":
		"OpenSSH could not run the password helper centrs writes to the temporary directory, which may be mounted `noexec`, have too long a path, or have `${` in it. Set `TMPDIR` to a short path that allows programs to run.",
};

function sftpAuthRemediation(
	tried: readonly SftpLogin[],
	notSent: SshPasswordNotSent | undefined,
): string {
	const parts = [
		tried.length > 0
			? `Tried ${tried.map((login) => LOGIN_LABELS[login]).join(", then ")}.`
			: "",
		notSent ? passwordNotSentText[notSent] : "",
	];
	if (tried.includes("password")) {
		parts.push(
			"Check the username and password. RouterOS also refuses a correct password after about 10 quick logins, and centrs may use two per transfer: wait 20 seconds without trying, then try once. RouterOS 7.21+ also refuses the password of a user who has an SSH key unless `/ip/ssh password-authentication` is `yes` (default `yes-if-no-key`).",
		);
	} else if (notSent === undefined) {
		parts.push(
			"Install the matching public key for the user on the device (`/user/ssh-keys import`; `/user/ssh-keys print` lists the user's keys), or give a password. On RouterOS 7.21+, `/ip/ssh password-authentication` (default `yes-if-no-key`) refuses password login for a user who has a key.",
		);
	}
	parts.push("Confirm the user's group has the `ssh` policy.");
	return parts.filter(Boolean).join(" ");
}

/**
 * Parse `sftp` `ls -l` output into entries. Tolerant of column variation: a
 * strict OpenSSH long-name shape is tried first, then a loose fallback (perms +
 * trailing name + largest integer as size). Lines that are not listings (the
 * `sftp>` echo, blank lines) are skipped.
 */
export function parseLsOutput(stdout: string): SftpFileEntry[] {
	const entries: SftpFileEntry[] = [];
	for (const rawLine of stdout.split("\n")) {
		const line = rawLine.replace(/\r$/, "");
		const entry = parseLsLine(line);
		if (entry) {
			entries.push(entry);
		}
	}
	return entries;
}

const STRICT_LS =
	/^([-dlbcps])([-rwxsStT]{9})\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/;

function parseLsLine(line: string): SftpFileEntry | undefined {
	const trimmed = line.trimEnd();
	if (trimmed.trim().length === 0) {
		return undefined;
	}
	// Skip the interactive echo lines some sftp builds emit in batch mode.
	if (trimmed.startsWith("sftp>") || trimmed.startsWith("Connected to")) {
		return undefined;
	}
	const strict = STRICT_LS.exec(trimmed);
	if (strict) {
		const typeChar = strict[1] as string;
		const size = Number.parseInt(strict[3] as string, 10);
		return {
			name: basename((strict[4] as string).trim()),
			type: typeFromPermChar(typeChar),
			...(Number.isNaN(size) ? {} : { size }),
		};
	}
	// Loose fallback: only treat lines that *look* like a long listing (start
	// with a permission/type character followed by rwx flags). Name + type only —
	// no size guess, because the size column position is server-format-dependent
	// and a bad guess (e.g. grabbing a year out of the date) is worse than none.
	if (!/^[-dlbcps][-rwxsStT]{9}\s/.test(trimmed)) {
		return undefined;
	}
	const tokens = trimmed.split(/\s+/);
	const name = tokens[tokens.length - 1];
	if (!name) {
		return undefined;
	}
	return {
		name: basename(name),
		type: typeFromPermChar(trimmed[0] as string),
	};
}

function typeFromPermChar(char: string): SftpFileEntry["type"] {
	if (char === "d") {
		return "directory";
	}
	if (char === "-") {
		return "file";
	}
	return "other";
}

/**
 * Quote a path for an `sftp` batch command line. RouterOS file names never carry
 * a double-quote or newline; rejecting them keeps the batch un-injectable.
 */
export function quote(path: string): string {
	if (/["\n\r]/.test(path)) {
		throw new CentrsError({
			code: "input/invalid-path",
			summary: `Path contains a character SFTP cannot quote: ${path}`,
			remediation:
				"Remove the double quotes or newlines from the path; centrs cannot quote them for SFTP.",
			context: { path },
		});
	}
	return `"${path}"`;
}

function basename(path: string): string {
	const parts = path.split("/").filter(Boolean);
	return parts[parts.length - 1] ?? path;
}

/** `sftp` echoes each batch command to stdout once it is logged in. */
function startedBatch(result: SftpBatchResult): boolean {
	return result.stdout.trim() !== "";
}

/**
 * Default runner: spawn the host `sftp`, feed the batch on stdin, and capture
 * stdout/stderr with a hard kill timeout. No shell — argv is passed directly, so
 * hostnames / paths from the CDB cannot inject commands.
 */
function startSftp(argv: readonly string[]) {
	try {
		return Bun.spawn(argv as string[], {
			env: sshEnvironment(),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (cause) {
		// `sftp` not on PATH (ENOENT) — Bun.spawn throws synchronously. Without this
		// the failure surfaces as `internal/unhandled` (or a raw stack) instead of an
		// actionable transport error.
		throw new CentrsError({
			code: "transport/local-tool-missing",
			summary: `Cannot launch the host \`${argv[0]}\` client for the SFTP transfer.`,
			remediation:
				"Install an OpenSSH client so `sftp` is on PATH (macOS ships it; Debian/Ubuntu: `openssh-client`), or use `--via rest` / `--via native` for files ≤60 KB.",
			context: { binary: argv[0] },
			cause,
		});
	}
}

async function spawnSftpBatch(
	argv: readonly string[],
	batch: string,
	timeoutMs: number,
): Promise<SftpBatchResult> {
	const deadline = Date.now() + timeoutMs;
	const proc = startSftp(argv);
	const output = [collectText(proc.stdout), collectText(proc.stderr)] as const;
	proc.stdin.write(batch);
	await proc.stdin.end();

	const timedOut = !(await settlesWithin(proc.exited, timeoutMs));
	if (timedOut) await stopProcess(proc);
	// A proxy can hold the pipes open after `sftp` has gone.
	const drainMs = timedOut ? undefined : deadline - Date.now();
	const [stdout, stderr] = await Promise.all([
		output[0].finish(drainMs),
		output[1].finish(drainMs),
	]);
	return {
		exitCode: proc.exitCode ?? 255,
		stdout,
		stderr: timedOut ? `${stderr}\nConnection timed out`.trim() : stderr,
	};
}

/** Run `ssh -V` / `ssh -G`; a failure to launch is a nonzero exit. */
async function probe(
	argv: readonly string[],
	timeoutMs: number,
): Promise<SftpBatchResult & { timedOut: boolean }> {
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const proc = Bun.spawn(argv as string[], {
			env: sshEnvironment(),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		timer = setTimeout(() => {
			timedOut = true;
			proc.kill("SIGKILL");
		}, timeoutMs);
		const stdout = collectText(proc.stdout);
		const stderr = collectText(proc.stderr);
		const exitCode = await proc.exited;
		return {
			exitCode,
			stdout: await stdout.finish(),
			stderr: await stderr.finish(),
			timedOut,
		};
	} catch (cause) {
		return { exitCode: -1, stdout: "", stderr: String(cause), timedOut };
	} finally {
		clearTimeout(timer);
	}
}
