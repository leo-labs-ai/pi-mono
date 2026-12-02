import type { TUI, TuiMouseEvent } from "@leo-labs-ai/pi-tui";
import { beforeAll, describe, expect, test } from "vitest";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import { ToolActivityContainer } from "../src/modes/interactive/components/tool-activity.ts";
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
	function createRun() {
		const pad = "x".repeat(85);
		const calls = ["A", "B", "C"].map((name) => ({
			id: `call/${name}`,
			name: "read",
			args: JSON.stringify({ path: `/tmp/${name}${pad}TAIL${name}` }),
			status: "ok" as const,
			durationMs: 5,
		}));
		const tool = new ToolExecutionComponent(
			"codemode",
			"cm",
			{ code: "" },
			{},
			{ ...codemodeRenderers } as never,
			{ requestRender: () => {} } as unknown as TUI,
			process.cwd(),
		);
		tool.updateResult({ content: [{ type: "text", text: "done" }], details: { calls }, isError: false }, false);
		const container = new ToolActivityContainer(
			() => false,
			() => {},
		);
		container.addChild(tool);
		return container;
	}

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
});
