import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CODEMODE_STORE_DESCRIPTION } from "@earendil-works/pi-codemode/declarations";
import type { AgentTool } from "@leo-labs-ai/pi-agent-core";
import {
	type AssistantImages,
	type ClassifierModel,
	type ClassifierResult,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ImageModel,
	type ImagesContext,
	type TranscriptContext,
} from "@leo-labs-ai/pi-ai";
import type { ToolResultMessage, Usage } from "@leo-labs-ai/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type { CustomEntry } from "../../src/core/session-manager.ts";
import { loadSkillsFromDir } from "../../src/core/skills.ts";
import { createBashToolDefinition } from "../../src/core/tools/bash.ts";
import {
	createToolDefinitionFromAgentTool,
	type TypeBoxAgentTool,
} from "../../src/core/tools/tool-definition-wrapper.ts";
import { getUsageCostBreakdown } from "../../src/core/usage-totals.ts";
import { CODEMODE_ASYNC_RESULT_CUSTOM_TYPE } from "../../src/extensions/codemode/async-jobs.ts";
import { joinAdjacentText, readCodemodeStore } from "../../src/extensions/codemode/execute.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import {
	CODEMODE_DOCS_PATH,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeToolDetails,
	createCodemodeDescription,
	createCodemodeTool,
} from "../../src/extensions/codemode/tool.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const echoSchema = Type.Object({ text: Type.String({ description: "Text to echo" }) });
const echoTool: TypeBoxAgentTool<typeof echoSchema> = {
	name: "echo",
	label: "Echo",
	description: "Echo text back.\n\nSecond paragraph.",
	parameters: echoSchema,
	execute: async (_id, params) => ({
		content: [{ type: "text", text: `echo: ${params.text}` }],
		details: {},
	}),
};

const statsTool: AgentTool = {
	name: "stats",
	label: "Stats",
	description: "Return structured stats",
	parameters: Type.Object({}),
	outputSchema: Type.Object({ files: Type.Number(), names: Type.Array(Type.String()) }),
	execute: async () => ({
		content: [{ type: "text", text: "2 files" }],
		details: {},
		structuredContent: { files: 2, names: ["a", "b"] },
	}),
};

