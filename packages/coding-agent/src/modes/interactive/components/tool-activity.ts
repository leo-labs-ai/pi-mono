import { type Component, Container, MouseRegion, Spacer, Text, truncateToWidth } from "@leo-labs-ai/pi-tui";
import { formatToolDuration } from "../../../core/tools/render-utils.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { type AssistantActivitySegment, AssistantMessageComponent } from "./assistant-message.ts";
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

type ToolActivity = NonNullable<ReturnType<ToolExecutionComponent["getActivity"]>>;
type ThinkingSegment = Extract<AssistantActivitySegment, { kind: "thinking" }>;

type GroupEntry = { kind: "tool"; tool: ToolExecutionComponent; activity: ToolActivity } | ThinkingSegment;

type GroupHead =
	| { kind: "tool"; component: ToolExecutionComponent; runIndex: -1 }
	| { kind: "thinking"; component: AssistantMessageComponent; runIndex: number };

type GroupStop =
	| { kind: "tool"; tool: ToolExecutionComponent; call?: string }
	| { kind: "thinking"; assistant: AssistantMessageComponent; runIndex: number };

interface ActivityGroup {
	head: GroupHead;
	entries: GroupEntry[];
}

type ProjectedNode =
	| { kind: "group"; group: ActivityGroup }
	| { kind: "entry"; entry: GroupEntry }
	| { kind: "content"; assistant: AssistantMessageComponent; component: Component }
	| { kind: "other"; component: Component };

function entryHead(entry: GroupEntry): GroupHead {
	return entry.kind === "tool"
		? { kind: "tool", component: entry.tool, runIndex: -1 }
		: { kind: "thinking", component: entry.assistant, runIndex: entry.runIndex };
}

function sameHead(a: GroupHead, b: GroupHead): boolean {
	return a.component === b.component && a.runIndex === b.runIndex;
}

function sameStop(a: GroupStop, b: GroupStop): boolean {
	if (a.kind === "tool" && b.kind === "tool") {
		return a.tool === b.tool && a.call === b.call;
	}
	if (a.kind === "thinking" && b.kind === "thinking") {
		return a.assistant === b.assistant && a.runIndex === b.runIndex;
	}
	return false;
}

function shouldGroup(run: readonly GroupEntry[]): boolean {
	let toolCount = 0;
	let thinkingCount = 0;
	let hasCodemode = false;
	for (const entry of run) {
		if (entry.kind === "tool") {
			toolCount++;
			if (entry.activity.name === "codemode") hasCodemode = true;
		} else {
			thinkingCount++;
		}
	}
	return toolCount >= 2 || hasCodemode || (toolCount >= 1 && thinkingCount >= 1) || thinkingCount >= 2;
}

export function groupMotionEnabled(tty: boolean | undefined, reduced: boolean, env: NodeJS.ProcessEnv): boolean {
	return tty === true && !reduced && env.REDUCE_MOTION !== "1" && !env.NO_COLOR && env.TERM !== "dumb";
}

/** Projects the transcript without moving the live components or their mouse targets. */
export class ToolActivityContainer extends Container {
	private readonly isExpanded: () => boolean;
	private readonly requestRender: () => void;
	// Opened groups, keyed by their first entry (tool component or assistant thinking run index).
	private readonly openRuns = new WeakMap<Component, Set<number>>();
	// The row the keyboard acts on, inside an opened group: a thinking step, a tool call, or a nested Code Mode call.
	private focus: { head: GroupHead; stop: GroupStop } | undefined;
	// Groups as of the last render, oldest first. The keyboard acts on these.
	private groups: ActivityGroup[] = [];

	private readonly screenLines?: () => string[];
	private readonly animate: () => boolean;
	private frame?: NodeJS.Timeout;

	constructor(
		isExpanded: () => boolean,
		requestRender: () => void,
		screenLines?: () => string[],
		animate = () => false,
	) {
		super();
		this.screenLines = screenLines;
		this.animate = animate;
		this.isExpanded = isExpanded;
		this.requestRender = requestRender;
	}

	override clear(): void {
		clearTimeout(this.frame);
		this.frame = undefined;
		this.focus = undefined;
		this.groups = [];
		super.clear();
	}

	private isHeadOpen(head: GroupHead): boolean {
		return this.openRuns.get(head.component)?.has(head.runIndex) ?? false;
	}

	private openHead(head: GroupHead): void {
		let set = this.openRuns.get(head.component);
		if (!set) {
			set = new Set<number>();
			this.openRuns.set(head.component, set);
		}
		set.add(head.runIndex);
	}

	private closeHead(head: GroupHead): boolean {
		const set = this.openRuns.get(head.component);
		if (!set) return false;
		const deleted = set.delete(head.runIndex);
		if (set.size === 0) this.openRuns.delete(head.component);
		return deleted;
	}

