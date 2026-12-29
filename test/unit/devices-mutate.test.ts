import { describe, expect, test } from "bun:test";
import {
	chmod,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildWinBoxCdbEntryRecord,
	encodeOpenWinBoxCdb,
	encryptWinBoxCdb,
	type WinBoxCdbField,
	type WinBoxCdbRecord,
	winBoxCdbFieldTag,
} from "../../src/data/winbox-cdb.ts";
import {
	addDevice,
	initCdb,
	type LoadedCdb,
	listDevices,
	loadCdb,
	removeDevice,
	renderDevicesEnvelope,
	setDevice,
	showDevice,
} from "../../src/devices.ts";
import { CentrsError } from "../../src/errors.ts";
import { parseCommentKv } from "../../src/resolver/comment-kv.ts";
import { runCliCaptured } from "./cli-capture.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

// cspell:ignore neteng rawtail keepme

function rawTailField(): WinBoxCdbField {
	return {
		tag: 200,
		marker: 0x00,
		tcode: 0x7f,
		value: Uint8Array.from([0xca, 0xfe, 0xba, 0xbe]),
		rawTail: true,
	};
}

function adminRecord(comment = ""): WinBoxCdbRecord {
	return buildWinBoxCdbEntryRecord({
		rowId: 1,
		target: "192.0.2.5",
		user: "admin",
		password: "old",
		group: "prod-edge",
		comment,
		extraFields: [rawTailField()],
	});
}

// A record that stores a password but does NOT set the saved-password flag, and
// carries a romon-agent (a first-class known field). Exercises the edit path's
// flag/romon-agent preservation.
function unsavedPasswordRecord(): WinBoxCdbRecord {
	return buildWinBoxCdbEntryRecord({
		rowId: 1,
		target: "192.0.2.9",
		user: "admin",
		password: "stored-secret",
		romonAgent: "ether1",
		comment: "note",
		savedPassword: false,
	});
}

// A record with a deliberately minimal/non-canonical field layout,
// to prove edits preserve the on-disk field order instead of reshaping it to the
// canonical order.
function romonRecordWithLayout(): WinBoxCdbRecord {
	return buildWinBoxCdbEntryRecord({
		rowId: 1,
		target: "AA:BB:CC:DD:EE:FF",
		user: "svc",
		comment: "romon-note",
		fieldOrder: [
			winBoxCdbFieldTag.target,
			winBoxCdbFieldTag.comment,
			winBoxCdbFieldTag.user,
		],
	});
}

// A record whose on-disk layout has NO comment/commentMirror field — common for
// WinBox-authored entries with no Note. Exercises the set path appending the
// comment tag it writes so the kv-soup is not silently dropped.
function noCommentRecord(): WinBoxCdbRecord {
	return buildWinBoxCdbEntryRecord({
		rowId: 1,
		target: "192.0.2.7",
		user: "admin",
		password: "old",
		fieldOrder: [
			winBoxCdbFieldTag.target,
			winBoxCdbFieldTag.user,
			winBoxCdbFieldTag.password,
		],
	});
}

