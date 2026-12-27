/**
 * RouterOS native API protocol (the binary "api" service).
 *
 * Transport-side base for the `native-api` protocol id. This module is split
 * into three layers so each is independently testable:
 *
 * 1. Pure **codec** — variable-length word framing, sentence framing, and
 *    reply parsing. No IO; fully unit-testable with byte vectors.
 * 2. A **session** (`NativeApiSession`) driven over an injectable byte stream
 *    (`NativeApiByteSink`), so scripted server bytes can drive it in tests and
 *    a real socket drives it in integration.
 * 3. A thin **TCP/TLS adapter** (`connectNativeApi`) built on Bun's built-in `node:net` / `node:tls` sockets.
 *
 * Wire format grounded against the MikroTik wiki API page and the canonical
 * `go-routeros` and `librouteros` implementations. Default ports: 8728 (plain),
 * 8729 (api-ssl / TLS).
 *
 * Selection rules live in `docs/CONSTITUTION.md`; per-cell status in
 * `docs/MATRIX.md`.
 */

import { createHash } from "node:crypto";
import { createConnection, isIP } from "node:net";
import { connect as connectTls } from "node:tls";
import { mapRouterOsError } from "../core/routeros-errors.ts";
import { CentrsError } from "../errors.ts";
import { formatEndpoint } from "./endpoint.ts";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** Default plaintext native-api TCP port. */
export const NATIVE_API_PORT = 8728;
/** Default api-ssl (TLS) native-api TCP port. */
export const NATIVE_API_TLS_PORT = 8729;

/**
 * Encode a word length using RouterOS's variable-length big-endian scheme.
 *
 * | length range        | bytes | leading mask |
 * | ------------------- | ----- | ------------ |
 * | `< 0x80`            | 1     | `0xxxxxxx`   |
 * | `< 0x4000`          | 2     | `10xxxxxx`   |
 * | `< 0x200000`        | 3     | `110xxxxx`   |
 * | `< 0x10000000`      | 4     | `1110xxxx`   |
 * | `>= 0x10000000`     | 5     | `0xF0` + raw |
 */
export function encodeLength(length: number): Uint8Array {
	if (!Number.isInteger(length) || length < 0) {
		throw new CentrsError({
			code: "internal/native-api-length",
			summary: `Cannot encode a negative or non-integer word length (${length}).`,
			remediation:
				"This is a centrs bug; report it with the command that triggered it.",
		});
	}
	if (length > 0xffffffff) {
		throw new CentrsError({
			code: "internal/native-api-length",
			summary: `Word length ${length} exceeds the 32-bit RouterOS API limit.`,
			remediation:
				"This is a centrs bug; report it with the command that triggered it.",
		});
	}
	if (length < 0x80) {
		return Uint8Array.of(length);
	}
	if (length < 0x4000) {
		return Uint8Array.of((length >> 8) | 0x80, length & 0xff);
	}
	if (length < 0x200000) {
		return Uint8Array.of(
			(length >> 16) | 0xc0,
			(length >> 8) & 0xff,
			length & 0xff,
		);
	}
	if (length < 0x10000000) {
		return Uint8Array.of(
			(length >> 24) | 0xe0,
			(length >> 16) & 0xff,
			(length >> 8) & 0xff,
			length & 0xff,
		);
	}
	return Uint8Array.of(
		0xf0,
		(length >>> 24) & 0xff,
		(length >> 16) & 0xff,
		(length >> 8) & 0xff,
		length & 0xff,
	);
}

export interface DecodedLength {
	/** Decoded length value. */
	value: number;
	/** Number of prefix bytes consumed. */
	size: number;
}

/**
 * Decode a variable-length prefix starting at `offset`.
 *
 * Returns `null` when the buffer does not yet hold the full prefix (the caller
 * should wait for more bytes). Throws on an invalid leading byte.
 */
export function decodeLength(
	buffer: Uint8Array,
	offset = 0,
): DecodedLength | null {
	if (offset >= buffer.length) {
		return null;
	}
	const b0 = buffer[offset] as number;
	let size: number;
	let value: number;
	if ((b0 & 0x80) === 0x00) {
		return { value: b0, size: 1 };
	}
	if ((b0 & 0xc0) === 0x80) {
		size = 2;
		value = b0 & 0x3f;
	} else if ((b0 & 0xe0) === 0xc0) {
		size = 3;
		value = b0 & 0x1f;
	} else if ((b0 & 0xf0) === 0xe0) {
		size = 4;
		value = b0 & 0x0f;
	} else if ((b0 & 0xf8) === 0xf0) {
		size = 5;
		value = 0;
	} else {
		throw new CentrsError({
			code: "routeros/api-protocol",
			summary: `Invalid RouterOS API length descriptor 0x${b0.toString(16)}.`,
			remediation:
				"The byte stream is corrupt or not a RouterOS API service; confirm the target port speaks the native API.",
		});
	}
	if (offset + size > buffer.length) {
		return null;
	}
	for (let index = 1; index < size; index += 1) {
		value = (value << 8) | (buffer[offset + index] as number);
	}
	return { value: value >>> 0, size };
}

/**
 * The bytes of a *byte string*: a string whose code units are each one byte
 * (0–255), the shape `binary` commands carry file contents in. A code unit
 * above 0xff has no byte, and `Buffer`'s latin1 encoder would silently keep
 * only its low byte, so it is refused instead.
 */
