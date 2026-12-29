import { describe, expect, test } from "bun:test";
import {
	type DeviceRecord,
	deviceRecordSchema,
	parseDeviceRecord,
} from "../../src/devices-schema.ts";
import { CentrsError } from "../../src/errors.ts";

describe("deviceRecordSchema / parseDeviceRecord", () => {
	const valid: DeviceRecord = {
		target: "192.0.2.5:8728",
		user: "admin",
		password: "secret",
		comment: "office uplink",
		group: "edge",
		profile: "<none>",
		savedPassword: true,
	};

	test("accepts a well-formed record and returns the typed value", () => {
		expect(parseDeviceRecord(valid)).toEqual(valid);
	});

	test("accepts a minimal record (only a target)", () => {
		const minimal = {
			target: "0:1:2:3:4:5",
		};
		expect(parseDeviceRecord(minimal)).toEqual(minimal);
	});

	test("a blank or whitespace-only target throws a typed, actionable error", () => {
		for (const target of ["", "   "]) {
			try {
				parseDeviceRecord({ target });
				throw new Error("expected parseDeviceRecord to throw");
			} catch (error) {
				expect(error).toBeInstanceOf(CentrsError);
				expect((error as CentrsError).code).toBe("cdb/invalid-record");
				expect((error as CentrsError).context).toMatchObject({
					field: "target",
				});
				expect((error as CentrsError).remediation).toContain("target");
			}
		}
	});

	test("rejects a wrong field type (user must be a string)", () => {
		try {
			parseDeviceRecord({
				target: "192.0.2.5",
				user: 5,
			});
			throw new Error("expected parseDeviceRecord to throw");
		} catch (error) {
			expect((error as CentrsError).code).toBe("cdb/invalid-record");
			expect((error as CentrsError).context).toMatchObject({ field: "user" });
		}
	});

	test("a non-object input blames the whole record and carries Zod cause data", () => {
		try {
			parseDeviceRecord("not-a-record");
			throw new Error("expected parseDeviceRecord to throw");
		} catch (error) {
			expect((error as CentrsError).code).toBe("cdb/invalid-record");
			expect((error as CentrsError).context).toMatchObject({
				field: "(record)",
			});
			expect((error as CentrsError).remediation).toContain("target");
			// Flattened Zod issues are attached for debugging.
			expect(Array.isArray((error as CentrsError).causeData)).toBe(true);
		}
	});

	test("schema is the typed source of truth (safeParse surfaces issues)", () => {
		const parsed = deviceRecordSchema.safeParse({ user: "x" });
		expect(parsed.success).toBe(false);
	});
});
