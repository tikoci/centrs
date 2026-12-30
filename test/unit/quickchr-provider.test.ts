import { describe, expect, test } from "bun:test";
import { CentrsError, type CentrsErrorCode } from "../../src/errors.ts";
import {
	assertNoQuickchrOverrideConflict,
	isEndpointAvailable,
	quickchrConnection,
	quickchrSecureLoginRoute,
	resolveQuickchrTarget,
} from "../../src/resolver/index.ts";

// Anchors the quickchr named-live-provider resolution core (#134 Phase 2). The
// `load` seam stands in for the runtime-specifier `import("@tikoci/quickchr")`,
// so these exercise the descriptor→ServiceEndpointMap mapping and the typed
// `quickchr/*` error surface without a real quickchr install or a live VM.

function descriptorFor(name: string) {
	return {
		descriptorVersion: 1,
		quickchr: { packageVersion: "0.4.4" },
		status: "running",
		name,
		version: "7.23.1",
		arch: "x86_64",
		services: {
			"rest-api": {
				available: true,
				host: "127.0.0.1",
				port: 44300,
				transport: "tcp",
				tls: true,
				url: "https://127.0.0.1:44300",
				source: { provider: "quickchr", portMappingName: "https" },
				auth: { username: "admin", password: "secret" },
			},
			"native-api": {
				available: false,
				unavailableReason: "api-ssl not forwarded",
			},
			ssh: {
				available: true,
				host: "127.0.0.1",
				port: 22000,
				transport: "tcp",
				tls: false,
				source: { provider: "quickchr" },
				auth: {
					username: "admin",
					privateKeyPath: "/tmp/quickchr/lab/id_ed25519",
					modes: ["private-key", "agent-or-config"],
					batchModes: ["private-key"],
				},
			},
			// A future/unknown service key centrs does not map — must be ignored.
			"winbox-terminal-future": { available: true },
		},
	};
}

function moduleWith(get: (name: string) => unknown) {
	return async () => ({ QuickCHR: { get } }) as never;
}

async function expectCode(promise: Promise<unknown>, code: CentrsErrorCode) {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(CentrsError);
		expect((error as CentrsError).code).toBe(code);
		return error as CentrsError;
	}
	throw new Error(`expected a CentrsError ${code}, but it resolved`);
}