export function byteStringBytes(value: string): Buffer<ArrayBuffer> {
	for (let index = 0; index < value.length; index += 1) {
		if (value.charCodeAt(index) > 0xff) {
			throw new CentrsError({
				code: "internal/byte-string",
				summary: `A binary RouterOS word holds a character above U+00FF at offset ${index}.`,
				remediation:
					'This is a centrs bug; a binary command must carry each byte as one code unit (Buffer#toString("latin1")).',
			});
		}
	}
	return Buffer.from(value, "latin1");
}

/**
 * Encode a single word: length prefix followed by its UTF-8 bytes, or, for a
 * `binary` word, its byte-string bytes (see {@link byteStringBytes}).
 */
export function encodeWord(word: string, binary = false): Uint8Array {
	const payload = binary ? byteStringBytes(word) : utf8Encoder.encode(word);
	const prefix = encodeLength(payload.length);
	const out = new Uint8Array(prefix.length + payload.length);
	out.set(prefix, 0);
	out.set(payload, prefix.length);
	return out;
}

/** Encode a sentence: each word framed, terminated by a zero-length word. */
export function encodeSentence(
	words: readonly string[],
	binary = false,
): Uint8Array {
	const parts = words.map((word) => encodeWord(word, binary));
	const total = parts.reduce((sum, part) => sum + part.length, 0) + 1;
	const out = new Uint8Array(total);
	let cursor = 0;
	for (const part of parts) {
		out.set(part, cursor);
		cursor += part.length;
	}
	out[cursor] = 0x00; // zero-length terminator word
	return out;
}

/**
 * Decode one received word. RouterOS sends words as raw bytes: UTF-8 for the
 * text centrs reads, but `/file` contents are arbitrary bytes, which a UTF-8
 * decode replaces with U+FFFD (#404). A `binary` word decodes as a byte string
 * through `Buffer`'s latin1, never WHATWG `TextDecoder("latin1")`, which is
 * windows-1252 and maps 0x80 to U+20AC.
 */
export function decodeWord(word: Uint8Array, binary = false): string {
	return binary
		? Buffer.from(word.buffer, word.byteOffset, word.byteLength).toString(
				"latin1",
			)
		: utf8Decoder.decode(word);
}

/**
 * Incremental sentence reader. Accumulates TCP chunks and yields whole
 * sentences as they complete. Partial words and partial length prefixes are
 * buffered until the rest of the bytes arrive.
 */
export class SentenceReader {
	private buffer: Uint8Array = new Uint8Array(0);
	private current: Uint8Array[] = [];

	/** Push a chunk and return any sentences completed by it, UTF-8 decoded. */
	push(chunk: Uint8Array): string[][] {
		return this.pushRaw(chunk).map((words) =>
			words.map((word) => decodeWord(word)),
		);
	}

	/**
	 * Push a chunk and return any completed sentences as raw word bytes, so the
	 * caller picks each sentence's decoding (see {@link decodeWord}).
	 */
	pushRaw(chunk: Uint8Array): Uint8Array[][] {
		if (chunk.length > 0) {
			const next = new Uint8Array(this.buffer.length + chunk.length);
			next.set(this.buffer, 0);
			next.set(chunk, this.buffer.length);
			this.buffer = next;
		}

		const sentences: Uint8Array[][] = [];
		let offset = 0;
		for (;;) {
			const header = decodeLength(this.buffer, offset);
			if (header === null) {
				break;
			}
			const wordStart = offset + header.size;
			const wordEnd = wordStart + header.value;
			if (header.value > 0 && wordEnd > this.buffer.length) {
				break; // word body not fully buffered yet
			}
			offset = wordEnd;
			if (header.value === 0) {
				sentences.push(this.current);
				this.current = [];
				continue;
			}
			// Copy: the buffer is re-sliced and replaced as chunks arrive.
			this.current.push(this.buffer.slice(wordStart, wordEnd));
		}

		if (offset > 0) {
			this.buffer = this.buffer.subarray(offset);
		}
		return sentences;
	}

	/** Bytes buffered but not yet consumed into a completed sentence. */
	get pending(): number {
		return this.buffer.length;
	}
}

export type ApiReplyType = "!re" | "!done" | "!trap" | "!fatal" | "!empty";

export interface ApiReply {
	/** Reply tag word (`!re`, `!done`, `!trap`, `!fatal`, `!empty`). */
	type: ApiReplyType;
	/** `=name=value` attribute words, keyed by name. */
	attributes: Record<string, string>;
	/** `.tag=` multiplexing tag, when present. */
	tag?: string;
	/** Raw words exactly as received, including the leading reply word. */
	words: readonly string[];
	/**
	 * Set by `listen()` on a reply that ARRIVED after its signal aborted (the
	 * replies a `/cancel` drains), however long it then waited in the queue.
	 */
	afterStop?: true;
}

/** Parse a raw sentence (array of words) into a structured reply. */
export function parseReply(words: readonly string[]): ApiReply {
	const head = words[0] ?? "";
	const type: ApiReplyType =
		head === "!re" ||
		head === "!done" ||
		head === "!trap" ||
		head === "!fatal" ||
		head === "!empty"
			? head
			: "!fatal";
	const attributes: Record<string, string> = {};
	let tag: string | undefined;
	for (let index = 1; index < words.length; index += 1) {
		const word = words[index] as string;
		if (word.startsWith("=")) {
			const separator = word.indexOf("=", 1);
			if (separator === -1) {
				attributes[word.slice(1)] = "";
			} else {
				attributes[word.slice(1, separator)] = word.slice(separator + 1);
			}
		} else if (word.startsWith(".tag=")) {
			tag = word.slice(".tag=".length);
		}
	}
	return { type, attributes, tag, words };
}

