import { appendFile } from "node:fs/promises";
import { routerOsVersionAtLeast } from "../../src/core/preflight.ts";
import {
	BASELINE_SNAPSHOT,
	type ChrReuse,
	createChrReuse,
	type ReuseHooks,
} from "./chr-reuse.ts";

type Channel = "stable" | "long-term" | "testing" | "development";

/**
 * Guest architecture quickchr can boot (subset of its `Arch`). Default is the
 * host arch; `CENTRS_CHR_ARCH=arm64` forces an aarch64 CHR. quickchr 0.4.2's
 * arm64 REST-POST bug (a POST returned the prior GET's body) was gone by 0.4.7
 * (2026-08-04, arm64 CHR 7.23.3 under TCG), but this tier has not been run on
 * arm64 since, so no arm64 job is wired. x86 is the validated path.
 */
type Arch = "arm64" | "x86";

/**
 * A quickchr network specifier (subset). `"user"` is the SLIRP management NIC;
 * `socket-connect` is the loopback L2 netdev whose every guest Ethernet frame
 * QEMU streams to a host TCP server — the path the MNDP/L2 integration tests use.
 */
export type ChrNetworkSpec =
	| "user"
	| { type: "socket-connect"; port: number }
	| { type: "socket-listen"; port: number }
	| { type: "socket-mcast"; group: string; port: number };

/**
 * A host→guest port forward (quickchr `extraPorts` / `PortMapping`). The btest
 * client test boots with `{ name: "btest", host: 0, guest: 2000, proto: "tcp" }`
 * so a host TCP port (auto-allocated when `host: 0`) maps onto the guest's
 * `/tool/bandwidth-server` on 2000 — the host→guest mapping a direct
 * centrs-client → CHR-server test needs (a `user`/SLIRP guest is otherwise
 * unreachable from the host). The host port surfaces on the instance as
 * `chr.ports[name]`.
 */
export interface ChrPortForward {
	name: string;
	host: number;
	guest: number;
	proto: "tcp" | "udp";
}

interface ChrInstance {
	name: string;
	state: { version: string };
	restUrl: string;
	ports: { api: number; apiSsl: number; [key: string]: number };
	/** Host port forwarded to the guest's SSH (TCP/22) over the SLIRP NIC. */
	sshPort: number;
	subprocessEnv(): Promise<Record<string, string>>;
	destroy(): Promise<void>;
	/** Wait for the REST endpoint to answer; resolves true once booted. */
	waitForBoot(timeoutMs?: number): Promise<boolean>;
	/** Run a RouterOS console command (used here to set identity / discovery). */
	exec(
		command: string,
		options?: { timeout?: number },
	): Promise<{ output: string }>;
	/** Issue a REST request; GET is the default when no init is supplied. */
	rest(path: string, init?: RequestInit): Promise<unknown>;
	/** Stop and delete the machine (alias of destroy on newer quickchr). */
	remove(): Promise<void>;
	/** QEMU live snapshots (qcow2 boot disk; quickchr's default). */
	snapshot: {
		list(): Promise<{ name: string }[]>;
		save(name?: string): Promise<{ name: string }>;
		load(name: string): Promise<void>;
	};
}

interface StartOptions {
	version?: string;
	channel?: Channel;
	/** Guest architecture. Omitted = host arch (x86 on the maintainer's Intel Mac). */
	arch?: Arch;
	/**
	 * Extra RouterOS packages to install after boot (quickchr provisioning, e.g.
	 * `["container"]`). Lets the release/extended sweep validate centrs against a
	 * fuller RouterOS than the bare CHR image.
	 */
	packages?: string[];
	/** Override the generated machine name (L2 tests want a stable, unique name). */
	name?: string;
	/**
	 * Extra NICs beyond the default management network. The MNDP test boots
	 * `["user", { type: "socket-connect", port }]`: ether1 keeps REST/exec over
	 * SLIRP hostfwd, ether2 carries L2 broadcasts to the host bridge.
	 */
	networks?: readonly ChrNetworkSpec[];
	/**
	 * Extra host→guest port forwards beyond the management mappings. The btest
	 * client test forwards a host TCP port onto guest 2000 ({@link ChrPortForward}).
	 */
	extraPorts?: readonly ChrPortForward[];
	/**
	 * Boot disk format. quickchr defaults to `raw`; live snapshots need
	 * `qcow2`, so the shared reuse CHR (#612) boots with it. The guest sees the
	 * same RouterOS either way.
	 */
	bootDiskFormat?: "qcow2" | "raw";
	/**
	 * quickchr's managed login: a `quickchr` account plus a provisioned,
	 * batch-verified SSH key the descriptor hands to `--quickchr` consumers.
	 * quickchr only creates it when this is explicitly `true` at first boot.
	 */
	secureLogin?: boolean;
	/**
	 * Device-mode flags quickchr applies at boot (it power-cycles the VM to
	 * confirm them). A container test needs `{ mode: "advanced", enable:
	 * ["container"] }`; `/system/device-mode/update` on a running CHR blocks
	 * until a power cycle instead (#363).
	 */
	deviceMode?: { mode?: string; enable?: string[]; disable?: string[] };
	/** Boot disk size, e.g. `"512M"`, for tests that extract container images. */
	bootSize?: string;
}

