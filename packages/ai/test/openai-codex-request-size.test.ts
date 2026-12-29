import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { stream } from "../src/api/openai-codex-responses.ts";
import type { Context, Model } from "../src/types.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const limit = 8 * 1024 * 1024;
const model: Model<"openai-codex-responses"> = {
	id: "gpt-5.5",
	name: "GPT-5.5",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	compat: { sendChatgptAccountId: false, supportsZstdRequestCompression: false },
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400_000,
	maxTokens: 128_000,
};
const writeArgs = { path: "note.md", content: "# Note\n" };

function toolHeavyContext(imageLength: number): Context {
	const messages: Context["messages"] = [{ role: "user", content: "Check the preview twice.", timestamp: 0 }];
	for (const id of ["first", "second"]) {
		messages.push(
			{
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [{ type: "toolCall", id, name: "preview", arguments: {} }],
				stopReason: "toolUse",
				timestamp: 0,
			},
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "preview",
				content: [
					{ type: "text", text: `${id} preview` },
					{ type: "image", data: "A".repeat(imageLength), mimeType: "image/png" },
				],
				isError: false,
				timestamp: 0,
			},
		);
	}
	return {
		messages,
		tools: [
			{
				name: "write",
				description: "Write a file",
				parameters: Type.Object({ path: Type.String(), content: Type.String() }),
			},
		],
	};
}

function requestHarness(requestModel = model) {
	const sent: string[] = [];
	const fetch = vi.fn<typeof globalThis.fetch>(async (_, request) => {
		const body = request?.body;
		if (typeof body !== "string") throw new Error("Expected an uncompressed SSE request");
		sent.push(body);
		if (Buffer.byteLength(body) > limit) {
			return Response.json(
				{ code: "request_too_large", message: "JSON request body exceeds the 8 MiB limit" },
				{ status: 413 },
			);
		}
		const item = {
			type: "function_call",
			id: "fc_write",
			call_id: "write_call",
			name: "write",
			arguments: JSON.stringify(writeArgs),
		};
		const events = [
			{ type: "response.output_item.added", item: { ...item, arguments: "" } },
			{ type: "response.output_item.done", item },
			{ type: "response.completed", response: { status: "completed" } },
		];
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
	});
	let preparedBytes = 0;
	return {
		sent,
		fetch,
		get preparedBytes() {
			return preparedBytes;
		},
		request: (context: Context, maxRetries = 0) =>
			stream(requestModel, normalizeContext(context), {
				apiKey: "fixture",
				transport: "sse",
				fetch,
				maxRetries,
				onPayload: (payload) => {
					preparedBytes = Buffer.byteLength(JSON.stringify(payload));
				},
			}).result(),
	};
}

