/**
 * #745: a write through a symlinked CDB (or `centrs.env`) must update the real
 * file and keep the link. Renaming over the link left the real file stale, in
 * plaintext after `devices encrypt`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	winBoxCdbLockPath,
	withWinBoxCdbLock,
} from "../../src/data/winbox-cdb-lock.ts";
import {
	listWinBoxCdbBackups,
	writeWinBoxCdb,
} from "../../src/data/winbox-cdb-write.ts";
import {
	addDevice,
	CentrsError,
	encryptCdb,
	initCdb,
	loadCdb,
	removeDevice,
	setDevice,
} from "../../src/index.ts";
import { settingsReset, settingsSet } from "../../src/settings.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

/** `home/winbox.cdb` → `store/real.cdb`, in separate directories. */
async function linkedCdb(): Promise<{
	home: string;
	store: string;
	link: string;
	real: string;
}> {
	// Real: macOS's temporary directory is behind a symlink of its own.
	const base = await realpath(
		await mkdtemp(join(tmpdir(), "centrs-cdb-symlink-")),
	);
	dirs.push(base);
	const home = join(base, "home");
	const store = join(base, "store");
	await mkdir(home);
	await mkdir(store);
	const link = join(home, "winbox.cdb");
	const real = join(store, "real.cdb");
	await initCdb({ cdbFile: real, env: HERMETIC_ENV });
	await symlink(join("..", "store", "real.cdb"), link);
	return { home, store, link, real };
}

const isLink = async (path: string) => (await lstat(path)).isSymbolicLink();
const targets = async (cdbFile: string, cdbPassword?: string) =>
	(await loadCdb({ cdbFile, cdbPassword, env: HERMETIC_ENV })).entries.map(
		(entry) => entry.target,
	);