const routerOsChannels = [
	"stable",
	"long-term",
	"testing",
	"development",
] as const satisfies readonly Channel[];

export function readEnv(
	record: Record<string, string | undefined>,
	key: string,
): string | undefined {
	return record[key];
}

export function isChrIntegrationEnabled(): boolean {
	return readEnv(Bun.env, "CENTRS_RUN_FAST_INTEGRATION") === "1";
}

export function exampleIds(count: number): number[] {
	return Array.from({ length: count }, (_, index) => index + 1);
}

// ---------------------------------------------------------------------------
// Device-behaviour contracts (#297)
//
// RouterOS answers the same question differently across releases. Every such
// split is DECLARED here rather than inline in a test, so it is visible in a
// diff and the next reader learns it instead of rediscovering it from a red
// `long-term` gate. Add to this section rather than hard-coding one version's
// answer at a call site; see `test/AGENTS.md` → "Device-dependent expectations".
//
// Three shapes, and they are not interchangeable:
//   - an ACCEPTED SET, when several codes are all correct — `VALIDATION_REJECT_CODES`
//   - a WORDING CONTRACT, when device error wording differs — `PARSE_REJECTED`, `PARSE_REJECTED_HINT`
//   - a VERSION BOUNDARY, when the behaviour genuinely changed — the `*_SINCE` constants, via `routerOsAtLeast(...)`
//
// Gate on the running VERSION, never the channel name: channels move, and a
// version is what the device actually reports. State whether a boundary was
// measured on both sides or merely bracketed — `PROPLIST_HIGHLIGHT_SPLIT_SINCE`
// is the worked example of an honest bracket.
// ---------------------------------------------------------------------------

/**
 * RouterOS classifies a *validation reject* differently across versions. For an
 * unknown attribute (e.g. `no-such-arg=x`), the RouterOS `:parse` output differs:
 *   - ≥ 7.23 reports `bad parameter <name>` → centrs `validation/unknown-attribute`
 *   - ≤ 7.21.x reports a generic `syntax error (line/col)` → centrs `validation/syntax`
 * centrs cannot tell "unknown attribute" from "syntax error" on the older wording,
 * so both are correct "validation rejected, nothing ran" outcomes. Integration
 * tests assert the reject is one of these, not the exact sub-code.
 * (JG-14: surfaced by the 7.21.4 long-term CHR run.)
 */
export const VALIDATION_REJECT_CODES: readonly string[] = [
	"validation/unknown-attribute",
	"validation/syntax",
];

/**
 * `:tobool` string-argument coercion changed mid-7.x (#296).
 *   - ≥ 7.22: `[:tobool "yes"]` → `bool`/`true`, `[:tobool "no"]` → `bool`/`false`
 *   - ≤ 7.21.x: `[:tobool "yes"/"no"]` → `nil`/empty. Numeric `0`/`1` agree on
 *     both, so only the string arguments move.
 *
 * Measured on booted CHRs: old on 7.20.8 and 7.21.5, new on 7.22, 7.22.1,
 * 7.23beta5, 7.23 and 7.23.3. 7.21.5 and 7.22 are adjacent releases, so this
 * threshold sits exactly on the observed change.
 *
 * Re-derive with `bun run explain:probe:version-floors`.
 */
export const TOBOOL_STRING_COERCED_SINCE = "7.22";

/**
 * When native-API `/execute as-string` traps `action timed out (13)` for a
 * script that runs past ~60 s (#639).
 *   - new: when the script FINISHES (`:delay 65s` → trap at ~65 s)
 *   - old: at a fixed ~60 s, while the script keeps running
 * Either way the script runs to the end; only the reply is lost.
 *
 * Measured on booted CHRs: old on 7.24.6; new on 7.25 and 7.25.1. The 7.25
 * betas and RCs were never booted, so the change is only bracketed to
 * `(7.24.6, 7.25]`; this names the first build of the 7.25 line, as
 * `PROPLIST_HIGHLIGHT_SPLIT_SINCE` does. The 7.25 changelog's
 * `:execute as-string` entries (first listed in 7.25beta3) are the likely
 * cause, unconfirmed.
 */
export const EXECUTE_AS_STRING_TRAPS_AT_SCRIPT_END_SINCE = "7.25beta1";

/**
 * From this version a failed SSH command always ends with a nonzero exit.
 * Before it, RouterOS sometimes sends exit 0 when the script is the first to
 * use some menus since boot (#741). Measured on both sides: 7.26beta1 sends
 * exit 0 and 7.26beta3 does not, and the 7.26beta3 changelog lists the fix
 * (`ssh - fix a failed command returning a successful exit status`).
 */
