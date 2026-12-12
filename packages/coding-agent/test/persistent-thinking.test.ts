import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getSupportedThinkingLevels } from "@leo-labs-ai/pi-ai";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { describe, expect, it, onTestFinished } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { configureHttpDispatcher } from "../src/core/http-dispatcher.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

const provider = "clawrouter-personal";
const astra = "gpt-6.3-astra";
const longContext = "gpt-6.3-astra-200k";

async function setup(baseUrl = "https://example.invalid/v1", settings: Settings = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-persistent-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const modelsPath = join(dir, "models.json");
	const models = [astra, longContext, "ordinary"].map((id) => ({
		id,
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
	}));
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				[provider]: { baseUrl, api: "openai-responses", apiKey: "test", models },
				other: {
					baseUrl,
					api: "openai-responses",
					apiKey: "test",
					models,
					modelOverrides: { ordinary: { thinkingLevelMap: { persistent: "persistent" } } },
				},
			},
		}),
	);
	const registry = await createModelRegistry(AuthStorage.inMemory(), modelsPath);
	const runtime = getModelRuntime(registry);
	const model = registry.find(provider, astra)!;
	const settingsManager = SettingsManager.inMemory(settings);
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		model,
		modelRuntime: runtime,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager,
		noTools: "all",
	});
	onTestFinished(() => session.dispose());
	return { model, runtime, session, settingsManager };
}

