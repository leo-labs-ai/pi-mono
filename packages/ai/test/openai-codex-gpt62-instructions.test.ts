import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	instructionsTrailInput,
	resetOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import type { Context, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.restoreAllMocks();
});

function mockToken(accountId = "acc_test"): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toString("base64");
	return `aaa.${payload}.bbb`;
}

function decodeBody(body: RequestInit["body"] | undefined): Record<string, unknown> {
	if (typeof body === "string") return JSON.parse(body) as Record<string, unknown>;
	if (body instanceof Uint8Array)
		return JSON.parse(Buffer.from(zstdDecompressSync(body)).toString("utf8")) as Record<string, unknown>;
	throw new Error("unexpected request body type");
}

function sseCompleted(): Response {
	const payload = [
		`data: ${JSON.stringify({
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok" }],
			},
		})}`,
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 } },
			},
		})}`,
		"",
	].join("\n\n");
	return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function makeModel(id: string): Model<"openai-codex-responses"> {
	return {
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text"],
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 16384,
	};
}

describe("GPT-6.2+ Codex Responses instructions placement", () => {
	it("detects GPT-6.2+ version boundary", () => {
		for (const id of ["gpt-6.2-astra", "clawrouter/gpt-6.2-astra-200k", "gpt-6.2-sol", "gpt-6.3-sol", "gpt-7-luna"]) {
			expect(instructionsTrailInput(id), id).toBe(true);
		}
		for (const id of [
			"gpt-5.4",
			"gpt-6-astra",
			"gpt-6-astra-200k",
			"gpt-6.1-sol",
			"claude-opus-5-5",
			"gpt-daybreak-blue-latest",
		]) {
			expect(instructionsTrailInput(id), id).toBe(false);
		}
	});

	it("sends system prompt as leading developer input item and omits top-level instructions for GPT-6.2+", async () => {
		let captured: Record<string, unknown> | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init?: RequestInit) => {
				captured = decodeBody(init?.body);
				return sseCompleted();
			}),
		);

		const context: Context = {
			systemPrompt: "System instructions for cache test.",
			messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
		};
		const s = streamOpenAICodexResponses(makeModel("gpt-6.2-astra-200k"), normalizeContext(context), {
			apiKey: mockToken(),
			transport: "sse",
			sessionId: "sess-gpt62",
		});
		await s.result();

		expect(captured).toBeDefined();
		expect("instructions" in captured!).toBe(false);
		const input = captured!.input as Array<Record<string, unknown>>;
		expect(input[0]).toEqual({
			type: "message",
			role: "developer",
			content: [{ type: "input_text", text: "System instructions for cache test." }],
		});
		expect(input[1]?.role).toBe("user");
	});

	it("keeps top-level instructions for pre-6.2 Codex models", async () => {
		let captured: Record<string, unknown> | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init?: RequestInit) => {
				captured = decodeBody(init?.body);
				return sseCompleted();
			}),
		);

		const context: Context = {
			systemPrompt: "Legacy system prompt.",
			messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
		};
		const s = streamOpenAICodexResponses(makeModel("gpt-6.1-sol"), normalizeContext(context), {
			apiKey: mockToken(),
			transport: "sse",
			sessionId: "sess-gpt61",
		});
		await s.result();

		expect(captured?.instructions).toBe("Legacy system prompt.");
		const input = captured!.input as Array<Record<string, unknown>>;
		expect(input[0]?.role).toBe("user");
	});
});