export const SSH_FAILED_EXIT_STATUS_SINCE = "7.26beta3";

/**
 * Where the highlighter starts the error run for
 * `/interface/print .proplist={name;comment}` (#296).
 *   - new: first `error` byte is the `{` (offset 27)
 *   - old: first `error` byte is the `.` of `.proplist` (offset 17)
 *
 * Measured on booted CHRs: old on 7.21.5, 7.22 and 7.22.1; new on 7.23beta5,
 * 7.23 and 7.23.3. **7.23beta1..beta4 were never booted**, so the change is
 * only bracketed to `(7.22.1, 7.23beta5]` — this constant names the first build
 * of the 7.23 line because every version any QA channel runs classifies the
 * same for any threshold inside that gap. Booting a 7.23beta1..4 is what would
 * narrow it; until then do not read this value as a measured first-affected
 * build.
 *
 * Note the split is about the DEVICE's offset, not about what `explain` should
 * say for a brace array in an argument — that is #259.
 *
 * Re-derive with `bun run explain:probe:version-floors`.
 */
export const PROPLIST_HIGHLIGHT_SPLIT_SINCE = "7.23beta1";

/** #684: 7.26beta5 traps "unknown parameter .json", beta6 was not
 * published, and 7.26beta7 accepts it. Only a read-side test oracle. */
export const JSON_REPLIES_SINCE = "7.26beta7";

/**
 * Firewall `find where` started matching unquoted `dst-port=80` and
 * `protocol=tcp`, where older CLI typing selected no rows. API query words
 * match the printed values on both sides.
 *
 * Measured: no CLI matches on 7.23.8/7.24.5; matches on 7.25beta3, 7.25beta5,
 * 7.25rc1 and 7.26beta1. The change is bracketed to (7.24.5, 7.25beta3];
 * 7.25beta1..beta2 were not booted: their public CHR downloads returned 404
 * when probed on 2026-10-09. This threshold names the first observed build
 * with the new behavior, not a measured first-affected build. Re-derive with
 * retrieve-query.test.ts (QY2).
 */
export const FIREWALL_WHERE_UNQUOTED_LITERALS_SINCE = "7.25beta3";

/**
 * A REST user whose group has `rest-api` but not `api` stopped being refused.
 *   - old: every REST request, a GET included, is HTTP 500
 *     `std failure: not allowed (9)`
 *   - new: the request runs under the group's other policies
 *
 * Measured: old on 7.23.8, 7.25 and 7.26beta1; new on 7.26beta3. 7.26beta2
 * was not booted; the 7.26beta3 changelog carries the fix ("fix REST API login
 * for users with rest-api policy, but without api policy"), so this threshold
 * is the changelog's build. Re-derive with rest-permission.test.ts (P3).
 */
export const REST_API_WITHOUT_API_POLICY_SINCE = "7.26beta3";

/**
 * CMR (`/cmr`, `/cmr/client`, the optional `cmr` package) first shipped in
 * 7.26beta1 (MikroTik manual). No earlier build has the menus, so
 * this is the capability floor, not the lab default. The CMR lab pins a
 * current beta independently of `CENTRS_CHR_CHANNEL`; see `cmr-lab.ts`.
 */
export const CMR_SINCE = "7.26beta1";

/**
 * MNDP TLVs that appear by version (tikoci/m2ir#4, centrs#668). TLV 18
 * `running` is absent on 7.19.4 and present from 7.20 (changelog 7.20: "report
 * router as CAPsMAN on MNDP under running parameter"). TLV 19 TTL is absent on
 * 7.24beta1 and older and captured on 7.24.5+. The gate is the 7.24 release,
 * whose changelog adds the dying gasp ("sends packet with TTL=0"), so TLV 19
 * ships in 7.24.0; `routerOsAtLeast` orders 7.24 betas and release
 * candidates below it. 7.24.0–7.24.4 are changelog-grounded, not captured.
 */
export const MNDP_RUNNING_TLV_SINCE = "7.20";
/**
 * `/ip/neighbor/discovery-settings discover-interval` exists from 7.16
 * (changelog 7.16: "added discover-interval setting", default 30 s; the period
 * was a fixed 60 s before). Changelog-grounded, not booted on both sides.
 */
export const MNDP_DISCOVER_INTERVAL_SINCE = "7.16";
export const MNDP_TTL_TLV_SINCE = "7.24";

/**
 * A controller login without both `write` and `reboot` lost
 * `/cmr/device/run-script` (#456, #527; CMR15, CMR18).
 *   - old: it runs, and the client script runs with `read,write,test,reboot`
 *   - new: refused, `not enough permissions (9)`: native-api
 *     `routeros/permission-denied`, REST HTTP 500 → `routeros/permission-denied`.
 *     `execute --cmr` then dispatches nothing and throws
 *     `cmr/selection-incomplete` with `routeros/permission-denied` causes.
 *
 * Measured: old on 7.26beta1; new on 7.26beta3, 7.26beta4 and 7.26beta5.
 * The boundary is exact for every published build: 7.26beta2 was never
 * published (its CHANGELOG is 404), so beta3 is the first build after beta1.
 * MikroTik's note on #456 placed the fix in beta2, which shipped as beta3.
 * Per-build CMR behaviour: tikoci/quickchr examples/cmr/FINDINGS.md.
 */
