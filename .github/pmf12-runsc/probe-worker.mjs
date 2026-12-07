import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CodemodeSandbox } from "/work/packages/codemode/src/runtime/host.ts";

const mode = process.argv[2];
if (!['abort', 'timeout', 'close'].includes(mode)) throw new Error('Unknown stop mode');
const started = performance.now();
const say = (type, data = {}) => console.log(JSON.stringify({ type, elapsedMs: performance.now() - started, ...data }));

if (process.argv[3] !== "--child") {
	const child = spawn(process.execPath, [fileURLToPath(import.meta.url), mode, "--child"], { stdio: ["ignore", "pipe", "pipe"] });
	say("spawn-request");
	child.stdout.pipe(process.stdout, { end: false });
	child.stderr.pipe(process.stderr, { end: false });
	const watchdog = setTimeout(() => { say("probe-watchdog"); child.kill("SIGKILL"); }, 20_000);
	child.on("spawn", () => say("spawned"));
	child.on("error", (error) => say("spawn-error", { error: error.message }));
	child.on("exit", (code, signal) => say("child-exit", { code, signal }));
	child.on("close", (code, signal) => {
		clearTimeout(watchdog);
		say("child-stdio-closed", { code, signal });
		process.exitCode = code ?? 1;
	});
} else {
	const controller = new AbortController();
	let timer;
	let didExit = false;
	process.on("exit", () => say("process-exit", { didExit }));
	const sandbox = new CodemodeSandbox({
		memoryLimitBytes: 256 * 1024 * 1024,
		onWorkerStarted(exited) {
			say("worker-created");
			void exited.then(() => { didExit = true; say("worker-exit"); });
		},
		tools: [{
			name: "ready",
			execute() {
				say("tool-ready");
				if (mode !== "timeout") timer = setTimeout(() => {
					say("cancel-request");
					if (mode === "abort") controller.abort();
					else void sandbox.close();
				}, 100);
			},
		}],
	});
	try {
		say("execute");
		const result = await sandbox.execute(
			"await tools.ready(); return 'a'.repeat(300000).indexOf('a'.repeat(10000) + 'b')",
			{ signal: controller.signal, timeoutMs: mode === "timeout" ? 300 : Number.POSITIVE_INFINITY },
		);
		say("result", { kind: result.ok ? "unexpected-success" : result.error.kind, didExit });
		if (result.ok || result.error.kind !== (mode === "timeout" ? "timeout" : "aborted")) process.exitCode = 1;
		await sandbox.close();
		say("sandbox-closed", { didExit });
	} finally {
		clearTimeout(timer);
		await sandbox.close();
	}
}
