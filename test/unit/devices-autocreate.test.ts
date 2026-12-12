import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWinBoxCdbOpen, parseWinBoxCdb } from "../../src/data/winbox-cdb.ts";
import { addDevice, loadCdb } from "../../src/devices.ts";
import type { CentrsError } from "../../src/errors.ts";

const posixModes = process.platform !== "win32";

describe("default CDB on first run (#690)", () => {
	test("a read of a missing default CDB is empty and writes nothing", async () => {
		const home = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const cdb = await loadCdb({ env: { HOME: home } });
			expect(cdb.entries).toEqual([]);
			expect(cdb.revision).toBe("absent");
			expect(cdb.warnings).toEqual([]);
			expect(await Bun.file(join(home, ".config")).exists()).toBe(false);
			expect(
				await Bun.file(join(home, ".config/tikoci/winbox.cdb")).exists(),
			).toBe(false);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("a configured CDB key file is not read, and leaves nothing behind", async () => {
		const home = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const env = {
				HOME: home,
				CENTRS_CDB_PASSWORD_FILE: join(home, "missing-key"),
			};
			const cdb = await loadCdb({ env });
			expect(cdb.entries).toEqual([]);
			expect(cdb.warnings).toEqual([]);
			expect(
				await Bun.file(join(home, ".config/tikoci/winbox.cdb")).exists(),
			).toBe(false);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("the first add creates an open CDB when no key is configured", async () => {
		const home = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const env = { HOME: home };
			const added = await addDevice({
				cdb: await loadCdb({ env }),
				target: "192.0.2.1",
				user: "robot",
			});
			const created = added.warnings.find((w) => w.code === "cdb/created");
			expect(created?.context?.["encrypted"]).toBe(false);
			const path = join(home, ".config/tikoci/winbox.cdb");
			expect(isWinBoxCdbOpen(await bytesOf(path))).toBe(true);
			if (posixModes) expect((await stat(path)).mode & 0o777).toBe(0o600);

			const reread = await loadCdb({ env });
			expect(reread.entries.map((entry) => entry.target)).toEqual([
				"192.0.2.1",
			]);
			const again = await addDevice({
				cdb: reread,
				target: "192.0.2.2",
				user: "robot",
			});
			expect(again.warnings.some((w) => w.code === "cdb/created")).toBe(false);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("the first add encrypts the new CDB with a configured key file", async () => {
		const home = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const keyFile = join(home, "cdb-key");
			await Bun.write(keyFile, "first-key\n");
			const env = { HOME: home, CENTRS_CDB_PASSWORD_FILE: keyFile };
			const added = await addDevice({
				cdb: await loadCdb({ env }),
				target: "192.0.2.1",
				user: "robot",
			});
			const created = added.warnings.find((w) => w.code === "cdb/created");
			expect(created?.context?.["encrypted"]).toBe(true);
			const path = join(home, ".config/tikoci/winbox.cdb");
			expect(parseWinBoxCdb(await bytesOf(path)).mode).toBe("encrypted");

			const reread = await loadCdb({ env });
			expect(reread.encrypted).toBe(true);
			expect(reread.entries.map((entry) => entry.target)).toEqual([
				"192.0.2.1",
			]);
			await expect(loadCdb({ env: { HOME: home } })).rejects.toMatchObject({
				code: "cdb/password-required",
			});
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("an empty configured key refuses the first add and writes nothing", async () => {
		const home = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const keyFile = join(home, "cdb-key");
			await Bun.write(keyFile, "");
			const env = { HOME: home, CENTRS_CDB_PASSWORD_FILE: keyFile };
			await expect(
				addDevice({
					cdb: await loadCdb({ env }),
					target: "192.0.2.1",
					user: "robot",
				}),
			).rejects.toMatchObject({ code: "cdb/password-unavailable" });
			expect(
				await Bun.file(join(home, ".config/tikoci/winbox.cdb")).exists(),
			).toBe(false);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test.skipIf(!posixModes)(
		"directories centrs creates are 0700 even under umask 0 (#689)",
		async () => {
			const home = await mkdtemp(join(tmpdir(), "centrs-home-"));
			const previous = process.umask(0);
			try {
				await addDevice({
					cdb: await loadCdb({ env: { HOME: home } }),
					target: "192.0.2.1",
					user: "robot",
				});
				for (const dir of [".config", ".config/tikoci"]) {
					expect((await stat(join(home, dir))).mode & 0o777).toBe(0o700);
				}
			} finally {
				process.umask(previous);
				await rm(home, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(!posixModes)(
		"an existing directory keeps its mode (#689)",
		async () => {
			const home = await mkdtemp(join(tmpdir(), "centrs-home-"));
			try {
				await mkdir(join(home, ".config"), { mode: 0o755 });
				await chmod(join(home, ".config"), 0o755);
				await addDevice({
					cdb: await loadCdb({ env: { HOME: home } }),
					target: "192.0.2.1",
					user: "robot",
				});
				expect((await stat(join(home, ".config"))).mode & 0o777).toBe(0o755);
				expect((await stat(join(home, ".config/tikoci"))).mode & 0o777).toBe(
					0o700,
				);
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		},
	);
});

async function bytesOf(path: string): Promise<Uint8Array> {
	return new Uint8Array(await Bun.file(path).arrayBuffer());
}

describe("explicit CDB paths", () => {
	test("still errors for an explicit missing --cdb-file path", async () => {
		const dir = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const missing = join(dir, "nope.cdb");
			let caught: CentrsError | undefined;
			try {
				await loadCdb({ cdbFile: missing, env: {} });
			} catch (error) {
				caught = error as CentrsError;
			}
			expect(caught?.code).toBe("cdb/not-found");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("still errors for an explicit missing CENTRS_CDB_FILE path", async () => {
		const dir = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const missing = join(dir, "nope.cdb");
			let caught: CentrsError | undefined;
			try {
				await loadCdb({ env: { CENTRS_CDB_FILE: missing } });
			} catch (error) {
				caught = error as CentrsError;
			}
			expect(caught?.code).toBe("cdb/not-found");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("surfaces cdb/parse-failed with parse context for a corrupt CDB", async () => {
		const dir = await mkdtemp(join(tmpdir(), "centrs-home-"));
		try {
			const corrupt = join(dir, "corrupt.cdb");
			// open magic + a u32 record length of 100 with no record bytes: the
			// codec underflows reading the claimed record slice.
			await Bun.write(
				corrupt,
				Uint8Array.from([0x0d, 0xf0, 0x1d, 0xc0, 0x64, 0x00, 0x00, 0x00]),
			);
			let caught: CentrsError | undefined;
			try {
				await loadCdb({ cdbFile: corrupt, env: {} });
			} catch (error) {
				caught = error as CentrsError;
			}
			expect(caught?.code).toBe("cdb/parse-failed");
			expect(caught?.context?.["parseKind"]).toBe("underflow");
			expect(caught?.context?.["parseStructure"]).toBe("slice");
			expect(caught?.context?.["parseRequested"]).toBe(100);
			expect(caught?.context?.["cdbFile"]).toBe(corrupt);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