	/** The rows the keyboard walks in a group: chronological thinking runs, tool calls, and nested Code Mode calls. */
	private static stops(entries: readonly GroupEntry[]): GroupStop[] {
		return entries.flatMap<GroupStop>((entry) =>
			entry.kind === "thinking"
				? [{ kind: "thinking", assistant: entry.assistant, runIndex: entry.runIndex }]
				: [
						{ kind: "tool", tool: entry.tool },
						...entry.tool.getNestedCallIds().map<GroupStop>((call) => ({ kind: "tool", tool: entry.tool, call })),
					],
		);
	}

	/** The focused row among a group's stops. A nested call that left the preview falls back to its parent tool call. */
	private static locate(stops: readonly GroupStop[], target: GroupStop): number {
		const exact = stops.findIndex((stop) => sameStop(stop, target));
		if (exact >= 0 || target.kind !== "tool") return exact;
		return stops.findIndex((stop) => stop.kind === "tool" && stop.tool === target.tool && stop.call === undefined);
	}

	/** Moves focus to the parent call when its focused nested call left the preview, so repeated keys act on the row shown as focused. */
	private reconcileFocus(): void {
		const focus = this.focus;
		if (!focus) return;
		const group = this.groups.find((candidate) => sameHead(candidate.head, focus.head));
		if (!group) return;
		const stops = ToolActivityContainer.stops(group.entries);
		if (stops.some((stop) => sameStop(stop, focus.stop))) return;
		if (focus.stop.kind === "tool" && focus.stop.call) {
			this.focus = { head: focus.head, stop: { kind: "tool", tool: focus.stop.tool } };
		} else if (stops.length > 0) {
			this.focus = { head: focus.head, stop: stops[0] };
		} else {
			this.focus = undefined;
		}
	}

	/** Shows the focus on the nested call row, and nowhere else. */
	private markFocus(): void {
		const group = this.focus && this.groups.find((candidate) => sameHead(candidate.head, this.focus!.head));
		const stops = group ? ToolActivityContainer.stops(group.entries) : [];
		const stop = this.focus ? stops[ToolActivityContainer.locate(stops, this.focus.stop)] : undefined;
		for (const g of this.groups) {
			for (const entry of g.entries) {
				if (entry.kind === "tool") {
					entry.tool.setFocusedNestedCall(
						stop?.kind === "tool" && stop.tool === entry.tool ? stop.call : undefined,
					);
				}
			}
		}
	}

	/** Moves keyboard focus to the next or previous entry. The first move opens the newest group; moving past an end switches to the adjacent group or collapses it. */
	moveFocus(step: 1 | -1): void {
		if (this.isExpanded()) return;
		this.reconcileFocus();
		const groupIndex = this.focus
			? this.groups.findIndex((candidate) => sameHead(candidate.head, this.focus!.head))
			: -1;
		const focused = groupIndex >= 0 ? this.groups[groupIndex] : undefined;
		if (!this.focus || !focused) {
			const group = this.groups.at(-1);
			if (!group) return;
			const stops = ToolActivityContainer.stops(group.entries);
			if (stops.length === 0) return;
			this.openHead(group.head);
			this.focus = { head: group.head, stop: stops[step === 1 ? 0 : stops.length - 1] };
		} else {
			const stops = ToolActivityContainer.stops(focused.entries);
			const nextIndex = ToolActivityContainer.locate(stops, this.focus.stop) + step;
			if (nextIndex < 0 || nextIndex >= stops.length) {
				this.closeHead(this.focus.head);
				const nextGroup = this.groups[groupIndex + step];
				const nextStops = nextGroup ? ToolActivityContainer.stops(nextGroup.entries) : [];
				if (nextGroup && nextStops.length > 0) {
					this.openHead(nextGroup.head);
					this.focus = { head: nextGroup.head, stop: nextStops[step === 1 ? 0 : nextStops.length - 1] };
				} else {
					this.focus = undefined;
				}
			} else {
				this.focus = { head: this.focus.head, stop: stops[nextIndex] };
			}
		}
		this.markFocus();
		this.requestRender();
	}

	/** Expands or collapses only the focused thinking entry, tool call, or nested Code Mode call. */
	toggleFocused(): void {
		if (this.isExpanded()) return;
		this.reconcileFocus();
		const group = this.focus && this.groups.find((candidate) => sameHead(candidate.head, this.focus!.head));
		const stops = group ? ToolActivityContainer.stops(group.entries) : [];
		const stop = this.focus ? stops[ToolActivityContainer.locate(stops, this.focus.stop)] : undefined;
		if (!stop) return;
		if (stop.kind === "thinking") {
			stop.assistant.toggleThinkingRun(stop.runIndex);
		} else if (stop.call) {
			stop.tool.toggleNestedCall(stop.call);
		} else {
			stop.tool.setExpanded(!stop.tool.isExpanded());
		}
		this.requestRender();
	}