const TAG_PREFIX = utf8Encoder.encode(".tag=");

/** The `.tag=` value of a raw sentence; ASCII, so readable before decoding. */
function sentenceTag(words: readonly Uint8Array[]): string | undefined {
	for (let index = 1; index < words.length; index += 1) {
		const word = words[index] as Uint8Array;
		if (TAG_PREFIX.every((byte, at) => word[at] === byte)) {
			return decodeWord(word.subarray(TAG_PREFIX.length));
		}
	}
	return undefined;
}

/**
 * The reason a `!fatal` gives. RouterOS 7.25.1 sends it as a bare word after
 * the reply word (`!fatal` `session terminated on request` on `/quit`), not as
 * `=message=`; both shapes are read.
 */
export function fatalReason(reply: ApiReply): string | undefined {
	const message = readAttribute(reply, "message");
	if (message) return message;
	const bare = reply.words
		.slice(1)
		.filter((word) => !word.startsWith("=") && !word.startsWith("."));
	return bare.length > 0 ? bare.join(" ") : undefined;
}

/** Read an attribute by name (variable key avoids index-signature pitfalls). */
export function readAttribute(
	reply: ApiReply,
	name: string,
): string | undefined {
	return reply.attributes[name];
}

/**
 * Classify a native-API `!trap` as an authentication failure.
 *
 * Only the login exchange (`/login`) can fail authentication: a trap there
 * means bad credentials (or a dead RADIUS backend), whatever its text —
 * grounded on live RouterOS CHR output ("invalid user name or password",
 * "could not authenticate - radius timeout"). Traps from any later sentence
 * are RouterOS command answers and classify under `routeros/*` regardless of
 * text: matching login-like words on every command misreported `/user/add
 * name=-2` ("invalid user name") as an auth failure though login had succeeded
 * (#540), while REST mapped the same string to `routeros/command-failed`.
 */
export function isNativeAuthFailure(
	command: string,
	_message: string,
): boolean {
	return command === "/login";
}

/**
 * Compute the legacy (pre-6.43) login response from a hex challenge.
 *
 * `response = "00" + md5( 0x00 || password || rawChallenge )` where
 * `rawChallenge` is the challenge hex string decoded to bytes.
 */
export function challengeResponse(
	challengeHex: string,
	password: string,
): string {
	const challenge = Buffer.from(challengeHex, "hex");
	const hash = createHash("md5");
	hash.update(Buffer.from([0]));
	hash.update(Buffer.from(password, "utf8"));
	hash.update(challenge);
	return `00${hash.digest("hex")}`;
}

/**
 * Build an API command word `=name=value` attribute word.
 *
 * The value needs **no escaping**: words are length-prefix framed on the wire
 * ({@link encodeWord} UTF-8-encodes by byte length), so any UTF-8 content — `=`,
 * spaces, CR/LF, NUL, multibyte characters — passes through verbatim, and
 * {@link parseReply} splits on the *second* `=` so a value that contains `=` is
 * read back whole. Round-trip pinned in `test/unit/native-api.test.ts`
 * ("attribute value round-trip (JG-15)").
 */
export function attributeWord(name: string, value: string): string {
	return `=${name}=${value}`;
}

/** Sink the session writes encoded sentences to. */
export interface NativeApiByteSink {
	/** Write raw bytes to the transport. */
	write(bytes: Uint8Array): void;
	/** Close the transport. */
	close(): void;
}

export interface NativeApiCommand {
	/** RouterOS path/command word, e.g. `/system/resource/print`. */
	command: string;
	/** `=name=value` attributes. */
	attributes?: Record<string, string>;
	/** `?query` words (already including the leading `?`). */
	queries?: readonly string[];
	/** `.proplist` restriction (comma-joined when an array). */
	proplist?: readonly string[] | string;
	/**
	 * Every word, sent and received, is a byte string (see
	 * {@link byteStringBytes}), not UTF-8 text. Only `transfer`'s `/file`
	 * contents need it (#404); a non-ASCII value such as a file name must be
	 * passed as its UTF-8 byte string.
	 */
	binary?: boolean;
}

interface PendingCommand {
	command: string;
	binary: boolean;
	records: ApiReply[];
	trap?: ApiReply;
	resolve: (replies: ApiReply[]) => void;
	reject: (error: CentrsError) => void;
}

/**
 * An incremental command subscription. Unlike {@link PendingCommand} it never
 * buffers to a single resolve — each `!re` is pushed to the consumer as it
 * arrives, and ends on natural `!done`, acknowledged cancellation, or failure.
 */
interface StreamingSubscription {
	command: string;
	/** An `!re` row or an `!empty` reply arrived. */
	push: (reply: ApiReply) => void;
	/** An `!trap` arrived (an `interrupted` trap is the normal `/cancel` path). */
	trap: (reply: ApiReply) => void;
	/** `!done` arrived — the listen closed. */
	settle: (reply: ApiReply) => void;
	/** `!fatal` or transport closure — the stream cannot continue. */
	fail: (error: CentrsError) => void;
}

/** A `/cancel`'s `interrupted` trap (category 2) is the expected end of a listen, not an error. */
function isInterruptedTrap(trap: ApiReply): boolean {
	const message = readAttribute(trap, "message") ?? "";
	return (
		/interrupted/i.test(message) || readAttribute(trap, "category") === "2"
	);
}

export interface NativeApiSessionOptions {
	sink: NativeApiByteSink;
	/** Host/port label used in error envelopes. */
	endpoint?: string;
}

