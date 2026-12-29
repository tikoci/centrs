/**
 * #581: concurrent or stale CDB mutations must never both report success while
 * one change is silently lost. Covers the lock primitive, the revision check in
 * the writer, the deterministic stale-snapshot reproduction (open + encrypted),
 * the CLI/MCP replay helper, and backup naming under rapid serialized writes.
 * Independent-process coverage lives in test/integration/devices.test.ts.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as nodeCrypto from "node:crypto";
import { writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import {
	lstat,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildWinBoxCdbEntryRecord,
	encodeOpenWinBoxCdb,
} from "../../src/data/winbox-cdb.ts";
import {
	readWinBoxCdbRevision,
	WINBOX_CDB_ABSENT_REVISION,
	winBoxCdbLockPath,
	winBoxCdbLockPidScope,
	withWinBoxCdbLock,
} from "../../src/data/winbox-cdb-lock.ts";
import {
	listWinBoxCdbBackups,
	writeWinBoxCdb,
} from "../../src/data/winbox-cdb-write.ts";
import {
	addDevice,
	CDB_CONFLICT_MAX_ATTEMPTS,
	encryptCdb,
	initCdb,
	loadCdb,
	removeDevice,
	retryOnCdbConflict,
	setDevice,
} from "../../src/index.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

async function sandbox(): Promise<{ dir: string; cdbFile: string }> {
	const dir = await mkdtemp(join(tmpdir(), "centrs-cdb-concurrency-"));
	dirs.push(dir);
	return { dir, cdbFile: join(dir, "winbox.cdb") };
}

function record(target: string) {
	return buildWinBoxCdbEntryRecord({
		rowId: 1,
		target,
		user: "test",
	});
}

const fastLock = { timeoutMs: 150 };
/** A pid scope for recovery tests that must not depend on the host platform. */
const TEST_SCOPE = "test:same-scope";
/** A lock file as this centrs writes it (#703). */
const lockRecord = (holder: object) => JSON.stringify({ format: 2, holder });

/** Make every `link()` fail with `code`, as on a filesystem without hard links. */
function failLink(code: string) {
	const cause = Object.assign(new Error("link failed"), { code });
	return {
		cause,
		spy: spyOn(fsPromises, "link").mockRejectedValue(cause),
	};
}

describe("stale-snapshot reproduction (#581)", () => {
	for (const encrypted of [false, true]) {
		const label = encrypted ? "encrypted" : "open";
		const cdbPassword = encrypted ? "centrs-test" : undefined;

		test(`${label}: the second stale add is refused and the first survives`, async () => {
			const { cdbFile } = await sandbox();
			await initCdb({ cdbFile, cdbPassword, encrypt: encrypted, env: {} });
			const a = await loadCdb({ cdbFile, cdbPassword, env: {} });
			const b = await loadCdb({ cdbFile, cdbPassword, env: {} });
			expect(a.revision).toBe(b.revision);

			await addDevice({ cdb: a, target: "a.example", user: "test" });
			await expect(
				addDevice({ cdb: b, target: "b.example", user: "test" }),
			).rejects.toMatchObject({
				code: "cdb/conflict",
				context: { cdbFile, expectedRevision: b.revision },
			});

			const final = await loadCdb({ cdbFile, cdbPassword, env: {} });
			expect(final.encrypted).toBe(encrypted);
			expect(final.entries.map((entry) => entry.target)).toEqual(["a.example"]);
			expect(await Bun.file(winBoxCdbLockPath(cdbFile)).exists()).toBe(false);
		});

		test(`${label}: retryOnCdbConflict replays the stale add and keeps both`, async () => {
			const { cdbFile } = await sandbox();
			await initCdb({ cdbFile, cdbPassword, encrypt: encrypted, env: {} });
			const reload = () => loadCdb({ cdbFile, cdbPassword, env: {} });
			const a = await reload();
			const b = await reload();

			await addDevice({ cdb: a, target: "a.example", user: "test" });
			const second = await retryOnCdbConflict(b, reload, (cdb) =>
				addDevice({ cdb, target: "b.example", user: "test" }),
			);
			expect(second.data.cdbRecordIndex).toBe(1);

			const final = await reload();
			expect(final.entries.map((entry) => entry.target)).toEqual([
				"a.example",
				"b.example",
			]);
		});
	}

	test("set and remove on a stale snapshot are refused too", async () => {
		const { cdbFile } = await sandbox();
		await initCdb({ cdbFile, env: {} });
		await addDevice({
			cdb: await loadCdb({ cdbFile, env: {} }),
			target: "a.example",
			user: "test",
		});
		const stale = await loadCdb({ cdbFile, env: {} });
		await setDevice({
			cdb: await loadCdb({ cdbFile, env: {} }),
			target: "a.example",
			group: "fresh",
		});

		await expect(
			setDevice({ cdb: stale, target: "a.example", group: "stale" }),
		).rejects.toMatchObject({ code: "cdb/conflict" });
		await expect(
			removeDevice({ cdb: stale, target: "a.example" }),
		).rejects.toMatchObject({ code: "cdb/conflict" });
		const final = await loadCdb({ cdbFile, env: {} });
		expect(final.entries.map((entry) => entry.group)).toEqual(["fresh"]);
	});

	test("replay re-runs validation: a racing duplicate add becomes cdb/already-exists", async () => {
		const { cdbFile } = await sandbox();
		await initCdb({ cdbFile, env: {} });
		const reload = () => loadCdb({ cdbFile, env: {} });
		const a = await reload();
		const b = await reload();
		await addDevice({ cdb: a, target: "same.example", user: "test" });
		await expect(
			retryOnCdbConflict(b, reload, (cdb) =>
				addDevice({ cdb, target: "same.example", user: "test" }),
			),
		).rejects.toMatchObject({ code: "cdb/already-exists" });
	});

	test("concurrent in-process writers all land with replay", async () => {
		const { cdbFile } = await sandbox();
		await initCdb({ cdbFile, env: {} });
		const reload = () => loadCdb({ cdbFile, env: {} });
		const targets = Array.from(
			{ length: CDB_CONFLICT_MAX_ATTEMPTS },
			(_, index) => `host${index}.example`,
		);
		// Every writer starts from the same snapshot, the worst case for replay.
		const shared = await reload();
		await Promise.all(
			targets.map((target) =>
				retryOnCdbConflict(shared, reload, (cdb) =>
					addDevice({ cdb, target, user: "test" }),
				),
			),
		);
		const final = await reload();
		expect(final.entries.map((entry) => entry.target).sort()).toEqual(
			[...targets].sort(),
		);
	});

	test("retryOnCdbConflict gives up after the attempt budget", async () => {
		const { cdbFile } = await sandbox();
		await initCdb({ cdbFile, env: {} });
		let attempts = 0;
		const stale = await loadCdb({ cdbFile, env: {} });
		await addDevice({
			cdb: await loadCdb({ cdbFile, env: {} }),
			target: "x.example",
		});
		await expect(
			retryOnCdbConflict(
				stale,
				async () => stale,
				(cdb) => {
					attempts += 1;
					return addDevice({ cdb, target: "y.example" });
				},
				3,
			),
		).rejects.toMatchObject({ code: "cdb/conflict" });
		expect(attempts).toBe(3);
	});

	test("encryptCdb refuses to convert a snapshot that changed under it", async () => {
		const { cdbFile } = await sandbox();
		await writeFile(cdbFile, encodeOpenWinBoxCdb([record("a.example")]));
		// Hold the lock, change the file, then release: encrypt must see the
		// change because its revision check runs inside the lock.
		let result: Promise<unknown> | undefined;
		await withWinBoxCdbLock(cdbFile, async () => {
			result = encryptCdb({
				cdbFile,
				cdbPassword: "centrs-test",
				env: {},
				skipBackup: true,
			}).catch((error: unknown) => error);
			// encryptCdb loads a two-record file before it asks for the lock;
			// give that load ample time on a slow runner before changing the file.
			await Bun.sleep(150);
			await writeFile(
				cdbFile,
				encodeOpenWinBoxCdb([record("a.example"), record("b.example")]),
			);
		});
		expect(await result).toMatchObject({ code: "cdb/conflict" });
		const final = await loadCdb({ cdbFile, env: {} });
		expect(final.encrypted).toBe(false);
		expect(final.entries).toHaveLength(2);
	});
});

