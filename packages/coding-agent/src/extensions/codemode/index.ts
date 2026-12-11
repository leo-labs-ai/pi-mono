/**
 * The `codemode` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCodemodeExtension()` to their extension factories.
 *
 * `codemode` is registered inactive. Activate it with `--tools`, the `defaultTools` setting, or
 * `setActiveTools()`; the MCP extension activates it when MCP tools are only reachable from scripts.
 */

import { registerSessionResourceCleanup } from "@leo-labs-ai/pi-ai";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import {
	ASYNC_WORKER_FOREGROUND_HEADROOM,
	CODEMODE_ASYNC_CONTROL_CHANNEL,
	CODEMODE_RPC_LIST_CHANNEL,
	CODEMODE_RPC_STOP_CHANNEL,
	CodemodeAsyncJobManager,
	registerAsyncCodemodeWorkerFloor,
	resolveCodemodeAsyncConfig,
} from "./async-jobs.ts";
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

		let disposed = false;
		const asyncManager = new CodemodeAsyncJobManager({
			deliverCompletion: async (message) => {
				pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
			},
			events: {
				emit: (channel, payload) => {
					if (!disposed) pi.events.emit(channel, payload);
				},
			},
		});

		const resolveAsyncConfig = () =>
			resolveCodemodeAsyncConfig(pi.getSettings().codemode, asyncManager.runtimeEnabledOverride);

		const unsubscribers: (() => void)[] = [];
		const dispose = () => {
			disposed = true;
			for (const off of unsubscribers.splice(0)) off();
		};
		pi.on("session_start", (_event, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			unsubscribers.push(
				registerAsyncCodemodeWorkerFloor(() => {
					const cfg = resolveAsyncConfig();
					return cfg.enabled ? cfg.maxConcurrent + ASYNC_WORKER_FOREGROUND_HEADROOM : 0;
				}),
				registerSessionResourceCleanup((id) => {
					if (id !== undefined && id !== sessionId) return;
					dispose();
					void asyncManager.shutdown("Session disposed");
				}),
			);
		});
		if (typeof pi.events?.on === "function" && typeof pi.events?.emit === "function") {
			unsubscribers.push(
				pi.events.on(CODEMODE_RPC_STOP_CHANNEL, (payload) => {
					const req = (payload ?? {}) as { requestId?: unknown; id?: unknown };
					const requestId = typeof req.requestId === "string" ? req.requestId : undefined;
					const id = typeof req.id === "string" ? req.id.trim() : "";
					const reply = (body: Record<string, unknown>) => {
						if (requestId) pi.events.emit(`${CODEMODE_RPC_STOP_CHANNEL}:reply:${requestId}`, body);
					};
					if (!id) {
						reply({ success: false, error: "Missing async codemode job id" });
						return;
					}
					if (id === "all") {
						void asyncManager.cancelAll("Cancelled by operator").then((count) => {
							reply({ success: true, data: { cancelled: count } });
						});
						return;
					}
					const cancelled = asyncManager.cancelJob(id, "Stopped by request");
					if (!cancelled) {
						reply({ success: false, error: `Unknown or already settled async codemode job: ${id}` });
						return;
					}
					reply({ success: true, data: { id } });
				}),
				pi.events.on(CODEMODE_RPC_LIST_CHANNEL, (payload) => {
					const req = (payload ?? {}) as { requestId?: unknown };
					const requestId = typeof req.requestId === "string" ? req.requestId : undefined;
					if (!requestId) return;
					pi.events.emit(`${CODEMODE_RPC_LIST_CHANNEL}:reply:${requestId}`, {
						success: true,
						data: {
							config: resolveAsyncConfig(),
							...asyncManager.listJobs(),
						},
					});
				}),
				pi.events.on(CODEMODE_ASYNC_CONTROL_CHANNEL, (payload) => {
					const req = (payload ?? {}) as { requestId?: unknown; action?: unknown };
					const requestId = typeof req.requestId === "string" ? req.requestId : undefined;
					const action = typeof req.action === "string" ? req.action : "status";
					if (action === "on") asyncManager.setRuntimeEnabledOverride(true);
					else if (action === "off") asyncManager.setRuntimeEnabledOverride(false);
					else if (action === "reset") asyncManager.setRuntimeEnabledOverride(undefined);
					if (requestId) {
						pi.events.emit(`${CODEMODE_ASYNC_CONTROL_CHANNEL}:reply:${requestId}`, {
							success: true,
							data: { config: resolveAsyncConfig() },
						});
					}
				}),
			);
		}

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
		pi.on("session_before_tree", async () => {
			// Invalidate before changing the leaf: both store writes and wake-ups target the current branch.
			await asyncManager.shutdown("Session tree navigation");
		});
		pi.on("session_shutdown", async (event) => {
			await asyncManager.shutdown(`Session shutdown (${event.reason})`);
			dispose();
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
				getAsyncConfig: resolveAsyncConfig,
				asyncManager,
			}),
			defaultActive: false,
		});
	};
}

export default createCodemodeExtension();
