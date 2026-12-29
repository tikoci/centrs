/**
 * #745: a write through a symlinked CDB (or `centrs.env`) must update the real
 * file and keep the link. Renaming over the link left the real file stale, in
 * plaintext after `devices encrypt`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	winBoxCdbLockPath,
	withWinBoxCdbLock,
} from "../../src/data/winbox-cdb-lock.ts";
import { listWinBoxCdbBackups } from "../../src/data/winbox-cdb-write.ts";
import {
	addDevice,
	CentrsError,
	encryptCdb,
	initCdb,
	loadCdb,
	removeDevice,
	setDevice,
} from "../../src/index.ts";
import { settingsSet } from "../../src/settings.ts";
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
	const base = await mkdtemp(join(tmpdir(), "centrs-cdb-symlink-"));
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
});

describe.skipIf(process.platform === "win32")(
	"a symlinked centrs.env (#745)",
	() => {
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

		test("a link to a missing file is refused, not replaced", async () => {
			const base = await mkdtemp(join(tmpdir(), "centrs-env-symlink-"));
			dirs.push(base);
			await mkdir(join(base, "tikoci"));
			const link = join(base, "tikoci", "centrs.env");
			await symlink(join(base, "missing.env"), link);
			await expect(
				settingsSet({
					attr: "format",
					value: "json",
					env: { XDG_CONFIG_HOME: base },
				}),
			).rejects.toThrow("which does not exist");
			expect(await isLink(link)).toBe(true);
		});
	},
);