describe("writeWinBoxCdb expectedRevision", () => {
	test("a matching revision writes; a mismatch leaves file and backups untouched", async () => {
		const { cdbFile } = await sandbox();
		await writeFile(cdbFile, encodeOpenWinBoxCdb([record("a.example")]));
		const revision = await readWinBoxCdbRevision(cdbFile);
		await writeWinBoxCdb(cdbFile, [record("b.example")], {
			expectedRevision: revision,
		});
		const after = await readFile(cdbFile);
		const backups = await listWinBoxCdbBackups(cdbFile);

		await expect(
			writeWinBoxCdb(cdbFile, [record("c.example")], {
				expectedRevision: revision,
			}),
		).rejects.toMatchObject({ code: "cdb/conflict" });
		expect(await readFile(cdbFile)).toEqual(after);
		expect(await listWinBoxCdbBackups(cdbFile)).toEqual(backups);
	});

	test("an absent revision refuses to overwrite a file that appeared", async () => {
		const { cdbFile } = await sandbox();
		await writeFile(cdbFile, encodeOpenWinBoxCdb([record("a.example")]));
		await expect(
			writeWinBoxCdb(cdbFile, [], {
				expectedRevision: WINBOX_CDB_ABSENT_REVISION,
			}),
		).rejects.toMatchObject({ code: "cdb/conflict" });
	});

	test("an absent revision creates a missing file", async () => {
		const { cdbFile } = await sandbox();
		await writeWinBoxCdb(cdbFile, [record("a.example")], {
			expectedRevision: WINBOX_CDB_ABSENT_REVISION,
		});
		expect((await loadCdb({ cdbFile, env: {} })).entries).toHaveLength(1);
	});

	test("two writes in the same millisecond keep two distinct backups", async () => {
		const { cdbFile } = await sandbox();
		await writeFile(cdbFile, encodeOpenWinBoxCdb([record("a.example")]));
		const now = new Date(Date.UTC(2026, 10, 5, 12, 0, 0));
		const first = await writeWinBoxCdb(cdbFile, [record("b.example")], {
			now,
		});
		const second = await writeWinBoxCdb(cdbFile, [record("c.example")], {
			now,
		});
		expect(second.backupPath).toBe(`${first.backupPath}-1`);
		const backups = await listWinBoxCdbBackups(cdbFile);
		// Newest first: the suffixed name sorts after the bare timestamp.
		expect(backups).toEqual([
			second.backupPath as string,
			first.backupPath as string,
		]);
	});

	for (const backupRetention of [2, 20]) {
		test(`same-timestamp backups retain the latest contents (retention ${backupRetention})`, async () => {
			const { cdbFile } = await sandbox();
			await writeFile(cdbFile, encodeOpenWinBoxCdb([record("host0.example")]));
			const now = new Date(Date.UTC(2026, 10, 5, 12, 0, 0));
			const paths: string[] = [];
			for (let index = 1; index <= 12; index += 1) {
				const result = await writeWinBoxCdb(
					cdbFile,
					[record(`host${index}.example`)],
					{
						now,
						backupRetention,
					},
				);
				const backup = result.backupPath as string;
				expect(paths).not.toContain(backup);
				paths.push(backup);
				const backups = await listWinBoxCdbBackups(cdbFile);
				expect(backups).toEqual(paths.slice(-backupRetention).reverse());
				expect(await readFile(backups[0] as string)).toEqual(
					Buffer.from(
						encodeOpenWinBoxCdb([record(`host${index - 1}.example`)]),
					),
				);
			}
		});
	}
});