async function tempCdb(records: readonly WinBoxCdbRecord[]): Promise<{
	path: string;
	cleanup: () => Promise<void>;
}> {
	const dir = await mkdtemp(join(tmpdir(), "centrs-mutate-"));
	const path = join(dir, "winbox.cdb");
	await writeFile(path, encodeOpenWinBoxCdb(records));
	return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function reload(path: string): Promise<LoadedCdb> {
	return loadCdb({ cdbFile: path, env: {} });
}

async function catchError(fn: () => Promise<unknown>): Promise<CentrsError> {
	try {
		await fn();
	} catch (error) {
		if (error instanceof CentrsError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected a CentrsError to be thrown.");
}

describe("devices mutation", () => {
	test("adds a new entry and writes a backup", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const result = await addDevice({
				cdb,
				target: "198.51.100.10",
				user: "writer",
				password: "secret",
				group: "lab",
			});
			expect(result.ok).toBe(true);
			expect(result.data.action).toBe("add");
			expect(result.data.replaced).toBe(false);
			expect(result.data.backupPath).toBeDefined();

			const after = await reload(path);
			const shown = showDevice({ cdb: after, target: "198.51.100.10" });
			expect(shown.data.entry.user).toBe("writer");
			expect(shown.data.entry.group).toBe("lab");
		} finally {
			await cleanup();
		}
	});

	test("refuses to add the same (target, user) without force and does not mutate", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const before = await readdir(join(path, ".."));
			const error = await catchError(() =>
				addDevice({ cdb, target: "192.0.2.5", user: "admin", password: "y" }),
			);
			expect(error.code).toBe("cdb/already-exists");
			const after = await readdir(join(path, ".."));
			expect(after.sort()).toEqual(before.sort());
		} finally {
			await cleanup();
		}
	});

	test("addDevice rejects a blank target via the schema gate (cdb/invalid-record)", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const error = await catchError(() =>
				addDevice({ cdb, target: "   ", user: "writer", password: "x" }),
			);
			expect(error.code).toBe("cdb/invalid-record");
			expect(error.context).toMatchObject({ field: "target" });
		} finally {
			await cleanup();
		}
	});

	test("setDevice rejects a wrong-typed field via the schema gate", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const error = await catchError(() =>
				setDevice({ cdb, target: "192.0.2.5", user: 5 as never }),
			);
			expect(error.code).toBe("cdb/invalid-record");
		} finally {
			await cleanup();
		}
	});

	test("the same target under a different user is a new record, not a collision", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const result = await addDevice({
				cdb,
				target: "192.0.2.5",
				user: "ops",
				password: "ops-pw",
			});
			expect(result.ok).toBe(true);
			expect(result.data.replaced).toBe(false);

			const after = await reload(path);
			// Both records now share the target; the bare address is ambiguous and
			// --match user= pins each.
			expect(
				after.entries.filter((entry) => entry.target === "192.0.2.5"),
			).toHaveLength(2);
			const ambiguous = await catchError(async () =>
				showDevice({ cdb: after, target: "192.0.2.5" }),
			);
			expect(ambiguous.code).toBe("identity/ambiguous");
			const ops = showDevice({
				cdb: after,
				target: "192.0.2.5",
				match: "user=ops",
			});
			expect(ops.data.entry.user).toBe("ops");
		} finally {
			await cleanup();
		}
	});

	test("force-add replaces the same (target, user) and preserves unknown fields", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const result = await addDevice({
				cdb,
				target: "192.0.2.5",
				user: "admin",
				password: "new",
				force: true,
			});
			expect(result.data.replaced).toBe(true);
			expect(result.data.preservedUnknownTags).toContain(200);
			expect(result.warnings.some((w) => w.code === "cdb/unknown-field")).toBe(
				true,
			);

			const after = await reload(path);
			const raw = after.entries[0]?.record.fields.find((f) => f.rawTail);
			expect(raw?.tag).toBe(200);
		} finally {
			await cleanup();
		}
	});

	test("edits first-class fields while preserving unknown fields", async () => {
		const { path, cleanup } = await tempCdb([adminRecord("keepme")]);
		try {
			const cdb = await reload(path);
			const result = await setDevice({
				cdb,
				target: "192.0.2.5",
				user: "admin2",
				password: "rotated",
			});
			expect(result.data.action).toBe("set");
			expect(result.data.preservedUnknownTags).toContain(200);

			const after = await reload(path);
			const entry = showDevice({ cdb: after, target: "192.0.2.5" }).data.entry;
			expect(entry.user).toBe("admin2");
			expect(entry.group).toBe("prod-edge");
			expect(entry.comment).toBe("keepme");
		} finally {
			await cleanup();
		}
	});

	test("edit of a missing target errors with cdb/not-found-target", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const error = await catchError(() =>
				setDevice({ cdb, target: "203.0.113.1", user: "x" }),
			);
			expect(error.code).toBe("cdb/not-found-target");
		} finally {
			await cleanup();
		}
	});

	test("set writes comment-kv that parses back and preserves free-form text", async () => {
		const { path, cleanup } = await tempCdb([adminRecord("owned by neteng")]);
		try {
			const cdb = await reload(path);
			const result = await setDevice({
				cdb,
				target: "192.0.2.5",
				updates: [
					{ key: "via", value: "ssh" },
					{ key: "validate", value: "false" },
				],
			});
			expect(result.ok).toBe(true);

			const after = await reload(path);
			const entry = showDevice({ cdb: after, target: "192.0.2.5" }).data.entry;
			const kv = parseCommentKv(entry.comment);
			expect(kv.values.via).toBe("ssh");
			expect(kv.values.validate).toBe("false");
			expect(entry.comment).toContain("owned by neteng");
			expect(entry.commentMirror).toBe(entry.comment);
		} finally {
			await cleanup();
		}
	});

	test("set replaces an existing kv value rather than duplicating it", async () => {
		const { path, cleanup } = await tempCdb([
			adminRecord("via=rest-api site=x"),
		]);
		try {
			const cdb = await reload(path);
			await setDevice({
				cdb,
				target: "192.0.2.5",
				updates: [{ key: "via", value: "ssh" }],
			});
			const after = await reload(path);
			const entry = showDevice({ cdb: after, target: "192.0.2.5" }).data.entry;
			expect(entry.comment).toBe("via=ssh site=x");
		} finally {
			await cleanup();
		}
	});

	test("set on a record with no comment field round-trips the comment", async () => {
		const { path, cleanup } = await tempCdb([noCommentRecord()]);
		try {
			const cdb = await reload(path);
			const result = await setDevice({
				cdb,
				target: "192.0.2.7",
				updates: [{ key: "env", value: "prod" }],
			});
			expect(result.ok).toBe(true);

			const after = await reload(path);
			const entry = showDevice({ cdb: after, target: "192.0.2.7" }).data.entry;
			expect(entry.comment).toContain("env=prod");
			expect(entry.commentMirror).toBe(entry.comment);
		} finally {
			await cleanup();
		}
	});

	test("set rejects reserved first-class keys", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const error = await catchError(() =>
				setDevice({
					cdb,
					target: "192.0.2.5",
					updates: [{ key: "user", value: "hacker" }],
				}),
			);
			expect(error.code).toBe("cdb/reserved-key");
		} finally {
			await cleanup();
		}
	});

	test("set warns on unknown keys but still writes them", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const result = await setDevice({
				cdb,
				target: "192.0.2.5",
				updates: [{ key: "future", value: "maybe" }],
			});
			expect(result.warnings.some((w) => w.code === "cdb/unknown-option")).toBe(
				true,
			);
			const after = await reload(path);
			const entry = showDevice({ cdb: after, target: "192.0.2.5" }).data.entry;
			expect(entry.comment).toContain("future=maybe");
		} finally {
			await cleanup();
		}
	});

	test("set --strict rejects unknown keys without writing", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const error = await catchError(() =>
				setDevice({
					cdb,
					target: "192.0.2.5",
					updates: [{ key: "future", value: "maybe" }],
					strict: true,
				}),
			);
			expect(error.code).toBe("cdb/unknown-option");
		} finally {
			await cleanup();
		}
	});

	test("set --strict removes an unknown key and keeps the other tokens (#623)", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			await setDevice({
				cdb: await reload(path),
				target: "192.0.2.5",
				updates: [
					{ key: "future", value: "maybe" },
					{ key: "timeout", value: "30s" },
				],
			});
			const removed = await setDevice({
				cdb: await reload(path),
				target: "192.0.2.5",
				updates: [{ key: "future", value: null }],
				strict: true,
			});
			expect(
				removed.warnings.some((w) => w.code === "cdb/unknown-option"),
			).toBe(false);
			const comment = showDevice({
				cdb: await reload(path),
				target: "192.0.2.5",
			}).data.entry.comment;
			expect(comment).not.toContain("future");
			expect(comment).toContain("timeout=30s");

			// Already absent: still allowed, still no warning.
			const again = await setDevice({
				cdb: await reload(path),
				target: "192.0.2.5",
				updates: [{ key: "future", value: null }],
				strict: true,
			});
			expect(again.warnings.some((w) => w.code === "cdb/unknown-option")).toBe(
				false,
			);
			expect(
				showDevice({ cdb: await reload(path), target: "192.0.2.5" }).data.entry
					.comment,
			).toContain("timeout=30s");
		} finally {
			await cleanup();
		}
	});

	test("removes an entry and writes a backup", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const result = await removeDevice({ cdb, target: "192.0.2.5" });
			expect(result.data.action).toBe("remove");
			expect(result.data.backupPath).toBeDefined();

			const after = await reload(path);
			const error = await catchError(async () =>
				showDevice({ cdb: after, target: "192.0.2.5" }),
			);
			expect(error.code).toBe("cdb/not-found-target");
		} finally {
			await cleanup();
		}
	});

	test("remove of a missing target errors with cdb/not-found-target", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			const error = await catchError(() =>
				removeDevice({ cdb, target: "203.0.113.99" }),
			);
			expect(error.code).toBe("cdb/not-found-target");
		} finally {
			await cleanup();
		}
	});

	test("set comment-kv preserves the saved-password flag, password, and romon-agent", async () => {
		const { path, cleanup } = await tempCdb([unsavedPasswordRecord()]);
		try {
			const cdb = await reload(path);
			const before = showDevice({ cdb, target: "192.0.2.9" }).data.entry;
			expect(before.savedPassword).toBe(false);
			expect(before.romonAgent).toBe("ether1");

			await setDevice({
				cdb,
				target: "192.0.2.9",
				updates: [{ key: "via", value: "ssh" }],
			});
			const after = await reload(path);
			const entry = showDevice({
				cdb: after,
				target: "192.0.2.9",
				showPassword: true,
			}).data.entry;
			// A comment-kv-only set must not flip the saved-password flag or drop a
			// stored password / known field (romon-agent).
			expect(entry.savedPassword).toBe(false);
			expect(entry.password).toBe("stored-secret");
			expect(entry.romonAgent).toBe("ether1");
			expect(entry.comment).toContain("via=ssh");
		} finally {
			await cleanup();
		}
	});

	test("editing the password re-derives the saved-password flag", async () => {
		const { path, cleanup } = await tempCdb([unsavedPasswordRecord()]);
		try {
			const cdb = await reload(path);
			await setDevice({ cdb, target: "192.0.2.9", password: "fresh-secret" });
			const after = await reload(path);
			const entry = showDevice({
				cdb: after,
				target: "192.0.2.9",
				showPassword: true,
			}).data.entry;
			expect(entry.savedPassword).toBe(true);
			expect(entry.password).toBe("fresh-secret");
		} finally {
			await cleanup();
		}
	});

	test("a field set on a non-canonical record preserves its field layout", async () => {
		const { path, cleanup } = await tempCdb([romonRecordWithLayout()]);
		try {
			const cdb = await reload(path);
			const priorTags = (cdb.entries[0]?.record.fields ?? [])
				.filter((field) => field.rawTail !== true)
				.map((field) => field.tag);
			await setDevice({
				cdb,
				target: "AA:BB:CC:DD:EE:FF",
				user: "svc2",
			});
			const after = await reload(path);
			const afterTags = (after.entries[0]?.record.fields ?? [])
				.filter((field) => field.rawTail !== true)
				.map((field) => field.tag);
			// #11: the set must not reshape a record to the builder's
			// canonical layout.
			expect(afterTags).toEqual(priorTags);
			const entry = showDevice({
				cdb: after,
				target: "AA:BB:CC:DD:EE:FF",
			}).data.entry;
			expect(entry.user).toBe("svc2");
			expect(entry.comment).toBe("romon-note");
		} finally {
			await cleanup();
		}
	});

	test("round-trips add/set/remove through an encrypted CDB", async () => {
		const dir = await mkdtemp(join(tmpdir(), "centrs-mutate-enc-"));
		const path = join(dir, "winbox.cdb");
		try {
			const open = encodeOpenWinBoxCdb([adminRecord()]);
			await writeFile(path, encryptWinBoxCdb(open, "centrs-test"));
			let cdb = await loadCdb({
				cdbFile: path,
				cdbPassword: "centrs-test",
				env: {},
			});
			expect(cdb.encrypted).toBe(true);

			const addResult = await addDevice({
				cdb,
				target: "198.51.100.20",
				user: "u",
				password: "p",
			});
			expect(addResult.ok).toBe(true);

			cdb = await loadCdb({
				cdbFile: path,
				cdbPassword: "centrs-test",
				env: {},
			});
			expect(cdb.encrypted).toBe(true);
			expect(
				cdb.entries.some((entry) => entry.target === "198.51.100.20"),
			).toBe(true);

			const setResult = await setDevice({
				cdb,
				target: "192.0.2.5",
				user: "rotated",
			});
			expect(setResult.ok).toBe(true);

			cdb = await loadCdb({
				cdbFile: path,
				cdbPassword: "centrs-test",
				env: {},
			});
			expect(showDevice({ cdb, target: "192.0.2.5" }).data.entry.user).toBe(
				"rotated",
			);

			const removeResult = await removeDevice({
				cdb,
				target: "192.0.2.5",
			});
			expect(removeResult.ok).toBe(true);

			cdb = await loadCdb({
				cdbFile: path,
				cdbPassword: "centrs-test",
				env: {},
			});
			expect(cdb.entries.some((entry) => entry.target === "192.0.2.5")).toBe(
				false,
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

// The row number WinBox keeps in every record (#734): centrs must not reuse one
// for a new record, nor change one on an edit.
describe("CDB row ids", () => {
	const rowIds = (cdb: { entries: readonly { rowId: number }[] }) =>
		cdb.entries.map((entry) => entry.rowId);

	test("add takes an unused row id, and set and add --force keep theirs", async () => {
		const { path, cleanup } = await tempCdb([
			buildWinBoxCdbEntryRecord({ rowId: 7, target: "192.0.2.1", user: "a" }),
			buildWinBoxCdbEntryRecord({ rowId: 3, target: "192.0.2.2", user: "b" }),
		]);
		try {
			await addDevice({ cdb: await reload(path), target: "192.0.2.3" });
			expect(rowIds(await reload(path))).toEqual([7, 3, 1]);
			await setDevice({
				cdb: await reload(path),
				target: "192.0.2.2",
				group: "lab",
			});
			await addDevice({
				cdb: await reload(path),
				target: "192.0.2.1",
				user: "a",
				force: true,
			});
			expect(rowIds(await reload(path))).toEqual([7, 3, 1]);
		} finally {
			await cleanup();
		}
	});

	test("reads and extends a CDB with more than 255 rows", async () => {
		const { path, cleanup } = await tempCdb(
			Array.from({ length: 256 }, (_, index) =>
				buildWinBoxCdbEntryRecord({
					rowId: index + 1,
					target: `host${index + 1}.example.net`,
				}),
			),
		);
		try {
			await addDevice({ cdb: await reload(path), target: "192.0.2.3" });
			const cdb = await reload(path);
			expect(cdb.entries).toHaveLength(257);
			expect(cdb.entries.at(-1)).toMatchObject({
				rowId: 257,
				target: "192.0.2.3",
			});
		} finally {
			await cleanup();
		}
	});

	test("a file WinBox renumbered resolves by address and user, not row id", async () => {
		const cdb = await loadCdb({
			cdbFile: fileURLToPath(
				new URL(
					"../fixtures/winbox-cdb/encrypted-saved-by-winbox-4.5-test-one.cdb",
					import.meta.url,
				),
			),
			cdbPassword: "test-one",
			env: HERMETIC_ENV,
		});
		expect(rowIds(cdb)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		const shown = showDevice({
			cdb,
			target: "192.0.2.10",
			match: "user=second",
		});
		expect(shown.data.entry.comment).toBe("same address, second user");
		expect(Object.keys(shown.data.entry)).not.toContain("recordType");
	});
});

function dupTargetRecords(): readonly WinBoxCdbRecord[] {
	return [
		buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "2001:db8::5",
			user: "admin-ip",
			password: "secret",
			group: "prod",
		}),
		buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "2001:db8::5",
			user: "ops-ip",
			password: "ops-pw",
			group: "lab",
		}),
	];
}

describe("showDevice --match disambiguation", () => {
	test("duplicate targets without --match are identity/ambiguous", async () => {
		const { path, cleanup } = await tempCdb(dupTargetRecords());
		try {
			const cdb = await reload(path);
			const error = await catchError(async () =>
				showDevice({ cdb, target: "2001:db8::5" }),
			);
			expect(error.code).toBe("identity/ambiguous");
			const matches = (error.context?.["matches"] ?? []) as Array<{
				cdbRecordIndex: number;
				target: string;
				user: string;
			}>;
			expect(matches).toEqual([
				{ cdbRecordIndex: 0, target: "2001:db8::5", user: "admin-ip" },
				{ cdbRecordIndex: 1, target: "2001:db8::5", user: "ops-ip" },
			]);
		} finally {
			await cleanup();
		}
	});

	test("--match selects the entry with the named user", async () => {
		const { path, cleanup } = await tempCdb(dupTargetRecords());
		try {
			const cdb = await reload(path);
			const result = showDevice({
				cdb,
				target: "2001:db8::5",
				match: "user=ops-ip",
			});
			expect(result.ok).toBe(true);
			expect(result.data.entry.user).toBe("ops-ip");
			expect(result.meta.target.resolvedTarget).toBe("2001:db8::5");

			const admin = showDevice({
				cdb,
				target: "2001:db8::5",
				match: "user=admin-ip",
			});
			expect(admin.data.entry.user).toBe("admin-ip");
		} finally {
			await cleanup();
		}
	});

	test("--match with a bare token or a record type errors with input/invalid-match", async () => {
		const { path, cleanup } = await tempCdb(dupTargetRecords());
		try {
			const cdb = await reload(path);
			for (const match of ["bogus", "ipAdmin", "macTarget"]) {
				const error = await catchError(async () =>
					showDevice({ cdb, target: "2001:db8::5", match }),
				);
				expect(error.code).toBe("input/invalid-match");
				expect(error.remediation).toContain("--match user=<name>");
			}
		} finally {
			await cleanup();
		}
	});

	test("a record type is input/invalid-match for an unsaved target too", async () => {
		const { path, cleanup } = await tempCdb(dupTargetRecords());
		try {
			const cdb = await reload(path);
			const args = { cdb, target: "192.0.2.99", match: "ipAdmin" };
			for (const run of [
				async () => showDevice(args),
				async () => removeDevice(args),
				async () => setDevice({ ...args, group: "lab" }),
			]) {
				const error = await catchError(run);
				expect(error.code).toBe("input/invalid-match");
				expect(error.remediation).toContain("no longer accepted");
			}
		} finally {
			await cleanup();
		}
	});

	test("set --user refuses a user the target is already saved under", async () => {
		const { path, cleanup } = await tempCdb(dupTargetRecords());
		try {
			const before = await readFile(path);
			const cdb = await reload(path);
			const match = "user=admin-ip";
			const error = await catchError(() =>
				setDevice({ cdb, target: "2001:db8::5", match, user: "ops-ip" }),
			);
			expect(error.code).toBe("cdb/already-exists");
			expect(error.context).toMatchObject({
				user: "ops-ip",
				cdbRecordIndex: 1,
			});
			expect(await readFile(path)).toEqual(before);

			// Its own user, and a free one, are still fine.
			await setDevice({ cdb, target: "2001:db8::5", match, user: "admin-ip" });
			await setDevice({
				cdb: await reload(path),
				target: "2001:db8::5",
				match,
				user: "third",
			});
			const users = (await reload(path)).entries.map((entry) => entry.user);
			expect(users).toEqual(["third", "ops-ip"]);
		} finally {
			await cleanup();
		}
	});

	test("records with the same target and user are not sent back to --match", async () => {
		const twin = { target: "192.0.2.7", user: "admin" };
		const { path, cleanup } = await tempCdb([
			buildWinBoxCdbEntryRecord({ rowId: 1, ...twin }),
			buildWinBoxCdbEntryRecord({ rowId: 2, ...twin }),
		]);
		try {
			const cdb = await reload(path);
			for (const run of [
				() => removeDevice({ cdb, target: twin.target, match: "user=admin" }),
				() => addDevice({ cdb, ...twin, force: true }),
			]) {
				const error = await catchError(run);
				expect(error.code).toBe("identity/ambiguous");
				expect(error.remediation).toContain("in WinBox");
			}

			// Moving a third record onto that pair cannot suggest --match either.
			await addDevice({ cdb, target: twin.target, user: "other" });
			const error = await catchError(async () =>
				setDevice({
					cdb: await reload(path),
					target: twin.target,
					match: "user=other",
					user: twin.user,
				}),
			);
			expect(error.code).toBe("cdb/already-exists");
			expect(error.remediation).toContain("in WinBox");
		} finally {
			await cleanup();
		}
	});

	test("--match for an absent user errors with identity/no-match", async () => {
		const { path, cleanup } = await tempCdb(dupTargetRecords());
		try {
			const cdb = await reload(path);
			const error = await catchError(async () =>
				showDevice({ cdb, target: "2001:db8::5", match: "user=nobody" }),
			);
			expect(error.code).toBe("identity/no-match");
		} finally {
			await cleanup();
		}
	});
});

// Two records resolvable by their comment lookup keys: A carries identity=/mac=
// where the MAC is not its target; B carries identity=/ip= and a MAC target.
function lookupKeyRecords(): WinBoxCdbRecord[] {
	return [
		buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "192.0.2.50",
			user: "admin",
			password: "secret",
			comment: "edge site identity=edge1 mac=AA:BB:CC:DD:EE:11",
		}),
		buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "AA:BB:CC:DD:EE:22",
			user: "l2",
			comment: "identity=edge2 ip=192.0.2.51",
		}),
	];
}