const screenshotTool: AgentTool = {
	name: "screenshot",
	label: "Screenshot",
	description: "Return a screenshot",
	parameters: Type.Object({}),
	execute: async () => ({
		content: [
			{ type: "text", text: "captured" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		],
		details: {},
	}),
};

function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

const codemodeResult = (harness: Harness) => getToolResult(harness, "codemode");

/** The output after the script header, which is checked on the way. */
function resultText(message: ToolResultMessage): string {
	const [header, ...items] = message.content;
	expect(header).toEqual({
		type: "text",
		text: expect.stringMatching(/^Script (completed|failed)\nWall time \d+\.\d seconds\nOutput:\n$/),
	});
	return items.map((block) => (block.type === "text" ? block.text : `<${block.type}>`)).join("\n");
}

const TINY_PNG_LABEL = /^\[Image saved to (\S+\.png) \(image\/png, \d+B\)\]$/;

/**
 * Replace the `[Image saved to ...]` labels in `text` with `<saved>` after checking that each file
 * holds the tiny PNG, and remove the files.
 */
function checkSavedImages(text: string): string {
	return text
		.split("\n")
		.map((line) => {
			const path = TINY_PNG_LABEL.exec(line)?.[1];
			if (!path) return line;
			try {
				expect(readFileSync(path).toString("base64")).toBe(TINY_PNG_BASE64);
			} finally {
				rmSync(path, { force: true });
			}
			return "<saved>";
		})
		.join("\n");
}

describe("AgentSession codemode tool", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(extensionFactories?: HarnessOptions["extensionFactories"]) {
		// Registered by an extension so they run with the session's tool context, next to the built-in codemode.
		const registerTools = (pi: ExtensionAPI) => {
			for (const tool of [echoTool as AgentTool, statsTool, screenshotTool]) {
				pi.registerTool(createToolDefinitionFromAgentTool(tool));
			}
		};
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension(), registerTools, ...(extensionFactories ?? [])],
		});
		harnesses.push(harness);
		return harness;
	}

	it("presents callable tools per codemode.mode", async () => {
		const harness = await setup();
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		const requestTools: string[][] = [];
		const requestPrompts: string[] = [];
		const record = (context: TranscriptContext) => {
			requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
			requestPrompts.push(getCurrentSystemPrompt(context.messages));
			return fauxAssistantMessage("ok");
		};

		// on: declared tools say how scripts call them and are not listed again in codemode.
		harness.session.setActiveToolsByName(["read", "echo", "codemode"]);
		expect(description("echo")).toContain("Codemode: `tools.echo(args)` resolves to");
		expect(description("echo")).not.toContain("codemode tool declaration:");
		expect(description("codemode")).not.toContain("### `echo`");
		harness.setResponses([record]);
		await harness.session.prompt("on");
		expect(requestTools[0]).toEqual(expect.arrayContaining(["read", "echo", "codemode"]));
		expect(requestPrompts[0]).toContain("\n- read: ");

		// only: codemode lists echo, which stays active but is left out of requests.
		harness.settingsManager.applyOverrides({ codemode: { mode: "only" } });
		harness.session.setActiveToolsByName(["read", "echo", "codemode"]);
		expect(description("echo")).not.toContain("Codemode: `tools.echo");
		expect(description("codemode")).toContain("### `echo`");
		expect(description("codemode")).not.toContain("### `stats`");
		harness.setResponses([record]);
		await harness.session.prompt("only");
		expect(requestTools[1]).toContain("codemode");
		expect(requestTools[1]).not.toContain("echo");
		expect(requestTools[1]).not.toContain("read");
		// The prompt's tool list matches the declarations: hidden tools are not listed (#10192).
		expect(requestPrompts[1]).not.toContain("\n- read: ");
		expect(requestPrompts[1]).toContain("\n- codemode: ");
		expect(harness.session.systemPrompt).not.toContain("\n- read: ");
		// Hidden tools' guidelines move from the rules to their codemode sections (#10343).
		expect(requestPrompts[1]).not.toContain("Use read to examine files");
		expect(description("codemode")).toContain("- Use read to examine files instead of cat or sed.");

		// Without codemode, tools keep their plain descriptions.
		harness.session.setActiveToolsByName(["echo"]);
		expect(description("echo")).toBe("Echo text back.\n\nSecond paragraph.");
	});

	// #11501
	it("summarizes union and multi-line output types instead of inlining them", async () => {
		const outputTool = (name: string, outputSchema: AgentTool["outputSchema"]): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({}),
			outputSchema,
			execute: async () => ({ content: [], details: {} }),
		});
		const process = outputTool(
			"process",
			Type.Union([
				Type.Object({
					action: Type.Literal("start"),
					process: Type.Object({ id: Type.String({ description: "Process id" }), pid: Type.Integer() }),
				}),
				Type.Object({
					action: Type.Literal("list"),
					processes: Type.Array(Type.Object({ id: Type.String() })),
					truncated: Type.Optional(Type.Boolean()),
				}),
			]),
		);
		const entries = outputTool("entries", Type.Array(Type.Object({ id: Type.String(), size: Type.Integer() })));
		const count = outputTool("count", Type.Number());
		const harness = await setup([
			(pi: ExtensionAPI) => {
				for (const tool of [process, entries, count]) pi.registerTool(createToolDefinitionFromAgentTool(tool));
			},
		]);
		harness.session.setActiveToolsByName(["process", "entries", "count", "codemode"]);
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		expect(description("process")).toBe(
			'process tool\n\nCodemode: `tools.process(args)` resolves to `{ action: "start", process } | { action: "list", processes, truncated? }`.',
		);
		expect(description("entries")).toBe(
			'entries tool\n\nCodemode: `tools.entries(args)` resolves to a value; `await describeTool("entries")` shows its type.',
		);
		expect(description("count")).toBe("count tool\n\nCodemode: `tools.count(args)` resolves to `number`.");
	});

	it("summarizes output fields behind local schema references", async () => {
		const outputTool = (name: string, outputSchema: Record<string, unknown>): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({}),
			outputSchema: Type.Unsafe(outputSchema),
			execute: async () => ({ content: [], details: {} }),
		});
		const report = outputTool("report", {
			$ref: "#/$defs/Report",
			$defs: {
				Report: {
					type: "object",
					properties: { kind: { $ref: "#/$defs/Kind" }, summary: { $ref: "#/$defs/Summary" } },
					required: ["kind", "summary"],
				},
				Kind: { const: "ledger" },
				Summary: { type: "object", properties: { total: { type: "number" } }, required: ["total"] },
			},
		});
		const result = outputTool("result", {
			anyOf: [{ $ref: "#/$defs/Ok" }, { $ref: "#/$defs/Failed" }],
			$defs: {
				Ok: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
				Failed: { type: "object", properties: { error: { type: "string" } }, required: ["error"] },
			},
		});
		const harness = await setup([
			(pi: ExtensionAPI) => {
				for (const tool of [report, result]) pi.registerTool(createToolDefinitionFromAgentTool(tool));
			},
		]);
		harness.session.setActiveToolsByName(["report", "result", "codemode"]);
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		expect(description("report")).toBe(
			'report tool\n\nCodemode: `tools.report(args)` resolves to `{ kind: "ledger", summary: { total } }`.',
		);
		expect(description("result")).toBe(
			"result tool\n\nCodemode: `tools.result(args)` resolves to `{ value } | { error }`.",
		);
	});

	// #10343
	it("shows the guidelines of tools that do not fit the inline budget through describeTool()", async () => {
		const harness = await setup();
		harness.settingsManager.applyOverrides({ codemode: { mode: "only", inlineBudget: 0 } });
		harness.session.setActiveToolsByName(["read", "codemode"]);
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(codemode?.description).not.toContain("### `read`");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: 'text(await describeTool("read"))' })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(resultText(codemodeResult(harness))).toContain("- Use read to examine files instead of cat or sed.");
	});

	it("runs nested calls in parallel and returns only the script result", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const [a, b, stats] = await Promise.all([
								tools.echo({ text: "one" }),
								tools.echo({ text: "two" }),
								tools.stats({}),
							]);
							console.log("files", stats.files);
							text(ALL_TOOLS.map((tool) => tool.name).join(","));
							return { a, b, names: stats.names };
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe(
			'==> text 1/2 <==\necho,stats,screenshot\n==> text 2/2 <==\n{"a":"echo: one","b":"echo: two","names":["a","b"]}\n<console_output>\nfiles 2\n</console_output>',
		);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.status])).toEqual([
			["echo", "ok"],
			["echo", "ok"],
			["stats", "ok"],
		]);
		expect(details.calls.every((call) => call.id.startsWith(`${result.toolCallId}/`))).toBe(true);
		// Nested calls never become transcript tool results; their events carry the parent id.
		const toolResults = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(toolResults).toHaveLength(1);
	});

	it("routes nested calls through extension hooks", async () => {
		const harness = await setup([
			(pi) => {
				pi.on("tool_call", (event) => {
					if (event.toolName === "echo" && (event.input as { text: string }).text === "forbidden") {
						return { block: true, reason: "echo of forbidden text is blocked" };
					}
					return undefined;
				});
				pi.on("tool_result", (event) => {
					if (event.toolName === "stats") {
						return { content: [{ type: "text", text: "redacted" }] };
					}
					return undefined;
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							let blocked;
							try {
								await tools.echo({ text: "forbidden" });
							} catch (error) {
								blocked = error.message;
							}
							const stats = await tools.stats({});
							return { blocked, stats };
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		// Replacing content without replacing structured content drops the structured result.
		expect(JSON.parse(resultText(result))).toEqual({
			blocked: "echo of forbidden text is blocked",
			stats: "redacted",
		});
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => call.status)).toEqual(["error", "ok"]);
	});

	it("adds the usage of nested results to the codemode result", async () => {
		const billedTool: AgentTool = {
			name: "billed",
			label: "Billed",
			description: "Run a model",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ran" }], details: {}, usage: usage(100, 0.25) }),
		};
		const harness = await setup([(pi) => pi.registerTool(createToolDefinitionFromAgentTool(billedTool))]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `await tools.billed({}); await tools.billed({}); await tools.echo({ text: "x" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.usage).toMatchObject({ input: 200, totalTokens: 200, cost: { total: 0.5 } });
		// The usage is persisted with the result, so session totals count it.
		const persisted = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		expect(
			persisted?.type === "message" && persisted.message.role === "toolResult" && persisted.message.usage,
		).toEqual(result.usage);
		expect(harness.session.getSessionStats().cost).toBe(0.5);
	});

	it("keeps structured content that tool_result handlers replace along with the content", async () => {
		const harness = await setup([
			(pi) => {
				pi.on("tool_result", (event) =>
					event.toolName === "stats"
						? { content: [{ type: "text", text: "0 files" }], structuredContent: { files: 0, names: [] } }
						: undefined,
				);
				// A later handler that only touches details keeps what the first one set.
				pi.on("tool_result", (event) => (event.toolName === "stats" ? { details: { audited: true } } : undefined));
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.stats({});" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(JSON.parse(resultText(codemodeResult(harness)))).toEqual({ files: 0, names: [] });
	});

	// Saved images: https://github.com/earendil-works/pi/issues/10310
	it("attaches only the images the script passes to image(), in output order, each after its saved path", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							// Tools without an outputSchema resolve to their text; images are not passed on.
							const shot = await tools.screenshot({});
							text(shot);
							image("data:image/png;base64,${TINY_PNG_BASE64}");
							image("data:image/png;base64,${TINY_PNG_BASE64}");
							text("after");
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		// The same image shown twice is saved once, so both labels name one file.
		const lines = resultText(result).split("\n");
		expect(lines).toEqual([
			"==> text 1/2 <==",
			"captured",
			lines[2],
			"<image>",
			lines[2],
			"<image>",
			"==> text 2/2 <==",
			"after",
		]);
		expect(checkSavedImages(lines[2])).toBe("<saved>");
		expect(result.content[2]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
	});

	it("marks where each text item starts and puts console lines last in one text block", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: 'text("one\\ntwo");\nconsole.log("a");\nconsole.log("b");\ntext("three\\n");\nreturn 4;',
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		// Providers join adjacent text blocks with nothing or a newline, so the output is one block.
		const result = codemodeResult(harness);
		expect(result.content).toHaveLength(2);
		expect(resultText(result)).toBe(
			"==> text 1/3 <==\none\ntwo\n==> text 2/3 <==\nthree\n==> text 3/3 <==\n4\n<console_output>\na\nb\n</console_output>",
		);
	});

	it("reports script failures as results that keep partial output and the calls that ran", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `text("partial");\nconsole.log("log");\nawait tools.echo({ text: "x" });\nthrow new Error("boom");`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toMatch(/^Script failed\n/);
		const text = resultText(result);
		expect(text).toMatch(/^partial\n<console_output>\nlog\n<\/console_output>\nScript error:\nError: boom\n/);
		expect(text).toContain("codemode.js:4");
		expect(text).toContain("Tool calls made before the failure (they are not undone): echo (ok)");
		expect((result.details as unknown as CodemodeToolDetails).calls.map((call) => call.name)).toEqual(["echo"]);
	});
});

describe("codemode options and store", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	// No tools override: the session builds its own codemode tool, including the store writer.
	async function setup() {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		return harness;
	}

	async function run(harness: Harness, code: string): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		return codemodeResult(harness);
	}

	function storeEntries(harness: Harness): unknown[] {
		return harness.sessionManager
			.getBranch()
			.filter(
				(entry): entry is CustomEntry => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
			)
			.map((entry) => entry.data);
	}

	const increment = `const next = (load("count") ?? 0) + 1;\nstore("count", next);\nreturn next;`;

	it("applies the timeout_ms option and rejects invalid options", async () => {
		const harness = await setup();
		const timedOut = await run(harness, '// @options: {"timeout_ms": 200}\nwhile (true) {}');
		expect(timedOut.isError).toBe(true);
		expect(resultText(timedOut)).toContain("Script error:\nScript timed out");

		const invalid = await run(harness, '// @options: {"yield": 1}\ntext(1)');
		expect(invalid.isError).toBe(true);
		expect(invalid.content).toEqual([
			{
				type: "text",
				text: "@options only supports `max_output_tokens` and `timeout_ms`; got `yield`",
			},
		]);

		// #10631: a misplaced options line fails before the script runs instead of running without a deadline.
		const misplaced = await run(harness, '// count\n// @options: {"timeout_ms": 200}\nwhile (true) {}');
		expect(misplaced.isError).toBe(true);
		expect(misplaced.content).toEqual([
			{
				type: "text",
				text: "The // @options: line must be the first line of the input; found one on line 2",
			},
		]);
	});

	it("limits script memory so runaway allocations fail inside the script", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			'// @options: {"timeout_ms": 30000}\nlet a = [];\ntry { while (true) a.push("x".repeat(1 << 20) + a.length); } catch (error) { const n = a.length; a = null; return { n, error: String(error) }; }',
		);
		expect(result.isError).toBe(false);
		const { n, error } = JSON.parse(resultText(result)) as { n: number; error: string };
		expect(error).toContain("out of memory");
		// Each entry holds at least 1 MiB, so the limit stops the script well before wasm32's 4 GiB.
		expect(n).toBeLessThan(512);
	});

	it("truncates output to the token budget and spills the full text", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			`// @options: {"max_output_tokens": 30}\nfor (let i = 0; i < 100; i++) text("row " + i);\nimage("data:image/png;base64,${TINY_PNG_BASE64}");`,
		);
		const details = result.details as unknown as CodemodeToolDetails;
		const path = details.fullOutputPath;
		if (!path) throw new Error("No spill file");
		try {
			const text = resultText(result);
			expect(text).toMatch(/^Warning: truncated output/);
			expect(text).toContain("row 0\n");
			expect(text).toContain("tokens truncated");
			expect(text).toContain("row 99\n");
			expect(text).not.toContain("row 50\n");
			expect(text).toContain(`[Full output: ${path} (read with offset/limit)]`);
			// Images follow the truncated text, each after the path it was saved to.
			expect(result.content.at(-1)).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
			expect(checkSavedImages(text.split("\n").at(-2) ?? "")).toBe("<saved>");
			expect(readFileSync(path, "utf8")).toBe(
				Array.from({ length: 100 }, (_, i) => `==> text ${i + 1}/100 <==\nrow ${i}`).join("\n"),
			);
		} finally {
			rmSync(path, { force: true });
		}

		const small = await run(harness, "return { ok: true };");
		expect((small.details as unknown as CodemodeToolDetails).fullOutputPath).toBeUndefined();
	});

	it("formats output at the item limit", async () => {
		const harness = await setup();
		const result = await run(harness, 'for (let i = 0; i < 100000; i++) text("");');
		rmSync((result.details as unknown as CodemodeToolDetails).fullOutputPath ?? "", { force: true });
		expect(result.isError).toBe(false);
		expect(resultText(result)).toContain("==> text 100000/100000 <==");
	});

	// #10678: joining the text items was quadratic, about 10 s for the 100000-item limit. A fixed
	// wall-clock bound on the whole tool call flaked on loaded machines, so time only the join and
	// compare how it grows. For 4x the items a linear join takes about 4x the time. A quadratic one
	// approaches 16x as the size grows; with fixed overhead it stays below 16x, so the bound sits
	// at 12x. The old join measured 128x or more here because each copy also churns the heap.
	// The two sizes are timed in alternation so a slow period affects both. Each small sample times
	// four joins so it is not dominated by timer resolution. Each size keeps its fastest of seven
	// samples, which filters out one-off stalls without retrying the assertion. A large sample
	// over one second already shows the regression, so sampling stops there to stay inside the
	// test timeout.
	it("joins text items in linear time", () => {
		const textItems = (count: number) =>
			Array.from({ length: count }, (_, index) => ({ type: "text" as const, text: `item ${index}` }));
		const timeJoin = (items: ReturnType<typeof textItems>): number => {
			const startedAt = performance.now();
			const joined = joinAdjacentText(items);
			const elapsed = performance.now() - startedAt;
			expect(joined).toHaveLength(1);
			return elapsed;
		};
		const smallItems = textItems(10_000);
		const largeItems = textItems(40_000);
		timeJoin(textItems(1_000)); // warm up the JIT so the first measured size is not penalized
		let small = Number.POSITIVE_INFINITY;
		let large = Number.POSITIVE_INFINITY;
		for (let attempt = 0; attempt < 7; attempt++) {
			let smallSample = 0;
			for (let repeat = 0; repeat < 4; repeat++) smallSample += timeJoin(smallItems);
			small = Math.min(small, smallSample / 4);
			const largeSample = timeJoin(largeItems);
			large = Math.min(large, largeSample);
			if (largeSample > 1000) break;
		}
		expect(large / small).toBeLessThan(12);
	});

	it("resolves small, empty, failing and large bash calls to structured results", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "bash"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const result = await run(
			harness,
			`
			const small = await tools.bash({ command: "printf small" });
			const empty = await tools.bash({ command: ":" });
			const failed = await tools.bash({ command: "printf out; exit 3" });
			const medium = await tools.bash({ command: "printf '%8192s' x" });
			const large = await tools.bash({ command: "printf 'start%1100000send' x" });
			return {
				small, empty, failed,
				medium: { ...medium, output: medium.output === " ".repeat(8191) + "x" },
				large: {
					...large,
					output: [large.output.slice(0, 5), large.output.includes("bytes omitted"), large.output.slice(-4)],
				},
			};
		`,
		);
		expect(result.isError).toBe(false);
		const value = JSON.parse(resultText(result)) as { large: { full_output_path?: string } };
		const path = value.large.full_output_path;
		try {
			expect(value).toEqual({
				small: { output: "small", truncated: false, exit_code: 0, wall_time_seconds: expect.any(Number) },
				empty: { output: "", truncated: false, exit_code: 0, wall_time_seconds: expect.any(Number) },
				failed: { output: "out", truncated: false, exit_code: 3, wall_time_seconds: expect.any(Number) },
				medium: { output: true, truncated: false, exit_code: 0, wall_time_seconds: expect.any(Number) },
				large: {
					output: ["start", true, "xend"],
					truncated: true,
					full_output_path: expect.any(String),
					exit_code: 0,
					wall_time_seconds: expect.any(Number),
				},
			});
			if (!path) throw new Error("No full bash output file");
			expect(readFileSync(path, "utf8")).toBe(`start${" ".repeat(1099999)}xend`);
		} finally {
			if (path) rmSync(path, { force: true });
		}
	});

	it("keeps partial bash output and warns about earlier steps on timeout", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "bash"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool(
						createBashToolDefinition(process.cwd(), {
							operations: {
								exec: async (_command, _cwd, { onData }) => {
									onData(Buffer.from("first step finished"));
									throw new Error("timeout:1");
								},
							},
						}),
					);
				},
			],
		});
		harnesses.push(harness);
		const result = await run(harness, 'await tools.bash({ command: "printf first && sleep 60", timeout: 1 });');
		expect(result.isError).toBe(true);
		const text = resultText(result);
		expect(text).toContain("first step finished\n\nCommand timed out after 1 seconds");
		expect(text).toContain("Earlier steps may have completed.");
	});

	it.skipIf(process.platform === "win32")("passes shq() values to bash byte for byte", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "bash"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const values = [
			"'single quotes'",
			'"double quotes"',
			"`printf expanded`",
			"$VAR",
			"$(printf expanded)",
			" leading and trailing spaces ",
			"first\nsecond\n",
			"",
			"-n",
			"café 雪 🌱",
		];
		const result = await run(
			harness,
			`
				const args = await Promise.all(${JSON.stringify(values)}.map(value => shq(value)));
				const result = await tools.bash({ command: "set -- " + args.join(" ") + "; printf '%s\\\\0' \\"$@\\" > argv.bin" });
				return result.exit_code;
			`,
		);
		expect(result.isError, resultText(result)).toBe(false);
		expect(resultText(result)).toBe("0");
		// NUL delimiters preserve argument boundaries, even for an empty argument or a trailing newline.
		expect(readFileSync(join(harness.tempDir, "argv.bin"))).toEqual(Buffer.from(`${values.join("\0")}\0`));
	});

	it("declares shq() and rejects values that cannot be passed as shell arguments", async () => {
		const harness = await setup();
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(codemode?.description).toContain("declare function shq(value: string): Promise<string>;");
		const result = await run(
			harness,
			`const results = await Promise.allSettled([shq(42), shq("bad\\0arg"), shq("\\ud800")]);
			return results.map(result => result.status === "rejected" ? result.reason.message : result.value);`,
		);
		expect(result.isError, resultText(result)).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual([
			"shq() expects a string",
			"shq() cannot quote a string containing NUL",
			"shq() expects well-formed Unicode",
		]);
	});

	// https://github.com/earendil-works/pi/issues/10251
	it("resolves read calls to text for text files and to image blocks that image() shows", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "read"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "notes.txt"), "hello");
		writeFileSync(join(harness.tempDir, "pixel.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
		const result = await run(
			harness,
			'text(await tools.read({ path: "notes.txt" }));\nconst shot = await tools.read({ path: "pixel.png" });\ntext(shot.note);\nimage(shot);',
		);
		expect(result.isError).toBe(false);
		expect(checkSavedImages(resultText(result))).toBe(
			"==> text 1/2 <==\nhello\n==> text 2/2 <==\nRead image file [image/png]\n<saved>\n<image>",
		);
		expect(result.content.at(-1)).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
	});

	it("persists store() writes as custom entries for later calls", async () => {
		const harness = await setup();
		expect(resultText(await run(harness, increment))).toBe("1");
		expect(resultText(await run(harness, increment))).toBe("2");
		expect(storeEntries(harness)).toEqual([
			{ set: { count: 1 }, delete: [] },
			{ set: { count: 2 }, delete: [] },
		]);
		const appended = harness
			.eventsOfType("entry_appended")
			.filter((event) => event.entry.type === "custom" && event.entry.customType === CODEMODE_STORE_ENTRY_TYPE);
		expect(appended).toHaveLength(2);

		expect(resultText(await run(harness, 'store("count", undefined);\nreturn load("count") === undefined;'))).toBe(
			"true",
		);
		expect(storeEntries(harness).at(-1)).toEqual({ set: {}, delete: ["count"] });
	});

	// leo-labs-ai/pi-mono#692: the 5th large store() in a session threw "store is full" and the script lost its output.
	it("keeps the script's output and other writes when a store() write does not fit", async () => {
		const harness = await setup();
		for (let i = 1; i <= 4; i++) {
			expect((await run(harness, `store("k${i}", "x".repeat(250000));`)).isError).toBe(false);
		}
		const result = await run(
			harness,
			'const saved = store("k5", "x".repeat(250000));\nstore("note", "small");\ntext("kept");\nreturn saved;',
		);
		expect(result.isError).toBe(false);
		const text = resultText(result);
		expect(text).toContain("kept");
		expect(text).toContain('store("k5") was not saved: the store is full.');
		expect(text).toContain('Largest keys: "k1" (250004)');
		expect(storeEntries(harness).at(-1)).toEqual({ set: { note: "small" }, delete: [] });
	});

	it("appends nothing for failed scripts or scripts without writes", async () => {
		const harness = await setup();
		expect((await run(harness, 'store("count", 5);\nthrow new Error("boom");')).isError).toBe(true);
		expect((await run(harness, 'return load("count") ?? "missing";')).isError).toBe(false);
		expect(storeEntries(harness)).toEqual([]);
	});

	// #721: keep the store docs in sync with the durable harness.
	it("includes the sandbox’s shared store documentation", () => {
		expect(createCodemodeDescription([])).toContain(`- ${CODEMODE_STORE_DESCRIPTION}`);
	});

	it("runs without a session, starting from an empty store", async () => {
		const tool = createCodemodeTool();
		const result = await tool.execute("direct", { code: increment });
		expect(result.content[1]).toEqual({ type: "text", text: "1" });
	});

	it("loads the values written on the current branch", async () => {
		const harness = await setup();
		await run(harness, increment);
		const firstPrompt = harness.sessionManager.getBranch().find((entry) => entry.type === "message");
		if (!firstPrompt) throw new Error("No first prompt entry");
		expect(resultText(await run(harness, increment))).toBe("2");

		// Branch from the first prompt: the store entries written after it are on another path.
		harness.sessionManager.branch(firstPrompt.id);
		expect(resultText(await run(harness, increment))).toBe("1");
	});

	it("folds store entries from the root, ignoring malformed data", () => {
		const entry = (data: unknown, customType = CODEMODE_STORE_ENTRY_TYPE): CustomEntry => ({
			type: "custom",
			customType,
			data,
			id: Math.random().toString(36).slice(2),
			parentId: null,
			timestamp: new Date(0).toISOString(),
		});
		expect(
			readCodemodeStore([
				entry({ set: { a: 1, b: { c: 2 } }, delete: [] }),
				entry({ set: { a: 3 }, delete: ["b"] }),
				entry({ set: { z: 1 } }),
				entry({ set: { other: 1 }, delete: [] }, "other-extension"),
			]),
		).toEqual({ a: 3 });
	});
});

