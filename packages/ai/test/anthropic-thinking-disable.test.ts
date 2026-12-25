import { describe, expect, it } from "vitest";
import { getModel, streamSimple } from "../src/compat.ts";
import type { Context, Model, SimpleStreamOptions } from "../src/types.ts";

interface AnthropicThinkingPayload {
	messages: Array<{ role: string; output_config?: { effort?: string } }>;
	thinking?: { type: string; budget_tokens?: number; display?: string };
	output_config?: { effort?: string };
	temperature?: number;
}

class PayloadCaptured extends Error {
	constructor() {
		super("payload captured");
		this.name = "PayloadCaptured";
	}
}

function makePayloadCaptureContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

async function capturePayload(
	model: Model<"anthropic-messages">,
	options?: SimpleStreamOptions,
): Promise<AnthropicThinkingPayload> {
	let capturedPayload: AnthropicThinkingPayload | undefined;
	const payloadCaptureModel: Model<"anthropic-messages"> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const s = streamSimple(payloadCaptureModel, makePayloadCaptureContext(), {
		...options,
		apiKey: "fake-key",
		onPayload: (payload) => {
			capturedPayload = payload as AnthropicThinkingPayload;
			throw new PayloadCaptured();
		},
	});

	await s.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

interface RunResult {
	thinkingEventCount: number;
	thinkingCharCount: number;
	text: string;
	contentTypes: string[];
}

function makeE2EContext(): Context {
	return {
		systemPrompt: "You are a precise assistant. Follow the requested output format exactly.",
		messages: [
			{
				role: "user",
				content:
					"Before replying, carefully solve 36863 * 5279 internally. Then reply with the word pong repeated exactly 40 times, separated by single spaces. Do not add any other text.",
				timestamp: Date.now(),
			},
		],
	};
}

function countPongs(text: string): number {
	return text.match(/\bpong\b/gi)?.length ?? 0;
}

async function runWithoutReasoning(model: Model<"anthropic-messages">): Promise<RunResult> {
	const s = streamSimple(model, makeE2EContext(), {
		temperature: 0,
		maxTokens: 160,
	});

	let thinkingEventCount = 0;
	let thinkingCharCount = 0;

	for await (const event of s) {
		if (event.type === "thinking_start" || event.type === "thinking_end") {
			thinkingEventCount += 1;
		}
		if (event.type === "thinking_delta") {
			thinkingEventCount += 1;
			thinkingCharCount += event.delta.length;
		}
	}

	const response = await s.result();
	expect(response.stopReason, response.errorMessage).toBe("stop");

	const text = response.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("")
		.trim();

	return {
		thinkingEventCount,
		thinkingCharCount,
		text,
		contentTypes: response.content.map((block) => block.type),
	};
}

describe("Anthropic thinking disable payload", () => {
	it("sends thinking.type=disabled for budget-based reasoning models when thinking is off", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-sonnet-4-5"));

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("sends thinking.type=disabled for adaptive reasoning models when thinking is off", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-opus-4-6"));

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("sends thinking.type=disabled for Claude Opus 4.8 when thinking is off", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-opus-4-8"));

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("omits thinking.type=disabled for Claude Fable 5 when thinking is off", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-fable-5"));

		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toBeUndefined();
	});

	// leo-labs-ai/my-pi#2148: compaction calls streamSimple without a reasoning level.
	it.each([
		["clawrouter", "claude-sonnet-5-5-200k", undefined],
		["clawrouter", "claude-sonnet-5-5-200k", { off: null }],
		["clawrouter", "claude-sonnet-5-5", { off: null }],
		["anthropic", "claude-sonnet-5-5", { off: null }],
	] as const)("uses between_tools for %s/%s without reasoning (map %j)", async (provider, id, thinkingLevelMap) => {
		const payload = await capturePayload({
			...getModel("anthropic", "claude-sonnet-5-5"),
			provider,
			id,
			thinkingLevelMap,
		});

		expect(payload.thinking).toEqual({ type: "between_tools" });
		expect(payload.output_config).toBeUndefined();
		expect(payload.messages.some((message) => message.output_config !== undefined)).toBe(false);
	});

	it("never turns thinking off for Claude 5.6 on any provider", async () => {
		const models = [
			getModel("cloudflare-ai-gateway", "claude-opus-5-6"),
			getModel("cloudflare-ai-gateway", "claude-sonnet-5-6"),
			getModel("vercel-ai-gateway", "anthropic/claude-opus-5.6"),
			getModel("vercel-ai-gateway", "anthropic/claude-sonnet-5.6"),
			getModel("github-copilot", "claude-sonnet-5.6"),
		];
		for (const model of models) {
			expect(model.thinkingLevelMap?.off, `${model.provider}/${model.id}`).toBeNull();
			const payload = await capturePayload(model);
			expect(["disabled", "between_tools"]).not.toContain(payload.thinking?.type);
		}
	});

	it("uses between_tools without temperature on the Cloudflare Anthropic passthrough", async () => {
		const payload = await capturePayload(getModel("cloudflare-ai-gateway", "claude-sonnet-5-5"), { temperature: 0 });
		expect(payload.thinking).toEqual({ type: "between_tools" });
		expect(payload.temperature).toBeUndefined();
	});

	it("preserves adaptive thinking for Sonnet 5.5 when reasoning is enabled", async () => {
		const payload = await capturePayload(
			{ ...getModel("anthropic", "claude-sonnet-5-5"), provider: "clawrouter", id: "claude-sonnet-5-5-200k" },
			{ reasoning: "high" },
		);

		expect(payload.thinking).toMatchObject({
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
	});

	it("keeps Haiku 5.5 on disabled thinking", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-haiku-5-5"));
		expect(payload.thinking).toEqual({ type: "disabled" });
	});

	it("preserves ClawCredits managed thinking when off is unsupported", async () => {
		const payload = await capturePayload({ ...getModel("anthropic", "claude-sonnet-5-5"), provider: "clawcredits" });
		expect(payload.thinking).toMatchObject({
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
	});

	it("uses adaptive thinking for Claude Opus 4.8 when reasoning is enabled", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-opus-4-8"), { reasoning: "high" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("uses adaptive thinking for Claude Sonnet 5 when reasoning is enabled", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-sonnet-5"), { reasoning: "high" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("maps xhigh reasoning to effort=xhigh for Claude Opus 4.8", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-opus-4-8"), { reasoning: "xhigh" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "xhigh" });
	});
});

describe.skipIf(!process.env.ANTHROPIC_API_KEY)("Anthropic thinking disable E2E", () => {
	it("disables thinking for Claude reasoning models", { retry: 2, timeout: 30000 }, async () => {
		const result = await runWithoutReasoning(getModel("anthropic", "claude-sonnet-4-5"));

		expect(result.thinkingEventCount).toBe(0);
		expect(result.thinkingCharCount).toBe(0);
		expect(result.contentTypes).not.toContain("thinking");
		expect(countPongs(result.text)).toBeGreaterThanOrEqual(35);
	});
});
