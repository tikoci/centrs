import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	analyzeEncryptedWinBoxCdb,
	buildWinBoxCdbEntryRecord,
	decodeWinBoxCdbEntries,
	decodeWinBoxCdbEntry,
	decryptWinBoxCdb,
	encodeOpenWinBoxCdb,
	encodeWinBoxCdbRecord,
	encryptWinBoxCdb,
	nextWinBoxCdbRowId,
	parseWinBoxCdb,
	parseWinBoxCdbRecord,
	WINBOX_CDB_ENCRYPTED_SALT_LENGTH,
	WINBOX_CDB_SAVED_PASSWORD_FLAG,
	WinBoxCdbParseError,
	type WinBoxCdbRecord,
	WinBoxCdbWrongPasswordError,
	winBoxCdbParseErrorContext,
} from "../../src/data/winbox-cdb.ts";

// cspell:ignore nosaved owne mygroup mycomment nopassword

const fixtureRoot = new URL("../fixtures/winbox-cdb/", import.meta.url);
// Frozen centrs encryptWinBoxCdb outputs from the two synthetic open fixtures
// below (empty and 192.0.2.1). Never regenerate these during the test.
const encryptedSamples = [
	{
		encrypted: "encrypted-min-123.cdb",
		open: "min.cdb",
		password: "123",
	},
	{
		encrypted: "encrypted-min-321.cdb",
		open: "min.cdb",
		password: "321",
	},
	{
		encrypted: "encrypted-user-with-saved-123-password-profile-none-123.cdb",
		open: "user-with-saved-123-password-profile-none.cdb",
		password: "123",
	},
	{
		encrypted: "encrypted-user-with-saved-123-password-profile-none-321.cdb",
		open: "user-with-saved-123-password-profile-none.cdb",
		password: "321",
	},
] as const;

// Encrypted by WinBox itself, so these check centrs against an independent
// writer. The first predates centrs' own encryption. The second was written by
// `centrs devices`, then edited and saved in WinBox 4.5 on macOS (#262). All
// credentials are fake.
const winBoxEncryptedSamples = [
	{
		encrypted: "encrypted-min-with-one-normal-one-romon.cdb",
		password: "123",
		targets: ["192.168.74.1", "EE:C2:EA:F1:F6:87"],
	},
	{
		encrypted: "encrypted-saved-by-winbox-4.5-test-one.cdb",
		password: "test-one",
		targets: [
			"192.0.2.10",
			"192.0.2.10",
			"192.0.2.11:18291",
			"edge1.example.net",
			"[2001:db8::5]",
			"AA:BB:CC:00:11:22",
			"192.0.2.12",
			"__default__",
			"192.0.2.99",
		],
	},
] as const;