export const CMR_RUN_SCRIPT_NEEDS_WRITE_REBOOT_SINCE = "7.26beta3";

/**
 * `/cmr/client get local-id` inside a CMR script (CMR-D7, #527).
 *   - old: masked as `*****`
 *   - new: the full 128-hex value, the same as a host-side read
 *
 * Measured: old on 7.26beta1 and 7.26beta3; new on 7.26beta4 and 7.26beta5.
 * 7.26beta3 and 7.26beta4 are adjacent builds, so this threshold sits exactly
 * on the observed change.
 */
export const CMR_CLIENT_LOCAL_ID_UNMASKED_SINCE = "7.26beta4";

/**
 * A client-side `/user/add … group=read` from a CMR script (CMR11, CMR11b;
 * #527).
 *   - old: refused at run time, `not enough permissions (9)` → centrs
 *     `cmr/policy-denied`; CMR scripts lacked `policy`
 *   - new: it runs and the user is created
 *
 * Measured: old on 7.26beta1 and 7.26beta3; new on 7.26beta4 and 7.26beta5
 * (adjacent builds, so exact). This suite does not measure the other policies.
 * quickchr's CMR policy study did on 7.26beta5 (examples/cmr/FINDINGS.md):
 * user and group add, a plaintext secret read and an unencrypted backup all
 * ran, and `/tool/sniffer/start` returned success (whether the sniffer ran was
 * not read back), from a controller login without `policy` or `sensitive`.
 */
export const CMR_SCRIPT_USER_ADD_ALLOWED_SINCE = "7.26beta4";

/**
 * `/cmr/vlan/add` without `port-labels` (CMR17, #527).
 *   - old: added; it would provision every port of every selected device
 *   - new: refused, `missing =port-labels=` (native-api `routeros/api-trap`,
 *     REST HTTP 400 `routeros/request-failed`); nothing is added
 *
 * Measured: old on 7.26beta1 and 7.26beta3; new on 7.26beta4 and 7.26beta5
 * (adjacent builds, so exact). The 7.26beta4 changelog has "fix VLAN rules
 * being applied to all ports when port-labels is not set".
 */
export const CMR_VLAN_PORT_LABELS_REQUIRED_SINCE = "7.26beta4";

/**
 * How a `:parse` REJECTION reads, as an accepted set rather than one wording
 * (#296) — the `VALIDATION_REJECT_CODES` pattern applied to raw device text.
 *
 * `syntax error (line L column C)` is the usual form, but 7.21.5 answers
 * `expected end of command (line 1 column 18)` for
 * `/interface/print .proplist={name;comment}` — which contains no "error" at
 * all, so the obvious `/error/` test silently accepts nothing and the older
 * wording reads as a PASS on the wrong grounds.
 *
 * Measured across the wordings all four QA channels currently produce for the
 * five brace inputs in `explain-values.test.ts`: 7.21.5 (long-term), 7.23.3
 * (stable) and 7.24rc4 (testing/development) emit only these two forms.
 * Re-derive with `bun run explain:probe:version-floors`.
 */
export const PARSE_REJECTED = /syntax error|expected end of command/;

/**
 * Any hint that `:parse` rejected, for asserting that a command parsed CLEANLY.
 *
 * Deliberately WIDER than {@link PARSE_REJECTED}: a positive assertion should
 * name the wordings it accepts, but a negative one must not let an unrecognized
 * complaint through just because it is not on the list.
 */
export const PARSE_REJECTED_HINT = /error|expected end of command/;

/**
 * Rejoin RouterOS `print` column wrapping so an assertion reads the VALUE a
 * console read returned, not the device's line layout.
 *
 * Grounded on CHR 7.24.2 vs 7.24.3 (GH#352; the same break lands on 7.23.6 and
 * 7.25beta4). A settings menu with exactly ONE property — `/system/identity` is
 * the only one centrs reads — started printing its value one character per
 * line, each continuation indented to the value column:
 *
 * ```text
 * 7.24.2   "  name: CHR"
 * 7.24.3   "  name: C\n        H\n        R"
 * ```
 *
 * It is **not** a terminal-width effect and **not** transport-specific: REST
 * `POST /rest/execute` wraps identically to the ssh and mac-telnet consoles
 * (measured on a stock CHR with no client width negotiated at all), and every
 * multi-property `print` — `/system/resource`, `/system/clock`, `/system/note`,
 * `/system/health`, and every table `print` — is unaffected on both builds.
 * `:put [/system/identity/get name]` also stays clean.
 *
 * So the layout of a one-property `print` is not stable across RouterOS
 * versions and must not be asserted on. This removes exactly the wrap join — a
 * newline plus the continuation indent — and nothing else, so a value's own
 * inner spacing survives and an assertion still has to match the label and the
 * single-space separator RouterOS prints (`name: CHR`), not merely the identity
 * text loose in the stream. On an unwrapped build it is a no-op.
 *
 * What it cannot recover: an identity containing whitespace. The device wraps
 * that whitespace onto a line of its own, which the console's trailing-padding
 * trim then erases — the information is gone before any client sees it. The
 * fixtures use quickchr's whitespace-free identity, and these examples are
 * evidence about the console round-trip, not about identity spelling.
 */