describe("showDevice lookup-key resolution", () => {
	test("resolves <router> by the identity= lookup key", async () => {
		const { path, cleanup } = await tempCdb(lookupKeyRecords());
		try {
			const cdb = await reload(path);
			const result = showDevice({ cdb, target: "edge1" });
			expect(result.ok).toBe(true);
			expect(result.data.entry.target).toBe("192.0.2.50");
			expect(result.meta.target.identity).toBe("edge1");
		} finally {
			await cleanup();
		}
	});

	test("resolves by mac= lookup key, normalizing separators and case", async () => {
		const { path, cleanup } = await tempCdb(lookupKeyRecords());
		try {
			const cdb = await reload(path);
			const result = showDevice({ cdb, target: "aa-bb-cc-dd-ee-11" });
			expect(result.data.entry.target).toBe("192.0.2.50");
		} finally {
			await cleanup();
		}
	});

	test("resolves by ip= lookup key", async () => {
		const { path, cleanup } = await tempCdb(lookupKeyRecords());
		try {
			const cdb = await reload(path);
			const result = showDevice({ cdb, target: "192.0.2.51" });
			expect(result.data.entry.target).toBe("AA:BB:CC:DD:EE:22");
			expect(result.meta.target.identity).toBe("edge2");
		} finally {
			await cleanup();
		}
	});

	test("matches a MAC target regardless of separator/case", async () => {
		const { path, cleanup } = await tempCdb(lookupKeyRecords());
		try {
			const cdb = await reload(path);
			const result = showDevice({ cdb, target: "aa:bb:cc:dd:ee:22" });
			expect(result.data.entry.user).toBe("l2");
		} finally {
			await cleanup();
		}
	});
});

