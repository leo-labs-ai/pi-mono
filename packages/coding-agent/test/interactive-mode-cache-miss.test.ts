import type { Api, AssistantMessage, Model } from "@leo-labs-ai/pi-ai";
import { getBuiltinModel } from "@leo-labs-ai/pi-ai/providers/all";
import { Container } from "@leo-labs-ai/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { CacheMiss } from "../src/core/cache-stats.ts";
import type { ModelRuntime } from "../src/core/model-runtime.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const addCacheMissNotice = Reflect.get(InteractiveMode.prototype, "addCacheMissNotice") as (
	this: { chatContainer: Container; session: { modelRuntime: Pick<ModelRuntime, "getModel"> } },
	miss: CacheMiss,
	message: Pick<AssistantMessage, "provider" | "model">,
) => void;

function renderNotice(model: Model<Api>, idleMinutes: number, modelChanged = false): string {
	initTheme("dark");
	const chatContainer = new Container();
	const modelRuntime = {
		getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
	};
	addCacheMissNotice.call(
		{ chatContainer, session: { modelRuntime } },
		{ missedTokens: 30_000, missedCost: 0.23, idleMs: idleMinutes * 60_000, modelChanged },
		{ provider: model.provider, model: model.id },
	);
	return stripAnsi(chatContainer.render(120).join("\n")).trim();
}

// Regression for #735. A gap alone cannot tell us why a request missed the cache.
describe("cache miss notices", () => {
	const openai = getBuiltinModel("openai", "gpt-5");
	const anthropic = { ...getBuiltinModel("anthropic", "claude-opus-4-6"), promptCache: { short: 300, long: 3600 } };

	test("reports only elapsed time and estimated cost for an unknown lifetime", () => {
		expect(renderNotice({ ...openai, promptCache: undefined }, 12)).toBe(
			"Cache miss (12m since last request): 30k uncached tokens (est. $0.23 extra)",
		);
	});

	test("uses the model's own lifetime on a non-Anthropic provider", () => {
		vi.stubEnv("PI_CACHE_RETENTION", "short");
		const model = { ...openai, promptCache: { short: 900 } };
		expect(renderNotice(model, 12)).toMatch(/^Cache miss:/);
		expect(renderNotice(model, 15)).toContain("Cache miss after 15m idle");
		expect(renderNotice({ ...openai, promptCache: { short: 30 } }, 0.5)).toContain("Cache miss after 30s idle");
	});

	test("uses five minutes only for the declared short Anthropic tier", () => {
		vi.stubEnv("PI_CACHE_RETENTION", "short");
		expect(renderNotice(anthropic, 5)).toContain("Cache miss after 5m idle");
		vi.stubEnv("PI_CACHE_RETENTION", "long");
		expect(renderNotice(anthropic, 12)).toMatch(/^Cache miss:/);
		expect(renderNotice({ ...anthropic, promptCache: { short: 300 } }, 12)).toContain("12m since last request");
	});

	test("keeps model switches ahead of idle time", () => {
		expect(renderNotice(anthropic, 65, true)).toContain("Cache miss after model switch");
	});
});
