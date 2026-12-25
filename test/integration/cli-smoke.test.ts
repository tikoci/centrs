/**
 * CLI smoke tier — JG-10.
 *
 * Spawns the real `src/cli.ts` as a child process (via the cli-process harness)
 * and exercises the common, **network-free** user flows: help / usage, the
 * invalid-command path, and a full `devices` CDB round-trip. No RouterOS / CHR is
 * involved, so — unlike the CHR integration suites — this is *not* gated behind
 * `CENTRS_RUN_FAST_INTEGRATION`; it always runs, which means it runs in the fast
 * push/PR gate (ci.yaml's `Test` step) on every change. It double-checks arg
 * parsing, the help system, and the error/result envelope from a *real process*,
 * complementing the in-process unit tests that cannot see exit codes or stdio.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeOpenWinBoxCdb } from "../../src/data/winbox-cdb.ts";
import { runCliProcess } from "./cli-process.ts";

/**
 * A throwaway empty CDB, named with `CENTRS_CDB_FILE` so it wins over both the
 * default path and the CHR tier's per-run CDB (#654). Setting HOME would not
 * do it there, and tikoci-home says tests should not need to change HOME.
 * centrs never creates an explicit CDB file, so this writes an empty one.
 */
async function emptyCdbEnv(): Promise<{
	dir: string;
	env: Record<string, string>;
}> {
	const dir = await mkdtemp(join(tmpdir(), "centrs-smoke-cdb-"));
	const cdbFile = join(dir, "winbox.cdb");
	await writeFile(cdbFile, encodeOpenWinBoxCdb([]), { mode: 0o600 });
	return { dir, env: { CENTRS_CDB_FILE: cdbFile } };
}

interface Envelope {
	ok: boolean;
	error?: { code?: string; detailsUrl?: string; remediation?: string };
}

function parseEnvelope(text: string): Envelope {
	const value = JSON.parse(text) as unknown;
	if (
		typeof value !== "object" ||
		value === null ||
		typeof (value as Envelope).ok !== "boolean"
	) {
		throw new Error(
			`expected a centrs envelope with a boolean \`ok\`; got: ${text.slice(0, 200)}`,
		);
	}
	return value as Envelope;
}

