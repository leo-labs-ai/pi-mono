import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@leo-labs-ai/pi-ai";
import { getModel } from "@leo-labs-ai/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createBashTool, createBashToolDefinition, createLocalBashOperations } from "../src/core/tools/bash.ts";
import { filterShellEnv, type ShellEnvironmentPolicy } from "../src/utils/shell.ts";
import { createHarness, getToolResult, type Harness } from "./suite/harness.ts";

describe("filterShellEnv", () => {
	const sampleEnv: NodeJS.ProcessEnv = {
		HOME: "/Users/test",
		PATH: "/usr/bin:/bin",
		TERM: "xterm-256color",
		LANG: "en_US.UTF-8",
		TZ: "UTC",
		PI_SESSION_ID: "sess-123",
		PI_API_KEY: "pi-secret-key",
		OPENAI_API_KEY: "sk-openai",
		MY_SECRET_VALUE: "s3cr3t",
		github_token: "ghp_abc",
		CUSTOM_FLAG: "1",
		APP_ENV: "dev",
	};

	it("returns env unchanged when policy is omitted or empty", () => {
		const omitted = filterShellEnv(sampleEnv);
		expect(omitted).toEqual(sampleEnv);
		expect(omitted).not.toBe(sampleEnv);

		const empty = filterShellEnv(sampleEnv, {});
		expect(empty).toEqual(sampleEnv);
		expect(empty).not.toBe(sampleEnv);
	});

	it("keeps secret-like keys by default when ignoreDefaultExcludes is omitted or true", () => {
		const implicit = filterShellEnv(sampleEnv, { inherit: "all" });
		expect(implicit.OPENAI_API_KEY).toBe("sk-openai");
		expect(implicit.MY_SECRET_VALUE).toBe("s3cr3t");
		expect(implicit.github_token).toBe("ghp_abc");

		const explicitTrue = filterShellEnv(sampleEnv, { ignoreDefaultExcludes: true });
		expect(explicitTrue.OPENAI_API_KEY).toBe("sk-openai");
		expect(explicitTrue.MY_SECRET_VALUE).toBe("s3cr3t");
		expect(explicitTrue.github_token).toBe("ghp_abc");
	});

	it("drops *KEY*, *SECRET*, and *TOKEN* (case-insensitive) when ignoreDefaultExcludes is false", () => {
		const filtered = filterShellEnv(sampleEnv, { ignoreDefaultExcludes: false });
		expect(filtered.OPENAI_API_KEY).toBeUndefined();
		expect(filtered.PI_API_KEY).toBeUndefined();
		expect(filtered.MY_SECRET_VALUE).toBeUndefined();
		expect(filtered.github_token).toBeUndefined();
		expect(filtered.HOME).toBe("/Users/test");
		expect(filtered.PATH).toBe("/usr/bin:/bin");
		expect(filtered.PI_SESSION_ID).toBe("sess-123");
		expect(filtered.CUSTOM_FLAG).toBe("1");
	});

	it('supports inherit: "core" keeping POSIX core variables and PI_*', () => {
		const filtered = filterShellEnv(sampleEnv, { inherit: "core", ignoreDefaultExcludes: false });
		expect(filtered).toEqual({
			HOME: "/Users/test",
			PATH: "/usr/bin:/bin",
			TERM: "xterm-256color",
			LANG: "en_US.UTF-8",
			TZ: "UTC",
			PI_SESSION_ID: "sess-123",
		});
		expect(filtered.PI_API_KEY).toBeUndefined();
		expect(filtered.CUSTOM_FLAG).toBeUndefined();
		expect(filtered.APP_ENV).toBeUndefined();
	});

	it('supports inherit: "none" with explicit set overrides', () => {
		const filtered = filterShellEnv(sampleEnv, {
			inherit: "none",
			set: { ONLY_THIS: "value", API_TOKEN: "explicitly-allowed" },
		});
		expect(filtered).toEqual({
			ONLY_THIS: "value",
			API_TOKEN: "explicitly-allowed",
		});
	});

	it("supports exclude and includeOnly case-insensitive glob patterns (* and ?) and set precedence", () => {
		const filtered = filterShellEnv(sampleEnv, {
			inherit: "all",
			ignoreDefaultExcludes: false,
			exclude: ["custom_*", "t?"],
			includeOnly: ["home", "path", "app_*", "pi_*"],
			set: { CUSTOM_FLAG: "restored", SECRET_OVERRIDE: "forced" },
		});
		expect(filtered).toEqual({
			HOME: "/Users/test",
			PATH: "/usr/bin:/bin",
			APP_ENV: "dev",
			PI_SESSION_ID: "sess-123",
			CUSTOM_FLAG: "restored",
			SECRET_OVERRIDE: "forced",
		});
	});

	it("treats empty includeOnly as unrestricted", () => {
		const filtered = filterShellEnv(sampleEnv, { includeOnly: [] });
		expect(filtered).toEqual(sampleEnv);
	});
});

