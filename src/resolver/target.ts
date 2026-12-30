/**
 * Target identity + credential resolution.
 *
 * Combines CDB identity (`./cdb.ts`), the settings precedence ladder
 * (`./settings.ts`), and the matched record's comment-kv port overrides (the
 * per-service `www-port`/`www-ssl-port`/`api-port`/`api-ssl-port`/`ssh-port`
 * for the selected transport, else legacy `port`) into a
 * concrete transport target with per-field provenance. The result feeds
 * `EnvelopeTargetMeta` (`target.source` for the identity as a whole, plus the
 * `sources` map for each resolved field) and `meta.settings`.
 *
 * `via` selects the URL shape: `native-api` resolves to an `api://` /
 * `api-ssl://` base URL (TCP 8728 / TLS 8729), everything else to a REST
 * `http(s)://.../rest` base URL. MAC / ARP / MNDP identity fallback is out of
 * scope (WP-2c); the shape exposes `identity`/`recordIndex` and leaves room for
 * a future `mac` field.
 */

import { isIP } from "node:net";
import { buildTip, type Tip } from "../core/envelope.ts";
import { CentrsError } from "../errors.ts";
import type { RouterOsProtocol } from "../protocols/index.ts";
import { MAC_TELNET_PORT } from "../protocols/mac-telnet.ts";
import {
	NATIVE_API_PORT,
	NATIVE_API_TLS_PORT,
} from "../protocols/native-api.ts";
import type { CdbResolution } from "./cdb.ts";
import type { ServicePortKey } from "./comment-kv.ts";
import { normalizeMac } from "./mac.ts";
import {
	chooseSecret,
	readSecretFile,
	TARGET_PASSWORD_SECRET,
} from "./secret-source.ts";
import {
	parseServicePort,
	type ResolvedSetting,
	type ResolverSettingSource,
	resolveOptionalIntegerSetting,
	resolveStringSetting,
	servicePortEnvKey,
} from "./settings.ts";

const ENV_HOST = "CENTRS_HOST";
const ENV_PORT = "CENTRS_PORT";

export interface TargetResolveInput {
	targetInput?: string;
	host?: string;
	port?: number;
	/**
	 * Pre-resolved MAC→IP mapping (host ARP lookup). When the resolved host
	 * candidate is this MAC, `ip` is used as the transport host with `arp`
	 * provenance. The command resolution seam decides whether ARP is allowed.
	 */
	macResolution?: { mac: string; ip: string };
	/**
	 * REST only. `by-port`: with no scheme written, a given 443 means https and
	 * a given 80 means http, whatever saved service port exists. `secure`: use
	 * https unless a plain scheme was written (a TLS native endpoint may only
	 * fall back to REST over TLS).
	 */
	restScheme?: "by-port" | "secure";
	/** The `via` name pinned TLS on or off (`https`, `www`, `api-ssl`, …). */
	tls?: boolean;
	/** No `via` was given, so a legacy CDB `port=` may belong to any service. */
	viaImplied?: boolean;
}

export interface ResolvedTarget {
	/** Advice for the transport and settings that actually won. */
	tips?: Tip[];
	input?: string;
	host: string;
	port: number;
	scheme: "http" | "https";
	/** TLS transport (native-api over api-ssl). REST uses the URL scheme. */
	tls: boolean;
	baseUrl: string;
	/** Target MAC, set for L2 transports (mac-telnet) that address by MAC. */
	mac?: string;
	/** Human-facing device handle (CDB `identity=`, else target), if resolved. */
	identity?: string;
	recordIndex?: number;
	/** Provenance of the identity as a whole. */
	source: ResolverSettingSource;
	/** Provenance of the resolved host. */
	hostSource: ResolverSettingSource;
	/** Provenance of the resolved port (settings ladder). */
	portSource: ResolverSettingSource;
	/** Per-field provenance map for `EnvelopeTargetMeta.sources`. */
	sources: Record<string, ResolverSettingSource>;
}

export interface ResolvedAuth {
	username?: string;
	usernameSource?: ResolverSettingSource;
	password: string;
	passwordProvided: boolean;
	passwordSource?: ResolverSettingSource;
	/**
	 * Reads a password file on first need; `password` is then `""`. Set only by
	 * `deferPasswordFile`.
	 */
	readPassword?: () => string;
	/** Log in with the password only; offer no ambient SSH key (provider targets). */
	passwordOnly?: boolean;
	/** SSH private-key path for sftp/scp/ssh; path only, never key material. */
	sshKey?: string;
	sshKeySource?: ResolverSettingSource;
}