describe("Codex SSE request size", () => {
	// leo-labs-ai/pi-mono#501: a small write depends on sending the previous conversation first.
	it.each([
		{ offset: -1, imageCount: 2 },
		{ offset: 1, imageCount: 1 },
	])(
		"gets the small write with $offset byte relative to the body limit before dispatch",
		async ({ offset, imageCount }) => {
			const harness = requestHarness();
			const context = toolHeavyContext(4_193_000);
			const writePrompt = "Write the note.";
			context.messages.push({ role: "user", content: writePrompt, timestamp: 0 });
			await harness.request(context);
			const padding = limit + offset - harness.preparedBytes;
			context.messages[context.messages.length - 1] = {
				role: "user",
				content: `${writePrompt}${" ".repeat(padding)}`,
				timestamp: 0,
			};
			harness.sent.length = 0;

			const response = await harness.request(context);

			expect(harness.preparedBytes).toBe(limit + offset);
			expect(response.stopReason, response.errorMessage).toBe("toolUse");
			expect(response.content).toContainEqual(
				expect.objectContaining({ type: "toolCall", name: "write", arguments: writeArgs }),
			);
			expect(harness.sent).toHaveLength(1);
			const [sent] = harness.sent;
			expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(limit);
			expect(sent.split("data:image/png;base64,")).toHaveLength(imageCount + 1);
			for (const id of ["first", "second"]) {
				expect(sent.includes(`"type":"function_call_output","call_id":"${id}"`)).toBe(true);
				expect(sent.includes(`${id} preview`)).toBe(true);
			}
			expect(sent.includes("Identical image retained in a later tool result")).toBe(imageCount === 1);
		},
	);

	// leo-labs-ai/pi-mono#501: do not rewrite results from the active tool loop.
	it("keeps both copies of an image when both tool returns are in the active turn", async () => {
		const harness = requestHarness();
		const response = await harness.request(toolHeavyContext(limit / 2));

		expect(response.errorMessage).toMatch(/function_call_output: \d+ bytes/);
		expect(harness.sent[0].split("data:image/png;base64,")).toHaveLength(3);
	});

	// leo-labs-ai/pi-mono#501: the status is final even when the rest of the response fails.
	it.each(["body", "observer"])("keeps the measured 413 when the %s fails", async (failure) => {
		const reply = new Response("8 MiB limit", { status: 413 });
		if (failure === "body") vi.spyOn(reply, "text").mockRejectedValue(new Error("socket closed"));
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(reply);
		const onResponse = vi.fn(() => {
			if (failure === "observer") throw new Error("observer failed");
		});
		const context = normalizeContext({ messages: [{ role: "user", content: "é", timestamp: 0 }] });
		const response = await stream(model, context, {
			apiKey: "fixture",
			transport: "sse",
			fetch,
			maxRetries: 1,
			onResponse,
		}).result();

		expect(fetch, response.errorMessage).toHaveBeenCalledTimes(1);
		expect(onResponse).toHaveBeenCalledTimes(1);
		const bytes = Buffer.byteLength(String(fetch.mock.calls[0][1]?.body));
		expect(response.errorMessage).toContain("Codex SSE API error (413)");
		expect(response.errorMessage).toContain(`JSON request body: ${bytes} bytes`);
		expect(response.errorMessage).toContain(failure === "body" ? "server's size limit" : "8 MiB limit");
		expect(isContextOverflow(response)).toBe(true);
	});

	// leo-labs-ai/pi-mono#501: cancellation takes precedence over a size diagnosis.
	it("keeps cancellation distinct when reading a 413 body", async () => {
		const controller = new AbortController();
		const reply = new Response(null, { status: 413 });
		vi.spyOn(reply, "text").mockImplementation(async () => {
			controller.abort();
			throw controller.signal.reason;
		});
		const response = await stream(model, normalizeContext({ messages: [] }), {
			apiKey: "fixture",
			transport: "sse",
			fetch: async () => reply,
			signal: controller.signal,
		}).result();

		expect(response.stopReason).toBe("aborted");
		expect(response.errorMessage).toBe("Request was aborted");
	});

	// leo-labs-ai/pi-mono#501: hooks may replace the transcript with a custom wire format.
	it("reports nonstandard input as one opaque part on a 413", async () => {
		const input = ["custom item"];
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 413 }));
		const response = await stream(model, normalizeContext({ messages: [] }), {
			apiKey: "fixture",
			transport: "sse",
			fetch,
			maxRetries: 1,
			onPayload: () => ({ input }),
		}).result();

		expect(fetch, response.errorMessage).toHaveBeenCalledTimes(1);
		expect(response.errorMessage).toContain(`input: ${Buffer.byteLength(JSON.stringify(input))} bytes`);
		expect(response.errorMessage).not.toContain("custom item");
		expect(isContextOverflow(response)).toBe(true);
	});

	// leo-labs-ai/pi-mono#501: additional_tools has a developer role but is not a prompt.
	it("reports additional tools separately from developer messages", async () => {
		const harness = requestHarness({
			...model,
			id: "gpt-6.2-sol",
			compat: { ...model.compat, supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
		});
		const response = await harness.request({
			systemPrompt: "Keep it short.",
			messages: [{ role: "user", content: "Go", timestamp: 0 }],
			tools: [{ name: "write", description: "Z".repeat(limit), parameters: Type.Object({}) }],
		});

		const { input } = JSON.parse(harness.sent[0]);
		expect(input[0]).toMatchObject({ type: "message", role: "developer" });
		expect(input[1]).toMatchObject({ type: "additional_tools", role: "developer" });
		expect(response.errorMessage).toContain(`tools: ${Buffer.byteLength(JSON.stringify(input[1]))} bytes`);
		expect(response.errorMessage).toContain(
			`developer message: ${Buffer.byteLength(JSON.stringify(input[0]))} bytes`,
		);
	});

	// leo-labs-ai/pi-mono#501: do not trim user content or retry an unchanged oversized request.
	it("reports the measured UTF-8 size and recovery when user content cannot fit", async () => {
		const harness = requestHarness();
		const text = `user content: ${"é".repeat(limit / 2)}`;
		const response = await harness.request({ messages: [{ role: "user", content: text, timestamp: 0 }] }, 1);

		expect(harness.fetch).toHaveBeenCalledTimes(1);
		expect(response.errorMessage).toContain("Codex SSE API error (413)");
		expect(response.errorMessage).toContain(`8 MiB limit; JSON request body: ${harness.preparedBytes} bytes`);
		expect(response.errorMessage).toMatch(/user message: \d+ bytes/);
		expect(response.errorMessage).toContain("Start a new session with a short recap");
		expect(response.errorMessage).not.toContain("user content:");
		expect(isContextOverflow(response)).toBe(true);
		expect(harness.sent[0].includes(text)).toBe(true);
	});
});