describe("withWinBoxCdbLock", () => {
	test("serializes critical sections and removes the lock afterwards", async () => {
		const { cdbFile } = await sandbox();
		let inside = 0;
		let maxInside = 0;
		await Promise.all(
			Array.from({ length: 4 }, () =>
				withWinBoxCdbLock(cdbFile, async () => {
					inside += 1;
					maxInside = Math.max(maxInside, inside);
					await Bun.sleep(5);
					inside -= 1;
				}),
			),
		);
		expect(maxInside).toBe(1);
		expect(await Bun.file(winBoxCdbLockPath(cdbFile)).exists()).toBe(false);
	});

	test("releases the lock when the critical section throws", async () => {
		const { cdbFile } = await sandbox();
		await expect(
			withWinBoxCdbLock(cdbFile, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await Bun.file(winBoxCdbLockPath(cdbFile)).exists()).toBe(false);
	});

	test("a live holder times out as cdb/locked naming the lock and holder", async () => {
		const { cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		const holder = {
			pid: 4242,
			hostname: "other-host",
			createdAt: "2026-11-05T00:00:00.000Z",
			token: "foreign",
		};
		await writeFile(lockFile, JSON.stringify(holder));
		await expect(
			withWinBoxCdbLock(cdbFile, async () => undefined, fastLock),
		).rejects.toMatchObject({
			code: "cdb/locked",
			context: {
				cdbFile,
				lockFile,
				holder: {
					pid: 4242,
					hostname: "other-host",
					createdAt: holder.createdAt,
				},
			},
		});
		// Never broken: another host's lock is not ours to judge.
		expect(JSON.parse(await readFile(lockFile, "utf8"))).toEqual(holder);
	});

	test("a dead holder on this host is broken automatically", async () => {
		const { cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		await writeFile(
			lockFile,
			lockRecord({
				pid: 4242,
				hostname: hostname(),
				pidScope: TEST_SCOPE,
				createdAt: "2026-11-05T00:00:00.000Z",
				token: "crashed",
			}),
		);
		const ran = await withWinBoxCdbLock(cdbFile, async () => "ran", {
			...fastLock,
			pidScope: TEST_SCOPE,
			isProcessAlive: (pid) => pid !== 4242,
		});
		expect(ran).toBe("ran");
		expect(await Bun.file(lockFile).exists()).toBe(false);
	});

	test("eight waiters on one dead holder never overlap critical sections", async () => {
		const { cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		await writeFile(
			lockFile,
			lockRecord({
				pid: 4242,
				hostname: hostname(),
				pidScope: TEST_SCOPE,
				createdAt: new Date().toISOString(),
				token: "crashed",
			}),
		);
		let inside = 0;
		let maxInside = 0;
		await Promise.all(
			Array.from({ length: 8 }, () =>
				withWinBoxCdbLock(
					cdbFile,
					async () => {
						inside += 1;
						maxInside = Math.max(maxInside, inside);
						await Bun.sleep(10);
						inside -= 1;
					},
					{
						timeoutMs: 3000,
						pidScope: TEST_SCOPE,
						isProcessAlive: (pid) => pid !== 4242,
					},
				),
			),
		);
		expect(maxInside).toBe(1);
		expect(await Bun.file(lockFile).exists()).toBe(false);
	});

	test("a busy recovery guard respects the timeout and a later attempt can recover", async () => {
		const { cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		const dead = lockRecord({
			pid: 4242,
			hostname: hostname(),
			pidScope: TEST_SCOPE,
			createdAt: new Date().toISOString(),
			token: "crashed",
		});
		await writeFile(lockFile, dead);
		const guard = new Database(`${lockFile}.guard`);
		guard.run("BEGIN IMMEDIATE");
		const options = {
			...fastLock,
			pidScope: TEST_SCOPE,
			isProcessAlive: (pid: number) => pid !== 4242,
		};
		try {
			await expect(
				withWinBoxCdbLock(cdbFile, async () => undefined, options),
			).rejects.toMatchObject({ code: "cdb/locked" });
			expect(await readFile(lockFile, "utf8")).toBe(dead);
		} finally {
			guard.close();
		}
		expect(
			await withWinBoxCdbLock(cdbFile, async () => "recovered", options),
		).toBe("recovered");
	});

	test("a stale recovery observation leaves a newer live holder untouched", async () => {
		const { cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		const dead = {
			pid: 4242,
			hostname: hostname(),
			pidScope: TEST_SCOPE,
			createdAt: new Date().toISOString(),
			token: "dead",
		};
		const live = { ...dead, pid: 4243, token: "new-live-holder" };
		await writeFile(lockFile, lockRecord(dead));
		let replaced = false;
		await expect(
			withWinBoxCdbLock(cdbFile, async () => undefined, {
				...fastLock,
				pidScope: TEST_SCOPE,
				isProcessAlive: (pid) => {
					if (pid === dead.pid && !replaced) {
						// Another breaker recovered D and a new writer acquired L
						// between our first observation and taking the recovery mutex.
						replaced = true;
						writeFileSync(lockFile, lockRecord(live));
					}
					return pid !== dead.pid;
				},
			}),
		).rejects.toMatchObject({ code: "cdb/locked" });
		expect(JSON.parse(await readFile(lockFile, "utf8"))).toEqual({
			format: 2,
			holder: live,
		});
	});

	describe("a dead pid is broken only in the same pid scope (#703)", () => {
		const deadOnThisHost = (pidScope?: string) => ({
			pid: 4242,
			hostname: hostname(),
			createdAt: "2026-11-05T00:00:00.000Z",
			token: "elsewhere",
			...(pidScope === undefined ? {} : { pidScope }),
		});
		const SELF = "linux:boot:pid:[1]";
		/** [label, lock file text, this process's scope] */
		const cases: Array<[string, string, string | null]> = [
			[
				"written by centrs 0.1.10 (no scope)",
				JSON.stringify(deadOnThisHost()),
				SELF,
			],
			[
				"in the 0.1.10 shape, whatever scope it claims",
				JSON.stringify(deadOnThisHost(SELF)),
				SELF,
			],
			[
				"from another PID namespace",
				lockRecord(deadOnThisHost("linux:boot:pid:[2]")),
				SELF,
			],
			[
				"from another host with this hostname",
				lockRecord(deadOnThisHost("linux:other:pid:[1]")),
				SELF,
			],
			[
				"from a writer with no scope (Windows)",
				lockRecord(deadOnThisHost()),
				SELF,
			],
			[
				"when this process has no scope",
				lockRecord(deadOnThisHost(SELF)),
				null,
			],
			["when neither side has a scope", lockRecord(deadOnThisHost()), null],
		];
		for (const [label, text, selfScope] of cases) {
			test(`a lock ${label} times out and is kept`, async () => {
				const { cdbFile } = await sandbox();
				const lockFile = winBoxCdbLockPath(cdbFile);
				await writeFile(lockFile, text);
				const error = await withWinBoxCdbLock(cdbFile, async () => undefined, {
					...fastLock,
					pidScope: selfScope,
					isProcessAlive: () => false,
				}).catch((caught: unknown) => caught);
				expect(error).toMatchObject({
					code: "cdb/locked",
					context: { lockFile, holder: { pid: 4242 } },
				});
				const { remediation } = error as { remediation: string };
				expect(remediation).toContain("never removed automatically");
				expect(remediation).toContain("any other host or container");
				expect(await readFile(lockFile, "utf8")).toBe(text);
			});
		}

		test("the same scope and a dead pid is broken", async () => {
			const { cdbFile } = await sandbox();
			const lockFile = winBoxCdbLockPath(cdbFile);
			await writeFile(lockFile, lockRecord(deadOnThisHost(SELF)));
			expect(
				await withWinBoxCdbLock(cdbFile, async () => "ran", {
					...fastLock,
					pidScope: SELF,
					isProcessAlive: () => false,
				}),
			).toBe("ran");
			expect(await Bun.file(lockFile).exists()).toBe(false);
		});

		test("an unknown record format is never broken", async () => {
			const { cdbFile } = await sandbox();
			const lockFile = winBoxCdbLockPath(cdbFile);
			const text = JSON.stringify({ format: 3, holder: deadOnThisHost(SELF) });
			await writeFile(lockFile, text);
			await expect(
				withWinBoxCdbLock(cdbFile, async () => undefined, {
					...fastLock,
					pidScope: SELF,
					isProcessAlive: () => false,
				}),
			).rejects.toMatchObject({ code: "cdb/locked" });
			expect(await readFile(lockFile, "utf8")).toBe(text);
		});

		test("another host's lock does not get the same-hostname hint", async () => {
			const { cdbFile } = await sandbox();
			await writeFile(
				winBoxCdbLockPath(cdbFile),
				lockRecord({ ...deadOnThisHost(SELF), hostname: "other-host" }),
			);
			const error = await withWinBoxCdbLock(cdbFile, async () => undefined, {
				...fastLock,
				pidScope: SELF,
				isProcessAlive: () => false,
			}).catch((caught: unknown) => caught);
			expect(error).toMatchObject({ code: "cdb/locked" });
			expect((error as { remediation: string }).remediation).not.toContain(
				"never removed automatically",
			);
		});

		test("a lock this process writes records its scope where 0.1.10 cannot read it", async () => {
			const { cdbFile } = await sandbox();
			const recorded = await withWinBoxCdbLock(cdbFile, async () =>
				JSON.parse(await readFile(winBoxCdbLockPath(cdbFile), "utf8")),
			);
			// centrs 0.1.10 needs a top-level pid, so it reads this as unreadable.
			expect(recorded.pid).toBeUndefined();
			expect(recorded.format).toBe(2);
			expect(recorded.holder.pid).toBe(process.pid);
			expect(recorded.holder.pidScope).toBe(winBoxCdbLockPidScope());
			if (process.platform === "linux") {
				expect(recorded.holder.pidScope).toMatch(
					/^linux:[0-9a-f-]{36}:pid:\[\d+\]$/,
				);
			} else if (process.platform === "darwin") {
				expect(recorded.holder.pidScope).toMatch(/^darwin:[0-9A-Fa-f-]{36}$/);
			} else {
				expect(recorded.holder.pidScope).toBeUndefined();
			}
		});
	});

	test("an unreadable lock is never broken", async () => {
		const { cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		await writeFile(lockFile, "not json");
		await expect(
			withWinBoxCdbLock(cdbFile, async () => undefined, {
				...fastLock,
				isProcessAlive: () => false,
			}),
		).rejects.toMatchObject({ code: "cdb/locked" });
		expect(await readFile(lockFile, "utf8")).toBe("not json");
	});

	test("release leaves a lock it does not own in place", async () => {
		const { dir, cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		await withWinBoxCdbLock(cdbFile, async () => {
			// Simulate a manual delete + another writer's new lock mid-section.
			await rm(lockFile);
			await writeFile(
				lockFile,
				JSON.stringify({
					pid: 1,
					hostname: "other-host",
					createdAt: "2026-11-05T00:00:00.000Z",
					token: "someone-else",
				}),
			);
		});
		expect(JSON.parse(await readFile(lockFile, "utf8")).token as string).toBe(
			"someone-else",
		);
		// No temp or stale files left behind beside the CDB.
		expect(
			(await readdir(dir)).filter((name) => name !== "winbox.cdb.lock"),
		).toEqual([]);
	});
});

/**
 * #698: FAT/exFAT (USB sticks) and some SMB shares have no hard links. Linux
 * reports `EPERM` there (checked on vfat and exfat mounts). Every write path
 * falls back to a no-clobber publish that works without them.
 */
describe("filesystems without hard links (#698)", () => {
	const realOpen = fsPromises.open;

	for (const code of [
		"EPERM",
		"EACCES",
		"ENOTSUP",
		"EOPNOTSUPP",
		"ENOSYS",
		"EINVAL",
		"EISDIR",
	]) {
		test(`a write still lands when link fails ${code}, leaving no lock or temp file`, async () => {
			const { dir, cdbFile } = await sandbox();
			await writeFile(cdbFile, encodeOpenWinBoxCdb([record("old.example")]));
			const { spy } = failLink(code);
			try {
				await writeWinBoxCdb(cdbFile, [record("new.example")], {
					expectedRevision: await readWinBoxCdbRevision(cdbFile),
				});
			} finally {
				spy.mockRestore();
			}
			expect(await readFile(cdbFile)).toEqual(
				Buffer.from(encodeOpenWinBoxCdb([record("new.example")])),
			);
			const names = await readdir(dir);
			expect(names.filter((name) => !name.includes(".bak."))).toEqual([
				"winbox.cdb",
			]);
		});
	}

	test("a link failure that is not about hard links keeps its cause", async () => {
		const { dir, cdbFile } = await sandbox();
		const original = encodeOpenWinBoxCdb([record("old.example")]);
		await writeFile(cdbFile, original);
		const { cause, spy } = failLink("EIO");
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("new.example")], {
					expectedRevision: await readWinBoxCdbRevision(cdbFile),
				}),
			).rejects.toBe(cause);
		} finally {
			spy.mockRestore();
		}
		expect(await readFile(cdbFile)).toEqual(Buffer.from(original));
		expect(await readdir(dir)).toEqual(["winbox.cdb"]);
	});

	test("no hard links and no exclusive create is cdb/lock-unsupported", async () => {
		const { dir, cdbFile } = await sandbox();
		const original = encodeOpenWinBoxCdb([record("old.example")]);
		await writeFile(cdbFile, original);
		const lockFile = winBoxCdbLockPath(cdbFile);
		const cause = Object.assign(new Error("open failed"), { code: "ENOTSUP" });
		const { spy } = failLink("EPERM");
		const openSpy = spyOn(fsPromises, "open").mockImplementation(((
			path: Parameters<typeof realOpen>[0],
			flags?: Parameters<typeof realOpen>[1],
			mode?: Parameters<typeof realOpen>[2],
		) =>
			path === lockFile && flags === "wx"
				? Promise.reject(cause)
				: realOpen(path, flags, mode)) as typeof realOpen);
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("new.example")], {
					expectedRevision: await readWinBoxCdbRevision(cdbFile),
				}),
			).rejects.toMatchObject({
				code: "cdb/lock-unsupported",
				context: { lockFile },
				cause,
			});
		} finally {
			openSpy.mockRestore();
			spy.mockRestore();
		}
		expect(await readFile(cdbFile)).toEqual(Buffer.from(original));
		expect(await readdir(dir)).toEqual(["winbox.cdb"]);
	});

	test("the exclusive-create lock serializes critical sections", async () => {
		const { cdbFile } = await sandbox();
		const { spy } = failLink("EPERM");
		let inside = 0;
		let maxInside = 0;
		try {
			await Promise.all(
				Array.from({ length: 4 }, () =>
					withWinBoxCdbLock(cdbFile, async () => {
						inside += 1;
						maxInside = Math.max(maxInside, inside);
						await Bun.sleep(5);
						inside -= 1;
					}),
				),
			);
		} finally {
			spy.mockRestore();
		}
		expect(maxInside).toBe(1);
		expect(await Bun.file(winBoxCdbLockPath(cdbFile)).exists()).toBe(false);
	});

	test("an empty lock (a crash before the holder was written) times out and is kept", async () => {
		const { cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		await writeFile(lockFile, "");
		const { spy } = failLink("EPERM");
		try {
			await expect(
				withWinBoxCdbLock(cdbFile, async () => undefined, {
					...fastLock,
					isProcessAlive: () => false,
				}),
			).rejects.toMatchObject({
				code: "cdb/locked",
				context: { lockFile },
			});
		} finally {
			spy.mockRestore();
		}
		expect(await readFile(lockFile, "utf8")).toBe("");
	});

	for (const code of ["EPERM", "ENOTSUP"]) {
		test(`the first write creates the CDB (link ${code}) with mode 0600 and no temp file`, async () => {
			const { dir, cdbFile } = await sandbox();
			const { spy } = failLink(code);
			let result: Awaited<ReturnType<typeof writeWinBoxCdb>>;
			try {
				result = await writeWinBoxCdb(cdbFile, [record("a.example")], {
					expectedRevision: WINBOX_CDB_ABSENT_REVISION,
				});
			} finally {
				spy.mockRestore();
			}
			expect(result.leftoverTempPath).toBeUndefined();
			expect(await readFile(cdbFile)).toEqual(
				Buffer.from(encodeOpenWinBoxCdb([record("a.example")])),
			);
			expect(await readdir(dir)).toEqual(["winbox.cdb"]);
			if (process.platform !== "win32") {
				expect((await stat(cdbFile)).mode & 0o777).toBe(0o600);
			}
		});
	}

	test("the first write still refuses a CDB that appeared before the publish", async () => {
		const { dir, cdbFile } = await sandbox();
		const theirs = encodeOpenWinBoxCdb([record("theirs.example")]);
		const { spy } = failLink("EPERM");
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("ours.example")], {
					expectedRevision: WINBOX_CDB_ABSENT_REVISION,
					beforePublish: () => writeFile(cdbFile, theirs),
				}),
			).rejects.toMatchObject({ code: "cdb/conflict" });
		} finally {
			spy.mockRestore();
		}
		expect(await readFile(cdbFile)).toEqual(Buffer.from(theirs));
		expect(await readdir(dir)).toEqual(["winbox.cdb"]);
	});

	test("a CDB that appears during a Windows rename retry is refused, not replaced", async () => {
		const { dir, cdbFile } = await sandbox();
		const theirs = encodeOpenWinBoxCdb([record("theirs.example")]);
		const realRename = fsPromises.rename;
		let calls = 0;
		const { spy } = failLink("EPERM");
		const renameSpy = spyOn(fsPromises, "rename").mockImplementation((async (
			from: string,
			to: string,
		) => {
			calls += 1;
			if (to === cdbFile && calls === 1) {
				// WinBox creates the CDB while the target is briefly held open.
				await writeFile(cdbFile, theirs);
				throw Object.assign(new Error("busy"), { code: "EBUSY" });
			}
			return realRename(from, to);
		}) as typeof realRename);
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("ours.example")], {
					expectedRevision: WINBOX_CDB_ABSENT_REVISION,
					platform: "win32",
				}),
			).rejects.toMatchObject({ code: "cdb/conflict" });
		} finally {
			renameSpy.mockRestore();
			spy.mockRestore();
		}
		expect(await readFile(cdbFile)).toEqual(Buffer.from(theirs));
		expect(await readdir(dir)).toEqual(["winbox.cdb"]);
	});

	test.skipIf(process.platform === "win32")(
		"a dangling symlink at the CDB path is never replaced",
		async () => {
			const { dir, cdbFile } = await sandbox();
			const plant = () => symlink(join(dir, "missing.cdb"), cdbFile);
			const { spy } = failLink("EPERM");
			try {
				// It appears after the path was resolved: the publish check refuses it.
				await expect(
					writeWinBoxCdb(cdbFile, [record("ours.example")], {
						expectedRevision: WINBOX_CDB_ABSENT_REVISION,
						beforePublish: plant,
					}),
				).rejects.toMatchObject({ code: "EEXIST" });
			} finally {
				spy.mockRestore();
			}
			// It was there from the start: resolving the path refuses it.
			await expect(
				writeWinBoxCdb(cdbFile, [record("ours.example")], {
					expectedRevision: WINBOX_CDB_ABSENT_REVISION,
				}),
			).rejects.toMatchObject({ code: "cdb/not-found" });
			expect((await lstat(cdbFile)).isSymbolicLink()).toBe(true);
			expect((await readdir(dir)).sort()).toEqual(["winbox.cdb"]);
		},
	);

	test("a permission error from the exclusive create keeps its cause", async () => {
		const { dir, cdbFile } = await sandbox();
		const original = encodeOpenWinBoxCdb([record("old.example")]);
		await writeFile(cdbFile, original);
		const lockFile = winBoxCdbLockPath(cdbFile);
		const cause = Object.assign(new Error("open failed"), { code: "EACCES" });
		const { spy } = failLink("EPERM");
		const openSpy = spyOn(fsPromises, "open").mockImplementation(((
			path: Parameters<typeof realOpen>[0],
			flags?: Parameters<typeof realOpen>[1],
			mode?: Parameters<typeof realOpen>[2],
		) =>
			path === lockFile && flags === "wx"
				? Promise.reject(cause)
				: realOpen(path, flags, mode)) as typeof realOpen);
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("new.example")], {
					expectedRevision: await readWinBoxCdbRevision(cdbFile),
				}),
			).rejects.toBe(cause);
		} finally {
			openSpy.mockRestore();
			spy.mockRestore();
		}
		expect(await readFile(cdbFile)).toEqual(Buffer.from(original));
		expect(await readdir(dir)).toEqual(["winbox.cdb"]);
	});

	for (const encrypt of [false, true]) {
		test(`devices init${encrypt ? " --encrypt" : ""} creates, then finds, the CDB`, async () => {
			const { dir, cdbFile } = await sandbox();
			const cdbPassword = encrypt ? "centrs-test" : undefined;
			const { spy } = failLink("EPERM");
			try {
				const first = await initCdb({
					cdbFile,
					cdbPassword,
					encrypt,
					env: HERMETIC_ENV,
				});
				expect(first.data).toMatchObject({ created: true, encrypted: encrypt });
				expect(first.warnings).toEqual([]);
				const again = await initCdb({
					cdbFile,
					cdbPassword,
					encrypt,
					env: HERMETIC_ENV,
				});
				expect(again.data).toMatchObject({
					created: false,
					encrypted: encrypt,
				});
			} finally {
				spy.mockRestore();
			}
			const loaded = await loadCdb({ cdbFile, cdbPassword, env: HERMETIC_ENV });
			expect(loaded.encrypted).toBe(encrypt);
			expect(loaded.entries).toEqual([]);
			expect(await readdir(dir)).toEqual(["winbox.cdb"]);
		});
	}
});