export function collapsePrintWrapping(text: string): string {
	return text.replace(/\r?\n[ \t]+/g, "");
}

/**
 * Compare two RouterOS version strings (e.g. "7.21.4 (long-term) ...", "7.23",
 * "7.23beta2"). Returns true when `running` ≥ `target`, ordering on
 * major.minor.patch, then prerelease stage (beta < rc < release), then the stage
 * number — so 7.23beta1 < 7.23beta2 < 7.23rc1 < 7.23 < 7.23.1. Used to
 * version-gate features that only exist on newer RouterOS — e.g. the `/file/copy`
 * REST endpoint, first seen in 7.23beta2 (so a 7.23beta1 testing build must gate
 * out). A release with no suffix sorts above any beta/rc of the same x.y.
 * Promoted to `src/core/preflight.ts` (#129); this wrapper stays for the
 * existing integration-test callers.
 */
export function routerOsAtLeast(running: string, target: string): boolean {
	return routerOsVersionAtLeast(running, target);
}

function asChannel(value: string | undefined): Channel {
	if (routerOsChannels.some((channel) => channel === value)) {
		return value as Channel;
	}
	return "stable";
}

const routerOsArches = ["arm64", "x86"] as const satisfies readonly Arch[];

/** `CENTRS_CHR_ARCH` → a known arch, or undefined to let quickchr pick the host arch. */
export function asArch(value: string | undefined): Arch | undefined {
	return routerOsArches.find((arch) => arch === value?.trim());
}

/** `CENTRS_CHR_PACKAGES` (comma/whitespace-separated) → a clean package list. */
export function parsePackages(value: string | undefined): string[] {
	if (!value) {
		return [];
	}
	return value
		.split(/[\s,]+/)
		.map((pkg) => pkg.trim())
		.filter(Boolean);
}

export function splitQuickChrAuth(raw: string): {
	username: string;
	password: string;
} {
	const separator = raw.indexOf(":");
	if (separator === -1) {
		return {
			username: raw,
			password: "",
		};
	}

	return {
		username: raw.slice(0, separator),
		password: raw.slice(separator + 1),
	};
}

export interface StartedChr {
	chr: ChrInstance;
	env: Record<string, string>;
	requestedChannel?: Channel;
	requestedVersion?: string;
	/** The arch quickchr was asked to boot, when `CENTRS_CHR_ARCH` pinned one. */
	requestedArch?: Arch;
}

/**
 * A freshly-booted CHR brings its services up in stages: the REST endpoint
 * (which `waitForBoot` polls) can answer before the binary API service is
 * listening, so a cold `connectNativeApi` races it and gets refused/reset —
 * an intermittent `transport/connection-refused` (raw `ECONNREFUSED`/`ECONNRESET`
 * on a slow long-term boot). That is a **boot-readiness** race in the test, not a
 * product fault: production must surface a refusal immediately, so the retry
 * lives here, not in `src/`.
 *
 * Retries `attempt` only while it fails with a *transient connect* error; any
 * other rejection (e.g. `transport/auth-failed` — the expected terminal result of
 * the bad-credentials test) propagates immediately, so assertions are unweakened.
 */
const TRANSIENT_CONNECT_CODES = new Set([
	// centrs-mapped transport codes (connectNativeApi → mapConnectError / timeout)
	"transport/connection-refused",
	"transport/timeout",
	// raw socket error codes — Bun/Node set these on `error.code` directly
	"ECONNREFUSED",
	"ECONNRESET",
]);

function isTransientConnect(error: unknown): boolean {
	const code = (error as { code?: string }).code;
	if (typeof code === "string" && TRANSIENT_CONNECT_CODES.has(code)) {
		return true;
	}
	// Fallback only for errors that carry the errno in the message text, not `.code`.
	const message = String((error as { message?: string }).message ?? "");
	return /ECONNREFUSED|ECONNRESET/.test(message);
}

export async function withBootReadyRetry<T>(
	attempt: () => Promise<T>,
	{ timeoutMs = 90_000, intervalMs = 2_000 } = {},
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await attempt();
		} catch (error) {
			if (!isTransientConnect(error) || Date.now() >= deadline) {
				throw error;
			}
			await Bun.sleep(intervalMs);
		}
	}
}