/**
 * Stateful native API session over an injectable byte sink.
 *
 * Multiplexes commands with `.tag=` so concurrent `talk()` calls route their
 * `!re`/`!done`/`!trap` replies back to the right caller. Feed inbound bytes
 * via {@link handleData} and transport closure via {@link handleClose}.
 */
export class NativeApiSession {
	private readonly sink: NativeApiByteSink;
	private readonly endpoint: string;
	private readonly reader = new SentenceReader();
	private readonly pending = new Map<string, PendingCommand>();
	private readonly subscriptions = new Map<string, StreamingSubscription>();
	private tagCounter = 0;
	private closed = false;
	private closeError: CentrsError | undefined;

	constructor(options: NativeApiSessionOptions) {
		this.sink = options.sink;
		this.endpoint = options.endpoint ?? "the RouterOS API service";
	}

	/** Feed inbound transport bytes into the parser. */
	handleData(chunk: Uint8Array): void {
		let sentences: Uint8Array[][];
		try {
			sentences = this.reader.pushRaw(chunk);
		} catch (error) {
			this.failAll(
				error instanceof CentrsError
					? error
					: new CentrsError({
							code: "routeros/api-protocol",
							summary: "Failed to parse a RouterOS API reply.",
							remediation:
								"Confirm the target port speaks the native API and is not a different service.",
							cause: error,
						}),
			);
			return;
		}
		for (const words of sentences) {
			if (words.length === 0) {
				continue;
			}
			const binary = this.isBinaryReply(words);
			this.dispatch(parseReply(words.map((word) => decodeWord(word, binary))));
		}
	}

	/** A binary command's data replies; its `!trap` message stays UTF-8 text. */
	private isBinaryReply(words: readonly Uint8Array[]): boolean {
		const tag = sentenceTag(words);
		return (
			tag !== undefined &&
			this.pending.get(tag)?.binary === true &&
			decodeWord(words[0] as Uint8Array) !== "!trap"
		);
	}

	/** Notify the session the transport closed (optionally with an error). */
	handleClose(error?: Error): void {
		if (this.closed) {
			return;
		}
		this.failAll(
			this.closeError ??
				new CentrsError({
					code: "transport/connection-closed",
					summary: `The RouterOS API connection to ${this.endpoint} closed unexpectedly.`,
					remediation:
						"Retry; if it persists, confirm the api service is enabled and reachable.",
					cause: error,
				}),
		);
	}

	private dispatch(reply: ApiReply): void {
		if (reply.type === "!fatal") {
			const reason = fatalReason(reply);
			this.closeError = new CentrsError({
				code: "routeros/api-fatal",
				summary: reason
					? `The RouterOS API service at ${this.endpoint} closed the session: ${reason}`
					: `The RouterOS API service at ${this.endpoint} reported a fatal error.`,
				remediation:
					"RouterOS ended this API session; the reason is RouterOS's own. A command already sent may have run: check the device's state before repeating a write. Then reconnect; if it repeats, check the device log (`/log print`).",
				context: {
					attributes: reply.attributes,
					...(reason ? { reason } : {}),
				},
			});
			this.failAll(this.closeError);
			// Fatal ends the session locally too: a peer that sends !fatal but
			// leaves TCP open must not keep the CLI alive after its error summary.
			this.sink.close();
			return;
		}

		const tag = reply.tag;
		if (tag === undefined) {
			return; // untagged async/system notice — no waiter to route to
		}
		const waiter = this.pending.get(tag);
		if (waiter !== undefined) {
			switch (reply.type) {
				case "!re":
					waiter.records.push(reply);
					return;
				case "!trap":
					waiter.trap = reply;
					return;
				case "!empty":
					return;
				case "!done": {
					this.pending.delete(tag);
					if (waiter.trap) {
						waiter.reject(this.trapToError(waiter.command, waiter.trap));
						return;
					}
					if (Object.keys(reply.attributes).length > 0) {
						waiter.records.push(reply);
					}
					waiter.resolve(waiter.records);
					return;
				}
				default:
					return;
			}
		}

		const subscription = this.subscriptions.get(tag);
		if (subscription !== undefined) {
			switch (reply.type) {
				// `!empty` is a reply in its own right (a zero-row tick, an empty
				// finite read), so a stream consumer sees it like a row (#402).
				case "!re":
				case "!empty":
					subscription.push(reply);
					return;
				case "!trap":
					subscription.trap(reply);
					return;
				case "!done":
					this.subscriptions.delete(tag);
					subscription.settle(reply);
					return;
				default:
					return;
			}
		}
	}

	private trapToError(command: string, trap: ApiReply): CentrsError {
		const message =
			readAttribute(trap, "message") ?? "RouterOS API command failed.";
		if (isNativeAuthFailure(command, message)) {
			return new CentrsError({
				code: "transport/auth-failed",
				summary: `RouterOS rejected the API credentials for ${this.endpoint}: ${message}`,
				remediation: /\bnot allowed \(9\)/.test(message)
					? "The user's group lacks the `api` policy: add it under `/user/group`. `--via rest-api` needs the `rest-api` policy instead, but only on RouterOS 7.26 and later; earlier versions want `api` for REST too."
					: "Check the username/password (and any RADIUS backend) and that the user has API access (a group with the `api` policy).",
				context: {
					command,
					category: readAttribute(trap, "category"),
					message,
				},
			});
		}

		return mapRouterOsError(message, {
			transport: "native-api",
			context: {
				command,
				category: readAttribute(trap, "category"),
				message,
			},
		});
	}

