import type { AssistantMessage } from "@leo-labs-ai/pi-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
} from "@leo-labs-ai/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const REDACTED_THINKING_PLACEHOLDER = "[Reasoning redacted]";

export type AssistantActivitySegment =
	| { kind: "toolCall"; id: string }
	| {
			kind: "thinking";
			assistant: AssistantMessageComponent;
			runIndex: number;
			pending: boolean;
			redacted: boolean;
			component: Component;
	  }
	| {
			kind: "content";
			assistant: AssistantMessageComponent;
			component: Component;
	  };

class ZonedContentContainer extends Container {
	applyOsc133 = false;

	override render(width: number): string[] {
		const lines = super.render(width);
		if (!this.applyOsc133 || lines.length === 0) {
			return lines;
		}
		const zoned = [...lines];
		zoned[0] = OSC133_ZONE_START + zoned[0];
		zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
		return zoned;
	}
}

/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text" | "thinking";
	markdown: Markdown;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private isStreaming = false;
	private messageId?: string;
	private timestamp?: string;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private markdownSlots: MarkdownSlot[] = [];
	private activitySegments: AssistantActivitySegment[] = [];

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown takes its padding at construction.
		this.markdownSlots = [];
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	getActivitySegments(): readonly AssistantActivitySegment[] {
		return this.activitySegments;
	}

	toggleThinkingRun(runIndex: number): void {
		const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
		this.thinkingVisibilityOverrides.set(runIndex, !hidden);
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		lines[0] = OSC133_ZONE_START + lines[0];
		lines[lines.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + lines[lines.length - 1];
		return lines;
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;

		// Clear content container
		this.contentContainer.clear();
		this.activitySegments = [];
		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (kind: MarkdownSlot["kind"], text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === kind ? slot.markdown : create();
			markdown.setText(text);
			this.markdownSlots.push({ kind, markdown });
			return markdown;
		};

		// Spacers are added lazily, right before the next visible content block. This puts a blank
		// line before the first visible block and after each visible thinking run that is followed
		// by more visible content, while hidden thinking runs without a label contribute nothing.
		let needsSpacer = true;
		const addVisibleChild = (child: Component) => {
			if (needsSpacer) {
				this.contentContainer.addChild(new Spacer(1));
				needsSpacer = false;
			}
			this.contentContainer.addChild(child);
		};

		let currentContentContainer: ZonedContentContainer | undefined;
		let lastContentContainer: ZonedContentContainer | undefined;
		const appendContentSegment = (child: Component, forceSpacer = false) => {
			if (!currentContentContainer) {
				currentContentContainer = new ZonedContentContainer();
				currentContentContainer.addChild(new Spacer(1));
				this.activitySegments.push({
					kind: "content",
					assistant: this,
					component: currentContentContainer,
				});
				lastContentContainer = currentContentContainer;
			} else if (forceSpacer) {
				currentContentContainer.addChild(new Spacer(1));
			}
			currentContentContainer.addChild(child);
		};

		// Render content in order
		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				const markdown = markdownBlock(
					"text",
					text,
					() =>
						new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
							transform: createMarkdownTransform(
								"assistant",
								() => this.isStreaming,
								this.markdownTransformers,
								this.messageId,
								this.timestamp,
							),
						}),
				);
				addVisibleChild(markdown);
				appendContentSegment(markdown);
			} else if (content.type === "toolCall") {
				currentContentContainer = undefined;
				this.activitySegments.push({ kind: "toolCall", id: content.id });
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				let redacted = false;
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking") {
						break;
					}
					if (thinkingContent.redacted) {
						redacted = true;
						thinkingBlocks.push(REDACTED_THINKING_PLACEHOLDER);
						continue;
					}
					const thinking = thinkingContent.thinking.trim();
					if (thinking) {
						thinkingBlocks.push(thinking);
					}
				}
				i--;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
				// A hidden run with an empty label renders nothing, including no spacing.
				if (hidden && !this.hiddenThinkingLabel.trim()) {
					continue;
				}
				currentContentContainer = undefined;
				const hasSubsequentBlock = message.content
					.slice(i + 1)
					.some(
						(c) =>
							c.type === "toolCall" ||
							(c.type === "text" && c.text.trim()) ||
							(c.type === "thinking" && (c.redacted || c.thinking.trim())),
					);
				const thinking = thinkingBlocks.join("\n\n");
				const thinkingComponent = hidden
					? new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0)
					: markdownBlock(
							"thinking",
							thinking,
							() =>
								new Markdown(
									thinking,
									this.outputPad,
									0,
									this.markdownTheme,
									{
										color: (text: string) => theme.fg("thinkingText", text),
										italic: true,
									},
									{
										transform: createMarkdownTransform(
											"assistant-thinking",
											() => this.isStreaming,
											this.markdownTransformers,
											this.messageId,
											this.timestamp,
										),
									},
								),
						);
				addVisibleChild(
					new MouseRegion(thinkingComponent, (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						this.toggleThinkingRun(runIndex);
						return { handled: true };
					}),
				);
				this.activitySegments.push({
					kind: "thinking",
					assistant: this,
					runIndex,
					pending: this.isStreaming && !hasSubsequentBlock,
					redacted,
					component: thinkingComponent,
				});
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				needsSpacer = true;
			}
		}

		// Check if incomplete/failed - show after partial content.
		// For aborted/error tool calls, tool execution components show the error.
		// Length stops can happen before a tool call is complete, so surface them here too.
		const hasToolCalls = message.content.some((c) => c.type === "toolCall");
		this.hasToolCalls = hasToolCalls;
		if (message.stopReason === "length") {
			const errorText = new Text(theme.fg("error", "Response was truncated before completion."), this.outputPad, 0);
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(errorText);
			appendContentSegment(errorText, true);
		} else if (!hasToolCalls) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				const errorText = new Text(theme.fg("error", abortMessage), this.outputPad, 0);
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(errorText);
				appendContentSegment(errorText, true);
			} else if (message.stopReason === "error") {
				const errorMsg = message.errorMessage || "Unknown error";
				const errorText = new Text(theme.fg("error", `Error: ${errorMsg}`), this.outputPad, 0);
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(errorText);
				appendContentSegment(errorText, true);
			}
		}
		if (!hasToolCalls && lastContentContainer) {
			lastContentContainer.applyOsc133 = true;
		}
	}
}