describe("WinBox CDB", () => {
	test("parses the minimal open file", () => {
		const file = parseFixture("min.cdb");
		if (file.mode !== "open") {
			throw new Error("Expected min.cdb to parse as an open WinBox CDB.");
		}
		expect(file.records).toHaveLength(0);
	});

	test("reads and writes row ids wider than one byte", () => {
		for (const rowId of [0, 255, 256, 0xffff_ffff]) {
			const bytes = encodeOpenWinBoxCdb([
				buildWinBoxCdbEntryRecord({ rowId, target: "192.0.2.1" }),
			]);
			const file = parseWinBoxCdb(bytes);
			if (file.mode !== "open") throw new Error("Expected an open CDB.");
			const [entry] = decodeWinBoxCdbEntries(file);
			expect(entry).toMatchObject({ rowId, target: "192.0.2.1" });
			expect(encodeOpenWinBoxCdb(file.records)).toEqual(bytes);
		}
	});

	// Written by hand from the M2 grammar, not by the encoder: the row id
	// 0x12345678 (tag 1, marker 0xfe, tcode 0x08, little-endian) and the target.
	const wideRowRecord = (marker: number) =>
		Uint8Array.from([
			...[0x4d, 0x32, 0x02, 0x00, 0x00, 0x00],
			...[0x01, 0x00, marker, 0x08, 0x78, 0x56, 0x34, 0x12],
			...[0x01, 0x00, 0x00, 0x21, 0x02, 0x72, 0x31],
		]);

	test("decodes and re-encodes hand-written 32-bit row id bytes", () => {
		const bytes = wideRowRecord(0xfe);
		const record = parseWinBoxCdbRecord(bytes);
		expect(decodeWinBoxCdbEntry(record)).toMatchObject({
			rowId: 0x12345678,
			target: "r1",
		});
		expect(encodeWinBoxCdbRecord(record)).toEqual(bytes);
		const built = buildWinBoxCdbEntryRecord({
			rowId: 0x12345678,
			target: "r1",
		});
		expect(encodeWinBoxCdbRecord(built).slice(6, 21)).toEqual(bytes.slice(6));
	});

	// Saved by WinBox 4.5 (macOS) from a centrs-written file with row ids 1, 255
	// and 300. These are WinBox's bytes for those rows; the entry added in WinBox,
	// row 561, held a password and is cut from the end.
	test("reads the 32-bit row ids WinBox saves in a small file", () => {
		const file = parseFixture("saved-by-winbox-4.5-row-ids-above-255.cdb");
		if (file.mode !== "open") throw new Error("Expected an open CDB.");
		const entries = decodeWinBoxCdbEntries(file);
		expect(entries.map(({ rowId, target }) => [rowId, target])).toEqual([
			[558, "198.51.100.1"],
			[559, "198.51.100.2"],
			[560, "198.51.100.3"],
		]);
		expect(nextWinBoxCdbRowId(entries)).toBe(1);
	});

	test("a tag-1 number under another marker is not the row id", () => {
		const record = parseWinBoxCdbRecord(wideRowRecord(0x42));
		expect(() => decodeWinBoxCdbEntry(record)).toThrow(
			"missing its row-id field",
		);
	});

	test("the next row id is one no record uses", () => {
		const rows = (...ids: number[]) => ids.map((rowId) => ({ rowId }));
		expect(nextWinBoxCdbRowId([])).toBe(1);
		expect(nextWinBoxCdbRowId(rows(1, 1, 2, 5))).toBe(3);
		expect(nextWinBoxCdbRowId(rows(255))).toBe(1);
		expect(nextWinBoxCdbRowId(rows(1, 0xffff_ffff))).toBe(2);
		const full = Array.from({ length: 255 }, (_, index) => index + 1);
		expect(nextWinBoxCdbRowId(rows(...full))).toBe(256);
	});

	test("detects encrypted files without pretending to decode them", () => {
		const file = parseFixture("encrypted-min-with-one-normal-one-romon.cdb");
		expect(file.mode).toBe("encrypted");
	});

	test("summarizes encrypted payload alignment clues without pretending to decrypt", () => {
		const file = parseFixture("encrypted-min-with-one-normal-one-romon.cdb");
		if (file.mode !== "encrypted") {
			throw new Error("Expected encrypted fixture to parse as encrypted.");
		}
		const analysis = analyzeEncryptedWinBoxCdb(file, {
			maxCandidateHeaderLength: 32,
		});
		expect(analysis.payloadLength).toBe(321);
		expect(analysis.firstPayloadByte).toBe(0x83);
		expect(analysis.lastPayloadByte).toBe(0x72);
		expect(analysis.firstPayloadBytesHex).toBe(
			"83 44 56 52 03 82 51 98 1d 1e 8c 51 19 4c 3f c8",
		);
		expect(analysis.lastPayloadBytesHex).toBe(
			"ca 6f a2 39 56 3e a9 10 c9 53 a6 c9 b6 d1 1c 72",
		);
		expect(analysis.alignmentCandidates).toContainEqual({
			blockSize: 16,
			payloadRemainder: 1,
			candidateHeaderLengths: [1, 17],
		});
	});

	test("decodes representative entry fields from the synthetic fixtures", () => {
		const file = parseFixture(
			"user-with-saved-123-password-profile-own-with-group-mygroup-with-comment-mycomment.cdb",
		);
		if (file.mode !== "open") {
			throw new Error("Expected representative fixture to parse as open.");
		}
		const [entry] = decodeWinBoxCdbEntries(file);
		if (!entry) {
			throw new Error("Expected representative fixture to contain one entry.");
		}
		expect(entry.rowId).toBe(6);
		expect(entry.target).toBe("192.0.2.1");
		expect(entry.user).toBe("user");
		expect(entry.password).toBe("123");
		expect(entry.session).toBe("");
		expect(entry.group).toBe("mygroup");
		expect(entry.comment).toBe("mycomment");
		expect(entry.commentMirror).toBe("mycomment");
		expect(entry.profile).toBe("<own>");
		expect(entry.savedPassword).toBe(true);
	});

	test("round-trips every open fixture byte-for-byte", () => {
		for (const name of openFixtureNames) {
			const bytes = readFixture(name);
			const file = parseWinBoxCdb(bytes);
			if (file.mode !== "open") {
				throw new Error(`Expected ${name} to parse as an open WinBox CDB.`);
			}
			expect(encodeOpenWinBoxCdb(file.records)).toEqual(bytes);
		}
	});

	test("builds a new open CDB record and preserves its modeled fields", () => {
		const record = buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "198.51.100.10",
			user: "writer",
			password: "secret",
			comment: "generated",
			group: "lab",
			profile: "<own>",
			savedPassword: true,
		});

		const bytes = encodeOpenWinBoxCdb([record]);
		const file = parseWinBoxCdb(bytes);
		if (file.mode !== "open") {
			throw new Error("Expected generated file to parse as open.");
		}
		const [entry] = decodeWinBoxCdbEntries(file);
		if (!entry) {
			throw new Error("Expected generated file to contain one entry.");
		}
		expect(entry.rowId).toBe(1);
		expect(entry.target).toBe("198.51.100.10");
		expect(entry.user).toBe("writer");
		expect(entry.password).toBe("secret");
		expect(entry.session).toBe("");
		expect(entry.comment).toBe("generated");
		expect(entry.commentMirror).toBe("generated");
		expect(entry.group).toBe("lab");
		expect(entry.profile).toBe("<own>");
		expect(entry.flags).toBe(WINBOX_CDB_SAVED_PASSWORD_FLAG);
	});

	test("keeps known extra fields like session and preserves unknown string fields", () => {
		const record = buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "203.0.113.50",
			user: "extra",
			session: "session-01",
			comment: "with extras",
			group: "extras",
			profile: "<own>",
			extraFields: [{ tag: 15, marker: 0x00, tcode: 0x21, value: "custom" }],
		});

		const bytes = encodeOpenWinBoxCdb([record]);
		const file = parseWinBoxCdb(bytes);
		if (file.mode !== "open") {
			throw new Error("Expected extra-field file to parse as open.");
		}
		const [entry] = decodeWinBoxCdbEntries(file);
		if (!entry) {
			throw new Error("Expected extra-field file to contain one entry.");
		}
		expect(entry.session).toBe("session-01");
		expect(findField(file.records[0], 15)?.value).toBe("custom");
		expect(encodeOpenWinBoxCdb(file.records)).toEqual(bytes);
	});

	test("supports both short and long string encodings", () => {
		const comment255 = "x".repeat(255);
		const shortRecord = buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "203.0.113.60",
			user: "long",
			comment: comment255,
			profile: "<own>",
		});

		const shortBytes = encodeOpenWinBoxCdb([shortRecord]);
		const shortFile = parseWinBoxCdb(shortBytes);
		if (shortFile.mode !== "open") {
			throw new Error("Expected long-string file to parse as open.");
		}
		const [shortEntry] = decodeWinBoxCdbEntries(shortFile);
		if (!shortEntry) {
			throw new Error("Expected long-string file to contain one entry.");
		}
		expect(shortEntry.comment).toBe(comment255);
		expect(findField(shortFile.records[0], 4)?.tcode).toBe(0x21);
		expect(findField(shortFile.records[0], 9)?.tcode).toBe(0x21);

		const comment600 = "y".repeat(600);
		const longRecord = buildWinBoxCdbEntryRecord({
			rowId: 1,
			target: "203.0.113.61",
			user: "longer",
			comment: comment600,
			profile: "<own>",
		});

		const longBytes = encodeOpenWinBoxCdb([longRecord]);
		const longFile = parseWinBoxCdb(longBytes);
		if (longFile.mode !== "open") {
			throw new Error("Expected long-string file to parse as open.");
		}
		const [longEntry] = decodeWinBoxCdbEntries(longFile);
		if (!longEntry) {
			throw new Error("Expected long-string file to contain one entry.");
		}
		expect(longEntry.comment).toBe(comment600);
		expect(findField(longFile.records[0], 4)?.tcode).toBe(0x20);
		expect(findField(longFile.records[0], 9)?.tcode).toBe(0x20);
		expect(encodeOpenWinBoxCdb(longFile.records)).toEqual(longBytes);

		expect(() =>
			encodeOpenWinBoxCdb([
				buildWinBoxCdbEntryRecord({
					rowId: 1,
					target: "203.0.113.62",
					user: "too-long",
					comment: "z".repeat(65536),
				}),
			]),
		).toThrow("exceeds 65535 bytes");
	});

	test("preserves an unknown-tcode field as a rawTail and round-trips it", () => {
		// Synthesize a record whose tail is a known string field (tag 4, tcode
		// 0x21, value "hi") wire-encoded by hand, then prefixed with an unknown
		// tcode field (tag 42, tcode 0x77) that carries 3 opaque bytes. Because
		// the decoder doesn't know the length of 0x77, it must capture *both*
		// the 3 opaque bytes and the trailing known field as one rawTail blob.
		const knownStringField = Uint8Array.from([
			0x04, 0x00, 0x00, 0x21, 0x02, 0x68, 0x69,
		]);
		const unknownPrefix = Uint8Array.from([0x2a, 0x00, 0x00, 0x77]);
		const unknownPayload = Uint8Array.from([0xaa, 0xbb, 0xcc]);
		const recordBody = new Uint8Array(
			unknownPrefix.length + unknownPayload.length + knownStringField.length,
		);
		recordBody.set(unknownPrefix, 0);
		recordBody.set(unknownPayload, unknownPrefix.length);
		recordBody.set(
			knownStringField,
			unknownPrefix.length + unknownPayload.length,
		);

		// recordMagic 'M2' + declaredFieldCount=2 + flags=0 + body
		const header = Uint8Array.from([0x4d, 0x32, 0x02, 0x00, 0x00, 0x00]);
		const recordBytes = new Uint8Array(header.length + recordBody.length);
		recordBytes.set(header, 0);
		recordBytes.set(recordBody, header.length);

		// openMagic + record-length prefix + record
		const openMagic = Uint8Array.from([0x0d, 0xf0, 0x1d, 0xc0]);
		const recordLen = Uint8Array.from([
			recordBytes.length & 0xff,
			(recordBytes.length >>> 8) & 0xff,
			(recordBytes.length >>> 16) & 0xff,
			(recordBytes.length >>> 24) & 0xff,
		]);
		const fileBytes = new Uint8Array(
			openMagic.length + recordLen.length + recordBytes.length,
		);
		fileBytes.set(openMagic, 0);
		fileBytes.set(recordLen, openMagic.length);
		fileBytes.set(recordBytes, openMagic.length + recordLen.length);

		const file = parseWinBoxCdb(fileBytes);
		if (file.mode !== "open") {
			throw new Error("Expected synthetic file to parse as open.");
		}
		const record = file.records[0];
		if (!record) {
			throw new Error("Expected one record.");
		}
		// One field, because the unknown-tcode field absorbed the rest as tail.
		expect(record.fields.length).toBe(1);
		const [field] = record.fields;
		if (!field) {
			throw new Error("Expected the rawTail field.");
		}
		expect(field.tag).toBe(0x2a);
		expect(field.tcode).toBe(0x77);
		expect(field.rawTail).toBe(true);
		expect(field.value).toEqual(
			new Uint8Array([0xaa, 0xbb, 0xcc, ...knownStringField]),
		);
		expect(encodeOpenWinBoxCdb(file.records)).toEqual(fileBytes);
	});

	test("rejects encrypted analysis on open CDB input", () => {
		expect(() => analyzeEncryptedWinBoxCdb(readFixture("min.cdb"))).toThrow(
			"Expected an encrypted WinBox CDB file",
		);
	});

	test("encrypts and decrypts the minimal open CDB byte-for-byte", () => {
		const open = readFixture("min.cdb");
		const salt = new Uint8Array(WINBOX_CDB_ENCRYPTED_SALT_LENGTH).fill(0xa5);
		const encrypted = encryptWinBoxCdb(open, "123", { salt });

		expect(encrypted.length).toBe(open.length + 4 + salt.length);
		expect(Array.from(encrypted.slice(0, 4))).toEqual([0x0d, 0xf0, 0x11, 0x40]);
		expect(Array.from(encrypted.slice(4, 4 + salt.length))).toEqual(
			Array.from(salt),
		);

		const recovered = decryptWinBoxCdb(encrypted, "123");
		expect(recovered).toEqual(open);
	});

	test("round-trips every open fixture through encrypt/decrypt", () => {
		const salt = new Uint8Array(WINBOX_CDB_ENCRYPTED_SALT_LENGTH);
		for (let i = 0; i < salt.length; i += 1) salt[i] = (i * 17) & 0xff;
		for (const name of openFixtureNames) {
			const open = readFixture(name);
			const encrypted = encryptWinBoxCdb(open, "centrs-test", { salt });
			const recovered = decryptWinBoxCdb(encrypted, "centrs-test");
			expect(recovered).toEqual(open);
		}
	});

	test("treats empty-string password as a valid encryption mode", () => {
		const open = readFixture("user-with-saved-123-password-profile-none.cdb");
		const salt = new Uint8Array(WINBOX_CDB_ENCRYPTED_SALT_LENGTH).fill(0x5c);
		const encrypted = encryptWinBoxCdb(open, "", { salt });
		const recovered = decryptWinBoxCdb(encrypted, "");
		expect(recovered).toEqual(open);
	});

	test("rejects the wrong password via the embedded open-magic check", () => {
		const open = readFixture("user-with-saved-123-password-profile-none.cdb");
		const salt = new Uint8Array(WINBOX_CDB_ENCRYPTED_SALT_LENGTH).fill(0x42);
		const encrypted = encryptWinBoxCdb(open, "right", { salt });
		expect(() => decryptWinBoxCdb(encrypted, "wrong")).toThrow(
			WinBoxCdbWrongPasswordError,
		);
	});

	test("uses a fresh random salt per encryption when none is supplied", () => {
		const open = readFixture("min.cdb");
		const a = encryptWinBoxCdb(open, "x");
		const b = encryptWinBoxCdb(open, "x");
		expect(a).not.toEqual(b);
		expect(decryptWinBoxCdb(a, "x")).toEqual(open);
		expect(decryptWinBoxCdb(b, "x")).toEqual(open);
	});

	test("rejects salts that are not exactly 32 bytes", () => {
		const open = readFixture("min.cdb");
		expect(() =>
			encryptWinBoxCdb(open, "x", { salt: new Uint8Array(16) }),
		).toThrow("salt must be exactly 32 bytes");
	});

	test("rejects encrypting bytes that do not start with the open magic", () => {
		expect(() => encryptWinBoxCdb(new Uint8Array([0, 0, 0, 0]), "x")).toThrow(
			"must start with the open magic",
		);
	});

	for (const sample of encryptedSamples) {
		test(`decrypts ${sample.encrypted} to its exact open fixture`, () => {
			const encrypted = readFixture(sample.encrypted);
			const plaintext = decryptWinBoxCdb(encrypted, sample.password);
			expect(plaintext).toEqual(readFixture(sample.open));
			expect(parseWinBoxCdb(plaintext).mode).toBe("open");
		});
		test(`reproduces ${sample.encrypted} with its original salt`, () => {
			const encrypted = readFixture(sample.encrypted);
			const salt = encrypted.slice(4, 4 + WINBOX_CDB_ENCRYPTED_SALT_LENGTH);
			expect(
				encryptWinBoxCdb(readFixture(sample.open), sample.password, { salt }),
			).toEqual(encrypted);
		});
	}

	for (const sample of winBoxEncryptedSamples) {
		test(`reads and reproduces ${sample.encrypted}, saved by WinBox`, () => {
			const encrypted = readFixture(sample.encrypted);
			const file = parseWinBoxCdb(decryptWinBoxCdb(encrypted, sample.password));
			if (file.mode !== "open") {
				throw new Error(`Expected ${sample.encrypted} to decrypt as open.`);
			}
			expect(decodeWinBoxCdbEntries(file).map((entry) => entry.target)).toEqual(
				[...sample.targets],
			);
			const salt = encrypted.slice(4, 4 + WINBOX_CDB_ENCRYPTED_SALT_LENGTH);
			expect(
				encryptWinBoxCdb(encodeOpenWinBoxCdb(file.records), sample.password, {
					salt,
				}),
			).toEqual(encrypted);
			expect(() => decryptWinBoxCdb(encrypted, "wrong")).toThrow(
				WinBoxCdbWrongPasswordError,
			);
		});
	}

	// The open copy of this list was committed with it, before centrs could
	// encrypt, so neither side of the comparison comes from centrs.
	test("matches the open copy of a WinBox-encrypted file byte for byte", () => {
		const encrypted = readFixture(
			"encrypted-min-with-one-normal-one-romon.cdb",
		);
		const open = readFixture(
			"romon-mac-saved-with-no-password-enabled-with-winbox-proxy-using-claude-saved.cdb",
		);
		const salt = encrypted.slice(4, 4 + WINBOX_CDB_ENCRYPTED_SALT_LENGTH);
		expect(decryptWinBoxCdb(encrypted, "123")).toEqual(open);
		expect(encryptWinBoxCdb(open, "123", { salt })).toEqual(encrypted);
	});

	test("keeps centrs entries and WinBox edits after a WinBox 4.5 save", () => {
		const file = parseWinBoxCdb(
			decryptWinBoxCdb(
				readFixture("encrypted-saved-by-winbox-4.5-test-one.cdb"),
				"test-one",
			),
		);
		if (file.mode !== "open") {
			throw new Error("Expected the WinBox 4.5 sample to decrypt as open.");
		}
		const entries = decodeWinBoxCdbEntries(file);
		const find = (target: string) =>
			entries.find((entry) => entry.target === target);
		expect(find("[2001:db8::5]")).toMatchObject({
			user: "admin",
			password: "pw-v6",
			group: "v6",
			savedPassword: true,
		});
		expect(find("192.0.2.12")).toMatchObject({
			comment: "edited in winbox",
			commentMirror: "edited in winbox",
			savedPassword: false,
		});
		expect(find("192.0.2.99")).toMatchObject({
			user: "wb",
			password: "wb-pass",
			savedPassword: true,
		});
	});
});

