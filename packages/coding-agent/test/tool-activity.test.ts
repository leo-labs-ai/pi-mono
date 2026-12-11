import type { AssistantMessage } from "@leo-labs-ai/pi-ai";
import type { TUI, TuiMouseEvent } from "@leo-labs-ai/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { groupMotionEnabled, ToolActivityContainer } from "../src/modes/interactive/components/tool-activity.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const WIDTH = 120;

function createRead(id: string, path: string, text: string): ToolExecutionComponent {
	const tool = new ToolExecutionComponent(
		"read",
		id,
		{ path },
		{},
		createReadToolDefinition(process.cwd()),
		{ requestRender: () => {} } as unknown as TUI,
		process.cwd(),
	);
	tool.updateResult({ content: [{ type: "text", text }], details: undefined, isError: false }, false);
	return tool;
}

function clickRow(container: ToolActivityContainer, needle: string): void {
	const lines = container.render(WIDTH);
	const y = lines.findIndex((line) => stripAnsi(line).includes(needle));
	expect(y).toBeGreaterThanOrEqual(0);
	const event: TuiMouseEvent = {
		type: "click",
		button: "left",
		x: 2,
		y,
		screenX: 2,
		screenY: y,
		width: WIDTH,
		height: lines.length,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
	};
	expect(container.handleMouse(event)?.handled).toBe(true);
}

function text(container: ToolActivityContainer): string {
	return stripAnsi(container.render(WIDTH).join("\n"));
}

describe("ToolActivityContainer", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	function createGroup() {
		let expanded = false;
		const container = new ToolActivityContainer(
			() => expanded,
			() => {},
		);
		const a = createRead("a", "alpha.txt", "ALPHA-BODY");
		const b = createRead("b", "beta.txt", "BETA-BODY");
		container.addChild(a);
		container.addChild(b);
		return {
			container,
			setExpanded: (value: boolean) => {
				expanded = value;
				for (const tool of [a, b]) tool.setExpanded(value);
			},
		};
	}

	test("opens one call of a group without opening its sibling, switches, and collapses", () => {
		const { container } = createGroup();
		expect(text(container)).toContain("Ran 2 tools");
		expect(text(container)).not.toContain("alpha.txt");

		clickRow(container, "Ran 2 tools");
		expect(text(container)).toContain("alpha.txt");
		expect(text(container)).toContain("beta.txt");
		expect(text(container)).not.toContain("ALPHA-BODY");

		clickRow(container, "alpha.txt");
		expect(text(container)).toContain("ALPHA-BODY");
		expect(text(container)).not.toContain("BETA-BODY");

		clickRow(container, "beta.txt");
		expect(text(container)).toContain("BETA-BODY");

		clickRow(container, "alpha.txt");
		expect(text(container)).not.toContain("ALPHA-BODY");
		expect(text(container)).toContain("BETA-BODY");
	});

	test("collapses the group and keeps global expansion", () => {
		const { container, setExpanded } = createGroup();
		clickRow(container, "Ran 2 tools");
		clickRow(container, "Ran 2 tools");
		expect(text(container)).not.toContain("alpha.txt");

		setExpanded(true);
		expect(text(container)).not.toContain("Ran 2 tools");
		expect(text(container)).toContain("ALPHA-BODY");
		expect(text(container)).toContain("BETA-BODY");
	});

	test("keyboard opens the group, expands one call, switches, and collapses", () => {
		const { container } = createGroup();
		text(container);

		container.moveFocus(1);
		expect(text(container)).toContain("call 1 of 2");
		expect(text(container)).toContain("alpha.txt");
		expect(text(container)).not.toContain("ALPHA-BODY");

		container.toggleFocused();
		expect(text(container)).toContain("ALPHA-BODY");
		expect(text(container)).not.toContain("BETA-BODY");

		container.moveFocus(1);
		container.toggleFocused();
		expect(text(container)).toContain("call 2 of 2");
		expect(text(container)).toContain("BETA-BODY");

		container.moveFocus(-1);
		container.toggleFocused();
		expect(text(container)).not.toContain("ALPHA-BODY");
		expect(text(container)).toContain("BETA-BODY");

		container.moveFocus(-1);
		expect(text(container)).toContain("Ran 2 tools");
		expect(text(container)).not.toContain("alpha.txt");
	});

	test("keyboard focus keys do nothing while all calls are expanded", () => {
		const { container, setExpanded } = createGroup();
		text(container);
		container.moveFocus(1);
		text(container);
		setExpanded(true);
		text(container);

		container.toggleFocused();
		container.moveFocus(1);
		expect(text(container)).toContain("ALPHA-BODY");
		expect(text(container)).toContain("BETA-BODY");
	});
});