describe("devices init takes the CDB lock (#698)", () => {
	test("init waits for a writer holding the lock, then finds its CDB", async () => {
		const { cdbFile } = await sandbox();
		let init: ReturnType<typeof initCdb> | undefined;
		await withWinBoxCdbLock(cdbFile, async () => {
			init = initCdb({ cdbFile, env: HERMETIC_ENV });
			await Bun.sleep(50);
			// The lock holder creates the CDB while init is waiting.
			await writeFile(cdbFile, encodeOpenWinBoxCdb([record("a.example")]));
		});
		const result = await (init as ReturnType<typeof initCdb>);
		expect(result.data).toMatchObject({ created: false, recordCount: 1 });
		expect(result.warnings.map((warning) => warning.code)).toContain(
			"cdb/file-exists",
		);
	});
});

describe("a write that creates the CDB (#699 review)", () => {
	test("never truncates an existing file at its temp name", async () => {
		const { dir, cdbFile } = await sandbox();
		const fixed = "00000000-0000-4000-8000-000000000000";
		const squatter = join(dir, `winbox.cdb.tmp.${process.pid}.${fixed}`);
		await writeFile(squatter, "not ours");
		const uuid = spyOn(nodeCrypto, "randomUUID").mockReturnValue(fixed);
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("a.example")], {
					expectedRevision: WINBOX_CDB_ABSENT_REVISION,
				}),
			).rejects.toMatchObject({ code: "EEXIST" });
		} finally {
			uuid.mockRestore();
		}
		expect(await readFile(squatter, "utf8")).toBe("not ours");
		expect(await Bun.file(cdbFile).exists()).toBe(false);
	});

	test("makes no backup of a CDB that appeared after the absent check", async () => {
		const { dir, cdbFile } = await sandbox();
		const theirs = encodeOpenWinBoxCdb([record("theirs.example")]);
		await writeFile(cdbFile, theirs);
		const realReadFile = fsPromises.readFile;
		let hidden = false;
		// The locked revision check misses the file once, as if WinBox created
		// it right after the check.
		const readSpy = spyOn(fsPromises, "readFile").mockImplementation(((
			path: Parameters<typeof realReadFile>[0],
			...rest: unknown[]
		) => {
			if (path === cdbFile && !hidden) {
				hidden = true;
				return Promise.reject(
					Object.assign(new Error("missing"), { code: "ENOENT" }),
				);
			}
			return (realReadFile as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof realReadFile);
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("ours.example")], {
					expectedRevision: WINBOX_CDB_ABSENT_REVISION,
				}),
			).rejects.toMatchObject({ code: "cdb/conflict" });
		} finally {
			readSpy.mockRestore();
		}
		expect(await readFile(cdbFile)).toEqual(Buffer.from(theirs));
		expect(await readdir(dir)).toEqual(["winbox.cdb"]);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a umask that hides owner read still leaves a releasable lock",
		async () => {
			const { cdbFile } = await sandbox();
			const previous = process.umask(0o477);
			try {
				for (const code of [undefined, "EPERM"]) {
					const spy = code === undefined ? undefined : failLink(code).spy;
					try {
						await withWinBoxCdbLock(cdbFile, async () => undefined, fastLock);
						await withWinBoxCdbLock(cdbFile, async () => undefined, fastLock);
					} finally {
						spy?.mockRestore();
					}
					expect(await Bun.file(winBoxCdbLockPath(cdbFile)).exists()).toBe(
						false,
					);
				}
			} finally {
				process.umask(previous);
			}
		},
	);
});

