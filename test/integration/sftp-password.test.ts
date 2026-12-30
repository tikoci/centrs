import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import {
	isChrIntegrationEnabled,
	recordIntegrationEvidence,
	startIntegrationChr,
} from "./chr.ts";
import { runCliProcess } from "./cli-process.ts";

/**
 * `transfer` over sftp logs in with the resolved password (#750), against real
 * OpenSSH and RouterOS. The fake-`ssh` cases (old clients, cleanup, prompts) are
 * in `test/unit/sftp-password.test.ts`; `password-authentication` is in
 * `ssh-auth-policy.test.ts`.
 */

const describeFast =
	isChrIntegrationEnabled() && process.platform !== "win32"
		? describe
		: describe.skip;

const PASSWORD = "Centrs 750 $pw";

function requireTool(name: string): string {
	const binary = Bun.which(name);
	if (!binary) throw new Error(`This test needs ${name} from OpenSSH.`);
	return binary;
}

function sh(args: string[], env: Record<string, string> = {}): void {
	const proc = Bun.spawnSync(args, { env: { ...process.env, ...env } });
	expect(proc.exitCode, `${args[0]}: ${proc.stderr}`).toBe(0);
}

describeFast("SFTP password login (#750)", () => {
	let started: Awaited<ReturnType<typeof startIntegrationChr>>;
	let tmp: string;
	let agent: Bun.Subprocess | undefined;
	const proven = new Set<string>();

	beforeAll(async () => {
		started = await startIntegrationChr();
		expect(await started.chr.waitForBoot(180_000)).toBe(true);
		// Short, so the control socket path fits.
		tmp = mkdtempSync("/tmp/c750-");
		sh([
			requireTool("ssh-keygen"),
			"-q",
			"-t",
			"ed25519",
			"-N",
			"",
			"-f",
			join(tmp, "key"),
		]);
	}, 240_000);

	afterAll(async () => {
		agent?.kill();
		try {
			if (started && proven.size > 0) {
				await recordIntegrationEvidence({
					suite: "SFTP password login",
					command: "transfer",
					protocol: "ssh",
					routerosVersion: started.chr.state.version,
					quickChrName: started.chr.name,
					requestedChannel: started.requestedChannel,
					requestedVersion: started.requestedVersion,
					exampleIds: [...proven],
				});
			}
		} finally {
			await started?.chr.destroy();
			if (tmp) rmSync(tmp, { recursive: true, force: true });
		}
	}, 60_000);

	/**
	 * Run centrs with real OpenSSH behind wrappers that read only `config`, and
	 * log each `ssh` argv. Returns the envelope and that log.
	 */
	async function transfer(
		name: string,
		args: string[],
		options: { config?: string; env?: Record<string, string> } = {},
	) {
		const dir = join(tmp, name);
		// The space and `%` must reach OpenSSH as part of the socket path.
		const secrets = join(dir, "t %h");
		mkdirSync(secrets, { recursive: true });
		const config = join(dir, "config");
		writeFileSync(config, options.config ?? "");
		for (const tool of ["ssh", "sftp"]) {
			writeFileSync(
				join(dir, tool),
				`#!/bin/sh\nprintf '%s\\n' "$*" >> '${dir}/${tool}.log'\nexec '${requireTool(tool)}' -F '${config}' "$@"\n`,
				{ mode: 0o700 },
			);
		}
		const run = await runCliProcess({
			args: ["transfer", ...args, "--json"],
			env: {
				PATH: `${dir}${delimiter}${process.env["PATH"]}`,
				TMPDIR: secrets,
				SSH_AUTH_SOCK: "",
				CENTRS_SSH_KEY: "",
				CENTRS_SKIP_ENV_FILE: "1",
				...options.env,
			},
			killAfterMs: 60_000,
		});
		const read = (file: string): string => {
			try {
				return readFileSync(join(dir, file), "utf8");
			} catch {
				return "";
			}
		};
		const logins = read("ssh.log")
			.split("\n")
			.filter((line) => line.startsWith("-M")).length;
		for (const text of [
			run.stdoutText,
			run.stderrText,
			read("ssh.log"),
			read("sftp.log"),
		]) {
			expect(text).not.toContain(PASSWORD);
		}
		expect(readdirSync(secrets), `${name} left files behind`).toEqual([]);
		return {
			exitCode: run.exitCode,
			envelope: JSON.parse(
				run.exitCode === 0 ? run.stdoutText : run.stderrText,
			),
			logins,
			label: `${name}: ${run.stderrText}`,
		};
	}

	/**
	 * RouterOS allows about 10 quick logins, then refuses every user's correct
	 * password. It wins back about one login per 6 s without a try, and a
	 * transfer that tries keys first needs two, so 10 s is not always enough
	 * (CHR 7.24.8 + 7.25.3; tikoci/quickchr#475).
	 */
	const loginDelayOver = () => Bun.sleep(20_000);

	async function user(name: string): Promise<string[]> {
		await started.chr.exec(
			`/user add name=${name} group=full password="${PASSWORD.replace("$", "\\$")}"`,
		);
		return [
			"--host",
			"127.0.0.1",
			"--port",
			String(started.chr.sshPort),
			"--username",
			name,
		];
	}

	async function expectSameBytes(remote: string, local: string) {
		const copy = join(tmp, `${remote}.back`);
		const run = await runCliProcess({
			args: [
				"transfer",
				"--quickchr",
				started.chr.name,
				"--via",
				"rest",
				"download",
				remote,
				copy,
				"--json",
			],
			env: { CENTRS_SKIP_ENV_FILE: "1" },
			killAfterMs: 60_000,
		});
		expect(run.exitCode, run.stderrText).toBe(0);
		const sha = (path: string) =>
			new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
		expect(sha(copy)).toBe(sha(local));
	}

	function bigFile(name: string): string {
		const path = join(tmp, name);
		writeFileSync(path, randomBytes(1_200_000));
		return path;
	}

	test("S7: uploads over 1 MB with a password and no key, --via sftp and automatic", async () => {
		const target = await user("pw750");
		for (const [name, via] of [
			["pinned", ["--via", "sftp"]],
			["auto", []],
		] as const) {
			const local = bigFile(`${name}.bin`);
			const run = await transfer(name, [
				...target,
				"--password",
				PASSWORD,
				"--insecure",
				...via,
				"upload",
				local,
				`c750-${name}.bin`,
			]);
			expect(run.exitCode, run.label).toBe(0);
			expect(run.envelope.data).toMatchObject({
				method: "sftp",
				bytes: 1_200_000,
			});
			expect(
				run.envelope.warnings.map((w: { code: string }) => w.code),
			).toEqual(
				via.length > 0
					? ["transport/insecure-trust"]
					: ["transport/auto-method", "transport/insecure-trust"],
			);
			// One login for the three sftp runs of an upload.
			expect(run.logins).toBe(1);
			await expectSameBytes(`c750-${name}.bin`, local);
		}
		proven.add("S7");
	}, 120_000);

	test("S10: --quickchr on a default machine, whose password is empty", async () => {
		const local = bigFile("lab.bin");
		// The user's configuration must not send a machine's login elsewhere.
		const run = await transfer(
			"lab",
			["--quickchr", started.chr.name, "upload", local, "c750-lab.bin"],
			{ config: "HostName 192.0.2.1\n" },
		);
		expect(run.exitCode, run.label).toBe(0);
		expect(run.envelope.meta.settings.password.kind).toBe("provider");
		await expectSameBytes("c750-lab.bin", local);
		proven.add("S10");
	}, 90_000);

	test("S11: a wrong password is one attempt", async () => {
		const target = await user("wrong750");
		const run = await transfer("wrong", [
			...target,
			"--password",
			"nope",
			"--insecure",
			"--via",
			"sftp",
			"list",
		]);
		expect(run.exitCode).toBe(1);
		expect(run.envelope.error.code).toBe("auth/failed");
		expect(run.envelope.error.context.loginsTried).toEqual([
			"agent-or-config",
			"password",
		]);
		expect(run.logins).toBe(1);
		const log = (await started.chr.rest("/log")) as Array<
			Record<string, string>
		>;
		expect(
			log.filter((row) =>
				row["message"]?.startsWith("login failure for user wrong750 "),
			),
		).toHaveLength(1);
		proven.add("S11");
	}, 60_000);

	test("S12: a rejected --ssh-key fails without trying the password", async () => {
		const target = await user("key750");
		const run = await transfer("rejected", [
			...target,
			"--password",
			PASSWORD,
			"--ssh-key",
			join(tmp, "key"),
			"--insecure",
			"--via",
			"sftp",
			"list",
		]);
		expect(run.exitCode).toBe(1);
		expect(run.envelope.error.code).toBe("auth/failed");
		expect(run.envelope.error.context).toMatchObject({
			loginsTried: ["ssh-key"],
			passwordNotSent: "ssh-key-selected",
		});
		expect(run.logins).toBe(0);
		proven.add("S12");
	}, 60_000);

	// RouterOS drops the connection at the ninth refused key instead of answering.
	test("the password login works with 9 agent keys", async () => {
		const target = await user("agent750");
		await loginDelayOver();
		const socket = join(tmp, "a");
		agent = Bun.spawn([requireTool("ssh-agent"), "-D", "-a", socket], {
			stdout: "ignore",
			stderr: "ignore",
		});
		await Bun.sleep(500);
		for (let i = 0; i < 9; i += 1) {
			const key = join(tmp, `agent-${i}`);
			sh([
				requireTool("ssh-keygen"),
				"-q",
				"-t",
				"ed25519",
				"-N",
				"",
				"-f",
				key,
			]);
			sh([requireTool("ssh-add"), "-q", key], { SSH_AUTH_SOCK: socket });
		}
		const run = await transfer(
			"agent",
			[
				...target,
				"--password",
				PASSWORD,
				"--insecure",
				"--via",
				"sftp",
				"list",
			],
			{
				// Only the agent's keys, so the count is the same on every host.
				config: "IdentityFile none\n",
				env: { SSH_AUTH_SOCK: socket },
			},
		);
		expect(run.exitCode, run.label).toBe(0);
		expect(run.logins).toBe(1);
	}, 60_000);

	test("a changed host key fails before any password is sent", async () => {
		const target = await user("host750");
		const known = join(tmp, "known_hosts");
		const pub = readFileSync(join(tmp, "key.pub"), "utf8").split(" ");
		writeFileSync(
			known,
			`[127.0.0.1]:${started.chr.sshPort} ${pub[0]} ${pub[1]}\n`,
		);
		const run = await transfer(
			"host",
			[...target, "--password", PASSWORD, "--via", "sftp", "list"],
			{ config: `UserKnownHostsFile ${known}\n` },
		);
		expect(run.exitCode).toBe(1);
		expect(run.envelope.error.code).toBe("transport/host-key-mismatch");
		expect(run.logins).toBe(0);
	}, 60_000);

	test("S13: a jump host that asks for a password does not get the router's", async () => {
		// The CHR is the jump host. RouterOS logs a failure for every password a
		// user sends; the helper answers this prompt with nothing.
		await user("jump750");
		const run = await transfer(
			"jump",
			[
				"--host",
				"192.0.2.1",
				"--username",
				"pw750",
				"--password",
				PASSWORD,
				"--via",
				"sftp",
				"list",
			],
			{
				config: `Host 192.0.2.1\n ProxyJump jump750@127.0.0.1:${started.chr.sshPort}\nHost 127.0.0.1\n StrictHostKeyChecking no\n UserKnownHostsFile /dev/null\n`,
			},
		);
		expect(run.exitCode).toBe(1);
		expect(run.envelope.error.code).toBe("auth/failed");
		expect(run.envelope.error.context.passwordNotSent).toBe("other-prompt");
		expect(run.envelope.error.context.loginsTried).toEqual(["agent-or-config"]);

		// The prompt has no port, so this jump host asks with the target's exact
		// text, for a user whose password would be accepted there.
		await user("same750");
		const same = await transfer(
			"same-prompt",
			[
				"--host",
				"192.0.2.1",
				"--username",
				"same750",
				"--password",
				PASSWORD,
				"--via",
				"sftp",
				"list",
			],
			{
				config: `Host 192.0.2.1\n HostKeyAlias 127.0.0.1\n ProxyJump same750@127.0.0.1:${started.chr.sshPort}\nHost 127.0.0.1\n StrictHostKeyChecking no\n UserKnownHostsFile /dev/null\n`,
			},
		);
		expect(same.envelope.error.code).toBe("auth/failed");
		expect(same.envelope.error.context.passwordNotSent).toBe("other-prompt");
		expect(same.envelope.error.context.loginsTried).toEqual([
			"agent-or-config",
		]);
		proven.add("S13");
	}, 60_000);

	test("ForkAfterAuthentication in the user's config leaves no ssh behind", async () => {
		await user("fork750");
		await loginDelayOver();
		const run = await transfer(
			"fork",
			[
				"127.0.0.1",
				"--port",
				String(started.chr.sshPort),
				"--username",
				"fork750",
				"--password",
				PASSWORD,
				"--insecure",
				"--via",
				"sftp",
				"list",
			],
			{
				config:
					"ForkAfterAuthentication yes\nSessionType none\nHostKeyAlias none\n",
			},
		);
		expect(run.exitCode, run.label).toBe(0);
		expect(run.logins).toBe(1);
		const left = Bun.spawnSync(["pgrep", "-f", join(tmp, "fork", "t ")]);
		expect(left.stdout.toString()).toBe("");
	}, 60_000);
});
