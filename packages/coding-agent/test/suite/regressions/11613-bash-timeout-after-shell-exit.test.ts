import { once } from "node:events";
import { tmpdir } from "node:os";
import * as childProcess from "child_process";
import { describe, expect, it, vi } from "vitest";
import { createBashTool } from "../../../src/core/tools/bash.ts";

vi.mock("child_process", { spy: true });

/**
 * Regression test for https://github.com/earendil-works/pi/issues/11613
 *
 * The bash tool waits for stdout/stderr to close, not only for the shell to exit (#5303). A background
 * process that inherited those pipes and keeps writing keeps the tool waiting after the shell exited.
 * When the timeout then hit, the tool reported only "Command timed out", so the shell's real exit code
 * and the fact that it had already finished were lost. The tool now reports both.
 *
 * Unix only: on Windows the deadline cannot kill background processes once the shell pid is gone, so the
 * tool keeps waiting until their output pauses; this test would hang there.
 */
describe.skipIf(process.platform === "win32")("issue #11613 bash timeout after the shell exited", () => {
	const bashTool = createBashTool(tmpdir());

	async function runExpectingTimeout(command: string, timeout: number, signal?: AbortSignal): Promise<string> {
		const error = await bashTool.execute("test-11613", { command, timeout }, signal).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(error).toBeInstanceOf(Error);
		return (error as Error).message;
	}

	it("reports the shell's exit code when background processes kept writing until the timeout", async () => {
		const { spawn } = await vi.importActual<typeof childProcess>("child_process");
		const spawned = Promise.withResolvers<childProcess.ChildProcess>();
		vi.mocked(childProcess.spawn).mockImplementationOnce((...args) => {
			const child = spawn(...args);
			spawned.resolve(child);
			return child;
		});
		const kill = vi.spyOn(process, "kill");
		const controller = new AbortController();

		// #713: advance only the JS clock, not the OS scheduler. The background writer must
		// keep the real pipe active past the 100ms idle grace, even on a loaded worker.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		// Bound the fixture's lifetime on failure, but distinguish natural EOF from a group kill.
		const writerFinished = "writer finished without being killed";
		const execution = runExpectingTimeout(
			`(i=0; while [ "$i" -lt 200 ]; do echo tick; sleep 0.02; i=$((i + 1)); done; echo '${writerFinished}') & echo boom >&2; exit 3`,
			1,
			controller.signal,
		);
		const prematureFinish = execution.then(() => {
			throw new Error("Bash finished before the test advanced to its deadline");
		});
		try {
			const child = await Promise.race([spawned.promise, prematureFinish]);
			const { stdout, pid } = child;
			if (!stdout || pid === undefined) throw new Error("Expected a shell with piped stdout");
			const exited = once(child, "exit");
			vi.advanceTimersByTime(200);
			await exited;
			for (let elapsed = 200; elapsed < 1000; elapsed += 50) {
				await Promise.race([once(stdout, "data", { signal: controller.signal }), prematureFinish]);
				vi.advanceTimersByTime(50);
			}

			expect(kill).toHaveBeenCalledWith(-pid, "SIGKILL");
			const message = await execution;
			expect(message).toContain("boom");
			expect(message).not.toContain(writerFinished);
			expect(message).toMatch(
				/Command timed out after 1 seconds\. The shell exited with code 3 after 0\.2 seconds, but background processes it started kept writing output until the timeout\. Earlier steps may have completed\.$/,
			);
		} finally {
			controller.abort();
			kill.mockRestore();
			vi.useRealTimers();
		}
	});

	it("keeps partial output and warns about completed steps while the shell was still running", async () => {
		const message = await runExpectingTimeout("echo started && sleep 30", 0.3);
		expect(message).toMatch(/started\s+Command timed out after 0\.3 seconds\. Earlier steps may have completed\.$/);
	});
});