async function serve(respond: (response: ServerResponse) => void) {
	const bodies: unknown[] = [];
	const server = createServer(async (request, response) => {
		let body = "";
		request.setEncoding("utf8");
		for await (const chunk of request) body += chunk;
		bodies.push(JSON.parse(body));
		respond(response);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a loopback port");
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, bodies };
}

describe("persistent thinking in Pi", () => {
	it("keeps the 24-hour default separate from ordinary timeouts and accepts a disabled idle limit", () => {
		expect(SettingsManager.inMemory({ httpIdleTimeoutMs: 100 }).getPersistentTimeoutMs()).toBe(86_400_000);
		expect(SettingsManager.inMemory({ persistentTimeoutMs: "disabled" }).getPersistentTimeoutMs()).toBe(0);
		expect(SettingsManager.inMemory({ persistentTimeoutMs: 0 }).getPersistentTimeoutMs()).toBe(0);
	});

	it("parses --thinking persistent and honors an explicit per-model setting", async () => {
		expect(parseArgs(["--thinking", "persistent"])).toMatchObject({ thinking: "persistent", diagnostics: [] });
		const { session, settingsManager } = await setup(undefined, {
			modelThinkingLevels: { [`${provider}/${astra}`]: "persistent" },
		});
		expect(session.thinkingLevel).toBe("persistent");
		expect(settingsManager.getDefaultThinkingLevel()).toBeUndefined();
	});

	it("offers persistent only on personal Astra Responses models and skips it when cycling", async () => {
		const { session, runtime } = await setup();
		expect(session.thinkingLevel).toBe("medium");
		for (const id of [astra, longContext]) {
			expect(getSupportedThinkingLevels(runtime.getModel(provider, id)!)).toContain("persistent");
			expect(getSupportedThinkingLevels(runtime.getModel("other", id)!)).not.toContain("persistent");
		}
		expect(getSupportedThinkingLevels(runtime.getModel("other", "ordinary")!)).toContain("persistent");
		expect(session.getAvailableThinkingLevels()).toContain("persistent");
		session.setThinkingLevel("max");
		expect(session.cycleThinkingLevel()).toBe("low");
		session.setThinkingLevel("persistent");
		expect(session.thinkingLevel).toBe("persistent");
		expect(session.cycleThinkingLevel()).toBe("low");
		await session.setModel(runtime.getModel(provider, "ordinary")!);
		session.setThinkingLevel("persistent");
		expect(session.thinkingLevel).toBe("max");
	});

	it("allows the personal catalog declaration to be disabled", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-persistent-disabled-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const modelsPath = join(dir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: "https://example.invalid/v1",
						api: "openai-responses",
						apiKey: "test",
						models: [{ id: astra, reasoning: true, thinkingLevelMap: { persistent: null } }],
					},
				},
			}),
		);
		const registry = await createModelRegistry(AuthStorage.inMemory(), modelsPath);
		expect(getSupportedThinkingLevels(registry.find(provider, astra)!)).not.toContain("persistent");
	});

	it("prevents an automatic route from escalating to persistent", async () => {
		const { runtime, model } = await setup();
		runtime.registerVirtualModel({
			provider: "router",
			id: "auto",
			name: "Auto",
			thinkingLevels: ["medium", "persistent"],
			route: () => ({ model, thinkingLevel: "persistent" }),
		});
		await runtime.refresh({ allowNetwork: false });
		const virtual = runtime.getModel("router", "auto")!;
		expect(getSupportedThinkingLevels(virtual)).toEqual(["medium", "persistent"]);
		for (const thinkingLevel of ["medium", "persistent"] as const) {
			const result = await runtime.resolveModel(virtual, [], { reason: "user", thinkingLevel });
			expect(result.thinkingLevel).toBe(thinkingLevel);
		}
	});

	it("sends persistent to a local Responses server and survives long header and stream gaps", async () => {
		const previous = getGlobalDispatcher();
		const originalFetch = globalThis.fetch;
		configureHttpDispatcher(100);
		const dispatcher = getGlobalDispatcher();
		onTestFinished(async () => {
			setGlobalDispatcher(previous);
			globalThis.fetch = originalFetch;
			await dispatcher.close();
		});
		const { baseUrl, bodies } = await serve(async (response) => {
			await delay(350);
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.write('data: {"type":"response.created","response":{"id":"resp_1"}}\n\n');
			await delay(1500);
			response.end('data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}\n\n');
		});
		const { session } = await setup(baseUrl, {
			httpIdleTimeoutMs: 100,
			retry: { enabled: false, provider: { timeoutMs: 100 } },
			defaultThinkingLevel: "persistent",
		});
		await session.prompt("Reply OK");
		expect(bodies).toMatchObject([{ model: astra, reasoning: { effort: "persistent", summary: "auto" } }]);
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop", thinkingLevel: "persistent" });
		session.setThinkingLevel("medium");
		await session.prompt("Ordinary request");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
		expect(bodies).toHaveLength(2);
	});

	it("honors a shorter persistent timeout without retrying a costly request", async () => {
		const { baseUrl, bodies } = await serve(() => {});
		const { session } = await setup(baseUrl, {
			defaultThinkingLevel: "persistent",
			persistentTimeoutMs: 250,
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 1 } },
		});
		await session.prompt("Reply OK");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "error", thinkingLevel: "persistent" });
		expect(bodies).toHaveLength(1);
	}, 5000);

	it("does not replay a persistent request after a retryable server failure", async () => {
		const { baseUrl, bodies } = await serve((response) => {
			response.writeHead(503, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "Service unavailable" } }));
		});
		const { session } = await setup(baseUrl, {
			defaultThinkingLevel: "persistent",
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 1 } },
		});
		await session.prompt("Reply OK");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "error", thinkingLevel: "persistent" });
		expect(bodies).toHaveLength(1);
	});

	it("lets the user abort during a quiet response without replaying it", async () => {
		const started = Promise.withResolvers<void>();
		const { baseUrl, bodies } = await serve((response) => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.write('data: {"type":"response.created","response":{"id":"resp_1"}}\n\n');
			started.resolve();
		});
		const { session } = await setup(baseUrl, { defaultThinkingLevel: "persistent" });
		const pending = session.prompt("Reply OK");
		await started.promise;
		await session.abort();
		await pending;
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "aborted" });
		expect(bodies).toHaveLength(1);
	}, 5000);
});
