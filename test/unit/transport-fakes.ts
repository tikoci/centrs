/**
 * Fake RouterOS endpoints for the transport-selection tests: a native API
 * listener that can fail at each point of connecting, and a REST server. Both
 * count what reached them, because the rule under test is that a command goes
 * out on one transport, once. The fakes know only the wire; which failure a
 * router produces is grounded in `test/integration/transport-selection.test.ts`.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildWinBoxCdbEntryRecord,
	encodeOpenWinBoxCdb,
	winBoxCdbRecordType,
} from "../../src/data/winbox-cdb.ts";
import {
	encodeSentence,
	SentenceReader,
} from "../../src/protocols/native-api.ts";
import { HERMETIC_ENV } from "./hermetic-env.ts";

export type NativeBehavior =
	/** Log in and answer. */
	| "ok"
	/** Accept, then close without a byte (a disabled or address-restricted service). */
	| "close"
	/** Close when `/login` arrives, still without a byte. */
	| "close-on-login"
	/** Send part of a reply to `/login`, then close. */
	| "partial-reply"
	/** Accept and never answer (a slow RADIUS login, or a stalled TLS handshake). */
	| "silent"
	/** Log in, then close on the first command. */
	| "close-on-command"
	/** Refuse the login with this `!trap` message. */
	| { trap: string };

export interface FakeNative {
	port: number;
	connections: number;
	logins: number;
	/** Command sentences after `/login`. */
	commands: string[][];
	behavior: NativeBehavior;
	stop(): void;
}

export function fakeNative(behavior: NativeBehavior): FakeNative {
	const readers = new WeakMap<object, SentenceReader>();
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				state.connections += 1;
				readers.set(socket, new SentenceReader());
				if (state.behavior === "close") socket.end();
			},
			data(socket, chunk) {
				if (state.behavior === "silent" || state.behavior === "close") return;
				for (const words of readers.get(socket)?.push(new Uint8Array(chunk)) ??
					[]) {
					const tag = words.find((word) => word.startsWith(".tag=")) ?? "";
					const reply = (...sentences: string[][]) => {
						for (const sentence of sentences)
							socket.write(encodeSentence([...sentence, tag]));
					};
					if (words[0] === "/login") {
						state.logins += 1;
						if (state.behavior === "close-on-login") socket.end();
						else if (state.behavior === "partial-reply") {
							socket.write(encodeSentence(["!done", tag]).slice(0, 3));
							socket.end();
						} else if (typeof state.behavior === "object")
							reply(["!trap", `=message=${state.behavior.trap}`], ["!done"]);
						else reply(["!done"]);
						continue;
					}
					state.commands.push(words.filter((word) => word !== tag));
					if (state.behavior === "close-on-command") socket.end();
					else reply(...nativeReply(words));
				}
			},
		},
	});
	const state: FakeNative = {
		port: listener.port,
		connections: 0,
		logins: 0,
		commands: [],
		behavior,
		stop: () => listener.stop(true),
	};
	return state;
}

function nativeReply(words: readonly string[]): string[][] {
	if (words[0] === "/console/inspect") {
		const path = words.find((word) => word.startsWith("=path="))?.slice(6);
		return [
			...inspectNames(path).map(([name, type]) => [
				"!re",
				"=type=child",
				`=name=${name}`,
				`=node-type=${type}`,
			]),
			["!done"],
		];
	}
	if (words[0] === "/execute") return [["!done", "=ret=(evl /parsed)"]];
	if (words[0]?.endsWith("/print"))
		return [["!re", "=.id=*1", "=address=192.0.2.1/32"], ["!done"]];
	return [["!done", "=ret=*2"]];
}

/** `/ip/address` as `/console/inspect request=child` lists it. */
function inspectNames(path: string | undefined): [string, "arg" | "cmd"][] {
	switch (path) {
		case "ip,address":
			return [
				["print", "cmd"],
				["get", "cmd"],
				["add", "cmd"],
			];
		case "ip,address,get":
			return [["number", "arg"]];
		case "ip,address,add":
			return [
				["address", "arg"],
				["interface", "arg"],
			];
		default:
			return [];
	}
}

