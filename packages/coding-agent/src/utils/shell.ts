import { accessSync, constants } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { spawn, spawnSync } from "child_process";
import { getBinDir } from "../config.ts";

/** Quote one argument for a POSIX shell. */
export function quotePosixArgument(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface ShellConfig {
	shell: string;
	args: string[];
	commandTransport?: "argv" | "stdin";
}

// Keep in sync with packages/durable/src/env/node.ts.
function isLegacyWslBashPath(path: string): boolean {
	const normalized = win32.normalize(path).toLowerCase();
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
		return ["System32", "Sysnative"].some(
			(directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase(),
		);
	}
	// Fall back to conventional launcher paths only when the Windows directory is unknown.
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function getBashShellConfig(shell: string): ShellConfig {
	return isLegacyWslBashPath(shell) ? { shell, args: ["-s"], commandTransport: "stdin" } : { shell, args: ["-c"] };
}

// Matches harness-v2's pathExists (packages/durable/src/env/node.ts).
// On Unix this is identical to existsSync() (both are access(F_OK)), just
// spelled with try/catch. On Windows we explicitly avoid existsSync(): its
// extra stat check rejects runnable Store aliases (nodejs/node#36790).
function shellPathExists(path: string): boolean {
	try {
		accessSync(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function findExecutableOnPath(executable: string): string | null {
	if (process.platform === "win32") {
		// Windows: use 'where' and check the returned path.
		try {
			const result = spawnSync("where", [executable], {
				encoding: "utf-8",
				timeout: 5000,
				windowsHide: true,
			});
			if (result.status === 0 && result.stdout) {
				const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
				if (firstMatch && shellPathExists(firstMatch)) {
					return firstMatch;
				}
			}
		} catch {
			// Ignore errors
		}
		return null;
	}

	// Unix: Use 'which' and trust its output (handles Termux and special filesystems)
	try {
		const result = spawnSync("which", [executable], { encoding: "utf-8", timeout: 5000 });
		if (result.status === 0 && result.stdout) {
			const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
			if (firstMatch) {
				return firstMatch;
			}
		}
	} catch {
		// Ignore errors
	}
	return null;
}

/**
 * Resolve shell configuration based on platform and an optional explicit shell path.
 * Resolution order:
 * 1. User-specified shellPath
 * 2. On Windows: Git Bash in known locations, then bash on PATH
 * 3. On Unix: /bin/bash, then bash on PATH, then fallback to sh
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
	// 1. Check user-specified shell path
	if (customShellPath) {
		if (shellPathExists(customShellPath)) {
			return getBashShellConfig(customShellPath);
		}
		throw new Error(`Custom shell path not found: ${customShellPath}`);
	}

	if (process.platform === "win32") {
		// 2. Try Git Bash in known locations
		const paths: string[] = [];
		const programFiles = process.env.ProgramFiles;
		if (programFiles) {
			paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		}
		const programFilesX86 = process.env["ProgramFiles(x86)"];
		if (programFilesX86) {
			paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		}

		for (const path of paths) {
			if (shellPathExists(path)) {
				return getBashShellConfig(path);
			}
		}

		// 3. Fallback: search bash.exe on PATH (Cygwin, MSYS2, WSL, etc.)
		const bashOnPath = findExecutableOnPath("bash.exe");
		if (bashOnPath) {
			return getBashShellConfig(bashOnPath);
		}

		throw new Error(
			`No bash shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
				"  3. Set shellPath in settings.json\n\n" +
				`Searched Git Bash in:\n${paths.map((p) => `  ${p}`).join("\n")}`,
		);
	}

	// Unix: try /bin/bash, then bash on PATH, then fallback to sh
	if (shellPathExists("/bin/bash")) {
		return getBashShellConfig("/bin/bash");
	}

	const bashOnPath = findExecutableOnPath("bash");
	if (bashOnPath) {
		return getBashShellConfig(bashOnPath);
	}

	return { shell: "sh", args: ["-c"] };
}

export const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] as const;

/** Resolve PowerShell on Windows, preferring PowerShell 7 when available. */
export function getPowerShellConfig(): ShellConfig {
	if (process.platform !== "win32") {
		throw new Error("The powershell tool is only available on Windows.");
	}

	let shell = findExecutableOnPath("pwsh.exe");
	// Installation directories may be on any drive and need not be on PATH.
	const programFiles = process.env.ProgramFiles;
	if (!shell && programFiles) {
		const pwsh7 = win32.join(programFiles, "PowerShell", "7", "pwsh.exe");
		if (shellPathExists(pwsh7)) shell = pwsh7;
	}

	shell ??= findExecutableOnPath("powershell.exe");
	const systemRoot = process.env.SystemRoot;
	if (!shell && systemRoot) {
		const windowsPowerShell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		if (shellPathExists(windowsPowerShell)) shell = windowsPowerShell;
	}

	if (!shell) {
		throw new Error("No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.");
	}

	return { shell, args: [...POWERSHELL_ARGS] };
}

export type ShellEnvironmentInherit = "all" | "core" | "none";

/**
 * Policy for filtering environment variables passed to shell subprocesses.
 *
 * When omitted, subprocesses inherit the full environment unchanged. Setting
 * `ignoreDefaultExcludes: false` drops variables matching `*KEY*`, `*SECRET*`, or
 * `*TOKEN*` (case-insensitive). Under `inherit: "core"`, standard POSIX shell
 * variables ({@link CORE_SHELL_ENV_KEYS}) plus `PI_*` variables are inherited
 * (still subject to `exclude`, `includeOnly`, and `ignoreDefaultExcludes: false`).
 * Explicit `set` entries are applied last and take precedence over all filters.
 */
export interface ShellEnvironmentPolicy {
	inherit?: ShellEnvironmentInherit;
	ignoreDefaultExcludes?: boolean;
	exclude?: string[];
	includeOnly?: string[];
	set?: Record<string, string>;
}

/**
 * Standard POSIX shell environment variables kept when `inherit` is `"core"`.
 * `PI_*` variables are also inherited in `"core"` mode (matched by prefix).
 */
export const CORE_SHELL_ENV_KEYS: ReadonlySet<string> = new Set([
	"HOME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"LOGNAME",
	"PATH",
	"SHELL",
	"TERM",
	"TMPDIR",
	"USER",
	"TZ",
]);

/** Default glob patterns dropped when `ignoreDefaultExcludes` is `false`. */
export const DEFAULT_SHELL_ENV_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*"] as const;

/** Case-insensitive wildcard matcher supporting `*` (0+ chars) and `?` (1 char). */
function matchesEnvGlob(name: string, pattern: string): boolean {
	const text = name.toUpperCase();
	const glob = pattern.toUpperCase();
	let ti = 0;
	let pi = 0;
	let starIdx = -1;
	let matchIdx = 0;

	while (ti < text.length) {
		if (pi < glob.length && (glob[pi] === "?" || glob[pi] === text[ti])) {
			ti++;
			pi++;
		} else if (pi < glob.length && glob[pi] === "*") {
			starIdx = pi;
			matchIdx = ti;
			pi++;
		} else if (starIdx !== -1) {
			pi = starIdx + 1;
			matchIdx++;
			ti = matchIdx;
		} else {
			return false;
		}
	}

	while (pi < glob.length && glob[pi] === "*") {
		pi++;
	}
	return pi === glob.length;
}

/**
 * Filter a process environment according to {@link ShellEnvironmentPolicy}.
 *
 * When `policy` is omitted, returns a shallow copy of `env` unchanged.
 */
export function filterShellEnv(env: NodeJS.ProcessEnv, policy?: ShellEnvironmentPolicy): NodeJS.ProcessEnv {
	if (!policy) {
		return { ...env };
	}

	const inherit = policy.inherit ?? "all";
	const out: NodeJS.ProcessEnv = {};
	if (inherit === "all") {
		Object.assign(out, env);
	} else if (inherit === "core") {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) continue;
			const upper = key.toUpperCase();
			if (CORE_SHELL_ENV_KEYS.has(upper) || upper.startsWith("PI_")) {
				out[key] = value;
			}
		}
	}

	const excludes: string[] = [];
	if (policy.ignoreDefaultExcludes === false) {
		excludes.push(...DEFAULT_SHELL_ENV_EXCLUDES);
	}
	if (policy.exclude) {
		excludes.push(...policy.exclude);
	}
	if (excludes.length > 0) {
		for (const key of Object.keys(out)) {
			if (excludes.some((pattern) => matchesEnvGlob(key, pattern))) {
				delete out[key];
			}
		}
	}

	if (policy.includeOnly && policy.includeOnly.length > 0) {
		for (const key of Object.keys(out)) {
			if (!policy.includeOnly.some((pattern) => matchesEnvGlob(key, pattern))) {
				delete out[key];
			}
		}
	}

	if (policy.set) {
		for (const [key, value] of Object.entries(policy.set)) {
			out[key] = value;
		}
	}

	return out;
}

export function getShellEnv(): NodeJS.ProcessEnv {
	const binDir = getBinDir();
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const currentPath = process.env[pathKey] ?? "";
	const pathEntries = currentPath.split(delimiter).filter(Boolean);
	const hasBinDir = pathEntries.includes(binDir);
	const updatedPath = hasBinDir ? currentPath : [binDir, currentPath].filter(Boolean).join(delimiter);

	return {
		...process.env,
		[pathKey]: updatedPath,
	};
}

/**
 * Sanitize binary output for display/storage.
 * Removes characters that crash string-width or cause display issues:
 * - Control characters (except tab, newline, carriage return)
 * - Unicode interlinear annotation characters U+FFF9..U+FFFB (crash string-width due to a bug)
 */
export function sanitizeBinaryOutput(str: string): string {
	// All removed characters are single UTF-16 code units, so surrogate pairs are never split.
	return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

/**
 * Detached child processes must be tracked so they can be killed on parent
 * shutdown signals (SIGHUP/SIGTERM).
 */
const trackedDetachedChildPids = new Set<number>();

export function trackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.delete(pid);
}

export function killTrackedDetachedChildren(): void {
	for (const pid of trackedDetachedChildPids) {
		killProcessTree(pid);
	}
	trackedDetachedChildPids.clear();
}

/**
 * Kill a process and all its children (cross-platform)
 */
export function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		// Use the trusted System32 executable so cleanup does not depend on PATH.
		try {
			const child = spawn(
				join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
				["/F", "/T", "/PID", String(pid)],
				{
					stdio: "ignore",
					detached: true,
					windowsHide: true,
				},
			);
			// A failed spawn emits "error" asynchronously; consume it to avoid crashing Node.
			child.once("error", () => {});
		} catch {
			// Ignore errors if taskkill fails.
		}
	} else {
		if (process.platform === "darwin") {
			// macOS signals group members individually after releasing the group lock. A killed
			// child can wake its waiting shell before that shell is signalled, letting `a; b`
			// start b during cancellation (#11252). Stop the group first to reduce this race;
			// this is best-effort, not an atomic freeze. SIGKILL also kills stopped processes.
			// Linux holds tasklist_lock across group signalling; child exit notification needs
			// its write lock, so the shell is signalled before observing the killed child's exit.
			try {
				process.kill(-pid, "SIGSTOP");
			} catch {
				// A failed stop must not prevent the kill attempt or its single-process fallback.
			}
		}
		// Use SIGKILL on Unix/Linux/Mac
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Fallback to killing just the child if process group kill fails
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already dead
			}
		}
	}
}
