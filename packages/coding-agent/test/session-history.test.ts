import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";

const cli = fileURLToPath(new URL("../src/experimental/cli.ts", import.meta.url));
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

function history(cwd: string, ...args: string[]): string {
	return execFileSync(process.execPath, ["--import", resolver, cli, "session-history", ...args], {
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

	expect(JSON.parse(history(moved))).toEqual([currentSession]);
	const record = JSON.parse(history(moved, "--moved-from", old)).record;
	const expectedPaths = [currentSession, pastSession].sort();
	expect(JSON.parse(history(moved))).toEqual(expectedPaths);

	mkdirSync(old);
	createSession(old, "new-project-at-old-path");
	expect(JSON.parse(history(moved))).toEqual(expectedPaths);
	expect(() => history(moved, "--moved-from", old)).toThrow(/former project path still exists/);
	expect(JSON.parse(history(moved))).toEqual(expectedPaths);
	writeFileSync(record, '{"from":');
	expect(JSON.parse(history(moved))).toEqual([currentSession]);
});

it("does not pass an alias to a replacement project at its destination", () => {
	const old = join(root, "old");
	const moved = join(root, "moved");
	mkdirSync(old);
	const pastSession = createSession(old, "past");
	renameSync(old, moved);
	history(moved, "--moved-from", old);
	expect(JSON.parse(history(moved))).toEqual([pastSession]);

	renameSync(moved, join(root, "elsewhere"));
	mkdirSync(moved);
	expect(JSON.parse(history(moved))).toEqual([]);
});