describe("resolveQuickchrTarget", () => {
	test("maps a running descriptor into a per-via ServiceEndpointMap", async () => {
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith((name) => ({ descriptor: async () => descriptorFor(name) })),
		);
		expect(resolution.name).toBe("lab");
		expect(resolution.routerOsVersion).toBe("7.23.1");
		expect(resolution.arch).toBe("x86_64");
		expect(resolution.packageVersion).toBe("0.4.4");
		// Only known `--via` protocols are carried; the unknown key is dropped.
		expect(Object.keys(resolution.services).sort()).toEqual([
			"native-api",
			"rest-api",
			"ssh",
		]);
		const rest = resolution.services["rest-api"];
		expect(rest && isEndpointAvailable(rest) && rest.port).toBe(44300);
		// An unavailable service is preserved (the consumer gates on `available`).
		expect(resolution.services["native-api"]?.available).toBe(false);
	});

	test("package missing → quickchr/package-unavailable", async () => {
		const err = await expectCode(
			resolveQuickchrTarget("lab", async () => {
				throw new Error("Cannot find module '@tikoci/quickchr'");
			}),
			"quickchr/package-unavailable",
		);
		expect(err.remediation).toContain("bun add");
	});

	test("old quickchr without QuickCHR.get → quickchr/unsupported", async () => {
		await expectCode(
			resolveQuickchrTarget("lab", async () => ({}) as never),
			"quickchr/unsupported",
		);
	});

	test("unknown machine (get returns null) → quickchr/machine-not-found", async () => {
		await expectCode(
			resolveQuickchrTarget(
				"ghost",
				moduleWith(() => null),
			),
			"quickchr/machine-not-found",
		);
	});

	test.each([
		[
			"a case-ambiguous name",
			'Machine name "LAB" matches "Lab" and "lab", which differ only in case.',
			"Use one of those exact spellings, and remove or recreate the others under distinct names.",
		],
		[
			"an unreadable machine.json",
			'Machine "lab old" has an unreadable machine.json (JSON Parse error)',
			"Inspect /data/machines/lab old/machine.json, or clear the machine with 'quickchr remove lab old'",
		],
	])(
		"a lookup quickchr refuses (%s) → quickchr/lookup-failed, inspect first",
		async (_, message, installHint) => {
			const err = await expectCode(
				resolveQuickchrTarget(
					"LAB",
					moduleWith(() => {
						throw Object.assign(new Error(message), {
							code: "STATE_ERROR",
							installHint,
						});
					}),
				),
				"quickchr/lookup-failed",
			);
			expect(err.summary).toContain(message);
			// quickchr's hint is data, never the remediation: unquoted, its
			// `quickchr remove lab old` would remove a machine named `lab`.
			expect(err.remediation).not.toContain("quickchr remove");
			expect(err.remediation).toContain("quickchr doctor");
			expect(err.context?.["quickchrCode"]).toBe("STATE_ERROR");
			expect(err.context?.["quickchrHint"]).toBe(installHint);
		},
	);

	test("stopped machine (descriptor throws MACHINE_STOPPED) → quickchr/machine-stopped", async () => {
		const err = await expectCode(
			resolveQuickchrTarget(
				"lab",
				moduleWith(() => ({
					descriptor: async () => {
						throw { code: "MACHINE_STOPPED", message: "not running" };
					},
				})),
			),
			"quickchr/machine-stopped",
		);
		expect(err.remediation).toContain("quickchr start");
	});

	test("descriptor MACHINE_NOT_FOUND throw also maps to machine-not-found", async () => {
		await expectCode(
			resolveQuickchrTarget(
				"lab",
				moduleWith(() => ({
					descriptor: async () => {
						throw { code: "MACHINE_NOT_FOUND" };
					},
				})),
			),
			"quickchr/machine-not-found",
		);
	});

	test("newer descriptor version → quickchr/unsupported", async () => {
		await expectCode(
			resolveQuickchrTarget(
				"lab",
				moduleWith((name) => ({
					descriptor: async () => ({
						...descriptorFor(name),
						descriptorVersion: 2,
					}),
				})),
			),
			"quickchr/unsupported",
		);
	});

	test("pre-v1 descriptor without descriptorVersion → quickchr/unsupported (not a raw TypeError)", async () => {
		// An old-shaped descriptor with no descriptorVersion and no `services` must
		// be rejected with a typed error, never crash on `Object.entries(undefined)`.
		await expectCode(
			resolveQuickchrTarget(
				"lab",
				moduleWith(() => ({
					descriptor: async () => ({
						name: "lab",
						version: "7.23.1",
						arch: "x86_64",
					}),
				})),
			),
			"quickchr/unsupported",
		);
	});

	test("v1 descriptor missing services map → quickchr/unsupported (no silent empty map)", async () => {
		await expectCode(
			resolveQuickchrTarget(
				"lab",
				moduleWith((name) => {
					const { services: _drop, ...rest } = descriptorFor(name);
					return { descriptor: async () => rest };
				}),
			),
			"quickchr/unsupported",
		);
	});

	test("non-object descriptor → quickchr/unsupported", async () => {
		await expectCode(
			resolveQuickchrTarget(
				"lab",
				moduleWith(() => ({ descriptor: async () => null })),
			),
			"quickchr/unsupported",
		);
	});

	test("installed package that throws on load → quickchr/unsupported (not package-unavailable)", async () => {
		// A module-evaluation failure is a real fault, not a missing optional dep.
		await expectCode(
			resolveQuickchrTarget("lab", async () => {
				throw new Error("boom during module evaluation");
			}),
			"quickchr/unsupported",
		);
	});

	test("installed quickchr with a missing *transitive* import → quickchr/unsupported (not package-unavailable)", async () => {
		// Same ERR_MODULE_NOT_FOUND code, but the missing specifier is a transitive
		// dep of an installed quickchr — must not be mislabeled "not installed".
		await expectCode(
			resolveQuickchrTarget("lab", async () => {
				throw Object.assign(
					new Error(
						"Cannot find package 'left-pad' imported from /node_modules/@tikoci/quickchr/src/index.ts",
					),
					{ code: "ERR_MODULE_NOT_FOUND" },
				);
			}),
			"quickchr/unsupported",
		);
	});

	test("quickchr itself not resolvable (ERR_MODULE_NOT_FOUND for the package) → quickchr/package-unavailable", async () => {
		await expectCode(
			resolveQuickchrTarget("lab", async () => {
				throw Object.assign(
					new Error("Cannot find package '@tikoci/quickchr'"),
					{ code: "ERR_MODULE_NOT_FOUND" },
				);
			}),
			"quickchr/package-unavailable",
		);
	});
});