describe("partial writes (#699 CodeRabbit review)", () => {
	type Handle = Awaited<ReturnType<typeof fsPromises.open>>;
	/** Wrap `open` so handles for matching paths misbehave as `patch` says. */
	function patchOpen(
		matches: (path: string) => boolean,
		patch: (handle: Handle) => void,
	) {
		const realOpen = fsPromises.open;
		return spyOn(fsPromises, "open").mockImplementation((async (
			...args: Parameters<typeof fsPromises.open>
		) => {
			const handle = await realOpen(...args);
			if (matches(String(args[0]))) {
				patch(handle);
			}
			return handle;
		}) as typeof fsPromises.open);
	}

	test("a short write() never publishes a truncated CDB", async () => {
		const { cdbFile } = await sandbox();
		const entry = record("short.example");
		const spy = patchOpen(
			(path) => path.includes(".tmp."),
			(handle) => {
				const write = handle.write.bind(handle);
				// A write() that stops halfway, as POSIX allows.
				handle.write = (async (buffer: Uint8Array) =>
					write(
						buffer.subarray(0, Math.ceil(buffer.length / 2)),
					)) as Handle["write"];
			},
		);
		let result: Awaited<ReturnType<typeof writeWinBoxCdb>>;
		try {
			result = await writeWinBoxCdb(cdbFile, [entry], {
				expectedRevision: WINBOX_CDB_ABSENT_REVISION,
			});
		} finally {
			spy.mockRestore();
		}
		const written = new Uint8Array(await readFile(cdbFile));
		expect(
			Buffer.from(written).equals(Buffer.from(encodeOpenWinBoxCdb([entry]))),
		).toBe(true);
		expect(result.byteLength).toBe(written.length);
	});

	test("a lock whose temp file cannot be written leaves no temp file", async () => {
		const { dir, cdbFile } = await sandbox();
		const spy = patchOpen(
			(path) => path.startsWith(`${winBoxCdbLockPath(cdbFile)}.`),
			(handle) => {
				handle.writeFile = (async () => {
					throw Object.assign(new Error("no space left on device"), {
						code: "ENOSPC",
					});
				}) as Handle["writeFile"];
			},
		);
		try {
			await expect(
				withWinBoxCdbLock(cdbFile, async () => undefined, fastLock),
			).rejects.toMatchObject({ code: "ENOSPC" });
		} finally {
			spy.mockRestore();
		}
		expect(await readdir(dir)).toEqual([]);
	});
});

