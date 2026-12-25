import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mapRouterOsError } from "../../src/core/routeros-errors.ts";
import {
	type ApiReply,
	attributeWord,
	byteStringBytes,
	challengeResponse,
	decodeLength,
	decodeWord,
	encodeLength,
	encodeSentence,
	encodeWord,
	isNativeAuthFailure,
	type NativeApiByteSink,
	NativeApiSession,
	parseReply,
	readAttribute,
	SentenceReader,
} from "../../src/protocols/native-api.ts";

function hex(bytes: Uint8Array): string {
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

describe("native-api length encoding", () => {
	const vectors: Array<{ length: number; bytes: number[] }> = [
		{ length: 0x00, bytes: [0x00] },
		{ length: 0x01, bytes: [0x01] },
		{ length: 0x7f, bytes: [0x7f] },
		{ length: 0x80, bytes: [0x80, 0x80] },
		{ length: 0x87, bytes: [0x80, 0x87] },
		{ length: 0x3fff, bytes: [0xbf, 0xff] },
		{ length: 0x4000, bytes: [0xc0, 0x40, 0x00] },
		{ length: 0x4321, bytes: [0xc0, 0x43, 0x21] },
		{ length: 0x1fffff, bytes: [0xdf, 0xff, 0xff] },
		{ length: 0x200000, bytes: [0xe0, 0x20, 0x00, 0x00] },
		{ length: 0x2acdef, bytes: [0xe0, 0x2a, 0xcd, 0xef] },
		{ length: 0xfffffff, bytes: [0xef, 0xff, 0xff, 0xff] },
		{ length: 0x10000080, bytes: [0xf0, 0x10, 0x00, 0x00, 0x80] },
	];

	for (const { length, bytes } of vectors) {
		test(`encodes 0x${length.toString(16)}`, () => {
			expect(hex(encodeLength(length))).toBe(hex(Uint8Array.from(bytes)));
		});

		test(`round-trips 0x${length.toString(16)}`, () => {
			const encoded = encodeLength(length);
			const decoded = decodeLength(encoded, 0);
			expect(decoded).not.toBeNull();
			expect(decoded?.value).toBe(length);
			expect(decoded?.size).toBe(encoded.length);
		});
	}

	test("rejects negative lengths", () => {
		expect(() => encodeLength(-1)).toThrow();
	});

	test("rejects lengths beyond the 32-bit limit", () => {
		expect(() => encodeLength(0x100000000)).toThrow();
	});

	test("encodes the 4-byte boundary 0x0fffffff", () => {
		expect(hex(encodeLength(0x0fffffff))).toBe(
			hex(Uint8Array.of(0xef, 0xff, 0xff, 0xff)),
		);
		expect(decodeLength(encodeLength(0x0fffffff), 0)?.value).toBe(0x0fffffff);
	});

	test("round-trips the 5-byte value 0xffffffff", () => {
		const encoded = encodeLength(0xffffffff);
		expect(encoded[0]).toBe(0xf0);
		expect(decodeLength(encoded, 0)?.value).toBe(0xffffffff);
	});

	test("decodeLength returns null when prefix incomplete", () => {
		// 0xC0 starts a 3-byte prefix; only one byte available.
		expect(decodeLength(Uint8Array.of(0xc0), 0)).toBeNull();
	});

	test("decodeLength returns null at end of buffer", () => {
		expect(decodeLength(new Uint8Array(0), 0)).toBeNull();
	});

	test("decodeLength throws on invalid descriptor", () => {
		expect(() => decodeLength(Uint8Array.of(0xf8), 0)).toThrow();
	});
});

describe("native-api word and sentence framing", () => {
	test("encodes a short word with a 1-byte prefix", () => {
		expect(hex(encodeWord("/login"))).toBe(
			hex(Uint8Array.of(0x06, 0x2f, 0x6c, 0x6f, 0x67, 0x69, 0x6e)),
		);
	});

	test("encodes UTF-8 multibyte content by byte length", () => {
		const encoded = encodeWord("é"); // 2 UTF-8 bytes
		expect(encoded[0]).toBe(0x02);
		expect(encoded.length).toBe(3);
	});

	test("sentence ends with a zero-length terminator word", () => {
		const sentence = encodeSentence(["/login"]);
		expect(sentence[sentence.length - 1]).toBe(0x00);
	});

	test("empty sentence is a single zero byte", () => {
		expect(hex(encodeSentence([]))).toBe("00");
	});

	test("round-trips a full login sentence", () => {
		const words = ["/login", "=name=admin", "=password=secret"];
		const reader = new SentenceReader();
		const sentences = reader.push(encodeSentence(words));
		expect(sentences).toHaveLength(1);
		expect(sentences[0]).toEqual(words);
	});
});

/**
 * JG-15 — attribute *value* round-trip across the codec, the worry case the
 * other transports escape but native-api does not. The API protocol is
 * length-prefix framed, not delimiter-escaped: a word is a UTF-8 byte count, so
 * any UTF-8 content — `=`, spaces, CR/LF, NUL, multibyte characters — survives
 * verbatim with no escaping. `parseReply` splits `=name=value` on the *second* `=`
 * ({@link parseReply} uses `indexOf("=", 1)`), so a value that itself contains
 * `=` is returned whole, not truncated. This pins that no caller-side trimming
 * or naive `split("=")` corrupts a value end-to-end:
 * `attributeWord → encodeSentence → SentenceReader → parseReply`.
 */
describe("native-api attribute value round-trip (JG-15)", () => {
	/** Send one `=name=value` attribute through the full codec and read it back. */
	function roundTrip(name: string, value: string): string | undefined {
		const words = ["!re", attributeWord(name, value)];
		const reader = new SentenceReader();
		const [sentence, ...rest] = reader.push(encodeSentence(words));
		expect(rest).toHaveLength(0);
		if (!sentence) throw new Error("codec decoded no sentence");
		return readAttribute(parseReply(sentence), name);
	}

	const cases: Array<[label: string, value: string]> = [
		["a value containing '=' (split on the second =)", "key1=val1=val2"],
		["an embedded RouterOS expression with =", "([/system/clock/get date]=x)"],
		["spaces (an unquoted comment)", "office uplink — do not touch"],
		["a literal CR/LF inside the value", "line1\r\nline2"],
		["a tab and other control bytes", "a\tb\x01c"],
		["a NUL byte mid-value (framing is length-prefixed)", "before\x00after"],
		["multibyte UTF-8", "café — ☃ — 日本語 — 🛰️"],
		[
			"RouterOS escapes left literal (no double-escaping)",
			'\\"quoted\\" $x \\n ;',
		],
		["leading/trailing whitespace is preserved", "  padded  "],
		["the empty value", ""],
		["a long value spanning a multi-byte length prefix", "z".repeat(0x250)],
	];

	for (const [label, value] of cases) {
		test(label, () => {
			expect(roundTrip("comment", value)).toBe(value);
		});
	}

	test("a value-less attribute (`=name=`) reads back as the empty string", () => {
		// parseReply maps both `=name=` and a bare `=name` to "".
		expect(roundTrip("disabled", "")).toBe("");
		const reader = new SentenceReader();
		const [sentence] = reader.push(encodeSentence(["!re", "=name"]));
		if (!sentence) throw new Error("codec decoded no sentence");
		expect(readAttribute(parseReply(sentence), "name")).toBe("");
	});
});

// #404, CHR-grounded on 7.23.7 + 7.24.5: native `/file/get` and `/file/read`
// words carry the file's raw bytes, and a raw byte `=contents=` word is stored
// exactly. A UTF-8 decode of those words was the loss.
describe("native-api binary words (#404)", () => {
	const bytes = Uint8Array.of(0xff, 0x80, 0x00, 0x41);
	const byteString = Buffer.from(bytes).toString("latin1");

	test("binary REST bodies preserve bytes in an ArrayBuffer-backed view", () => {
		const body: Uint8Array<ArrayBuffer> = byteStringBytes(byteString);
		expect(hex(body)).toBe("ff 80 00 41");
	});

	test("a binary word is sent as its bytes", () => {
		expect(hex(encodeWord(byteString, true))).toBe("04 ff 80 00 41");
		// Control: the text path sends the UTF-8 encoding of each code unit.
		expect(hex(encodeWord(byteString))).toBe("06 c3 bf c2 80 00 41");
	});

	test("a binary word is read back as its bytes", () => {
		const word = decodeWord(bytes, true);
		expect(hex(Buffer.from(word, "latin1"))).toBe("ff 80 00 41");
		// Control: the text path replaces each invalid byte with U+FFFD.
		expect(decodeWord(bytes)).toBe("\ufffd\ufffd\u0000A");
	});

	test("WHATWG latin1 is windows-1252, so it is not a byte decoder", () => {
		// Bun's types list only "utf-8"/"utf-16le" labels; the runtime takes any WHATWG label.
		const label = "latin1" as ConstructorParameters<typeof TextDecoder>[0];
		expect(new TextDecoder(label).decode(Uint8Array.of(0x80))).toBe("\u20ac");
		expect(decodeWord(Uint8Array.of(0x80), true)).toBe("\u0080");
	});

	test("a character above U+00FF is refused, not truncated", () => {
		expect(() => byteStringBytes("\u20ac")).toThrow(
			expect.objectContaining({ code: "internal/byte-string" }),
		);
		expect(() =>
			encodeSentence(["/file/set", "=contents=\u20ac"], true),
		).toThrow();
	});

	test("a session decodes only the binary command's replies as bytes", async () => {
		const sent: Uint8Array[] = [];
		const session = new NativeApiSession({
			sink: { write: (chunk) => void sent.push(chunk), close: () => {} },
			endpoint: "fake:8728",
		});
		const file = session.talk({
			command: "/file/read",
			attributes: { file: Buffer.from("café", "utf8").toString("latin1") },
			binary: true,
		});
		const identity = session.talk({ command: "/system/identity/print" });

		// The binary request names the file by its UTF-8 bytes.
		expect(hex(sent[0] as Uint8Array)).toContain(
			hex(Buffer.from("=file=café", "utf8")),
		);
		const reply = (words: Uint8Array[]) => {
			const out = Buffer.concat([...words, Uint8Array.of(0)]);
			session.handleData(out);
		};
		reply([
			encodeWord("!re"),
			encodeWord(`=data=${byteString}`, true),
			encodeWord(".tag=t1"),
		]);
		reply([encodeWord("!re"), encodeWord("=name=café"), encodeWord(".tag=t2")]);
		reply([encodeWord("!done"), encodeWord(".tag=t1")]);
		reply([encodeWord("!done"), encodeWord(".tag=t2")]);

		const [data] = await file;
		expect(
			hex(Buffer.from(readAttribute(data as ApiReply, "data") ?? "", "latin1")),
		).toBe("ff 80 00 41");
		const [name] = await identity;
		expect(readAttribute(name as ApiReply, "name")).toBe("café");
	});

	test("a binary command's trap message stays UTF-8 text", async () => {
		const session = new NativeApiSession({
			sink: { write: () => {}, close: () => {} },
			endpoint: "fake:8728",
		});
		const file = session.talk({ command: "/file/read", binary: true });
		for (const words of [
			["!trap", "=message=no such file café", ".tag=t1"],
			["!done", ".tag=t1"],
		]) {
			session.handleData(encodeSentence(words));
		}
		await expect(file).rejects.toMatchObject({
			context: { message: "no such file café" },
		});
	});
});

describe("native-api SentenceReader streaming", () => {
	test("reassembles a sentence split across arbitrary byte boundaries", () => {
		const sentence = encodeSentence(["!re", "=name=ether1", "=type=ether"]);
		const reader = new SentenceReader();
		const collected: string[][] = [];
		for (const byte of sentence) {
			collected.push(...reader.push(Uint8Array.of(byte)));
		}
		expect(collected).toHaveLength(1);
		expect(collected[0]).toEqual(["!re", "=name=ether1", "=type=ether"]);
		expect(reader.pending).toBe(0);
	});

	test("emits multiple sentences from one chunk", () => {
		const a = encodeSentence(["!re", "=name=ether1"]);
		const b = encodeSentence(["!done"]);
		const merged = new Uint8Array(a.length + b.length);
		merged.set(a, 0);
		merged.set(b, a.length);
		const reader = new SentenceReader();
		const sentences = reader.push(merged);
		expect(sentences).toHaveLength(2);
		expect(sentences[0]).toEqual(["!re", "=name=ether1"]);
		expect(sentences[1]).toEqual(["!done"]);
	});

	test("buffers a partial multi-byte length prefix", () => {
		const word = encodeWord("x".repeat(0x200)); // 3-byte prefix
		const reader = new SentenceReader();
		// Feed only the first prefix byte: nothing should complete.
		expect(reader.push(word.subarray(0, 1))).toHaveLength(0);
		expect(reader.pending).toBe(1);
	});
});

describe("native-api reply parsing", () => {
	test("parses =name=value attributes, splitting on the second =", () => {
		const reply = parseReply(["!re", "=.id=*1", "=name=iu=c3Eeg", "=comment="]);
		expect(reply.type).toBe("!re");
		expect(readAttribute(reply, ".id")).toBe("*1");
		expect(readAttribute(reply, "name")).toBe("iu=c3Eeg");
		expect(readAttribute(reply, "comment")).toBe("");
	});

	test("captures the .tag word", () => {
		const reply = parseReply(["!done", ".tag=t7"]);
		expect(reply.tag).toBe("t7");
	});

	test("recognizes all reply types", () => {
		expect(parseReply(["!re"]).type).toBe("!re");
		expect(parseReply(["!done"]).type).toBe("!done");
		expect(parseReply(["!trap"]).type).toBe("!trap");
		expect(parseReply(["!fatal"]).type).toBe("!fatal");
		expect(parseReply(["!empty"]).type).toBe("!empty");
	});

	test("treats an unknown head word as fatal", () => {
		expect(parseReply(["garbage"]).type).toBe("!fatal");
	});

	test("attributeWord builds =name=value", () => {
		expect(attributeWord("name", "admin")).toBe("=name=admin");
	});
});

describe("native-api challenge response", () => {
	test("matches the documented construction (00 + md5(0x00||pass||challenge))", () => {
		const password = "passTest";
		const challengeHex = "abc123";
		const expected = createHash("md5")
			.update(Buffer.from([0]))
			.update(Buffer.from(password, "utf8"))
			.update(Buffer.from(challengeHex, "hex"))
			.digest("hex");
		expect(challengeResponse(challengeHex, password)).toBe(`00${expected}`);
	});

	test("response is the literal '00' prefix plus 32 hex chars", () => {
		const response = challengeResponse("00112233445566778899aabbccddeeff", "x");
		expect(response).toHaveLength(34);
		expect(response.startsWith("00")).toBe(true);
	});
});

/** In-memory sink + scripted server for driving a session without a socket. */
class FakeTransport implements NativeApiByteSink {
	readonly sent: string[][] = [];
	closed = false;
	private readonly session: NativeApiSession;

	constructor() {
		this.session = new NativeApiSession({ sink: this, endpoint: "fake:8728" });
	}

	get apiSession(): NativeApiSession {
		return this.session;
	}

	write(bytes: Uint8Array): void {
		const reader = new SentenceReader();
		for (const sentence of reader.push(bytes)) {
			this.sent.push(sentence);
		}
	}

	close(): void {
		this.closed = true;
	}

	/** Simulate the server replying with the given sentences. */
	reply(...sentences: string[][]): void {
		for (const words of sentences) {
			this.session.handleData(encodeSentence(words));
		}
	}

	lastTag(): string {
		const last = this.sent.at(-1) ?? [];
		const tagWord = last.find((word) => word.startsWith(".tag="));
		return tagWord?.slice(".tag=".length) ?? "";
	}
}

describe("native-api session command flow", () => {
	test("collects !re records and resolves on !done", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({ command: "/interface/print" });
		const tag = transport.lastTag();
		transport.reply(
			["!re", "=name=ether1", `.tag=${tag}`],
			["!re", "=name=ether2", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		const records = await promise;
		expect(records).toHaveLength(2);
		expect(readAttribute(records[0] as ApiReply, "name")).toBe("ether1");
	});

	test("includes a !done sentence that carries attributes", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({
			command: "/system/identity/print",
		});
		const tag = transport.lastTag();
		transport.reply(["!done", "=ret=router1", `.tag=${tag}`]);
		const records = await promise;
		expect(records).toHaveLength(1);
		expect(readAttribute(records[0] as ApiReply, "ret")).toBe("router1");
	});

	test("rejects with a routeros/api-trap error", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({ command: "/bogus/print" });
		const tag = transport.lastTag();
		transport.reply(
			["!trap", "=category=0", "=message=missing =password=", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		await expect(promise).rejects.toMatchObject({ code: "routeros/api-trap" });
	});

	test("post-login traps classify under routeros/* regardless of text (#540)", async () => {
		// `/user/add name=-2` is rejected with text containing "invalid user
		// name". REST carries the same string as `detail` and maps it to
		// routeros/command-failed, so the native trap must agree — login-like
		// text after a successful login is never transport/auth-failed.
		const cases = [
			{
				message: "failure: invalid user name",
				code: "routeros/command-failed",
			},
			{
				message: "invalid user name or password (6)",
				code: "routeros/api-trap",
			},
		] as const;
		for (const { message, code } of cases) {
			const transport = new FakeTransport();
			const promise = transport.apiSession.talk({ command: "/user/add" });
			const tag = transport.lastTag();
			transport.reply(
				["!trap", "=category=6", `=message=${message}`, `.tag=${tag}`],
				["!done", `.tag=${tag}`],
			);
			await expect(promise).rejects.toMatchObject({ code });
		}
		expect(
			mapRouterOsError("failure: invalid user name", {
				transport: "rest-api",
			}).code,
		).toBe("routeros/command-failed");
	});

	test("multiplexes concurrent tagged commands", async () => {
		const transport = new FakeTransport();
		const first = transport.apiSession.talk({ command: "/a/print" });
		const firstTag = transport.lastTag();
		const second = transport.apiSession.talk({ command: "/b/print" });
		const secondTag = transport.lastTag();
		expect(firstTag).not.toBe(secondTag);
		// Reply to the second command first to prove routing by tag.
		transport.reply(["!done", "=ret=B", `.tag=${secondTag}`]);
		transport.reply(["!done", "=ret=A", `.tag=${firstTag}`]);
		expect(readAttribute((await second)[0] as ApiReply, "ret")).toBe("B");
		expect(readAttribute((await first)[0] as ApiReply, "ret")).toBe("A");
	});

	test("builds .proplist and query words", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({
			command: "/interface/print",
			proplist: ["name", "type"],
			queries: ["?type=ether"],
		});
		const tag = transport.lastTag();
		const sent = transport.sent.at(-1) ?? [];
		expect(sent).toContain("=.proplist=name,type");
		expect(sent).toContain("?type=ether");
		transport.reply(["!done", `.tag=${tag}`]);
		await promise;
	});

	test("!fatal rejects all in-flight commands", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({ command: "/a/print" });
		transport.reply(["!fatal", "=message=session terminated"]);
		await expect(promise).rejects.toMatchObject({ code: "routeros/api-fatal" });
	});

	test("!fatal keeps RouterOS's bare-word reason (CHR 7.25.1 /quit)", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({ command: "/a/print" });
		transport.reply(["!fatal", "session terminated on request"]);
		await expect(promise).rejects.toMatchObject({
			code: "routeros/api-fatal",
			context: { reason: "session terminated on request" },
		});
		const error = await promise.catch((e: unknown) => e);
		expect((error as Error).message).toContain("session terminated on request");
	});

	test("!fatal remediation says to check state before repeating a write", async () => {
		// A sent write fails with the session; its outcome is unknown, so a
		// bare "retry" could apply a non-idempotent add twice (#663 review).
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({
			command: "/ip/address/add",
			attributes: { address: "192.0.2.1/24", interface: "ether1" },
		});
		transport.reply(["!fatal", "session terminated on request"]);
		const error = (await promise.catch((e: unknown) => e)) as {
			remediation?: string;
		};
		expect(error.remediation).toContain(
			"check the device's state before repeating a write",
		);
	});

	test("transport close rejects pending commands", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.talk({ command: "/a/print" });
		transport.apiSession.handleClose();
		await expect(promise).rejects.toMatchObject({
			code: "transport/connection-closed",
		});
	});
});

