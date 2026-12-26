import { describe, expect, test } from "bun:test";
import { routerOsStringLiteral } from "../../src/core/routeros-string.ts";
import fixture from "../fixtures/explain/comment-scan.json";
import {
	isChrIntegrationEnabled,
	recordIntegrationEvidence,
	startIntegrationChr,
} from "./chr.ts";

const describeFast = isChrIntegrationEnabled() ? describe : describe.skip;

interface Row {
	issue: string;
	input: string;
	device: "accept" | "reject";
	parse?: string;
	il?: string;
}

/**
 * The device half of `test/fixtures/explain/comment-scan.json` (#695, #700,
 * #701); `test/unit/explain-comment-scan.test.ts` is the offline half. A
 * rejected row must draw the fixture's exact `:parse` diagnostic, and an
 * accepted one the fixture's exact IL. The IL is what shows which bytes were a
 * comment: a `$[bad]` in one is absent from it, and a command after one is not.
 */
const COMPLAINT = /syntax error|expected |bad command|bad parameter|missing /;
describeFast("explain comments in substitutions against CHR", () => {
	test("example 54: every row parses or fails as the fixture records", async () => {
		const started = await startIntegrationChr();
		try {
			const answers: Omit<Row, "issue">[] = [];
			for (const row of fixture.rows as Row[]) {
				const result = (await started.chr.exec(
					`:put [:parse ${routerOsStringLiteral(row.input)}]`,
				)) as { output?: unknown };
				const parsed = String(result.output ?? "")
					.replace(/\s+/g, " ")
					.trim();
				answers.push(
					COMPLAINT.test(parsed)
						? { input: row.input, device: "reject", parse: parsed }
						: { input: row.input, device: "accept", il: parsed },
				);
			}
			expect(answers).toEqual(
				(fixture.rows as Row[]).map((row) =>
					row.device === "accept"
						? { input: row.input, device: "accept", il: row.il }
						: { input: row.input, device: "reject", parse: row.parse },
				),
			);
			await recordIntegrationEvidence({
				suite: "explain comments in substitutions against CHR",
				command: "explain",
				protocol: "rest-api (:parse IL)",
				routerosVersion: started.chr.state.version,
				quickChrName: started.chr.name,
				requestedChannel: started.requestedChannel,
				requestedVersion: started.requestedVersion,
				exampleIds: [54],
			});
		} finally {
			await started.chr.destroy();
		}
	}, 300_000);
});
