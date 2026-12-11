import { createHash } from "node:crypto";
import type { AgentTool } from "@leo-labs-ai/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@leo-labs-ai/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createToolDefinitionFromAgentTool } from "../../src/core/tools/tool-definition-wrapper.ts";
import {
	ASYNC_CODEMODE_ENV,
	CODEMODE_ASYNC_CONTROL_CHANNEL,
	CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
	CODEMODE_RPC_LIST_CHANNEL,
	CODEMODE_RPC_STOP_CHANNEL,
	CodemodeAsyncJobManager,
	DEFAULT_ASYNC_MAX_CONCURRENT,
	HARD_ASYNC_MAX_CONCURRENT,
	parseCodemodeAsyncOptions,
	resolveCodemodeAsyncConfig,
} from "../../src/extensions/codemode/async-jobs.ts";
import { maxCodemodeWorkers } from "../../src/extensions/codemode/execute.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { CODEMODE_STORE_ENTRY_TYPE } from "../../src/extensions/codemode/tool.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

function prefixFingerprint(context: TranscriptContext): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				system: getCurrentSystemPrompt(context.messages),
				tools: getCurrentTools(context.messages),
			}),
		)
		.digest("hex");
}

function extractJobId(text: string): string {
	const match = /^job_id:\s*(\S+)$/m.exec(text);
	if (!match) throw new Error(`Missing job_id in accepted result:\n${text}`);
	return match[1];
}

function rpcCall<T>(
	events: {
		on(channel: string, handler: (data: unknown) => void): () => void;
		emit(channel: string, data: unknown): void;
	},
	channel: string,
	payload: Record<string, unknown>,
): Promise<T> {
	return new Promise((resolve, reject) => {
		const requestId = `req_${Math.random().toString(36).slice(2)}`;
		const replyChannel = `${channel}:reply:${requestId}`;
		const timer = setTimeout(() => {
			off();
			reject(new Error(`RPC timeout on ${channel}`));
		}, 2000);
		const off = events.on(replyChannel, (data) => {
			clearTimeout(timer);
			off();
			resolve(data as T);
		});
		events.emit(channel, { ...payload, requestId });
	});
}

