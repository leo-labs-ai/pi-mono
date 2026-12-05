import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
	findNextToken,
	getTokenAtPosition,
	type CallExpression,
	type Node,
	type SourceFile,
} from "typescript/unstable/ast";
import {
	isArrowFunction,
	isAsExpression,
	isCallExpression,
	isFunctionExpression,
	isIdentifier,
	isNoSubstitutionTemplateLiteral,
	isNonNullExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isSatisfiesExpression,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";

const root = resolve(process.argv[2] ?? ".");
const ignoredDirectories = new Set([".git", "coverage", "dist", "node_modules", ".worktrees", ".pi"]);
const testFilePattern = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;

function collectTestFiles(directory: string, files: string[]) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!ignoredDirectories.has(entry.name)) collectTestFiles(join(directory, entry.name), files);
			continue;
		}
		if (entry.isFile() && testFilePattern.test(entry.name)) files.push(join(directory, entry.name));
	}
}

function toPosix(path: string) {
	return relative(root, path).split(sep).join("/");
}

function rootName(expression: Node): string | undefined {
	if (isIdentifier(expression)) return expression.text;
	if (isPropertyAccessExpression(expression) || isCallExpression(expression)) return rootName(expression.expression);
	if (
		isParenthesizedExpression(expression) ||
		isAsExpression(expression) ||
		isSatisfiesExpression(expression) ||
		isNonNullExpression(expression)
	) {
		return rootName(expression.expression);
	}
	return undefined;
}

function unwrap(expression: Node): Node {
	let current = expression;
	while (
		isParenthesizedExpression(current) ||
		isAsExpression(current) ||
		isSatisfiesExpression(current) ||
		isNonNullExpression(current)
	) {
		current = current.expression;
	}
	return current;
}

function staticTitle(call: CallExpression): string | undefined {
	for (const argument of call.arguments) {
		const value = unwrap(argument);
		if (isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value)) return value.text;
	}
	return undefined;
}

function callbackBody(call: CallExpression): Node | undefined {
	for (let index = call.arguments.length - 1; index >= 0; index--) {
		const value = unwrap(call.arguments[index]);
		if (isArrowFunction(value) || isFunctionExpression(value)) return value.body;
	}
	return undefined;
}

function isEachFactory(call: CallExpression): boolean {
	const expression = call.expression;
	return (
		isPropertyAccessExpression(expression) &&
		isIdentifier(expression.name) &&
		(expression.name.text === "each" || expression.name.text === "for")
	);
}

function normalize(sourceFile: SourceFile, node: Node): string {
	const start = node.getStart(sourceFile);
	const end = node.end;
	const parts: string[] = [];
	let token: Node | undefined = getTokenAtPosition(sourceFile, start);
	while (token) {
		const tokenStart = token.getStart(sourceFile);
		if (tokenStart >= end) break;
		if (tokenStart >= start) parts.push(token.getText(sourceFile));
		const next = findNextToken(token, node, sourceFile);
		if (!next || next.pos <= token.pos) break;
		token = next;
	}
	return parts.join(" ");
}

type Case = {
	file: string;
	line: number;
	title: string | undefined;
	body: string | undefined;
	scope: string;
};

