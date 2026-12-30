/**
 * Password login for the host OpenSSH client (#750): one `ssh` connection that
 * logs in through `SSH_ASKPASS`, which later `sftp` runs share.
 *
 * One login per transfer matters on RouterOS: after about 10 quick logins it
 * refuses a correct password, for every user, until it has been left alone for a
 * while (CHR 7.24.8 + 7.25.3; tikoci/quickchr#475).
 * Refused tries count too, and a transfer is several `sftp` runs. OpenSSH connection sharing (`-M`) gives
 * each run its own session on the one connection.
 *
 * OpenSSH takes no password on argv or stdin; with `SSH_ASKPASS_REQUIRE=force`
 * (OpenSSH 8.4+) it runs a helper program with the prompt as its one argument
 * and reads the answer from the helper's stdout. `ssh` hands the same
 * environment to the `ssh` it starts for a `ProxyJump`, which then asks the
 * same helper for the *jump host's* password, and it also uses the helper for
 * key passphrases and host-key questions. So the helper answers one process
 * and one prompt only: the `ssh` centrs started, asking for the target's
 * password (computed from `ssh -G`). The prompt alone is not enough: it has no
 * port, so a jump host on the target's address can ask with the same text.
 *
 * Grounding (CHR 7.25.3, OpenSSH 10.6): the prompt is
 * `<user>@<host>'s password: `, where host is `HostKeyAlias`, else `HostName`,
 * in lower case as `ssh -G` prints it. Older clients cut the user at 30 bytes
 * and the host at 128.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Why a resolved password was not sent. Stable ids, in `auth/failed` context. */
export type SshPasswordNotSent =
	| "ssh-key-selected"
	| "empty"
	| "windows"
	| "not-sendable"
	| "openssh-too-old"
	| "openssh-unreadable"
	| "ssh-config"
	| "not-offered"
	| "other-prompt"
	| "helper-failed";

/** `ssh`'s askpass reader takes at most this many bytes, up to a line break. */
const ASKPASS_MAX_BYTES = 1023;

/** True when askpass can carry this password unchanged. */
export function isSendablePassword(password: string): boolean {
	return (
		!/[\r\n\0]/.test(password) &&
		Buffer.byteLength(password, "utf8") <= ASKPASS_MAX_BYTES
	);
}

/** `SSH_ASKPASS_REQUIRE` arrived in OpenSSH 8.4; `undefined` when unreadable. */
export function supportsForcedAskpass(
	versionText: string,
): boolean | undefined {
	const match = /OpenSSH_(?:for_Windows_)?(\d+)\.(\d+)/.exec(versionText);
	if (!match) return undefined;
	const major = Number(match[1]);
	return major > 8 || (major === 8 && Number(match[2]) >= 4);
}

/** What `ssh -G` says about the login centrs is about to attempt. */
export interface SshLoginFacts {
	/** Every spelling of the target's own password prompt. */
	prompts: string[];
	/** The user's OpenSSH configuration permits password login. */
	passwordAllowed: boolean;
	/** The client has `ForkAfterAuthentication` (OpenSSH 8.7+). */
	canFork: boolean;
}

/** Read the prompt and password setting from `ssh -G` output. */
export function parseSshLoginFacts(output: string): SshLoginFacts | undefined {
	const values = new Map<string, string>();
	for (const line of output.split(/\r?\n/)) {
		const space = line.indexOf(" ");
		if (space > 0 && !values.has(line.slice(0, space))) {
			values.set(line.slice(0, space), line.slice(space + 1));
		}
	}
	const user = values.get("user");
	const alias = values.get("hostkeyalias");
	// Absent when unset, so `none` is a literal alias.
	const host = alias ?? values.get("hostname");
	if (!user || !host) return undefined;
	// OpenSSH lowers ASCII letters only.
	const lower = host.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
	const prompts = [
		`${user}@${lower}'s password: `,
		`${cutBytes(user, 30)}@${cutBytes(lower, 128)}'s password: `,
	];
	return {
		prompts: [...new Set(prompts)],
		passwordAllowed: values.get("passwordauthentication") !== "no",
		canFork: values.has("forkafterauthentication"),
	};
}

function cutBytes(text: string, max: number): string {
	return Buffer.from(text, "utf8").subarray(0, max).toString("utf8");
}

/**
 * Shell builtins only, so it needs nothing from the environment. An exported
 * `SHELLOPTS=xtrace` would print the password to `ssh`'s stderr, so tracing goes
 * off first.
 */
