import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	InMemoryCredentialStore,
	type Model,
	type SimpleStreamOptions,
} from "@leo-labs-ai/pi-ai";
import { getBuiltinModel } from "@leo-labs-ai/pi-ai/providers/all";
import { Container } from "@leo-labs-ai/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { type CacheMiss, collectCacheMisses, detectCacheMiss } from "../src/core/cache-stats.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const addCacheMissNotice = Reflect.get(InteractiveMode.prototype, "addCacheMissNotice") as (
	this: { chatContainer: Container },
	miss: CacheMiss,
) => void;

async function request(model: Model<Api>, retention?: string, options?: SimpleStreamOptions) {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(model.provider, async () => ({
		type: "api_key",
		key: "faux",
		env: retention ? { PI_CACHE_RETENTION: retention } : undefined,
	}));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({ provider: model.provider });
	faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("next")]);
	// Exercise the provider's real auth resolution with an offline response.
	modelRuntime.registerNativeProvider({
		...modelRuntime.getProvider(model.provider)!,
		streamSimple: faux.provider.streamSimple,
	});
	const message = await modelRuntime.completeSimple(model, { messages: [] }, options);
	expect(message.stopReason).toBe("stop");
	return { modelRuntime, message };
}

function renderNotice(
	{
		modelRuntime,
		message,
		next = structuredClone(message),
	}: Awaited<ReturnType<typeof request>> & { next?: AssistantMessage },
	idleMinutes: number,
	modelChanged = false,
): string {
	initTheme("dark");
	const chatContainer = new Container();
	message.usage = { ...message.usage, cacheWrite: 40_000 };
	next.timestamp = message.timestamp + idleMinutes * 60_000;
	if (modelChanged) next.model = "other-model";
	next.usage = {
		...next.usage,
		cacheRead: 10_000,
		cacheWrite: 30_000,
		cost: { ...next.usage.cost, cacheRead: 0, cacheWrite: 0.23 },
	};
	const previous = { type: "message" as const, id: "first", parentId: null, timestamp: "", message };
	const current = { ...previous, id: "second", message: next };
	const miss = detectCacheMiss([previous], next, modelRuntime);
	expect(miss).toBeDefined();
	expect(collectCacheMisses([previous, current], modelRuntime).get(next)).toEqual(miss);
	addCacheMissNotice.call({ chatContainer }, miss!);
	return stripAnsi(chatContainer.render(120).join("\n")).trim();
}

// Regression for #735. A gap alone cannot tell us why a request missed the cache.
describe("cache miss notices", () => {
	const openai = getBuiltinModel("openai", "gpt-5");
	const anthropic = { ...getBuiltinModel("anthropic", "claude-opus-4-6"), promptCache: { short: 300, long: 3600 } };

	test("reports only elapsed time and estimated cost for an unknown lifetime", async () => {
		const response = await request({ ...openai, promptCache: undefined });
		expect(renderNotice(response, 12)).toBe(
			"Cache miss (12m since last request): 30k uncached tokens (est. $0.23 extra)",
		);
	});

	test("uses the model's own lifetime on a non-Anthropic provider", async () => {
		vi.stubEnv("PI_CACHE_RETENTION", "short");
		const response = await request({ ...openai, promptCache: { short: 900 } });
		expect(renderNotice(response, 12)).toMatch(/^Cache miss:/);
		expect(renderNotice(response, 15)).toContain("Cache miss after 15m idle");
		const brief = await request({ ...openai, promptCache: { short: 30 } });
		expect(renderNotice(brief, 0.5)).toContain("Cache miss after 30s idle");
	});

	test("uses five minutes only for the declared short Anthropic tier", async () => {
		vi.stubEnv("PI_CACHE_RETENTION", "short");
		const response = await request(anthropic);
		vi.stubEnv("PI_CACHE_RETENTION", "long");
		expect(renderNotice(response, 5)).toContain("Cache miss after 5m idle");
		expect(renderNotice(await request(anthropic), 12)).toMatch(/^Cache miss:/);
		const unknown = await request({ ...anthropic, promptCache: { short: 300 } });
		expect(renderNotice(unknown, 12)).toContain("12m since last request");
	});

	test("uses stored provider retention ahead of process retention", async () => {
		vi.stubEnv("PI_CACHE_RETENTION", "short");
		const response = await request(anthropic, "long");
		expect(renderNotice(response, 12)).toMatch(/^Cache miss:/);
		expect(renderNotice(response, 60)).toContain("Cache miss after 60m idle");
		const explicit = await request(anthropic, "long", { cacheRetention: "short" });
		expect(renderNotice(explicit, 5)).toContain("Cache miss after 5m idle");
	});

	test("uses the previous request's lifetime when retention changes", async () => {
		const long = await request(anthropic, "long");
		const shortNext = await long.modelRuntime.completeSimple(
			anthropic,
			{ messages: [] },
			{ cacheRetention: "short" },
		);
		expect(renderNotice({ ...long, next: shortNext }, 12)).toMatch(/^Cache miss:/);
		const short = await request(anthropic, "short");
		const longNext = await short.modelRuntime.completeSimple(anthropic, { messages: [] }, { cacheRetention: "long" });
		expect(renderNotice({ ...short, next: longNext }, 12)).toContain("Cache miss after 12m idle");
	});

	test("records the lifetime when an extension streams events without result()", async () => {
		const modelRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider({
			...modelRuntime.getProvider(anthropic.provider)!,
			streamSimple() {
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("ok") });
				// JavaScript extensions can return an async iterable with no result method.
				return Object.defineProperty(stream, "result", { value: undefined });
			},
		});
		const message = await modelRuntime.completeSimple(
			anthropic,
			{ messages: [] },
			{
				apiKey: "faux",
				cacheRetention: "short",
			},
		);
		expect(message.stopReason).toBe("stop");
		expect(renderNotice({ modelRuntime, message }, 5)).toContain("Cache miss after 5m idle");
	});

	test("does not infer a restored message's tier from current settings", async () => {
		vi.stubEnv("PI_CACHE_RETENTION", "short");
		const { modelRuntime, message } = await request(anthropic);
		expect(renderNotice({ modelRuntime, message: structuredClone(message) }, 12)).toContain("12m since last request");
	});

	test("keeps model switches ahead of idle time", async () => {
		expect(renderNotice(await request(anthropic), 65, true)).toContain("Cache miss after model switch");
	});
});
