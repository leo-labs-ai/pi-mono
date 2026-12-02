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
	// Opened groups, keyed by their first call: it stays the first call while the group grows.
	private readonly openRuns = new WeakSet<ToolExecutionComponent>();
	// The row the keyboard acts on, inside an opened group: a call, or one nested call of a Code Mode run.
	private focus: { head: ToolExecutionComponent; position: number } | undefined;
	// Groups as of the last render, oldest first. The keyboard acts on these.
	private groups: ToolExecutionComponent[][] = [];

	constructor(isExpanded: () => boolean, requestRender: () => void) {
		super();
		this.isExpanded = isExpanded;
		this.requestRender = requestRender;
	}

	/** The rows the keyboard walks in a group: each call, then the nested calls its row lists. */
	private static stops(group: ToolExecutionComponent[]): { tool: ToolExecutionComponent; call?: string }[] {
		return group.flatMap((tool) => [{ tool }, ...tool.getNestedCallIds().map((call) => ({ tool, call }))]);
	}

	/** Shows the focus on the nested call row, and nowhere else. */
	private markFocus(): void {
		const group = this.focus && this.groups.find((candidate) => candidate[0] === this.focus?.head);
		const stop = group && this.focus ? ToolActivityContainer.stops(group)[this.focus.position] : undefined;
		for (const tool of this.groups.flat()) tool.setFocusedNestedCall(stop?.tool === tool ? stop.call : undefined);
	}

	/** Moves keyboard focus to the next or previous call. The first move opens the newest group; moving past either end collapses it. */
	moveFocus(step: 1 | -1): void {
		if (this.isExpanded()) return;
		const focused = this.focus && this.groups.find((group) => group[0] === this.focus?.head);
		if (!this.focus || !focused) {
			const group = this.groups.at(-1);
			if (!group) return;
			this.openRuns.add(group[0]);
			this.focus = { head: group[0], position: step === 1 ? 0 : ToolActivityContainer.stops(group).length - 1 };
		} else {
			const position = this.focus.position + step;
			if (position < 0 || position >= ToolActivityContainer.stops(focused).length) {
				this.openRuns.delete(this.focus.head);
				this.focus = undefined;
			} else {
				this.focus = { head: this.focus.head, position };
			}
		}
		this.markFocus();
		this.requestRender();
	}

	/** Expands or collapses only the focused call or nested call. */
	toggleFocused(): void {
		if (this.isExpanded()) return;
		const group = this.focus && this.groups.find((candidate) => candidate[0] === this.focus?.head);
		const stop = group && this.focus ? ToolActivityContainer.stops(group)[this.focus.position] : undefined;
		if (!stop) return;
		if (stop.call) stop.tool.toggleNestedCall(stop.call);
		else stop.tool.setExpanded(!stop.tool.isExpanded());
		this.requestRender();
	}

	override render(width: number): string[] {
		if (this.isExpanded()) return super.render(width);
		const transcript = this.children;
		const visible: Component[] = [];
		const groups: ToolExecutionComponent[][] = [];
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
				groups.push(run.map(({ tool }) => tool));
				const open = this.openRuns.has(head);
				const hint = open
					? `click to collapse · ${keyHint("app.tools.next", "next call")} · ${keyHint("app.tools.previous", "previous")} · ${keyHint("app.tools.toggleCall", "expand call")}`
					: `click to open · ${keyHint("app.tools.next", "open group")} · ${keyHint("app.tools.expand", "expand all")}`;
				const summary = `${open ? "▾" : "▸"} ${label} · ${parts.join(", ")} · ${hint}`;
				visible.push(
					new MouseRegion(new Text(summary, 1, 1), (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						if (this.openRuns.delete(head)) {
							if (this.focus?.head === head) this.focus = undefined;
							this.markFocus();
						} else {
							this.openRuns.add(head);
						}
						this.requestRender();
						return { handled: true };
					}),
				);
				// An opened group lists its calls; each call then expands on its own, by click or keyboard.
				if (open) {
					run.forEach(({ tool }, index) => {
						const stop =
							this.focus?.head === head
								? ToolActivityContainer.stops(run.map((entry) => entry.tool))[this.focus.position]
								: undefined;
						if (stop?.tool === tool && !stop.call) {
							visible.push(new Text(theme.fg("accent", `  › call ${index + 1} of ${run.length}`), 0, 0));
						}
						visible.push(tool);
					});
				}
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
		this.groups = groups;
		this.children = visible;
		try {
			return super.render(width);
		} finally {
			this.children = transcript;
		}
	}
}