const HELPER = `#!/bin/sh
set +x +v
dir=\${0%/*}
IFS= read -r ssh < "$dir/ssh-pid"
while IFS= read -r want; do
	if [ "$PPID" = "$ssh" ] && [ "$1" = "$want" ]; then
		IFS= read -r password < "$dir/password"
		: > "$dir/answered"
		printf '%s\\n' "$password"
		exit 0
	fi
done < "$dir/prompts"
: > "$dir/refused"
exit 1
`;

/** Record the process id, which `exec` keeps, before `ssh` can ask anything. */
const START_SSH = `printf '%s\\n' "$$" > "$0" && exec "$@"`;

/**
 * The environment for `ssh` and `sftp`, without centrs's own passwords: a
 * `ProxyCommand` or `Match exec` in the user's configuration inherits it, and
 * `SendEnv` could pass it on.
 */
export function sshEnvironment(): Record<string, string | undefined> {
	return Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !/^CENTRS_.*PASSWORD/i.test(name),
		),
	);
}

/**
 * Read a child's output without depending on end-of-file: a command from the
 * user's configuration can hold the pipe open after `ssh` itself has gone.
 */
export function collectText(stream: ReadableStream<Uint8Array>): {
	/** Call once the child has exited; waits at most `ms`, at least 250. */
	finish(ms?: number): Promise<string>;
} {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	const ended = (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			text += decoder.decode(value, { stream: true });
		}
	})().catch(() => {});
	return {
		finish: async (ms = 0) => {
			await settlesWithin(ended, Math.max(250, ms));
			await reader.cancel().catch(() => {});
			return text;
		},
	};
}

