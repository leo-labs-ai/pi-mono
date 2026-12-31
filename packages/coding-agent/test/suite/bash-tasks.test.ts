import { readFile, stat, unlink } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@leo-labs-ai/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventBus } from "../../src/core/event-bus.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { notifySessionTreeCommit } from "../../src/core/session-tree-commit.ts";
import { createBashToolDefinition } from "../../src/core/tools/bash.ts";
import { wrapToolDefinition } from "../../src/core/tools/tool-definition-wrapper.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import {
	createHarness,
	createTestUiContext,
	getMessageText,
	getToolResult,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

const extensionFactories = builtInExtensions.filter((e) => e.name === "bash-tasks");

async function setup(options: HarnessOptions = {}, budget = "0.05") {
	vi.stubEnv("PI_BASH_AUTO_BACKGROUND_SECONDS", budget);
	const harness = await createHarness({
		...options,
		extensionFactories: [...extensionFactories, ...(options.extensionFactories ?? [])],
	});
	await harness.session.bindExtensions({ mode: "tui" });
	return harness;
}

async function call(harness: Harness, params: Parameters<typeof fauxToolCall>[1], name = "bash") {
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall(name, params)], { stopReason: "toolUse" }),
		fauxAssistantMessage("waiting"),
		fauxAssistantMessage("finished"),
	]);
	await harness.session.prompt("Run it");
	return getToolResult(harness, name);
}

function notices(harness: Harness) {
	return harness.session.messages.filter((m) => m.role === "custom" && m.customType === "bash-task");
}

