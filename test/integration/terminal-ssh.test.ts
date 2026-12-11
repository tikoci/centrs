/**
 * `terminal` over SSH against a real CHR SSH server.
 *
 * RouterOS grants no pseudo-tty, but `ssh user@host` opens the interactive console
 * and relays it — so `terminal / ssh` execs the host `ssh` with inherited stdio
 * (the OS relays the already-clean no-PTY console; no screen emulation). This
 * drives the **real `centrs terminal` binary** through the subprocess harness
 * (`./cli-process.ts`): the piped stdin stands in for typed keystrokes, and the
 * device's response is read off stdout. Maps `commands/terminal/examples.md`
 * (TS1–TS2, TS5) and the no-key quickchr path (TQ3). Grounded on CHR 7.23.1;
 * REST is the source of truth.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli } from "../../src/cli.ts";
import {
	collapsePrintWrapping,
	isChrIntegrationEnabled,
	readEnv,
	recordIntegrationEvidence,
	routerOsAtLeast,
	splitQuickChrAuth,
	startIntegrationChr,
} from "./chr.ts";
import { runCliProcess } from "./cli-process.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

function asRecord(value: unknown): Record<string, string> {
	return (value ?? {}) as Record<string, string>;
}

function spawnKeygen(path: string) {
	try {
		return Bun.spawn(
			["ssh-keygen", "-t", "ed25519", "-N", "", "-C", "centrs-it", "-f", path],
			{ stdout: "pipe", stderr: "pipe" },
		);
	} catch (cause) {
		throw new Error(
			"terminal/ssh integration needs a local `ssh-keygen` to mint a test keypair. Install an OpenSSH client (macOS ships it; Debian/Ubuntu: openssh-client) or unset CENTRS_RUN_FAST_INTEGRATION to skip.",
			{ cause },
		);
	}
}

async function keygen(path: string): Promise<void> {
	const proc = spawnKeygen(path);
	if ((await proc.exited) !== 0) {
		throw new Error(
			`ssh-keygen failed to mint the terminal/ssh test key: ${await new Response(proc.stderr).text()}`,
		);
	}
}

describeFast("terminal over ssh (host ssh relay)", () => {
	test("batch relay runs a command + capability gate, over real CHR ssh", async () => {
		const started = await startIntegrationChr();
		const chr = started.chr;
		try {
			expect(await chr.waitForBoot(180_000)).toBe(true);
			const auth = splitQuickChrAuth(
				readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
			);
			const tmp = await mkdtemp(join(tmpdir(), "centrs-term-ssh-"));
			const key = join(tmp, "id");
			await keygen(key);
			await runCli([
				"transfer",
				chr.restUrl,
				"--username",
				auth.username,
				"--password",
				auth.password,
				"upload",
				`${key}.pub`,
				"centrs_it.pub",
				"--json",
			]);
			await chr.exec(
				`/user ssh-keys import public-key-file=centrs_it.pub user=${auth.username}`,
			);

			const identity =
				asRecord(await chr.rest("/system/identity"))["name"] ?? "";
			const base = [
				"terminal",
				"127.0.0.1",
				"--via",
				"ssh",
				"--port",
				String(chr.sshPort),
				"--username",
				auth.username,
				"--ssh-key",
				key,
				"--insecure",
			];

			// TS1 — pipe a command + /quit; the device's response appears on stdout.
			const ts1 = await runCliProcess({
				args: base,
				stdin: "/system/identity/print\n/quit\n",
			});
			// Asserted on the printed `name: <identity>` line, with the device's column
			// wrapping rejoined: a one-property `print`'s layout is not stable across
			// RouterOS builds (GH#352 — see collapsePrintWrapping). Matching the
			// printed line (not the bare identity) also keeps the relay's own prompt,
			// `[user@<identity>] >`, from satisfying the assertion on its own.
			expect(
				collapsePrintWrapping(ts1.stdoutText),
				`terminal/ssh exit ${ts1.exitCode}; stderr=${ts1.stderrText}`,
			).toContain(`name: ${identity}`);

			// TS2 — rest-api has no terminal capability (short-circuits before connect).
			const ts2 = await runCliProcess({
				args: [
					"terminal",
					"127.0.0.1",
					"--via",
					"rest-api",
					"--username",
					auth.username,
					"--json",
				],
			});
			expect(ts2.exitCode).toBe(1);
			expect(JSON.parse(ts2.stderrText).error.code as string).toBe(
				"transport/capability-unsupported",
			);

			// TS5 (#428) — the `--host` flag stands in for `<router>`; with no
			// `--via`, the host-only target selects ssh like a host positional.
			const ts5 = await runCliProcess({
				args: [
					"terminal",
					"--host",
					"127.0.0.1",
					"--port",
					String(chr.sshPort),
					"--username",
					auth.username,
					"--ssh-key",
					key,
					"--insecure",
				],
				stdin: "/system/identity/print\n/quit\n",
				env: { CENTRS_SKIP_ENV_FILE: "1" },
			});
			expect(
				collapsePrintWrapping(ts5.stdoutText),
				`terminal --host exit ${ts5.exitCode}; stderr=${ts5.stderrText}`,
			).toContain(`name: ${identity}`);

			// TQ3 (#610) — this harness boots WITHOUT quickchr secure login, so the
			// descriptor vouches for no SSH key: `terminal --quickchr` fails typed
			// (never a password prompt), and the remediation's bring-your-own-key
			// path — install a key over a non-SSH service, dial the endpoint from
			// the error context — opens the console with no prompt either.
			const tq3 = await runCliProcess({
				args: ["terminal", "--quickchr", chr.name, "--json"],
				env: { CENTRS_SKIP_ENV_FILE: "1" },
			});
			expect(tq3.exitCode).toBe(1);
			expect(tq3.stdoutText).toBe("");
			const tq3Error = JSON.parse(tq3.stderrText).error as {
				code: string;
				remediation: string;
				context: {
					host: string;
					port: number;
					username: string;
					keyInstallVia?: string;
				};
			};
			expect(tq3Error.code).toBe("quickchr/ssh-auth-unavailable");
			expect(tq3Error.remediation).toContain("--secure-login");
			expect(tq3Error.context.port).toBe(chr.sshPort);
			// The remediation pins the install to a service the machine forwards.
			expect(tq3Error.context.keyInstallVia).toBeDefined();
			expect(tq3Error.remediation).toContain(
				`--via ${tq3Error.context.keyInstallVia}`,
			);
			const ownKey = join(tmp, "own");
			await keygen(ownKey);
			const ownPub = (await Bun.file(`${ownKey}.pub`).text()).trim();
			const install = await runCliProcess({
				args: [
					"execute",
					"--quickchr",
					chr.name,
					"--via",
					tq3Error.context.keyInstallVia ?? "",
					`/user/ssh-keys/add user=${tq3Error.context.username} key="${ownPub}"`,
					"--yes",
					"--json",
				],
				env: { CENTRS_SKIP_ENV_FILE: "1" },
			});
			expect(
				install.exitCode,
				`ssh-keys/add stderr=${install.stderrText}`,
			).toBe(0);
			const tq3Direct = await runCliProcess({
				args: [
					"terminal",
					"--host",
					tq3Error.context.host,
					"--port",
					String(tq3Error.context.port),
					"--username",
					tq3Error.context.username,
					"--ssh-key",
					ownKey,
					"--insecure",
				],
				stdin: "/system/identity/print\n/quit\n",
				env: {
					CENTRS_SKIP_ENV_FILE: "1",
					// Prove no prompt is involved: with no agent and no askpass, a
					// password fallback would fail rather than succeed.
					SSH_AUTH_SOCK: "",
					SSH_ASKPASS_REQUIRE: "never",
				},
				killAfterMs: 60_000,
			});
			expect(
				collapsePrintWrapping(tq3Direct.stdoutText),
				`terminal own-key exit ${tq3Direct.exitCode}; stderr=${tq3Direct.stderrText}`,
			).toContain(`name: ${identity}`);
			const exampleIds: (number | string)[] = [1, 2, "TS5", "TQ3"];

			// TQ4 — quickchr 0.10 can give the running machine its managed key, so
			// on RouterOS 7.20.8+ the remediation names `quickchr set --secure-login`
			// (also in context). Following it, `terminal --quickchr` opens the
			// console with the provider's key, again with no agent and no prompt.
			if (routerOsAtLeast(chr.state.version, "7.20.8")) {
				const setCommand = `quickchr set ${chr.name} --secure-login`;
				expect(tq3Error.remediation).toContain(`\`${setCommand}\``);
				expect(
					(tq3Error.context as { secureLoginCommand?: string })
						.secureLoginCommand,
				).toBe(setCommand);
				// Run the advertised command through quickchr's own CLI (the pinned
				// package's bin), so its argv is what a caller copies, not the
				// library call behind it. The generated machine name needs no
				// quoting, so splitting on spaces gives the same argv as a shell.
				const quickchrCli = join(
					dirname(Bun.resolveSync("@tikoci/quickchr", import.meta.dir)),
					"cli/index.ts",
				);
				const set = Bun.spawnSync(
					[process.execPath, quickchrCli, ...setCommand.split(" ").slice(1)],
					{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
				);
				expect(
					set.exitCode,
					`${setCommand}: stdout=${set.stdout.toString()} stderr=${set.stderr.toString()}`,
				).toBe(0);
				const tq4 = await runCliProcess({
					args: ["terminal", "--quickchr", chr.name],
					stdin: "/system/identity/print\n/quit\n",
					env: {
						CENTRS_SKIP_ENV_FILE: "1",
						SSH_AUTH_SOCK: "",
						SSH_ASKPASS_REQUIRE: "never",
					},
					killAfterMs: 60_000,
				});
				expect(
					collapsePrintWrapping(tq4.stdoutText),
					`terminal --quickchr after set --secure-login exit ${tq4.exitCode}; stderr=${tq4.stderrText}`,
				).toContain(`name: ${identity}`);
				exampleIds.push("TQ4");
			}

			const resource = asRecord(await chr.rest("/system/resource"));
			await recordIntegrationEvidence({
				suite: "terminal over ssh (host ssh relay)",
				command: "terminal",
				protocol: "ssh",
				routerosVersion: resource["version"] ?? chr.state.version,
				boardName: resource["board-name"],
				quickChrName: chr.name,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
				exampleIds,
			});
		} finally {
			await chr.destroy();
		}
	}, 300_000);
});
