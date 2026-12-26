// cspell:ignore LOCALAPPDATA
/** Archive successful quickchr boots, including those from failed test jobs. */
import { appendFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function bootSummary(log: string): { count: number; medianMs?: number } {
	const times: number[] = [];
	for (const line of log.split("\n")) {
		if (!line.trim()) continue;
		const { bootMs } = JSON.parse(line);
		if (!Number.isFinite(bootMs) || bootMs < 0)
			throw new Error("Invalid boot duration");
		times.push(bootMs);
	}
	const count = times.length;
	if (!count) return { count };
	times.sort((a, b) => a - b);
	const middle = Math.floor(count / 2);
	const medianMs =
		((times[middle] as number) + (times[count - 1 - middle] as number)) / 2;
	return { count, medianMs };
}

if (import.meta.main) {
	const env = process.env;
	const root =
		env["QUICKCHR_DATA_DIR"] ||
		(process.platform === "win32"
			? join(
					env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local"),
					"quickchr",
				)
			: join(homedir(), ".local", "share", "quickchr"));
	const file = Bun.file(join(root, "boot-log.ndjson"));
	// quickchr creates the log on its first successful boot. Without one the
	// count is unknown, not zero: the boots may have been logged elsewhere.
	if (!(await file.exists())) {
		console.log("::warning::No quickchr boot log found; CHR boots not counted");
		process.exit(0);
	}
	const log = await file.text();
	await Bun.write(join(env["RUNNER_TEMP"] || tmpdir(), "boot-log.ndjson"), log);
	const { count, medianMs } = bootSummary(log);
	const summary = `CHR boots: ${count}${medianMs === undefined ? "" : ` (median boot ${(medianMs / 1000).toFixed(1)} s)`}`;
	console.log(summary);
	if (env["GITHUB_STEP_SUMMARY"])
		await appendFile(env["GITHUB_STEP_SUMMARY"], summary + "\n");
	if (env["GITHUB_OUTPUT"])
		await appendFile(env["GITHUB_OUTPUT"], `count=${count}\n`);
}
