import { fauxAssistantMessage, fauxToolCall } from "@leo-labs-ai/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ASYNC_CODEMODE_ENV } from "../../../src/extensions/codemode/async-jobs.ts";
import { executeCodemode } from "../../../src/extensions/codemode/execute.ts";
import { createCodemodeExtension } from "../../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, getToolResult } from "../harness.ts";

// #734: a nested call that ignores cancellation must not hold the foreground turn open.
describe("foreground codemode deadline", () => {
	async function startSearch(optionsLine: string, asyncEnabled: boolean) {
		vi.stubEnv(ASYNC_CODEMODE_ENV, "");
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			settings: asyncEnabled ? { codemode: { async: true, asyncMaxTimeoutMs: 1_200_000 } } : {},
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool({
						name: "slow_search",
						label: "Slow search",
						description: "Hold a search open until released.",
						parameters: Type.Object({}),
						async execute(_id, _params, signal) {
							started.resolve(signal);
							await release.promise;
							return { content: [{ type: "text", text: "done" }], details: {} };
						},
					});
				},
			],
		});
		const code = `${optionsLine}text("before search"); return await Promise.allSettled([tools.slow_search({})]);`;
		harness.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code })]), fauxAssistantMessage("ok")]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const turn = harness.session.prompt("run search");
		onTestFinished(async () => {
			vi.useRealTimers();
			release.resolve();
			await turn;
			harness.cleanup();
		});
		const signal = await Promise.race([started.promise, turn]);
		if (!signal) {
			throw new Error(`Search did not start with a signal: ${getMessageText(getToolResult(harness, "codemode"))}`);
		}
		return { harness, turn, signal, release: release.resolve };
	}

	it.each([
		["without an options line", "", false],
		["with only an output budget", '// @options: {"max_output_tokens": 1000}\n', false],
		["with explicit foreground mode", '// @options: {"async": false}\n', true],
	])("times out a stuck tool %s", async (_label, optionsLine, asyncEnabled) => {
		const { harness, turn, signal } = await startSearch(optionsLine, asyncEnabled);
		vi.advanceTimersByTime(599_999);
		expect(signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(signal.aborted).toBe(true);
		await turn;
		const result = getToolResult(harness, "codemode");
		expect(result.isError).toBe(true);
		const text = getMessageText(result);
		expect(text).toContain("before search");
		expect(text).toContain("Script timed out:");
		expect(text).toContain("slow_search (cancelled)");
		expect(text).toContain("timeout_ms");
	});

	it.each([
		["an explicit deadline beyond the async limit", '// @options: {"timeout_ms": 1800000}\n', 1_200_001],
		["the async deadline before timed detachment", '// @options: {"detach_after_ms": 900000}\n', 600_001],
	])("respects %s", async (_label, optionsLine, elapsedMs) => {
		const { harness, turn, signal, release } = await startSearch(optionsLine, true);
		vi.advanceTimersByTime(elapsedMs);
		expect(signal.aborted).toBe(false);
		release();
		await turn;
		const result = getToolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain('"value":"done"');
	});

	it("rejects an invalid deadline rather than substituting the default", async () => {
		const code = '// @options: {"timeout_ms": 0}\nreturn 1';
		await expect(executeCodemode("invalid", { code }, undefined, undefined, undefined)).rejects.toThrow(
			"`timeout_ms` must be a positive integer",
		);
	});
});