/**
 * The CHR build the env selects: `CENTRS_CHR_VERSION` pins a version (it wins
 * over the channel), else `CENTRS_CHR_CHANNEL` (default `stable`), plus the
 * `CENTRS_CHR_ARCH` and `CENTRS_CHR_PACKAGES` pins. {@link startIntegrationChr}
 * boots it and {@link prefetchIntegrationChrImage} caches it, so the two can
 * never disagree about which image a run needs.
 */
export function integrationChrSelection(
	env: Record<string, string | undefined> = Bun.env,
): {
	version?: string;
	channel: Channel;
	arch?: Arch;
	packages: string[];
} {
	const version = readEnv(env, "CENTRS_CHR_VERSION")?.trim();
	const arch = asArch(readEnv(env, "CENTRS_CHR_ARCH"));
	return {
		...(version ? { version } : {}),
		channel: asChannel(readEnv(env, "CENTRS_CHR_CHANNEL")),
		...(arch ? { arch } : {}),
		packages: parsePackages(readEnv(env, "CENTRS_CHR_PACKAGES")),
	};
}

let prefetchedBuild:
	| { channel: Channel; arch?: Arch; version: string }
	| undefined;

/** Reuse the build resolved by this test process's preload for later boots. */
export function prefetchedChrVersion(
	selection: ReturnType<typeof integrationChrSelection>,
	extra: Partial<StartOptions>,
	prefetched = prefetchedBuild,
): string | undefined {
	if (selection.version || extra.version || extra.channel) return undefined;
	if (extra.arch && extra.arch !== selection.arch) return undefined;
	if (
		prefetched?.channel !== selection.channel ||
		prefetched.arch !== selection.arch
	)
		return undefined;
	return prefetched.version;
}

/**
 * Download and cache the selected CHR image without booting it (quickchr
 * `cacheAdd`, the library form of `quickchr cache add`). On a cold cache the
 * first boot otherwise downloads inside a test's timeout: 108.8 s of a 120 s
 * budget for a 43 MB image at 0.4 MB/s during #467, which reads as a product
 * hang (#468). Runs from `test/integration/preload.ts` and `bun run
 * chr:prefetch`, outside every test timeout. Covers the image only; extra
 * packages still download at boot.
 */
export async function prefetchIntegrationChrImage(
	env: Record<string, string | undefined> = Bun.env,
): Promise<{ version: string; arch: Arch; cacheHit: boolean; path: string }> {
	const selection = integrationChrSelection(env);
	const moduleName = "@tikoci/quickchr";
	const quickChrModule = (await import(moduleName)) as unknown as {
		cacheAdd(options: {
			version?: string;
			channel?: Channel;
			arch?: Arch;
		}): Promise<{
			version: string;
			arch: Arch;
			cacheHit: boolean;
			path: string;
		}>;
	};
	const result = await quickChrModule.cacheAdd({
		...(selection.version
			? { version: selection.version }
			: { channel: selection.channel }),
		...(selection.arch ? { arch: selection.arch } : {}),
	});
	if (env === Bun.env && !selection.version)
		prefetchedBuild = {
			channel: selection.channel,
			arch: selection.arch,
			version: result.version,
		};
	return result;
}

/** Per-call options that are not quickchr boot options. */
export interface AcquireOptions {
	/**
	 * Lease the process's shared default CHR, restored to its baseline snapshot,
	 * instead of booting a private one (#612; see `chr-reuse.ts`). Only for the
	 * default fixture: combining it with any boot override is an error, because
	 * an override must never be dropped to attach to the shared VM. That error
	 * is raised whether or not reuse is enabled, so a misuse cannot pass only
	 * under the rollback switch. Otherwise `reuse` is ignored (private boot)
	 * when `CENTRS_CHR_REUSE=0`.
	 */
	reuse?: boolean;
}

export function isChrReuseEnabled(
	env: Record<string, string | undefined> = Bun.env,
): boolean {
	return readEnv(env, "CENTRS_CHR_REUSE")?.trim() !== "0";
}

/** Bounded readiness after a boot or a restore. */
const REUSE_READY_TIMEOUT_MS = 60_000;
const REUSE_MARKER = "centrsReuseDirty";
// `:typeof` of the marker, grounded on CHR 7.25.1: `bool` once set, `nothing`
// for a global that is declared but unset (the restored baseline).
const MARKER_SET = "bool";
const MARKER_UNSET = "nothing";
/** Boot options of a CHR that will be snapshotted: live snapshots need qcow2. */
export const REUSE_BOOT_OPTIONS: Partial<StartOptions> = {
	bootDiskFormat: "qcow2",
};

async function waitForTcp(port: number, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const socket = await Bun.connect({
				hostname: "127.0.0.1",
				port,
				socket: { data() {} },
			});
			socket.end();
			return;
		} catch (error) {
			lastError = error;
			await Bun.sleep(500);
		}
	}
	throw new Error(
		`TCP ${port} not accepting connections within ${timeoutMs}ms: ${String(lastError)}`,
	);
}