describe("listDevices lookup-key projection (#378)", () => {
	test("rows carry identity=/mac=/ip= with comment-kv provenance", async () => {
		const { path, cleanup } = await tempCdb([
			...lookupKeyRecords(),
			adminRecord(),
		]);
		try {
			const cdb = await reload(path);
			const [a, b, plain] = listDevices({ cdb }).data;
			expect(a).toMatchObject({
				target: "192.0.2.50",
				identity: "edge1",
				mac: "AA:BB:CC:DD:EE:11",
			});
			expect(a?.ip).toBeUndefined();
			expect(a?.sources?.["identity"]).toEqual({
				kind: "comment-kv",
				key: "record:0:identity",
			});
			expect(b).toMatchObject({
				target: "AA:BB:CC:DD:EE:22",
				identity: "edge2",
				ip: "192.0.2.51",
			});
			expect(b?.mac).toBeUndefined();
			for (const key of ["identity", "mac", "ip"] as const) {
				expect(plain?.[key]).toBeUndefined();
				expect(plain?.sources?.[key]).toBeUndefined();
			}
		} finally {
			await cleanup();
		}
	});

	test("omits a whitespace-only lookup key, which cannot resolve", async () => {
		const { path, cleanup } = await tempCdb([
			adminRecord('identity=" " mac=AA:BB:CC:DD:EE:33'),
		]);
		try {
			const cdb = await reload(path);
			const [row] = listDevices({ cdb }).data;
			expect(row?.identity).toBeUndefined();
			expect(row?.sources?.["identity"]).toBeUndefined();
			expect(row?.mac).toBe("AA:BB:CC:DD:EE:33");
			expect(() => showDevice({ cdb, target: " " })).toThrow();
		} finally {
			await cleanup();
		}
	});

	test("text list shows the identity column", async () => {
		const { path, cleanup } = await tempCdb(lookupKeyRecords());
		try {
			const cdb = await reload(path);
			const [header, first] = renderDevicesEnvelope(
				listDevices({ cdb }),
				"text",
			).split("\n");
			expect(header).toBe("INDEX\tTARGET\tIDENTITY\tUSER\tGROUP");
			expect(first?.split("\t").slice(0, 3)).toEqual([
				"0",
				"192.0.2.50",
				"edge1",
			]);
		} finally {
			await cleanup();
		}
	});
});

