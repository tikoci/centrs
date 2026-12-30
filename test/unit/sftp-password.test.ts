import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CentrsError } from "../../src/index.ts";
import {
	type SftpBatchResult,
	SftpClient,
	type SftpClientConfig,
} from "../../src/protocols/sftp.ts";
import {
	controlPathOption,
	isSendablePassword,
	parseSshLoginFacts,
	supportsForcedAskpass,
} from "../../src/protocols/ssh-password.ts";

/**
 * SFTP password login (#750) against a fake `ssh` that runs the real askpass
 * helper. The real OpenSSH and RouterOS behavior is in
 * `test/integration/sftp-password.test.ts`.
 *
 * cspell:ignore drwx esac
 */

const SECRET = " pä$x\"'\\ w ";
const TARGET_PROMPT = "admin@192.0.2.10's password: ";
const REFUSED = "admin@192.0.2.10: Permission denied (publickey,password).";

describe("password login helpers", () => {
	test("SSH_ASKPASS_REQUIRE needs OpenSSH 8.4", () => {
		expect(supportsForcedAskpass("OpenSSH_8.2p1 Ubuntu-4")).toBe(false);
		expect(supportsForcedAskpass("OpenSSH_8.4p1 Debian-5")).toBe(true);
		expect(supportsForcedAskpass("OpenSSH_10.6p1, OpenSSL 3.6.5")).toBe(true);
		expect(supportsForcedAskpass("OpenSSH_for_Windows_9.5p1")).toBe(true);
		expect(supportsForcedAskpass("Dropbear v2024.86")).toBeUndefined();
	});

	test("the prompt names HostKeyAlias before HostName, in lower case", () => {
		expect(parseSshLoginFacts("user admin\nhostname Router.LAN\n")).toEqual({
			prompts: ["admin@router.lan's password: "],
			passwordAllowed: true,
			canFork: false,
		});
		expect(
			parseSshLoginFacts(
				[
					"user admin",
					"hostname 192.0.2.1",
					"hostkeyalias core",
					"passwordauthentication no",
					"forkafterauthentication yes",
				].join("\n"),
			),
		).toEqual({
			prompts: ["admin@core's password: "],
			passwordAllowed: false,
			canFork: true,
		});
		// A literal alias; only ASCII letters are lowered (OpenSSH 10.6).
		for (const [alias, host] of [
			["none", "none"],
			["Ä1B", "Ä1b"],
		]) {
			expect(
				parseSshLoginFacts(`user a\nhostname r1\nhostkeyalias ${alias}\n`)
					?.prompts,
			).toEqual([`a@${host}'s password: `]);
		}
		expect(parseSshLoginFacts("nonsense")).toBeUndefined();
	});

	test("a long user name is also accepted as older clients cut it", () => {
		const user = "a".repeat(40);
		expect(parseSshLoginFacts(`user ${user}\nhostname r1\n`)?.prompts).toEqual([
			`${user}@r1's password: `,
			`${"a".repeat(30)}@r1's password: `,
		]);
	});

	test("askpass cannot carry line breaks, NUL or over 1023 bytes", () => {
		expect(isSendablePassword(SECRET)).toBe(true);
		expect(isSendablePassword("a\nb")).toBe(false);
		expect(isSendablePassword("a\rb")).toBe(false);
		expect(isSendablePassword("a\0b")).toBe(false);
		expect(isSendablePassword("é".repeat(512))).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")("SFTP password login", () => {
	let fake: string;
	let tmp: string;
	let savedTmp: string | undefined;

	beforeEach(() => {
		// Short names: the control socket lives under TMPDIR.
		fake = mkdtempSync(join(tmpdir(), "cf-"));
		tmp = mkdtempSync(join(tmpdir(), "ct-"));
		savedTmp = process.env["TMPDIR"];
		process.env["TMPDIR"] = tmp;
		fakeSsh();
	});
	afterEach(() => {
		if (savedTmp === undefined) delete process.env["TMPDIR"];
		else process.env["TMPDIR"] = savedTmp;
		rmSync(fake, { recursive: true, force: true });
		rmSync(tmp, { recursive: true, force: true });
	});

	/** `$1` cases: `-V`, `-G`, else the login, which asks each prompt in turn. */
	function fakeSsh(
		options: {
			version?: string;
			config?: string;
			prompts?: string[];
			mode?: "login" | "hang" | "stubborn" | "not-offered" | "jump" | "held";
			/** `ssh -G` runs a command that outlives it, as `Match exec` can. */
			slowConfig?: boolean;
		} = {},
	): void {
		writeFileSync(join(fake, "want"), `${SECRET}\n`);
		writeFileSync(
			join(fake, "prompts"),
			(options.prompts ?? [TARGET_PROMPT]).map((p) => `${p}\n`).join(""),
		);
		writeFileSync(
			join(fake, "config"),
			options.config ?? "user admin\nhostname 192.0.2.10\n",
		);
		writeFileSync(
			join(fake, "ssh"),
			`#!/bin/sh
[ "$1" = warm ] && exit 0
d=${fake}
printf '%s\\n' "$*" >> "$d/argv"
case "$1" in
-V) echo '${options.version ?? "OpenSSH_9.9p1"}' >&2; exit 0;;
-G) ${options.slowConfig ? "sleep 3;" : ""} cat "$d/config"; exit 0;;
esac
env > "$d/env"
secrets=\${SSH_ASKPASS%/*}
ls -ld "$secrets" "$secrets/password" | cut -c1-10 > "$d/modes"
echo $$ > "$d/pid"
[ '${options.mode ?? "login"}' = hang ] && exec sleep 30
[ '${options.mode ?? "login"}' = stubborn ] && trap '' TERM && exec sleep 30
[ '${options.mode ?? "login"}' = held ] && sleep 3
if [ '${options.mode ?? "login"}' = not-offered ]; then
	echo 'admin@192.0.2.10: Permission denied (publickey).' >&2; exit 255
fi
while IFS= read -r prompt; do
	if [ '${options.mode ?? "login"}' = jump ]; then
		# Another process with the same environment, as ProxyJump's ssh is.
		sh -c '"$SSH_ASKPASS" "$1" > "$2"; exit 1' sh "$prompt" "$d/answer"
	else
		"$SSH_ASKPASS" "$prompt" > "$d/answer"
	fi
done < "$d/prompts"
if cmp -s "$d/answer" "$d/want"; then
	: > "$secrets/s"; exec sleep 30
fi
echo '${REFUSED}' >&2
exit 255
`,
		);
		chmodSync(join(fake, "ssh"), 0o700);
		warm(join(fake, "ssh"));
	}

	/** macOS scans a new script on its first run, which can outlast a short timeout. */
	function warm(script: string): void {
		expect(Bun.spawnSync([script, "warm"]).exitCode).toBe(0);
	}

	interface Run {
		argv: string;
		secretsLeft: string[];
	}

	/** An sftp whose key login is refused; a shared connection works. */
	function client(overrides: Partial<SftpClientConfig> = {}): {
		client: SftpClient;
		runs: Run[];
	} {
		const runs: Run[] = [];
		const run = async (argv: readonly string[]): Promise<SftpBatchResult> => {
			const text = argv.join(" ");
			const left = readdirSync(tmp).flatMap((dir) =>
				readdirSync(join(tmp, dir)),
			);
			runs.push({ argv: text, secretsLeft: left });
			return text.includes("ControlPath=")
				? { exitCode: 0, stdout: "", stderr: "" }
				: { exitCode: 255, stdout: "", stderr: REFUSED };
		};
		return {
			runs,
			client: new SftpClient({
				host: "192.0.2.10",
				port: 22,
				username: "admin",
				timeoutMs: 5000,
				password: { read: () => SECRET },
				runner: run,
				sshBinary: join(fake, "ssh"),
				...overrides,
			}),
		};
	}

	const sshArgv = (): string =>
		existsSync(join(fake, "argv"))
			? readFileSync(join(fake, "argv"), "utf8")
			: "";
	const logins = (): number =>
		sshArgv()
			.split("\n")
			.filter((line) => line.startsWith("-M")).length;

	async function failure(sftp: SftpClient): Promise<CentrsError> {
		try {
			await sftp.stat("x");
		} catch (error) {
			return error as CentrsError;
		} finally {
			await sftp.close();
		}
		throw new Error("expected a failure");
	}

	test("a refused key login is followed by one password login, shared by later calls", async () => {
		const { client: sftp, runs } = client();
		await sftp.stat("x");
		await sftp.mkdir("d");
		await sftp.remove("d");
		expect(runs).toHaveLength(4);
		expect(runs[0]?.argv).not.toContain("ControlPath=");
		for (const run of runs.slice(1)) {
			expect(run.argv).toContain("ControlMaster=no");
			expect(run.argv).toContain("BatchMode=yes");
			// Only the socket is left once the login is done.
			expect(run.secretsLeft.sort()).toEqual(["answered", "s"]);
		}
		expect(logins()).toBe(1);
		expect(readFileSync(join(fake, "answer"), "utf8")).toBe(`${SECRET}\n`);
		expect(readFileSync(join(fake, "modes"), "utf8")).toBe(
			"drwx------\n-rw-------\n",
		);
		expect(sshArgv()).not.toContain(SECRET);
		expect(runs.map((run) => run.argv).join()).not.toContain(SECRET);
		await sftp.close();
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("a wrong password is one attempt and leaves nothing behind", async () => {
		const { client: sftp } = client({ password: { read: () => "wrong-pw" } });
		const error = await failure(sftp);
		expect(error.code).toBe("auth/failed");
		expect(error.context?.["loginsTried"]).toEqual([
			"agent-or-config",
			"password",
		]);
		expect(error.context?.["passwordNotSent"]).toBeUndefined();
		expect(error.remediation).toContain("yes-if-no-key");
		expect(JSON.stringify(error.toJSON())).not.toContain("wrong-pw");
		expect(logins()).toBe(1);
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("a timeout removes the secrets and is transport/timeout", async () => {
		fakeSsh({ mode: "hang" });
		const { client: sftp } = client({ timeoutMs: 300 });
		expect((await failure(sftp)).code).toBe("transport/timeout");
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("an ssh that ignores SIGTERM is killed soon after the timeout", async () => {
		fakeSsh({ mode: "stubborn" });
		const started = Date.now();
		const error = await failure(client({ timeoutMs: 300 }).client);
		expect(error.code).toBe("transport/timeout");
		expect(Date.now() - started).toBeLessThan(4000);
		expect(readdirSync(tmp)).toEqual([]);
		const pid = Number(readFileSync(join(fake, "pid"), "utf8"));
		expect(() => process.kill(pid, 0)).toThrow();
	});

	test("a temporary directory that cannot be deleted never keeps the password", async () => {
		const { client: sftp } = client();
		await sftp.stat("x");
		fakeSsh({ mode: "hang" });
		const { client: hanging } = client({ timeoutMs: 1000 });
		const login = hanging.stat("x").catch(() => {});
		await Bun.sleep(500);
		const files = () =>
			readdirSync(tmp).flatMap((dir) => readdirSync(join(tmp, dir)));
		expect(files()).toContain("password");
		chmodSync(tmp, 0o500);
		try {
			// A finished transfer does not fail over it either.
			await sftp.close();
			await login;
		} finally {
			chmodSync(tmp, 0o700);
		}
		expect(files()).not.toContain("password");
	});

	test("the helper answers no other prompt, such as a jump host's", async () => {
		fakeSsh({
			prompts: [
				"jump@192.0.2.1's password: ",
				"Enter passphrase for key '/k': ",
				"Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
			],
		});
		const error = await failure(client().client);
		expect(error.code).toBe("auth/failed");
		expect(error.context?.["passwordNotSent"]).toBe("other-prompt");
		expect(readFileSync(join(fake, "answer"), "utf8")).toBe("");
	});

	test("a config command that holds the pipes does not outlast the timeout", async () => {
		for (const options of [{ slowConfig: true }, { mode: "held" }] as const) {
			fakeSsh(options);
			const started = Date.now();
			const error = await failure(client({ timeoutMs: 300 }).client);
			expect(error.code).toBe("transport/timeout");
			expect(Date.now() - started).toBeLessThan(2000);
			expect(readdirSync(tmp)).toEqual([]);
		}
	});

	test("a proxy that holds sftp's pipes does not outlast the timeout", async () => {
		const binary = join(fake, "sftp");
		writeFileSync(
			binary,
			'#!/bin/sh\n[ "$1" = warm ] && exit 0\nsleep 5 &\nsleep 30\n',
			{ mode: 0o700 },
		);
		warm(binary);
		const started = Date.now();
		const error = await failure(
			client({ timeoutMs: 300, binary, runner: undefined }).client,
		);
		expect(error.code).toBe("transport/timeout");
		expect(Date.now() - started).toBeLessThan(3000);
	});

	test("a disconnect after login does not start a password login", async () => {
		const { client: sftp } = client({
			runner: async () => ({
				exitCode: 255,
				stdout: 'sftp> -ls -l "x"\n',
				stderr: "Received disconnect from 192.0.2.10 port 22:14: \r\n",
			}),
		});
		expect((await failure(sftp)).code).toBe("transport/network");
		expect(sshArgv()).toBe("");
	});

	test("ssh gets no centrs password variable, and shell tracing shows none", async () => {
		// `SHELLOPTS` turns tracing on where /bin/sh is bash, as on macOS.
		const added = {
			CENTRS_PASSWORD: "env-secret-1",
			CENTRS_CDB_PASSWORD: "env-secret-2",
			SHELLOPTS: "xtrace",
		};
		const saved = Object.keys(added).map(
			(name) => [name, process.env[name]] as const,
		);
		Object.assign(process.env, added);
		try {
			const { client: sftp } = client({ password: { read: () => "wrong-pw" } });
			const error = await failure(sftp);
			expect(error.context?.["loginsTried"]).toContain("password");
			expect(JSON.stringify(error.toJSON())).not.toContain("wrong-pw");
			expect(String(error.causeData)).not.toContain("wrong-pw");
			expect(readFileSync(join(fake, "env"), "utf8")).not.toContain(
				"env-secret",
			);
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	test("the control socket path is a literal OpenSSH option value", () => {
		expect(controlPathOption('/t/a b%h"c\\d/s')).toBe(
			'ControlPath="/t/a b%%h\\"c\\\\d/s"',
		);
	});

	test("a provider's key reads no OpenSSH configuration", () => {
		const provider = client({ sshKey: "/k", sshKeyOnly: true }).client.argv();
		expect(provider.slice(1, 3)).toEqual(["-F", "none"]);
		expect(client({ sshKey: "/k" }).client.argv()).not.toContain("-F");
	});

	test("a jump host asking with the target's own prompt gets nothing", async () => {
		fakeSsh({ mode: "jump" });
		const error = await failure(client().client);
		expect(error.context?.["passwordNotSent"]).toBe("other-prompt");
		expect(error.context?.["loginsTried"]).toEqual(["agent-or-config"]);
		expect(readFileSync(join(fake, "answer"), "utf8")).toBe("");
	});

	test("a client that can fork is told not to, and an older one is not", async () => {
		const base = "user admin\nhostname 192.0.2.10\n";
		for (const [config, expected] of [
			[`${base}forkafterauthentication yes\n`, true],
			[base, false],
		] as const) {
			fakeSsh({ config });
			rmSync(join(fake, "argv"), { force: true });
			const { client: sftp } = client();
			await sftp.stat("x");
			await sftp.close();
			expect(sshArgv().includes("ForkAfterAuthentication=no")).toBe(expected);
		}
	});

	test("a selected key is used alone, and the password is not even read", async () => {
		const { client: sftp, runs } = client({
			sshKey: "/k",
			password: {
				read: () => {
					throw new Error("read");
				},
			},
		});
		const error = await failure(sftp);
		expect(error.context).toMatchObject({
			sshKeySelected: true,
			loginsTried: ["ssh-key"],
			passwordNotSent: "ssh-key-selected",
		});
		expect(runs).toHaveLength(1);
		expect(sshArgv()).toBe("");
	});

	test("the password is not read when the key login works", async () => {
		const { client: sftp } = client({
			password: {
				read: () => {
					throw new Error("read");
				},
			},
			runner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
		});
		expect(await sftp.stat("x")).toBeUndefined();
	});

	test("a changed host key fails before any password", async () => {
		const { client: sftp } = client({
			runner: async () => ({
				exitCode: 255,
				stdout: "",
				stderr: "Host key verification failed.",
			}),
		});
		expect((await failure(sftp)).code).toBe("transport/host-key-mismatch");
		expect(sshArgv()).toBe("");
	});

	test("password only offers no agent key", async () => {
		const { client: sftp, runs } = client({
			password: { read: () => SECRET, only: true },
		});
		await sftp.stat("x");
		await sftp.close();
		expect(runs).toHaveLength(1);
		expect(runs[0]?.argv).toContain("PreferredAuthentications=password");
		// The user's OpenSSH configuration could send the password elsewhere.
		const calls = [...sshArgv().trim().split("\n"), runs[0]?.argv].filter(
			(argv) => argv !== "-V",
		);
		expect(calls).toHaveLength(3);
		for (const argv of calls) expect(argv).toContain("-F none");
	});

	test("an empty provider password uses SSH's none login, with no helper", async () => {
		const { client: sftp, runs } = client({
			password: { read: () => "", only: true },
			platform: "win32",
			runner: async (argv) => {
				runs.push({ argv: argv.join(" "), secretsLeft: [] });
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		await sftp.stat("x");
		expect(runs[0]?.argv).toContain("PreferredAuthentications=password");
		expect(sshArgv()).toBe("");
	});

	for (const [reason, setup, overrides] of [
		["windows", {}, { platform: "win32" }],
		["openssh-too-old", { version: "OpenSSH_8.2p1" }, {}],
		["openssh-unreadable", { version: "Dropbear v2024.86" }, {}],
		["openssh-unreadable", {}, { sshBinary: "/nonexistent/ssh" }],
		[
			"ssh-config",
			{
				config: [
					"user admin",
					"hostname 192.0.2.10",
					"passwordauthentication no",
				].join("\n"),
			},
			{},
		],
		["not-sendable", {}, { password: { read: () => "a\nb" } }],
		["empty", {}, { password: { read: () => "" } }],
		["not-offered", { mode: "not-offered" }, {}],
	] as const) {
		test(`not sent: ${reason} ${JSON.stringify({ ...setup, ...overrides })}`, async () => {
			fakeSsh(setup);
			const error = await failure(client(overrides).client);
			expect(error.code).toBe("auth/failed");
			expect(error.context?.["passwordNotSent"]).toBe(reason);
			expect(error.context?.["loginsTried"]).toEqual(["agent-or-config"]);
			expect(readdirSync(tmp)).toEqual([]);
		});
	}

	test("a temporary directory that cannot hold the socket is named", async () => {
		// Too long, and a variable OpenSSH would expand.
		for (const name of ["x".repeat(80), "${x"]) {
			const dir = join(tmp, name);
			process.env["TMPDIR"] = dir;
			mkdirSync(dir);
			const error = await failure(client({ runner: refusing }).client);
			expect(error.code).toBe("auth/failed");
			expect(error.context?.["passwordNotSent"]).toBe("helper-failed");
			expect(readdirSync(dir)).toEqual([]);
		}
		expect(logins()).toBe(0);
	});

	test("SIGTERM during the login removes the secrets", async () => {
		fakeSsh({ mode: "hang" });
		const module = resolve(
			import.meta.dir,
			"../../src/protocols/ssh-password.ts",
		);
		const script = join(fake, "run.ts");
		writeFileSync(
			script,
			`import { openSshPasswordConnection } from ${JSON.stringify(module)};
await openSshPasswordConnection({ ssh: ${JSON.stringify(join(fake, "ssh"))}, sshOptions: [], destination: "x", password: "p", prompts: ["q"], canFork: false, timeoutMs: 20000 });`,
		);
		const proc = Bun.spawn([process.execPath, script], {
			env: { ...process.env, TMPDIR: tmp },
			stdout: "ignore",
			stderr: "ignore",
		});
		for (let i = 0; i < 200 && !existsSync(join(fake, "modes")); i += 1) {
			await Bun.sleep(25);
		}
		expect(readdirSync(tmp).length).toBe(1);
		proc.kill("SIGTERM");
		await proc.exited;
		expect(proc.signalCode).toBe("SIGTERM");
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("a directory that cannot be deleted does not stop the rest of the cleanup", async () => {
		const module = resolve(
			import.meta.dir,
			"../../src/protocols/ssh-password.ts",
		);
		const [stuck, other] = [join(tmp, "1"), join(tmp, "2")];
		const script = join(fake, "run.ts");
		writeFileSync(
			script,
			`import { chmodSync, mkdirSync } from "node:fs";
import { openSshPasswordConnection } from ${JSON.stringify(module)};
for (const dir of ${JSON.stringify([stuck, other])}) {
	mkdirSync(dir);
	process.env.TMPDIR = dir;
	const login = await openSshPasswordConnection({ ssh: ${JSON.stringify(join(fake, "ssh"))}, sshOptions: [], destination: "x", password: ${JSON.stringify(SECRET)}, prompts: [${JSON.stringify(TARGET_PROMPT)}], canFork: false, timeoutMs: 5000 });
	if (!login.connection) throw new Error(login.stderr);
}
chmodSync(${JSON.stringify(stuck)}, 0o500);
console.log("ready");
await Bun.sleep(20000);`,
		);
		const proc = Bun.spawn([process.execPath, script], {
			stdout: "pipe",
			stderr: "inherit",
		});
		try {
			await proc.stdout.getReader().read();
			expect(readdirSync(other)).toHaveLength(1);
			proc.kill("SIGTERM");
			await proc.exited;
			expect(proc.signalCode).toBe("SIGTERM");
			expect(readdirSync(other)).toEqual([]);
		} finally {
			proc.kill("SIGKILL");
			chmodSync(stuck, 0o700);
		}
	});
});

async function refusing(): Promise<SftpBatchResult> {
	return { exitCode: 255, stdout: "", stderr: REFUSED };
}