export interface FakeRest {
	port: number;
	requests: number;
	/** Requests that change something: `PUT`, or `POST …/add`. */
	writes: number;
	authorization: (string | null)[];
	/** Answer every request with this HTTP status instead. */
	status?: number;
	/** Send HTTP 200 and the start of a body, then nothing more. */
	stall?: boolean;
	stop(): void;
}

export function fakeRest(options: Partial<FakeRest> = {}): FakeRest {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			state.requests += 1;
			state.authorization.push(request.headers.get("authorization"));
			const path = new URL(request.url).pathname.replace(/^\/rest/, "");
			const body =
				request.method === "GET"
					? {}
					: ((await request.json()) as { path?: string });
			const write = request.method === "PUT" || path.endsWith("/add");
			if (write) state.writes += 1;
			if (state.stall)
				return new Response(
					new ReadableStream({ start: (body) => body.enqueue("[") }),
				);
			// RouterOS's own bodies: a 404 carries no `detail`.
			if (state.status !== undefined)
				return Response.json(
					state.status === 404
						? { error: 404, message: "Not Found" }
						: { error: state.status, message: "refused", detail: "refused" },
					{ status: state.status },
				);
			if (path === "/console/inspect")
				return Response.json(
					inspectNames(body.path).map(([name, type]) => ({
						type: "child",
						name,
						"node-type": type,
					})),
				);
			if (path === "/execute") return Response.json({ ret: "(evl /parsed)" });
			if (write)
				return Response.json(
					request.method === "PUT"
						? { ".id": "*2", address: "192.0.2.2/32" }
						: { ret: "*2" },
				);
			return Response.json([{ ".id": "*1", address: "192.0.2.1/32" }]);
		},
	});
	const state: FakeRest = {
		port: server.port ?? 0,
		requests: 0,
		writes: 0,
		authorization: [],
		...options,
		stop: () => server.stop(true),
	};
	return state;
}

/** A TCP listener that accepts and closes at once, counting connections. */
export function droppingPort(): {
	port: number;
	connections: number;
	stop(): void;
} {
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				state.connections += 1;
				socket.end();
			},
			data() {},
		},
	});
	const state = {
		port: listener.port,
		connections: 0,
		stop: () => listener.stop(true),
	};
	return state;
}

/** A loopback port nothing listens on: a connect to it is refused. */
export function closedPort(): number {
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: { data() {} },
	});
	const { port } = listener;
	listener.stop(true);
	return port;
}

/** `env` with these `centrs.env` settings, which `HERMETIC_ENV` skips. */
export async function withConfig(
	env: Record<string, string | undefined>,
	settings: Record<string, string>,
): Promise<Record<string, string | undefined>> {
	const directory = await mkdtemp(join(tmpdir(), "centrs-transport-config-"));
	await mkdir(join(directory, "tikoci"));
	await writeFile(
		join(directory, "tikoci", "centrs.env"),
		Object.entries(settings)
			.map(([key, value]) => `${key}=${value}\n`)
			.join(""),
		{ mode: 0o600 },
	);
	return {
		...env,
		CENTRS_SKIP_ENV_FILE: undefined,
		XDG_CONFIG_HOME: directory,
	};
}

/** An env whose CDB holds these `target` → comment records (group `lab`). */
export async function cdbEnv(
	records: readonly { target: string; comment: string }[],
): Promise<Record<string, string | undefined>> {
	const directory = await mkdtemp(join(tmpdir(), "centrs-transport-"));
	const file = join(directory, "test.cdb");
	await writeFile(
		file,
		encodeOpenWinBoxCdb(
			records.map(({ target, comment }) =>
				buildWinBoxCdbEntryRecord({
					recordType: winBoxCdbRecordType.ipAdmin,
					target,
					user: "admin",
					password: "secret",
					group: "lab",
					comment,
					savedPassword: true,
				}),
			),
		),
	);
	return { ...HERMETIC_ENV, CENTRS_CDB_FILE: file };
}