// Two distinct hosts sharing the same identity= handle — the deliberately
// non-unique identity case from the constitution. Resolving the bare handle is
// ambiguous; --match user=/target= pins the choice.
function duplicateIdentityRecords(): WinBoxCdbRecord[] {
	return [
		buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "10.0.0.1",
			user: "admin",
			password: "a",
			comment: "identity=dup",
		}),
		buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "10.0.0.2",
			user: "ops",
			password: "b",
			comment: "identity=dup",
		}),
	];
}

describe("showDevice duplicate identity= disambiguation", () => {
	test("a duplicated identity= is identity/ambiguous with user in the match list", async () => {
		const { path, cleanup } = await tempCdb(duplicateIdentityRecords());
		try {
			const cdb = await reload(path);
			const error = await catchError(async () =>
				showDevice({ cdb, target: "dup" }),
			);
			expect(error.code).toBe("identity/ambiguous");
			const matches = (error.context?.["matches"] ?? []) as Array<{
				user: string;
			}>;
			expect(matches.map((entry) => entry.user).sort()).toEqual([
				"admin",
				"ops",
			]);
		} finally {
			await cleanup();
		}
	});

	test("--match user= selects among a duplicated identity=", async () => {
		const { path, cleanup } = await tempCdb(duplicateIdentityRecords());
		try {
			const cdb = await reload(path);
			const result = showDevice({ cdb, target: "dup", match: "user=ops" });
			expect(result.data.entry.target).toBe("10.0.0.2");
			expect(result.data.entry.user).toBe("ops");
		} finally {
			await cleanup();
		}
	});

	test("--match target= selects among a duplicated identity=", async () => {
		const { path, cleanup } = await tempCdb(duplicateIdentityRecords());
		try {
			const cdb = await reload(path);
			const result = showDevice({
				cdb,
				target: "dup",
				match: "target=10.0.0.1",
			});
			expect(result.data.entry.user).toBe("admin");
		} finally {
			await cleanup();
		}
	});

	test("an unsupported --match key errors with input/invalid-match", async () => {
		const { path, cleanup } = await tempCdb(duplicateIdentityRecords());
		try {
			const cdb = await reload(path);
			const error = await catchError(async () =>
				showDevice({ cdb, target: "dup", match: "group=x" }),
			);
			expect(error.code).toBe("input/invalid-match");
		} finally {
			await cleanup();
		}
	});
});