describe("ToolActivityContainer nested Code Mode calls", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	// The long argument tail only shows when the call row is opened.
	const nestedCalls = (names: string[]) =>
		names.map((name) => ({
			id: `call/${name}`,
			name: "read",
			args: JSON.stringify({ path: `/tmp/${name}${"x".repeat(85)}TAIL${name}` }),
			status: "ok" as const,
			durationMs: 5,
		}));

	function createRun(names = ["A", "B", "C"], running = false) {
		const calls = nestedCalls(names);
		const tool = new ToolExecutionComponent(
			"codemode",
			"cm",
			{ code: "" },
			{},
			{ ...codemodeRenderers } as never,
			{ requestRender: () => {} } as unknown as TUI,
			process.cwd(),
		);
		const setCalls = (list: typeof calls) =>
			tool.updateResult(
				{ content: [{ type: "text", text: "done" }], details: { calls: list }, isError: false },
				false,
			);
		if (!running) setCalls(calls);
		const container = new ToolActivityContainer(
			() => false,
			() => {},
		);
		container.addChild(tool);
		return Object.assign(container, { setCalls, nestedCalls });
	}

	// #710: the group opens, but the script title ignored clicks until the first result.
	test("opens a running script before its first result", () => {
		const container = createRun([], true);
		clickRow(container, "Running 1 tool");
		clickRow(container, "codemode");
		expect((container.children[0] as ToolExecutionComponent).isExpanded()).toBe(true);
	});

	test("terminal, settings and environment control shimmer", () => {
		expect(groupMotionEnabled(true, false, { NO_COLOR: "" })).toBe(true);
		expect(groupMotionEnabled(false, false, {})).toBe(false);
		expect(groupMotionEnabled(true, true, {})).toBe(false);
		expect(groupMotionEnabled(true, false, { REDUCE_MOTION: "1" })).toBe(false);
		expect(groupMotionEnabled(true, false, { NO_COLOR: "1" })).toBe(false);
	});

	// PR #711 review: fullscreen paints a scrollbar glyph into the last column of each row.
	test("a summary row with a trailing scrollbar still schedules frames", async () => {
		vi.useFakeTimers();
		try {
			let animate = true;
			let screen: string[] = [];
			const draw = vi.fn();
			const container = new ToolActivityContainer(
				() => false,
				draw,
				() => screen,
				() => animate,
			);
			const run = createRun([], true);
			container.addChild(run.children[0]);
			const withScrollbar = (lines: string[]) => lines.map((line) => `${stripAnsi(line).padEnd(WIDTH - 1)}│`);
			vi.setSystemTime(0);
			screen = withScrollbar(container.render(WIDTH));
			await Promise.resolve();
			vi.advanceTimersByTime(180);
			expect(draw).toHaveBeenCalledTimes(1);

			animate = false;
			screen = withScrollbar(container.render(WIDTH));
			await Promise.resolve();
			vi.advanceTimersByTime(999);
			expect(draw).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(1);
			expect(draw).toHaveBeenCalledTimes(2);

			// A summary as wide as the screen loses its last cell to the scrollbar.
			const narrow = 24;
			screen = container.render(narrow).map((line) => `${stripAnsi(line).slice(0, narrow - 1)}│`);
			await Promise.resolve();
			vi.advanceTimersByTime(1000);
			expect(draw).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});

	test("only a visible running label schedules another frame", async () => {
		vi.useFakeTimers();
		let animate = true;
		try {
			let expanded = false;
			let screen: string[] = [];
			const draw = vi.fn();
			const container = new ToolActivityContainer(
				() => expanded,
				draw,
				() => screen,
				() => animate,
			);
			const run = createRun([], true);
			container.addChild(run.children[0]);
			vi.setSystemTime(0);
			screen = container.render(WIDTH);
			await Promise.resolve();
			vi.advanceTimersByTime(180);
			expect(draw).toHaveBeenCalledTimes(1);
			const second = container.render(WIDTH);
			expect(second).not.toEqual(screen);
			expect(second.map(stripAnsi)).toEqual(screen.map(stripAnsi));
			screen = [];
			await Promise.resolve();
			expect(vi.getTimerCount()).toBe(0);
			animate = false;
			const tool = run.children[0] as ToolExecutionComponent;
			tool.markExecutionStarted();
			tool.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
			screen = container.render(WIDTH);
			await Promise.resolve();
			vi.advanceTimersByTime(999);
			expect(draw).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(1);
			expect(draw).toHaveBeenCalledTimes(2);
			expect(text(container)).toContain("1.0s");
			expanded = true;
			screen = container.render(WIDTH);
			await Promise.resolve();
			vi.advanceTimersByTime(1000);
			expect(draw).toHaveBeenCalledTimes(3);
			expect(text(container)).toContain("Elapsed 2.0s");
			run.setCalls([]);
			screen = container.render(WIDTH);
			await Promise.resolve();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("collapses even a short run to one row at wide and narrow widths", () => {
		const container = createRun();
		expect(container.render(WIDTH).map((line) => stripAnsi(line).trim())).toEqual([
			"▸ Ran 1 tool · — · 1 Code Mode run, 3 reads",
		]);
		expect(container.render(18)).toHaveLength(1);
		clickRow(container, "Ran 1 tool");
		expect(text(container)).toContain("/tmp/A");
	});

	test("keyboard opens one nested call, then a sibling, and collapses the first", () => {
		const container = createRun();
		text(container);
		container.moveFocus(1);
		container.moveFocus(1);
		expect(text(container)).toContain("› ✓ read");
		expect(text(container)).not.toContain("TAILA");

		container.toggleFocused();
		expect(text(container)).toContain("TAILA");
		expect(text(container)).not.toContain("TAILB");

		container.moveFocus(1);
		container.toggleFocused();
		expect(text(container)).toContain("TAILA");
		expect(text(container)).toContain("TAILB");
		expect(text(container)).not.toContain("TAILC");

		container.moveFocus(-1);
		container.toggleFocused();
		expect(text(container)).not.toContain("TAILA");
		expect(text(container)).toContain("TAILB");
	});

	test("a click opens one nested call and leaves its siblings", () => {
		const container = createRun();
		clickRow(container, "Ran 1 tool");
		clickRow(container, "/tmp/C");
		expect(text(container)).toContain("TAILC");
		expect(text(container)).not.toContain("TAILA");
		expect(text(container)).not.toContain("TAILB");
	});

	test("a nested call collapses inside a run opened on its own", () => {
		const container = createRun();
		text(container);
		container.moveFocus(1);
		container.toggleFocused();
		expect(text(container)).toContain("TAILA");
		expect(text(container)).toContain("TAILB");

		container.moveFocus(1);
		expect(text(container)).toContain("› ✓ read");
		container.toggleFocused();
		expect(text(container)).not.toContain("TAILA");
		expect(text(container)).toContain("TAILB");
	});

	test("keyboard focus stays on the same nested call when the preview shifts", () => {
		const names = Array.from({ length: 9 }, (_, index) => String.fromCharCode(65 + index));
		const container = createRun(names);
		text(container);
		// Stops: the run, then the 8 listed calls B..I; the third nested stop is D.
		for (let step = 0; step < 4; step++) container.moveFocus(1);
		container.setCalls(container.nestedCalls([...names, "J"]));
		container.toggleFocused();
		const shown = text(container);
		expect(shown).toContain("TAILD");
		expect(shown).not.toContain("TAILE");
		expect(shown).not.toContain("TAILC");
	});

	test("repeated toggles act on the parent once its focused nested call left the preview", () => {
		const names = Array.from({ length: 9 }, (_, index) => String.fromCharCode(65 + index));
		const container = createRun(names);
		text(container);
		for (let step = 0; step < 2; step++) container.moveFocus(1);
		container.setCalls(container.nestedCalls([...names, "J"]));
		container.toggleFocused();
		expect(text(container)).toContain("TAILB");
		container.toggleFocused();
		expect(text(container)).not.toContain("TAILB");
	});
});

function createAssistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "stopReason" | "errorMessage">> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: overrides.stopReason ?? "stop",
		...(overrides.errorMessage !== undefined ? { errorMessage: overrides.errorMessage } : {}),
		timestamp: Date.now(),
	};
}

function createPendingRead(id: string, path: string): ToolExecutionComponent {
	const tool = new ToolExecutionComponent(
		"read",
		id,
		{ path },
		{},
		createReadToolDefinition(process.cwd()),
		{ requestRender: () => {} } as unknown as TUI,
		process.cwd(),
	);
	tool.markExecutionStarted();
	return tool;
}

function createCodemodeRun(id: string, nestedNames: string[]): ToolExecutionComponent {
	const tool = new ToolExecutionComponent(
		"codemode",
		id,
		{ code: "" },
		{},
		{ ...codemodeRenderers } as never,
		{ requestRender: () => {} } as unknown as TUI,
		process.cwd(),
	);
	tool.updateResult(
		{
			content: [{ type: "text", text: "done" }],
			details: {
				calls: nestedNames.map((name, i) => ({
					id: `${id}/nested-${i}`,
					name,
					args: JSON.stringify({ path: `/tmp/${name}-${i}.ts` }),
					status: "ok" as const,
					durationMs: 5,
				})),
			},
			isError: false,
		},
		false,
	);
	return tool;
}

describe("ToolActivityContainer thinking and tool grouping", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("collapses multi-turn thinking and tool bursts into one group while keeping final prose visible", () => {
		const container = new ToolActivityContainer(
			() => false,
			() => {},
		);
		container.addChild(new UserMessageComponent("Inspect the project"));
		// Turn 1: thinking + 3 tools
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "Step 1: inspect first three files" },
						{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
						{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b.ts" } },
						{ type: "toolCall", id: "c3", name: "read", arguments: { path: "c.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createRead("c1", "a.ts", "A"));
		container.addChild(createRead("c2", "b.ts", "B"));
		container.addChild(createRead("c3", "c.ts", "C"));
		// Turn 2: thinking + 1 codemode tool (with 2 nested reads)
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "Step 2: run Code Mode" },
						{ type: "toolCall", id: "c4", name: "codemode", arguments: { code: "" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createCodemodeRun("c4", ["read", "read"]));
		// Turn 3: thinking + 3 tools
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "Step 3: inspect three more files" },
						{ type: "toolCall", id: "c5", name: "read", arguments: { path: "d.ts" } },
						{ type: "toolCall", id: "c6", name: "read", arguments: { path: "e.ts" } },
						{ type: "toolCall", id: "c7", name: "read", arguments: { path: "f.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createRead("c5", "d.ts", "D"));
		container.addChild(createRead("c6", "e.ts", "E"));
		container.addChild(createRead("c7", "f.ts", "F"));
		// Turn 4: thinking + 1 running tool
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "Step 4: final check" },
						{ type: "toolCall", id: "c8", name: "read", arguments: { path: "g.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		const runningTool = createPendingRead("c8", "g.ts");
		container.addChild(runningTool);

		// While Turn 4's tool is running: ONE live collapsed row, no stray Thinking... rows, no leaked thinking text.
		const liveCollapsed = text(container);
		expect(liveCollapsed.match(/[▸▾] /g)).toHaveLength(1);
		expect(liveCollapsed).toContain("▸ Running 8 tools");
		expect(liveCollapsed).toContain("9 reads");
		expect(liveCollapsed).toContain("1 Code Mode run");
		expect(liveCollapsed).toContain("4 thoughts");
		expect(liveCollapsed).not.toContain("Thinking...");
		expect(liveCollapsed).not.toContain("Step 1:");

		// Complete Turn 4's tool and append Turn 5 (thinking + final prose).
		runningTool.updateResult({ content: [{ type: "text", text: "G" }], details: undefined, isError: false }, false);
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage([
					{ type: "thinking", thinking: "Step 5: synthesize final answer" },
					{ type: "text", text: "Final summary answer." },
				]),
				true,
			),
		);

		const settledCollapsed = text(container);
		expect(settledCollapsed.match(/[▸▾] /g)).toHaveLength(1);
		expect(settledCollapsed).toContain("▸ Ran 8 tools");
		expect(settledCollapsed).toContain("5 thoughts");
		expect(settledCollapsed).toContain("Final summary answer.");
		expect(settledCollapsed).not.toContain("Thinking...");
		expect(settledCollapsed).not.toContain("Step 5:");

		// Opening the group reveals chronological thinking (still hidden as Thinking...) and tool rows before final prose.
		clickRow(container, "Ran 8 tools");
		const opened = text(container);
		expect(opened).toContain("▾ Ran 8 tools");
		expect(opened.match(/Thinking\.\.\./g)).toHaveLength(5);
		expect(opened).not.toContain("Step 1:");
		expect(opened.indexOf("Thinking...")).toBeLessThan(opened.indexOf("a.ts"));
		expect(opened.indexOf("a.ts")).toBeLessThan(opened.indexOf("d.ts"));
		expect(opened.indexOf("g.ts")).toBeLessThan(opened.indexOf("Final summary answer."));

		// Clicking one thinking row expands only that thinking step.
		clickRow(container, "Thinking...");
		const expandedFirstThought = text(container);
		expect(expandedFirstThought).toContain("Step 1: inspect first three files");
		expect(expandedFirstThought).not.toContain("Step 2: run Code Mode");
	});

	test("keeps calls on either side of prose within a single provider message", () => {
		let expanded = false;
		const container = new ToolActivityContainer(
			() => expanded,
			() => {},
		);
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "First thought" },
						{ type: "toolCall", id: "a", name: "read", arguments: { path: "alpha.txt" } },
						{ type: "text", text: "Interleaved prose" },
						{ type: "thinking", thinking: "Second thought" },
						{ type: "toolCall", id: "b", name: "read", arguments: { path: "beta.txt" } },
					],
					{ stopReason: "length" },
				),
			),
		);
		container.addChild(createRead("a", "alpha.txt", "ALPHA"));
		container.addChild(createRead("b", "beta.txt", "BETA"));

		expect(text(container)).toMatch(
			/Ran 1 tool[^\n]*1 thought.*Interleaved prose.*Ran 1 tool[^\n]*1 thought.*Response was truncated/s,
		);
		clickRow(container, "Ran 1 tool");
		expect(text(container)).toMatch(/First thought.*alpha\.txt.*Interleaved prose.*▸ Ran 1 tool/s);
		expanded = true;
		expect(text(container)).toMatch(
			/First thought.*alpha\.txt.*Interleaved prose.*Second thought.*beta\.txt.*Response was truncated/s,
		);
	});

	test("uses explicit visible assistant prose and user turns as boundaries in exact chronological order", () => {
		const container = new ToolActivityContainer(
			() => false,
			() => {},
		);
		container.addChild(new UserMessageComponent("First question"));
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "T1" },
						{ type: "toolCall", id: "t1", name: "read", arguments: { path: "one.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createRead("t1", "one.ts", "ONE"));
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "T2" },
						{ type: "text", text: "Interim visible update." },
						{ type: "thinking", thinking: "T3" },
						{ type: "toolCall", id: "t2", name: "read", arguments: { path: "two.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createRead("t2", "two.ts", "TWO"));
		container.addChild(new UserMessageComponent("Second question"));
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "T4" },
						{ type: "toolCall", id: "t3", name: "read", arguments: { path: "three.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createRead("t3", "three.ts", "THREE"));

		const rendered = text(container);
		expect(rendered.match(/▸ Ran 1 tool/g)).toHaveLength(3);
		expect(rendered).toContain("Interim visible update.");
		expect(rendered.indexOf("First question")).toBeLessThan(rendered.indexOf("Interim visible update."));
		expect(rendered.indexOf("Interim visible update.")).toBeLessThan(rendered.indexOf("Second question"));
	});

	test("projects live streaming thinking status and settles cleanly into final prose", async () => {
		vi.useFakeTimers();
		try {
			let screen: string[] = [];
			const draw = vi.fn();
			const container = new ToolActivityContainer(
				() => false,
				draw,
				() => screen,
				() => true,
			);
			container.addChild(createRead("r1", "a.ts", "A"));
			container.addChild(createRead("r2", "b.ts", "B"));

			const streamingAssistant = new AssistantMessageComponent(undefined, true);
			container.addChild(streamingAssistant);
			// Empty streaming message does not split the group.
			streamingAssistant.updateContent(createAssistantMessage([]), true);
			expect(text(container)).toContain("▸ Ran 2 tools");

			// Streaming thinking flips summary live with shimmer.
			streamingAssistant.updateContent(
				createAssistantMessage([{ type: "thinking", thinking: "Streaming thought..." }]),
				true,
			);
			vi.setSystemTime(0);
			screen = container.render(WIDTH);
			expect(stripAnsi(screen.join("\n"))).toContain("▸ Thinking · Ran 2 tools");
			expect(stripAnsi(screen.join("\n"))).toContain("1 thought");
			await Promise.resolve();
			vi.advanceTimersByTime(180);
			expect(draw).toHaveBeenCalledTimes(1);

			// Final prose arrives and stream ends: timer stops, summary settles, prose visible below.
			streamingAssistant.updateContent(
				createAssistantMessage([
					{ type: "thinking", thinking: "Streaming thought..." },
					{ type: "text", text: "Done streaming." },
				]),
				false,
			);
			screen = container.render(WIDTH);
			await Promise.resolve();
			expect(vi.getTimerCount()).toBe(0);
			const settled = stripAnsi(screen.join("\n"));
			expect(settled).toContain("▸ Ran 2 tools");
			expect(settled).toContain("1 thought");
			expect(settled).toContain("Done streaming.");
		} finally {
			vi.useRealTimers();
		}
	});

	test("respects hideThinkingBlock, empty hiddenThinkingLabel, and never leaks redacted thinking", () => {
		let expanded = false;
		const container = new ToolActivityContainer(
			() => expanded,
			() => {},
		);
		const assistant = new AssistantMessageComponent(
			createAssistantMessage(
				[
					{
						type: "thinking",
						thinking: "RAW_REDACTED_SECRET",
						thinkingSignature: "OPAQUE_SIG_SECRET",
						redacted: true,
					},
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "secret.ts" } },
				],
				{ stopReason: "toolUse" },
			),
			true,
		);
		const tool = createRead("r1", "secret.ts", "BODY");
		container.addChild(assistant);
		container.addChild(tool);

		// Collapsed: no secret leakage.
		const collapsed = text(container);
		expect(collapsed).toContain("▸ Ran 1 tool");
		expect(collapsed).toContain("1 thought");
		expect(collapsed).not.toContain("RAW_REDACTED_SECRET");
		expect(collapsed).not.toContain("OPAQUE_SIG_SECRET");

		// Ctrl+T controls the thinking rows, but does not itself open a collapsed group.
		assistant.setHideThinkingBlock(false);
		const collapsedWithThinkingEnabled = text(container);
		expect(collapsedWithThinkingEnabled).toContain("▸ Ran 1 tool");
		expect(collapsedWithThinkingEnabled).not.toContain("[Reasoning redacted]");
		assistant.setHideThinkingBlock(true);

		// Open group & reveal thinking via keyboard Alt+J / Alt+O: shows only placeholder.
		container.moveFocus(1);
		expect(text(container)).toContain("thinking 1 of 1");
		expect(text(container)).toContain("Thinking...");
		container.toggleFocused();
		const revealed = text(container);
		expect(revealed).toContain("[Reasoning redacted]");
		expect(revealed).not.toContain("RAW_REDACTED_SECRET");
		expect(revealed).not.toContain("OPAQUE_SIG_SECRET");

		// Global Ctrl+T hideThinkingBlock toggle clears override and stays safe.
		assistant.setHideThinkingBlock(false);
		const visibleGlobal = text(container);
		expect(visibleGlobal).toContain("[Reasoning redacted]");
		expect(visibleGlobal).not.toContain("RAW_REDACTED_SECRET");

		// Empty hiddenThinkingLabel hides hidden thinking completely.
		assistant.setHiddenThinkingLabel("");
		assistant.setHideThinkingBlock(true);
		const hiddenEmpty = text(container);
		expect(hiddenEmpty).not.toContain("Thinking...");
		expect(hiddenEmpty).not.toContain("thought");

		// Ctrl+O global expand respects hideThinkingBlock.
		assistant.setHiddenThinkingLabel("Thinking...");
		expanded = true;
		tool.setExpanded(true);
		const globalExpanded = text(container);
		expect(globalExpanded).toContain("Thinking...");
		expect(globalExpanded).toContain("BODY");
		expect(globalExpanded).not.toContain("RAW_REDACTED_SECRET");
	});

	test("supports keyboard Alt+J/K/O across thinking, tools, separate groups, and resets on clear()", () => {
		const container = new ToolActivityContainer(
			() => false,
			() => {},
		);
		// Group 1 (Turn 1)
		container.addChild(new UserMessageComponent("Turn 1"));
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "Turn 1 thought" },
						{ type: "toolCall", id: "t1", name: "read", arguments: { path: "t1.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createRead("t1", "t1.ts", "T1-BODY"));
		// Group 2 (Turn 2)
		container.addChild(new UserMessageComponent("Turn 2"));
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "Turn 2 thought" },
						{ type: "toolCall", id: "t2", name: "read", arguments: { path: "t2.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(createRead("t2", "t2.ts", "T2-BODY"));

		text(container);
		// Alt+J opens newest group (Turn 2) on its first stop (thinking).
		container.moveFocus(1);
		expect(text(container)).toContain("thinking 1 of 1");
		expect(text(container)).toContain("t2.ts");
		expect(text(container)).not.toContain("t1.ts");

		// Alt+O expands focused thinking stop only.
		container.toggleFocused();
		expect(text(container)).toContain("Turn 2 thought");
		expect(text(container)).not.toContain("T2-BODY");

		// Alt+J moves to tool stop; Alt+O expands tool.
		container.moveFocus(1);
		expect(text(container)).toContain("call 1 of 1");
		container.toggleFocused();
		expect(text(container)).toContain("T2-BODY");

		// Alt+K back to thinking, then Alt+K crosses into Turn 1's group (collapsing Turn 2).
		container.moveFocus(-1);
		container.moveFocus(-1);
		const onTurn1 = text(container);
		expect(onTurn1).toContain("t1.ts");
		expect(onTurn1).not.toContain("t2.ts");

		// clear() resets focus and groups cleanly (e.g. /new or session reload).
		container.clear();
		expect(text(container)).toBe("");
		container.moveFocus(1);
		container.toggleFocused();
		expect(text(container)).toBe("");
	});

	test("surfaces aborted and error status outside the group while keeping preceding activity grouped", () => {
		const container = new ToolActivityContainer(
			() => false,
			() => {},
		);
		const failedTool = createRead("f1", "bad.ts", "ENOENT");
		failedTool.updateResult(
			{ content: [{ type: "text", text: "ENOENT" }], details: undefined, isError: true },
			false,
		);
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage(
					[
						{ type: "thinking", thinking: "Trying bad file" },
						{ type: "toolCall", id: "f1", name: "read", arguments: { path: "bad.ts" } },
					],
					{ stopReason: "toolUse" },
				),
				true,
			),
		);
		container.addChild(failedTool);
		container.addChild(
			new AssistantMessageComponent(
				createAssistantMessage([{ type: "thinking", thinking: "Stopping after error" }], {
					stopReason: "aborted",
					errorMessage: "Operation aborted",
				}),
				true,
			),
		);

		const rendered = text(container);
		expect(rendered).toContain("▸ Ran 1 tool");
		expect(rendered).toContain("2 thoughts");
		expect(rendered).toContain("1 failed");
		expect(rendered).toContain("Operation aborted");
	});
});