describe("native-api login flow", () => {
	test("modern plaintext login succeeds on bare !done", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.login("admin", "secret");
		const tag = transport.lastTag();
		const sent = transport.sent.at(-1) ?? [];
		expect(sent[0]).toBe("/login");
		expect(sent).toContain("=name=admin");
		expect(sent).toContain("=password=secret");
		transport.reply(["!done", `.tag=${tag}`]);
		await expect(promise).resolves.toBeUndefined();
	});

	test("legacy challenge login sends a second =response= login", async () => {
		const transport = new FakeTransport();
		const challenge = "abc123";
		const promise = transport.apiSession.login("admin", "secret");
		const firstTag = transport.lastTag();
		transport.reply(["!done", `=ret=${challenge}`, `.tag=${firstTag}`]);
		// The second /login is sent on a microtask after the first resolves;
		// poll the transport until that second write actually lands.
		for (let i = 0; i < 100 && transport.sent.length < 2; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		expect(transport.sent.length).toBeGreaterThan(1);
		// Second /login carries =response=.
		const secondTag = transport.lastTag();
		const secondSent = transport.sent.at(-1) ?? [];
		expect(secondSent).toContain(
			`=response=${challengeResponse(challenge, "secret")}`,
		);
		transport.reply(["!done", `.tag=${secondTag}`]);
		await expect(promise).resolves.toBeUndefined();
	});

	test("login failure maps to transport/auth-failed", async () => {
		const transport = new FakeTransport();
		const promise = transport.apiSession.login("admin", "wrong");
		const tag = transport.lastTag();
		transport.reply(
			["!trap", "=message=invalid user name or password (6)", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		await expect(promise).rejects.toMatchObject({
			code: "transport/auth-failed",
		});
	});
});

describe("isNativeAuthFailure (login-exchange classification, #540)", () => {
	test("classifies any trap on /login as an auth failure", () => {
		// Grounded login-exchange strings, plus an unrecognized one: the
		// sentence decides, never the text.
		for (const message of [
			"could not authenticate - radius timeout (13)",
			"invalid user name or password (6)",
			"not logged in",
			"access denied",
			"bad password",
			"unexpected",
		]) {
			expect(isNativeAuthFailure("/login", message)).toBe(true);
		}
	});

	test("never classifies a post-login trap as auth, regardless of text", () => {
		for (const message of [
			"could not authenticate - radius timeout (13)",
			"invalid user name or password (6)",
			"failure: invalid user name",
			"not logged in",
			"access denied",
			"bad password",
		]) {
			expect(isNativeAuthFailure("/user/add", message)).toBe(false);
			expect(isNativeAuthFailure("/ip/address/print", message)).toBe(false);
		}
	});

	test("does not misclassify a genuine syntax/parse trap as auth", () => {
		expect(
			isNativeAuthFailure("/ip/address/print", "no such command or directory"),
		).toBe(false);
		expect(
			isNativeAuthFailure(
				"/ip/address/print",
				"syntax error (line 1 column 5)",
			),
		).toBe(false);
	});
});

describe("native-api listen() streaming", () => {
	test("a pre-aborted stream never dispatches its command", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		controller.abort();
		const generator = transport.apiSession.listen(
			{ command: "/ip/address/add", attributes: { address: "192.0.2.1/32" } },
			{ signal: controller.signal },
		);
		expect((await generator.next()).done).toBe(true);
		expect(transport.sent).toHaveLength(0);
	});
	// #402: a zero-row `print interval=` tick is an `!empty`; dropping it hid
	// that the tick happened at all. A one-shot `talk` still returns no rows.
	// #402 review: `afterStop` is decided when a reply ARRIVES, so a row that
	// was queued before the stop is not relabelled when consumed after it.
	test("marks afterStop at arrival, not at consumption", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{ signal: controller.signal },
		);
		const first = gen.next();
		const tag = transport.lastTag();
		transport.reply(["!re", "=.id=*1", `.tag=${tag}`]);
		expect(((await first).value as ApiReply).afterStop).toBeUndefined();
		transport.reply(["!re", "=.id=*2", `.tag=${tag}`]); // queued, unread
		controller.abort();
		transport.reply(
			["!trap", "=category=2", "=message=interrupted", `.tag=${tag}`],
			["!empty", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		const queued = (await gen.next()).value as ApiReply;
		expect(readAttribute(queued, ".id")).toBe("*2");
		expect(queued.afterStop).toBeUndefined();
		const drained = (await gen.next()).value as ApiReply;
		expect(drained.type).toBe("!empty");
		expect(drained.afterStop).toBe(true);
		expect((await gen.next()).done).toBe(true);
	});

	test("yields !empty to a stream but not as a talk record", async () => {
		const transport = new FakeTransport();
		const gen = transport.apiSession.listen({
			command: "/ip/firewall/raw/print",
			attributes: { interval: "1" },
		});
		const first = gen.next();
		const tag = transport.lastTag();
		transport.reply(["!empty", `.tag=${tag}`]);
		expect(((await first).value as ApiReply).type).toBe("!empty");

		const talk = transport.apiSession.talk({
			command: "/ip/firewall/raw/print",
		});
		const talkTag = transport.lastTag();
		transport.reply(
			["!empty", `.tag=${talkTag}`],
			["!done", `.tag=${talkTag}`],
		);
		expect(await talk).toEqual([]);
		await gen.return(undefined);
	});
	test("sends the listen sentence and yields !re change frames", async () => {
		const transport = new FakeTransport();
		const gen = transport.apiSession.listen({
			command: "/ip/address/listen",
		});
		const first = gen.next(); // an async generator is lazy: this triggers the send
		const tag = transport.lastTag();
		expect(transport.sent.at(-1)?.[0]).toBe("/ip/address/listen");

		transport.reply([
			"!re",
			"=.id=*1",
			"=address=198.51.100.1/32",
			`.tag=${tag}`,
		]);
		const add = await first;
		expect(add.done).toBe(false);
		expect(readAttribute(add.value as ApiReply, "address")).toBe(
			"198.51.100.1/32",
		);

		// A deletion frame carries the dead flag (CHR 7.23.1: `.dead=true`).
		const second = gen.next();
		transport.reply(["!re", "=.id=*1", "=.dead=true", `.tag=${tag}`]);
		const del = await second;
		expect(readAttribute(del.value as ApiReply, ".dead")).toBe("true");

		// Stopping the consumer cancels the listen on the wire.
		await gen.return();
		const cancelled = transport.sent.some(
			(words) => words[0] === "/cancel" && words.includes(`=tag=${tag}`),
		);
		expect(cancelled).toBe(true);
	});

	test("ends cleanly on cancel (interrupted trap then !done, no throw)", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		const gen = transport.apiSession.listen(
			{
				command: "/ip/address/listen",
			},
			{ signal: controller.signal },
		);
		const first = gen.next();
		const tag = transport.lastTag();
		transport.reply(["!re", "=address=198.51.100.1/32", `.tag=${tag}`]);
		await first;

		const next = gen.next();
		controller.abort();
		transport.reply(
			["!trap", "=category=2", "=message=interrupted", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		const end = await next;
		expect(end.done).toBe(true);
	});

	test("throws when the listen command traps with a real error", async () => {
		const transport = new FakeTransport();
		const gen = transport.apiSession.listen({ command: "/bogus/listen" });
		const first = gen.next();
		const tag = transport.lastTag();
		transport.reply(
			["!trap", "=category=0", "=message=missing =password=", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		await expect(first).rejects.toMatchObject({ code: "routeros/api-trap" });
	});

	test("fails the stream when the transport closes", async () => {
		const transport = new FakeTransport();
		const gen = transport.apiSession.listen({
			command: "/ip/address/listen",
		});
		const first = gen.next();
		transport.apiSession.handleClose();
		await expect(first).rejects.toMatchObject({
			code: "transport/connection-closed",
		});
	});

	test("an AbortSignal cancels the listen", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{ signal: controller.signal },
		);
		const first = gen.next();
		const tag = transport.lastTag();
		controller.abort();
		transport.reply(
			["!trap", "=category=2", "=message=interrupted", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		const end = await first;
		expect(end.done).toBe(true);
		expect(transport.sent.some((words) => words[0] === "/cancel")).toBe(true);
	});

	test("a peer that ignores /cancel ends the listen after cancelGraceMs (#385)", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		let unacknowledged = 0;
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{
				signal: controller.signal,
				cancelGraceMs: 50,
				onCancelUnacknowledged: () => {
					unacknowledged += 1;
				},
			},
		);
		const first = gen.next();
		await Bun.sleep(0);
		controller.abort();
		// No trap, no `!done`: without the grace bound this await never settles.
		const end = await first;
		expect(end.done).toBe(true);
		expect(unacknowledged).toBe(1);
		const cancels = transport.sent.filter((words) => words[0] === "/cancel");
		expect(cancels).toHaveLength(1);
	});

	test("a peer that ignores /cancel but keeps sending frames still ends after cancelGraceMs", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{ signal: controller.signal, cancelGraceMs: 50 },
		);
		const first = gen.next();
		const tag = transport.lastTag();
		// The peer outpaces a consumer that does I/O per frame (the CLI writes
		// each one), so the queue is never empty when the loop checks it.
		const chatter = setInterval(() => {
			for (let i = 0; i < 5; i += 1) {
				transport.reply(["!re", "=state=chatty", `.tag=${tag}`]);
			}
		}, 1);
		try {
			await first;
			controller.abort();
			const started = Date.now();
			for (;;) {
				const step = await gen.next();
				if (step.done) break;
				if (Date.now() - started > 1000) throw new Error("listen never ended");
				await Bun.sleep(2);
			}
		} finally {
			clearInterval(chatter);
		}
	});

	test("an acknowledged cancel inside the grace window is not reported as unacknowledged", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		let unacknowledged = 0;
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{
				signal: controller.signal,
				cancelGraceMs: 200,
				onCancelUnacknowledged: () => {
					unacknowledged += 1;
				},
			},
		);
		const first = gen.next();
		const tag = transport.lastTag();
		controller.abort();
		await Bun.sleep(20);
		transport.reply(
			["!trap", "=category=2", "=message=interrupted", `.tag=${tag}`],
			["!done", `.tag=${tag}`],
		);
		expect((await first).done).toBe(true);
		await Bun.sleep(250);
		expect(unacknowledged).toBe(0);
	});

	test("a cancel answered by the interrupted trap but never `!done` still ends after cancelGraceMs", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		let unacknowledged = 0;
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{
				signal: controller.signal,
				cancelGraceMs: 50,
				onCancelUnacknowledged: () => {
					unacknowledged += 1;
				},
			},
		);
		const first = gen.next();
		const tag = transport.lastTag();
		controller.abort();
		// A partial acknowledgement: the trap arrives, the terminating `!done`
		// does not, so the subscription never settles on its own.
		transport.reply([
			"!trap",
			"=category=2",
			"=message=interrupted",
			`.tag=${tag}`,
		]);
		const end = await first;
		expect(end.done).toBe(true);
		expect(unacknowledged).toBe(1);
	});

	test("a transport close after the cancel fails the listen and is not reported as an unacknowledged cancel", async () => {
		const transport = new FakeTransport();
		const controller = new AbortController();
		let unacknowledged = 0;
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{
				signal: controller.signal,
				cancelGraceMs: 50,
				onCancelUnacknowledged: () => {
					unacknowledged += 1;
				},
			},
		);
		const first = gen.next();
		controller.abort();
		transport.apiSession.handleClose();
		await expect(first).rejects.toMatchObject({
			code: "transport/connection-closed",
		});
		// The close is the terminal outcome; the timer must not fire afterwards.
		await Bun.sleep(100);
		expect(unacknowledged).toBe(0);
	});

	test("onListening fires once the listen sentence is on the wire", async () => {
		const transport = new FakeTransport();
		let listening = false;
		const gen = transport.apiSession.listen(
			{ command: "/ip/address/listen" },
			{ onListening: () => (listening = true) },
		);
		// Lazy generator: nothing is sent (or signalled) until the first pull.
		expect(listening).toBe(false);
		const first = gen.next();
		// The async-generator body runs on a microtask; let it reach the listen write.
		await Bun.sleep(10);
		expect(listening).toBe(true);
		expect(transport.sent.at(-1)?.[0]).toBe("/ip/address/listen");
		// End the listen cleanly so the generator unwinds (no dangling subscription).
		const tag = transport.lastTag();
		transport.reply(["!done", `.tag=${tag}`]);
		expect((await first).done).toBe(true);
	});
});
