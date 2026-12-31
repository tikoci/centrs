/** The marker `execute` added to a script it sent, if it added one (#756). */
export function sentEndMarker(script: string): string | undefined {
	return /[\r\n]:put "(centrs-end-[0-9a-f]{16})"$/.exec(script)?.[1];
}

/** What RouterOS returns for `script` when it prints `output` and runs to its end. */
export function replyToEnd(script: string, output: string): string {
	const marker = sentEndMarker(script);
	if (marker === undefined) return output;
	return output === "" ? marker : `${output}\r\n${marker}`;
}