function lineOf(sourceFile: SourceFile, node: Node): number {
	return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function collectCases(sourceFile: SourceFile, file: string): Case[] {
	const cases: Case[] = [];
	const visit = (node: Node, scope: string) => {
		if (isCallExpression(node)) {
			const name = rootName(node.expression);
			if (name === "describe") {
				const body = callbackBody(node);
				if (body) {
					visit(body, `${scope}>${node.pos}`);
					return;
				}
			} else if ((name === "it" || name === "test") && !isEachFactory(node)) {
				const title = staticTitle(node);
				const bodyNode = callbackBody(node);
				if (title !== undefined || bodyNode) {
					cases.push({
						file,
						line: lineOf(sourceFile, node),
						title,
						body: bodyNode ? normalize(sourceFile, bodyNode) : undefined,
						scope,
					});
				}
			}
		}
		node.forEachChild((child) => visit(child, scope));
	};
	visit(sourceFile, `${file}#file`);
	return cases;
}

type Finding = {
	kind: "body" | "title";
	title: string;
	file: string;
	line: number;
	otherFile: string;
	otherLine: number;
};

function findingsFor(cases: Case[]): Finding[] {
	const findings: Finding[] = [];
	const bodies = new Map<string, Case>();
	const titles = new Map<string, Case>();
	for (const testCase of cases) {
		if (testCase.body !== undefined) {
			const key = `${testCase.scope}\0${testCase.body}`;
			const first = bodies.get(key);
			if (first) {
				findings.push({
					kind: "body",
					title: testCase.title ?? "<anonymous>",
					file: testCase.file,
					line: testCase.line,
					otherFile: first.file,
					otherLine: first.line,
				});
			} else {
				bodies.set(key, testCase);
			}
		}
		if (testCase.title !== undefined) {
			const key = `${testCase.scope}\0${testCase.title}`;
			const first = titles.get(key);
			if (first) {
				findings.push({
					kind: "title",
					title: testCase.title,
					file: testCase.file,
					line: testCase.line,
					otherFile: first.file,
					otherLine: first.line,
				});
			} else {
				titles.set(key, testCase);
			}
		}
	}
	return findings;
}

function format(finding: Finding): string {
	const title = finding.title.replaceAll(/\r?\n/g, " ");
	const at = `${finding.file}:${finding.line}`;
	const other = `${finding.otherFile}:${finding.otherLine}`;
	if (finding.kind === "body") {
		return `dup test: "${title}" at ${at} is identical to ${other}. Delete one or parametrise with it.each.`;
	}
	return `dup test: "${title}" at ${at} duplicates title at ${other}. Rename one.`;
}

type AllowEntry = { file: string; kind: "body" | "title"; title: string; reason: string };

function isAllowEntry(value: unknown): value is AllowEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.file === "string" &&
		(entry.kind === "body" || entry.kind === "title") &&
		typeof entry.title === "string" &&
		typeof entry.reason === "string" &&
		entry.reason.trim() !== ""
	);
}

function allowKey(file: string, kind: string, title: string) {
	return `${file}\0${kind}\0${title}`;
}

function loadAllowlist(): Map<string, AllowEntry> {
	const path = join(root, "scripts/duplicate-test-allowlist.json");
	if (!existsSync(path)) return new Map();
	const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!Array.isArray(parsed)) throw new Error("duplicate-test allowlist must be an array");
	const entries = new Map<string, AllowEntry>();
	for (const value of parsed) {
		if (!isAllowEntry(value)) throw new Error("duplicate-test allowlist entries need file, kind, title, and a reason");
		const key = allowKey(value.file, value.kind, value.title);
		if (entries.has(key)) throw new Error(`duplicate allowlist entry for ${value.file} ${value.kind} "${value.title}"`);
		entries.set(key, value);
	}
	return entries;
}

const files: string[] = [];
collectTestFiles(root, files);
files.sort();

const findings: Finding[] = [];
if (files.length > 0) {
	const configPath = resolve(root, "tsconfig.check-duplicate-tests.json");
	const config = JSON.stringify({
		compilerOptions: { noResolve: true, noLib: true, types: [], allowJs: true, target: "ES2022" },
		files: files.map((file) => resolve(file)),
	});
	const api = new API({
		cwd: root,
		fs: {
			fileExists: (fileName: string) => (resolve(fileName) === configPath ? true : undefined),
			readFile: (fileName: string) => (resolve(fileName) === configPath ? config : undefined),
		},
	});
	try {
		const project = api.updateSnapshot({ openProjects: [configPath] }).getProject(configPath);
		if (!project) throw new Error(`Could not open ${configPath}`);
		const diagnostics = project.program.getConfigFileParsingDiagnostics();
		if (diagnostics.length > 0) throw new Error(diagnostics.map((diagnostic) => diagnostic.text).join("\n"));
		for (const file of files) {
			const sourceFile = project.program.getSourceFile(resolve(file));
			if (!sourceFile) throw new Error(`Could not parse ${toPosix(file)}`);
			findings.push(...findingsFor(collectCases(sourceFile, toPosix(file))));
		}
	} finally {
		api.close();
	}
}

const allowlist = loadAllowlist();
const reported: Finding[] = [];
const used = new Set<string>();
for (const finding of findings) {
	const key = allowKey(finding.file, finding.kind, finding.title);
	if (allowlist.has(key)) {
		used.add(key);
		continue;
	}
	reported.push(finding);
}
for (const [key, entry] of allowlist) {
	if (!used.has(key)) {
		console.error(`duplicate-test allowlist entry matched nothing: ${entry.file} ${entry.kind} "${entry.title}"`);
		process.exit(1);
	}
}

if (reported.length === 0) {
	console.log("No duplicate tests.");
	process.exit(0);
}

for (const finding of reported) console.error(format(finding));
process.exit(1);