// #227: exercise the real shell, session transcript and completion wake together.
describe.skipIf(process.platform === "win32")("Bash background tasks", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("returns a tracked log at the foreground deadline, then wakes once with the final result", async () => {
		const harness = await setup();
		try {
			const result = await call(harness, { command: "echo before; sleep 0.4; echo after" });
			expect(getMessageText(result)).toMatch(/Bash task bg_\w+.*running/);
			const { id, outputPath } = result.details as { id: string; outputPath: string };
			expect(getMessageText(result)).toContain(outputPath);
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			expect(notices(harness)).toMatchObject([
				{ details: { id, status: "completed", done: true, exitCode: 0, error: null } },
			]);
			expect((await stat(outputPath)).mode & 0o777).toBe(0o600);
			expect(await readFile(outputPath, "utf8")).toBe("before\nafter\n");
			await unlink(outputPath);
		} finally {
			harness.cleanup();
		}
	});

	it.each(["", "0", "invalid", "Infinity", "2147484"])(
		"does not change the default tool for budget '%s'",
		async (budget) => {
			const harness = await setup({}, budget);
			try {
				const bash = harness.session.getToolDefinition("bash");
				expect(bash?.parameters).toEqual(createBashToolDefinition(harness.tempDir).parameters);
				expect(getMessageText(await call(harness, { command: "echo normal" }))).toBe("normal\n");
			} finally {
				harness.cleanup();
			}
		},
	);

	it("keeps the opt-in tool schema stable across handoff and completion", async () => {
		const harness = await setup();
		try {
			const before = JSON.stringify(harness.session.getAllTools());
			expect(before).toContain("run_in_background");
			const result = await call(harness, { command: "sleep 0.25" });
			const { outputPath } = result.details as { outputPath: string };
			expect(JSON.stringify(harness.session.getAllTools())).toEqual(before);
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			expect(JSON.stringify(harness.session.getAllTools())).toEqual(before);
			await unlink(outputPath);
		} finally {
			harness.cleanup();
		}
	});

	// #227: the first extension to register bash must not steal a later backend's calls.
	it.each(["before", "after"])("preserves a session_start backend registered %s handoff", async (order) => {
		vi.stubEnv("PI_BASH_AUTO_BACKGROUND_SECONDS", "0.05");
		const backend: ExtensionFactory = (pi) => {
			pi.on("session_start", () => {
				pi.registerTool({
					name: "bash",
					label: "Configured Bash",
					description: "Configured backend",
					parameters: Type.Object({ command: Type.String() }),
					async execute() {
						return { content: [{ type: "text", text: "configured backend" }], details: undefined };
					},
				});
			});
		};
		const harness = await createHarness({
			extensionFactories: order === "before" ? [backend, ...extensionFactories] : [...extensionFactories, backend],
		});
		try {
			await harness.session.bindExtensions({ mode: "rpc" });
			expect(getMessageText(await call(harness, { command: "echo original" }))).toBe("configured backend");
			const parameters = harness.session.getToolDefinition("bash")?.parameters;
			expect(parameters).not.toHaveProperty("properties.run_in_background");
			expect(harness.session.extensionRunner.getCommand("bash-stop")).toBeUndefined();
		} finally {
			harness.cleanup();
		}
	});

	// #227: both paths run after the original prompt and its abort signal have settled.
	it.each(["dispose", "abort"])("stops a handed-off shell on idle session %s without waking it", async (action) => {
		vi.stubEnv("PI_BASH_AUTO_BACKGROUND_SECONDS", "0.05");
		const harness = await createHarness({ extensionFactories });
		let outputPath: string | undefined;
		try {
			await harness.session.bindExtensions({ mode: "rpc" });
			const result = await call(harness, { command: "echo ready; sleep 0.65; echo late" });
			const { outputPath: log } = result.details as { outputPath: string };
			outputPath = log;
			await vi.waitFor(async () => expect(await readFile(log, "utf8")).toBe("ready\n"));
			expect(harness.session.isIdle).toBe(true);
			if (action === "dispose") {
				expect(() => harness.session.dispose()).not.toThrow();
			} else {
				await harness.session.abort();
			}
			await new Promise((resolve) => setTimeout(resolve, 750));
			expect(await readFile(log, "utf8")).toBe("ready\n");
			expect(notices(harness)).toEqual([]);
			expect(harness.getPendingResponseCount()).toBe(1);
		} finally {
			harness.cleanup();
			if (outputPath) await unlink(outputPath);
		}
	});

	// #227: hold the summary open until the shell has left the activity list.
	it.each(["shell first", "summary first", "abort", "branch change"])(
		"respects manual compaction when a Bash task finishes (%s)",
		async (order) => {
			vi.stubEnv("PI_BASH_AUTO_BACKGROUND_SECONDS", "0.05");
			const summary = Promise.withResolvers<void>();
			const activity: unknown[] = [];
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					...extensionFactories,
					(pi) => {
						pi.events.on("footer-activity:set", (data) => activity.push(data));
						pi.on("session_before_compact", async ({ preparation }) => {
							await summary.promise;
							return {
								compaction: {
									summary: "manual summary",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			const { session } = harness;
			let log: string | undefined;
			try {
				await session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
				harness.setResponses([fauxAssistantMessage("prior response")]);
				await session.prompt("Seed the summary");
				const result = await call(harness, { command: "echo ready; sleep 0.65; echo late" });
				const { id, outputPath } = result.details as { id: string; outputPath: string };
				log = outputPath;
				expect(activity.at(-1)).toMatchObject({ source: "bash", items: [{ id }] });
				harness.setResponses([
					fauxAssistantMessage([fauxToolCall("bash", { command: "echo followup", run_in_background: false })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("finished"),
				]);
				harness.events.length = 0;
				const compact = session.compact();
				if (order === "summary first") {
					summary.resolve();
					await compact;
					expect(activity.at(-1)).toMatchObject({ items: [{ id }] });
				} else {
					await vi.waitFor(() => expect(activity.at(-1)).toEqual({ source: "bash", items: [] }), {
						timeout: 3000,
					});
					expect(session.isCompacting).toBe(true);
					if (order === "branch change") notifySessionTreeCommit(harness.sessionManager);
					const abort = order === "abort" ? session.abort() : undefined;
					summary.resolve();
					if (abort) {
						await expect(compact).rejects.toThrow("Compaction cancelled");
						await abort;
					} else {
						await compact;
					}
				}
				const cancelled = order === "abort" || order === "branch change";
				if (!cancelled) await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
				await session.waitForIdle();
				const trace = harness.events
					.map((event) => event.type)
					.filter((type) => ["compaction_end", "agent_start", "tool_execution_end"].includes(type));
				expect(trace).toEqual(
					cancelled ? ["compaction_end"] : ["compaction_end", "agent_start", "tool_execution_end"],
				);
				expect(notices(harness)).toMatchObject(cancelled ? [] : [{ details: { id, status: "completed" } }]);
				if (cancelled) expect(harness.getPendingResponseCount()).toBe(2);
				else expect(getMessageText(getToolResult(harness, "bash"))).toBe("followup\n");
			} finally {
				summary.resolve();
				harness.cleanup();
				if (log) await unlink(log);
			}
		},
	);

	it("preserves the SDK's own shell operations", async () => {
		const custom = createBashToolDefinition(".", {
			operations: {
				exec: async (_cmd, _cwd, { onData }) => {
					onData(Buffer.from("custom"));
					return { exitCode: 0 };
				},
			},
		});
		const harness = await setup({ tools: [wrapToolDefinition(custom)] });
		try {
			expect(getMessageText(await call(harness, { command: "echo original" }))).toBe("custom");
		} finally {
			harness.cleanup();
		}
	});

	it.each<Parameters<typeof fauxToolCall>[1]>([
		{ command: "sleep 0.12; echo normal", run_in_background: false },
		{ command: "cd . && sleep 0.12; echo normal" },
		{ command: "echo normal | grep normal" },
		{ command: "find . -maxdepth 0 | grep -q . && echo normal" },
	])("does not block or detach $command", async (input) => {
		const harness = await setup();
		try {
			expect(getMessageText(await call(harness, input))).toBe("normal\n");
			expect(notices(harness)).toEqual([]);
		} finally {
			harness.cleanup();
		}
	});

	it("preserves earlier timeouts, invalid timeouts and extension refusals", async () => {
		const harness = await setup(
			{
				extensionFactories: [
					(pi) => {
						pi.on("tool_call", (event) => {
							if (event.toolName === "bash" && event.input.command === "sleep 3")
								return { block: true, reason: "policy denied" };
						});
					},
				],
			},
			"1",
		);
		try {
			expect(getMessageText(await call(harness, { command: "sleep 5", timeout: 0.1 }))).toContain(
				"timed out after 0.1 seconds",
			);
			expect(
				getMessageText(await call(harness, { command: "sleep 5", timeout: -1, run_in_background: true })),
			).toContain("Invalid timeout");
			expect(getMessageText(await call(harness, { command: "sleep 3", run_in_background: true }))).toContain(
				"policy denied",
			);
			expect(notices(harness)).toEqual([]);
		} finally {
			harness.cleanup();
		}
	});

	it("returns the structured foreground result to nested callers", async () => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "nested",
						label: "nested",
						description: "nested",
						parameters: Type.Object({}),
						async execute(_id, _args, _signal, _update, ctx) {
							const { result } = await ctx.executeTool("bash", { command: "sleep 0.15; echo nested" });
							return { content: result.content, details: result.structuredContent };
						},
					});
				},
			],
		});
		try {
			const result = await call(harness, {}, "nested");
			expect(getMessageText(result)).toBe("nested\n");
			expect(result.details).toMatchObject({ output: "nested\n", exit_code: 0 });
		} finally {
			harness.cleanup();
		}
	});

	it("reuses a log already opened by truncation and keeps the configured prefix", async () => {
		const harness = await setup({ settings: { shellCommandPrefix: "echo prefix" } });
		try {
			const result = await call(harness, { command: "seq 1 20000; sleep 0.3; echo end" });
			const { outputPath } = result.details as { outputPath: string };
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			const lines = (await readFile(outputPath, "utf8")).split("\n");
			expect(lines).toHaveLength(20003);
			expect(lines.slice(0, 2)).toEqual(["prefix", "1"]);
			expect(lines.slice(-3)).toEqual(["20000", "end", ""]);
			await unlink(outputPath);
		} finally {
			harness.cleanup();
		}
	});

	it("keeps a chained command under its hard timeout and refuses explicit unsafe handoff before spawn", async () => {
		const harness = await setup();
		try {
			const result = await call(harness, { command: "cd . && sleep 5", timeout: 0.15 });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain("Command timed out after 0.15 seconds");
			const refused = await call(harness, { command: "cd . && echo unwanted", run_in_background: true });
			expect(refused.isError).toBe(true);
			expect(getMessageText(refused)).toContain("git -C");
			expect(notices(harness)).toEqual([]);
		} finally {
			harness.cleanup();
		}
	});

	it.each([
		{ command: "sleep 0.25; exit 7", timeout: 3, error: "exit code 7" },
		{ command: "sleep 5", timeout: 0.25, error: "timed out after 0.25 seconds" },
	])("reports $error after handoff", async ({ command, timeout, error }) => {
		const harness = await setup();
		try {
			const result = await call(harness, { command, timeout });
			const { id, outputPath } = result.details as { id: string; outputPath: string };
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			expect(notices(harness)).toMatchObject([{ details: { id, status: "failed", error, done: true } }]);
			await unlink(outputPath);
		} finally {
			harness.cleanup();
		}
	});

	it("uses one id in the active list, stop reply and terminal notice alongside owner tasks", async () => {
		let events!: EventBus;
		let items: unknown[] = [];
		const harness = await setup(
			{
				extensionFactories: [
					(pi) => {
						events = pi.events;
						events.on("footer-activity:set", (payload) => {
							const set = payload as { source: string; items: unknown[] };
							if (set.source === "bash") items = set.items;
						});
						// my-pi's TaskBackgroundList projects live items to state and startedAt.
						pi.registerTool({
							name: "TaskBackgroundList",
							label: "List",
							description: "List",
							parameters: Type.Object({}),
							async execute() {
								const tasks = items.map((item) => {
									const { id, state, startedAt } = item as { id: string; state: string; startedAt: number };
									return { source: "bash", id, state, startedAt };
								});
								return {
									content: [{ type: "text", text: "live tasks" }],
									details: {
										tasks: [
											...tasks,
											{ source: "monitor", id: "mon_1", state: "running", startedAt: 1 },
											{ source: "subagents", id: "agent-1", state: "queued" },
										],
									},
								};
							},
						});
					},
				],
			},
			"60",
		);
		try {
			const result = await call(harness, { command: "sleep 5", run_in_background: true });
			const { id, outputPath } = result.details as { id: string; outputPath: string };
			const live = {
				id,
				status: "running",
				done: false,
				error: null,
				startedAt: expect.any(Number),
				updatedAt: expect.any(Number),
			};
			expect(items).toMatchObject([{ ...live, kind: "job", state: "running" }]);
			const list = await call(harness, {}, "TaskBackgroundList");
			expect(list.details).toMatchObject({
				tasks: [
					live,
					{ ...live, id: "mon_1", startedAt: 1, updatedAt: 1 },
					{ ...live, id: "agent-1", status: "queued", startedAt: null, updatedAt: null },
				],
			});
			const replies: unknown[] = [];
			events.on("bash:rpc:stop:reply:test", (data) => replies.push(data));
			events.emit("bash:rpc:stop", { id: "other", requestId: "test" });
			events.emit("bash:rpc:stop", { id, requestId: "test" });
			expect(replies).toMatchObject([{ success: false }, { success: true, data: { id } }]);
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			expect(items).toEqual([]);
			expect(notices(harness)).toMatchObject([{ details: { id, status: "cancelled", done: true } }]);
			await unlink(outputPath);
		} finally {
			harness.cleanup();
		}
	});

	it("reserves capacity until settlement and releases it on cancellation", async () => {
		vi.stubEnv("PI_BASH_BG_MAX", "1");
		const harness = await setup();
		try {
			const first = await call(harness, { command: "sleep 5", run_in_background: true });
			const { id, outputPath } = first.details as { id: string; outputPath: string };
			const refused = await call(harness, { command: "echo unwanted", run_in_background: true });
			expect(refused.isError).toBe(true);
			expect(getMessageText(refused)).toContain("capacity reached");
			await harness.session.prompt(`/bash-stop ${id}`);
			await vi.waitFor(() => expect(notices(harness)).toMatchObject([{ details: { id, status: "cancelled" } }]));
			await unlink(outputPath);
			const next = await call(harness, { command: "sleep 0.25" });
			const replacement = next.details as { id: string; outputPath: string };
			expect(replacement.id).not.toBe(id);
			await vi.waitFor(() => expect(notices(harness)).toHaveLength(2));
			await unlink(replacement.outputPath);
		} finally {
			harness.cleanup();
		}
	});

	it("withdraws the old branch's task and suppresses its late completion", async () => {
		const activity: unknown[] = [];
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.events.on("footer-activity:set", (data) => activity.push(data));
				},
			],
		});
		try {
			const result = await call(harness, { command: "sleep 0.3; echo late" });
			const { outputPath } = result.details as { outputPath: string };
			notifySessionTreeCommit(harness.sessionManager);
			expect(activity.at(-1)).toEqual({ source: "bash", items: [] });
			await new Promise((resolve) => setTimeout(resolve, 400));
			expect(notices(harness)).toEqual([]);
			expect(await readFile(outputPath, "utf8")).toBe("");
			await unlink(outputPath);
		} finally {
			harness.cleanup();
		}
	});
});
