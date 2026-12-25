import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getEffortThinkingLevelMap } from "../catalog/reasoning.ts";
import { stream as streamCodex, streamSimple as streamSimpleCodex } from "../src/api/openai-codex-responses.ts";
import { stream as streamResponses, streamSimple as streamSimpleResponses } from "../src/api/openai-responses.ts";
import { resolvePersistentOptions } from "../src/api/openai-responses-shared.ts";
import { clampReasoning, thinkingBudgetForLevel } from "../src/api/simple-options.ts";
import { isCacheWarmingReplayable } from "../src/cache-warming.ts";
import { clampThinkingLevel, getSupportedThinkingLevels, normalizeContext } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-6.3-astra",
	name: "Astra",
	api: "openai-responses",
	provider: "test",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	thinkingLevelMap: { xhigh: "xhigh", max: "max", persistent: "persistent" },
	compat: { supportsMidConvoEffort: true },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 4096,
};
const codex: Model<"openai-codex-responses"> = {
	...model,
	api: "openai-codex-responses",
	compat: { supportsMidConvoEffort: true, sendChatgptAccountId: false, supportsWebSocketTransport: false },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Reply OK", timestamp: 1 }] });

describe("persistent thinking", () => {
	it("sets a 24-hour timeout for direct Responses calls and respects an explicit timeout", () => {
		const options = { reasoningEffort: "persistent" as const, maxRetries: 2 };
		expect(resolvePersistentOptions(model, options)).toMatchObject({ timeoutMs: 86_400_000, maxRetries: 0 });
		expect(resolvePersistentOptions(model, { ...options, timeoutMs: 500 })).toMatchObject({
			timeoutMs: 500,
			maxRetries: 0,
		});
		expect(resolvePersistentOptions({ ...model, thinkingLevelMap: { max: "max" } }, options)).toEqual({
			reasoningEffort: "max",
			maxRetries: 2,
		});
	});

	it("never replays a persistent request for automatic cache warming", () => {
		expect(isCacheWarmingReplayable(model, { reasoning: "persistent" })).toBe(false);
	});

	it("requires a declaration on a reasoning model with a compatible API", () => {
		expect(getSupportedThinkingLevels(model)).toContain("persistent");
		expect(getSupportedThinkingLevels({ ...model, reasoning: false })).toEqual(["off"]);
		expect(getSupportedThinkingLevels({ ...model, thinkingLevelMap: {} })).not.toContain("persistent");
		expect(getSupportedThinkingLevels({ ...model, thinkingLevelMap: { persistent: null } })).not.toContain(
			"persistent",
		);
		expect(getSupportedThinkingLevels({ ...model, api: "openai-completions", compat: undefined })).not.toContain(
			"persistent",
		);
		expect(getEffortThinkingLevelMap([{ type: "effort", values: ["low", "persistent"] }])).toMatchObject({
			persistent: "persistent",
		});
	});

	it("never promotes an ordinary level to persistent, even across gaps", () => {
		const sparse: Model<"openai-responses"> = {
			...model,
			thinkingLevelMap: { high: null, persistent: "persistent" },
		};
		expect(clampThinkingLevel(sparse, "max")).toBe("medium");
		expect(clampThinkingLevel(sparse, "high")).toBe("medium");
		expect(clampThinkingLevel(sparse, "persistent")).toBe("persistent");
	});

	it("does not let an alias silently request persistent effort", async () => {
		const aliased = { ...model, compat: {}, thinkingLevelMap: { off: "persistent", medium: "persistent" } };
		expect(getSupportedThinkingLevels(aliased)).not.toContain("medium");
		const payloads: unknown[] = [];
		for (const reasoningEffort of [undefined, "medium"] as const) {
			await streamResponses(aliased, context, {
				apiKey: "test",
				reasoningEffort,
				onPayload: (body) => {
					payloads.push(body);
					throw new Error("captured");
				},
			}).result();
		}
		expect(payloads).toMatchObject([{ reasoning: { effort: "none" } }, { reasoning: { effort: "medium" } }]);
	});

	it("falls back within the model and numeric budget limits", () => {
		expect(clampThinkingLevel({ ...model, thinkingLevelMap: { max: "max" } }, "persistent")).toBe("max");
		expect(clampThinkingLevel({ ...model, thinkingLevelMap: { xhigh: "xhigh" } }, "persistent")).toBe("xhigh");
		expect(clampThinkingLevel({ ...model, thinkingLevelMap: {} }, "persistent")).toBe("high");
		expect(clampReasoning("persistent")).toBe("max");
		expect(thinkingBudgetForLevel("persistent", { high: 1234 })).toBe(1234);
	});

	it.each([
		{ failure: "connect", sends: 0, requests: 1, stopReason: "stop" },
		{ failure: "disconnect after send", sends: 1, requests: 0, stopReason: "error" },
		{ failure: "error after creation", sends: 1, requests: 0, stopReason: "error" },
		{ failure: "previous_response_not_found", sends: 2, requests: 0, stopReason: "stop" },
		{ failure: "websocket_connection_limit_reached", sends: 2, requests: 0, stopReason: "stop" },
	])("recovers only unsubmitted or explicitly rejected Codex work on $failure", async (scenario) => {
		const completion = { type: "response.completed", response: { id: "resp_1", status: "completed" } };
		const sent: unknown[] = [];
		class Socket extends EventTarget {
			constructor() {
				super();
				queueMicrotask(() => this.dispatchEvent(new Event(scenario.failure === "connect" ? "error" : "open")));
			}

			send(data: string): void {
				sent.push(JSON.parse(data));
				queueMicrotask(() => {
					if (scenario.failure === "disconnect after send") {
						this.dispatchEvent(new Event("close"));
						return;
					}
					const emit = (event: unknown): void => {
						this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
					};
					if (sent.length > 1) {
						emit(completion);
						return;
					}
					if (scenario.failure === "error after creation") {
						emit({ type: "response.created", response: { id: "resp_1", status: "in_progress" } });
						emit({ type: "error", error: { code: "previous_response_not_found" } });
						return;
					}
					if (scenario.failure === "previous_response_not_found") emit({ type: "codex.rate_limits" });
					emit({ type: "error", error: { code: scenario.failure } });
				});
			}

			close(): void {}
		}
		vi.stubGlobal("WebSocket", Socket);
		onTestFinished(() => {
			vi.unstubAllGlobals();
		});
		const fetch = vi.fn(async () => new Response(`data: ${JSON.stringify(completion)}\n\n`));
		const result = await streamCodex({ ...codex, compat: { sendChatgptAccountId: false } }, context, {
			apiKey: "test",
			reasoningEffort: "persistent",
			transport: "auto",
			fetch,
		}).result();
		expect(result.stopReason).toBe(scenario.stopReason);
		expect(sent).toHaveLength(scenario.sends);
		expect(fetch).toHaveBeenCalledTimes(scenario.requests);
		for (const body of sent) expect(body).toMatchObject({ reasoning: { effort: "persistent" } });
	});

	it.each(["Responses", "Codex"] as const)("sends top-level persistent effort on %s", async (api) => {
		let payload: unknown;
		const options = {
			apiKey: "test",
			reasoning: "persistent" as const,
			onPayload: (body: unknown) => {
				payload = body;
				throw new Error("captured");
			},
		};
		const result = await (api === "Codex"
			? streamSimpleCodex(codex, context, options)
			: streamSimpleResponses(model, context, options)
		).result();
		expect(result.providerThinkingLevel).toBeUndefined();
		expect(payload).toMatchObject({ reasoning: { effort: "persistent", summary: "auto" } });
		expect(JSON.stringify(payload)).not.toContain("configuration_update");
	});

	it.each(["Responses", "Codex"] as const)("keeps %s summaries and clamps direct API calls", async (api) => {
		const payloads: unknown[] = [];
		const options = {
			apiKey: "test",
			reasoningEffort: "persistent" as const,
			reasoningSummary: "concise" as const,
			onPayload: (body: unknown) => {
				payloads.push(body);
				throw new Error("captured");
			},
		};
		for (const thinkingLevelMap of [model.thinkingLevelMap, { max: "max" }]) {
			await (api === "Codex"
				? streamCodex({ ...codex, compat: { sendChatgptAccountId: false }, thinkingLevelMap }, context, options)
				: streamResponses({ ...model, compat: {}, thinkingLevelMap }, context, options)
			).result();
		}
		expect(payloads).toMatchObject([
			{ reasoning: { effort: "persistent", summary: "concise" } },
			{ reasoning: { effort: "max", summary: "concise" } },
		]);
	});
});