describe("SettingsManager shellEnvironmentPolicy", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	function createTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-shell-env-settings-"));
		tempDirs.push(dir);
		return dir;
	}

	it("defaults to undefined and persists setShellEnvironmentPolicy to disk", async () => {
		const cwd = createTempDir();
		const agentDir = createTempDir();

		const manager = SettingsManager.create(cwd, agentDir);
		expect(manager.getShellEnvironmentPolicy()).toBeUndefined();

		const policy: ShellEnvironmentPolicy = {
			inherit: "core",
			ignoreDefaultExcludes: false,
			exclude: ["AWS_*"],
			set: { PI_SAFE_MODE: "1" },
		};
		manager.setShellEnvironmentPolicy(policy);
		await manager.flush();

		// Returns a defensive copy
		const readBack = manager.getShellEnvironmentPolicy();
		expect(readBack).toEqual(policy);
		readBack?.exclude?.push("MUTATED");
		expect(manager.getShellEnvironmentPolicy()?.exclude).toEqual(["AWS_*"]);

		// Reload from disk in a fresh SettingsManager
		const reloaded = SettingsManager.create(cwd, agentDir);
		expect(reloaded.getShellEnvironmentPolicy()).toEqual(policy);
	});

	it("merges global and project shellEnvironmentPolicy settings", () => {
		const cwd = createTempDir();
		const agentDir = createTempDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				shellEnvironmentPolicy: {
					inherit: "all",
					ignoreDefaultExcludes: false,
					set: { GLOBAL_VAR: "1" },
				},
			}),
		);
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				shellEnvironmentPolicy: {
					set: { PROJECT_VAR: "2" },
				},
			}),
		);

		const manager = SettingsManager.create(cwd, agentDir);
		expect(manager.getShellEnvironmentPolicy()).toEqual({
			inherit: "all",
			ignoreDefaultExcludes: false,
			set: { GLOBAL_VAR: "1", PROJECT_VAR: "2" },
		});
	});
});