describe("AgentSession experimental async codemode", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		while (harnesses.length > 0) {
			const h = harnesses.pop();
			if (h) {
				await h.session.dispose();
				h.cleanup();
			}
		}
	});

	async function setup(
		options: {
			settings?: HarnessOptions["settings"];
			extraExtensions?: HarnessOptions["extensionFactories"];
			delayToolGate?: () => Promise<string>;
		} = {},
	) {
		const slowTool: AgentTool = {
			name: "slow_work",
			label: "SlowWork",
			description: "Controlled async test tool.",
			parameters: Type.Object({ tag: Type.String() }),
			execute: async (_id, params, signal) => {
				const tag = (params as { tag: string }).tag;
				if (options.delayToolGate) {
					const value = await Promise.race([
						options.delayToolGate(),
						new Promise<string>((_, reject) => {
							if (signal?.aborted) reject(new Error("aborted"));
							signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						}),
					]);
					return { content: [{ type: "text", text: `${tag}:${value}` }], details: {} };
				}
				return { content: [{ type: "text", text: `${tag}:done` }], details: {} };
			},
		};
		const askTool: AgentTool = {
			name: "ask_user_question",
			label: "AskUserQuestion",
			description: "Interactive user question tool.",
			parameters: Type.Object({ question: Type.String() }),
			execute: async () => ({ content: [{ type: "text", text: "should-not-run" }], details: {} }),
		};
		let eventsBus: ExtensionAPI["events"] | undefined;
		const registerTestTools = (pi: ExtensionAPI) => {
			eventsBus = pi.events;
			pi.registerTool(createToolDefinitionFromAgentTool(slowTool));
			pi.registerTool(createToolDefinitionFromAgentTool(askTool));
		};
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			settings: options.settings,
			extensionFactories: [createCodemodeExtension(), registerTestTools, ...(options.extraExtensions ?? [])],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return { harness, events: eventsBus! };
	}

	it("stays off by default, preserves blocking codemode, and rejects async directives when disabled", async () => {
		const cfg = resolveCodemodeAsyncConfig(undefined, undefined, "");
		expect(cfg.enabled).toBe(false);
		expect(() => parseCodemodeAsyncOptions('// @options: {"async": true}\nreturn 1;', cfg)).toThrow(/disabled/i);

		const { harness } = await setup();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: '// @options: {"async": true}\nreturn "nope";' })]),
			fauxAssistantMessage("rejected"),
		]);
		await harness.session.prompt("try async while off");
		const result = getToolResult(harness, "codemode");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toMatch(/disabled/i);
	});

	it.each([0, 750])("applies the same default detachment with or without an options line (%i ms, #725)", (ms) => {
		const cfg = resolveCodemodeAsyncConfig(
			{ async: true, asyncDetachAfterMs: ms, asyncMaxTimeoutMs: 5_000 },
			undefined,
			"",
		);
		const source = '// Preserve the script and its line breaks.\r\nreturn "ok";';
		const expected = {
			detach: ms === 0 ? { kind: "immediate" } : { kind: "after", ms },
			label: undefined,
			timeoutMs: 5_000,
			hostSource: `// @options: {"timeout_ms":5000}\n${source}`,
		};
		expect(parseCodemodeAsyncOptions(source, cfg)).toEqual(expected);
		expect(parseCodemodeAsyncOptions(`// @options: {}\n${source}`, cfg)).toEqual(expected);
	});

	it("detaches when opted in, answers a concurrent user turn, delivers completion once, and keeps outbound prefix byte-identical", async () => {
		const gate = Promise.withResolvers<string>();
		const { harness, events } = await setup({ delayToolGate: () => gate.promise });
		const fingerprints: string[] = [];

		const record = (reply: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
			fingerprints.push(prefixFingerprint(context));
			return reply;
		};

		// Turn 1: baseline request with async OFF.
		harness.setResponses([record(fauxAssistantMessage("baseline ok"))]);
		await harness.session.prompt("baseline");

		// Enable experimental async codemode at runtime without changing systemPrompt or tools[].
		const control = await rpcCall<{ success: boolean; data: { config: { enabled: boolean } } }>(
			events,
			CODEMODE_ASYNC_CONTROL_CHANNEL,
			{ action: "on" },
		);
		expect(control.success).toBe(true);
		expect(control.data.config.enabled).toBe(true);

		// Turn 2: start detached async codemode job (returns accepted immediately while slow_work waits on gate).
		const originToolCallId = "call_async_origin_1";
		harness.setResponses([
			record(
				fauxAssistantMessage([
					fauxToolCall(
						"codemode",
						{
							code: '// @options: {"async": true, "label": "bg-proof"}\nconst r = await tools.slow_work({ tag: "job1" });\nreturn r;',
						},
						{ id: originToolCallId },
					),
				]),
			),
			record(fauxAssistantMessage("Job accepted; happy to chat while it runs.")),
		]);
		await harness.session.prompt("kick off background script");

		const acceptedMsg = getToolResult(harness, "codemode");
		expect(acceptedMsg.isError).toBe(false);
		const acceptedText = getMessageText(acceptedMsg);
		expect(acceptedText).toContain("Async codemode job accepted");
		const jobId = extractJobId(acceptedText);

		// Turn 3: user sends another message WHILE the detached job is still running.
		const wakeSeen = Promise.withResolvers<void>();
		harness.setResponses([
			record(fauxAssistantMessage("Answering your question while bg-proof is still running.")),
			(context: TranscriptContext) => {
				fingerprints.push(prefixFingerprint(context));
				wakeSeen.resolve();
				return fauxAssistantMessage("Saw the completed background result.");
			},
		]);
		await harness.session.prompt("quick question while it runs");

		// Release the background tool now -> job finishes and delivers one follow-up custom message.
		gate.resolve("FINISHED_PAYLOAD");
		await wakeSeen.promise;
		await vi.waitFor(() => {
			expect(harness.session.isStreaming).toBe(false);
		});

		// Verify outbound systemPrompt + tools[] fingerprint stayed 100% byte-identical across ALL turns!
		expect(fingerprints.length).toBeGreaterThanOrEqual(4);
		for (const fp of fingerprints) {
			expect(fp).toBe(fingerprints[0]);
		}

		// Verify completion delivered exactly once as a trailing custom message, and no duplicate toolResult.
		const completionMessages = harness.session.messages.filter(
			(msg) => msg.role === "custom" && msg.customType === CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
		);
		expect(completionMessages).toHaveLength(1);
		expect(getMessageText(completionMessages[0])).toContain(jobId);
		expect(getMessageText(completionMessages[0])).toContain(originToolCallId);
		expect(getMessageText(completionMessages[0])).toContain("job1:FINISHED_PAYLOAD");

		const originResults = harness.session.messages.filter(
			(msg) => msg.role === "toolResult" && msg.toolCallId === originToolCallId,
		);
		expect(originResults).toHaveLength(1);
	});

	it("explains interactive tool restrictions even when a timed job returns inline", async () => {
		const interactiveCall = vi.fn();
		const { harness } = await setup({
			settings: { codemode: { async: true } },
			extraExtensions: [
				(pi) => {
					pi.on("tool_call", (event) => {
						if (event.toolName === "ask_user_question") interactiveCall();
					});
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("codemode", {
					code:
						'// @options: {"detach_after_ms": 10000}\n' +
						'return await tools.ask_user_question({ question: "hi" });',
				}),
			]),
			fauxAssistantMessage("noted"),
		]);
		await harness.session.prompt("try an interactive tool before the detach deadline");
		const result = getToolResult(harness, "codemode");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("even before a detach_after_ms deadline");
		expect(getMessageText(result)).toContain('Use @options {"async": false}');
		expect(interactiveCall).not.toHaveBeenCalled();
	});

	it("settles a foreground abort before the detach timer without accepting a job", async () => {
		const nestedStarted = Promise.withResolvers<void>();
		const { harness, events } = await setup({
			settings: { codemode: { async: true } },
			delayToolGate: () => {
				nestedStarted.resolve();
				return new Promise<string>(() => {});
			},
		});
		harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("codemode", {
					code: '// @options: {"detach_after_ms": 10000}\nreturn await tools.slow_work({ tag: "wait" });',
				}),
			]),
		]);
		const prompt = harness.session.prompt("start and abort before detaching");
		await nestedStarted.promise;
		await harness.session.abort();
		await prompt;
		const listed = await rpcCall<{ success: boolean; data: { active: unknown[] } }>(
			events,
			CODEMODE_RPC_LIST_CHANNEL,
			{},
		);
		expect(listed.success).toBe(true);
		expect(listed.data.active).toHaveLength(0);
		expect(
			harness.session.messages.some(
				(msg) => msg.role === "custom" && msg.customType === CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
			),
		).toBe(false);
	});

	it("enforces cancellation via RPC stop, concurrency bounds, tool_call permission hooks, and detached capability guard", async () => {
		const neverResolves = new Promise<string>(() => {});
		const blockedHook = (pi: ExtensionAPI) => {
			pi.on("tool_call", (event) => {
				if (event.toolName === "slow_work" && (event.input as { tag?: string })?.tag === "forbidden") {
					return { block: true, reason: "blocked by policy hook" };
				}
				return undefined;
			});
		};
		const { harness, events } = await setup({
			settings: { codemode: { async: true, asyncMaxConcurrent: 1, asyncMaxTimeoutMs: 30_000 } },
			extraExtensions: [blockedHook],
			delayToolGate: () => neverResolves,
		});

		// 1. Start first job occupying the single concurrency slot.
		harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("codemode", {
					code: '// @options: {"async": true, "label": "blocker"}\nreturn await tools.slow_work({ tag: "wait" });',
				}),
			]),
			fauxAssistantMessage("started"),
		]);
		await harness.session.prompt("start job 1");
		const jobId = extractJobId(getMessageText(getToolResult(harness, "codemode")));

		// 2. Second concurrent job is rejected cleanly by maxConcurrent=1.
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: '// @options: {"async": true}\nreturn "overflow";' })]),
			fauxAssistantMessage("capacity hit"),
		]);
		await harness.session.prompt("start job 2");
		const overflow = getToolResult(harness, "codemode");
		expect(overflow.isError).toBe(true);
		expect(getMessageText(overflow)).toMatch(/capacity reached/i);

		// 3. Cancel job 1 via RPC stop channel (the same channel TaskStop uses).
		const cancelWake = Promise.withResolvers<void>();
		harness.setResponses([
			() => {
				cancelWake.resolve();
				return fauxAssistantMessage("noted cancellation");
			},
		]);
		const stopReply = await rpcCall<{ success: boolean }>(events, CODEMODE_RPC_STOP_CHANNEL, { id: jobId });
		expect(stopReply.success).toBe(true);
		await cancelWake.promise;
		await vi.waitFor(() => expect(harness.session.isStreaming).toBe(false));

		// 4. Verify interactive ask_user_question and policy-blocked tools cannot bypass guards in detached mode.
		const guardWake = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("codemode", {
					code:
						'// @options: {"async": true, "label": "guards"}\n' +
						"let a = '', b = '';\n" +
						"try { await tools.ask_user_question({ question: 'hi' }); } catch (e) { a = String(e.message); }\n" +
						"try { await tools.slow_work({ tag: 'forbidden' }); } catch (e) { b = String(e.message); }\n" +
						"return JSON.stringify({ a, b });",
				}),
			]),
			fauxAssistantMessage("guard job accepted"),
			() => {
				guardWake.resolve();
				return fauxAssistantMessage("guard job finished");
			},
		]);
		await harness.session.prompt("check guards");
		await guardWake.promise;
		await vi.waitFor(() => expect(harness.session.isStreaming).toBe(false));

		const lastCompletion = harness.session.messages.findLast(
			(msg) => msg.role === "custom" && msg.customType === CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
		);
		expect(lastCompletion).toBeDefined();
		const text = getMessageText(lastCompletion);
		expect(text).toContain("not permitted in a detached async codemode job");
		expect(text).toContain("blocked by policy hook");

		// Verify list RPC shows zero active jobs after completion.
		const listed = await rpcCall<{ success: boolean; data: { active: unknown[] } }>(
			events,
			CODEMODE_RPC_LIST_CHANNEL,
			{},
		);
		expect(listed.success).toBe(true);
		expect(listed.data.active).toHaveLength(0);
	});

	it("delivers one cancellation per job after an operator stops all jobs via RPC (#725)", async () => {
		const bothStarted = Promise.withResolvers<void>();
		const gate = new Promise<string>(() => {});
		let started = 0;
		const { harness, events } = await setup({
			settings: { codemode: { async: true } },
			delayToolGate: () => {
				if (++started === 2) bothStarted.resolve();
				return gate;
			},
		});
		harness.setResponses([
			fauxAssistantMessage(
				["first", "second"].map((tag) =>
					fauxToolCall("codemode", {
						code: `// @options: {"async": true}\nreturn await tools.slow_work({ tag: "${tag}" });`,
					}),
				),
			),
			fauxAssistantMessage("started both jobs"),
		]);
		await harness.session.prompt("start both jobs");
		await bothStarted.promise;
		const jobIds = harness.session.messages
			.filter((msg) => msg.role === "toolResult" && msg.toolName === "codemode")
			.map((msg) => extractJobId(getMessageText(msg)));
		expect(new Set(jobIds).size).toBe(2);
		harness.setResponses([fauxAssistantMessage("noted"), fauxAssistantMessage("noted")]);

		expect(await rpcCall(events, CODEMODE_RPC_STOP_CHANNEL, { id: "all" })).toEqual({
			success: true,
			data: { cancelled: 2 },
		});
		await vi.waitFor(() => {
			const cancellations = harness.session.messages.filter(
				(msg) => msg.role === "custom" && msg.customType === CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
			);
			expect(cancellations).toHaveLength(2);
			for (const id of jobIds) {
				expect(cancellations.filter((msg) => getMessageText(msg).includes(`job ${id} cancelled`))).toHaveLength(1);
			}
			expect(harness.session.isStreaming).toBe(false);
		});
	});

	it.each(["committed", "vetoed", "aborted summary"] as const)(
		"settles detached work after %s tree navigation (#725)",
		async (navigation) => {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<string>();
			let veto = false;
			const { harness, events } = await setup({
				settings: { codemode: { async: true } },
				delayToolGate: () => {
					entered.resolve();
					return gate.promise;
				},
				extraExtensions: [
					(pi) => {
						pi.on("session_before_tree", () => (veto ? { cancel: true } : undefined));
					},
				],
			});
			harness.setResponses([fauxAssistantMessage("root")]);
			await harness.session.prompt("common ancestor");
			const root = harness.sessionManager.getLeafId()!;
			harness.setResponses([fauxAssistantMessage("destination")]);
			await harness.session.prompt("make a separate destination branch");
			const destination = harness.sessionManager.getLeafId()!;
			await harness.session.navigateTree(root);

			harness.setResponses([
				fauxAssistantMessage([
					fauxToolCall("codemode", {
						code:
							'// @options: {"async": true}\n' +
							'await tools.slow_work({ tag: "old branch" });\n' +
							'store("old-branch-key", "should never be written");',
					}),
				]),
				fauxAssistantMessage("started"),
			]);
			await harness.session.prompt("start work on the origin branch");
			await entered.promise;
			const jobId = extractJobId(getMessageText(getToolResult(harness, "codemode")));

			const origin = harness.sessionManager.getLeafId();
			const wake = vi.fn(() => fauxAssistantMessage("detached result received"));
			const abortSummary = vi.fn(() => {
				harness.session.abortBranchSummary();
				return fauxAssistantMessage("aborted branch summary", { stopReason: "aborted" });
			});
			const committed = navigation === "committed";
			const summarize = navigation === "aborted summary";
			veto = navigation === "vetoed";
			harness.setResponses(summarize ? [abortSummary, wake] : [wake]);
			const result = await harness.session.navigateTree(destination, { summarize });
			expect(result.cancelled).toBe(!committed);
			if (summarize) {
				expect(abortSummary).toHaveBeenCalledOnce();
				expect(result.aborted).toBe(true);
			}
			expect(harness.sessionManager.getLeafId()).toBe(committed ? destination : origin);
			gate.resolve("late result");
			await vi.waitFor(async () => {
				const listed = await rpcCall<{ data: { active: unknown[]; recent: { id: string; state: string }[] } }>(
					events,
					CODEMODE_RPC_LIST_CHANNEL,
					{},
				);
				expect(listed.data.active).toHaveLength(0);
				expect(listed.data.recent[0]).toMatchObject({ id: jobId });
			});
			await harness.session.waitForIdle();
			const branch = harness.sessionManager.getBranch();
			const writes = branch.filter(
				(entry) => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
			);
			const notices = branch.filter(
				(entry) => entry.type === "custom_message" && entry.customType === CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
			);
			if (committed) {
				expect(writes).toEqual([]);
				expect(notices).toEqual([]);
				expect(wake).not.toHaveBeenCalled();
				expect(harness.sessionManager.getLeafId()).toBe(destination);
			} else {
				expect(branch.some((entry) => entry.id === origin)).toBe(true);
				expect(writes).toMatchObject([{ data: { set: { "old-branch-key": "should never be written" } } }]);
				expect(notices).toMatchObject([{ details: { jobId, state: "completed" } }]);
				expect(wake).toHaveBeenCalledOnce();
			}
		},
	);

	it("keeps a detached job on its branch through compaction and delivers its result once", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<string>();
		const { harness } = await setup({
			settings: { codemode: { async: true }, compaction: { keepRecentTokens: 1 } },
			delayToolGate: () => {
				entered.resolve();
				return gate.promise;
			},
			extraExtensions: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "compacted on the same branch",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("old history")]);
		await harness.session.prompt("first turn");
		harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("codemode", {
					code:
						'// @options: {"async": true}\n' +
						'await tools.slow_work({ tag: "compaction" });\n' +
						'store("kept-key", 7);',
				}),
			]),
			fauxAssistantMessage("started"),
		]);
		await harness.session.prompt("start background work");
		await entered.promise;
		const jobId = extractJobId(getMessageText(getToolResult(harness, "codemode")));
		await expect(harness.session.compact()).resolves.toMatchObject({ summary: "compacted on the same branch" });

		const wake = vi.fn(() => fauxAssistantMessage("saw the result after compaction"));
		harness.setResponses([wake]);
		gate.resolve("finished after compaction");
		await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
		await harness.session.waitForIdle();
		const branch = harness.sessionManager.getBranch();
		expect(
			branch.filter((entry) => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE),
		).toMatchObject([{ data: { set: { "kept-key": 7 } } }]);
		expect(
			branch.filter(
				(entry) => entry.type === "custom_message" && entry.customType === CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
			),
		).toMatchObject([{ details: { jobId, state: "completed" } }]);
	});

	it("does not deliver a job that settles after shutdown begins (#725)", async () => {
		const deliverCompletion = vi.fn();
		const manager = new CodemodeAsyncJobManager({ deliverCompletion });
		const started = manager.startJob({ toolCallId: "old-session", timeoutMs: 30_000, maxConcurrent: 1 });
		if (!started.ok) throw new Error(started.error);

		const shutdown = manager.shutdown("Session ended");
		expect(started.job.controller.signal.aborted).toBe(true);
		await manager.finishDetached({ job: started.job, state: "completed", outputText: "late result" });
		await shutdown;

		expect(manager.activeCount).toBe(0);
		expect(deliverCompletion).not.toHaveBeenCalled();
	});

	it("env kill-switch PI_EXPERIMENTAL_ASYNC_CODEMODE=0 overrides settings", () => {
		vi.stubEnv(ASYNC_CODEMODE_ENV, "0");
		const cfg = resolveCodemodeAsyncConfig({ async: true }, true);
		expect(cfg.enabled).toBe(false);
	});

	it("defaults maxConcurrent to 4 with hard cap 16 and auto-sizes QuickJS workers while honoring PI_CODEMODE_MAX_WORKERS", async () => {
		expect(DEFAULT_ASYNC_MAX_CONCURRENT).toBe(4);
		expect(HARD_ASYNC_MAX_CONCURRENT).toBe(16);
		expect(resolveCodemodeAsyncConfig(undefined, undefined, "").maxConcurrent).toBe(4);
		expect(resolveCodemodeAsyncConfig({ asyncMaxConcurrent: 99 }, undefined, "").maxConcurrent).toBe(16);
		expect(maxCodemodeWorkers()).toBe(2);

		const { harness, events } = await setup();
		expect(maxCodemodeWorkers()).toBe(2);

		await rpcCall(events, CODEMODE_ASYNC_CONTROL_CHANNEL, { action: "on" });
		expect(maxCodemodeWorkers()).toBe(6);

		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "3");
		expect(maxCodemodeWorkers()).toBe(3);
		vi.unstubAllEnvs();
		expect(maxCodemodeWorkers()).toBe(6);

		await rpcCall(events, CODEMODE_ASYNC_CONTROL_CHANNEL, { action: "off" });
		expect(maxCodemodeWorkers()).toBe(2);
		await rpcCall(events, CODEMODE_ASYNC_CONTROL_CHANNEL, { action: "on" });
		harness.session.dispose();
		expect(maxCodemodeWorkers()).toBe(2);
	});
});