export function resolveTarget(
	input: TargetResolveInput,
	env: Record<string, string | undefined>,
	via: RouterOsProtocol,
	cdb?: CdbResolution,
	config: Record<string, string | undefined> = {},
): ResolvedTarget {
	const named = cdb?.target ?? input.targetInput;
	const hostSetting = resolveStringSetting(
		input.host,
		env,
		ENV_HOST,
		named,
		"host",
		undefined,
		undefined,
		// A configured host is only for a call that names no router: it must not
		// receive the login of the record or target the caller did name.
		named === undefined ? config : {},
	);

	// An empty `--host` or `CENTRS_HOST` still outranks the target, so name it:
	// passing a target would not clear the error.
	const emptyHostSource =
		input.host !== undefined
			? "`--host`"
			: hostSetting?.source.kind === "env" ||
					hostSetting?.source.kind === "config"
				? "`CENTRS_HOST`"
				: undefined;
	if (
		hostSetting !== undefined &&
		hostSetting.value.trim().length === 0 &&
		emptyHostSource !== undefined
	) {
		throw new CentrsError({
			code: "target/unresolved",
			summary: `${emptyHostSource} is set but empty, and it takes precedence over the target.`,
			remediation: `Set ${emptyHostSource} to an address, such as \`192.0.2.10\`, or unset it so the target is used.`,
			context: { targetInput: redactTargetInput(input.targetInput) },
		});
	}
	if (!hostSetting || hostSetting.value.trim().length === 0) {
		throw new CentrsError({
			code: "target/unresolved",
			summary:
				"No host could be resolved: no target, `--host` or `CENTRS_HOST`.",
			remediation:
				"Pass a target (a CDB name or an address, such as `192.0.2.10`), or set `--host` / `CENTRS_HOST`.",
			context: { targetInput: redactTargetInput(input.targetInput) },
		});
	}

	const rawCandidate = hostSetting.value.trim();
	assertNoTargetCredentials(rawCandidate);
	const macCandidate = normalizeMac(rawCandidate);

	// L2 transports (mac-telnet) address the device by **MAC** directly — no IP
	// resolution. The MAC is the device identity (from the positional / CDB
	// target); the `host`/`port` are the *delivery* endpoint of the UDP/20561
	// datagrams (default L2 broadcast, overridable with `--host`/`--port` — the
	// integration harness points them at its loopback L2 bridge).
	if (via === "mac-telnet") {
		// The device MAC: an explicit MAC positional wins; otherwise the matched
		// CDB record's MAC (the `mac=` lookup key, or a MAC `target`) — so a device
		// resolved by identity=/ip= is still reachable over L2.
		const mac =
			normalizeMac(input.targetInput ?? "") ??
			cdb?.mac ??
			normalizeMac(cdb?.target ?? "");
		if (!mac) {
			throw new CentrsError({
				code: "target/mac-required",
				summary: `mac-telnet needs a MAC address target; got "${redactTargetInput(input.targetInput ?? cdb?.target ?? rawCandidate)}".`,
				remediation:
					"Pass the device MAC (aa:bb:cc:dd:ee:ff), or pin an IP transport with `--via native-api`/`rest-api` (add `--resolve arp` for a MAC).",
				context: {
					target: redactTargetInput(
						input.targetInput ?? cdb?.target ?? rawCandidate,
					),
					via,
				},
			});
		}
		const deliveryHostSetting = resolveStringSetting(
			input.host,
			env,
			ENV_HOST,
			undefined,
			"host",
		);
		const macPortSetting = resolveOptionalIntegerSetting(
			input.port,
			env,
			ENV_PORT,
			"port",
			cdb?.overrides.port,
			config,
		);
		// The device identity is the MAC (positional or CDB), NOT --host/CENTRS_HOST,
		// which are only the UDP delivery endpoint. Attribute meta.target.source to
		// where the MAC came from so an overridden delivery host does not masquerade
		// as the identity.
		const macSource: ResolverSettingSource = normalizeMac(
			input.targetInput ?? "",
		)
			? { kind: "target-input", key: input.targetInput as string }
			: cdb
				? { kind: "cdb", key: `record:${cdb.recordIndex}` }
				: hostSetting.source;
		// Delivery host/port provenance is independent of the identity.
		const deliverySource: ResolverSettingSource =
			deliveryHostSetting?.source ?? {
				kind: "default",
				key: "l2-broadcast",
			};
		const portSource: ResolverSettingSource = macPortSetting?.source ?? {
			kind: "default",
			key: "mac-telnet",
		};
		const deliveryHost = deliveryHostSetting?.value.trim() || "255.255.255.255";
		const port = macPortSetting?.value ?? MAC_TELNET_PORT;
		return {
			input: redactTargetInput(input.targetInput),
			host: deliveryHost,
			mac,
			port,
			scheme: "http",
			tls: false,
			baseUrl: `mac-telnet://${mac}`,
			identity: cdb?.identity,
			recordIndex: cdb?.recordIndex,
			source: macSource,
			hostSource: deliverySource,
			portSource,
			sources: {
				host: deliverySource,
				port: portSource,
			},
		};
	}

	let candidate = rawCandidate;
	let arpResolvedMac: string | undefined;
	if (macCandidate) {
		if (
			input.macResolution &&
			normalizeMac(input.macResolution.mac) === macCandidate
		) {
			candidate = input.macResolution.ip;
			arpResolvedMac = macCandidate;
		} else {
			// A MAC with no CDB record and no opted-in resolution. The command
			// seam normally throws first with operation-specific guidance; this
			// guards direct callers and never lets a MAC reach `new URL`.
			throw new CentrsError({
				code: "target/mac-unresolved",
				summary: `Target ${rawCandidate} is a MAC address that could not be resolved to a host.`,
				remediation:
					"Pass an IP/hostname, add a CDB record for this MAC, or opt into host ARP resolution with `--resolve arp`.",
				context: { mac: macCandidate },
			});
		}
	}
	const parsedUrl = parseHostCandidate(candidate);
	// A bare host is not an explicit `http` choice, even though URL parsing
	// defaults it to http — only a written scheme pins the plain/TLS variant.
	const explicitScheme = /^https:\/\//i.test(candidate)
		? "https"
		: /^http:\/\//i.test(candidate)
			? "http"
			: undefined;
	const pinnedScheme =
		input.tls === undefined ? undefined : input.tls ? "https" : "http";
	if (
		pinnedScheme !== undefined &&
		explicitScheme !== undefined &&
		pinnedScheme !== explicitScheme &&
		(via === "rest-api" || via === "native-api")
	) {
		throw new CentrsError({
			code: "usage/conflicting-flags",
			summary: `The chosen \`via\` ${input.tls ? "requires TLS" : "is plain HTTP"}, but the target is written with \`${explicitScheme}://\`.`,
			// A bare `via=rest-api` or `native-api` would keep a record's saved TLS.
			remediation: `Drop \`${explicitScheme}://\` from the target or write \`${pinnedScheme}://\`. To connect ${input.tls ? "without" : "with"} TLS instead, ${
				via === "rest-api"
					? `use \`via=${explicitScheme}\``
					: "use `via=native-api`, and change a CDB record that saves `via=api-ssl` or `via=https`"
			}.`,
			context: { via, scheme: explicitScheme, tls: input.tls },
		});
	}
	const variant =
		explicitScheme ??
		pinnedScheme ??
		(input.restScheme === "secure" ? "https" : undefined);
	const fromSettings = (kind: "env" | "config") =>
		selectServicePort(
			via,
			(key) => {
				const name = servicePortEnvKey(key);
				const raw = (kind === "env" ? env : config)[name];
				if (raw === undefined) return undefined;
				return {
					value: parseServicePort(raw, name),
					source: { kind, key: name },
				};
			},
			variant,
		);
	const envService = fromSettings("env");
	const service =
		envService ??
		selectServicePort(
			via,
			(key) => cdb?.overrides.servicePorts?.[key],
			variant,
		) ??
		(cdb?.overrides.port !== undefined || env[ENV_PORT] !== undefined
			? undefined
			: fromSettings("config"));
	const fromRecord = hostFromCdbRecord(hostSetting, cdb);
	// The caller's own port outranks every service key and the configured port,
	// but not `--port` or `CENTRS_PORT`. One in
	// a configured host is no more than configured itself.
	const callerPort =
		fromRecord ||
		(hostSetting.source.kind === "config" &&
			(service !== undefined || config[ENV_PORT] !== undefined))
			? undefined
			: typedPort(candidate, parsedUrl);
	// A service key beats the generic port only in its own tier.
	const portSetting = resolveOptionalIntegerSetting(
		input.port,
		envService ? {} : env,
		ENV_PORT,
		"port",
		callerPort === undefined
			? (service?.setting ?? cdb?.overrides.port)
			: undefined,
		callerPort === undefined ? config : {},
	);
	const serviceWon = service !== undefined && portSetting === service.setting;
	const givenPort = (serviceWon ? undefined : portSetting?.value) ?? callerPort;
	const scheme =
		explicitScheme ??
		pinnedScheme ??
		(input.restScheme === "secure"
			? "https"
			: input.restScheme === "by-port" && !serviceWon && givenPort === 443
				? "https"
				: input.restScheme === "by-port" && !serviceWon && givenPort === 80
					? "http"
					: service?.tls
						? "https"
						: "http");

	const identitySource: ResolverSettingSource = arpResolvedMac
		? { kind: "arp", key: arpResolvedMac }
		: cdb && input.host === undefined && env[ENV_HOST] === undefined
			? { kind: "cdb", key: `record:${cdb.recordIndex}` }
			: hostSetting.source;

	// The CDB is WinBox's file: a bare port in a record's address is WinBox's,
	// never a REST, SSH or API port (#717). A record names those with its
	// per-service keys, or REST with an `http(s)://` address.
	const isNative = via === "native-api";
	const isSsh = via === "ssh";
	let port: number;
	let tls: boolean;
	let baseUrl: string;
	if (isSsh) {
		// SSH (sftp/scp/exec) addresses host:22 and carries its own crypto, so the
		// URL scheme is irrelevant. An explicit `--port` / URL port wins over 22.
		tls = false;
		port =
			portSetting?.value ??
			(fromRecord ? undefined : typedPort(candidate, parsedUrl)) ??
			22;
		baseUrl = `ssh://${formatHostForUrl(parsedUrl.hostname)}:${port}`;
	} else if (isNative) {
		// Native API ignores the URL scheme for its wire protocol; it defaults to
		// TCP 8728, or TLS (api-ssl) 8729 when the caller passed `https://` or an
		// explicit 8729. An explicit well-known port wins over the scheme so
		// `https://host --port 8728` stays plaintext instead of running a TLS
		// handshake against the plaintext API port. A port the caller typed in
		// the host (`host:9`, `http://host:9`) counts as explicit, as it does for
		// ssh and REST (#426); a matched CDB record's port may be WinBox's, so it
		// is left alone.
		const explicitPort = portSetting?.value ?? callerPort;
		// A saved `api-port=`/`api-ssl-port=` decides TLS by its name, not its
		// number; the well-known 8728/8729 inference still applies to every
		// other port source (CLI/env/config, legacy `port=`, a typed port).
		// A TLS choice in the `via` name outranks both.
		if (input.tls !== undefined) {
			tls = input.tls;
		} else if (serviceWon) {
			tls = service.tls;
		} else if (explicitPort === NATIVE_API_PORT) {
			tls = false;
		} else if (explicitPort === NATIVE_API_TLS_PORT) {
			tls = true;
		} else {
			tls = scheme === "https";
		}
		port = explicitPort ?? (tls ? NATIVE_API_TLS_PORT : NATIVE_API_PORT);
		baseUrl = `${tls ? "api-ssl" : "api"}://${formatHostForUrl(parsedUrl.hostname)}:${port}`;
	} else {
		tls = scheme === "https";
		port =
			portSetting?.value ??
			(fromRecord && explicitScheme === undefined
				? undefined
				: typedPort(candidate, parsedUrl)) ??
			defaultPortForScheme(scheme);
		baseUrl = `${scheme}://${formatHostForUrl(parsedUrl.hostname)}:${port}/rest`;
	}

	const tips =
		portSetting !== undefined && portSetting === cdb?.overrides.port
			? legacyPortTips(via, port, tls, {
					viaImplied: input.viaImplied === true,
					recordPinsVia: cdb.overrides.via !== undefined,
					explicitScheme,
				})
			: [];
	const portSource = resolvePortSource(
		portSetting,
		identitySource,
		port,
		scheme,
		isNative,
	);

	const sources: Record<string, ResolverSettingSource> = {
		host: identitySource,
		port: portSource,
	};

	return {
		input: redactTargetInput(input.targetInput),
		// WHATWG keeps an IPv6 hostname bracketed; sockets and ssh need the bare
		// address (`baseUrl` re-brackets it).
		host: parsedUrl.hostname.replace(/^\[(.*)\]$/, "$1"),
		port,
		scheme,
		tls,
		baseUrl,
		identity: cdb?.identity,
		recordIndex: cdb?.recordIndex,
		source: identitySource,
		hostSource: identitySource,
		portSource,
		...(tips.length ? { tips } : {}),
		sources,
	};
}

/**
 * The per-service port key for `via`, if one applies (#618). An explicit
 * scheme picks the plain or TLS variant and never falls through to the other;
 * with no scheme the stored variant decides, secure first. Only valid values
 * reach here (the CDB coercer drops invalid ones), so an invalid key counts as
 * absent. `undefined` means "behave as before" (legacy `port=` / defaults).
 */
function selectServicePort(
	via: RouterOsProtocol,
	read: (key: ServicePortKey) => ResolvedSetting<number> | undefined,
	explicitScheme: "http" | "https" | undefined,
): { setting: ResolvedSetting<number>; tls: boolean } | undefined {
	if (via === "ssh") {
		const setting = read("ssh-port");
		return setting ? { setting, tls: false } : undefined;
	}
	if (via !== "rest-api" && via !== "native-api") return undefined;
	if (explicitScheme !== "http") {
		const secure = read(via === "rest-api" ? "www-ssl-port" : "api-ssl-port");
		if (secure) return { setting: secure, tls: true };
	}
	if (explicitScheme !== "https") {
		const plain = read(via === "rest-api" ? "www-port" : "api-port");
		if (plain) return { setting: plain, tls: false };
	}
	return undefined;
}

/**
 * The port written in the host candidate, if any. WHATWG `URL` drops a
 * scheme-default port (`http://h:80`, `https://h:443`, and a bare `h:80`, which
 * parses as http), so an empty `URL.port` is re-read from the text. The URL has
 * already parsed, so `:digits` ending the authority can only be that port,
 * except in a bare IPv6 literal (`2001:db8::1`), which carries no port.
 */
export function typedPort(
	candidate: string,
	parsedUrl: URL,
): number | undefined {
	if (parsedUrl.port.length > 0) {
		return Number.parseInt(parsedUrl.port, 10);
	}
	if (isIP(candidate) === 6) {
		return undefined;
	}
	const [authority = ""] = candidate
		.replace(/^https?:\/\//i, "")
		.split(/[/?#]/, 1);
	const match = /:(\d+)$/.exec(authority);
	return match?.[1] !== undefined ? Number.parseInt(match[1], 10) : undefined;
}

/**
 * Advice to replace a record's legacy `port=` with the key of its service
 * (#621). With no `via`, only a well-known number says which service that is.
 * It never suggests saving a `via=`: that would pin every command on the record,
 * the SSH terminal and large SFTP uploads included.
 */
function legacyPortTips(
	via: RouterOsProtocol,
	port: number,
	tls: boolean,
	record: {
		viaImplied: boolean;
		recordPinsVia: boolean;
		explicitScheme: "http" | "https" | undefined;
	},
): Tip[] {
	const fix: string[] = [];
	if (via === "ssh") {
		fix.push(`Save it as ssh-port=${port}.`);
	} else if (via === "rest-api") {
		fix.push(`Save it as ${tls ? "www-ssl-port" : "www-port"}=${port}.`);
	} else if (via !== "native-api") {
		return [];
	} else if (
		record.viaImplied &&
		port !== NATIVE_API_PORT &&
		port !== NATIVE_API_TLS_PORT
	) {
		fix.push(
			`Save it under the service that listens there: api-port=${port}, api-ssl-port=${port}, www-port=${port} or www-ssl-port=${port}.`,
		);
	} else {
		fix.push(`Save it as ${tls ? "api-ssl-port" : "api-port"}=${port}.`);
		// A written scheme picks the variant, so it would hide the other key.
		if (
			record.explicitScheme !== undefined &&
			record.explicitScheme !== (tls ? "https" : "http")
		) {
			fix.push(
				`Also save the address without ${record.explicitScheme}://, which would hide that key.`,
			);
		}
	}
	// Only www-ssl-port= alone keeps one transport; the other keys do not pin.
	if (via !== "ssh" && !record.recordPinsVia && !(via === "rest-api" && tls)) {
		fix.push(
			"With no `via`, retrieve, api and execute then try native-api first and rest-api second; pass `--via` to use only one.",
		);
	}
	fix.push(
		"Before removing port=, save the port of every other service that needs one.",
	);
	return [
		buildTip(
			"tip/legacy-cdb-port",
			`The CDB record's port=${port} does not say which service it belongs to.`,
			fix.join(" "),
		),
	];
}

/**
 * True when the host is a matched CDB record's `target` rather than something
 * the caller typed (`--host`, `CENTRS_HOST`, config, or the positional itself).
 * A `__default__`-only resolution carries the positional as its target, so its
 * record index is the default record's.
 */
function hostFromCdbRecord(
	hostSetting: ResolvedSetting<string>,
	cdb: CdbResolution | undefined,
): boolean {
	return (
		cdb !== undefined &&
		hostSetting.source.kind === "target-input" &&
		cdb.recordIndex !== cdb.defaults?.recordIndex
	);
}

/**
 * Port provenance. When a port came from the settings ladder
 * (cli/env/comment-kv) its own source wins. Otherwise the port mirrors the
 * identity source, except a bare positional target on its scheme-default REST
 * port is attributed to the built-in default.
 */
function resolvePortSource(
	portSetting: ResolvedSetting<number> | undefined,
	identitySource: ResolverSettingSource,
	port: number,
	scheme: "http" | "https",
	isNative: boolean,
): ResolverSettingSource {
	if (portSetting) {
		return portSetting.source;
	}
	if (
		!isNative &&
		identitySource.kind === "target-input" &&
		port === defaultPortForScheme(scheme)
	) {
		return { kind: "default", key: `${scheme} default` };
	}
	return identitySource;
}

export function resolveAuth(
	credentials: {
		username?: string;
		password?: string;
		/** `--password-file`; conflicts with `password` (#672). */
		passwordFile?: string;
		sshKey?: string;
		/**
		 * The protocol never sends a target password (ssh: batch `execute`
		 * runs with `BatchMode=yes`; the interactive terminal leaves the
		 * prompt to OpenSSH). The source is still chosen, so a
		 * conflict is an error and "a password was given but not sent" tips
		 * can name it, but a password file is not read: one it cannot read,
		 * such as an image-wide `CENTRS_PASSWORD_FILE`, cannot stop a key or
		 * agent login (PR #674 review).
		 */
		sendsNoPassword?: boolean;
		/**
		 * The protocol sends the password only after another login is refused
		 * (sftp, #750): choose the source now, and read a password file through
		 * {@link ResolvedAuth.readPassword} when it is needed, so an unreadable
		 * one cannot stop a key or agent login.
		 */
		deferPasswordFile?: boolean;
	},
	env: Record<string, string | undefined>,
	cdb?: CdbResolution,
	config: Record<string, string | undefined> = {},
): ResolvedAuth {
	// `CENTRS_USERNAME`/`CENTRS_PASSWORD` are deliberately NOT threaded through
	// the `config` tier: `settings` refuses to write either (constitution: the
	// `__default__` CDB record is the credential store), and the config-file
	// loader itself does not surface them even when hand-added to the file —
	// a stronger defense than read-time redaction alone, since a hand-edited
	// credential line in `centrs.env` then can't function as a live source.
	const username = resolveStringSetting(
		credentials.username,
		env,
		"CENTRS_USERNAME",
		undefined,
		"username",
	);
	// SSH key path: --ssh-key → CENTRS_SSH_KEY → CDB `ssh-key=` comment-kv →
	// config → unset. Path only; the SFTP/SSH transport reads the file, centrs
	// never stores material.
	const sshKey = resolveStringSetting(
		credentials.sshKey,
		env,
		"CENTRS_SSH_KEY",
		undefined,
		"ssh-key",
		undefined,
		cdb?.overrides.sshKey,
		config,
	);
	// Value or file, flag then env (#672). A chosen file outranks CDB records
	// like `CENTRS_PASSWORD` does, so a missing one is an error, never a quiet
	// fall back to the record's password.
	const passwordChoice = chooseSecret(
		TARGET_PASSWORD_SECRET,
		{ value: credentials.password, file: credentials.passwordFile },
		env,
	);
	const password: ResolvedSetting<string> | undefined =
		passwordChoice === undefined
			? undefined
			: passwordChoice.kind === "file"
				? {
						value:
							credentials.sendsNoPassword === true ||
							credentials.deferPasswordFile === true
								? ""
								: readSecretFile(TARGET_PASSWORD_SECRET, passwordChoice),
						source: {
							kind: "file",
							key: passwordChoice.source.key ?? "--password-file",
						},
					}
				: {
						value: passwordChoice.value,
						source:
							passwordChoice.source.kind === "cli"
								? { kind: "explicit", key: "password" }
								: {
										kind: "env",
										key: passwordChoice.source.key ?? "CENTRS_PASSWORD",
									},
					};
	const def = cdb?.defaults;
	const cdbUsername =
		username === undefined && cdb?.username
			? {
					value: cdb.username,
					source: {
						kind: "cdb" as const,
						key: `record:${cdb.recordIndex}:user`,
					},
				}
			: undefined;
	const cdbPassword =
		password === undefined && cdb
			? {
					value: cdb.password,
					source: {
						kind: "cdb" as const,
						key: `record:${cdb.recordIndex}:password`,
					},
				}
			: undefined;
	// __default__ fallback: fill a field only when args/env and the matched
	// device record all left it unset. An empty device value is "unset".
	const defaultUsername =
		username === undefined &&
		cdbUsername === undefined &&
		def !== undefined &&
		def.username !== undefined
			? {
					value: def.username,
					source: {
						kind: "cdb" as const,
						key: `record:${def.recordIndex}:user`,
					},
				}
			: undefined;
	const defaultPassword =
		password === undefined &&
		def !== undefined &&
		def.password !== undefined &&
		(cdb?.password ?? "") === ""
			? {
					value: def.password,
					source: {
						kind: "cdb" as const,
						key: `record:${def.recordIndex}:password`,
					},
				}
			: undefined;
	const resolvedUsername = username ?? cdbUsername ?? defaultUsername;
	const resolvedPassword = password ?? defaultPassword ?? cdbPassword;

	return {
		username: resolvedUsername?.value,
		usernameSource: resolvedUsername?.source,
		password: resolvedPassword?.value ?? "",
		passwordProvided: resolvedPassword !== undefined,
		passwordSource: resolvedPassword?.source,
		...(credentials.deferPasswordFile === true &&
		passwordChoice?.kind === "file"
			? {
					readPassword: () =>
						readSecretFile(TARGET_PASSWORD_SECRET, passwordChoice),
				}
			: {}),
		sshKey: sshKey?.value,
		sshKeySource: sshKey?.source,
	};
}

/** An authority with userinfo: `user@host`, `user:pass@host`, with or without a scheme. */
const URL_USERINFO = /^\s*([a-z][a-z0-9+.-]*:\/\/)?[^/@\s]*@/i;
/** Leading whitespace and an optional `scheme://`, kept by redaction. */
const TARGET_PREFIX = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/)?/i;

/**
 * Where credentials could sit: a `:` before the LAST `@`, or explicit URL
 * userinfo. Display also masks a percent-encoded colon; lookup validation
 * allows that ambiguous spelling until CDB lookup has run. Bare `user@host`
 * remains a CDB identity candidate. Index arithmetic, so a password holding `/`, `?` or
 * `#` (which ends a URL authority early, CodeRabbit on PR #479) still counts,
 * and nothing can backtrack (CodeQL js/polynomial-redos).
 */
function targetCredentialsSpan(
	value: string,
	includeEncodedColon = true,
): { start: number; at: number } | undefined {
	const at = value.lastIndexOf("@");
	if (at < 0) return undefined;
	const prefix = TARGET_PREFIX.exec(value)?.[0] ?? "";
	const start = prefix.length;
	const urlUserinfo = prefix.includes("://") && URL_USERINFO.test(value);
	const userinfo = value.slice(start, at);
	return userinfo.includes(":") ||
		(includeEncodedColon && /%3a/i.test(userinfo)) ||
		urlUserinfo
		? { start, at }
		: undefined;
}

/**
 * A target string with any `user:pass@` or explicit URL userinfo replaced by
 * `***@`, for display (#478).
 * A target is echoed in `meta.target.input` and in error messages, so the
 * password part must never reach them, not even when the target is refused.
 * Everything up to the last `@` goes, so an odd password cannot slip past.
 * Other targets, including a CDB identity like `rtr@site`, pass unchanged.
 * An encoded colon is masked conservatively without changing lookup input.
 */
export function redactTargetInput(value: string): string;
export function redactTargetInput(
	value: string | undefined,
): string | undefined;
export function redactTargetInput(
	value: string | undefined,
): string | undefined {
	if (value === undefined) return value;
	const span = targetCredentialsSpan(value);
	return span
		? `${value.slice(0, span.start)}***${value.slice(span.at)}`
		: value;
}

function targetCredentialsError(value: string): CentrsError {
	const target = redactTargetInput(value);
	return new CentrsError({
		code: "input/invalid-target",
		summary: `A target must not carry credentials (\`user[:password]@\`): ${target}`,
		remediation:
			"Drop the `user:password@` part and pass the credentials with `--username` and `--password` (or `CENTRS_USERNAME`/`CENTRS_PASSWORD`, or a CDB record); give the target as `host[:port]` or `http(s)://host[:port]`.",
		context: { target },
	});
}

/**
 * Refuse a target that may hold a password, BEFORE any lookup whose miss would
 * echo it (#478): `resolveCdb`, the MCP allowlist, the fan-out selection. A
 * bare `user@host` is left to the lookup; a CDB identity may contain `@`.
 * Explicit URL userinfo is always refused, including percent-encoded forms.
 */
export function assertNoTargetPassword(value: string): void {
	if (targetCredentialsSpan(value, false)) throw targetCredentialsError(value);
}

/**
 * centrs never reads credentials from a target (#478): `user:pass@host` used
 * to be accepted with its credentials ignored, and echoed the password back.
 * After lookup, refuse any userinfo in the host to dial, from any source.
 */
export function assertNoTargetCredentials(value: string): void {
	if (targetCredentialsSpan(value) || URL_USERINFO.test(value)) {
		throw targetCredentialsError(value);
	}
}

export function parseHostCandidate(value: string): URL {
	const hasScheme = /^https?:\/\//i.test(value);
	// A bare IPv6 literal (`2001:db8::1`) has no port; URL needs it bracketed.
	const authority = isIP(value) === 6 ? `[${value}]` : value;
	let url: URL;
	try {
		url = new URL(hasScheme ? value : `http://${authority}`);
	} catch (cause) {
		throw invalidTargetError(value, cause);
	}
	if (url.hostname.split(".").some((label) => label.startsWith("-"))) {
		throw new CentrsError({
			code: "input/invalid-target",
			summary: "A host label must not start with a hyphen.",
			remediation:
				"Provide an IP address or hostname whose labels do not start with `-`; correct the selected CLI, environment, CDB or provider value.",
			context: { field: "host" },
		});
	}
	if (hasScheme && url.pathname !== "/" && url.pathname !== "") {
		throw new CentrsError({
			code: "input/invalid-target",
			summary: `Target URL must not include a path. Received: ${redactTargetInput(value)}`,
			remediation:
				"Pass only the RouterOS host or base URL, then provide the RouterOS menu path as the second positional argument.",
		});
	}
	return url;
}

/**
 * A `<router>` that is not a CDB handle and does not parse as a host (#381).
 * `quickchr:NAME` is the likely guess for a quickchr VM, so it names the flag.
 */
function invalidTargetError(value: string, cause: unknown): CentrsError {
	const quickchrGuess = /^quickchr:(.+)$/i.exec(value)?.[1];
	return new CentrsError({
		code: "input/invalid-target",
		summary: `Target is not a known device or a valid host: ${redactTargetInput(value)}`,
		remediation:
			quickchrGuess !== undefined
				? `Select a quickchr VM with the flag: \`--quickchr ${quickchrGuess}\` (there is no \`quickchr:\` target prefix).`
				: "Pass a CDB target or identity (see `centrs devices list`), an IP or hostname with optional `:port`, or an `http(s)://host[:port]` base URL.",
		context: { target: redactTargetInput(value) },
		cause,
	});
}

export function defaultPortForScheme(scheme: "http" | "https"): number {
	return scheme === "https" ? 443 : 80;
}

export function formatHostForUrl(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
