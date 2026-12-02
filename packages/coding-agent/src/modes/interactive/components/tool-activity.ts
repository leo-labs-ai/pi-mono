import { type Component, Container, MouseRegion, Text, truncateToWidth } from "@leo-labs-ai/pi-tui";
import { formatToolDuration } from "../../../core/tools/render-utils.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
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
	private focus: { head: ToolExecutionComponent; tool: ToolExecutionComponent; call?: string } | undefined;
	// Groups as of the last render, oldest first. The keyboard acts on these.
	private groups: ToolExecutionComponent[][] = [];

	private readonly screenLines?: () => string[];
	private frame?: NodeJS.Timeout;

	constructor(isExpanded: () => boolean, requestRender: () => void, screenLines?: () => string[]) {
		super();
		this.screenLines = screenLines;
		this.isExpanded = isExpanded;
		this.requestRender = requestRender;
	}

	/** The rows the keyboard walks in a group: each call, then the nested calls its row lists. */
	private static stops(group: ToolExecutionComponent[]): { tool: ToolExecutionComponent; call?: string }[] {
		return group.flatMap((tool) => [{ tool }, ...tool.getNestedCallIds().map((call) => ({ tool, call }))]);
	}

	/** The focused row among a group's stops. A nested call that left the preview falls back to its call. */
	private static locate(
		stops: { tool: ToolExecutionComponent; call?: string }[],
		focus: NonNullable<ToolActivityContainer["focus"]>,
	): number {
		const exact = stops.findIndex((stop) => stop.tool === focus.tool && stop.call === focus.call);
		return exact >= 0 ? exact : stops.findIndex((stop) => stop.tool === focus.tool && stop.call === undefined);
	}

	/** Moves focus to the parent call when its focused nested call left the preview, so repeated keys act on the row shown as focused. */
	private reconcileFocus(): void {
		const group = this.focus && this.groups.find((candidate) => candidate[0] === this.focus?.head);
		if (!this.focus || !group || !this.focus.call) return;
		if (
			!ToolActivityContainer.stops(group).some(
				(stop) => stop.tool === this.focus?.tool && stop.call === this.focus.call,
			)
		) {
			this.focus = { head: this.focus.head, tool: this.focus.tool };
		}
	}

	/** Shows the focus on the nested call row, and nowhere else. */
	private markFocus(): void {
		const group = this.focus && this.groups.find((candidate) => candidate[0] === this.focus?.head);
		const stops = group ? ToolActivityContainer.stops(group) : [];
		const stop = this.focus ? stops[ToolActivityContainer.locate(stops, this.focus)] : undefined;
		for (const tool of this.groups.flat()) tool.setFocusedNestedCall(stop?.tool === tool ? stop.call : undefined);
	}

	/** Moves keyboard focus to the next or previous call. The first move opens the newest group; moving past either end collapses it. */
	moveFocus(step: 1 | -1): void {
		if (this.isExpanded()) return;
		this.reconcileFocus();
		const focused = this.focus && this.groups.find((group) => group[0] === this.focus?.head);
		if (!this.focus || !focused) {
			const group = this.groups.at(-1);
			if (!group) return;
			this.openRuns.add(group[0]);
			const stops = ToolActivityContainer.stops(group);
			const { tool, call } = stops[step === 1 ? 0 : stops.length - 1];
			this.focus = { head: group[0], tool, call };
		} else {
			const stops = ToolActivityContainer.stops(focused);
			const next = stops[ToolActivityContainer.locate(stops, this.focus) + step];
			if (!next) {
				this.openRuns.delete(this.focus.head);
				this.focus = undefined;
			} else {
				this.focus = { head: this.focus.head, tool: next.tool, call: next.call };
			}
		}
		this.markFocus();
		this.requestRender();
	}

	/** Expands or collapses only the focused call or nested call. */
	toggleFocused(): void {
		if (this.isExpanded()) return;
		this.reconcileFocus();
		const group = this.focus && this.groups.find((candidate) => candidate[0] === this.focus?.head);
		const stops = group ? ToolActivityContainer.stops(group) : [];
		const stop = this.focus ? stops[ToolActivityContainer.locate(stops, this.focus)] : undefined;
		if (!stop) return;
		if (stop.call) stop.tool.toggleNestedCall(stop.call);
		else stop.tool.setExpanded(!stop.tool.isExpanded());
		this.requestRender();
	}

	override render(width: number): string[] {
		clearTimeout(this.frame);
		if (this.isExpanded()) return super.render(width);
		const animate =
			this.screenLines &&
			process.stdout.isTTY &&
			process.env.NO_COLOR === undefined &&
			process.env.TERM !== "dumb" &&
			process.env.REDUCE_MOTION !== "1";
		const runningLabels: string[] = [];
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
				const phase = Math.floor(Date.now() / 100) % 20;
				const status =
					pending && animate
						? [...label].map((ch, i) => theme.fg(i === phase ? "accent" : "muted", ch)).join("")
						: label;
				const duration = run.reduce((sum, { activity }) => sum + (activity.durationMs ?? 0), 0);
				const prefix = `${open ? "▾" : "▸"} ${status}`;
				if (pending && animate) runningLabels.push(`${open ? "▾" : "▸"} ${label} ·`);
				const summary = truncateToWidth(
					`${prefix} · ${run.some(({ activity }) => activity.durationMs !== undefined) ? formatToolDuration(duration) : "—"} · ${parts.join(", ")}`,
					width,
				);
				visible.push(
					new MouseRegion(new Text(summary, 0, 0), (event) => {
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
					const stops = ToolActivityContainer.stops(run.map((entry) => entry.tool));
					const focused =
						this.focus?.head === head ? stops[ToolActivityContainer.locate(stops, this.focus)] : undefined;
					run.forEach(({ tool }, index) => {
						const stop = focused;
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
		// Layout also renders scrollback. Check the committed screen before arming one frame.
		if (runningLabels.length)
			queueMicrotask(() => {
				clearTimeout(this.frame);
				if (this.screenLines?.().some((line) => runningLabels.some((label) => stripAnsi(line).includes(label)))) {
					this.frame = setTimeout(this.requestRender, 100).unref();
				}
			});
		this.groups = groups;
		this.children = visible;
		try {
			return super.render(width);
		} finally {
			this.children = transcript;
		}
	}
}
