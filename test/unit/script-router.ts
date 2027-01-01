import { expect } from "bun:test";
import {
	encodeSentence,
	SentenceReader,
} from "../../src/protocols/native-api.ts";

/** RouterOS behind REST or the native API: `run` answers each script but `:parse`. */
export type Run = (script: string) => string | undefined;
const servers: { stop(force: boolean): void }[] = [];
/** Stop every router a test started. */
export function stopRouters(): void {
	for (const server of servers.splice(0)) server.stop(true);
}

const answer = (
	script: string,
	run: Run,
	sent: string[],
): string | undefined => {
	if (script.startsWith(":put [:parse ")) {
		// The check reads the script as the user wrote it.
		expect(script).not.toContain("centrs-end-");
		return "(evl /put)";
	}
	sent.push(script);
	return run(script);
};

/** A REST router; it returns its port and adds each script it runs to `sent`. */
export function restRouter(run: Run, sent: string[]): number {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { script } = (await request.json()) as { script: string };
			return Response.json({ ret: answer(script, run, sent) });
		},
	});
	servers.push(server);
	return server.port as number;
}

/** {@link restRouter} for the native API. A script `run` does not answer waits for `/cancel`. */
export function nativeRouter(run: Run, sent: string[]): number {
	const readers = new WeakMap<object, SentenceReader>();
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open: (socket) => void readers.set(socket, new SentenceReader()),
			data(socket, chunk) {
				for (const words of readers.get(socket)?.push(new Uint8Array(chunk)) ??
					[]) {
					const tag = words.find((word) => word.startsWith(".tag=")) ?? "";
					const script = words.find((word) => word.startsWith("=script="));
					if (words[0] === "/cancel") {
						const target = words.find((word) => word.startsWith("=tag="));
						const cancelled = `.tag=${target?.slice(5)}`;
						for (const reply of [
							["!trap", "=category=2", "=message=interrupted", cancelled],
							["!done", cancelled],
						])
							socket.write(encodeSentence(reply));
					}
					const ret = script && answer(script.slice(8), run, sent);
					if (script && ret === undefined) continue;
					socket.write(
						encodeSentence(["!done", ...(ret ? [`=ret=${ret}`] : []), tag]),
					);
				}
			},
		},
	});
	servers.push(listener);
	return listener.port;
}