/** Whether `promise` settles in time. Leaves no timer to keep centrs running. */
export async function settlesWithin(
	promise: Promise<unknown>,
	ms: number,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

interface Stoppable {
	exited: Promise<number>;
	kill(signal?: NodeJS.Signals): void;
}

/** SIGTERM, so OpenSSH stops its own children; SIGKILL if it ignores that. */
export async function stopProcess(proc: Stoppable): Promise<void> {
	proc.kill();
	if (await settlesWithin(proc.exited, 1000)) return;
	proc.kill("SIGKILL");
	await settlesWithin(proc.exited, 1000);
}

/** The socket path as an OpenSSH option value, which expands `%` tokens. */
export function controlPathOption(path: string): string {
	const literal = path.replaceAll("%", "%%").replace(/["\\]/g, "\\$&");
	return `ControlPath="${literal}"`;
}

/** A logged-in `ssh` that later runs reach through `controlPath`. */
export interface SshPasswordConnection {
	controlPath: string;
	/**
	 * What `ssh` printed, if the router has closed the connection. RouterOS gives
	 * its reason there, not to the `sftp` run that shared it.
	 */
	closedReason(): Promise<string | undefined>;
	close(): Promise<void>;
}

export interface SshPasswordLoginResult {
	/** Set when the login worked. */
	connection?: SshPasswordConnection;
	exitCode: number;
	stderr: string;
	/** The helper gave the password to the target's own prompt. */
	answered: boolean;
	/** Something else (a jump host, a host-key question) asked and got nothing. */
	refused: boolean;
}

interface LiveConnection {
	dir: string;
	proc?: Stoppable;
}

/** OpenSSH adds a 17-byte suffix while it creates the socket; macOS allows 104. */
const CONTROL_PATH_MAX_BYTES = 104 - 17 - 1;

/**
 * Log in with `password` and keep the connection open. The helper and the
 * password sit in a new owner-only directory and are removed as soon as the
 * login settles. The directory then holds only the control socket until
 * `close()`. A process exit or signal removes all of it and ends `ssh`.
 */
export async function openSshPasswordConnection(options: {
	ssh: string;
	/** Port, trust and timeout options, without BatchMode. */
	sshOptions: readonly string[];
	destination: string;
	password: string;
	prompts: readonly string[];
	canFork: boolean;
	timeoutMs: number;
}): Promise<SshPasswordLoginResult> {
	// mkdtemp creates the directory 0700.
	const dir = mkdtempSync(join(tmpdir(), "centrs-ssh-"));
	const live: LiveConnection = { dir };
	track(live);
	const controlPath = join(dir, "s");
	const secrets = ["password", "prompts", "askpass", "ssh-pid"].map((name) =>
		join(dir, name),
	);
	try {
		// OpenSSH expands `${NAME}` in the socket path and has no escape for it.
		if (
			Buffer.byteLength(controlPath) > CONTROL_PATH_MAX_BYTES ||
			controlPath.includes("${")
		) {
			await release(live);
			return {
				exitCode: -1,
				stderr: `ssh_askpass: ${dir} cannot hold the ssh control socket: it is too long or has \${ in it`,
				answered: false,
				refused: false,
			};
		}
		const [passwordFile, promptsFile, helper, pidFile] = secrets as [
			string,
			string,
			string,
			string,
		];
		writeFileSync(passwordFile, `${options.password}\n`, { mode: 0o600 });
		writeFileSync(promptsFile, `${options.prompts.join("\n")}\n`, {
			mode: 0o600,
		});
		writeFileSync(helper, HELPER, { mode: 0o700 });
		const proc = Bun.spawn(
			[
				"/bin/sh",
				"-c",
				START_SSH,
				pidFile,
				options.ssh,
				"-M",
				"-N",
				// The user's configuration still applies; these keep it from sending
				// `ssh` to the background or doing more than logging in.
				...[
					controlPathOption(controlPath),
					"ControlPersist=no",
					"ClearAllForwardings=yes",
					"PermitLocalCommand=no",
					"RemoteCommand=none",
					"BatchMode=no",
					"PreferredAuthentications=password",
					"NumberOfPasswordPrompts=1",
					// A forked `ssh` would outlive the process centrs stops.
					...(options.canFork ? ["ForkAfterAuthentication=no"] : []),
				].flatMap((option) => ["-o", option]),
				...options.sshOptions,
				"--",
				options.destination,
			],
			{
				env: {
					...sshEnvironment(),
					SSH_ASKPASS: helper,
					SSH_ASKPASS_REQUIRE: "force",
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		live.proc = proc;
		const stderr = collectText(proc.stderr);
		const running = () => proc.exitCode === null && proc.signalCode === null;
		// `ssh` creates the control socket only after the login succeeds.
		const deadline = Date.now() + options.timeoutMs;
		while (!existsSync(controlPath) && running() && Date.now() < deadline) {
			await Bun.sleep(20);
		}
		const outcome = {
			answered: existsSync(join(dir, "answered")),
			refused: existsSync(join(dir, "refused")),
		};
		if (!existsSync(controlPath)) {
			const timedOut = running();
			await release(live);
			const text = await stderr.finish();
			return {
				...outcome,
				exitCode: proc.exitCode ?? 255,
				stderr: timedOut ? `${text}\nConnection timed out`.trim() : text,
			};
		}
		for (const file of secrets) rmSync(file, { force: true });
		return {
			...outcome,
			exitCode: 0,
			stderr: "",
			connection: {
				controlPath,
				closedReason: async () => {
					await settlesWithin(proc.exited, 300);
					return running() ? undefined : await stderr.finish();
				},
				// Only the socket is left, so a failure to delete it is no reason to
				// fail the transfer or hide the error it ended with.
				close: () => release(live).catch(() => {}),
			},
		};
	} catch (error) {
		await release(live).catch(() => {});
		throw error;
	}
}

async function release(live: LiveConnection): Promise<void> {
	const stopped = live.proc && stopProcess(live.proc);
	try {
		// The password goes first, without waiting for `ssh`.
		removeDirectory(live.dir);
	} catch {
		// Tried again below.
	}
	await stopped;
	try {
		removeDirectory(live.dir);
	} finally {
		if (connections.delete(live) && connections.size === 0) stopTracking();
	}
}

/**
 * A stopped `ssh` deletes its socket itself. When that lands inside `rmSync`,
 * the empty directory can stay behind (seen on macOS), so look again.
 */
function removeDirectory(dir: string): void {
	// By name: a directory that cannot be deleted keeps all its files.
	rmSync(join(dir, "password"), { force: true });
	for (let attempt = 1; attempt <= 5 && existsSync(dir); attempt++) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch (error) {
			if (attempt === 5) throw error;
		}
	}
}

const connections = new Set<LiveConnection>();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function releaseAll(): void {
	for (const live of connections) {
		live.proc?.kill();
		try {
			removeDirectory(live.dir);
		} catch {
			// The process is ending; the other connections still need cleaning up.
		}
	}
	connections.clear();
}

/** Clean up, then let the signal do what it would have done. */
function onSignal(signal: NodeJS.Signals): void {
	releaseAll();
	stopTracking();
	// Another listener (a library caller's own) decides whether to exit.
	if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function stopTracking(): void {
	process.off("exit", releaseAll);
	for (const signal of SIGNALS) process.off(signal, onSignal);
}

function track(live: LiveConnection): void {
	if (connections.size === 0) {
		process.on("exit", releaseAll);
		for (const signal of SIGNALS) process.on(signal, onSignal);
	}
	connections.add(live);
}