	private failAll(error: CentrsError): void {
		this.closed = true;
		const waiters = [...this.pending.values()];
		this.pending.clear();
		for (const waiter of waiters) {
			waiter.reject(error);
		}
		const subscriptions = [...this.subscriptions.values()];
		this.subscriptions.clear();
		for (const subscription of subscriptions) {
			subscription.fail(error);
		}
	}

	private nextTag(): string {
		this.tagCounter += 1;
		return `t${this.tagCounter}`;
	}

	private buildWords(command: NativeApiCommand, tag: string): string[] {
		const words: string[] = [command.command];
		for (const [name, value] of Object.entries(command.attributes ?? {})) {
			words.push(attributeWord(name, value));
		}
		for (const query of command.queries ?? []) {
			words.push(query);
		}
		if (command.proplist !== undefined) {
			const list = Array.isArray(command.proplist)
				? command.proplist.join(",")
				: (command.proplist as string);
			// `.proplist` is a regular attribute word (`=.proplist=`), unlike the
			// bare-dot `.tag` API attribute word.
			words.push(`=.proplist=${list}`);
		}
		words.push(`.tag=${tag}`);
		return words;
	}

	/**
	 * Send a command and resolve with its reply records (`!re` sentences, plus
	 * the `!done` sentence when it carries attributes). Rejects on `!trap`,
	 * `!fatal`, or transport closure.
	 */
	talk(command: NativeApiCommand): Promise<ApiReply[]> {
		if (this.closed) {
			return Promise.reject(
				this.closeError ??
					new CentrsError({
						code: "transport/connection-closed",
						summary: `The RouterOS API session to ${this.endpoint} is closed.`,
						remediation: "Open a new connection before sending commands.",
					}),
			);
		}
		const tag = this.nextTag();
		const words = this.buildWords(command, tag);
		return new Promise<ApiReply[]>((resolve, reject) => {
			this.pending.set(tag, {
				command: command.command,
				binary: command.binary === true,
				records: [],
				resolve,
				reject,
			});
			try {
				this.sink.write(encodeSentence(words, command.binary));
			} catch (error) {
				this.pending.delete(tag);
				reject(
					error instanceof CentrsError
						? error
						: new CentrsError({
								code: "transport/network",
								summary: `Failed to write to the RouterOS API connection to ${this.endpoint}.`,
								remediation: "Retry; confirm the connection is still open.",
								cause: error,
							}),
				);
			}
		});
	}