describe("devices tips", () => {
	test("list on an empty registry emits tip/no-devices", async () => {
		const { path, cleanup } = await tempCdb([]);
		try {
			const cdb = await reload(path);
			const result = listDevices({ cdb });
			expect(result.tips.map((t) => t.code)).toContain("tip/no-devices");
			expect(result.tips[0]?.fix).toBeDefined();
		} finally {
			await cleanup();
		}
	});

	test("list on a populated registry emits no tips", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			expect(listDevices({ cdb }).tips).toEqual([]);
		} finally {
			await cleanup();
		}
	});

	test("show emits tip/credentials-missing for a passwordless record", async () => {
		const { path, cleanup } = await tempCdb([
			buildWinBoxCdbEntryRecord({
				rowId: 1,
				target: "AA:BB:CC:DD:EE:01",
				user: "mac-only",
				savedPassword: false,
			}),
		]);
		try {
			const cdb = await reload(path);
			const result = showDevice({ cdb, target: "AA:BB:CC:DD:EE:01" });
			expect(result.tips.map((t) => t.code)).toContain(
				"tip/credentials-missing",
			);
		} finally {
			await cleanup();
		}
	});

	test("a __default__ record suppresses the credentials-missing tip", async () => {
		const { path, cleanup } = await tempCdb([
			buildWinBoxCdbEntryRecord({
				rowId: 1,
				target: "__default__",
				user: "fallback",
				password: "fallback-pw",
			}),
			buildWinBoxCdbEntryRecord({
				rowId: 1,
				target: "AA:BB:CC:DD:EE:02",
				user: "mac-only",
				savedPassword: false,
			}),
		]);
		try {
			const cdb = await reload(path);
			const result = showDevice({ cdb, target: "AA:BB:CC:DD:EE:02" });
			expect(result.tips).toEqual([]);
		} finally {
			await cleanup();
		}
	});

	test("show emits no tip when the record stores a password", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const cdb = await reload(path);
			expect(showDevice({ cdb, target: "192.0.2.5" }).tips).toEqual([]);
		} finally {
			await cleanup();
		}
	});
});