	private renderThinkingEntry(entry: ThinkingSegment): Component {
		const container = new Container();
		container.addChild(new Spacer(1));
		container.addChild(
			new MouseRegion(entry.component, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				entry.assistant.toggleThinkingRun(entry.runIndex);
				this.requestRender();
				return { handled: true };
			}),
		);
		return container;
	}

	override render(width: number): string[] {
		clearTimeout(this.frame);
		const animate = this.animate();
		const delays = new Map<string, number>();
		let pendingDetails = false;
		const schedule = () => {
			if (!this.screenLines || (!delays.size && !pendingDetails)) return;
			queueMicrotask(() => {
				let delay = Infinity;
				for (const line of this.screenLines?.() ?? []) {
					const row = stripAnsi(line).trim();
					// Fullscreen paints a scrollbar into the last column, which may also cover the summary's last cell.
					const shown = row.replace(/\s*[│┃█]$/, "");
					for (const [key, wait] of delays) {
						if (shown === key || (shown !== row && key.startsWith(shown) && key.length - shown.length <= 1)) {
							delay = Math.min(delay, wait);
						}
					}
					if (pendingDetails && /^Elapsed \d/.test(row)) delay = Math.min(delay, 1000);
				}
				clearTimeout(this.frame);
				if (Number.isFinite(delay)) this.frame = setTimeout(this.requestRender, delay).unref();
			});
		};
		const expanded = this.isExpanded();
		if (expanded) {
			pendingDetails = this.children.some(
				(child) => child instanceof ToolExecutionComponent && child.getActivity()?.pending,
			);
		}

		const transcript = this.children;
		const projected: ProjectedNode[] = [];
		const splitAssistants = new Set<AssistantMessageComponent>();
		let run: GroupEntry[] = [];

		const flushRun = () => {
			if (run.length === 0) return;
			if (!expanded && shouldGroup(run)) {
				for (const entry of run) {
					if (entry.kind === "thinking") splitAssistants.add(entry.assistant);
				}
				projected.push({ kind: "group", group: { head: entryHead(run[0]), entries: run } });
			} else {
				for (const entry of run) {
					projected.push({ kind: "entry", entry });
				}
			}
			run = [];
		};

		const appendTool = (tool: ToolExecutionComponent) => {
			const activity = expanded ? undefined : tool.getActivity();
			if (activity) {
				run.push({ kind: "tool", tool, activity });
			} else {
				flushRun();
				projected.push({ kind: "other", component: tool });
			}
		};
		const placedTools = new Set<ToolExecutionComponent>();
		for (const [index, child] of transcript.entries()) {
			if (child instanceof ToolExecutionComponent) {
				if (!placedTools.has(child)) appendTool(child);
			} else if (child instanceof AssistantMessageComponent) {
				const segments = child.getActivitySegments();
				// The UI appends call components after the assistant. Move those calls to their content
				// slots in the projection only, without matching a reused ID from a later message.
				const followingTools = new Map<string, ToolExecutionComponent>();
				for (let i = index + 1; i < transcript.length; i++) {
					const tool = transcript[i];
					if (!(tool instanceof ToolExecutionComponent)) break;
					followingTools.set(tool.getToolCallId(), tool);
				}
				let placedTool = false;
				for (const segment of segments) {
					if (segment.kind === "toolCall") {
						const tool = followingTools.get(segment.id);
						if (tool) {
							followingTools.delete(segment.id);
							placedTools.add(tool);
							appendTool(tool);
							placedTool = true;
						}
						continue;
					}
					if (placedTool) splitAssistants.add(child);
					if (segment.kind === "thinking") {
						run.push(segment);
					} else {
						flushRun();
						projected.push({ kind: "content", assistant: child, component: segment.component });
					}
				}
			} else {
				flushRun();
				projected.push({ kind: "other", component: child });
			}
		}
		flushRun();

		const visible: Component[] = [];
		const groups: ActivityGroup[] = [];
		const emittedAssistants = new Set<AssistantMessageComponent>();

		for (const node of projected) {
			if (node.kind === "other") {
				visible.push(node.component);
				continue;
			}
			if (node.kind === "entry") {
				if (node.entry.kind === "tool") {
					visible.push(node.entry.tool);
				} else if (!splitAssistants.has(node.entry.assistant)) {
					if (!emittedAssistants.has(node.entry.assistant)) {
						emittedAssistants.add(node.entry.assistant);
						visible.push(node.entry.assistant);
					}
				} else {
					visible.push(this.renderThinkingEntry(node.entry));
				}
				continue;
			}
			if (node.kind === "content") {
				if (!splitAssistants.has(node.assistant)) {
					if (!emittedAssistants.has(node.assistant)) {
						emittedAssistants.add(node.assistant);
						visible.push(node.assistant);
					}
				} else {
					visible.push(node.component);
				}
				continue;
			}

			const { group } = node;
			const { head, entries } = group;
			const counts = new Map<readonly [string, string] | string, number>();
			let toolCount = 0;
			let thinkingCount = 0;
			let pendingTools = 0;
			let pendingThinking = false;
			let failed = 0;
			let duration = 0;
			let hasDuration = false;

			for (const entry of entries) {
				if (entry.kind === "tool") {
					toolCount++;
					for (const name of [entry.activity.name, ...entry.activity.nested]) {
						const key = toolLabels.get(name) ?? name;
						counts.set(key, (counts.get(key) ?? 0) + 1);
					}
					pendingTools += Number(entry.activity.pending);
					failed += Number(entry.activity.failed);
					if (entry.activity.durationMs !== undefined) {
						duration += entry.activity.durationMs;
						hasDuration = true;
					}
				} else {
					thinkingCount++;
					if (entry.pending) pendingThinking = true;
				}
			}

			const parts = [...counts].map(
				([key, count]) => `${count} ${typeof key === "string" ? key : key[count === 1 ? 0 : 1]}`,
			);
			if (thinkingCount > 0) {
				parts.push(`${thinkingCount} ${thinkingCount === 1 ? "thought" : "thoughts"}`);
			}
			if (failed) parts.push(theme.fg("error", `${failed} failed`));

			const isLive = pendingTools > 0 || pendingThinking;
			const label =
				toolCount === 0
					? pendingThinking
						? "Thinking..."
						: "Thinking"
					: pendingTools > 0
						? `Running ${toolCount} ${toolCount === 1 ? "tool" : "tools"}`
						: pendingThinking
							? `Thinking · Ran ${toolCount} ${toolCount === 1 ? "tool" : "tools"}`
							: `Ran ${toolCount} ${toolCount === 1 ? "tool" : "tools"}`;

			groups.push(group);
			const open = this.isHeadOpen(head);
			const now = Date.now();
			const cycle = label.length + 3;
			const phase = Math.floor(now / 180) % cycle;
			const status =
				isLive && animate
					? [...label].map((ch, i) => theme.fg(i === phase ? "accent" : "muted", ch)).join("")
					: label;
			const prefix = `${open ? "▾" : "▸"} ${status}`;
			const summaryBody =
				toolCount > 0
					? `${prefix} · ${hasDuration ? formatToolDuration(duration) : "—"} · ${parts.join(", ")}`
					: `${prefix} · ${parts.join(", ")}`;
			const summary = truncateToWidth(summaryBody, width);

			if (pendingTools > 0 || (pendingThinking && animate)) {
				const steps = phase < label.length ? 1 : cycle - phase;
				delays.set(stripAnsi(summary).trim(), animate ? steps * 180 - (now % 180) : 1000);
				pendingDetails ||= open && pendingTools > 0;
			}

			visible.push(
				new MouseRegion(new Text(summary, 0, 0), (event) => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					if (this.closeHead(head)) {
						if (this.focus && sameHead(this.focus.head, head)) this.focus = undefined;
						this.markFocus();
					} else {
						this.openHead(head);
					}
					this.requestRender();
					return { handled: true };
				}),
			);

			if (open) {
				const stops = ToolActivityContainer.stops(entries);
				const focused =
					this.focus && sameHead(this.focus.head, head)
						? stops[ToolActivityContainer.locate(stops, this.focus.stop)]
						: undefined;
				let toolIndex = 0;
				let thinkingIndex = 0;
				for (const entry of entries) {
					if (entry.kind === "thinking") {
						thinkingIndex++;
						if (
							focused?.kind === "thinking" &&
							focused.assistant === entry.assistant &&
							focused.runIndex === entry.runIndex
						) {
							visible.push(
								new Text(theme.fg("accent", `  › thinking ${thinkingIndex} of ${thinkingCount}`), 0, 0),
							);
						}
						visible.push(this.renderThinkingEntry(entry));
					} else {
						toolIndex++;
						if (focused?.kind === "tool" && focused.tool === entry.tool && focused.call === undefined) {
							visible.push(new Text(theme.fg("accent", `  › call ${toolIndex} of ${toolCount}`), 0, 0));
						}
						visible.push(entry.tool);
					}
				}
			}
		}

		schedule();
		if (!expanded) {
			this.groups = groups;
			const focus = this.focus;
			if (focus && !groups.some((candidate) => sameHead(candidate.head, focus.head))) this.focus = undefined;
		}
		this.children = visible;
		try {
			return super.render(width);
		} finally {
			this.children = transcript;
		}
	}
}
