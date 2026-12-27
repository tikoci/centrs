/**
 * Protocol adapter registry.
 *
 * Typed seam that adapters plug into so the CLI, MCP and any later frontend
 * can discover adapters, capabilities, and `via` identifiers from one source.
 *
 * Status per protocol is the implementation reality (`implemented` flag).
 * Per-cell status across commands is in `docs/MATRIX.md`. Selection rules
 * are in `docs/CONSTITUTION.md` (protocol selection).
 *
 * Contract with MATRIX (asserted by `test/unit/protocol-registry.test.ts`):
 * every `CHR-passed` cell in the `docs/MATRIX.md` grid implies its protocol
 * here is `implemented: true` and lists the matching capability. MATRIX stays
 * the only status surface; this registry must never under-claim against it.
 */

export type ProtocolCapability =
	| "execute"
	| "retrieve"
	| "transfer"
	| "terminal"
	| "discover"
	| "measure"
	| "proxy";

export interface ProtocolPlan {
	id: string;
	capabilities: readonly ProtocolCapability[];
	notes: string;
	implemented: boolean;
}

export const protocolPlans = [
	{
		id: "rest-api",
		capabilities: ["retrieve", "execute", "transfer", "proxy"],
		notes:
			"RouterOS /rest. retrieve coded; cell status tracked in docs/MATRIX.md. Other capabilities are staged.",
		implemented: true,
	},
	{
		id: "native-api",
		capabilities: ["retrieve", "execute", "transfer", "proxy"],
		notes:
			"Binary API (TCP 8728 / TLS 8729). Transport base implemented in native-api.ts (word/sentence codec, login, tagged talk); command wiring tracked in docs/MATRIX.md.",
		implemented: true,
	},
	{
		id: "ssh",
		capabilities: ["execute", "terminal", "transfer"],
		notes:
			"Reuses host ssh client. execute/terminal/transfer all CHR-passed (docs/MATRIX.md); facts in ssh.ts, sftp.ts, terminal.ts.",
		implemented: true,
	},
	{
		id: "snmp",
		capabilities: ["retrieve"],
		notes: "Read-only metrics and identification.",
		implemented: false,
	},
	{
		id: "mndp",
		capabilities: ["discover"],
		notes:
			"Passive hint source only; not authoritative inventory. discover CHR-passed (docs/MATRIX.md); facts in src/data/mndp.ts.",
		implemented: true,
	},
	{
		id: "mac-telnet",
		capabilities: ["execute", "terminal"],
		notes:
			"Layer-2 execute path (UDP 20561). Codec + MD5/MTWEI session (mac-telnet.ts), interactive-console reader (mac-telnet-console.ts), and UDP transport + execute adapter wired into execute. terminal cell tracked in docs/MATRIX.md.",
		implemented: true,
	},
	{
		id: "romon",
		capabilities: ["execute"],
		notes:
			"Routed management overlay for execute. Lower priority than mac-telnet.",
		implemented: false,
	},
	{
		id: "winbox-terminal",
		capabilities: ["execute"],
		notes:
			"WinBox terminal protocol for execute. Lower priority than mac-telnet.",
		implemented: false,
	},
	{
		id: "btest",
		capabilities: ["measure"],
		notes:
			"MikroTik bandwidth test (peer protocol, TCP/UDP 2000). Explicit-only — never in the execute/retrieve downgrade chains. v1: client + server, EC-SRP5 + unauthenticated, TCP+UDP. Server and client CHR-passed; status in docs/MATRIX.md → Components (btest rows).",
		implemented: true,
	},
] as const satisfies readonly ProtocolPlan[];

export type RouterOsProtocol = (typeof protocolPlans)[number]["id"];

export const plannedProtocols = protocolPlans.map(
	(protocol) => protocol.id,
) as readonly RouterOsProtocol[];

/** A `via` value: its protocol, and whether the name also pins TLS on or off. */
export interface ViaChoice {
	protocol: RouterOsProtocol;
	tls?: boolean;
}

/**
 * Other names for the REST and native API transports (#131): short names, and
 * RouterOS's `/ip/service` names. A name for one variant of a service pins it,
 * so `https` never becomes plain HTTP. `api` is the exception: it is the short
 * name of native-api, and leaves TLS to the port and target.
 */
const viaAliases: Readonly<Record<string, ViaChoice>> = {
	rest: { protocol: "rest-api" },
	http: { protocol: "rest-api", tls: false },
	www: { protocol: "rest-api", tls: false },
	https: { protocol: "rest-api", tls: true },
	"www-ssl": { protocol: "rest-api", tls: true },
	api: { protocol: "native-api" },
	"api-ssl": { protocol: "native-api", tls: true },
};

export const viaAliasNames: readonly string[] = Object.keys(viaAliases);

/** Read a `via` value, a protocol id or an alias. `undefined` when it is neither. */
export function parseVia(value: string | undefined): ViaChoice | undefined {
	if (value === undefined) return undefined;
	if (plannedProtocols.includes(value as RouterOsProtocol)) {
		return { protocol: value as RouterOsProtocol };
	}
	const alias = Object.hasOwn(viaAliases, value)
		? viaAliases[value]
		: undefined;
	// A copy: the table is shared by every request in the process.
	return alias && { ...alias };
}

const protocolPlansById = Object.fromEntries(
	protocolPlans.map((protocol) => [protocol.id, protocol]),
) as Record<RouterOsProtocol, (typeof protocolPlans)[number]>;

export function getProtocolPlan(id: RouterOsProtocol): ProtocolPlan {
	return protocolPlansById[id];
}

export function protocolsWithCapability(
	capability: ProtocolCapability,
): readonly ProtocolPlan[] {
	return protocolPlans.filter((protocol) => {
		const capabilities: readonly ProtocolCapability[] = protocol.capabilities;
		return capabilities.includes(capability);
	});
}

export * from "./adapter.ts";
export * from "./mac-telnet.ts";
export * from "./mtwei.ts";
export * from "./native-api.ts";