/**
 * Flush this process's stale keep-alive sockets to the CHR's REST port.
 *
 * Bun's `fetch` pools idle sockets per host:port. A socket pooled before a
 * restore belongs to a TCP session the restored guest never saw, so the next
 * request on it fails at once with ECONNRESET — measured on the first REST
 * request of every lease. Throwaway GETs here consume (and evict) those
 * sockets before the test runs; two consecutive successes mean the pool is
 * clean. This is harness readiness, not a retry of anything under test.
 */
async function drainFetchPool(chr: ChrInstance): Promise<void> {
	const url = `${chr.restUrl.replace(/\/$/, "")}/rest/system/identity`;
	const auth = splitQuickChrAuth(
		readEnv(await chr.subprocessEnv(), "QUICKCHR_AUTH") ?? "admin:",
	);
	const headers = {
		authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`,
	};
	let consecutive = 0;
	let lastError: unknown;
	for (let attempt = 0; attempt < 10 && consecutive < 2; attempt++) {
		try {
			// Same init shape as the centrs REST adapter: Bun keys its socket
			// pool on the TLS options too, so a plain fetch would drain a
			// different pool than the one the test's requests use.
			const response = await fetch(url, {
				headers,
				// A stale socket can hang instead of resetting; a live CHR answers
				// this GET in milliseconds.
				signal: AbortSignal.timeout(1_500),
				tls: { rejectUnauthorized: true },
			} as RequestInit);
			await response.arrayBuffer();
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			consecutive += 1;
		} catch (error) {
			lastError = error;
			consecutive = 0;
		}
	}
	if (consecutive < 2) {
		throw new Error(
			`REST on ${chr.name} did not answer twice in a row after the restore: ${String(lastError)}`,
		);
	}
}

/**
 * quickchr-backed hooks for {@link createChrReuse}. Readiness is REST
 * (`waitForBoot`) plus the native-API port accepting a fresh TCP connection;
 * cleanliness is a RAM-only `:global` marker set just before `loadvm`, which a
 * real restore erases.
 */
export function quickChrReuseHooks(
	boot: () => Promise<ChrInstance>,
	log: (message: string) => void = (message) => console.error(message),
): ReuseHooks<ChrInstance> {
	return {
		boot,
		async saveBaseline(chr) {
			// quickchr's save() reads the snapshot list back and throws when the
			// entry is missing, so a resolved save is a verified baseline.
			// quickchr 0.5.4+ gives savevm/loadvm their own monitor budgets
			// (quickchr#80); 0.5.2's flat 5 s often cut a 128 MiB savevm short.
			await chr.snapshot.save(BASELINE_SNAPSHOT);
		},
		async markDirty(chr) {
			// `exec` resolves with RouterOS's error text rather than throwing, so
			// read the marker back: only `bool` proves it was set.
			const { output } = await chr.exec(
				`:global ${REUSE_MARKER} true; :put [:typeof $${REUSE_MARKER}]`,
				{ timeout: 10_000 },
			);
			if (output.trim() !== MARKER_SET) {
				throw new Error(
					`setting the reuse marker on ${chr.name} returned ${JSON.stringify(output.trim())}, not "${MARKER_SET}"`,
				);
			}
		},
		async restoreBaseline(chr) {
			await chr.snapshot.load(BASELINE_SNAPSHOT);
		},
		async ready(chr) {
			if (!(await chr.waitForBoot(REUSE_READY_TIMEOUT_MS))) {
				throw new Error(
					`REST not ready within ${REUSE_READY_TIMEOUT_MS}ms on ${chr.name}`,
				);
			}
			await waitForTcp(chr.ports.api, REUSE_READY_TIMEOUT_MS);
			await drainFetchPool(chr);
		},
		async assertClean(chr) {
			const { output } = await chr.exec(
				`:global ${REUSE_MARKER}; :put [:typeof $${REUSE_MARKER}]`,
				{ timeout: 10_000 },
			);
			const result = output.trim();
			if (result === MARKER_SET) {
				throw new Error(
					`the pre-restore marker survived on ${chr.name}: the baseline was not restored`,
				);
			}
			// Anything but `nothing` (an unset global) is an unproven router, for
			// example `syntax error (line 1 column N)` from a failed check.
			if (result !== MARKER_UNSET) {
				throw new Error(
					`the reuse marker check on ${chr.name} returned ${JSON.stringify(result)}, not "${MARKER_UNSET}": the restore is unproven`,
				);
			}
		},
		async remove(chr) {
			await chr.remove();
		},
		log,
	};
}

/**
 * A view of the shared instance whose `destroy()`/`remove()` release the lease
 * instead of deleting the VM. Everything else reads through to the real handle.
 */
function leasedView(chr: ChrInstance, release: () => void): ChrInstance {
	const view = Object.create(chr) as ChrInstance;
	const releaseAsync = async (): Promise<void> => {
		release();
	};
	Object.defineProperties(view, {
		destroy: { value: releaseAsync },
		remove: { value: releaseAsync },
	});
	return view;
}

let processChrReuse: ChrReuse<ChrInstance> | undefined;

/**
 * Remove the process's shared CHR, if one was booted. Registered as a global
 * `afterAll` by `test/integration/preload.ts`, so it runs once after every file
 * in the `bun test` process.
 */
export async function disposeProcessChrReuse(): Promise<void> {
	const reuse = processChrReuse;
	processChrReuse = undefined;
	await reuse?.dispose();
}

export async function bootIntegrationChr(
	extra: Partial<StartOptions>,
): Promise<ChrInstance> {
	const selection = integrationChrSelection();
	const requestedVersion = selection.version;
	const requestedChannel = selection.channel;
	const requestedArch = selection.arch;
	const requestedPackages = selection.packages;
	const prefetchedVersion = prefetchedChrVersion(selection, extra);
	const options: StartOptions = {
		...(requestedVersion
			? { version: requestedVersion }
			: prefetchedVersion
				? { version: prefetchedVersion }
				: { channel: requestedChannel }),
		// Env supplies defaults; an explicit `extra` (a test's own boot options) wins.
		...(requestedArch ? { arch: requestedArch } : {}),
		...(requestedPackages.length > 0 ? { packages: requestedPackages } : {}),
		...extra,
	};
	const moduleName = "@tikoci/quickchr";
	const quickChrModule = (await import(moduleName)) as unknown as {
		QuickCHR: {
			start(options: StartOptions): Promise<ChrInstance>;
		};
	};
	return quickChrModule.QuickCHR.start(options);
}

async function acquireChr(
	extra: Partial<StartOptions>,
	acquire: AcquireOptions,
): Promise<ChrInstance> {
	if (!acquire.reuse) {
		return bootIntegrationChr(extra);
	}
	if (Object.keys(extra).length > 0) {
		throw new Error(
			`startIntegrationChr: reuse is only for the default fixture; boot overrides (${Object.keys(extra).join(", ")}) need a private CHR`,
		);
	}
	if (!isChrReuseEnabled()) {
		return bootIntegrationChr({});
	}
	processChrReuse ??= createChrReuse(
		quickChrReuseHooks(() => bootIntegrationChr(REUSE_BOOT_OPTIONS)),
	);
	const lease = await processChrReuse.acquire();
	if (lease === undefined) {
		return bootIntegrationChr({});
	}
	return leasedView(lease.instance, lease.release);
}

export async function startIntegrationChr(
	extra: Partial<StartOptions> = {},
	acquire: AcquireOptions = {},
): Promise<StartedChr> {
	const selection = integrationChrSelection();
	const requestedVersion = selection.version;
	const requestedChannel = selection.channel;
	const chr = await acquireChr(extra, acquire);
	const env = await chr.subprocessEnv();

	return {
		chr,
		env,
		requestedChannel: requestedVersion ? undefined : requestedChannel,
		requestedVersion: requestedVersion || undefined,
		// Env-derived, like requestedChannel/requestedVersion — reflects the
		// CENTRS_CHR_ARCH pin, not an `extra` boot-option override.
		requestedArch: selection.arch,
	};
}

export interface IntegrationEvidence {
	suite: string;
	command: string;
	protocol: string;
	routerosVersion: string;
	boardName?: string;
	quickChrName?: string;
	requestedChannel?: string;
	requestedVersion?: string;
	/**
	 * The examples this run proves. Strings carry the letter-suffixed ids the
	 * examples file uses for a counterpart example (`18b`, `28b`), which are
	 * numbered examples in their own right.
	 */
	exampleIds: readonly (number | string)[];
}

export async function recordIntegrationEvidence(
	evidence: IntegrationEvidence,
): Promise<void> {
	const timestamp = new Date().toISOString();
	const record = {
		...evidence,
		timestamp,
	};
	const jsonLine = `${JSON.stringify(record)}\n`;
	const reportPath = readEnv(Bun.env, "CENTRS_INTEGRATION_REPORT");
	if (reportPath) {
		await appendFile(reportPath, jsonLine, "utf8");
	}

	const summaryPath = readEnv(Bun.env, "GITHUB_STEP_SUMMARY");
	if (!summaryPath) return;

	const requested = evidence.requestedVersion
		? `version ${evidence.requestedVersion}`
		: `channel ${evidence.requestedChannel ?? "stable"}`;
	const board = evidence.boardName ?? "";
	const examples = evidence.exampleIds.join(", ");
	await appendFile(
		summaryPath,
		[
			"### centrs CHR integration evidence",
			"",
			"| Suite | Command | Protocol | Requested | RouterOS | Board | Examples |",
			"| --- | --- | --- | --- | --- | --- | --- |",
			`| ${evidence.suite} | ${evidence.command} | ${evidence.protocol} | ${requested} | ${evidence.routerosVersion} | ${board} | ${examples} |`,
			"",
		].join("\n"),
		"utf8",
	);
}