async function resolutionFor(name = "lab") {
	return resolveQuickchrTarget(
		name,
		moduleWith((machine) => ({
			descriptor: async () => descriptorFor(machine),
		})),
	);
}

function expectThrowCode(
	fn: () => unknown,
	code: CentrsErrorCode,
): CentrsError {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(CentrsError);
		expect((error as CentrsError).code).toBe(code);
		return error as CentrsError;
	}
	throw new Error(`expected a CentrsError ${code}, but it returned`);
}

describe("quickchrConnection (per-`--via` consumption, #134 Phase 4)", () => {
	test("rest-api: endpoint → ResolvedTarget/ResolvedAuth with provider provenance", async () => {
		const { target, auth } = quickchrConnection(
			await resolutionFor(),
			"rest-api",
		);
		expect(target.host).toBe("127.0.0.1");
		expect(target.port).toBe(44300);
		expect(target.tls).toBe(true);
		expect(target.baseUrl).toBe("https://127.0.0.1:44300/rest");
		expect(target.identity).toBe("lab");
		expect(target.input).toBe("lab");
		// No CDB was consulted, so no record index may leak into the envelope.
		expect(target.recordIndex).toBeUndefined();
		expect(target.source).toEqual({ kind: "provider", key: "quickchr:lab" });
		expect(target.sources["host"]).toEqual({
			kind: "provider",
			key: "quickchr:lab",
		});
		expect(auth.username).toBe("admin");
		expect(auth.password).toBe("secret");
		expect(auth.passwordProvided).toBe(true);
		expect(auth.usernameSource?.kind).toBe("provider");
	});

	test("ssh: batch-capable endpoint → sshKey from privateKeyPath, never a password", async () => {
		const { target, auth } = quickchrConnection(await resolutionFor(), "ssh");
		expect(target.port).toBe(22000);
		expect(target.tls).toBe(false);
		expect(target.baseUrl).toBe("ssh://127.0.0.1:22000");
		expect(auth.username).toBe("admin");
		expect(auth.sshKey).toBe("/tmp/quickchr/lab/id_ed25519");
		expect(auth.sshKeySource?.kind).toBe("provider");
		expect(auth.passwordProvided).toBe(false);
		expect(auth.password).toBe("");
	});

	test("unavailable service → quickchr/unsupported-via with the provider's reason", async () => {
		const resolution = await resolutionFor();
		const error = expectThrowCode(
			() => quickchrConnection(resolution, "native-api"),
			"quickchr/unsupported-via",
		);
		expect(error.context?.["unavailableReason"]).toBe("api-ssl not forwarded");
		// The remediation names the machine's live services.
		expect(error.context?.["availableServices"]).toEqual(["rest-api", "ssh"]);
	});

	test("service the descriptor does not forward (mac-telnet) → quickchr/unsupported-via", async () => {
		const resolution = await resolutionFor();
		expectThrowCode(
			() => quickchrConnection(resolution, "mac-telnet"),
			"quickchr/unsupported-via",
		);
	});

	test("ssh with no batch-capable auth mode → quickchr/ssh-auth-unavailable (sftp gate)", async () => {
		const descriptor = descriptorFor("lab");
		(
			descriptor.services.ssh as { auth: { batchModes: string[] } }
		).auth.batchModes = [];
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({ descriptor: async () => descriptor })),
		);
		const error = expectThrowCode(
			() => quickchrConnection(resolution, "ssh"),
			"quickchr/ssh-auth-unavailable",
		);
		// The fix is on the machine, and the context carries the endpoint facts
		// a caller needs for a direct `--host` call with its own key.
		expect(error.context).toMatchObject({
			machine: "lab",
			via: "ssh",
			host: expect.any(String),
			port: expect.any(Number),
			username: expect.any(String),
			batchModes: [],
		});
		expect(error.remediation).toContain("--secure-login");
		// The install command is pinned to a forwarded service: native-api
		// (execute's default) is unavailable on this machine, rest-api is live.
		expect(error.remediation).toContain(
			`centrs execute --quickchr lab --via rest-api '/user/ssh-keys/add user=admin key="<public key>"' --yes`,
		);
		expect(error.context?.["keyInstallVia"]).toBe("rest-api");
		// Other services are named for commands that need no SSH; ssh is not.
		expect(error.context?.["availableServices"]).toEqual(["rest-api"]);
		expect(error.remediation).toContain("`--via rest-api`");
	});

	describe("ssh password login for transfer (#750)", () => {
		async function keyless(
			change: (services: Record<string, unknown>) => void = () => {},
		) {
			const descriptor = descriptorFor("lab");
			const services = descriptor.services as Record<string, unknown>;
			(services["ssh"] as { auth: Record<string, unknown> }).auth = {
				username: "admin",
				modes: ["agent-or-config", "password"],
				batchModes: [],
				passwordAvailable: true,
			};
			change(services);
			return resolveQuickchrTarget(
				"lab",
				moduleWith(() => ({ descriptor: async () => descriptor })),
			);
		}

		test("a machine with no key uses its stored password, and no agent key", async () => {
			const { auth } = quickchrConnection(await keyless(), "ssh", undefined, {
				passwordLogin: true,
			});
			expect(auth).toMatchObject({
				username: "admin",
				password: "secret",
				passwordProvided: true,
				passwordOnly: true,
				passwordSource: { kind: "provider" },
			});
			expect(auth.sshKey).toBeUndefined();
		});

		test("a verified key still wins, and no password is resolved", async () => {
			const { auth } = quickchrConnection(
				await resolutionFor(),
				"ssh",
				undefined,
				{ passwordLogin: true },
			);
			expect(auth.sshKey).toBe("/tmp/quickchr/lab/id_ed25519");
			expect(auth.passwordProvided).toBe(false);
		});

		test("execute and terminal are still refused", async () => {
			const resolution = await keyless();
			expectThrowCode(
				() => quickchrConnection(resolution, "ssh"),
				"quickchr/ssh-auth-unavailable",
			);
		});

		test("another user's password is never used", async () => {
			const resolution = await keyless((services) => {
				(services["rest-api"] as { auth: { username: string } }).auth.username =
					"other";
			});
			const error = expectThrowCode(
				() =>
					quickchrConnection(resolution, "ssh", undefined, {
						passwordLogin: true,
					}),
				"quickchr/ssh-auth-unavailable",
			);
			expect(error.message).toContain("carry no password for that SSH user");
			expect(error.message).not.toContain("does not have");
		});

		test("a stored password the descriptor does not carry is named as such", async () => {
			const resolution = await keyless((services) => {
				(services["rest-api"] as { available: boolean }).available = false;
				if (services["native-api"]) {
					(services["native-api"] as { available: boolean }).available = false;
				}
			});
			const error = expectThrowCode(
				() =>
					quickchrConnection(resolution, "ssh", undefined, {
						passwordLogin: true,
					}),
				"quickchr/ssh-auth-unavailable",
			);
			expect(error.message).toContain("only with a forwarded REST or API");
			expect(error.message).not.toContain("no stored password");
		});

		test("an agent-or-config descriptor still offers no agent key", async () => {
			const agentMode = (services: Record<string, unknown>) => {
				const ssh = services["ssh"] as { auth: Record<string, unknown> };
				ssh.auth["batchModes"] = ["agent-or-config"];
			};
			const connect = async (
				change: (services: Record<string, unknown>) => void,
			) =>
				quickchrConnection(await keyless(change), "ssh", undefined, {
					passwordLogin: true,
				});
			expect((await connect(agentMode)).auth).toMatchObject({
				password: "secret",
				passwordOnly: true,
			});
			await expect(
				connect((services) => {
					agentMode(services);
					const ssh = services["ssh"] as { auth: Record<string, unknown> };
					ssh.auth["passwordAvailable"] = false;
				}),
			).rejects.toMatchObject({ code: "quickchr/ssh-auth-unavailable" });
		});
	});

	test("ssh private-key batch mode WITHOUT a key path → quickchr/ssh-auth-unavailable (no ambient fallback)", async () => {
		const descriptor = descriptorFor("lab");
		const sshAuth = descriptor.services.ssh as {
			auth: { privateKeyPath?: string; batchModes: string[] };
		};
		// A `private-key` batch mode with no path would let the SSH client fall
		// back to whatever ambient agent/config offers — reject it as unusable.
		sshAuth.auth.privateKeyPath = undefined;
		sshAuth.auth.batchModes = ["private-key"];
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({ descriptor: async () => descriptor })),
		);
		const error = expectThrowCode(
			() => quickchrConnection(resolution, "ssh"),
			"quickchr/ssh-auth-unavailable",
		);
		// The unusable ssh endpoint is not advertised as an alternative either.
		expect(error.context?.["availableServices"]).toEqual(["rest-api"]);
	});

	test("no non-SSH service forwarded → no key-install command, secure login only", async () => {
		const descriptor = descriptorFor("lab");
		(descriptor.services["rest-api"] as { available: boolean }).available =
			false;
		(
			descriptor.services.ssh as { auth: { batchModes: string[] } }
		).auth.batchModes = [];
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({ descriptor: async () => descriptor })),
		);
		const error = expectThrowCode(
			() => quickchrConnection(resolution, "ssh"),
			"quickchr/ssh-auth-unavailable",
		);
		expect(error.remediation).toContain("--secure-login");
		expect(error.remediation).not.toContain("/user/ssh-keys/add");
		expect(error.context?.["availableServices"]).toEqual([]);
		expect(error.context).not.toHaveProperty("keyInstallVia");
	});

	test("ssh batch-capable via agent-or-config only → connection without sshKey", async () => {
		const descriptor = descriptorFor("lab");
		const sshAuth = descriptor.services.ssh as {
			auth: { privateKeyPath?: string; batchModes: string[] };
		};
		sshAuth.auth.privateKeyPath = undefined;
		sshAuth.auth.batchModes = ["agent-or-config"];
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({ descriptor: async () => descriptor })),
		);
		const { auth } = quickchrConnection(resolution, "ssh");
		expect(auth.sshKey).toBeUndefined();
		expect(auth.username).toBe("admin");
	});
});

