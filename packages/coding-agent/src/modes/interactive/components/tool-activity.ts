import { type Component, Container, MouseRegion, Text } from "@leo-labs-ai/pi-tui";
import { theme } from "../theme/theme.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { keyHint } from "./keybinding-hints.ts";
import { ToolExecutionComponent } from "./tool-execution.ts";

const searchLabels = ["search", "searches"] as const;
const toolLabels = new Map<string, readonly [string, string]>([
	["bash", ["command", "commands"]],
	["read", ["read", "reads"]],
	["grep", searchLabels],
	["find", searchLabels],
	["web_search", ["web search", "web searches"]],
	["web_fetch", ["page", "pages"]],
	["skill", ["skill", "skills"]],
	["edit", ["edit", "edits"]],
	["write", ["write", "writes"]],
	["codemode", ["Code Mode run", "Code Mode runs"]],
]);

/** Projects the transcript without moving the live components or their mouse targets. */
export class ToolActivityContainer extends Container {
	private readonly isExpanded: () => boolean;
	private readonly requestRender: () => void;
	// Opened runs, keyed by their first call: it stays the first call while the run grows.
	private readonly openRuns = new WeakSet<ToolExecutionComponent>();

	constructor(isExpanded: () => boolean, requestRender: () => void) {
		super();
		this.isExpanded = isExpanded;
		this.requestRender = requestRender;
	}

	override render(width: number): string[] {
		if (this.isExpanded()) return super.render(width);
		const transcript = this.children;
		const visible: Component[] = [];
		let run: {
			tool: ToolExecutionComponent;
			activity: NonNullable<ReturnType<ToolExecutionComponent["getActivity"]>>;
		}[] = [];
		const flush = () => {
			if (run.length === 0) return;
			if (run.length === 1 && run[0].activity.name !== "codemode") {
				visible.push(run[0].tool);
			} else {
				const counts = new Map<readonly [string, string] | string, number>();
				let pending = 0;
				let failed = 0;
				for (const { activity } of run) {
					for (const name of [activity.name, ...activity.nested]) {
						const key = toolLabels.get(name) ?? name;
						counts.set(key, (counts.get(key) ?? 0) + 1);
					}
					pending += Number(activity.pending);
					failed += Number(activity.failed);
				}
				const parts = [...counts].map(
					([key, count]) => `${count} ${typeof key === "string" ? key : key[count === 1 ? 0 : 1]}`,
				);
				if (failed) parts.push(theme.fg("error", `${failed} failed`));
				const label = `${pending ? "Running" : "Ran"} ${run.length} ${run.length === 1 ? "tool" : "tools"}`;
				const head = run[0].tool;
				const open = this.openRuns.has(head);
				const hint = open ? "click to collapse" : `click to open · ${keyHint("app.tools.expand", "to expand all")}`;
				const summary = `${open ? "▾" : "▸"} ${label} · ${parts.join(", ")} · ${hint}`;
				visible.push(
					new MouseRegion(new Text(summary, 1, 1), (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						if (!this.openRuns.delete(head)) this.openRuns.add(head);
						this.requestRender();
						return { handled: true };
					}),
				);
				// An opened run lists its calls; each call then expands on its own through its own click target.
				if (open) for (const { tool } of run) visible.push(tool);
			}
			run = [];
		};
		for (const child of transcript) {
			const activity = child instanceof ToolExecutionComponent ? child.getActivity() : undefined;
			if (child instanceof ToolExecutionComponent && activity) {
				run.push({ tool: child, activity });
			} else if (!(child instanceof AssistantMessageComponent) || child.render(width).length > 0) {
				flush();
				visible.push(child);
			}
		}
		flush();
		this.children = visible;
		try {
			return super.render(width);
		} finally {
			this.children = transcript;
		}
	}
}