// Windows has no POSIX mode bits: `chmod` only toggles write permission and
// `stat` reports 0o666/0o444 (Node `fs.chmod` docs), so mode assertions and a
// read-only-directory fixture only mean something elsewhere.
const posixModes = process.platform !== "win32";

// #376: an explicit, non-clobbering way to start a repo-local CDB.
describe("devices init", () => {
	async function tempDir(): Promise<{
		dir: string;
		cleanup: () => Promise<void>;
	}> {
		const dir = await mkdtemp(join(tmpdir(), "centrs-init-"));
		return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
	}

	test("creates an empty 0600 CDB, making parent directories", async () => {
		const { dir, cleanup } = await tempDir();
		try {
			const cdbFile = join(dir, "workspace", "nested", "winbox.cdb");
			const result = await initCdb({ cdbFile, env: {} });
			expect(result.ok).toBe(true);
			expect(result.data).toEqual({
				cdbFile,
				created: true,
				encrypted: false,
				recordCount: 0,
			});
			expect(result.meta.operation?.command).toBe("init");
			if (posixModes) {
				expect((await stat(cdbFile)).mode & 0o777).toBe(0o600);
			}
			expect((await loadCdb({ cdbFile, env: {} })).entries).toEqual([]);
		} finally {
			await cleanup();
		}
	});

	test("the CDB and its backup stay 0600 after a mutation rewrites it", async () => {
		const { dir, cleanup } = await tempDir();
		try {
			const cdbFile = join(dir, "winbox.cdb");
			await initCdb({ cdbFile, env: {} });
			await addDevice({
				cdb: await reload(cdbFile),
				target: "192.0.2.1",
				user: "robot-reader",
			});
			expect((await reload(cdbFile)).entries).toHaveLength(1);
			const backups = (await readdir(dir)).filter((f) => f.includes(".bak."));
			expect(backups).toHaveLength(1);
			if (posixModes) {
				expect((await stat(cdbFile)).mode & 0o777).toBe(0o600);
				for (const backup of backups) {
					expect((await stat(join(dir, backup))).mode & 0o777).toBe(0o600);
				}
			}
		} finally {
			await cleanup();
		}
	});

	test("concurrent inits: one creates, the rest read a complete CDB", async () => {
		const { dir, cleanup } = await tempDir();
		try {
			const cdbFile = join(dir, "winbox.cdb");
			const results = await Promise.all(
				Array.from({ length: 8 }, () => initCdb({ cdbFile, env: {} })),
			);
			expect(results.filter((r) => r.data.created)).toHaveLength(1);
			expect(results.every((r) => r.ok)).toBe(true);
			expect(await readdir(dir)).toEqual(["winbox.cdb"]);
		} finally {
			await cleanup();
		}
	});

	test("never clobbers: an existing CDB is reported, not rewritten", async () => {
		const { path, cleanup } = await tempCdb([adminRecord()]);
		try {
			const before = await Bun.file(path).bytes();
			const result = await initCdb({ cdbFile: path, env: {} });
			expect(result.ok).toBe(true);
			expect(result.data.created).toBe(false);
			expect(result.data.recordCount).toBe(1);
			expect(result.warnings.map((w) => w.code)).toContain("cdb/file-exists");
			expect(await Bun.file(path).bytes()).toEqual(before);
		} finally {
			await cleanup();
		}
	});

	test("an existing non-CDB file fails to load and is left alone", async () => {
		const { dir, cleanup } = await tempDir();
		try {
			const cdbFile = join(dir, "notes.cdb");
			await writeFile(cdbFile, "not a cdb");
			const error = await catchError(() => initCdb({ cdbFile, env: {} }));
			expect(error.code).toBe("cdb/parse-failed");
			expect(await Bun.file(cdbFile).text()).toBe("not a cdb");
		} finally {
			await cleanup();
		}
	});

	// A file as a path component fails with ENOTDIR even for a privileged
	// runner, which a 0500 directory would not stop.
	test("a path through a regular file is cdb/create-failed, leaving no temp file", async () => {
		const { dir, cleanup } = await tempDir();
		try {
			await writeFile(join(dir, "not-a-dir"), "");
			const error = await catchError(() =>
				initCdb({ cdbFile: join(dir, "not-a-dir", "winbox.cdb"), env: {} }),
			);
			expect(error.code).toBe("cdb/create-failed");
			expect(await readdir(dir)).toEqual(["not-a-dir"]);
		} finally {
			await cleanup();
		}
	});

	test.skipIf(!posixModes)(
		"an existing CDB in a read-only directory is still file-exists",
		async () => {
			const { path, cleanup } = await tempCdb([adminRecord()]);
			const dir = dirname(path);
			try {
				await chmod(dir, 0o500);
				const result = await initCdb({ cdbFile: path, env: {} });
				expect(result.data).toMatchObject({ created: false, recordCount: 1 });
				expect(result.warnings.map((w) => w.code)).toContain("cdb/file-exists");
			} finally {
				await chmod(dir, 0o700);
				await cleanup();
			}
		},
	);

	test("a missing explicit CDB still errors, and names `devices init`", async () => {
		const { dir, cleanup } = await tempDir();
		try {
			const cdbFile = join(dir, "missing.cdb");
			const error = await catchError(() => loadCdb({ cdbFile, env: {} }));
			expect(error.code).toBe("cdb/not-found");
			expect(error.remediation).toContain(
				`centrs devices init --cdb-file ${cdbFile}`,
			);
			expect(await Bun.file(cdbFile).exists()).toBe(false);
		} finally {
			await cleanup();
		}
	});
});

