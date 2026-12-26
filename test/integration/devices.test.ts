import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	chmod,
	copyFile,
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { runCli } from "../../src/cli.ts";
import {
	buildWinBoxCdbEntryRecord,
	decodeWinBoxCdbEntries,
	encodeOpenWinBoxCdb,
	encryptWinBoxCdb,
	parseWinBoxCdb,
	type WinBoxCdbField,
	type WinBoxCdbRecord,
	winBoxCdbFieldTag,
	winBoxCdbRecordType,
} from "../../src/data/winbox-cdb.ts";
import { winBoxCdbLockPidScope } from "../../src/data/winbox-cdb-lock.ts";
import { runCliProcess } from "./cli-process.ts";

interface CapturedOutput {
	logs: string[];
	errors: string[];
	restore(): void;
}

function captureConsole(): CapturedOutput {
	const originalLog = console.log;
	const originalError = console.error;
	const logs: string[] = [];
	const errors: string[] = [];
	console.log = ((...args: unknown[]) => {
		logs.push(args.map((arg) => String(arg)).join(" "));
	}) as typeof console.log;
	console.error = ((...args: unknown[]) => {
		errors.push(args.map((arg) => String(arg)).join(" "));
	}) as typeof console.error;
	return {
		logs,
		errors,
		restore() {
			console.log = originalLog;
			console.error = originalError;
		},
	};
}

async function runWithCapture(args: readonly string[]): Promise<{
	exitCode: number;
	stdout: string;
	stderr: string;
}> {
	const capture = captureConsole();
	try {
		const exitCode = await runCli(args);
		return {
			exitCode,
			stdout: capture.logs.join("\n"),
			stderr: capture.errors.join("\n"),
		};
	} finally {
		capture.restore();
	}
}

let tempDir: string;
let openCdbPath: string;
let encryptedCdbPath: string;

function rawTailField(): WinBoxCdbField {
	return {
		tag: 200,
		marker: 0x00,
		tcode: 0x7f,
		value: Uint8Array.from([0xca, 0xfe, 0xba, 0xbe]),
		rawTail: true,
	};
}

function buildUnknownFieldFixtureBytes(): Uint8Array {
	return encodeOpenWinBoxCdb([
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipAdmin,
			target: "192.0.2.5",
			user: "admin",
			password: "secret",
			group: "prod-edge",
			comment: "core router",
			extraFields: [rawTailField()],
		}),
	]);
}

function buildFixtureBytes(): Uint8Array {
	const records: WinBoxCdbRecord[] = [
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipAdmin,
			target: "192.0.2.5",
			user: "admin",
			password: "secret",
			group: "prod-edge",
			comment: "core router",
			profile: "<own>",
			savedPassword: true,
		}),
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipAdmin,
			target: "192.0.2.6",
			user: "admin",
			password: "secret",
			group: "prod-edge",
			comment: "edge router",
			profile: "<own>",
			savedPassword: true,
		}),
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipUser,
			target: "198.51.100.1",
			user: "ops",
			password: "ops-pw",
			group: "lab",
			comment: "lab device",
			profile: "<own>",
			savedPassword: true,
		}),
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.macTarget,
			target: "AA:BB:CC:DD:EE:01",
			user: "mac-only",
			comment: "mac-reached",
			profile: "<own>",
			savedPassword: false,
		}),
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipAdmin,
			target: "198.51.100.50",
			user: "discovered",
			password: "",
			group: "discovered",
			comment: "source=mndp",
			profile: "<own>",
			savedPassword: false,
		}),
	];
	return encodeOpenWinBoxCdb(records);
}

const ENCRYPTED_PASSWORD = "centrs-test";

// Two entries that share the exact `target` string but differ by record type:
// the same host saved once for admin access and once for user access. Exercises
// `devices show` ambiguity detection (example 5) and `--match` disambiguation
// (example 6).
function buildAmbiguousFixtureBytes(): Uint8Array {
	return encodeOpenWinBoxCdb([
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipAdmin,
			target: "2001:db8::5",
			user: "admin-ip",
			password: "secret",
			group: "prod",
			profile: "<own>",
			savedPassword: true,
		}),
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipUser,
			target: "2001:db8::5",
			user: "ops-ip",
			password: "ops-pw",
			group: "lab",
			profile: "<own>",
			savedPassword: true,
		}),
	]);
}

async function writeAmbiguousFixture(name: string): Promise<string> {
	const dir = join(tempDir, `${name}-${randomUUID()}`);
	await mkdir(dir, { recursive: true });
	const path = join(dir, "devices.cdb");
	await writeFile(path, buildAmbiguousFixtureBytes());
	return path;
}

// Records resolvable by their comment lookup keys: an IP record whose MAC rides
// the comment, and a MAC record whose IP rides the comment. Exercises examples
// 32-34 (`identity=`/`mac=`/`ip=` resolution + MAC normalization).
function buildLookupFixtureBytes(): Uint8Array {
	return encodeOpenWinBoxCdb([
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipAdmin,
			target: "192.0.2.60",
			user: "admin",
			password: "secret",
			comment: "edge site identity=edge1 mac=AA:BB:CC:DD:EE:11",
			profile: "<own>",
			savedPassword: true,
		}),
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.macTarget,
			target: "AA:BB:CC:DD:EE:22",
			user: "l2",
			comment: "identity=edge2 ip=192.0.2.61",
			profile: "<own>",
			savedPassword: false,
		}),
	]);
}

// Two distinct hosts sharing identity=dup — the deliberately non-unique identity
// case. Exercises example 35 (`identity/ambiguous` + `--match user=`).
function buildDuplicateIdentityFixtureBytes(): Uint8Array {
	return encodeOpenWinBoxCdb([
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipAdmin,
			target: "10.0.0.1",
			user: "admin",
			password: "a",
			comment: "identity=dup",
			profile: "<own>",
			savedPassword: true,
		}),
		buildWinBoxCdbEntryRecord({
			recordType: winBoxCdbRecordType.ipUser,
			target: "10.0.0.2",
			user: "ops",
			password: "b",
			comment: "identity=dup",
			profile: "<own>",
			savedPassword: true,
		}),
	]);
}

async function writeFixture(name: string, bytes: Uint8Array): Promise<string> {
	const dir = join(tempDir, `${name}-${randomUUID()}`);
	await mkdir(dir, { recursive: true });
	const path = join(dir, "devices.cdb");
	await writeFile(path, bytes);
	return path;
}

beforeAll(async () => {
	tempDir = join(
		import.meta.dir,
		"..",
		"..",
		".scratch",
		"devices-integration",
	);
	await rm(tempDir, { recursive: true, force: true });
	await mkdir(tempDir, { recursive: true });
	openCdbPath = join(tempDir, "devices.cdb");
	encryptedCdbPath = join(tempDir, "devices.encrypted.cdb");
	const open = buildFixtureBytes();
	await writeFile(openCdbPath, open);
	const encrypted = encryptWinBoxCdb(open, ENCRYPTED_PASSWORD);
	await writeFile(encryptedCdbPath, encrypted);
});

afterAll(async () => {
	await rm(tempDir, { recursive: true, force: true });
});

async function copyCdbFixture(
	name: string,
	options: { encrypted?: boolean; unknownField?: boolean } = {},
): Promise<string> {
	const safeName = name.replace(/[^A-Za-z0-9_-]/g, "-");
	const dir = join(tempDir, `${safeName}-${randomUUID()}`);
	await mkdir(dir, { recursive: true });
	const path = join(
		dir,
		options.encrypted ? "devices.encrypted.cdb" : "devices.cdb",
	);
	if (options.unknownField) {
		await writeFile(path, buildUnknownFieldFixtureBytes());
		return path;
	}
	await copyFile(options.encrypted ? encryptedCdbPath : openCdbPath, path);
	return path;
}

async function listBackups(cdbPath: string): Promise<readonly string[]> {
	const prefix = `${basename(cdbPath)}.bak.`;
	return (await readdir(dirname(cdbPath)))
		.filter((name) => name.startsWith(prefix))
		.sort();
}