	/**
	 * Stream a native command and yield each `!re` and `!empty` as it arrives. Finite commands
	 * end on `!done`; `/listen` needs cancellation. The generator ends cleanly:
	 * - via `options.signal` aborting — the subscription stays registered, so the
	 *   resulting `interrupted` trap + `!done` are drained and the loop ends
	 *   without throwing;
	 * - via the consumer breaking out of the `for await` — `finally` sends
	 *   `/cancel` best-effort (the subscription is already torn down, so the
	 *   trap/`!done` are not awaited) and the generator returns.
	 * A trap throws unless it acknowledges our cancellation; unsolicited
	 * interruption, `!fatal`, and transport closure are failures. CHR grounding
	 * lives in `commands/api/AGENTS.md` and the command examples.
	 *
	 * After an abort, `cancelGraceMs` bounds the wait for that acknowledgement: a
	 * peer that never answers `/cancel` would otherwise hold the generator open
	 * forever (#385). On expiry the generator ends without the router's
	 * `!done` and `onCancelUnacknowledged` fires, so the caller can close the
	 * session and report that the stop was local, not acknowledged.
	 */
	async *listen(
		command: NativeApiCommand,
		options: {
			signal?: AbortSignal;
			onListening?: () => void;
			cancelGraceMs?: number;
			onCancelUnacknowledged?: () => void;
			/** Terminal attributes, distinct from the streamed `!re` rows. */
			onDone?: (attributes: Record<string, string>) => void;
			/**
			 * Every reply for this tag (`!re`, `!empty`, `!trap`, `!done`), called
			 * synchronously as it is routed, before the generator yields it. Taps
			 * on several concurrent commands see one connection's wire order.
			 */
			onReply?: (reply: ApiReply) => void;
		} = {},
	): AsyncGenerator<ApiReply, void, void> {
		// A cancelled caller must not dispatch a command, especially now that
		// this path streams writes as well as read-only change subscriptions.
		if (options.signal?.aborted) return;
		if (this.closed) {
			throw (
				this.closeError ??
				new CentrsError({
					code: "transport/connection-closed",
					summary: `The RouterOS API session to ${this.endpoint} is closed.`,
					remediation: "Open a new connection before listening.",
				})
			);
		}
		const tag = this.nextTag();
		const words = this.buildWords(command, tag);

		const queue: ApiReply[] = [];
		let wake: (() => void) | undefined;
		let ended = false;
		let failure: CentrsError | undefined;
		let trap: ApiReply | undefined;
		let trapAcknowledgesCancel = false;
		const assertNoFailure = (): void => {
			if (failure) throw failure;
			if (trap && !trapAcknowledgesCancel) {
				throw this.trapToError(command.command, trap);
			}
		};
		const signalWake = (): void => {
			const resume = wake;
			wake = undefined;
			resume?.();
		};

		this.subscriptions.set(tag, {
			command: command.command,
			push: (reply) => {
				options.onReply?.(reply);
				queue.push(
					options.signal?.aborted ? { ...reply, afterStop: true } : reply,
				);
				signalWake();
			},
			trap: (reply) => {
				options.onReply?.(reply);
				trap = reply;
				trapAcknowledgesCancel =
					isInterruptedTrap(reply) && !!options.signal?.aborted;
			},
			settle: (reply) => {
				options.onReply?.(reply);
				options.onDone?.(reply.attributes);
				ended = true;
				signalWake();
			},
			fail: (error) => {
				failure = error;
				ended = true;
				signalWake();
			},
		});

		try {
			this.sink.write(encodeSentence(words));
		} catch (error) {
			this.subscriptions.delete(tag);
			throw error instanceof CentrsError
				? error
				: new CentrsError({
						code: "transport/network",
						summary: `Failed to open a listen on the RouterOS API connection to ${this.endpoint}.`,
						remediation: "Retry; confirm the connection is still open.",
						cause: error,
					});
		}

		// The subscription is on the wire — signal "listening established" so callers
		// can act on a real barrier rather than a blind timer.
		options.onListening?.();

		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		const onAbort = (): void => {
			this.cancel(tag);
			if (options.cancelGraceMs === undefined) return;
			graceTimer = setTimeout(() => {
				if (ended) return;
				// Stop routing this tag and drop anything queued: a peer that ignores
				// `/cancel` but keeps sending frames must not keep the loop draining.
				this.subscriptions.delete(tag);
				queue.length = 0;
				ended = true;
				options.onCancelUnacknowledged?.();
				signalWake();
			}, options.cancelGraceMs);
		};
		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
			} else {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		try {
			for (;;) {
				if (queue.length > 0) {
					// Drain the whole batch at once: repeated `shift()` is O(n) per frame
					// (it shifts every remaining element), so a high-volume listen would
					// be O(n²). New
					// frames pushed while we yield land in the freshly emptied queue and
					// drain on the next pass.
					const batch = queue.splice(0, queue.length);
					for (const reply of batch) {
						yield reply;
					}
				} else if (ended) {
					break;
				} else {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			}
		} finally {
			clearTimeout(graceTimer);
			options.signal?.removeEventListener("abort", onAbort);
			this.subscriptions.delete(tag);
			// Consumer broke out early (e.g. --count reached): tell the router to stop.
			if (!ended && !this.closed) {
				this.cancel(tag);
			}
			// Consumer return (including --count) must not hide a trap/close
			// already received alongside the last row in the same TCP chunk.
			assertNoFailure();
		}
	}

	/** Cancel an in-flight `/listen` by its tag (`/cancel =tag=<tag> .tag=<new>`). */
	private cancel(tag: string): void {
		if (this.closed) {
			return;
		}
		const cancelTag = this.nextTag();
		try {
			this.sink.write(
				encodeSentence(["/cancel", `=tag=${tag}`, `.tag=${cancelTag}`]),
			);
		} catch {
			// Best effort — the connection may already be gone.
		}
	}

	/**
	 * Authenticate. Uses the combined approach: send name+password; if the
	 * router answers with a legacy `=ret=` challenge, compute the MD5 response
	 * and send the second `/login`. Resolves on success, rejects on bad auth.
	 */
	async login(username: string, password: string): Promise<void> {
		const first = await this.talk({
			command: "/login",
			attributes: { name: username, password },
		});
		const challenge = first
			.map((reply) => readAttribute(reply, "ret"))
			.find((ret): ret is string => typeof ret === "string");
		if (challenge === undefined) {
			return; // modern plaintext login succeeded
		}
		await this.talk({
			command: "/login",
			attributes: {
				name: username,
				response: challengeResponse(challenge, password),
			},
		});
	}

	/** Close the transport and reject any in-flight commands. */
	close(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		try {
			this.sink.close();
		} finally {
			const closeError = new CentrsError({
				code: "transport/connection-closed",
				summary: `The RouterOS API session to ${this.endpoint} was closed by the caller.`,
				remediation: "Open a new connection before sending more commands.",
			});
			const waiters = [...this.pending.values()];
			this.pending.clear();
			for (const waiter of waiters) {
				waiter.reject(closeError);
			}
			const subscriptions = [...this.subscriptions.values()];
			this.subscriptions.clear();
			for (const subscription of subscriptions) {
				subscription.fail(closeError);
			}
		}
	}
}

export interface ConnectNativeApiOptions {
	host: string;
	port?: number;
	username: string;
	password: string;
	/** Use TLS (api-ssl). Defaults to false. */
	tls?: boolean;
	/** Reject self-signed/anonymous certs. api-ssl is often unverified. */
	rejectUnauthorized?: boolean;
	/** Connection timeout in milliseconds. */
	timeoutMs?: number;
	/**
	 * A shorter limit for the TCP/TLS connect alone, counted once the host name
	 * is resolved. The login reply keeps `timeoutMs`. Transport selection sets
	 * it while another transport could still take over.
	 */
	connectTimeoutMs?: number;
	/** Cancel TCP/TLS connection and login before dispatching any command. */
	signal?: AbortSignal;
}

/**
 * Why a native connection never became a RouterOS session, for the failures
 * that say nothing about credentials, trust or naming: RouterOS sent no API
 * byte, so another transport may still reach the same router
 * (`docs/CONSTITUTION.md` → Protocol selection).
 */
export type NativeConnectFailure =
	| "connection-refused"
	| "connect-timeout"
	| "connection-closed"
	| "unreachable";

const connectFailures = new WeakMap<object, NativeConnectFailure>();

/** The {@link NativeConnectFailure} behind an error {@link connectNativeApi} threw, if it was one. */
export function nativeConnectFailure(
	error: unknown,
): NativeConnectFailure | undefined {
	return typeof error === "object" && error !== null
		? connectFailures.get(error)
		: undefined;
}

type ConnectPhase = "lookup" | "connect" | "login";

/** What a failure in `phase` means, provided RouterOS had sent no byte. */
export function classifyConnectFailure(
	error: unknown,
	phase: ConnectPhase,
): NativeConnectFailure | undefined {
	if (!(error instanceof CentrsError)) return undefined;
	if (phase === "login") {
		// Only a drop: silence after connecting may be a slow RADIUS login.
		const code = extractSystemCode(error.cause);
		return error.code === "transport/connection-closed" &&
			(code === undefined || CLOSED_CODES.has(code))
			? "connection-closed"
			: undefined;
	}
	switch (error.code) {
		case "transport/connection-refused":
			return "connection-refused";
		case "transport/connection-closed":
			return "connection-closed";
		case "transport/timeout":
			// A slow name lookup is a DNS problem, whatever ends it.
			return phase === "connect" ? "connect-timeout" : undefined;
		case "transport/network": {
			const code = extractSystemCode(error.cause);
			if (code === undefined) return undefined;
			if (CLOSED_CODES.has(code)) return "connection-closed";
			if (UNREACHABLE_CODES.has(code)) return "unreachable";
			return code === "ETIMEDOUT" ? "connect-timeout" : undefined;
		}
		default:
			return undefined;
	}
}

const CLOSED_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "EPIPE"]);
/** A firewall `reject` can answer one port with ICMP unreachable. */
const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
	"EHOSTDOWN",
	"EHOSTUNREACH",
	"ENETUNREACH",
]);

