/**
 * Canonical Zod model for a WinBox-CDB **device record**.
 *
 * This is the typed source of truth for a device record — the logical shape that
 * `devices add`/`set` accept and that `buildWinBoxCdbEntryRecord` renders into
 * CDB bytes. The CDB is *one rendering* of this model, not the model itself.
 * Keeping it here — outside prose and the CDB key/value codec — is what lets a
 * future JSON/YAML device representation (JG-19) and the interactive
 * devices-edit TUI (JG-22) share one validated contract.
 *
 * Scope is deliberately **device-records-first** (per the plan): it validates
 * mutation input, stays permissive about target/profile *formats* (a target may
 * be IPv4/IPv6/MAC, optionally `host:port`; a profile may be a `<none>`/own
 * sentinel). The WinBox row number is a detail of the CDB rendering, so it is
 * not part of this model. Settings and the read
 * (decode) path are out of scope until this layer stays clean.
 */
import { z } from "zod";
import { CentrsError } from "./errors.ts";

/**
 * The logical device record. Field semantics mirror `commands/devices/README.md`
 * and the WinBox CDB field tags (`src/data/winbox-cdb.ts`).
 */
export const deviceRecordSchema = z.object({
	/**
	 * Address or MAC (optionally `host:port`); the record's natural identity with
	 * `user`. Must be non-blank.
	 */
	target: z
		.string()
		.refine(
			(s) => s.trim().length > 0,
			"a device record needs a non-blank target",
		),
	user: z.string().optional(),
	password: z.string().optional(),
	session: z.string().optional(),
	comment: z.string().optional(),
	group: z.string().optional(),
	profile: z.string().optional(),
	savedPassword: z.boolean().optional(),
});

export type DeviceRecord = z.infer<typeof deviceRecordSchema>;

function remediationFor(field: string): string {
	switch (field) {
		case "(record)":
			return "Pass a device record object with at least a non-blank `target`.";
		case "target":
			return "Pass a non-blank address or MAC (optionally host:port) as the target.";
		default:
			return "Check the device-record field types: strings for user/password/session/comment/group/profile, a boolean for savedPassword.";
	}
}

/**
 * Validate a logical device record, returning the typed value or throwing a
 * `cdb/invalid-record` {@link CentrsError}. The mutation path (`addDevice`,
 * `setDevice`) runs this before rendering to CDB, so a malformed record (blank
 * target, wrong field type) fails with an actionable error for *every* caller —
 * CLI, MCP, and a future JSON/YAML import — not just the CLI's own guards.
 */
export function parseDeviceRecord(input: unknown): DeviceRecord {
	const result = deviceRecordSchema.safeParse(input);
	if (result.success) {
		return result.data;
	}
	// An empty issue path means the input was not a record object at all
	// (e.g. a string/null), so blame the record rather than a named field.
	const issue = result.error.issues[0];
	const field =
		issue && issue.path.length > 0 ? issue.path.join(".") : "(record)";
	throw new CentrsError({
		code: "cdb/invalid-record",
		summary: `Invalid device record: ${field} — ${issue?.message ?? "failed validation"}.`,
		remediation: remediationFor(field),
		context: { field },
		// Flattened Zod issues for debugging — summarized, not the raw error.
		causeData: result.error.issues.map((i) => ({
			path: i.path.join("."),
			code: i.code,
			message: i.message,
		})),
	});
}