describe("quickchrSecureLoginRoute (quickchr 0.10 `set --secure-login`)", () => {
	// quickchr resolves rest-api plain-first: tls:false means an http forward.
	const plainRest = {
		available: true as const,
		host: "127.0.0.1",
		port: 8810,
		transport: "tcp" as const,
		tls: false,
	};
	const base = {
		name: "lab",
		services: { "rest-api": plainRest },
		descriptorVersion: 1,
		arch: "x86_64",
	};

	test("quickchr 0.10+ on RouterOS 7.20.8+ → set on the running machine", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			packageVersion: "0.10.0",
			routerOsVersion: "7.20.8",
		});
		expect(route.command).toBe("quickchr set lab --secure-login");
		expect(route.text).toContain("`quickchr set lab --secure-login`");
		expect(route.text).not.toContain("recreate");
	});

	test("an older quickchr → recreate, or upgrade and set", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			packageVersion: "0.9.0",
			routerOsVersion: "7.24.5",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).toContain("(0.9.0)");
		expect(route.text).toContain("recreate the machine");
		expect(route.text).toContain(
			"upgrade quickchr to 0.10.0+ and run `quickchr set lab --secure-login`",
		);
	});

	test("no reported quickchr version counts as older", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			routerOsVersion: "7.24.5",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).toContain("version not reported");
	});

	test("RouterOS before 7.20.8 → recreate only, even on quickchr 0.10", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			packageVersion: "0.10.0",
			routerOsVersion: "7.20.7",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).toContain("RouterOS 7.20.8+");
		// quickchr's first-boot provisioning has the same floor.
		expect(route.text).toContain("recreate the machine on 7.20.8+");
		expect(route.text).not.toContain("upgrade quickchr");
	});

	test("a machine name the shell would split is quoted", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			name: "lab old",
			packageVersion: "0.10.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBe("quickchr set 'lab old' --secure-login");
	});

	test("an HTTPS-only rest-api (http excluded) → no set command", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			services: { "rest-api": { ...plainRest, port: 8811, tls: true } },
			packageVersion: "0.10.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).toContain("plain HTTP forward");
	});

	test("an echoed http port with no usable login → restore the login, no command", () => {
		// quickchr 0.10 keeps the port on an unavailable endpoint (admin
		// disabled with no stored login, or the stored password missing).
		const route = quickchrSecureLoginRoute({
			...base,
			services: {
				"rest-api": {
					available: false,
					unavailableReason: "admin disabled, no user provisioned",
					host: "127.0.0.1",
					port: 8810,
					transport: "tcp",
					tls: false,
				},
			},
			packageVersion: "0.10.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).toContain("(admin disabled, no user provisioned)");
		expect(route.text).toContain("saveInstanceCredentials()");
		expect(route.text).toContain("then run `quickchr set lab --secure-login`");
	});

	test("an unreadable RouterOS version without http names no set command", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			services: {},
			packageVersion: "0.10.0",
			routerOsVersion: "unknown",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).not.toContain("quickchr set");
		expect(route.text).toContain("cannot read this machine's version");
	});

	test.each([
		["--all", "quickchr set --secure-login -- --all"],
		["-h", "quickchr set --secure-login -- -h"],
		["-lab old", "quickchr set --secure-login -- '-lab old'"],
	])(
		"a legacy name %p that starts with `-` goes after `--`",
		(name, command) => {
			const route = quickchrSecureLoginRoute({
				...base,
				name,
				packageVersion: "0.10.0",
				routerOsVersion: "7.25.3",
			});
			expect(route.command).toBe(command);
		},
	);

	test("a paused or frozen guest → resume first, no command", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			held: true,
			packageVersion: "0.10.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).toContain("`quickchr continue lab`");
	});

	test("a held guest with no usable login → resume, then the login, no command", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			held: true,
			services: {
				"rest-api": {
					available: false,
					unavailableReason: "no stored password",
					host: "127.0.0.1",
					port: 8810,
					transport: "tcp",
					tls: false,
				},
			},
			packageVersion: "0.10.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBeUndefined();
		const text = route.text;
		expect(text.indexOf("quickchr continue lab")).toBeLessThan(
			text.indexOf("saveInstanceCredentials()"),
		);
		expect(text).toContain("(no stored password)");
	});

	test.each([
		["-lab", "`quickchr continue -- -lab`"],
		["-T", '`QuickCHR.get("-T")?.continue()`'],
	])("a held guest named %p resumes with %s", (name, resume) => {
		const route = quickchrSecureLoginRoute({
			...base,
			name,
			held: true,
			packageVersion: "0.10.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.text).toContain(resume);
	});

	test.each([
		["paused", { paused: true }],
		["frozen", { frozen: true }],
	])("quickchr's %s marker reaches the resolution", async (_, state) => {
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({
				descriptor: async () => descriptorFor("lab"),
				state: { status: "running", ...state },
			})),
		);
		expect(resolution.held).toBe(true);
	});

	test("a running guest has no held marker", async () => {
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({
				descriptor: async () => descriptorFor("lab"),
				state: { status: "running", paused: false },
			})),
		);
		expect(resolution.held).toBeUndefined();
	});

	test("missing login on an older quickchr: restoring it is not the whole fix", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			services: {
				"rest-api": {
					available: false,
					unavailableReason: "no stored password",
					host: "127.0.0.1",
					port: 8810,
					transport: "tcp",
					tls: false,
				},
			},
			packageVersion: "0.9.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBeUndefined();
		expect(route.text).toContain(
			"a managed key still needs the machine recreated",
		);
	});

	test("no rest-api endpoint at all → no set command", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			services: {},
			packageVersion: "0.10.0",
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBeUndefined();
	});

	test.each([
		["0.10.0-beta.1", undefined],
		["0.11.0-next.2", "quickchr set lab --secure-login"],
		["0.10.1", "quickchr set lab --secure-login"],
		["1.0.0", "quickchr set lab --secure-login"],
		["v0.10.0", undefined],
		["0.10", undefined],
		["garbage 0.10.0", undefined],
		["00.10.0", undefined],
		["0.10.0+.", undefined],
		["0.11.0-01", undefined],
		["0.11.0-rc..1", undefined],
		["0.11.0-rc.1+build.5", "quickchr set lab --secure-login"],
		["0.10.0+build.5", "quickchr set lab --secure-login"],
		[`0.10.0+${"b".repeat(65)}`, "quickchr set lab --secure-login"],
		[`0.11.0-${"x".repeat(80)}`, "quickchr set lab --secure-login"],
		["0.10.0-", undefined],
		["0.10.0+", undefined],
		["0.10.0-rc.1-", undefined],
	])("quickchr packageVersion %p → command %p", (packageVersion, command) => {
		const route = quickchrSecureLoginRoute({
			...base,
			packageVersion,
			routerOsVersion: "7.25.3",
		});
		expect(route.command).toBe(command);
	});

	test.each([
		["7.20.8", true],
		["7.20.8rc1", false],
		["7.21beta3", true],
		["unknown version 7.20.8", false],
		["", false],
	])("RouterOS %p → set route %p", (routerOsVersion, applies) => {
		const route = quickchrSecureLoginRoute({
			...base,
			packageVersion: "0.10.0",
			routerOsVersion,
		});
		expect(route.command !== undefined).toBe(applies);
	});

	test("an unreadable RouterOS version says so instead of guessing", () => {
		const route = quickchrSecureLoginRoute({
			...base,
			packageVersion: "0.10.0",
			routerOsVersion: "unknown version 7.20.8",
		});
		expect(route.text).toContain("cannot read this machine's version");
	});

	test("a non-string packageVersion is dropped, not a TypeError", async () => {
		const descriptor = descriptorFor("lab") as unknown as {
			quickchr: { packageVersion: unknown };
		};
		descriptor.quickchr.packageVersion = 10;
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({ descriptor: async () => descriptor })),
		);
		expect(resolution.packageVersion).toBeUndefined();
	});

	test("the ssh-auth-unavailable error carries the set command in context", async () => {
		const descriptor = descriptorFor("lab");
		descriptor.quickchr.packageVersion = "0.10.0";
		descriptor.services["rest-api"] = {
			...descriptor.services["rest-api"],
			port: 8810,
			tls: false,
			url: "http://127.0.0.1:8810",
			source: { provider: "quickchr", portMappingName: "http" },
		};
		(
			descriptor.services.ssh as { auth: { batchModes: string[] } }
		).auth.batchModes = [];
		const resolution = await resolveQuickchrTarget(
			"lab",
			moduleWith(() => ({ descriptor: async () => descriptor })),
		);
		const error = expectThrowCode(
			() => quickchrConnection(resolution, "ssh"),
			"quickchr/ssh-auth-unavailable",
		);
		expect(error.context?.["secureLoginCommand"]).toBe(
			"quickchr set lab --secure-login",
		);
		expect(error.remediation).toStartWith(
			"Give the running machine quickchr's managed key with `quickchr set lab --secure-login`",
		);
		// The bring-your-own-key route stays next to it.
		expect(error.remediation).toContain("/user/ssh-keys/add");
	});
});

describe("assertNoQuickchrOverrideConflict (#134 override rule)", () => {
	test("no overrides → passes", () => {
		expect(() => assertNoQuickchrOverrideConflict({}, "lab")).not.toThrow();
	});

	test("each direct override flag conflicts", () => {
		for (const request of [
			{ host: "192.0.2.1" },
			{ port: 8729 },
			{ username: "admin" },
			{ password: "x" },
			{ sshKey: "/tmp/key" },
		]) {
			const error = expectThrowCode(
				() => assertNoQuickchrOverrideConflict(request, "lab"),
				"usage/conflicting-flags",
			);
			expect(error.summary).toContain("--quickchr lab");
		}
	});

	test("lists every conflicting flag at once", () => {
		const error = expectThrowCode(
			() =>
				assertNoQuickchrOverrideConflict(
					{ host: "192.0.2.1", password: "x" },
					"lab",
				),
			"usage/conflicting-flags",
		);
		expect(error.context?.["conflicts"]).toEqual(["--host", "--password"]);
	});
});