describe("a write and a close that both fail (#699 CodeRabbit review)", () => {
	type Handle = Awaited<ReturnType<typeof fsPromises.open>>;
	const fail = (code: string) => async () => {
		throw Object.assign(new Error(code), { code });
	};

	for (const [label, matches] of [
		[
			"the lock's staging file",
			(path: string, cdb: string) =>
				path.startsWith(`${winBoxCdbLockPath(cdb)}.`),
		],
		[
			"the CDB temp file",
			(path: string, cdb: string) => path.startsWith(`${cdb}.tmp.`),
		],
	] as const) {
		test(`${label} reports the write error and leaves no file`, async () => {
			const { dir, cdbFile } = await sandbox();
			const realOpen = fsPromises.open;
			const spy = spyOn(fsPromises, "open").mockImplementation((async (
				...args: Parameters<typeof fsPromises.open>
			) => {
				const handle = await realOpen(...args);
				if (matches(String(args[0]), cdbFile)) {
					const realClose = handle.close.bind(handle);
					handle.writeFile = fail("ENOSPC") as Handle["writeFile"];
					handle.close = (async () => {
						await realClose();
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					}) as Handle["close"];
				}
				return handle;
			}) as typeof fsPromises.open);
			try {
				await expect(
					writeWinBoxCdb(cdbFile, [record("both.example")], {
						expectedRevision: WINBOX_CDB_ABSENT_REVISION,
					}),
				).rejects.toMatchObject({ code: "ENOSPC" });
			} finally {
				spy.mockRestore();
			}
			expect(await readdir(dir)).toEqual([]);
		});
	}
});

