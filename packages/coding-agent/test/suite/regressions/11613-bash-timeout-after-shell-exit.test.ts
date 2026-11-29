import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { ChildProcess, spawn } from "child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBashTool } from "../../../src/core/tools/bash.ts";

vi.mock("child_process", { spy: true });

// #11613: a real subprocess can miss an entire stdio idle window when the runner is busy.
// Use virtual time to keep the pipe active until the command deadline, as in #5303.
describe.skipIf(process.platform === "win32")("issue #11613 bash timeout after the shell exited", () => {
	const bashTool = createBashTool(tmpdir());

	afterEach(() => {
		vi.mocked(spawn).mockReset();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	async function startShell(timeout: number) {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const child = Object.assign(new ChildProcess(), {
			pid: 1234,
			stdout: new PassThrough(),
			stderr: new PassThrough(),
		});
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		const spawned = Promise.withResolvers<void>();
		vi.mocked(spawn).mockImplementationOnce(() => {
			spawned.resolve();
			return child;
		});
		const result = bashTool.execute("test-11613", { command: "fixture", timeout });
		await spawned.promise;
		return { child, kill, result };
	}

	it("reports the shell's exit code when background processes kept writing until the timeout", async () => {
		const { child, kill, result } = await startShell(1);
		await vi.advanceTimersByTimeAsync(200);
		child.stderr.write("boom\n");
		child.emit("exit", 3, null);
		for (let elapsed = 200; elapsed < 1000; elapsed += 50) {
			child.stdout.write("tick\n");
			await vi.advanceTimersByTimeAsync(50);
		}
		expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
		child.emit("close", 3, null);

		await expect(result).rejects.toThrow(
			/boom[\s\S]*Command timed out after 1 seconds\. The shell exited with code 3 after 0\.2 seconds, but background processes it started kept writing output until the timeout\. Earlier steps may have completed\.$/,
		);
	});

	it("keeps partial output and warns about completed steps while the shell was still running", async () => {
		const { child, kill, result } = await startShell(0.3);
		child.stdout.write("started\n");
		await vi.advanceTimersByTimeAsync(300);
		expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
		child.emit("exit", null, "SIGKILL");
		child.emit("close", null, "SIGKILL");

		await expect(result).rejects.toThrow(
			/started\s+Command timed out after 0\.3 seconds\. Earlier steps may have completed\.$/,
		);
	});
});