describe("centrs devices (read-only)", () => {
	test("list returns all entries with no warnings", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			data: Array<{ target: string; group: string; user: string }>;
			warnings: unknown[];
			meta: { operation: { cdbFile: string } };
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data).toHaveLength(5);
		expect(envelope.data.map((entry) => entry.target)).toEqual([
			"192.0.2.5",
			"192.0.2.6",
			"198.51.100.1",
			"AA:BB:CC:DD:EE:01",
			"198.51.100.50",
		]);
		expect(envelope.warnings).toEqual([]);
		expect(envelope.meta.operation.cdbFile).toBe(openCdbPath);
	});

	test("list --group filters to that group", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			openCdbPath,
			"--group",
			"prod-edge",
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: Array<{ target: string; group: string }>;
		};
		expect(envelope.data.map((entry) => entry.target)).toEqual([
			"192.0.2.5",
			"192.0.2.6",
		]);
	});

	test("example 27 list --group unknown returns empty + warning", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			openCdbPath,
			"--group",
			"does-not-exist",
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			data: unknown[];
			warnings: Array<{ code: string }>;
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data).toEqual([]);
		expect(envelope.warnings.some((w) => w.code === "cdb/empty-group")).toBe(
			true,
		);
	});

	test("list against missing CDB errors with cdb/not-found", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			join(tempDir, "centrs-does-not-exist.cdb"),
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			ok: boolean;
			error: { code: string; detailsUrl: string };
		};
		expect(envelope.ok).toBe(false);
		expect(envelope.error.code).toBe("cdb/not-found");
		expect(envelope.error.detailsUrl).toBe(
			"https://tikoci.dev/centrs/errors/cdb/not-found/",
		);
	});

	test("show by exact target returns single entry", async () => {
		const result = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			data: {
				entry: { target: string; user: string; cdbRecordIndex: number };
			};
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data.entry.target).toBe("192.0.2.5");
		expect(envelope.data.entry.user).toBe("admin");
		expect(envelope.data.entry.cdbRecordIndex).toBe(0);
	});

	test("show --explain includes the raw record", async () => {
		const result = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			openCdbPath,
			"--explain",
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: {
				record?: { fields: Array<{ tag: number; tcode: number }> };
			};
		};
		expect(envelope.data.record).toBeDefined();
		expect(envelope.data.record?.fields.some((field) => field.tag === 1)).toBe(
			true,
		);
	});

	test("show unknown target errors with cdb/not-found-target", async () => {
		const result = await runWithCapture([
			"devices",
			"show",
			"203.0.113.99",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			error: { code: string };
		};
		expect(envelope.error.code).toBe("cdb/not-found-target");
	});

	test("example 5 ambiguous target (non-TTY) errors with identity/ambiguous", async () => {
		const cdbPath = await writeAmbiguousFixture("example-5-ambiguous");
		const result = await runWithCapture([
			"devices",
			"show",
			"2001:db8::5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			error: {
				code: string;
				context?: {
					matches?: Array<{
						cdbRecordIndex: number;
						target: string;
						recordType: number;
					}>;
				};
			};
		};
		expect(envelope.error.code).toBe("identity/ambiguous");
		const matches = envelope.error.context?.matches ?? [];
		expect(matches).toHaveLength(2);
		expect(matches.every((entry) => entry.target === "2001:db8::5")).toBe(true);
		expect(matches.map((entry) => entry.recordType).sort()).toEqual([
			winBoxCdbRecordType.ipAdmin,
			winBoxCdbRecordType.ipUser,
		]);
	});

	test("example 6 --match disambiguates by record type", async () => {
		const cdbPath = await writeAmbiguousFixture("example-6-match");
		const result = await runWithCapture([
			"devices",
			"show",
			"2001:db8::5",
			"--cdb-file",
			cdbPath,
			"--match",
			"ipUser",
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			data: { entry: { user: string; recordType: number } };
			meta: { target: { resolvedTarget?: string } };
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data.entry.recordType).toBe(winBoxCdbRecordType.ipUser);
		expect(envelope.data.entry.user).toBe("ops-ip");
		expect(envelope.meta.target.resolvedTarget).toBe("2001:db8::5");
	});

	test("groups lists distinct non-empty groups", async () => {
		const result = await runWithCapture([
			"devices",
			"groups",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: Array<{ group: string; members: number }>;
		};
		expect(envelope.data).toEqual([
			{ group: "discovered", members: 1 },
			{ group: "lab", members: 1 },
			{ group: "prod-edge", members: 2 },
		]);
	});

	test("groups --members expands membership", async () => {
		const result = await runWithCapture([
			"devices",
			"groups",
			"--cdb-file",
			openCdbPath,
			"--members",
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: Array<{
				group: string;
				memberEntries: Array<{ target: string }>;
			}>;
		};
		const prod = envelope.data.find((entry) => entry.group === "prod-edge");
		expect(prod?.memberEntries?.map((m) => m.target)).toEqual([
			"192.0.2.5",
			"192.0.2.6",
		]);
	});

	test("encrypted CDB without password errors with cdb/password-required", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			encryptedCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			error: { code: string };
		};
		expect(envelope.error.code).toBe("cdb/password-required");
	});

	test("encrypted CDB with correct password reads through", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			encryptedCdbPath,
			"--cdb-password",
			ENCRYPTED_PASSWORD,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: Array<{ target: string }>;
		};
		expect(envelope.data).toHaveLength(5);
	});

	test("encrypted CDB with wrong password errors with cdb/decrypt-failed", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			encryptedCdbPath,
			"--cdb-password",
			"wrong",
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			error: { code: string };
		};
		expect(envelope.error.code).toBe("cdb/decrypt-failed");
	});

	test("open CDB with cdb-password emits the password-not-needed warning", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			openCdbPath,
			"--cdb-password",
			"unused",
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			warnings: Array<{ code: string }>;
		};
		expect(
			envelope.warnings.some((w) => w.code === "cdb/password-not-needed"),
		).toBe(true);
	});

	test("example 10 add writes an ipAdmin entry and backup", async () => {
		const cdbPath = await copyCdbFixture("example-10-add");
		const result = await runWithCapture([
			"devices",
			"add",
			"198.51.100.10",
			"--user",
			"admin",
			"--password",
			"secret",
			"--group",
			"prod-edge",
			"--comment",
			"site=NYC via=ssh",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { action: string; backupPath?: string; entry?: { group: string } };
		};
		expect(envelope.data.action).toBe("add");
		expect(envelope.data.backupPath).toBeDefined();
		expect(await listBackups(cdbPath)).toHaveLength(1);

		const show = await runWithCapture([
			"devices",
			"show",
			"198.51.100.10",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(show.exitCode).toBe(0);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { user: string; group: string; comment: string } };
		};
		expect(shown.data.entry.user).toBe("admin");
		expect(shown.data.entry.group).toBe("prod-edge");
		expect(shown.data.entry.comment).toContain("site=NYC");
	});

	test("example 11 add same (target, user) without force errors without backup", async () => {
		const cdbPath = await copyCdbFixture("example-11-add-existing");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"add",
			"192.0.2.5",
			"--user",
			"admin",
			"--password",
			"other",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("cdb/already-exists");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 12 replace same (target, user) with force preserves unknown fields", async () => {
		const cdbPath = await copyCdbFixture("example-12-force", {
			unknownField: true,
		});
		const result = await runWithCapture([
			"devices",
			"add",
			"192.0.2.5",
			"--user",
			"admin",
			"--password",
			"new",
			"--force",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: {
				replaced: boolean;
				backupPath?: string;
				preservedUnknownTags?: number[];
			};
			warnings: Array<{ code: string; context?: { tags?: number[] } }>;
		};
		expect(envelope.data.replaced).toBe(true);
		expect(envelope.data.backupPath).toBeDefined();
		expect(envelope.data.preservedUnknownTags).toContain(200);
		expect(envelope.warnings.some((w) => w.code === "cdb/unknown-field")).toBe(
			true,
		);
		expect(await listBackups(cdbPath)).toHaveLength(1);
	});

	test("example 13 add encrypted CDB without password requires password", async () => {
		const cdbPath = await copyCdbFixture("example-13-encrypted-no-password", {
			encrypted: true,
		});
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"add",
			"198.51.100.20",
			"--user",
			"u",
			"--password",
			"p",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("cdb/password-required");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 14 add encrypted CDB with password round-trips through decrypt/encrypt", async () => {
		const cdbPath = await copyCdbFixture("example-14-encrypted-password", {
			encrypted: true,
		});
		const result = await runWithCapture([
			"devices",
			"add",
			"198.51.100.20",
			"--user",
			"u",
			"--password",
			"p",
			"--cdb-file",
			cdbPath,
			"--cdb-password",
			ENCRYPTED_PASSWORD,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { backupPath?: string };
		};
		expect(envelope.data.backupPath).toBeDefined();
		expect(await listBackups(cdbPath)).toHaveLength(1);

		const show = await runWithCapture([
			"devices",
			"show",
			"198.51.100.20",
			"--cdb-file",
			cdbPath,
			"--cdb-password",
			ENCRYPTED_PASSWORD,
			"--json",
		]);
		expect(show.exitCode).toBe(0);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { user: string } };
		};
		expect(shown.data.entry.user).toBe("u");
	});

	test("example 15 set credentials preserves other fields and writes backup", async () => {
		const cdbPath = await copyCdbFixture("example-15-set");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--user",
			"admin2",
			"--password",
			"new",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { backupPath?: string };
		};
		expect(envelope.data.backupPath).toBeDefined();
		expect(await listBackups(cdbPath)).toHaveLength(1);
		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--show-password",
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			data: {
				entry: {
					user: string;
					password: string;
					group: string;
					comment: string;
				};
			};
		};
		expect(shown.data.entry.user).toBe("admin2");
		expect(shown.data.entry.password).toBe("new");
		expect(shown.data.entry.group).toBe("prod-edge");
		expect(shown.data.entry.comment).toBe("core router");
	});

	test("example 16 set a missing target errors without backup", async () => {
		const cdbPath = await copyCdbFixture("example-16-set-unknown");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"set",
			"203.0.113.1",
			"--user",
			"x",
			"--password",
			"y",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("cdb/not-found-target");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 17 set recognized overrides affect show provenance", async () => {
		const cdbPath = await copyCdbFixture("example-17-set-via");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"via=ssh",
			"validate=false",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { backupPath?: string };
		};
		expect(envelope.data.backupPath).toBeDefined();
		expect(await listBackups(cdbPath)).toHaveLength(1);
		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			meta: {
				target: {
					via: string;
					validate: boolean;
					sources?: Record<string, { kind: string }>;
				};
			};
		};
		expect(shown.meta.target.via).toBe("ssh");
		expect(shown.meta.target.validate).toBe(false);
		expect(shown.meta.target.sources?.["via"]?.kind).toBe("comment-kv");
	});

	test("example 18 set reserved key errors without backup", async () => {
		const cdbPath = await copyCdbFixture("example-18-reserved");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"user=hacker",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			error: { code: string; cause?: { reservedKeys?: string[] } };
		};
		expect(envelope.error.code).toBe("cdb/reserved-key");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 19 set unknown key warns and writes", async () => {
		const cdbPath = await copyCdbFixture("example-19-unknown-lenient");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"future=maybe",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			warnings: Array<{ code: string }>;
		};
		expect(envelope.warnings.some((w) => w.code === "cdb/unknown-option")).toBe(
			true,
		);
		expect(await listBackups(cdbPath)).toHaveLength(1);
		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { comment: string } };
		};
		expect(shown.data.entry.comment).toContain("future=maybe");
	});

	test("example 20 set unknown key strict rejects without backup", async () => {
		const cdbPath = await copyCdbFixture("example-20-unknown-strict");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"future=maybe",
			"--strict",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("cdb/unknown-option");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 74 set --strict deletes an unknown key but refuses adding one", async () => {
		const cdbPath = await copyCdbFixture("example-74-strict-delete-unknown");
		const seed = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"future=maybe",
			"note=keep",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(seed.exitCode).toBe(0);

		const comment = async (): Promise<string> => {
			const show = await runWithCapture([
				"devices",
				"show",
				"192.0.2.5",
				"--cdb-file",
				cdbPath,
				"--json",
			]);
			return (
				JSON.parse(show.stdout) as { data: { entry: { comment: string } } }
			).data.entry.comment;
		};

		for (const pass of ["present", "already absent"]) {
			const removed = await runWithCapture([
				"devices",
				"set",
				"192.0.2.5",
				"future=",
				"--strict",
				"--cdb-file",
				cdbPath,
				"--json",
			]);
			expect(removed.exitCode, pass).toBe(0);
			const envelope = JSON.parse(removed.stdout) as {
				ok: boolean;
				warnings?: { code: string }[];
			};
			expect(envelope.ok, pass).toBe(true);
			expect(
				(envelope.warnings ?? []).some((w) => w.code === "cdb/unknown-option"),
				pass,
			).toBe(false);
			expect(await comment(), pass).not.toContain("future");
			expect(await comment(), pass).toContain("note=keep");
		}

		const before = await readFile(cdbPath);
		const added = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"future=again",
			"--strict",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(added.exitCode).toBe(1);
		expect(
			(JSON.parse(added.stderr) as { error: { code: string } }).error.code,
		).toBe("cdb/unknown-option");
		expect(await readFile(cdbPath)).toEqual(before);
	});

	test("example 21 set quoted value with spaces round-trips as one token", async () => {
		const cdbPath = await copyCdbFixture("example-21-quoted");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			'source="rack 7 row B"',
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		expect(
			(JSON.parse(result.stdout) as { warnings: unknown[] }).warnings,
		).toEqual([]);
		expect(await listBackups(cdbPath)).toHaveLength(1);
		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { comment: string } };
		};
		expect(shown.data.entry.comment).toContain('source="rack 7 row B"');
		expect(shown.data.entry.comment).not.toContain('source="\\"rack');
	});

	test("example 22 remove deletes entry and writes backup", async () => {
		const cdbPath = await copyCdbFixture("example-22-remove");
		const result = await runWithCapture([
			"devices",
			"remove",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { backupPath?: string };
		};
		expect(envelope.data.backupPath).toBeDefined();
		expect(await listBackups(cdbPath)).toHaveLength(1);
		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(show.exitCode).toBe(1);
		const shown = JSON.parse(show.stderr) as { error: { code: string } };
		expect(shown.error.code).toBe("cdb/not-found-target");
	});

	test("example 23 remove unknown target errors without backup", async () => {
		const cdbPath = await copyCdbFixture("example-23-remove-unknown");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"remove",
			"203.0.113.99",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("cdb/not-found-target");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 24 CLI via overrides comment-kv provenance", async () => {
		const cdbPath = await copyCdbFixture("example-24-cli-override");
		await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"via=ssh",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const result = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--via",
			"rest-api",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			warnings: Array<{ code: string }>;
			meta: {
				target: { via: string; sources?: Record<string, { kind: string }> };
			};
		};
		expect(envelope.meta.target.via).toBe("rest-api");
		expect(envelope.meta.target.sources?.["via"]?.kind).toBe("cli");
		expect(
			envelope.warnings.some((w) => w.code === "cdb/override-applied"),
		).toBe(true);
	});

	test("example 25 env via loses to CLI via", async () => {
		const cdbPath = await copyCdbFixture("example-25-env-loses");
		await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"via=ssh",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const previousVia = Bun.env["CENTRS_VIA"];
		Bun.env["CENTRS_VIA"] = "native-api";
		try {
			const result = await runWithCapture([
				"devices",
				"show",
				"192.0.2.5",
				"--via",
				"rest-api",
				"--cdb-file",
				cdbPath,
				"--json",
			]);
			expect(result.exitCode).toBe(0);
			const envelope = JSON.parse(result.stdout) as {
				meta: {
					target: { via: string; sources?: Record<string, { kind: string }> };
				};
			};
			expect(envelope.meta.target.via).toBe("rest-api");
			expect(envelope.meta.target.sources?.["via"]?.kind).toBe("cli");
		} finally {
			if (previousVia === undefined) {
				delete Bun.env["CENTRS_VIA"];
			} else {
				Bun.env["CENTRS_VIA"] = previousVia;
			}
		}
	});

	test("example 26 group expansion preserves CDB record order", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--group",
			"prod-edge",
			"--cdb-file",
			openCdbPath,
			"--format",
			"json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: Array<{ target: string; cdbRecordIndex: number }>;
		};
		expect(envelope.data.map((entry) => entry.target)).toEqual([
			"192.0.2.5",
			"192.0.2.6",
		]);
		expect(envelope.data.map((entry) => entry.cdbRecordIndex)).toEqual([0, 1]);
	});

	test("example 28 positional plus group dedupe rule is record-index based", async () => {
		const result = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { entry: { target: string; cdbRecordIndex: number } };
			meta: { target: { cdbRecordIndex: number; source?: { kind: string } } };
		};
		expect(envelope.data.entry.target).toBe("192.0.2.5");
		expect(envelope.data.entry.cdbRecordIndex).toBe(0);
		expect(envelope.meta.target.cdbRecordIndex).toBe(0);
		expect(envelope.meta.target.source?.kind).toBe("cdb");
	});

	test("example 31 discovered group reports CDB provenance and MNDP metadata", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			openCdbPath,
			"--group",
			"discovered",
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			data: Array<{
				group: string;
				source?: string;
				sources?: Record<string, { kind: string }>;
			}>;
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data).toHaveLength(1);
		expect(envelope.data[0]?.group).toBe("discovered");
		expect(envelope.data[0]?.source).toBe("mndp");
		expect(envelope.data[0]?.sources?.["target"]?.kind).toBe("cdb");
		expect(envelope.data[0]?.sources?.["source"]?.kind).toBe("comment-kv");
	});

	test("example 32 resolves <router> by the identity= lookup key", async () => {
		const cdbPath = await writeFixture(
			"example-32-identity",
			buildLookupFixtureBytes(),
		);
		const result = await runWithCapture([
			"devices",
			"show",
			"edge1",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			data: { entry: { target: string } };
			meta: { target: { identity?: string } };
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data.entry.target).toBe("192.0.2.60");
		expect(envelope.meta.target.identity).toBe("edge1");
	});

	test("example 33 resolves by mac= lookup key, normalizing separators/case", async () => {
		const cdbPath = await writeFixture(
			"example-33-mac",
			buildLookupFixtureBytes(),
		);
		const result = await runWithCapture([
			"devices",
			"show",
			"aa-bb-cc-dd-ee-11",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { entry: { target: string } };
		};
		expect(envelope.data.entry.target).toBe("192.0.2.60");
	});

	test("example 34 resolves by the ip= lookup key", async () => {
		const cdbPath = await writeFixture(
			"example-34-ip",
			buildLookupFixtureBytes(),
		);
		const result = await runWithCapture([
			"devices",
			"show",
			"192.0.2.61",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { entry: { target: string; user: string } };
			meta: { target: { identity?: string } };
		};
		expect(envelope.data.entry.target).toBe("AA:BB:CC:DD:EE:22");
		expect(envelope.data.entry.user).toBe("l2");
		expect(envelope.meta.target.identity).toBe("edge2");
	});

	test("example 35 duplicated identity= is ambiguous; --match user= pins it", async () => {
		const cdbPath = await writeFixture(
			"example-35-dup-identity",
			buildDuplicateIdentityFixtureBytes(),
		);

		const ambiguous = await runWithCapture([
			"devices",
			"show",
			"dup",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(ambiguous.exitCode).toBe(1);
		const ambiguousEnvelope = JSON.parse(ambiguous.stderr) as {
			error: {
				code: string;
				context?: { matches?: Array<{ user: string }> };
			};
		};
		expect(ambiguousEnvelope.error.code).toBe("identity/ambiguous");
		expect(
			(ambiguousEnvelope.error.context?.matches ?? [])
				.map((entry) => entry.user)
				.sort(),
		).toEqual(["admin", "ops"]);

		const pinned = await runWithCapture([
			"devices",
			"show",
			"dup",
			"--match",
			"user=ops",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(pinned.exitCode).toBe(0);
		const pinnedEnvelope = JSON.parse(pinned.stdout) as {
			data: { entry: { target: string; user: string } };
		};
		expect(pinnedEnvelope.data.entry.target).toBe("10.0.0.2");
		expect(pinnedEnvelope.data.entry.user).toBe("ops");
	});

	test("example 36 same address under a different user coexists", async () => {
		const cdbPath = await copyCdbFixture("example-36-coexist");
		const added = await runWithCapture([
			"devices",
			"add",
			"192.0.2.5",
			"--user",
			"ops",
			"--password",
			"ops-pw",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(added.exitCode).toBe(0);
		const addedEnvelope = JSON.parse(added.stdout) as {
			data: { replaced: boolean };
		};
		expect(addedEnvelope.data.replaced).toBe(false);

		// The bare address now matches two records.
		const ambiguous = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(ambiguous.exitCode).toBe(1);
		const ambiguousEnvelope = JSON.parse(ambiguous.stderr) as {
			error: { code: string };
		};
		expect(ambiguousEnvelope.error.code).toBe("identity/ambiguous");

		const pinned = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--match",
			"user=ops",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(pinned.exitCode).toBe(0);
		const pinnedEnvelope = JSON.parse(pinned.stdout) as {
			data: { entry: { user: string } };
		};
		expect(pinnedEnvelope.data.entry.user).toBe("ops");
	});

	test("example 37 edit reports usage/not-implemented", async () => {
		const cdbPath = await copyCdbFixture("example-37-edit");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"edit",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("usage/not-implemented");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 38 set --profile-none writes the <none> sentinel", async () => {
		const cdbPath = await copyCdbFixture("example-38-profile");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--profile-none",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { profile: string } };
		};
		expect(shown.data.entry.profile).toBe("<none>");
	});

	test("example 39 add accepts bare k=v positionals; reserved keys rejected", async () => {
		const cdbPath = await copyCdbFixture("example-39-add-kv");
		const added = await runWithCapture([
			"devices",
			"add",
			"198.51.100.30",
			"--user",
			"admin",
			"--password",
			"p",
			"identity=spare",
			"via=ssh",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(added.exitCode).toBe(0);

		// The device is now resolvable by its identity= lookup key.
		const show = await runWithCapture([
			"devices",
			"show",
			"spare",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(show.exitCode).toBe(0);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { target: string; comment: string } };
		};
		expect(shown.data.entry.target).toBe("198.51.100.30");
		expect(shown.data.entry.comment).toContain("via=ssh");

		// A first-class field as a positional is refused.
		const reserved = await runWithCapture([
			"devices",
			"add",
			"198.51.100.31",
			"user=x",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(reserved.exitCode).toBe(1);
		const reservedEnvelope = JSON.parse(reserved.stderr) as {
			error: { code: string };
		};
		expect(reservedEnvelope.error.code).toBe("cdb/reserved-key");
	});

	test("example 40 an empty registry emits tip/no-devices", async () => {
		const cdbPath = await writeFixture(
			"example-40-tips",
			encodeOpenWinBoxCdb([]),
		);
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: unknown[];
			tips: Array<{ code: string; fix?: string }>;
		};
		expect(envelope.data).toEqual([]);
		const noDevices = envelope.tips.find((t) => t.code === "tip/no-devices");
		expect(noDevices).toBeDefined();
		expect(noDevices?.fix).toBeDefined();

		// Text mode renders the tip under a Tips: footer (lossless vs JSON).
		const text = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			cdbPath,
		]);
		expect(text.stdout).not.toContain("Tips:");
		expect(text.stderr).toContain("Tips:");
		expect(text.stderr).toContain("tip/no-devices");
	});

	test("example 41 print alias resolves to list (canonical operation)", async () => {
		const result = await runWithCapture([
			"devices",
			"print",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			data: unknown[];
			meta: { operation: { command?: string } };
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data).toHaveLength(5);
		// The alias resolves silently; the operation reports the canonical verb.
		expect(envelope.meta.operation.command).toBe("list");
	});

	test("example 41 get alias resolves to show", async () => {
		const result = await runWithCapture([
			"devices",
			"get",
			"192.0.2.5",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			data: { entry: { target: string } };
			meta: { operation: { command?: string } };
		};
		expect(envelope.data.entry.target).toBe("192.0.2.5");
		expect(envelope.meta.operation.command).toBe("show");
	});

	test("example 41 rm and delete aliases both resolve to remove", async () => {
		for (const alias of ["rm", "delete"] as const) {
			const cdbPath = await copyCdbFixture(`example-41-${alias}`);
			const result = await runWithCapture([
				"devices",
				alias,
				"192.0.2.5",
				"--cdb-file",
				cdbPath,
				"--json",
			]);
			expect(result.exitCode).toBe(0);
			const envelope = JSON.parse(result.stdout) as {
				data: { action: string; backupPath?: string };
				meta: { operation: { command?: string } };
			};
			expect(envelope.data.action).toBe("remove");
			expect(envelope.meta.operation.command).toBe("remove");
			expect(await listBackups(cdbPath)).toHaveLength(1);
			// The entry is gone afterward regardless of which alias was used.
			const show = await runWithCapture([
				"devices",
				"show",
				"192.0.2.5",
				"--cdb-file",
				cdbPath,
				"--json",
			]);
			expect(show.exitCode).toBe(1);
		}
	});

	test("example 41 an unknown verb still errors with input/invalid-command", async () => {
		const result = await runWithCapture([
			"devices",
			"bogus",
			"--cdb-file",
			openCdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			error: { code: string; summary?: string };
		};
		expect(envelope.error.code).toBe("input/invalid-command");
		expect(envelope.error.summary).toContain("print, get, rm, delete");
	});

	test("example 42 add --gps sets lat/lon/altitude; show returns a location block", async () => {
		const cdbPath = await copyCdbFixture("example-42-add-gps");
		const added = await runWithCapture([
			"devices",
			"add",
			"198.51.100.40",
			"--user",
			"admin",
			"--password",
			"p",
			"--gps",
			"37.7749,-122.4194,16",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(added.exitCode).toBe(0);

		const show = await runWithCapture([
			"devices",
			"show",
			"198.51.100.40",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(show.exitCode).toBe(0);
		const shown = JSON.parse(show.stdout) as {
			data: {
				entry: {
					location?: {
						lat: number;
						lon: number;
						altitude?: number;
						altitudeType?: string;
					};
				};
			};
		};
		expect(shown.data.entry.location).toEqual({
			lat: 37.7749,
			lon: -122.4194,
			altitude: 16,
			altitudeType: "MSL",
		});
	});

	test("example 43 discrete --lat/--lon round-trip the same way as --gps", async () => {
		const cdbPath = await copyCdbFixture("example-43-lat-lon");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--lat",
			"51.5072",
			"--lon",
			"-0.1276",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);

		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { location?: { lat: number; lon: number } } };
		};
		expect(shown.data.entry.location).toEqual({ lat: 51.5072, lon: -0.1276 });
	});

	test("example 44 --altitude alone defaults altitudeType to MSL in the envelope", async () => {
		const cdbPath = await copyCdbFixture("example-44-altitude-default");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.6",
			"--lat",
			"48.8566",
			"--lon",
			"2.3522",
			"--altitude",
			"35",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);

		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.6",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			data: {
				entry: {
					comment: string;
					location?: {
						lat: number;
						lon: number;
						altitude?: number;
						altitudeType?: string;
					};
				};
			};
		};
		// altitude-type was never written to the comment...
		expect(shown.data.entry.comment).not.toContain("altitude-type");
		// ...but the envelope still reports the metadata-only MSL default.
		expect(shown.data.entry.location).toEqual({
			lat: 48.8566,
			lon: 2.3522,
			altitude: 35,
			altitudeType: "MSL",
		});
	});

	test("example 45 setting lat without lon errors with input/incomplete-gps", async () => {
		const cdbPath = await copyCdbFixture("example-45-incomplete-gps");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"set",
			"198.51.100.1",
			"--lat",
			"10",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("input/incomplete-gps");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 46 an out-of-range --lat errors with input/invalid-coordinate", async () => {
		const cdbPath = await copyCdbFixture("example-46-invalid-coordinate");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--lat",
			"200",
			"--lon",
			"0",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("input/invalid-coordinate");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 47 an invalid --altitude-type errors with input/invalid-altitude", async () => {
		const cdbPath = await copyCdbFixture("example-47-invalid-altitude-type");
		const before = await readFile(cdbPath);
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--lat",
			"10",
			"--lon",
			"10",
			"--altitude-type",
			"wgs84",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as { error: { code: string } };
		expect(envelope.error.code).toBe("input/invalid-altitude");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 48 alias flags canonicalize to the stored key; no cdb/unknown-option", async () => {
		const cdbPath = await copyCdbFixture("example-48-alias-flags");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--latitude",
			"10",
			"--lng",
			"20",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout) as {
			warnings: Array<{ code: string }>;
		};
		expect(envelope.warnings.some((w) => w.code === "cdb/unknown-option")).toBe(
			false,
		);

		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		const shown = JSON.parse(show.stdout) as {
			data: {
				entry: { comment: string; location?: { lat: number; lon: number } };
			};
		};
		expect(shown.data.entry.comment).toContain("lat=10");
		expect(shown.data.entry.comment).toContain("lon=20");
		expect(shown.data.entry.location).toEqual({ lat: 10, lon: 20 });
	});

	test("example 49 list --where lat=<verbatim> matches the exact stored string", async () => {
		const cdbPath = await copyCdbFixture("example-49-where-lat");
		const set = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"lat=37.774900",
			"lon=-122.419400",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(set.exitCode).toBe(0);

		const exact = await runWithCapture([
			"devices",
			"list",
			"--where",
			"lat=37.774900",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(exact.exitCode).toBe(0);
		const exactEnvelope = JSON.parse(exact.stdout) as {
			data: Array<{ target: string }>;
		};
		expect(exactEnvelope.data.map((entry) => entry.target)).toEqual([
			"192.0.2.5",
		]);

		// A numerically-equal but reformatted value (dropped trailing zero) must
		// not match.
		const reformatted = await runWithCapture([
			"devices",
			"list",
			"--where",
			"lat=37.7749",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(reformatted.exitCode).toBe(0);
		const reformattedEnvelope = JSON.parse(reformatted.stdout) as {
			data: unknown[];
		};
		expect(reformattedEnvelope.data).toEqual([]);
	});

	test("example 50 list --near selects in-radius devices; far + geo-less are excluded", async () => {
		const cdbPath = await copyCdbFixture("example-50-near");
		// 192.0.2.5 in San Francisco, 192.0.2.6 in New York; the other three
		// records carry no GPS.
		const sf = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--gps",
			"37.7749,-122.4194",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(sf.exitCode).toBe(0);
		const ny = await runWithCapture([
			"devices",
			"set",
			"192.0.2.6",
			"--gps",
			"40.7128,-74.0060",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(ny.exitCode).toBe(0);

		const near = await runWithCapture([
			"devices",
			"list",
			"--near",
			"37.7749,-122.4194,50km",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(near.exitCode).toBe(0);
		const envelope = JSON.parse(near.stdout) as {
			data: Array<{ target: string }>;
		};
		expect(envelope.data.map((entry) => entry.target)).toEqual(["192.0.2.5"]);
	});

	test("example 51 list --bbox selects devices inside the lat-first box", async () => {
		const cdbPath = await copyCdbFixture("example-51-bbox");
		const sf = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--gps",
			"37.7749,-122.4194",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(sf.exitCode).toBe(0);

		const bbox = await runWithCapture([
			"devices",
			"list",
			"--bbox",
			"37.70,-122.52,37.83,-122.35",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(bbox.exitCode).toBe(0);
		const envelope = JSON.parse(bbox.stdout) as {
			data: Array<{ target: string }>;
		};
		expect(envelope.data.map((entry) => entry.target)).toEqual(["192.0.2.5"]);
	});

	test("example 52 --near is list-only; using it on set errors with input/invalid-command", async () => {
		const cdbPath = await copyCdbFixture("example-52-near-guard");
		const result = await runWithCapture([
			"devices",
			"set",
			"192.0.2.5",
			"--near",
			"37.7749,-122.4194,50km",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stdout || result.stderr) as {
			error: { code: string };
		};
		expect(envelope.error.code).toBe("input/invalid-command");
	});

	test("example 53 an unrelated set on a record with a lone lat does not fail", async () => {
		const cdbPath = await copyCdbFixture("example-53-pairing-gate");
		// A freeform --comment can carry a lone `lat` (no pairing check on the
		// comment escape hatch); a later unrelated update must not fail.
		const add = await runWithCapture([
			"devices",
			"add",
			"203.0.113.7",
			"--user",
			"u",
			"--password",
			"p",
			"--comment",
			"lat=37.7749",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(add.exitCode).toBe(0);

		const set = await runWithCapture([
			"devices",
			"set",
			"203.0.113.7",
			"timeout=5000",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(set.exitCode).toBe(0);

		// Touching lat/lon DOES re-enable the pairing check: setting only lon on a
		// record with no lat leaves an incomplete pair, which must fail.
		const badPair = await runWithCapture([
			"devices",
			"set",
			"192.0.2.6",
			"lon=-122.4194",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(badPair.exitCode).toBe(1);
		const envelope = JSON.parse(badPair.stdout || badPair.stderr) as {
			error: { code: string };
		};
		expect(envelope.error.code).toBe("input/incomplete-gps");
	});
});

describe("centrs devices init (#376)", () => {
	test("examples 54-55 init a repo-local CDB, add to it, re-run init", async () => {
		const cdbPath = join(tempDir, `init-${randomUUID()}`, "lab", "winbox.cdb");

		const init = await runWithCapture([
			"devices",
			"init",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(init.exitCode).toBe(0);
		expect(JSON.parse(init.stdout).data).toEqual({
			cdbFile: cdbPath,
			created: true,
			encrypted: false,
			recordCount: 0,
		});

		const add = await runWithCapture([
			"devices",
			"add",
			"192.0.2.1",
			"--user",
			"robot-reader",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(add.exitCode).toBe(0);

		const again = await runWithCapture([
			"devices",
			"init",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(again.exitCode).toBe(0);
		const envelope = JSON.parse(again.stdout) as {
			data: { created: boolean; recordCount: number };
			warnings: Array<{ code: string }>;
		};
		expect(envelope.data).toMatchObject({ created: false, recordCount: 1 });
		expect(envelope.warnings.map((w) => w.code)).toContain("cdb/file-exists");
	});

	test("example 60 show withholds the record password and reports passwordSet", async () => {
		const json = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			openCdbPath,
			"--explain",
			"--json",
		]);
		expect(json.exitCode).toBe(0);
		expect(json.stdout).not.toContain('"secret"');
		const envelope = JSON.parse(json.stdout) as {
			data: {
				entry: Record<string, unknown>;
				record: { fields: Array<{ tag: number; value: unknown }> };
			};
		};
		expect(envelope.data.entry["passwordSet"]).toBe(true);
		expect("password" in envelope.data.entry).toBe(false);
		expect(envelope.data.entry["savedPassword"]).toBe(true);
		expect(
			envelope.data.record.fields.find(
				(f) => f.tag === winBoxCdbFieldTag.password,
			)?.value,
		).toBe("<redacted>");

		const text = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			openCdbPath,
		]);
		expect(text.exitCode).toBe(0);
		expect(text.stdout).toContain("password:      (set, hidden)");
		expect(text.stdout).not.toContain("secret");
	});

	test("example 61 --show-password returns the password on show, add and set", async () => {
		const cdbPath = await copyCdbFixture("example-57-show-password");
		const show = await runWithCapture([
			"devices",
			"show",
			"192.0.2.5",
			"--cdb-file",
			cdbPath,
			"--show-password",
			"--json",
		]);
		expect(show.exitCode).toBe(0);
		const shown = JSON.parse(show.stdout) as {
			data: { entry: { password: string; passwordSet: boolean } };
		};
		expect(shown.data.entry.password).toBe("secret");
		expect(shown.data.entry.passwordSet).toBe(true);

		const add = await runWithCapture([
			"devices",
			"add",
			"198.51.100.57",
			"--user",
			"writer",
			"--password",
			"pw57",
			"--cdb-file",
			cdbPath,
			"--json",
		]);
		expect(add.exitCode).toBe(0);
		expect(add.stdout).not.toContain("pw57");
		const added = JSON.parse(add.stdout) as {
			data: { entry: Record<string, unknown> };
		};
		expect(added.data.entry["passwordSet"]).toBe(true);

		const set = await runWithCapture([
			"devices",
			"set",
			"198.51.100.57",
			"--group",
			"lab",
			"--cdb-file",
			cdbPath,
			"--show-password",
			"--json",
		]);
		expect(set.exitCode).toBe(0);
		const setEnvelope = JSON.parse(set.stdout) as {
			data: { entry: { password: string } };
		};
		expect(setEnvelope.data.entry.password).toBe("pw57");
	});

	test("example 62 --show-password is refused outside show/add/set", async () => {
		const result = await runWithCapture([
			"devices",
			"list",
			"--cdb-file",
			openCdbPath,
			"--show-password",
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderr) as {
			error: { code: string; context: { flag: string; subcommand: string } };
		};
		expect(envelope.error.code).toBe("input/invalid-command");
		expect(envelope.error.context).toEqual({
			subcommand: "list",
			flag: "--show-password",
		});
	});
});

describe("centrs devices encryption (#558)", () => {
	test("examples 56-57 encrypted init and lab-to-production conversion", async () => {
		const cdbFile = join(tempDir, `encryption-${randomUUID()}.cdb`);
		const run = (...args: string[]) =>
			runWithCapture(["devices", ...args, "--cdb-file", cdbFile, "--json"]);
		const initialized = await run(
			"init",
			"--encrypt",
			"--cdb-password",
			"fixture-secret",
		);
		expect(initialized.exitCode).toBe(0);
		expect(JSON.parse(initialized.stdout).data.created).toBe(true);
		expect((await run("list")).exitCode).toBe(1);
		expect(
			(await run("list", "--cdb-password", "fixture-secret")).exitCode,
		).toBe(0);
		await rm(cdbFile);
		expect((await run("init")).exitCode).toBe(0);
		expect((await run("add", "192.0.2.1", "--user", "reader")).exitCode).toBe(
			0,
		);
		const converted = await run("encrypt", "--cdb-password", "fixture-secret");
		expect(converted.exitCode).toBe(0);
		const result = JSON.parse(converted.stdout);
		expect(result.data).toMatchObject({
			encrypted: true,
			changed: true,
			recordCount: 1,
		});
		expect(result.warnings.map((w: { code: string }) => w.code)).toContain(
			"cdb/plaintext-backups",
		);
		expect(await Bun.file(result.data.backupPath).exists()).toBe(true);
		expect((await run("list")).exitCode).toBe(1);
		const listed = await run("list", "--cdb-password", "fixture-secret");
		expect(listed.exitCode).toBe(0);
		expect(JSON.parse(listed.stdout).data[0].target).toBe("192.0.2.1");
		expect((await run("encrypt", "--cdb-password", "wrong")).exitCode).toBe(1);
		const again = await run("encrypt", "--cdb-password", "fixture-secret");
		expect(JSON.parse(again.stdout).data.changed).toBe(false);
	});
	test("example 57 text reports conversion, backup, and verified unchanged", async () => {
		const cdbFile = join(tempDir, `encryption-text-${randomUUID()}.cdb`);
		await runWithCapture(["devices", "init", "--cdb-file", cdbFile]);
		await runWithCapture([
			"devices",
			"add",
			"192.0.2.1",
			"--user",
			"reader",
			"--cdb-file",
			cdbFile,
		]);
		const args = [
			"devices",
			"encrypt",
			"--cdb-file",
			cdbFile,
			"--cdb-password",
			"fixture-secret",
		];
		const converted = await runWithCapture(args);
		expect(converted.exitCode).toBe(0);
		expect(converted.stdout + converted.stderr).not.toContain("fixture-secret");
		expect(converted.stdout).toContain(`encrypted ${cdbFile}`);
		expect(converted.stdout).toContain("records:       1");
		const backupLine = converted.stdout
			.split("\n")
			.find((line) => line.startsWith("backup:        "));
		expect(backupLine).toBeDefined();
		expect(
			await Bun.file(
				backupLine?.slice("backup:        ".length) ?? "",
			).exists(),
		).toBe(true);
		expect(converted.stderr).toContain("warning [cdb/plaintext-backups]:");
		const verified = await runWithCapture(args);
		expect(verified.exitCode).toBe(0);
		expect(verified.stdout).toContain(
			`verified encrypted ${cdbFile} (unchanged)`,
		);
		expect(verified.stdout).toContain("records:       1");
		expect(verified.stdout).not.toContain("backup:        ");
		expect(verified.stdout + verified.stderr).not.toContain("fixture-secret");
		expect(verified.stderr).toContain("warning [cdb/plaintext-backups]:");
	});
	test.skipIf(process.platform === "win32")(
		"example 57 preserves a non-0600 POSIX mode on the CDB and backup",
		async () => {
			const cdbFile = join(tempDir, `encryption-mode-${randomUUID()}.cdb`);
			await runWithCapture(["devices", "init", "--cdb-file", cdbFile]);
			await chmod(cdbFile, 0o640);
			const converted = await runWithCapture([
				"devices",
				"encrypt",
				"--cdb-file",
				cdbFile,
				"--cdb-password",
				"fixture-secret",
				"--json",
			]);
			expect(converted.exitCode).toBe(0);
			const data = JSON.parse(converted.stdout).data;
			expect((await stat(cdbFile)).mode & 0o777).toBe(0o640);
			expect((await stat(data.backupPath)).mode & 0o777).toBe(0o640);
		},
	);
	test("example 58 refuses invalid encryption requests without mutation", async () => {
		const cdbFile = join(tempDir, `encryption-refused-${randomUUID()}.cdb`);
		const run = (...args: string[]) =>
			runWithCapture(["devices", ...args, "--cdb-file", cdbFile, "--json"]);
		for (const args of [
			["init", "--encrypt"],
			["encrypt"],
			["init", "--encrypt", "--cdb-password", ""],
		]) {
			expect((await run(...args)).exitCode).toBe(1);
			expect(await Bun.file(cdbFile).exists()).toBe(false);
		}
		expect((await run("init")).exitCode).toBe(0);
		const original = await readFile(cdbFile);
		expect(
			(await run("init", "--encrypt", "--cdb-password", "fixture-secret"))
				.exitCode,
		).toBe(1);
		expect(
			(await run("list", "--encrypt", "--cdb-password", "fixture-secret"))
				.exitCode,
		).toBe(1);
		expect(
			(await run("encrypt", "unexpected", "--cdb-password", "fixture-secret"))
				.exitCode,
		).toBe(1);
		// Record, selection, and provenance flags would be silently ignored by
		// file-level subcommands, so they are refused instead.
		for (const args of [
			["encrypt", "--user", "reader", "--cdb-password", "fixture-secret"],
			["encrypt", "--group", "lab", "--cdb-password", "fixture-secret"],
			["init", "--password", "x"],
			["init", "--via", "rest-api"],
			["init", "--no-backup"],
			["list", "--no-backup"],
		]) {
			const refused = await run(...args);
			expect(refused.exitCode).toBe(1);
			expect(JSON.parse(refused.stderr).error.code).toBe(
				"input/invalid-command",
			);
		}
		expect(await readFile(cdbFile)).toEqual(original);
		expect(
			(await readdir(dirname(cdbFile))).filter((name) =>
				name.startsWith(`${basename(cdbFile)}.bak.`),
			),
		).toEqual([]);
	});
	test("example 59 --no-backup converts without a plaintext snapshot", async () => {
		const cdbFile = join(tempDir, `encryption-no-backup-${randomUUID()}.cdb`);
		const backups = async () =>
			(await readdir(dirname(cdbFile))).filter((name) =>
				name.startsWith(`${basename(cdbFile)}.bak.`),
			);
		const run = (...args: string[]) =>
			runWithCapture(["devices", ...args, "--cdb-file", cdbFile, "--json"]);
		expect((await run("init")).exitCode).toBe(0);
		expect((await run("add", "192.0.2.1", "--user", "reader")).exitCode).toBe(
			0,
		);
		const before = await backups();
		expect(before).toHaveLength(1);
		const converted = await run(
			"encrypt",
			"--no-backup",
			"--cdb-password",
			"fixture-secret",
		);
		expect(converted.exitCode).toBe(0);
		const result = JSON.parse(converted.stdout);
		expect(result.data).toMatchObject({ changed: true, recordCount: 1 });
		expect(result.data.backupPath).toBeUndefined();
		expect(result.warnings.map((w: { code: string }) => w.code)).toContain(
			"cdb/plaintext-backups",
		);
		expect(await backups()).toEqual(before);
		const listed = await run("list", "--cdb-password", "fixture-secret");
		expect(JSON.parse(listed.stdout).data[0].target).toBe("192.0.2.1");
	});
});

// `--password-stdin` (#582): the record password arrives on fd 0, never argv.
// Subprocess tier on purpose — the in-process `runCli` capture cannot put real
// bytes on stdin. The stored value is read back from the CDB bytes directly so
// the assertion does not depend on how `devices show` renders a password.
describe("centrs devices --password-stdin (#582)", () => {
	async function storedEntry(cdbPath: string, target: string, user: string) {
		const file = parseWinBoxCdb(await readFile(cdbPath));
		if (file.mode !== "open") {
			throw new Error("expected an open CDB fixture");
		}
		return decodeWinBoxCdbEntries(file).find(
			(entry) => entry.target === target && entry.user === user,
		);
	}

	test("example 63 add --password-stdin stores the piped value minus one trailing newline", async () => {
		const cdbPath = await copyCdbFixture("example-63-add-password-stdin");
		const result = await runCliProcess({
			args: [
				"devices",
				"add",
				"192.0.2.77",
				"--user",
				"robot",
				"--password-stdin",
				"--cdb-file",
				cdbPath,
				"--json",
			],
			stdin: "piped pw\n",
		});
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdoutText).ok).toBe(true);
		const entry = await storedEntry(cdbPath, "192.0.2.77", "robot");
		expect(entry?.password).toBe("piped pw");
		expect(entry?.savedPassword).toBe(true);
	});

	test("example 64 set --password-stdin strips a trailing CRLF and leaves other fields", async () => {
		const cdbPath = await copyCdbFixture("example-64-set-password-stdin");
		const result = await runCliProcess({
			args: [
				"devices",
				"set",
				"192.0.2.5",
				"--password-stdin",
				"--cdb-file",
				cdbPath,
				"--json",
			],
			stdin: "rotated\r\n",
		});
		expect(result.exitCode).toBe(0);
		const entry = await storedEntry(cdbPath, "192.0.2.5", "admin");
		expect(entry?.password).toBe("rotated");
		expect(entry?.group).toBe("prod-edge");
		expect(entry?.comment).toBe("core router");
	});

	test("example 65 empty stdin is input/empty-stdin and writes nothing", async () => {
		const cdbPath = await copyCdbFixture("example-65-empty-password-stdin");
		const before = await readFile(cdbPath);
		for (const stdin of ["", "\n"]) {
			const result = await runCliProcess({
				args: [
					"devices",
					"set",
					"192.0.2.5",
					"--password-stdin",
					"--cdb-file",
					cdbPath,
					"--json",
				],
				stdin,
			});
			expect(result.exitCode).toBe(1);
			const envelope = JSON.parse(result.stderrText) as {
				error: { code: string };
			};
			expect(envelope.error.code).toBe("input/empty-stdin");
		}
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 67 non-UTF-8 or BOM-prefixed stdin is input/invalid-stdin and writes nothing", async () => {
		const cdbPath = await copyCdbFixture("example-67-invalid-password-stdin");
		const before = await readFile(cdbPath);
		for (const stdin of [
			Buffer.from([0x70, 0x77, 0xff, 0x0a]),
			Buffer.from([0xef, 0xbb, 0xbf, 0x70, 0x77, 0x0a]),
		]) {
			const result = await runCliProcess({
				args: [
					"devices",
					"set",
					"192.0.2.5",
					"--password-stdin",
					"--cdb-file",
					cdbPath,
					"--json",
				],
				stdin,
			});
			expect(result.exitCode).toBe(1);
			const envelope = JSON.parse(result.stderrText) as {
				error: { code: string };
			};
			expect(envelope.error.code).toBe("input/invalid-stdin");
		}
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
	});

	test("example 66 --password cannot consume --password-stdin as its value", async () => {
		const cdbPath = await copyCdbFixture("example-66-password-stdin-value");
		const before = await readFile(cdbPath);
		for (const sub of ["add", "set"]) {
			const result = await runCliProcess({
				args: [
					"devices",
					sub,
					"192.0.2.5",
					"--password",
					"--password-stdin",
					"--cdb-file",
					cdbPath,
					"--json",
				],
				stdin: "stdin-secret\n",
			});
			expect(result.exitCode).toBe(1);
			expect(JSON.parse(result.stderrText).error.code).toBe(
				"usage/conflicting-flags",
			);
			expect(result.stderrText).not.toContain("stdin-secret");
			expect(result.stdoutText).not.toContain("stdin-secret");
			expect(await readFile(cdbPath)).toEqual(before);
			expect(await listBackups(cdbPath)).toEqual([]);
		}
	});

	test("example 66 --password with --password-stdin is usage/conflicting-flags", async () => {
		const cdbPath = await copyCdbFixture("example-66-password-conflict");
		const before = await readFile(cdbPath);
		const result = await runCliProcess({
			args: [
				"devices",
				"set",
				"192.0.2.5",
				"--password",
				"argv-secret",
				"--password-stdin",
				"--cdb-file",
				cdbPath,
				"--json",
			],
			stdin: "stdin-secret\n",
		});
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderrText) as {
			error: { code: string };
		};
		expect(envelope.error.code).toBe("usage/conflicting-flags");
		expect(result.stderrText).not.toContain("argv-secret");
		expect(result.stderrText).not.toContain("stdin-secret");
		expect(await readFile(cdbPath)).toEqual(before);
	});
});

describe("centrs devices concurrent writers (#581)", () => {
	async function targetsIn(cdbPath: string, cdbPassword?: string) {
		const args = ["devices", "list", "--cdb-file", cdbPath, "--json"];
		if (cdbPassword) args.push("--cdb-password", cdbPassword);
		const listed = await runCliProcess({ args });
		expect(listed.exitCode).toBe(0);
		return (
			JSON.parse(listed.stdoutText).data as Array<{ target: string }>
		).map((entry) => entry.target);
	}

	for (const encrypted of [false, true]) {
		const label = encrypted ? "encrypted" : "open";
		test(`example 69 concurrent add from independent processes all land (${label})`, async () => {
			const cdbPath = await copyCdbFixture(`example-69-${label}`, {
				encrypted,
			});
			const before = await targetsIn(
				cdbPath,
				encrypted ? ENCRYPTED_PASSWORD : undefined,
			);
			const targets = ["198.51.100.1", "198.51.100.2", "198.51.100.3"];
			const results = await Promise.all(
				targets.map((target) =>
					runCliProcess({
						args: [
							"devices",
							"add",
							target,
							"--user",
							"racer",
							"--cdb-file",
							cdbPath,
							"--json",
							...(encrypted ? ["--cdb-password", ENCRYPTED_PASSWORD] : []),
						],
					}),
				),
			);
			for (const result of results) {
				expect(result.stderrText).toBe("");
				expect(result.exitCode).toBe(0);
			}
			const after = await targetsIn(
				cdbPath,
				encrypted ? ENCRYPTED_PASSWORD : undefined,
			);
			expect(after.sort()).toEqual([...before, ...targets].sort());
			expect(await Bun.file(`${cdbPath}.lock`).exists()).toBe(false);
			if (encrypted) {
				expect(parseWinBoxCdb(await readFile(cdbPath)).mode).toBe("encrypted");
			}
		}, 30_000);
	}

	test("example 70 a lock held by another host is cdb/locked and writes nothing", async () => {
		const cdbPath = await copyCdbFixture("example-70-locked");
		const lockFile = `${cdbPath}.lock`;
		await writeFile(
			lockFile,
			JSON.stringify({
				pid: 4242,
				hostname: "another-host.example",
				createdAt: "2026-11-05T00:00:00.000Z",
				token: "foreign",
			}),
		);
		const before = await readFile(cdbPath);
		const result = await runCliProcess({
			args: ["devices", "add", "198.51.100.9", "--cdb-file", cdbPath, "--json"],
		});
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderrText) as {
			error: {
				code: string;
				remediation: string;
				context: Record<string, unknown>;
			};
		};
		expect(envelope.error.code).toBe("cdb/locked");
		expect(envelope.error.context).toMatchObject({
			cdbFile: cdbPath,
			lockFile,
			holder: { pid: 4242, hostname: "another-host.example" },
		});
		expect(envelope.error.remediation).toContain(lockFile);
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await listBackups(cdbPath)).toEqual([]);
		expect(await Bun.file(lockFile).exists()).toBe(true);
	}, 30_000);

	// Recovery needs a pid scope; Windows has none, so its locks are kept (#703).
	test.skipIf(winBoxCdbLockPidScope() === undefined)(
		"example 71 a lock left by a dead process on this host is recovered",
		async () => {
			const cdbPath = await copyCdbFixture("example-71-dead-lock");
			const exited = Bun.spawn(["bun", "--version"], { stdout: "ignore" });
			await exited.exited;
			await writeFile(
				`${cdbPath}.lock`,
				JSON.stringify({
					format: 2,
					holder: {
						pid: exited.pid,
						hostname: hostname(),
						pidScope: winBoxCdbLockPidScope(),
						createdAt: "2026-11-05T00:00:00.000Z",
						token: "crashed",
					},
				}),
			);
			const result = await runCliProcess({
				args: [
					"devices",
					"add",
					"198.51.100.10",
					"--cdb-file",
					cdbPath,
					"--json",
				],
			});
			expect(result.exitCode).toBe(0);
			expect(await targetsIn(cdbPath)).toContain("198.51.100.10");
			expect(await Bun.file(`${cdbPath}.lock`).exists()).toBe(false);
		},
		30_000,
	);

	test("example 75 a lock from an older centrs on this host is cdb/locked, not broken", async () => {
		const cdbPath = await copyCdbFixture("example-75-unscoped-lock");
		const lockFile = `${cdbPath}.lock`;
		const exited = Bun.spawn(["bun", "--version"], { stdout: "ignore" });
		await exited.exited;
		// centrs 0.1.10 wrote no pidScope: its pid cannot be checked from here.
		const holder = JSON.stringify({
			pid: exited.pid,
			hostname: hostname(),
			createdAt: "2026-11-05T00:00:00.000Z",
			token: "older-centrs",
		});
		await writeFile(lockFile, holder);
		const before = await readFile(cdbPath);
		const result = await runCliProcess({
			args: [
				"devices",
				"add",
				"198.51.100.11",
				"--cdb-file",
				cdbPath,
				"--json",
			],
		});
		expect(result.exitCode).toBe(1);
		const envelope = JSON.parse(result.stderrText) as {
			error: { code: string; remediation: string };
		};
		expect(envelope.error.code).toBe("cdb/locked");
		expect(envelope.error.remediation).toContain(lockFile);
		expect(envelope.error.remediation).toContain("never removed automatically");
		expect(await readFile(cdbPath)).toEqual(before);
		expect(await readFile(lockFile, "utf8")).toBe(holder);
	}, 30_000);

	// Recovery needs a pid scope; Windows has none, so its locks are kept (#703).
	test.skipIf(winBoxCdbLockPidScope() === undefined)(
		"example 73 a crashed recovery process does not block concurrent writers",
		async () => {
			const cdbPath = await copyCdbFixture("example-73-crashed-recovery");
			const before = await targetsIn(cdbPath);
			const lockFile = `${cdbPath}.lock`;
			const guardFile = `${lockFile}.guard`;
			const breaker = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { Database } from "bun:sqlite";
const guard = new Database(process.argv[1]);
guard.run("BEGIN IMMEDIATE");
console.log("ready");
setInterval(() => {}, 1000);`,
					guardFile,
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			try {
				const reader = breaker.stdout.getReader();
				try {
					const ready = await reader.read();
					expect(new TextDecoder().decode(ready.value)).toContain("ready");
				} finally {
					reader.releaseLock();
				}
				await writeFile(
					lockFile,
					JSON.stringify({
						format: 2,
						holder: {
							pid: breaker.pid,
							hostname: hostname(),
							pidScope: winBoxCdbLockPidScope(),
							createdAt: new Date().toISOString(),
							token: "crashed-breaker",
						},
					}),
				);
			} finally {
				breaker.kill();
				await breaker.exited;
			}
			const targets = ["198.51.100.21", "198.51.100.22", "198.51.100.23"];
			const results = await Promise.all(
				targets.map((target) =>
					runCliProcess({
						args: [
							"devices",
							"add",
							target,
							"--user",
							"racer",
							"--cdb-file",
							cdbPath,
							"--json",
						],
					}),
				),
			);
			for (const result of results) {
				expect(result.stderrText).toBe("");
				expect(result.exitCode).toBe(0);
			}
			expect((await targetsIn(cdbPath)).sort()).toEqual(
				[...before, ...targets].sort(),
			);
			expect(await Bun.file(lockFile).exists()).toBe(false);
			expect(await Bun.file(guardFile).exists()).toBe(true);
		},
		30_000,
	);
});
