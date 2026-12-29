import { visibleWidth } from "@leo-labs-ai/pi-tui";
import { sliceHead, sliceTail } from "../../core/tools/truncate.ts";

/** QuickJS reports a bare location for compilation and named call frames for runtime exceptions. */
export function syntaxHint(code: string, stack: string): string {
	const [message, frame = "", caller] = stack.split("\n", 3);
	if (caller) {
		// JSON.parse also reports <input>, but its next frame is parse (native).
		if (
			/^\s*at <input>:\d+:\d+$/.test(frame) &&
			/\(codemode\.js:|at (?:Function|eval) \(native\)$|at <eval> \(<input>:\d+:\d+\)$/.test(caller)
		) {
			return "\n\nThe <input> location is in evaluated code, not the calling script. Check the generated source for escapes consumed by the outer string.";
		}
		return "";
	}
	const location = /^\s*at codemode\.js:(\d+):(\d+)$/.exec(frame);
	if (!location) return "";

	// QuickJS columns count UTF-8 bytes. The sandbox's async wrapper shares the script's first line.
	const lineNumber = Number(location[1]);
	const line = code.split(/\r\n?|\n|\u2028|\u2029/)[lineNumber - 1];
	if (!line) return "";
	const column = Number(location[2]) - 1 - (lineNumber === 1 ? "(async (tools, console) => {".length : 0);
	const bytes = Buffer.from(line);
	if (column < 0 || column >= bytes.length) return "";
	const before = bytes.toString("utf8", 0, column);
	const after = line.slice(before.length);
	const adjacent = /[`'"]$/.test(before) && /^[\p{ID_Start}$0-9]/u.test(after);
	// Markdown spans can contain JS separators. QuickJS may already have consumed a relative path's first dot.
	const markdown =
		/`\.?$/.test(before) &&
		(adjacent || /^`(?:--|\.\.?\/)/.test(line.slice(before.lastIndexOf("`")))) &&
		after.includes("`");
	const premature =
		(adjacent && (before.endsWith("```") || /^[^;(=`'"]*[`'"]/.test(after))) ||
		(/[`'"]$/.test(before.trimEnd()) && (/^[@#]/.test(after) || /^\w+\s*[`'"]/.test(after)));
	const unterminated = message === "SyntaxError: unexpected end of string" && /^[`'"]/.test(after);
	const shell =
		(/\$\{[\w%#@]*$/.test(before) && /^[%:#@}]/.test(after)) || (/\$\{\w+\[$/.test(before) && /^@\]\}/.test(after));
	// Adjacent tokens and malformed template expressions can also just be missing a JS operator.
	const suggestQuoting = markdown || premature || unterminated || shell;
	if (!suggestQuoting && !adjacent && message !== "SyntaxError: expected '}' after template expression") return "";

	const left = sliceTail(before, 80);
	const right = sliceHead(after, 80);
	const prefix = (left.length < before.length ? "…" : "") + left.replace(/\p{Cc}/gu, " ");
	const suffix = right.replace(/\p{Cc}/gu, " ") + (right.length < after.length ? "…" : "");
	const excerpt = `${prefix}${suffix}\n${" ".repeat(visibleWidth(prefix))}^`;
	if (!suggestQuoting) return `\n${excerpt}`;
	return `\n${excerpt}\n\nHint: Check for an unescaped backtick or mismatched quote. In templates, \${ starts interpolation even with String.raw. Use a JSON-quoted string or the write tool outside codemode.`;
}