describe("devices set key= removes the token (#590)", () => {
	test("core: value:null removes the token and preserves the rest byte-for-byte", async () => {
		const { path, cleanup } = await tempCdb([
			adminRecord("site=NYC via=ssh note=hello"),
		]);
		try {
			const cdb = await reload(path);
			const result = await setDevice({
				cdb,
				target: "192.0.2.5",
				updates: [{ key: "via", value: null }],
			});
			expect(result.ok).toBe(true);

			const after = await reload(path);
			const entry = showDevice({
				cdb: after,
				target: "192.0.2.5",
				showPassword: true,
			}).data.entry;
			// Absent, not present-with-empty-value: no token in the raw
			// comment and no parsed value.
			expect(entry.comment).toBe("site=NYC note=hello");
			expect(parseCommentKv(entry.comment).values.via).toBeUndefined();
			expect(entry.commentMirror).toBe(entry.comment);
			// Credentials and first-class fields untouched.
			expect(entry.user).toBe("admin");
			expect(entry.password).toBe("old");
			expect(entry.group).toBe("prod-edge");
		} finally {
			await cleanup();
		}
	});

	test("core: removing an already-absent token is a no-op success", async () => {
		const { path, cleanup } = await tempCdb([adminRecord("site=NYC")]);
		try {
			const cdb = await reload(path);
			const result = await setDevice({
				cdb,
				target: "192.0.2.5",
				updates: [{ key: "via", value: null }],
			});
			expect(result.ok).toBe(true);

			const after = await reload(path);
			const entry = showDevice({ cdb: after, target: "192.0.2.5" }).data.entry;
			expect(entry.comment).toBe("site=NYC");
		} finally {
			await cleanup();
		}
	});

	test('cli: `devices set <t> via=` removes the token (not via="")', async () => {
		const { path, cleanup } = await tempCdb([adminRecord("site=NYC via=ssh")]);
		try {
			const set = await runCliCaptured([
				"devices",
				"set",
				"192.0.2.5",
				"via=",
				"--cdb-file",
				path,
			]);
			expect(set.code).toBe(0);

			const after = await reload(path);
			const entry = showDevice({
				cdb: after,
				target: "192.0.2.5",
				showPassword: true,
			}).data.entry;
			expect(entry.comment).toBe("site=NYC");
			expect(parseCommentKv(entry.comment).values.via).toBeUndefined();
			expect(entry.user).toBe("admin");
			expect(entry.password).toBe("old");
		} finally {
			await cleanup();
		}
	});

	test("cli: already-absent removal is a no-op; password= stays reserved-key", async () => {
		const { path, cleanup } = await tempCdb([adminRecord("site=NYC")]);
		try {
			const noop = await runCliCaptured([
				"devices",
				"set",
				"192.0.2.5",
				"via=",
				"--cdb-file",
				path,
			]);
			expect(noop.code).toBe(0);
			const afterNoop = await reload(path);
			expect(
				showDevice({ cdb: afterNoop, target: "192.0.2.5" }).data.entry.comment,
			).toBe("site=NYC");

			// First-class credential fields never travel the kv-soup path:
			// `password=` is refused, so token removal cannot clear a password.
			const reserved = await runCliCaptured([
				"devices",
				"set",
				"192.0.2.5",
				"password=",
				"--cdb-file",
				path,
			]);
			expect(reserved.code).toBe(1);
			expect(reserved.err).toContain("[cdb/reserved-key]");
		} finally {
			await cleanup();
		}
	});
});