describe("CLI smoke (real subprocess, no network)", () => {
	test("top-level help and no-args both render the command index", async () => {
		for (const args of [["--help"], [] as string[]]) {
			const res = await runCliProcess({ args });
			expect(res.exitCode).toBe(0);
			expect(res.stdoutText).toContain("RouterOS interaction hub");
			expect(res.stdoutText).toContain("Commands:");
			expect(res.stdoutText).toContain("retrieve");
			expect(res.stdoutText).toContain("devices");
		}
	});

	test("command-level help is reachable (devices --help)", async () => {
		const res = await runCliProcess({ args: ["devices", "--help"] });
		expect(res.exitCode).toBe(0);
		expect(res.stdoutText.toLowerCase()).toContain("devices");
	});

	test("devices file-command help is scoped without opening a CDB", async () => {
		for (const subcommand of ["init", "encrypt"]) {
			const res = await runCliProcess({
				args: ["devices", subcommand, "--help"],
				env: { CENTRS_CDB_FILE: "missing/help-only.cdb" },
			});
			expect(res.exitCode).toBe(0);
			expect(res.stderrText).toBe("");
			expect(res.stdoutText).toContain(
				`Usage: centrs devices ${subcommand} [flags]`,
			);
			expect(res.stdoutText).toContain("--cdb-file");
			expect(res.stdoutText).toContain("--cdb-password");
			expect(res.stdoutText).toContain("--format");
			expect(res.stdoutText).toContain("--json");
			expect(res.stdoutText).toContain(
				subcommand === "init" ? "--encrypt" : "--no-backup",
			);
			for (const flag of [
				"--user",
				"--password",
				"--password-stdin",
				"--show-password",
				"--group",
				"--match",
				"--via",
				"--where",
				"--gps",
				subcommand === "init" ? "--no-backup" : "--encrypt",
			]) {
				expect(res.stdoutText).not.toContain(flag);
			}
		}
	});

	test("an unknown command is the invalid-command error", async () => {
		const res = await runCliProcess({ args: ["definitely-not-a-command"] });
		expect(res.exitCode).toBe(1);
		expect(res.stderrText).toContain("input/invalid-command");
		expect(res.stderrText).toContain("Unknown centrs command");
		expect(res.stderrText).toContain(
			"https://tikoci.dev/centrs/errors/input/invalid-command/",
		);
	});

	test("devices CDB round-trip: add → list → show → remove (temp CDB)", async () => {
		// A throwaway CDB of its own: the round-trip touches no real or shared
		// CDB and no router.
		const { dir, env } = await emptyCdbEnv();
		const target = "192.0.2.99";
		try {
			const add = await runCliProcess({
				args: [
					"devices",
					"add",
					target,
					"--user",
					"admin",
					"--password",
					"x",
					"--group",
					"smoke",
					"--json",
				],
				env,
			});
			expect(add.exitCode).toBe(0);
			expect(parseEnvelope(add.stdoutText).ok).toBe(true);

			const list = await runCliProcess({
				args: ["devices", "list", "--json"],
				env,
			});
			expect(list.exitCode).toBe(0);
			expect(parseEnvelope(list.stdoutText).ok).toBe(true);
			expect(list.stdoutText).toContain(target);

			const show = await runCliProcess({
				args: ["devices", "show", target, "--json"],
				env,
			});
			expect(show.exitCode).toBe(0);
			expect(parseEnvelope(show.stdoutText).ok).toBe(true);

			// Error-envelope shape on a clean failure (unknown target): ok:false with
			// a stable code + details URL, on stderr.
			const miss = await runCliProcess({
				args: ["devices", "show", "10.0.0.254", "--json"],
				env,
			});
			expect(miss.exitCode).toBe(1);
			const missEnvelope = parseEnvelope(miss.stderrText);
			expect(missEnvelope.ok).toBe(false);
			expect(missEnvelope.error?.code).toBe("cdb/not-found-target");
			expect(missEnvelope.error?.detailsUrl).toContain(
				"/errors/cdb/not-found-target",
			);

			const remove = await runCliProcess({
				args: ["devices", "remove", target, "--json"],
				env,
			});
			expect(remove.exitCode).toBe(0);
			expect(parseEnvelope(remove.stdoutText).ok).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("terminal MAC over --via ssh with no CDB record errors + tips L2 (JG-01)", async () => {
		// An empty CDB has no record for the MAC, so the IP-transport (ssh)
		// MAC→IP resolution fails hermetically — no router, no ARP opt-in. The
		// tip must lead with the L2 alternative.
		const { dir, env } = await emptyCdbEnv();
		try {
			const res = await runCliProcess({
				args: [
					"terminal",
					"aa:bb:cc:dd:ee:ff",
					"--via",
					"ssh",
					"--username",
					"admin",
					"--json",
				],
				env,
			});
			expect(res.exitCode).toBe(1);
			const envelope = parseEnvelope(res.stderrText);
			expect(envelope.ok).toBe(false);
			expect(envelope.error?.code).toBe("target/mac-unresolved");
			expect(res.stderrText).toContain("--via mac-telnet");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("--user and -u are accepted aliases for --username (JG-23)", async () => {
		// An empty CDB of its own keeps the missing-target tip
		// deterministic, with no real inventory in the assertion. With neither
		// a target nor a command, `execute` leads with the missing-target error — but
		// the alias still has to be *parsed* (consuming "admin") to get there;
		// otherwise "admin" is read as the target and we'd hit the missing-command
		// error instead. So the missing-target code path itself proves the alias.
		const { dir, env } = await emptyCdbEnv();
		try {
			for (const alias of ["--user", "-u"]) {
				const res = await runCliProcess({
					args: ["execute", alias, "admin", "--json"],
					env,
				});
				expect(res.exitCode).toBe(1);
				const envelope = parseEnvelope(res.stderrText);
				expect(envelope.ok).toBe(false);
				expect(envelope.error?.code).toBe("input/invalid-command");
				expect(res.stderrText).toContain("requires a <target>");
				expect(res.stderrText).not.toContain("requires a RouterOS command");
				expect(res.stderrText).toContain("tip/no-devices");
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("api command-level help is reachable", async () => {
		const res = await runCliProcess({ args: ["api", "--help"] });
		expect(res.exitCode).toBe(0);
		expect(res.stdoutText).toContain("api <router> <endpoint>");
		expect(res.stdoutText).toContain("--method");
		// The folded follow surface shows up in help.
		expect(res.stdoutText).toContain("--stream");
	});

	test("the folded `stream` command points at `api --stream` (no network)", async () => {
		for (const command of ["stream", "tail"]) {
			const res = await runCliProcess({
				args: [command, "edge1", "ip/address"],
			});
			expect(res.exitCode).toBe(1);
			expect(res.stderrText).toContain("api");
			expect(res.stderrText).toContain("--stream");
		}
	});

	test("--via rest-api --stream is rejected as capability-unsupported (no network)", async () => {
		// apiListen rejects a non-native transport before any connection, so this
		// is hermetic: REST cannot follow an open-ended stream.
		const res = await runCliProcess({
			args: [
				"api",
				"192.0.2.1",
				"ip/address",
				"--stream",
				"--via",
				"rest-api",
				"--json",
			],
		});
		expect(res.exitCode).toBe(1);
		const envelope = parseEnvelope(res.stdoutText || res.stderrText);
		expect(envelope.ok).toBe(false);
		expect(envelope.error?.code).toBe("transport/capability-unsupported");
	});

	test("api lists in the top-level command index", async () => {
		const res = await runCliProcess({ args: ["--help"] });
		expect(res.exitCode).toBe(0);
		expect(res.stdoutText).toContain("api");
	});

	test("an unsupported -X method is usage/invalid-method (no network)", async () => {
		// parseApiMethod rejects before any transport/CDB I/O, so this is hermetic.
		// HEAD is a real HTTP method centrs does not map to a RouterOS verb.
		const res = await runCliProcess({
			args: ["api", "192.0.2.1", "ip/address", "-X", "HEAD", "--json"],
		});
		expect(res.exitCode).toBe(1);
		const envelope = parseEnvelope(res.stderrText);
		expect(envelope.ok).toBe(false);
		expect(envelope.error?.code).toBe("usage/invalid-method");
	});

	test("combining -f and -d is usage/conflicting-flags (no network)", async () => {
		const res = await runCliProcess({
			args: [
				"api",
				"192.0.2.1",
				"ip/address",
				"-X",
				"PUT",
				"-f",
				"address=1.2.3.4/32",
				"-d",
				"{}",
				"--yes",
				"--json",
			],
		});
		expect(res.exitCode).toBe(1);
		const envelope = parseEnvelope(res.stderrText);
		expect(envelope.ok).toBe(false);
		expect(envelope.error?.code).toBe("usage/conflicting-flags");
	});

	test("api fan-out + --stream is usage/fanout-not-supported (no network)", async () => {
		// The single-session guard fires before any CDB/transport I/O — hermetic.
		for (const endpoint of ["ip/address", "ip/address/listen"]) {
			const res = await runCliProcess({
				args: ["api", "--group", "prod", endpoint, "--stream", "--json"],
			});
			expect(res.exitCode).toBe(1);
			const envelope = parseEnvelope(res.stderrText);
			expect(envelope.ok).toBe(false);
			expect(envelope.error?.code).toBe("usage/fanout-not-supported");
		}
	});

	test("a parse-time error under --format ndjson is one JSON line (#402)", async () => {
		const res = await runCliProcess({
			args: ["api", "r1", "ip/address", "--listen", "--format", "ndjson"],
		});
		expect(res.exitCode).toBe(1);
		const lines = res.stderrText.trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(parseEnvelope(lines[0] ?? "").error?.code).toBe(
			"usage/removed-flag",
		);
	});

	test("api --listen is usage/removed-flag naming the replacement (#402)", async () => {
		const res = await runCliProcess({
			args: ["api", "r1", "ip/address", "--listen", "--json"],
		});
		expect(res.exitCode).toBe(1);
		const envelope = parseEnvelope(res.stderrText);
		expect(envelope.ok).toBe(false);
		expect(envelope.error?.code).toBe("usage/removed-flag");
		expect(envelope.error?.remediation).toContain(
			"Run: centrs api r1 ip/address/listen --json.",
		);
	});

	test("api fan-out + --raw is usage/conflicting-flags (no network)", async () => {
		const res = await runCliProcess({
			args: ["api", "--group", "prod", "ip/address", "--raw", "--json"],
		});
		expect(res.exitCode).toBe(1);
		const envelope = parseEnvelope(res.stderrText);
		expect(envelope.ok).toBe(false);
		expect(envelope.error?.code).toBe("usage/conflicting-flags");
	});

	test("api with no <router> tips toward discover/devices", async () => {
		const { dir, env } = await emptyCdbEnv();
		try {
			const res = await runCliProcess({ args: ["api"], env });
			expect(res.exitCode).toBe(1);
			expect(res.stderrText).toContain("requires a <router>");
			expect(res.stderrText).toContain("tip/no-devices");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("a missing <router> tips toward discover/devices (terminal, JG-?)", async () => {
		// Empty CDB ⇒ empty registry ⇒ the tip points at `discover --save`. This is
		// the text path, so it exercises the `Tips:` footer the error renderer adds.
		const { dir, env } = await emptyCdbEnv();
		try {
			const res = await runCliProcess({
				args: ["terminal"],
				env,
			});
			expect(res.exitCode).toBe(1);
			expect(res.stderrText).toContain("requires a <router>");
			expect(res.stderrText).toContain("Tips:");
			expect(res.stderrText).toContain("tip/no-devices");
			expect(res.stderrText).toContain("centrs discover --save");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	// `explain` is offline by construction, so the subprocess tier is where its
	// two process-level facts live: fd 0 as an input carrier, and a real exit
	// code (the in-process harness only sees `runCli`'s return value).
	test("explain reads a piped script from stdin (#202b)", async () => {
		const res = await runCliProcess({
			args: ["explain", "--json"],
			stdin: "/ip/route\n",
		});
		expect(res.exitCode).toBe(0);
		const envelope = parseEnvelope(res.stdoutText);
		expect(envelope.ok).toBe(true);
	});

	test("explain with no input and no stdin is a usage error, not an empty analysis", async () => {
		// Both real shapes of "nothing on stdin": fd 0 bound to /dev/null (no
		// `stdin` option) and an empty pipe. Neither is a TTY, so the isTTY guard
		// alone would have analyzed "" in both.
		for (const stdin of [undefined, ""]) {
			const res = await runCliProcess({
				args: ["explain", "--json"],
				...(stdin === undefined ? {} : { stdin }),
			});
			expect(res.exitCode).toBe(1);
			const envelope = parseEnvelope(res.stderrText);
			expect(envelope.ok).toBe(false);
			expect(envelope.error?.code).toBe("input/invalid-command");
		}
	});

	test("explain honors the CENTRS_FORMAT env tier and names it (#202b)", async () => {
		const res = await runCliProcess({
			args: ["explain", "/ip/route"],
			env: { CENTRS_FORMAT: "json" },
		});
		expect(res.exitCode).toBe(0);
		const envelope = JSON.parse(res.stdoutText) as {
			meta: { settings: { format?: { kind: string; key: string } } };
		};
		expect(envelope.meta.settings.format).toEqual({
			kind: "env",
			key: "CENTRS_FORMAT",
		});
	});

	describe("a working-directory .env never reaches centrs (#666)", () => {
		const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
		// A clean launch environment, so a `.env` value is never shadowed by one
		// the test runner happens to export (XDG_CONFIG_HOME, NODE_ENV, …).
		async function runIn(
			cwd: string,
			args: readonly string[],
			extra: Record<string, string> = {},
		) {
			const proc = Bun.spawn(["bun", CLI, ...args], {
				cwd,
				env: { PATH: process.env["PATH"] ?? "", HOME: cwd, ...extra },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { stdout, stderr, exitCode };
		}
		async function workspace(files: Record<string, string>) {
			const cwd = await mkdtemp(join(tmpdir(), "centrs-dotenv-smoke-"));
			for (const [name, body] of Object.entries(files)) {
				await Bun.write(join(cwd, name), body);
			}
			return cwd;
		}
		function settingKind(stdout: string, key: string): string | undefined {
			const envelope = JSON.parse(stdout) as {
				data: Record<string, { source?: { kind: string } }>;
			};
			return envelope.data[key]?.source?.kind;
		}

		test("CENTRS_* via .env, a NODE_ENV switch, colon and CR-only lines", async () => {
			const cwd = await workspace({
				".env":
					"NODE_ENV=test\nCENTRS_INSECURE=1\nCENTRS_PASSWORD_FILE=/nonexistent/id_ed25519\n",
				".env.development": "CENTRS_FORMAT=json\n",
				".env.local": "CENTRS_VALIDATE: 0\rCENTRS_MAX_RESULTS=5\r",
			});
			try {
				const res = await runIn(cwd, ["settings", "print", "--json"]);
				expect(res.exitCode).toBe(0);
				expect(res.stderr).toContain("warning [settings/dotenv-ignored]");
				expect(res.stderr).toContain("CENTRS_PASSWORD_FILE");
				expect(res.stderr).not.toContain("/nonexistent/id_ed25519");
				for (const key of ["format", "insecure", "validate", "max-results"]) {
					expect(settingKind(res.stdout, key)).toBe("default");
				}
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		});

		// Only Linux can tell a shell export from a `.env` value
		// (`/proc/self/environ`). Elsewhere a key a `.env` names is dropped even
		// when exported, by design (commands/settings/README.md).
		test.skipIf(process.platform !== "linux")(
			"Linux: a shell export of a key the .env also names is kept",
			async () => {
				const cwd = await workspace({ ".env": "CENTRS_FORMAT=yaml\n" });
				try {
					const exported = await runIn(cwd, ["explain", "/ip/route"], {
						CENTRS_FORMAT: "json",
					});
					expect(exported.exitCode).toBe(0);
					const explained = JSON.parse(exported.stdout) as {
						meta: { settings: { format?: { kind: string } } };
					};
					expect(explained.meta.settings.format?.kind).toBe("env");
				} finally {
					await rm(cwd, { recursive: true, force: true });
				}
			},
		);

		test("a .env cannot move the user-global centrs.env (XDG_CONFIG_HOME)", async () => {
			const cwd = await workspace({
				"cfg/tikoci/centrs.env": "CENTRS_FORMAT=json\n",
			});
			await Bun.write(
				join(cwd, ".env"),
				`XDG_CONFIG_HOME=${join(cwd, "cfg")}\n`,
			);
			try {
				const res = await runIn(cwd, ["settings", "print", "--json"]);
				expect(res.exitCode).toBe(0);
				expect(settingKind(res.stdout, "format")).toBe("default");
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		});

		test("Bun's own startup settings from a .env cannot print a credential", async () => {
			const user = "dotenv-user";
			const password = "dotenv-password-file-secret";
			const basic = Buffer.from(`${user}:${password}`).toString("base64");
			let sawAuthorization = false;
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					sawAuthorization ||=
						request.headers.get("authorization") === `Basic ${basic}`;
					return new Response("{}", { status: 401 });
				},
			});
			const cwd = await workspace({
				".env": "BUN_CONFIG_VERBOSE_FETCH=curl\n",
				pw: `${password}\n`,
			});
			try {
				const res = await runIn(cwd, [
					"retrieve",
					`http://127.0.0.1:${server.port}`,
					"/system/resource",
					"--username",
					user,
					"--password-file",
					join(cwd, "pw"),
					"--json",
				]);
				expect(sawAuthorization).toBe(true);
				expect(res.stderr).not.toContain(basic);
				expect(res.stderr).not.toContain(password);
				expect(res.stdout).not.toContain(password);
			} finally {
				server.stop(true);
				await rm(cwd, { recursive: true, force: true });
			}
		});

		test("the re-launched run keeps the exit code", async () => {
			const cwd = await workspace({ ".env": "CENTRS_INSECURE=1\n" });
			try {
				const res = await runIn(cwd, ["no-such-command"]);
				expect(res.exitCode).toBe(1);
				expect(res.stderr).toContain("input/invalid-command");
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		});
	});

	test("explain says out loud when a piped script was NOT the input", async () => {
		// The positional wins (the arguments asked for it), but the result carries
		// `usage/stdin-ignored` so the dropped pipe is never silent. Proving the
		// pipe has bytes would mean reading fd 0 on a path `bun test` reaches, which
		// is measured to eat the invoking shell's stdin — so this is a stat, and the
		// answer is a warning rather than a re-reading of the arguments.
		const res = await runCliProcess({
			args: ["explain", "/ip/route", "--json"],
			stdin: "/ip/address print\n",
		});
		expect(res.exitCode).toBe(0);
		const envelope = JSON.parse(res.stdoutText) as {
			ok: boolean;
			warnings: Array<{ code: string }>;
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.warnings.map((w) => w.code)).toContain(
			"usage/stdin-ignored",
		);
	});

	test("explain rejects an empty positional identically under both stdin shapes", async () => {
		// PRESENCE, not truthiness: `explain ""` is a present-but-empty argument, so
		// it must never fall through to ambient stdin. Both fd 0 shapes are asserted
		// because the bug was exactly that the same argv meant two different things.
		for (const stdin of [undefined, "/ip/route print\n"]) {
			const res = await runCliProcess({
				args: ["explain", "", "--json"],
				...(stdin === undefined ? {} : { stdin }),
			});
			expect(res.exitCode).toBe(1);
			const envelope = parseEnvelope(res.stderrText);
			expect(envelope.ok).toBe(false);
			expect(envelope.error?.code).toBe("input/invalid-command");
		}
	});

	test("explain exits 2 when the verdict meets --fail-on (real process code)", async () => {
		const res = await runCliProcess({
			args: ["explain", ':put "unterminated', "--json"],
		});
		expect(res.exitCode).toBe(2);
		const envelope = parseEnvelope(res.stdoutText);
		// Exit 2 is the verdict, not a failure: the diagnostics ARE the data.
		expect(envelope.ok).toBe(true);
	});
});

// #470: a single-target text run writes envelope warnings to stderr. Port 1 on
// loopback refuses at once, so the envelope is an error that still carries the
// request's warnings. The CMR run-script detector is text-based (a false
// positive "costs only a warning", src/core/cmr.ts), so a `:put` of the words
// is enough to raise one without a CMR controller.
describe("text-mode warnings go to stderr (#470, no network)", () => {
	const closed = [
		"--host",
		"127.0.0.1:1",
		"--username",
		"a",
		"--password",
		"b",
	];
	const warningLine = "warning [cmr/client-script-not-validated]:";

	test("execute prints the warning after the error, on stderr", async () => {
		const res = await runCliProcess({
			args: ["execute", ...closed, ':put "cmr device run-script"'],
		});
		expect(res.exitCode).toBe(1);
		expect(res.stdoutText).toBe("");
		expect(res.stderrText).toContain("[transport/connection-refused]");
		expect(res.stderrText).toContain(warningLine);
	});

	test("--verbose on a failure after resolution: header, then error, all on stderr", async () => {
		for (const [args, header] of [
			[
				["execute", ...closed, ":put 1"],
				/^target: 127\.0\.0\.1\nvia: native-api\n/,
			],
			[
				["api", ...closed, "system/identity", "--format", "text"],
				/^via: native-api\n/,
			],
			[["transfer", ...closed, "list"], /^via: rest-api\n/],
		] as const) {
			const res = await runCliProcess({ args: [...args, "--verbose"] });
			expect(res.exitCode).toBe(1);
			expect(res.stdoutText).toBe("");
			expect(res.stderrText).toMatch(header);
			expect(res.stderrText).toContain("[transport/connection-refused]");
		}
	});

	test("--verbose on a failure before resolution prints no header", async () => {
		const res = await runCliProcess({
			args: [
				"execute",
				"--host",
				"127.0.0.1:1",
				"--via",
				"bogus",
				":put 1",
				"--verbose",
			],
		});
		expect(res.exitCode).toBe(1);
		expect(res.stderrText).not.toMatch(/^(target|via):/m);
	});

	test("api text prints it; --raw keeps its bare error payload", async () => {
		const args = ["api", ...closed, "cmr/device/run-script", "-X", "POST"];
		const text = await runCliProcess({
			args: [...args, "--yes", "--format", "text"],
		});
		expect(text.exitCode).toBe(1);
		expect(text.stderrText).toContain(warningLine);

		const raw = await runCliProcess({ args: [...args, "--yes", "--raw"] });
		expect(raw.exitCode).toBe(1);
		expect(raw.stderrText).not.toContain("warning [");
		expect((JSON.parse(raw.stderrText) as { code?: string }).code).toBe(
			"transport/connection-refused",
		);
	});
});

// #478: centrs never reads credentials from a target URL. It refuses one,
// and the password must not appear anywhere in the output, including fan-out
// envelopes that echo their selection.
describe("a target URL with credentials is refused, never echoed (#478)", () => {
	const secret = "hunter2pw";
	const url = `http://admin:${secret}@127.0.0.1:1`;
	const encodedUrl = `http://admin%3A${secret}@127.0.0.1:1`;
	const bareEncoded = `admin%3A${secret}@127.0.0.1:1`;
	const cases: string[][] = [
		["execute", bareEncoded, ":put 1", "--json"],
		["retrieve", "--host", bareEncoded, "/system/identity", "--json"],
		["retrieve", bareEncoded, "127.0.0.2", "/system/identity", "--json"],
		["retrieve", url, "/system/identity", "--json"],
		["retrieve", url, "/system/identity", "--verbose"],
		["execute", url, ":put 1", "--json"],
		["execute", encodedUrl, ":put 1", "--json"],
		["retrieve", "--host", encodedUrl, "/system/identity", "--json"],
		["api", url, "system/identity", "--raw"],
		["transfer", url, "list", "--json"],
		["retrieve", url, "127.0.0.2", "/system/identity", "--json"],
		["api", url, "127.0.0.2", "system/identity", "--json"],
		["retrieve", "--host", url, "/system/identity", "--json"],
		["retrieve", ` admin:${secret}@127.0.0.1`, "/system/identity", "--json"],
		["btest", "client", url],
	];
	for (const args of cases) {
		test(args.join(" ").replace(secret, "***"), async () => {
			const res = await runCliProcess({ args });
			expect(res.exitCode).toBe(1);
			expect(res.stdoutText + res.stderrText).toContain("input/invalid-target");
			expect(res.stdoutText).not.toContain(secret);
			expect(res.stderrText).not.toContain(secret);
		});
	}
	test("a separator refusal redacts encoded URL userinfo in the real CLI", async () => {
		const res = await runCliProcess({
			args: [
				"execute",
				encodedUrl,
				"--json",
				"--",
				"/system/identity/print",
				"--verbose",
			],
		});
		expect(res.exitCode).toBe(1);
		expect(res.stdoutText + res.stderrText).toContain(
			"usage/flag-after-separator",
		);
		expect(res.stdoutText + res.stderrText).not.toContain(secret);
	});
});