describe("#699 final codex review", () => {
	type Handle = Awaited<ReturnType<typeof fsPromises.open>>;
	const errno = (code: string) => Object.assign(new Error(code), { code });

	test("a CDB name near the 255-byte limit is created and updated", async () => {
		const { dir } = await sandbox();
		const cdbFile = join(dir, `${"a".repeat(205)}.cdb`); // 209 bytes
		await writeWinBoxCdb(cdbFile, [record("one.example")], {
			expectedRevision: WINBOX_CDB_ABSENT_REVISION,
		});
		await writeWinBoxCdb(
			cdbFile,
			[record("one.example"), record("two.example")],
			{ expectedRevision: await readWinBoxCdbRevision(cdbFile) },
		);
		const cdb = await loadCdb({ cdbFile, env: HERMETIC_ENV });
		expect(cdb.entries.map((entry) => entry.target)).toEqual([
			"one.example",
			"two.example",
		]);
		const names = await readdir(dir);
		expect(names.filter((name) => name.includes(".tmp"))).toEqual([]);
		expect(names.filter((name) => name.endsWith(".lock"))).toEqual([]);
	});

	test("a mount that refuses chmod (EPERM) still takes the write", async () => {
		const { cdbFile } = await sandbox();
		await writeWinBoxCdb(cdbFile, [record("one.example")], {
			expectedRevision: WINBOX_CDB_ABSENT_REVISION,
		});
		const realOpen = fsPromises.open;
		const openSpy = spyOn(fsPromises, "open").mockImplementation((async (
			...args: Parameters<typeof fsPromises.open>
		) => {
			const handle = await realOpen(...args);
			handle.chmod = (async () => {
				throw errno("EPERM");
			}) as Handle["chmod"];
			return handle;
		}) as typeof fsPromises.open);
		const chmodSpy = spyOn(fsPromises, "chmod").mockImplementation(async () => {
			throw errno("EPERM");
		});
		try {
			const result = await writeWinBoxCdb(
				cdbFile,
				[record("one.example"), record("two.example")],
				{ expectedRevision: await readWinBoxCdbRevision(cdbFile) },
			);
			expect(result.backupPath).toBeDefined();
		} finally {
			openSpy.mockRestore();
			chmodSpy.mockRestore();
		}
		const cdb = await loadCdb({ cdbFile, env: HERMETIC_ENV });
		expect(cdb.entries).toHaveLength(2);
	});

	test("a chmod failure that is not a refusal still fails the write", async () => {
		const { cdbFile } = await sandbox();
		const realOpen = fsPromises.open;
		const spy = spyOn(fsPromises, "open").mockImplementation((async (
			...args: Parameters<typeof fsPromises.open>
		) => {
			const handle = await realOpen(...args);
			if (String(args[0]).startsWith(`${cdbFile}.tmp.`)) {
				handle.chmod = (async () => {
					throw errno("EIO");
				}) as Handle["chmod"];
			}
			return handle;
		}) as typeof fsPromises.open);
		try {
			await expect(
				writeWinBoxCdb(cdbFile, [record("one.example")], {
					expectedRevision: WINBOX_CDB_ABSENT_REVISION,
				}),
			).rejects.toMatchObject({ code: "EIO" });
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(cdbFile).exists()).toBe(false);
	});

	test("a filesystem without exclusive creates is cdb/lock-unsupported at the staging file", async () => {
		const { dir, cdbFile } = await sandbox();
		const lockFile = winBoxCdbLockPath(cdbFile);
		const realOpen = fsPromises.open;
		const spy = spyOn(fsPromises, "open").mockImplementation((async (
			...args: Parameters<typeof fsPromises.open>
		) => {
			if (args[1] === "wx") {
				throw errno("ENOTSUP");
			}
			return realOpen(...args);
		}) as typeof fsPromises.open);
		let error: unknown;
		try {
			error = await writeWinBoxCdb(cdbFile, [record("one.example")], {
				expectedRevision: WINBOX_CDB_ABSENT_REVISION,
			}).catch((caught: unknown) => caught);
		} finally {
			spy.mockRestore();
		}
		expect(error).toMatchObject({
			code: "cdb/lock-unsupported",
			context: { lockFile },
			cause: { code: "ENOTSUP" },
		});
		const { file } = (error as { context: { file: string } }).context;
		expect(file.startsWith(`${lockFile}.`)).toBe(true);
		expect(await readdir(dir)).toEqual([]);
	});
});