interface ConnectedNativeApi {
	session: NativeApiSession;
}

/**
 * Open a TCP (or TLS) native API connection, authenticate, and return a
 * ready-to-use {@link NativeApiSession}. IO path; covered by integration tests.
 */
export async function connectNativeApi(
	options: ConnectNativeApiOptions,
): Promise<ConnectedNativeApi> {
	const port =
		options.port ?? (options.tls ? NATIVE_API_TLS_PORT : NATIVE_API_PORT);
	const endpoint = formatEndpoint(options.host, port);
	const timeoutMs = options.timeoutMs ?? 15_000;
	options.signal?.throwIfAborted();

	// Own the socket before TCP/TLS completes: aborting only the connect promise
	// leaves a pending connection alive and can prevent the CLI from exiting.
	const socket = options.tls
		? connectTls({
				host: options.host,
				port,
				rejectUnauthorized: options.rejectUnauthorized ?? false,
				...(isIP(options.host) ? {} : { servername: options.host }),
			})
		: createConnection({ host: options.host, port });
	socket.setNoDelay(true);
	const session = new NativeApiSession({
		endpoint,
		sink: {
			write(bytes) {
				socket.write(bytes);
			},
			close() {
				socket.destroy();
			},
		},
	});
	let phase: ConnectPhase = isIP(options.host) ? "connect" : "lookup";
	let replied = false;
	let tlsAlert = false;
	socket.on("data", (data: Buffer) => {
		// A TLS alert: type 0x15, then a version (0 from CHR 7.25.3). An API reply
		// could only start so with a word whose first character is a control code.
		if (!replied && !options.tls)
			tlsAlert = data[0] === 0x15 && (data[1] ?? 0) <= 3;
		replied = true;
		session.handleData(data);
	});
	socket.on("close", () => session.handleClose());
	socket.on("error", (error) => session.handleClose(error));

	const readyEvent = options.tls ? "secureConnect" : "connect";
	const connectPromise = new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			socket.removeListener(readyEvent, onConnect);
			socket.removeListener("error", onError);
			socket.removeListener("close", onClose);
		};
		const onConnect = () => {
			cleanup();
			resolve();
		};
		const onError = (error: Error) => {
			cleanup();
			reject(mapConnectError(error, endpoint));
		};
		const onClose = () => {
			cleanup();
			reject(
				new CentrsError({
					code: "transport/connection-closed",
					summary: `The RouterOS API connection to ${endpoint} closed before it was ready.`,
					remediation:
						"Confirm the API service and network path are available.",
				}),
			);
		};
		socket.once(readyEvent, onConnect);
		socket.once("error", onError);
		socket.once("close", onClose);
	});
	const onAbort = (): void => session.close();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	const connectCap = connectDeadline(options.connectTimeoutMs, endpoint);
	if (phase === "connect") connectCap.start();
	// A name with several addresses emits this once per address.
	socket.on("lookup", (lookupError: Error | null) => {
		if (lookupError || phase !== "lookup") return;
		phase = "connect";
		connectCap.start();
	});
	try {
		options.signal?.throwIfAborted();
		await withTimeout(
			Promise.race([connectPromise, connectCap.expired]),
			timeoutMs,
			connectTimeoutError(endpoint, timeoutMs),
			options.signal,
		);
		connectCap.stop();
		phase = "login";
		await withTimeout(
			session.login(options.username, options.password),
			timeoutMs,
			loginTimeoutError(endpoint, timeoutMs),
			options.signal,
		);
	} catch (caught) {
		const error =
			!options.tls && (!replied || tlsAlert) && phase === "login"
				? unansweredLoginError(caught, endpoint)
				: caught;
		if (!replied && options.signal?.aborted !== true) {
			const failure = classifyConnectFailure(error, phase);
			if (failure) connectFailures.set(error as object, failure);
		}
		// Destroy even a pending connection when its deadline or login fails.
		session.close();
		throw error;
	} finally {
		connectCap.stop();
		options.signal?.removeEventListener("abort", onAbort);
	}
	return { session };
}

