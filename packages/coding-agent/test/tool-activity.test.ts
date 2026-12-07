import type { TUI, TuiMouseEvent } from "@leo-labs-ai/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import { groupMotionEnabled, ToolActivityContainer } from "../src/modes/interactive/components/tool-activity.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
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
