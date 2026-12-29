/**
 * #131 on real RouterOS: `via` aliases reach the service they name, and a TLS
 * client on a plain port (or the reverse) gets an error that says so. The guest
 * signs its own certificate, so `--insecure` accepts it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli.ts";
import {
	isChrIntegrationEnabled,
	readEnv,
	splitQuickChrAuth,
	startIntegrationChr,
} from "./chr.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

interface Envelope {
	ok: boolean;
	error?: { code?: string; remediation?: string };
	meta?: { via?: string; target?: { port?: number } };
}

async function run(args: string[]): Promise<Envelope> {
	const out: string[] = [];
	const originalLog = console.log;
	const originalError = console.error;
	console.log = (...parts: unknown[]) => {
		out.push(parts.map(String).join(" "));
	};
	console.error = console.log;
	try {
		await runCli([...args, "--json"]);
	} finally {
		console.log = originalLog;
		console.error = originalError;
	}
	return JSON.parse(out.join("\n")) as Envelope;
}

describeFast("via aliases on CHR (#131)", () => {
	let started: Awaited<ReturnType<typeof startIntegrationChr>> | undefined;
	let login: string[] = [];
	let withoutCertificate: Envelope | undefined;
	const ports = { http: 0, https: 0, api: 0, "api-ssl": 0 };
	const cli = (command: readonly string[], via: string, port: number) =>
		run([
			...command,
			...login,
			"--insecure",
			"--timeout",
			"10s",
			"--via",
			via,
			"--port",
			String(port),
		]);
	const commands = [
		["api", "127.0.0.1", "system/identity"],
		["execute", "127.0.0.1", "/system/identity/print"],
		["transfer", "127.0.0.1", "list"],
	] as const;

	beforeAll(async () => {
		started = await startIntegrationChr();
		const chr = started.chr;
		expect(await chr.waitForBoot(180_000)).toBe(true);
		const auth = splitQuickChrAuth(
			readEnv(started.env, "QUICKCHR_AUTH") ?? "admin:",
		);
		login = ["--username", auth.username, "--password", auth.password];
		ports.http = Number(new URL(chr.restUrl).port);
		ports.https = chr.ports["https"] ?? 0;
		ports.api = chr.ports.api;
		ports["api-ssl"] = chr.ports.apiSsl;
		// Tried before any certificate is set: `certificate=none` does not take one
		// away from the running service, even across a disable and enable.
		await chr.exec("/ip/service/set www-ssl disabled=no");
		withoutCertificate = await cli(commands[0], "https", ports.https);
		await chr.exec(
			"/certificate/add name=centrs131 common-name=centrs131 key-usage=key-cert-sign,crl-sign,digital-signature,key-encipherment,tls-server",
		);
		await chr.exec("/certificate/sign centrs131");
		// A signed certificate can take a moment to become a valid value here.
		const useCertificate = "/ip/service/set www-ssl certificate=centrs131";
		const deadline = Date.now() + 10_000;
		while (
			(await chr.exec(useCertificate)).output !== "" &&
			Date.now() < deadline
		)
			await Bun.sleep(250);
		await chr.exec("/ip/service/set api-ssl certificate=centrs131");
	}, 300_000);

	afterAll(async () => {
		await started?.chr.destroy();
	});

	test("each alias reaches its service", async () => {
		for (const [via, service, protocol] of [
			["rest", "http", "rest-api"],
			["http", "http", "rest-api"],
			["www", "http", "rest-api"],
			["https", "https", "rest-api"],
			["www-ssl", "https", "rest-api"],
			["api", "api", "native-api"],
			["api-ssl", "api-ssl", "native-api"],
		] as const) {
			for (const command of commands) {
				const reply = await cli(command, via, ports[service]);
				expect(reply, `${command[0]} --via ${via}`).toMatchObject({
					ok: true,
					meta: { via: protocol, target: { port: ports[service] } },
				});
			}
		}
	}, 60_000);

	test("the wrong kind of port is named, in both directions", async () => {
		for (const [via, service, code, hint] of [
			["https", "http", "transport/tls-handshake-failed", "plaintext"],
			["api-ssl", "api", "transport/tls-handshake-failed", "plaintext"],
			["http", "https", "transport/network", "--via https"],
			["api", "api-ssl", "transport/connection-closed", "--via api-ssl"],
		] as const) {
			const reply = await cli(commands[0], via, ports[service]);
			expect(reply.ok).toBe(false);
			expect(reply.error?.code, `--via ${via}`).toBe(code);
			expect(reply.error?.remediation).toContain(hint);
		}
	}, 60_000);

	test("www-ssl without a certificate fails the handshake", async () => {
		expect(withoutCertificate?.error?.code).toBe(
			"transport/tls-handshake-failed",
		);
	});
});