// Creating a symlink on Windows needs a privilege CI accounts may not have.
describe.skipIf(process.platform === "win32")("a symlinked CDB (#745)", () => {
	test("add, set and remove update the real file and keep the link", async () => {
		const { home, link, real } = await linkedCdb();
		const load = () => loadCdb({ cdbFile: link, env: HERMETIC_ENV });

		await addDevice({ cdb: await load(), target: "192.0.2.1", user: "a" });
		expect(await targets(real)).toEqual(["192.0.2.1"]);
		await setDevice({ cdb: await load(), target: "192.0.2.1", user: "b" });
		expect(
			(await loadCdb({ cdbFile: real, env: HERMETIC_ENV })).entries[0]?.user,
		).toBe("b");
		await removeDevice({ cdb: await load(), target: "192.0.2.1" });
		expect(await targets(real)).toEqual([]);

		expect(await isLink(link)).toBe(true);
		expect(await readdir(home)).toEqual(["winbox.cdb"]);
	});

	test("encrypt leaves no plaintext in the real file", async () => {
		const { link, real } = await linkedCdb();
		await addDevice({
			cdb: await loadCdb({ cdbFile: link, env: HERMETIC_ENV }),
			target: "192.0.2.1",
			user: "a",
			password: "router-secret",
		});
		const result = await encryptCdb({
			cdbFile: link,
			cdbPassword: "cdb-key",
			env: HERMETIC_ENV,
		});
		expect(result.data.changed).toBe(true);
		expect((await readFile(real)).includes("router-secret")).toBe(false);
		expect(await targets(real, "cdb-key")).toEqual(["192.0.2.1"]);
		expect(await isLink(link)).toBe(true);
	});

	test("backups are beside the real file, listed from either path", async () => {
		const { store, link, real } = await linkedCdb();
		const added = await addDevice({
			cdb: await loadCdb({ cdbFile: link, env: HERMETIC_ENV }),
			target: "192.0.2.1",
			user: "a",
		});
		const backups = await listWinBoxCdbBackups(link);
		expect(backups).toHaveLength(1);
		expect(added.data.backupPath).toBe(backups[0] as string);
		expect(await readdir(store)).toHaveLength(2);
		expect(
			(await listWinBoxCdbBackups(real)).map((path) => path.split("/").at(-1)),
		).toEqual(backups.map((path) => path.split("/").at(-1)));
	});

	test("a writer on the real path and one on the link share a lock", async () => {
		const { link, real } = await linkedCdb();
		const cdb = await loadCdb({ cdbFile: link, env: HERMETIC_ENV });
		await withWinBoxCdbLock(real, async () => {
			const error = await addDevice({
				cdb,
				target: "192.0.2.1",
				user: "a",
				writeOptions: { lock: { timeoutMs: 50 } },
			}).catch((cause) => cause);
			expect(error).toBeInstanceOf(CentrsError);
			expect((error as CentrsError).code).toBe("cdb/locked");
			expect(await Bun.file(winBoxCdbLockPath(link)).exists()).toBe(false);
		});
	});

	test("a chain of links ends at the real file", async () => {
		const { home, link, real } = await linkedCdb();
		const outer = join(home, "outer.cdb");
		await symlink("winbox.cdb", outer);
		await addDevice({
			cdb: await loadCdb({ cdbFile: outer, env: HERMETIC_ENV }),
			target: "192.0.2.1",
			user: "a",
		});
		expect(await targets(real)).toEqual(["192.0.2.1"]);
		expect(await isLink(outer)).toBe(true);
		expect(await isLink(link)).toBe(true);
	});

	/** Point `link` at a byte-identical second CDB. */
	async function retarget(link: string, real: string): Promise<string> {
		const other = `${real}.other`;
		await copyFile(real, other);
		await unlink(link);
		await symlink(other, link);
		return other;
	}

	test("encrypt refuses a link moved while it waited for the lock", async () => {
		const { link, real } = await linkedCdb();
		const before = await readFile(real);
		let pending: Promise<unknown> | undefined;
		let other = "";
		const waiting = Promise.withResolvers<void>();
		await withWinBoxCdbLock(
			real,
			async () => {
				pending = encryptCdb({
					cdbFile: link,
					cdbPassword: "cdb-key",
					env: HERMETIC_ENV,
					lock: {
						// Another process, which asks this once it has resolved the link
						// and found the lock held.
						pid: process.pid + 1,
						pidScope: "test",
						isProcessAlive: () => {
							waiting.resolve();
							return true;
						},
					},
				}).catch((cause) => cause);
				await waiting.promise;
				other = await retarget(link, real);
			},
			{ pidScope: "test" },
		);
		expect(await pending).toMatchObject({
			code: "cdb/conflict",
			context: { expectedTarget: real, currentTarget: other },
		});
		expect(await readFile(real)).toEqual(before);
		expect(await readFile(other)).toEqual(before);
	});

	test("a link moved just before the publish is refused", async () => {
		const { store, link, real } = await linkedCdb();
		const cdb = await loadCdb({ cdbFile: link, env: HERMETIC_ENV });
		const before = await readFile(real);
		await expect(
			writeWinBoxCdb(link, [], {
				expectedRevision: cdb.revision,
				skipBackup: true,
				beforePublish: async () => {
					await retarget(link, real);
				},
			}),
		).rejects.toMatchObject({ code: "cdb/conflict" });
		expect(await readFile(real)).toEqual(before);
		// No temp file or lock is left.
		expect((await readdir(store)).sort()).toEqual([
			"real.cdb",
			"real.cdb.other",
		]);
	});

	test("a link left dangling during the write is a conflict too", async () => {
		const { link, real } = await linkedCdb();
		const cdb = await loadCdb({ cdbFile: link, env: HERMETIC_ENV });
		const before = await readFile(real);
		await expect(
			writeWinBoxCdb(link, [], {
				expectedRevision: cdb.revision,
				skipBackup: true,
				beforePublish: async () => {
					await unlink(link);
					await symlink("missing.cdb", link);
				},
			}),
		).rejects.toMatchObject({
			code: "cdb/conflict",
			context: { cdbFile: link, currentTarget: "missing.cdb" },
		});
		expect(await readFile(real)).toEqual(before);
	});

	test("conflict and lock errors name the path the caller gave", async () => {
		const { link, real } = await linkedCdb();
		const stale = await loadCdb({ cdbFile: link, env: HERMETIC_ENV });
		await addDevice({ cdb: stale, target: "192.0.2.1", user: "a" });
		const add = (timeoutMs?: number) =>
			addDevice({
				cdb: stale,
				target: "192.0.2.2",
				user: "a",
				writeOptions: { lock: { timeoutMs } },
			}).catch((cause) => cause as CentrsError);
		const conflict = await add();
		expect(conflict).toMatchObject({
			code: "cdb/conflict",
			context: { cdbFile: link },
		});
		const locked = await withWinBoxCdbLock(real, () => add(50));
		expect(locked).toMatchObject({
			code: "cdb/locked",
			context: { cdbFile: link, lockFile: winBoxCdbLockPath(real) },
		});
	});

	test("backups are still listed when the real file is gone", async () => {
		const { home, store, link, real } = await linkedCdb();
		await addDevice({
			cdb: await loadCdb({ cdbFile: link, env: HERMETIC_ENV }),
			target: "192.0.2.1",
			user: "a",
		});
		const outer = join(home, "outer.cdb");
		await symlink("winbox.cdb", outer);
		const backups = await listWinBoxCdbBackups(real);
		expect(backups).toHaveLength(1);
		// `jump/..` is the store only when `jump` is followed first.
		const child = join(store, "child");
		await mkdir(child);
		await symlink(child, join(home, "jump"));
		const dotted = join(home, "dotted.cdb");
		await symlink("jump/../real.cdb", dotted);
		await unlink(real);
		expect(await listWinBoxCdbBackups(link)).toEqual(backups);
		expect(await listWinBoxCdbBackups(dotted)).toEqual(backups);
		expect(await listWinBoxCdbBackups(outer)).toEqual(backups);
	});

	test("a link through a regular file is broken too", async () => {
		const { home, real } = await linkedCdb();
		const link = join(home, "through.cdb");
		await symlink(join(real, "child"), link);
		await expect(
			writeWinBoxCdb(link, [], { skipBackup: true }),
		).rejects.toMatchObject({ code: "cdb/not-found" });
	});

	test("a broken link names the link and never suggests init", async () => {
		const { link, real } = await linkedCdb();
		await unlink(real);
		const options = { cdbFile: link, env: HERMETIC_ENV };
		for (const attempt of [
			() => loadCdb(options),
			() => initCdb(options),
			() => encryptCdb({ ...options, cdbPassword: "cdb-key" }),
		]) {
			const error = await attempt().catch((cause) => cause);
			expect(error).toMatchObject({
				code: "cdb/not-found",
				context: { linkTarget: join("..", "store", "real.cdb") },
			});
			expect((error as CentrsError).remediation).not.toContain("init");
		}
		expect(await isLink(link)).toBe(true);
	});
});