describe.skipIf(process.platform === "win32")("local bash execution with shellEnvironmentPolicy", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.unstubAllEnvs();
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	function createTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-shell-env-bash-"));
		tempDirs.push(dir);
		return dir;
	}

	const probeCommand =
		'printf "KEY=%s|SECRET=%s|TOKEN=%s|SAFE=%s|SET=%s" "$TEST_API_KEY" "$TEST_APP_SECRET" "$TEST_AUTH_TOKEN" "$TEST_SAFE_VAR" "$TEST_INJECTED"';

	// #344: direct callers can supply a working directory without a session manager.
	it("runs in the supplied cwd without inheriting a parent session", async () => {
		vi.stubEnv("PI_SESSION_ID", "parent");
		vi.stubEnv("PI_SESSION_FILE", "/parent.jsonl");
		const bash = createBashToolDefinition(createTempDir());
		const cwd = realpathSync(createTempDir());
		const command = `pwd -P; printf "%s%s" "\${PI_SESSION_ID+set}" "\${PI_SESSION_FILE+set}"`;
		const result = await bash.execute("tc-cwd", { command }, undefined, undefined, { cwd } as ExtensionToolContext);
		expect(result.structuredContent).toMatchObject({ output: `${cwd}\n`, exit_code: 0 });
	});

	it("exposes model and reasoning metadata even without a session manager", async () => {
		const bash = createBashToolDefinition(createTempDir());
		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const ctx = { model, thinkingLevel: "high" } as ExtensionToolContext;
		const command = 'printf "%s/%s:%s" "$PI_PROVIDER" "$PI_MODEL" "$PI_REASONING_LEVEL"';
		const result = await bash.execute("tc-model", { command }, undefined, undefined, ctx);
		expect(result.structuredContent).toMatchObject({ output: `${model.provider}/${model.id}:high` });
	});

	it("reports the command exit code with an empty context", async () => {
		const bash = createBashToolDefinition(createTempDir());
		const ctx = {} as ExtensionToolContext;
		const result = await bash.execute("tc-error", { command: "exit 7" }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toMatchObject({ exit_code: 7 });
	});

	it("preserves environment variables when shellEnvironmentPolicy is unset", async () => {
		vi.stubEnv("TEST_API_KEY", "k1");
		vi.stubEnv("TEST_APP_SECRET", "s1");
		vi.stubEnv("TEST_AUTH_TOKEN", "t1");
		vi.stubEnv("TEST_SAFE_VAR", "ok");

		const bash = createBashTool(createTempDir());
		const result = await bash.execute("tc-default", { command: probeCommand });
		const text = result.content.find((block) => block.type === "text")?.text;
		expect(text).toBe("KEY=k1|SECRET=s1|TOKEN=t1|SAFE=ok|SET=");
	});

	it("drops *KEY*, *SECRET*, and *TOKEN* in real bash execution when configured", async () => {
		vi.stubEnv("TEST_API_KEY", "k1");
		vi.stubEnv("TEST_APP_SECRET", "s1");
		vi.stubEnv("TEST_AUTH_TOKEN", "t1");
		vi.stubEnv("TEST_SAFE_VAR", "ok");

		const bash = createBashTool(createTempDir(), {
			shellEnvironmentPolicy: {
				ignoreDefaultExcludes: false,
				set: { TEST_INJECTED: "injected" },
			},
		});
		const result = await bash.execute("tc-scrubbed", { command: probeCommand });
		const text = result.content.find((block) => block.type === "text")?.text;
		expect(text).toBe("KEY=|SECRET=|TOKEN=|SAFE=ok|SET=injected");
	});

	it("passes scrubbed env to spawnHook so hooks can still make explicit additions", async () => {
		vi.stubEnv("TEST_API_KEY", "k1");
		vi.stubEnv("TEST_SAFE_VAR", "ok");

		let observedKeyInHook: string | undefined = "sentinel";
		const bash = createBashTool(createTempDir(), {
			shellEnvironmentPolicy: { ignoreDefaultExcludes: false },
			spawnHook: (context) => {
				observedKeyInHook = context.env.TEST_API_KEY;
				return {
					...context,
					env: { ...context.env, TEST_INJECTED: "from-hook" },
				};
			},
		});
		const result = await bash.execute("tc-hook", { command: probeCommand });
		expect(observedKeyInHook).toBeUndefined();
		const text = result.content.find((block) => block.type === "text")?.text;
		expect(text).toBe("KEY=|SECRET=|TOKEN=|SAFE=ok|SET=from-hook");
	});

	it("filters env in createLocalBashOperations when called directly", async () => {
		vi.stubEnv("TEST_API_KEY", "k1");
		vi.stubEnv("TEST_APP_SECRET", "s1");
		vi.stubEnv("TEST_AUTH_TOKEN", "t1");
		vi.stubEnv("TEST_SAFE_VAR", "ok");

		const ops = createLocalBashOperations({
			shellEnvironmentPolicy: { ignoreDefaultExcludes: false, set: { TEST_INJECTED: "direct" } },
		});
		let output = "";
		const { exitCode } = await ops.exec(probeCommand, createTempDir(), {
			onData: (chunk) => {
				output += chunk.toString("utf-8");
			},
		});
		expect(exitCode).toBe(0);
		expect(output).toBe("KEY=|SECRET=|TOKEN=|SAFE=ok|SET=direct");
	});

	it("wires settings.shellEnvironmentPolicy through AgentSession bash tool and executeBash()", async () => {
		vi.stubEnv("TEST_API_KEY", "k1");
		vi.stubEnv("TEST_APP_SECRET", "s1");
		vi.stubEnv("TEST_AUTH_TOKEN", "t1");
		vi.stubEnv("TEST_SAFE_VAR", "ok");

		const harnesses: Harness[] = [];
		try {
			const harness = await createHarness({
				settings: {
					shellEnvironmentPolicy: {
						ignoreDefaultExcludes: false,
						set: { TEST_INJECTED: "from-settings" },
					},
				},
				initialActiveToolNames: ["bash"],
			});
			harnesses.push(harness);

			// 1. Model-issued bash tool call
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: probeCommand })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("probe env");
			const bashResult = getToolResult(harness, "bash");
			const toolText = bashResult.content.find((block) => block.type === "text")?.text;
			expect(toolText).toBe("KEY=|SECRET=|TOKEN=|SAFE=ok|SET=from-settings");

			// 2. Direct session.executeBash()
			const userBashResult = await harness.session.executeBash(probeCommand);
			expect(userBashResult.exitCode).toBe(0);
			expect(userBashResult.output).toBe("KEY=|SECRET=|TOKEN=|SAFE=ok|SET=from-settings");
		} finally {
			while (harnesses.length > 0) harnesses.pop()?.cleanup();
		}
	});
});
