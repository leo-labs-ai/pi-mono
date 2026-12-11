import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { printHelp } from "../src/cli/args.ts";
import { runSessionHistoryCommand } from "../src/cli/session-history.ts";
import { listSessionHistory, recordProjectMove } from "../src/core/session-history.ts";
import { CURRENT_SESSION_VERSION, getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const resolver = new URL("../src/experimental/source-resolver.ts", import.meta.url).href;
let root: string;
let agentDir: string;

beforeEach(() => {
	root = mkdtempSync(join(realpathSync(tmpdir()), "pi-history-"));
	agentDir = join(root, "agent");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function createSession(cwd: string, text: string, sessionDir = getDefaultSessionDir(cwd, agentDir)): string {
	const session = SessionManager.create(cwd, sessionDir, { id: text });
	session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	return session.getSessionFile()!;
}

function writeHeader(sessionDir: string, id: string, cwd: unknown): string {
	const file = join(sessionDir, `${id}.jsonl`);
	writeFileSync(
		file,
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: new Date(0).toISOString(), cwd })}\n`,
	);
	return file;
}

function history(cwd: string): string {
	return execFileSync(process.execPath, ["--import", resolver, cli, "session-history"], {
		cwd,
		encoding: "utf8",
		env: {
			SystemRoot: process.env.SystemRoot,
			PI_CODING_AGENT_DIR: agentDir,
			PI_OFFLINE: "1",
			PI_TELEMETRY: "0",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
}

// #721
it("advertises the session-history subcommand in the CLI help and docs", () => {
	const usage = "pi session-history [--moved-from <absolute-old-path>]";
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		printHelp();
		expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/^ +pi <command> --help[^\r\n]*\bsession-history\b/m));
		expect(runSessionHistoryCommand(["--help"], root, agentDir)).toBe(0);
		expect(log).toHaveBeenLastCalledWith(expect.stringContaining(`Usage: ${usage}`));
	} finally {
		log.mockRestore();
	}
	const synopsis = readFileSync(new URL("../docs/cli.md", import.meta.url), "utf8").split("```")[1];
	expect(synopsis.split(/\r?\n/)).toContain(usage);
});

// #721
it("normalizes the stored cwd and ignores invalid cwd headers", () => {
	const project = join(root, "project");
	mkdirSync(project);
	const dir = getDefaultSessionDir(project, agentDir);
	const session = writeHeader(dir, "normalized", `${project}${sep}child${sep}..${sep}`);
	writeHeader(dir, "missing", undefined);
	writeHeader(dir, "not-a-path", 42);
	writeHeader(dir, "not-a-file-path", "file://%zz");

	expect(listSessionHistory(project, agentDir)).toEqual([session]);
});

// #721: keep the on-disk bucket fixed so this tests Windows comparison on any host.
it("matches case-insensitive cwd headers when recording and listing a Windows project move", () => {
	const former = join(root, "FormerProject");
	const current = join(root, "CurrentProject");
	mkdirSync(current);
	const session = writeHeader(getDefaultSessionDir(former, agentDir), "past", former.toLowerCase());
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		expect(recordProjectMove(current, former, agentDir).count).toBe(1);
		expect(listSessionHistory(current, agentDir)).toEqual([session]);
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
});

it("includes only the current project and its explicitly recorded history after a real move", () => {
	const old = join(root, "old", "project");
	const moved = join(root, "moved");
	const collision = join(root, "old-project");
	mkdirSync(old, { recursive: true });
	const pastSession = createSession(old, "past");
	createSession(collision, "collision");
	createSession(join(root, "another"), "unrelated");
	renameSync(old, moved);
	const currentSession = createSession(moved, "current");

	expect(listSessionHistory(moved, agentDir)).toEqual([currentSession]);
	const { record } = recordProjectMove(moved, old, agentDir);
	const expectedPaths = [currentSession, pastSession].sort();
	// One CLI smoke test covers dispatch and JSON output; check the rest in-process.
	expect(JSON.parse(history(moved))).toEqual(expectedPaths);

	mkdirSync(old);
	createSession(old, "new-project-at-old-path");
	expect(listSessionHistory(moved, agentDir)).toEqual(expectedPaths);
	expect(() => recordProjectMove(moved, old, agentDir)).toThrow(/former project path still exists/);
	expect(listSessionHistory(moved, agentDir)).toEqual(expectedPaths);
	writeFileSync(record, '{"from":');
	expect(listSessionHistory(moved, agentDir)).toEqual([currentSession]);
});

it("does not pass an alias to a replacement project at its destination", () => {
	const old = join(root, "old");
	const moved = join(root, "moved");
	mkdirSync(old);
	const pastSession = createSession(old, "past");
	renameSync(old, moved);
	recordProjectMove(moved, old, agentDir);
	expect(listSessionHistory(moved, agentDir)).toEqual([pastSession]);

	renameSync(moved, join(root, "elsewhere"));
	mkdirSync(moved);
	expect(listSessionHistory(moved, agentDir)).toEqual([]);
});
