/**
 * The `codemode` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCodemodeExtension()` to their extension factories.
 *
 * `codemode` is registered inactive. Activate it with `--tools`, the `defaultTools` setting, or
 * `setActiveTools()`; the MCP extension activates it when MCP tools are only reachable from scripts.
 */

import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { type CodemodeStoreEntryData, createCodemodeToolDefinition } from "./tool.ts";

export interface CodemodeExtensionOptions {
	/** Overrides the `codemode.mode` setting. */
	mode?: CodemodeMode;
	/** Overrides the `codemode.inlineBudget` setting. */
	inlineBudget?: number;
	/** Expose the model catalog and classifiers to scripts as `models`. Default: `true`. */
	models?: boolean;
}

function readMode(pi: ExtensionAPI): CodemodeMode {
	return pi.getSettings().codemode?.mode === "only" ? "only" : SETTINGS_DEFAULTS.codemode.mode;
}

function readInlineBudget(pi: ExtensionAPI): number | undefined {
	const budget = pi.getSettings().codemode?.inlineBudget;
	return typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined;
}

export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		// Buffer store() writes made during a turn so parallel codemode calls persist in
		// deterministic assistant tool-call order (on each toolResult's message_end) rather than
		// racing on worker completion order, and sibling parallel calls all read the same pre-turn store.
		let inTurn = false;
		const pendingStoreWrites = new Map<string, { customType: string; data: CodemodeStoreEntryData }>();
		const flushAllPending = () => {
			for (const entry of pendingStoreWrites.values()) {
				pi.appendEntry(entry.customType, entry.data);
			}
			pendingStoreWrites.clear();
		};

		pi.on("turn_start", () => {
			inTurn = true;
		});
		pi.on("message_end", (event) => {
			if (event.message.role !== "toolResult") return;
			const pending = pendingStoreWrites.get(event.message.toolCallId);
			if (!pending) return;
			pendingStoreWrites.delete(event.message.toolCallId);
			pi.appendEntry(pending.customType, pending.data);
		});
		pi.on("turn_end", () => {
			flushAllPending();
			inTurn = false;
		});
		pi.on("agent_end", () => {
			flushAllPending();
			inTurn = false;
		});

		pi.registerTool({
			...createCodemodeToolDefinition({
				appendEntry: (customType, data, toolCallId) => {
					if (inTurn && toolCallId) {
						pendingStoreWrites.set(toolCallId, { customType, data });
						return;
					}
					pi.appendEntry(customType, data);
				},
				models: options.models ?? true,
				getToolNamespace: (name) => pi.getAllTools().find((tool) => tool.name === name)?.namespace,
				getToolGuidelines: () =>
					new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
				getMode: () => options.mode ?? readMode(pi),
				getInlineBudget: () => options.inlineBudget ?? readInlineBudget(pi),
			}),
			defaultActive: false,
		});
	};
}

export default createCodemodeExtension();