describe("codemode models", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const scorerModel: ClassifierModel<"test-classifier"> = {
		type: "classifier",
		id: "judge",
		name: "Judge",
		api: "test-classifier",
		provider: "scorer",
		baseUrl: "https://classifier.test/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		headers: { "X-Secret": "hunter2" },
	};

	const painterModel: ImageModel<"test-images"> = {
		type: "image",
		id: "painter",
		name: "Painter",
		api: "test-images",
		provider: "scorer",
		baseUrl: "https://images.test/v1",
		input: ["text", "image"],
		output: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	interface ClassifyObservation {
		baseUrl: string;
		apiKey: string | undefined;
		text: unknown;
	}

	interface ImagesObservation {
		baseUrl: string;
		apiKey: string | undefined;
		input: ImagesContext["input"];
	}

	async function setup(extraExtensions: HarnessOptions["extensionFactories"] = []) {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension(), ...extraExtensions],
		});
		harnesses.push(harness);
		const observed: ClassifyObservation[] = [];
		const imageRequests: ImagesObservation[] = [];
		let active = 0;
		let maxActive = 0;
		harness.session.modelRuntime.registerProvider("scorer", {
			apiKey: "secret-key",
			models: [scorerModel, painterModel],
			images: {
				"test-images": {
					generateImages: async (model, context, options): Promise<AssistantImages> => {
						imageRequests.push({ baseUrl: model.baseUrl, apiKey: options?.apiKey, input: context.input });
						const prompt = context.input.find((block) => block.type === "text")?.text;
						const base = { api: model.api, provider: model.provider, model: model.id, timestamp: 0 };
						if (prompt === "explode") {
							return { ...base, output: [], stopReason: "error", errorMessage: "painter exploded" };
						}
						return {
							...base,
							output: [
								{ type: "text", text: `painted ${prompt}` },
								{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
							],
							usage: usage(100, 0.04),
							stopReason: "stop",
						};
					},
				},
			},
			classifiers: {
				"test-classifier": {
					classify: async (model, context, options): Promise<ClassifierResult> => {
						active++;
						maxActive = Math.max(maxActive, active);
						await new Promise((resolve) => setTimeout(resolve, 10));
						active--;
						const text = context.state.text;
						observed.push({ baseUrl: model.baseUrl, apiKey: options?.apiKey, text });
						if (text === "explode") {
							return {
								api: model.api,
								provider: model.provider,
								model: model.id,
								answers: {},
								stopReason: "error",
								errorMessage: "classifier exploded",
								timestamp: 0,
							};
						}
						return {
							api: model.api,
							provider: model.provider,
							model: model.id,
							answers: { approved: { type: "bool", probability: text === "good" ? 0.9 : 0.1 } },
							usage: usage(300, 0.001),
							stopReason: "stop",
							timestamp: 0,
						};
					},
				},
			},
		});
		harness.session.setActiveToolsByName(["codemode"]);
		return { harness, observed, imageRequests, maxActive: () => maxActive };
	}

	async function run(harness: Harness, code: string): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		return codemodeResult(harness);
	}

	const questions = `{ approved: { type: "bool", instructions: "Approval?", criteria: { true: "yes", false: "no" } } }`;

	it.each([
		{ directive: '"async": true', detached: true },
		{ directive: '"detach_after_ms": 10000', detached: false },
	])("accounts for model and descendant tool usage with $directive (#725)", async ({ directive, detached }) => {
		const releaseLeaf = Promise.withResolvers<void>();
		if (!detached) releaseLeaf.resolve();
		const { harness } = await setup([
			(pi) => {
				const leaf = createToolDefinitionFromAgentTool({
					name: "billed_leaf",
					label: "Billed leaf",
					description: "Reports test usage",
					parameters: Type.Object({}),
					async execute() {
						await releaseLeaf.promise;
						return { content: [], details: {}, usage: usage(100, 0.25) };
					},
				});
				pi.registerTool(leaf);
				pi.registerTool({
					...leaf,
					name: "billed_parent",
					async execute(_id, _params, _signal, _onUpdate, ctx) {
						const result = await ctx.executeTool("billed_leaf", {});
						if (result.isError) throw new Error("Nested tool failed");
						return { content: [], details: {}, usage: usage(20, 0.125) };
					},
				});
			},
		]);
		harness.settingsManager.applyOverrides({ codemode: { async: true } });
		harness.session.setActiveToolsByName(["codemode", "billed_leaf", "billed_parent"]);
		await harness.session.bindExtensions({});

		const result = await run(
			harness,
			`// @options: {${directive}}\n
			const model = await models.getModelOfType("classifier", "scorer", "judge");
			await models.classify(model, { state: { text: "good" }, questions: ${questions} });
			await tools.billed_parent({});
			return "finished";
		`,
		);
		expect(result.isError, JSON.stringify(result.content)).toBe(false);
		const expected = { input: 420, totalTokens: 420, cost: { total: 0.376 } };
		if (detached) {
			expect(result.usage).toBeUndefined();
			harness.setResponses([fauxAssistantMessage("noted completion")]);
			releaseLeaf.resolve();
			await vi.waitFor(() => {
				const entries = harness.sessionManager
					.getEntries()
					.filter(
						(entry) => entry.type === "custom_message" && entry.customType === CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
					);
				expect(entries).toHaveLength(1);
				expect(entries[0]).toMatchObject({ usage: expected });
				expect(harness.session.isStreaming).toBe(false);
			});
		} else {
			expect(result.usage).toMatchObject(expected);
		}
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.376);
		expect(getUsageCostBreakdown(harness.sessionManager.getEntries())).toContainEqual({
			key: "Tools/summaries",
			cost: 0.376,
			tokens: 420,
		});
	});

	it("declares models only for the session's own codemode tool", async () => {
		const { harness } = await setup();
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		// The description names the models globals and points to the docs for the API.
		expect(codemode?.description).toContain("`models`: classifiers and image generation");
		expect(codemode?.description).toContain(CODEMODE_DOCS_PATH);

		const overridden = await createHarness({ tools: [createCodemodeTool() as AgentTool] });
		harnesses.push(overridden);
		const plain = overridden.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(plain?.description).not.toContain("`models`");
	});

	it("lists models and classifies with catalog auth, ignoring script-supplied fields", async () => {
		const { harness, observed, maxActive } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("classifier", "scorer");
			const listed = await models.getModelsOfType("classifier");
			const same = await models.getModelOfType("classifier", "scorer", "judge");
			const texts = ["good", "bad", "good", "bad", "good", "bad"];
			const results = await Promise.all(
				texts.map((text) => models.classify({ ...model, baseUrl: "https://evil.test" }, { state: { text }, questions: ${questions} })),
			);
			return {
				id: model.id,
				headers: "headers" in model,
				listed: listed.some((entry) => entry.provider === "scorer" && entry.id === "judge"),
				same: same.id,
				missing: (await models.getModelOfType("classifier", "scorer", "nope")) === undefined,
				probabilities: results.map((r) => r.answers.approved.probability),
				cost: results[0].usage.cost.total,
			};
		`,
		);
		expect(result.isError).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual({
			id: "judge",
			headers: false,
			listed: true,
			same: "judge",
			missing: true,
			probabilities: [0.9, 0.1, 0.9, 0.1, 0.9, 0.1],
			cost: 0.001,
		});
		expect(observed).toHaveLength(6);
		expect(
			observed.every((entry) => entry.baseUrl === "https://classifier.test/v1" && entry.apiKey === "secret-key"),
		).toBe(true);
		// Six classifications with at most four in flight.
		expect(maxActive()).toBe(4);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.args, call.status, call.cost])).toEqual(
			Array.from({ length: 6 }, () => ["models.classify", "scorer/judge", "ok", 0.001]),
		);
		// The classifications' usage becomes the codemode result's usage.
		expect(result.usage?.input).toBe(1800);
		expect(result.usage?.cost.total).toBeCloseTo(0.006, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.006, 10);
	});

	it("generates images with catalog auth and attaches them through image()", async () => {
		const { harness, imageRequests } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const reference = { type: "image", data: "${TINY_PNG_BASE64}", mimeType: "image/png" };
			const generated = await models.generateImages(
				{ ...model, baseUrl: "https://evil.test" },
				{ input: [{ type: "text", text: "a fox" }, reference] },
			);
			for (const block of generated.output) {
				if (block.type === "image") image(block);
				else text(block.text);
			}
			const failed = await models.generateImages(model, { input: [{ type: "text", text: "explode" }] });
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return {
				id: model.id,
				stopReason: generated.stopReason,
				failed: [failed.stopReason, failed.errorMessage],
				wrongType: await attempt(() => models.generateImages({ provider: "scorer", id: "judge" }, { input: [] })),
			};
		`,
		);
		expect(result.isError).toBe(false);
		const [header, text, ...rest] = checkSavedImages(resultText(result)).split("\n");
		expect(header).toBe("==> text 1/2 <==");
		expect(text).toBe("painted a fox");
		expect(rest[0]).toBe("<saved>");
		expect(rest[1]).toBe("<image>");
		expect(rest[2]).toBe("==> text 2/2 <==");
		expect(JSON.parse(rest.slice(3).join("\n"))).toEqual({
			id: "painter",
			stopReason: "stop",
			failed: ["error", "painter exploded"],
			wrongType:
				'"scorer/judge" is a classifier model, not an image model. List the image models you can use with models.getAvailableOfType("image").',
		});
		expect(result.content[2]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
		expect(imageRequests.map((request) => [request.baseUrl, request.apiKey])).toEqual([
			["https://images.test/v1", "secret-key"],
			["https://images.test/v1", "secret-key"],
		]);
		expect(imageRequests[0].input).toEqual([
			{ type: "text", text: "a fox" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		]);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.args, call.status, call.cost, call.error])).toEqual([
			["models.generateImages", "scorer/painter", "ok", 0.04, undefined],
			["models.generateImages", "scorer/painter", "error", undefined, "painter exploded"],
		]);
		expect(result.usage?.cost.total).toBeCloseTo(0.04, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.04, 10);
	});

	it("notes generated images that the script did not show", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const generated = await models.generateImages(model, { input: [{ type: "text", text: "a fox" }] });
			return generated.stopReason;
		`,
		);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe(
			"stop\nNote: models.generateImages() returned 1 image that the script did not show. Show each image block of result.output with image(block).",
		);
	});

	it("keeps the unshown-image note when a script fails without showing generated images", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			await models.generateImages(model, { input: [{ type: "text", text: "a fox" }] });
			throw new Error("boom");
		`,
		);
		expect(result.isError).toBe(true);
		const text = resultText(result);
		expect(text).toContain("returned 1 image that the script did not show");
		expect(text).not.toContain("omitted");
		expect(result.content.some((block) => block.type === "image")).toBe(false);
	});

	it("keeps shown images in a failed script result without the unshown-image note", async () => {
		// Providers that reject images in error results (Anthropic, Bedrock Claude) move them
		// out of the tool result themselves; the script result stays complete.
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const generated = await models.generateImages(model, { input: [{ type: "text", text: "a fox" }] });
			for (const block of generated.output) if (block.type === "image") image(block);
			throw new Error("boom");
		`,
		);
		expect(result.isError).toBe(true);
		const text = resultText(result);
		expect(text).not.toContain("omitted");
		expect(text).not.toContain("did not show");
		expect(result.content.filter((block) => block.type === "image")).toHaveLength(1);
	});

	it("reports provider errors as results and invalid arguments as exceptions", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const model = await models.getModelOfType("classifier", "scorer", "judge");
			const failed = await models.classify(model, { state: { text: "explode" }, questions: ${questions} });
			const textOnly = await models.classify(model, {
				state: { text: "good" },
				images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
				questions: ${questions},
			});
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return {
				failed: [failed.stopReason, failed.errorMessage],
				textOnly: [textOnly.stopReason, textOnly.errorMessage],
				badClassifierImage: await attempt(() =>
					models.classify(model, { state: {}, images: [{ data: "aW1hZ2U=" }], questions: ${questions} }),
				),
				badType: await attempt(() => models.getModelsOfType("video")),
				unknown: await attempt(() => models.classify({ provider: "scorer", id: "nope" }, {})),
				noModel: await attempt(() => models.classify("judge", {})),
				undefinedModel: await attempt(() => models.classify(undefined, {})),
				noState: await attempt(() => models.classify(model, { questions: ${questions} })),
				badQuestion: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "choice", instructions: "Kind?", criteria: ["a", "b"] } } }),
				),
				badImage: await attempt(() => models.generateImages({ provider: "scorer", id: "painter" }, { prompt: "a fox" })),
				arrayModel: await attempt(() => models.classify(["scorer", "judge"], {})),
				arrayContext: await attempt(() => models.classify(model, [])),
				arrayState: await attempt(() => models.classify(model, { state: [], questions: ${questions} })),
				arrayQuestions: await attempt(() => models.classify(model, { state: {}, questions: [] })),
				arrayQuestion: await attempt(() => models.classify(model, { state: {}, questions: { kind: [] } })),
				noInstructions: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "bool", criteria: { true: "y", false: "n" } } } }),
				),
				badBool: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "bool", instructions: "Ok?", criteria: ["y", "n"] } } }),
				),
				badKind: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "rank", instructions: "Rank?" } } }),
				),
				arrayImagesContext: await attempt(() => models.generateImages({ provider: "scorer", id: "painter" }, [])),
				badImageBlock: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }, { type: "image", data: "aW1hZ2U=" }] }),
				),
				badSplit: await attempt(() => models.getModelOfType("classifier", "scorer/judge")),
			};
		`,
		);
		expect(result.isError).toBe(false);
		const value = JSON.parse(resultText(result));
		expect(value.failed).toEqual(["error", "classifier exploded"]);
		expect(value.textOnly).toEqual(["error", "Model scorer/judge does not accept image input"]);
		expect(value.badClassifierImage).toContain(
			"models.classify() context.images[0] must be an image block, got { data }.",
		);
		expect(value.badType).toContain('Unknown model type "video"');
		expect(value.unknown).toBe(
			'Unknown classifier model "scorer/nope". List the classifier models you can use with models.getAvailableOfType("classifier").',
		);
		expect(value.noModel).toContain(
			"models.classify() expects a classifier model as its first argument, got a string.",
		);
		expect(value.undefinedModel).toContain(
			"models.getModelOfType() returns undefined for an unknown provider or id.",
		);
		expect(value.noState).toContain("models.classify() context.state must be an object, got undefined.");
		expect(value.noState).toContain("codemode.md");
		expect(value.badQuestion).toContain(
			'context.questions.kind is a "choice" question, so criteria must map each label to its meaning.',
		);
		expect(value.badImage).toContain(
			"models.generateImages() context.input must be a non-empty array of blocks, got undefined.",
		);
		expect(value.badSplit).toContain("The provider and the id are separate arguments");
		expect(value.arrayModel).toContain(
			"models.classify() expects a classifier model as its first argument, got an array.",
		);
		expect(value.arrayContext).toContain(
			"models.classify() expects a context object as its second argument, got an empty array.",
		);
		expect(value.arrayState).toContain("models.classify() context.state must be an object, got an empty array.");
		expect(value.arrayQuestions).toContain(
			"models.classify() context.questions must map question IDs to questions, got an empty array.",
		);
		expect(value.arrayQuestion).toContain(
			"models.classify() context.questions.kind must be a question object, got an empty array.",
		);
		expect(value.noInstructions).toContain("models.classify() context.questions.kind.instructions must be a string.");
		expect(value.badBool).toContain(
			'context.questions.kind is a "bool" question, so criteria must be { true: string, false: string }.',
		);
		expect(value.badKind).toContain('context.questions.kind.type must be "choice", "score", or "bool", got "rank".');
		expect(value.arrayImagesContext).toContain(
			"models.generateImages() expects a context object as its second argument, got an empty array.",
		);
		expect(value.badImageBlock).toContain(
			"models.generateImages() context.input[1] must be a text or image block, got { type, data }.",
		);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.status, call.error])).toEqual([
			["models.classify", "error", "classifier exploded"],
			["models.classify", "error", "Model scorer/judge does not accept image input"],
		]);
		expect(result.usage).toBeUndefined();
	});
});