const OPEN_MAGIC = Uint8Array.from([0x0d, 0xf0, 0x1d, 0xc0]);

function captureParseError(fn: () => unknown): WinBoxCdbParseError {
	try {
		fn();
	} catch (error) {
		if (error instanceof WinBoxCdbParseError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected a WinBoxCdbParseError to be thrown.");
}

describe("WinBox CDB parse errors carry structural context", () => {
	test("unsupported file magic reports kind/structure", () => {
		const error = captureParseError(() =>
			parseWinBoxCdb(Uint8Array.from([0x01, 0x02, 0x03, 0x04])),
		);
		expect(error.kind).toBe("unsupported-magic");
		expect(error.structure).toBe("file-magic");
		expect(error.offset).toBe(0);
	});

	test("a record length running past the buffer underflows with offset", () => {
		// open magic + a u32 record length of 100 with no record bytes following.
		const bytes = Uint8Array.from([...OPEN_MAGIC, 0x64, 0x00, 0x00, 0x00]);
		const error = captureParseError(() => parseWinBoxCdb(bytes));
		expect(error.kind).toBe("underflow");
		expect(error.structure).toBe("slice");
		expect(error.requested).toBe(100);
		// The u32 length was consumed first, so the failing read is at offset 4.
		expect(error.offset).toBe(4);
	});

	test("a truncated record length underflows", () => {
		// open magic + a single stray byte (cannot complete the u32 length read).
		const bytes = Uint8Array.from([...OPEN_MAGIC, 0x00]);
		const error = captureParseError(() => parseWinBoxCdb(bytes));
		expect(error.kind).toBe("underflow");
		expect(error.offset).toBe(0);
	});

	test("a bad record magic reports record-magic", () => {
		const error = captureParseError(() =>
			parseWinBoxCdbRecord(Uint8Array.from([0, 0, 0, 0, 0, 0])),
		);
		expect(error.kind).toBe("record-magic");
		expect(error.structure).toBe("record-magic");
	});

	test("winBoxCdbParseErrorContext projects the structured fields", () => {
		const error = captureParseError(() =>
			parseWinBoxCdb(Uint8Array.from([...OPEN_MAGIC, 0x64, 0x00, 0x00, 0x00])),
		);
		expect(winBoxCdbParseErrorContext(error)).toEqual({
			parseKind: "underflow",
			parseOffset: 4,
			parseStructure: "slice",
			parseRequested: 100,
		});
	});

	test("returns undefined for non-parse errors", () => {
		expect(winBoxCdbParseErrorContext(new Error("nope"))).toBeUndefined();
		expect(winBoxCdbParseErrorContext("nope")).toBeUndefined();
	});
});

function parseFixture(name: string) {
	return parseWinBoxCdb(readFixture(name));
}

function readFixture(name: string): Uint8Array {
	return new Uint8Array(readFileSync(new URL(name, fixtureRoot)));
}

function findField(record: WinBoxCdbRecord | undefined, tag: number) {
	return record?.fields.find((field) => field.tag === tag);
}

const openFixtureNames = [
	"admin-nosaved-password-no-group.cdb",
	"admin-nosaved-password-profile-none.cdb",
	"admin-with-saved-empty-password-profile-none.cdb",
	"admin-with-saved-empty-password-profile-owne.cdb",
	"min.cdb",
	"romon-mac-saved-with-no-password-enabled-with-winbox-proxy-using-claude-saved.cdb",
	"romon-mac-saved-with-winbox-proxy-using-claude-saved-with-password.cdb",
	"saved-by-winbox-4.5-row-ids-above-255.cdb",
	"user-with-no-saved-password-profile-own-with-group-mygroup-with-comment-mycomment.cdb",
	"user-with-saved-123-password-profile-none.cdb",
	"user-with-saved-123-password-profile-own-with-group-mygroup-with-comment-mycomment-and-admin-nopassword-on-same-ip-address-shows-two-entries.cdb",
	"user-with-saved-123-password-profile-own-with-group-mygroup-with-comment-mycomment-and-admin-nopassword-on-same-ip-address-with-saved-password-on-admin-shows-two-entries.cdb",
	"user-with-saved-123-password-profile-own-with-group-mygroup-with-comment-mycomment-and-admin-nopassword-on-same-ip-address-with-saved-password-with-comments-with-group-on-admin-shows-two-entries.cdb",
	"user-with-saved-123-password-profile-own-with-group-mygroup-with-comment-mycomment.cdb",
	"user-with-saved-123-password-profile-own-with-group-mygroup.cdb",
	"user-with-saved-123-password-profile-own.cdb",
	"using-mac-address-no-saved-password-no-group-no-comments.cdb",
	"using-mac-address-no-saved-password.cdb",
	"using-mac-address-with-saved-password.cdb",
] as const;