/** The optional connect-only limit: `expired` rejects `ms` after `start()`. */
function connectDeadline(
	ms: number | undefined,
	endpoint: string,
): { start(): void; stop(): void; expired: Promise<never> } {
	let handle: ReturnType<typeof setTimeout> | undefined;
	let expire: (error: CentrsError) => void = () => {};
	const expired = new Promise<never>((_resolve, reject) => {
		expire = reject;
	});
	// Another failure may win the race and leave this one unobserved.
	expired.catch(() => {});
	return {
		expired,
		start() {
			if (ms === undefined || handle !== undefined) return;
			handle = setTimeout(() => expire(connectTimeoutError(endpoint, ms)), ms);
		},
		stop() {
			clearTimeout(handle);
		},
	};
}

function connectTimeoutError(endpoint: string, timeoutMs: number): CentrsError {
	return new CentrsError({
		code: "transport/timeout",
		summary: `Connecting to the RouterOS API service at ${endpoint} timed out after ${timeoutMs}ms.`,
		remediation:
			"Confirm the api service is enabled and reachable, or raise the timeout.",
	});
}

/** A plaintext login the port dropped unanswered, as a TLS port does. */
function unansweredLoginError(error: unknown, endpoint: string): unknown {
	if (
		!(error instanceof CentrsError) ||
		error.code !== "transport/connection-closed"
	) {
		return error;
	}
	return new CentrsError({
		code: error.code,
		summary: `${endpoint} closed the RouterOS API connection without answering the login.`,
		remediation:
			"The port may belong to another service: use `--via api-ssl` without `http://` in the target for an `api-ssl` port, or `--via rest-api` for a REST port. Otherwise check the `address=` list of the `api` service.",
		cause: error.cause,
	});
}

function loginTimeoutError(endpoint: string, timeoutMs: number): CentrsError {
	return new CentrsError({
		code: "transport/timeout",
		summary: `The RouterOS API service at ${endpoint} accepted the connection but did not answer the login within ${timeoutMs}ms.`,
		remediation:
			"A firewall behind a port forward, or a slow RADIUS server, can cause this. Confirm the api service is reachable from the router's side, or raise the timeout.",
		context: { phase: "login" },
	});
}

async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	expired: CentrsError,
	signal?: AbortSignal,
): Promise<T> {
	let handle: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		onAbort = () =>
			reject(
				signal?.reason ?? new DOMException("Operation cancelled", "AbortError"),
			);
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		handle = setTimeout(() => {
			reject(expired);
		}, timeoutMs);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		if (handle !== undefined) {
			clearTimeout(handle);
		}
	}
}

function mapConnectError(error: unknown, endpoint: string): CentrsError {
	if (error instanceof CentrsError) {
		return error;
	}
	const code = extractSystemCode(error);
	if (code === "ECONNREFUSED") {
		return new CentrsError({
			code: "transport/connection-refused",
			summary: `The RouterOS API service at ${endpoint} refused the connection.`,
			remediation:
				"Enable the api service (`/ip service enable api`) and confirm the port/firewall.",
			cause: error,
		});
	}
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
		return new CentrsError({
			code: "transport/dns",
			summary: `Could not resolve the RouterOS API host for ${endpoint}.`,
			remediation: "Check the hostname or use an IP address.",
			cause: error,
		});
	}
	if (code?.includes("ALERT_HANDSHAKE_FAILURE")) {
		// The server refused the handshake; no certificate was judged. RouterOS
		// sends this alert when api-ssl has no certificate set (CHR 7.25.3).
		return new CentrsError({
			code: "transport/connection-closed",
			summary: `The api-ssl service at ${endpoint} ended the TLS handshake before it was ready.`,
			remediation:
				"RouterOS does this when the service has no certificate: set one with `/ip/service/set api-ssl certificate=<name>`.",
			cause: error,
		});
	}
	if (code?.startsWith("ERR_SSL_") && !/CERT|VERIFY/.test(code)) {
		// `WRONG_VERSION_NUMBER` is a plaintext answer to the TLS greeting.
		return new CentrsError({
			code: "transport/tls-handshake-failed",
			summary: `${endpoint} did not complete a TLS handshake for the RouterOS API.`,
			remediation:
				"The port probably belongs to a plaintext service. Use the `api-ssl` port (8729 by default), or `--via api` with the `api` port and no `https://` in the target, which sends the login unencrypted (a CDB record saved with `via=api-ssl` or `via=https` keeps TLS until you change it).",
			context: { via: "native-api", tls: true },
			cause: error,
		});
	}
	if (isTlsCertificateError(code, error)) {
		return new CentrsError({
			code: "transport/tls-certificate",
			summary: `TLS certificate validation failed for the api-ssl service at ${endpoint}.`,
			remediation:
				"RouterOS ships a self-signed certificate by default. Install a trusted chain, or pass `--insecure` (`CENTRS_INSECURE=1`) to accept it.",
			cause: error,
		});
	}
	return new CentrsError({
		code: "transport/network",
		summary: `Failed to connect to the RouterOS API service at ${endpoint}.`,
		remediation: "Confirm the host, port, and network path to the device.",
		cause: error,
	});
}

/** Detect a TLS peer-verification failure (api-ssl self-signed cert, etc.). */
function isTlsCertificateError(
	code: string | undefined,
	error: unknown,
): boolean {
	if (code && /CERT|SELF_SIGNED|VERIFY|SSL|TLS/i.test(code)) {
		return true;
	}
	const message =
		error instanceof Error
			? error.message
			: typeof error === "object" && error && "message" in error
				? String((error as { message: unknown }).message)
				: "";
	return /certificate|self.signed|self_signed/i.test(message);
}

function extractSystemCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}