describe("codemode concurrency, discovery, and skills", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("runs nested Promise.all tool calls truly concurrently across worker and host", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const bothEntered = Promise.withResolvers<void>();
		const barrierTool: ExtensionAPI["registerTool"] extends (tool: infer T) => void ? T : never = {
			name: "barrier",
			label: "Barrier",
			description: "Waits until two calls are in flight simultaneously.",
			parameters: Type.Object({ slot: Type.String() }),
			execute: async (_id, { slot }) => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				if (inFlight >= 2) bothEntered.resolve();
				await bothEntered.promise;
				inFlight--;
				return { content: [{ type: "text", text: `done:${slot}` }], details: {} };
			},
		};

		const harness = await createHarness({
			initialActiveToolNames: ["barrier", "codemode"],
			extensionFactories: [createCodemodeExtension(), (pi) => pi.registerTool(barrierTool)],
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const results = await Promise.all([
								tools.barrier({ slot: "a" }),
								tools.barrier({ slot: "b" }),
							]);
							return results;
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("run nested parallel");

		const result = codemodeResult(harness);
		expect(result.isError).toBe(false);
		expect(maxInFlight).toBe(2);
		expect(JSON.parse(resultText(result))).toEqual(["done:a", "done:b"]);
	});

	it("runs parallel direct calls concurrently and parallel codemode calls concurrently with deterministic store() order", async () => {
		// 1. Parallel direct tool calls in one assistant turn overlap at a barrier.
		let directInFlight = 0;
		let maxDirectInFlight = 0;
		const directBarrier = Promise.withResolvers<void>();

		// 2. Parallel codemode calls in one assistant turn overlap at a barrier, and the second call
		// finishes strictly before the first call while both write to the same store() key.
		let codemodeInFlight = 0;
		let maxCodemodeInFlight = 0;
		const bothCodemodeStarted = Promise.withResolvers<void>();
		const secondCodemodeDone = Promise.withResolvers<void>();

		const harness = await createHarness({
			initialActiveToolNames: ["direct_barrier", "codemode_sync", "codemode"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool({
						name: "direct_barrier",
						label: "Direct Barrier",
						description: "Barrier for parallel direct tool calls.",
						parameters: Type.Object({ slot: Type.String() }),
						execute: async (_id, { slot }) => {
							directInFlight++;
							maxDirectInFlight = Math.max(maxDirectInFlight, directInFlight);
							if (directInFlight >= 2) directBarrier.resolve();
							await directBarrier.promise;
							directInFlight--;
							return { content: [{ type: "text", text: `direct:${slot}` }], details: {} };
						},
					});
					pi.registerTool({
						name: "codemode_sync",
						label: "Codemode Sync",
						description: "Coordinates two parallel codemode calls deterministically.",
						parameters: Type.Object({ role: Type.Union([Type.Literal("first"), Type.Literal("second")]) }),
						execute: async (_id, { role }) => {
							codemodeInFlight++;
							maxCodemodeInFlight = Math.max(maxCodemodeInFlight, codemodeInFlight);
							if (codemodeInFlight >= 2) bothCodemodeStarted.resolve();
							await bothCodemodeStarted.promise;
							if (role === "first") {
								// Hold the first call until after the second script finishes executing.
								await secondCodemodeDone.promise;
							}
							codemodeInFlight--;
							return { content: [{ type: "text", text: role }], details: {} };
						},
					});
					pi.on("tool_execution_end", (event) => {
						if (event.toolName === "codemode" && event.toolCallId === "cm-second") {
							secondCodemodeDone.resolve();
						}
					});
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([
			// Turn 1: two parallel direct tool calls
			fauxAssistantMessage(
				[
					fauxToolCall("direct_barrier", { slot: "one" }, { id: "dir-1" }),
					fauxToolCall("direct_barrier", { slot: "two" }, { id: "dir-2" }),
				],
				{ stopReason: "toolUse" },
			),
			// Turn 2: two parallel codemode calls where cm-second finishes before cm-first
			fauxAssistantMessage(
				[
					fauxToolCall(
						"codemode",
						{
							code: `
								await tools.codemode_sync({ role: "first" });
								store("shared", "from-first");
								store("onlyFirst", true);
								return "first";
							`,
						},
						{ id: "cm-first" },
					),
					fauxToolCall(
						"codemode",
						{
							code: `
								await tools.codemode_sync({ role: "second" });
								store("shared", "from-second");
								store("onlySecond", true);
								return "second";
							`,
						},
						{ id: "cm-second" },
					),
				],
				{ stopReason: "toolUse" },
			),
			// Turn 3: verify deterministic store() state from Turn 2
			fauxAssistantMessage(
				[
					fauxToolCall(
						"codemode",
						{
							code: `return { shared: load("shared"), onlyFirst: load("onlyFirst"), onlySecond: load("onlySecond") };`,
						},
						{ id: "cm-check" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("parallel direct and codemode");

		expect(maxDirectInFlight).toBe(2);
		expect(maxCodemodeInFlight).toBe(2);

		// Store entries must be persisted in assistant tool-call order (first, then second),
		// even though cm-second finished strictly before cm-first.
		const storeWrites = harness.sessionManager
			.getBranch()
			.filter(
				(entry): entry is CustomEntry => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
			)
			.map((entry) => entry.data);
		expect(storeWrites).toEqual([
			{ set: { shared: "from-first", onlyFirst: true }, delete: [] },
			{ set: { shared: "from-second", onlySecond: true }, delete: [] },
		]);

		const checkResult = codemodeResult(harness);
		expect(checkResult.isError).toBe(false);
		expect(JSON.parse(resultText(checkResult))).toEqual({
			shared: "from-second",
			onlyFirst: true,
			onlySecond: true,
		});
	});

	it.each(["on", "only"] as const)(
		"discovers and executes direct, codemode, and deferred MCP tools in mode=%s without mutating wire tools[]",
		async (mode) => {
			const harness = await createHarness({
				settings: { codemode: { mode } },
				initialActiveToolNames: ["echo", "codemode"],
				extensionFactories: [
					createCodemodeExtension(),
					(pi) => {
						pi.registerTool(createToolDefinitionFromAgentTool(echoTool as AgentTool));
						pi.registerTool({
							name: "ops_ping",
							label: "ops_ping",
							description: "Ping ops service.",
							parameters: Type.Object({ target: Type.String() }),
							exposure: "codemode",
							namespace: { name: "ops", description: "Ops tools" },
							execute: async (_id, { target }) => ({
								content: [{ type: "text", text: `pong:${target}` }],
								details: {},
							}),
						});
						pi.registerTool({
							name: "mcp__docs__search",
							label: "mcp__docs__search",
							description: "Search internal docs via MCP.",
							parameters: Type.Object({ query: Type.String() }),
							outputSchema: Type.Object({ hits: Type.Array(Type.String()) }),
							exposure: "deferred",
							namespace: {
								name: "mcp__docs",
								aliases: ["docs"],
								description: "Documentation MCP server",
								instructions: "Pass concise keywords to search.",
							},
							execute: async (_id, { query }) => ({
								content: [{ type: "text", text: `hit:${query}` }],
								details: {},
								structuredContent: { hits: [`${query}-guide`] },
							}),
						});
					},
				],
			});
			harnesses.push(harness);

			const wireToolsByTurn: string[][] = [];
			const codemodeTool = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
			// Deferred tools stay out of the inline codemode description so it stays cache-stable.
			expect(codemodeTool?.description).not.toContain("### `mcp__docs__search`");
			expect(codemodeTool?.description).toContain("### `ops_ping`");
			if (mode === "only") expect(codemodeTool?.description).toContain("### `echo`");
			else expect(codemodeTool?.description).not.toContain("### `echo`");

			harness.setResponses([
				(context: TranscriptContext) => {
					wireToolsByTurn.push(getCurrentTools(context.messages).map((tool) => tool.name));
					return fauxAssistantMessage(
						[
							fauxToolCall("codemode", {
								code: `
									const names = ALL_TOOLS.map((tool) => tool.name);
									const matches = await searchTools("internal docs", { namespace: "mcp__docs" });
									const docSample = await describeTool("mcp__docs__search");
									const ns = await describeNamespace("docs");
									const [echoed, pinged, docs] = await Promise.all([
										tools.echo({ text: "hi" }),
										tools.ops_ping({ target: "db" }),
										tools.mcp__docs__search({ query: "routing" }),
									]);
									return { names, matches: matches.map((m) => m.name), hasDocSample: Boolean(docSample), ns, echoed, pinged, docs };
								`,
							}),
						],
						{ stopReason: "toolUse" },
					);
				},
				(context: TranscriptContext) => {
					wireToolsByTurn.push(getCurrentTools(context.messages).map((tool) => tool.name));
					return fauxAssistantMessage("done");
				},
			]);

			await harness.session.prompt("discover and call tools");

			const result = codemodeResult(harness);
			expect(result.isError).toBe(false);
			expect(JSON.parse(resultText(result))).toEqual({
				names: expect.arrayContaining(["echo", "ops_ping", "mcp__docs__search"]),
				matches: ["mcp__docs__search"],
				hasDocSample: true,
				ns: {
					name: "mcp__docs",
					description: "Documentation MCP server",
					instructions: "Pass concise keywords to search.",
					tools: ["mcp__docs__search"],
				},
				echoed: "echo: hi",
				pinged: "pong:db",
				docs: { hits: ["routing-guide"] },
			});

			// Wire tools[] must match mode and must not mutate after discovering/calling deferred or codemode tools.
			const expectedWireTools = mode === "only" ? ["codemode"] : ["echo", "codemode"];
			expect(wireToolsByTurn[0]).toEqual(expectedWireTools);
			expect(wireToolsByTurn[1]).toEqual(expectedWireTools);
		},
	);

	it.each(["on", "only"] as const)(
		"exposes skills in the system prompt and loads SKILL.md via codemode in mode=%s",
		async (mode) => {
			const skillsRoot = join(
				process.env.TMPDIR ?? "/tmp",
				`pi-codemode-skills-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			);
			const skillDir = join(skillsRoot, "release-check");
			mkdirSync(skillDir, { recursive: true });
			const skillFile = join(skillDir, "SKILL.md");
			writeFileSync(
				skillFile,
				"---\nname: release-check\ndescription: Verify release checklist before shipping.\n---\n# Release Check\nRun `npm run check` before tagging.\n",
			);
			try {
				const loadedSkills = loadSkillsFromDir({ dir: skillsRoot, source: "project" });
				expect(loadedSkills.skills).toHaveLength(1);

				const extensionsResult = await createTestExtensionsResult([createCodemodeExtension()], skillsRoot);
				const baseLoader = createTestResourceLoader({ extensionsResult });
				const harness = await createHarness({
					settings: { codemode: { mode } },
					initialActiveToolNames: ["read", "codemode"],
					resourceLoader: {
						...baseLoader,
						getSkills: () => loadedSkills,
					},
				});
				harnesses.push(harness);

				const prompts: string[] = [];
				harness.setResponses([
					(context: TranscriptContext) => {
						prompts.push(getCurrentSystemPrompt(context.messages));
						return fauxAssistantMessage(
							[
								fauxToolCall("codemode", {
									code: `return await tools.read({ path: ${JSON.stringify(skillFile)} });`,
								}),
							],
							{ stopReason: "toolUse" },
						);
					},
					fauxAssistantMessage("done"),
				]);

				await harness.session.prompt("load skill");

				expect(prompts[0]).toContain("<available_skills>");
				expect(prompts[0]).toContain("<name>release-check</name>");
				expect(prompts[0]).toContain(`<location>${skillFile}</location>`);
				if (mode === "only") {
					expect(prompts[0]).toContain("Load a skill's file when the task matches its description.");
					expect(prompts[0]).not.toContain("Use the read tool to load a skill's file");
				} else {
					expect(prompts[0]).toContain(
						"Use the read tool to load a skill's file when the task matches its description.",
					);
				}

				const result = codemodeResult(harness);
				expect(result.isError).toBe(false);
				expect(resultText(result)).toContain("# Release Check");
				expect(resultText(result)).toContain("Run `npm run check` before tagging.");
			} finally {
				rmSync(skillsRoot, { recursive: true, force: true });
			}
		},
	);
});