describe.skipIf(process.platform === "win32")(
	"a symlinked centrs.env (#745)",
	() => {
		async function linkedSettings(target: string): Promise<{
			base: string;
			link: string;
			env: Record<string, string>;
		}> {
			const base = await mkdtemp(join(tmpdir(), "centrs-env-symlink-"));
			dirs.push(base);
			await mkdir(join(base, "tikoci"));
			const link = join(base, "tikoci", "centrs.env");
			await symlink(join(base, target), link);
			return { base, link, env: { XDG_CONFIG_HOME: base } };
		}
		const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

		test("set and reset keep a 0600 file and its backup private", async () => {
			const { base, env } = await linkedSettings("real.env");
			const real = join(base, "real.env");
			await Bun.write(real, "CENTRS_VIA=ssh\n");
			await chmod(real, 0o600);
			// A wider backup from an earlier version.
			await Bun.write(`${real}.bak`, "old");
			await chmod(`${real}.bak`, 0o644);
			const umask = process.umask(0o022);
			try {
				await settingsSet({ attr: "format", value: "json", env });
				expect(await modeOf(real)).toBe(0o600);
				expect(await modeOf(`${real}.bak`)).toBe(0o600);
				await settingsReset({ attr: "format", env });
				expect(await modeOf(real)).toBe(0o600);
				expect(await modeOf(`${real}.bak`)).toBe(0o600);
			} finally {
				process.umask(umask);
			}
		});

		test("settings set writes through the link", async () => {
			const base = await mkdtemp(join(tmpdir(), "centrs-env-symlink-"));
			dirs.push(base);
			const real = join(base, "dotfiles.env");
			await Bun.write(real, "CENTRS_VIA=ssh\n");
			await mkdir(join(base, "tikoci"));
			const link = join(base, "tikoci", "centrs.env");
			await symlink(real, link);
			await settingsSet({
				attr: "format",
				value: "json",
				env: { XDG_CONFIG_HOME: base },
			});
			expect(await readFile(real, "utf8")).toBe(
				"CENTRS_VIA=ssh\nCENTRS_FORMAT=json\n",
			);
			expect(await isLink(link)).toBe(true);
		});

		test("a read-only file can be edited, and its backup stays private", async () => {
			const { base, env } = await linkedSettings("real.env");
			const real = join(base, "real.env");
			await Bun.write(real, "CENTRS_VIA=ssh\n");
			await Bun.write(`${real}.bak`, "old");
			await chmod(real, 0o400);
			await chmod(`${real}.bak`, 0o400);
			await settingsSet({ attr: "format", value: "json", env });
			await settingsReset({ attr: "format", env });
			expect(await readFile(real, "utf8")).toBe("CENTRS_VIA=ssh\n");
			expect(await readFile(`${real}.bak`, "utf8")).toContain("FORMAT=json");
			expect(await modeOf(real)).toBe(0o400);
			expect(await modeOf(`${real}.bak`)).toBe(0o400);
			expect((await readdir(base)).sort()).toEqual([
				"real.env",
				"real.env.bak",
				"tikoci",
			]);
		});

		// Missing file, a path through a file, a link to itself, and a directory.
		test.each([
			"missing.env",
			join("real.env", "child"),
			join("tikoci", "centrs.env"),
			"tikoci",
		])("set and reset refuse a link to %s", async (target) => {
			const { base, link, env } = await linkedSettings(target);
			await Bun.write(join(base, "real.env"), "");
			for (const attempt of [
				() => settingsSet({ attr: "format", value: "json", env }),
				() => settingsReset({ attr: "format", env }),
				() => settingsReset({ env }),
			]) {
				await expect(attempt()).rejects.toMatchObject({
					code: "settings/unusable-file",
				});
			}
			expect(await isLink(link)).toBe(true);
		});
	},
);
