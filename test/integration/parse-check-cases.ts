/**
 * Scripts whose `:parse` reply the validation gate used to misread (#755,
 * `commands/execute/examples.md` V10). Every transport that carries a script
 * must give the same verdict, so the suites share them.
 */

const FILTER = "/ip/firewall/filter/add chain=input";

/**
 * A rejection per kind of wording, and how far past the argument RouterOS points:
 * at the byte after `zz`, but at the `x` itself.
 */
const REJECTED_ARGUMENTS = [
	["limit=zz", "expected ,", 1],
	["time=zz", "expected -", 1],
	["limit=1/1s,5:x", "bad mode value x", 0],
] as const;

/** Scripts RouterOS refuses whole, each after an add to address list `list`. */
export function parseRejections(list: string): {
	script: string;
	detail: string;
	position: { line: number; column: number };
}[] {
	return REJECTED_ARGUMENTS.map(([argument, wording, past]) => {
		const refused = `/ip/firewall/address-list/add list=${list} address=192.0.2.9; ${FILTER} ${argument}`;
		const column = refused.length + past;
		return {
			script: `${refused} action=drop`,
			detail: `${wording} (line 1 column ${column})`,
			position: { line: 1, column },
		};
	});
}

/**
 * Valid scripts that hold a diagnostic as text, and the lines each prints. The
 * line breaks in strings are `\n` escapes, because SSH cannot carry raw ones.
 */
export const DIAGNOSTIC_TEXT_SCRIPTS: readonly (readonly [string, string[]])[] =
	[
		[
			':put "first\\nexpected value (line 1 column 45)\\nlast"',
			["first", "expected value (line 1 column 45)", "last"],
		],
		[
			':put "first\\nexpected , (line 1 column 45)\\nlast"',
			["first", "expected , (line 1 column 45)", "last"],
		],
		[
			':put "first\\nbad parameter x (line 1 column 45)\\nlast"',
			["first", "bad parameter x (line 1 column 45)", "last"],
		],
		[':put "expected , (line 1 column 45)"', ["expected , (line 1 column 45)"]],
		["# expected , (line 1 column 45)\n:put a", ["a"]],
	];
