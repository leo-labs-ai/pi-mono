import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { normalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import { getDefaultSessionDirPath, readSessionHeaderForDiscovery, type SessionHeader } from "./session-manager.ts";

interface SessionReference {
	file: string;
	id: string;
}

interface MoveRecord {
	version: 1;
	from: string;
	to: string;
	sessions: SessionReference[];
}

function directoryEntries(path: string) {
	try {
		return readdirSync(path, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function recordDirectory(cwd: string, agentDir: string): string {
	// A different directory created at the destination must not inherit the alias.
	const { dev, ino, birthtimeNs } = statSync(cwd, { bigint: true });
	const key = createHash("sha256")
		.update(JSON.stringify([cwd, `${dev}:${ino}:${birthtimeNs}`]))
		.digest("hex");
	return join(getDefaultSessionDirPath(cwd, agentDir), "moves", key);
}

function headerMatchesCwd(header: SessionHeader | null, cwd: string): header is SessionHeader {
	// A stored cwd must identify a workspace independently of the directory running Pi.
	return typeof header?.cwd === "string" && isAbsolute(header.cwd) && pathsEqual(header.cwd, cwd);
}

function sessionsAt(cwd: string, agentDir: string): SessionReference[] {
	const dir = getDefaultSessionDirPath(cwd, agentDir);
	return directoryEntries(dir).flatMap((entry) => {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return [];
		const header = readSessionHeaderForDiscovery(join(dir, entry.name));
		// The legacy directory encoding is not one-to-one. Check the exact workspace in the header.
		return headerMatchesCwd(header, cwd) ? [{ file: entry.name, id: header.id }] : [];
	});
}

function readMoveRecord(path: string, cwd: string): MoveRecord | undefined {
	const text = readFileSync(path, "utf8");
	try {
		const record = JSON.parse(text) as Partial<MoveRecord> | null;
		if (
			record?.version === 1 &&
			record.to === cwd &&
			typeof record.from === "string" &&
			isAbsolute(record.from) &&
			record.from !== cwd &&
			Array.isArray(record.sessions) &&
			record.sessions.every(
				(ref) =>
					ref &&
					typeof ref.file === "string" &&
					ref.file.endsWith(".jsonl") &&
					!/[:/\\]/.test(ref.file) &&
					!ref.file.includes("\0") &&
					typeof ref.id === "string",
			)
		) {
			return { version: 1, from: record.from, to: cwd, sessions: record.sessions };
		}
	} catch {
		// Invalid records never expand the workspace scope.
	}
	return undefined;
}

/** List transcript paths for scoped recall without reading transcript bodies. */
export function listSessionHistory(cwd: string, agentDir: string): string[] {
	const currentDir = getDefaultSessionDirPath(cwd, agentDir);
	const paths = new Set(sessionsAt(cwd, agentDir).map(({ file }) => join(currentDir, file)));
	const records = recordDirectory(cwd, agentDir);
	for (const entry of directoryEntries(records)) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const record = readMoveRecord(join(records, entry.name), cwd);
		if (!record) continue;
		const dir = getDefaultSessionDirPath(record.from, agentDir);
		for (const { file, id } of record.sessions) {
			const path = join(dir, file);
			if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
			const header = readSessionHeaderForDiscovery(path);
			if (headerMatchesCwd(header, record.from) && header.id === id) paths.add(path);
		}
	}
	return [...paths].sort();
}

export function recordProjectMove(cwd: string, oldPath: string, agentDir: string): { record: string; count: number } {
	const input = normalizePath(oldPath);
	if (!isAbsolute(input)) throw new Error("Use the absolute former project path with --moved-from.");
	const from = resolvePath(input);
	if (from === cwd || lstatSync(from, { throwIfNoEntry: false })) {
		throw new Error("The former project path still exists. Record the move after the project has left that path.");
	}
	const sessions = sessionsAt(from, agentDir);
	if (sessions.length === 0) throw new Error(`No sessions for ${from} in this profile's default session store.`);

	// Capture only existing sessions. A project that later reuses the old path cannot add history to this record.
	const dir = recordDirectory(cwd, agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const record = join(dir, `${createHash("sha256").update(from).digest("hex")}.json`);
	const temp = join(dir, `${randomUUID()}.tmp`);
	try {
		const move: MoveRecord = { version: 1, from, to: cwd, sessions };
		writeFileSync(temp, `${JSON.stringify(move)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temp, record);
	} finally {
		rmSync(temp, { force: true });
	}
	return { record, count: sessions.length };
}
