// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the placeholders belong to the sandbox scripts
import { describe, expect, test } from "vitest";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";

async function run(code: string) {
	const result = await executeCodemode("syntax", { code }, undefined, undefined, undefined);
	const output = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	return { result, output };
}

describe("codemode syntax diagnostics", () => {
	// #614: a markdown code span closes the report's template before tools.write can run.
	test.each([
		["code", 6],
		["key=value", 6],
		["foo();", 6],
		["git log --format=%s", 6],
		["const x = 1;", 6],
		["--output report.md", 6],
		["./run --help", 7],
		["--help", 6],
		["--dry-run", 6],
		["./src/config.ts", 7],
		["../README.md", 7],
	] as const)("points to an unescaped backtick around %s in a long report", async (span, column) => {
		const line = `Use \`${span}\` here.\`;`;
		const code =
			"const content = `# Report\n" +
			"Detail\n".repeat(140) +
			`${line}\nawait tools.write({ path: 'report.md', content });`;
		const { result, output } = await run(code);
		expect(result.isError).toBe(true);
		expect(result.details.calls).toEqual([]);
		expect(output).toContain("SyntaxError:");
		expect(output).toContain("No tool calls were made.");
		expect(output).toContain("unescaped backtick");
		expect(output).toContain("write tool outside codemode");
		expect(output).toContain(`${line}\n${" ".repeat(column - 1)}^`);
	});

	test.each([
		"const note = `# Title `code` text`;",
		"const note = `# Title ` spaced ` text`;",
		"const tags = ['entry ' @user'];",
		"const doc = `# Title\n```js\nfoo()\n```\n`;",
		"await tools.write({path: 'x', content: ['note '@user' here']});",
		'const text = "say "hello" here";',
		"const text = 'unfinished\";",
		'const text = `unfinished";',
		"const text = `shell ${name:-default}`;",
		"const text = `echo ${arr[@]}`;",
	])("recognizes a likely delimiter problem in %s", async (code) => {
		const { output } = await run(code);
		expect(output).toContain("SyntaxError:");
		expect(output).toContain("mismatched quote");
		expect(output).toContain("JSON-quoted string");
	});

	test("maps a first-line shell expansion through the wrapper and UTF-8 columns", async () => {
		const code = "await tools.bash({command:String.raw`é=a:b; echo ${s%%:*}`})";
		const { output } = await run(code);
		expect(output).toContain(`${code}\n${" ".repeat(code.indexOf("%:"))}^`);
		expect(output).toContain("${ starts interpolation even with String.raw");
	});

	test("limits the excerpt on both sides of a long line after options", async () => {
		const code =
			'// @options: {"timeout_ms": 30000}\r\nconst md = `start' +
			"a".repeat(5000) +
			"`word`" +
			"b".repeat(5000) +
			"end`;";
		const { output } = await run(code);
		expect(output).toContain("at codemode.js:2:");
		expect(output).toContain("`word`");
		expect(output).not.toContain("`start");
		expect(output).not.toContain("end`;");
	});

	// #614: the location is useful even when a missing separator or operator is not a quoting problem.
	test.each(['const m = "ok"const x = 1;', 'const m = "ok"console.log("done");', "const m = `sum ${x y}`;"])(
		"shows the caret without quoting advice for %s",
		async (code) => {
			const { output } = await run(code);
			expect(output).toContain("SyntaxError:");
			expect(output).toContain(`${code}\n`);
			expect(output).toMatch(/\n +\^/);
			expect(output).not.toContain("Hint:");
		},
	);

	test.each([
		"const content = `ok`--;",
		"const content = `ok`./foo/;",
		"const content = `ok`; foo(;",
		"const content = `ok` const x = 1;",
		"const text = 'a `'; const = ;",
		"const msg = `ok ${1 + }`;",
		"// `markdown`\nconst = 0;",
		'const msg = `ok`; JSON.parse("bad");',
		'const msg = `ok`; throw new SyntaxError("expecting a quote");',
	])("leaves unrelated syntax errors alone: %s", async (code) => {
		const { output } = await run(code);
		expect(output).toContain("SyntaxError:");
		expect(output).not.toContain("Hint:");
		expect(output).not.toContain("evaluated code");
	});

	test.each([
		'store("h", `const s = "a\\nb"; s`); return eval(load("h"));',
		'new Function("const = ;")',
		'(0,eval)("const = ;")',
		`eval("eval('const = ;')")`,
	])("identifies evaluated source without blaming the outer script: %s", async (code) => {
		const { output } = await run(code);
		expect(output).toContain("at <input>:");
		expect(output).toContain("in evaluated code");
		expect(output).not.toContain("unescaped backtick");
	});

	test("keeps output before a runtime failure", async () => {
		const { output } = await run('text(`done`); throw new Error("stop");');
		expect(output).toContain("done\nScript error:\nError: stop");
		expect(output).not.toContain("Hint:");
	});

	test("keeps escaped backticks, literal shell expansions and JS interpolation intact", async () => {
		const { result, output } = await run("return `Use \\`code\\` and \\${s%%:*} ${1 + 2}`;");
		expect(result.isError).toBeUndefined();
		expect(output).toMatch(/Use `code` and \$\{s%%:\*\} 3$/);
	});
});
