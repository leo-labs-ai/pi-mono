// Opt-in foreground budget for local Bash calls. The shell's own timeout is always a hard limit.
import { randomUUID } from "node:crypto";
import { registerSessionResourceCleanup } from "@leo-labs-ai/pi-ai";
import { Type } from "typebox";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionStartEvent,
	type ToolDefinition,
} from "../../core/extensions/types.ts";
import { onSessionTreeCommit } from "../../core/session-tree-commit.ts";
import { bashToolConfig, createBashToolDefinition, createShellToolDefinition } from "../../core/tools/bash.ts";
import { OutputAccumulator } from "../../core/tools/output-accumulator.ts";
import { normalizePath } from "../../utils/paths.ts";
import { foregroundReason } from "./safety.ts";

interface BashTask {
	id: string;
	status: "running" | "completed" | "failed" | "cancelled";
	startedAt: number;
	updatedAt: number;
	done: boolean;
	error: string | null;
	outputPath: string;
	exitCode?: number;
}

type ManualCompactionWait = () => Promise<void> | undefined;

// Defer activation until every session_start handler has had a chance to install a backend.
// The event belongs to one dispatch; no running task is shared between sessions.
const starters = new WeakMap<
	SessionStartEvent,
	(getWait: ManualCompactionWait) => { tool: ToolDefinition; cancelAll: () => void }
>();

export function takeBashTaskStarter(event: SessionStartEvent) {
	const start = starters.get(event);
	starters.delete(event);
	return start;
}

export default function bashTasks(pi: ExtensionAPI): void {
	const budget = Number(process.env.PI_BASH_AUTO_BACKGROUND_SECONDS);
	if (!(budget > 0 && budget * 1000 <= 2_147_483_647)) return;

	// Reserve before spawning so concurrent handoffs cannot exceed the session ceiling (#108).
	const limit = Number(process.env.PI_BASH_BG_MAX);
	const maxTasks = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 32) : 32;
	pi.on("session_start", (event, ctx) => {
		if (ctx.mode === "tui" || ctx.mode === "rpc") starters.set(event, (getWait) => start(ctx, getWait));
	});

	function start(ctx: ExtensionContext, getManualCompactionWait: ManualCompactionWait) {
		const session = ctx.sessionManager;
		const nested = new WeakSet<object>();
		const offCall = pi.on("tool_call", (event) => {
			if (event.toolName === "bash" && event.parentToolCallId) nested.add(event.input);
		});
		const settings = pi.getSettings();
		const options = {
			commandPrefix: settings.shellCommandPrefix,
			shellPath: settings.shellPath ? normalizePath(settings.shellPath) : undefined,
			shellEnvironmentPolicy: settings.shellEnvironmentPolicy,
		};
		const bash = createBashToolDefinition(ctx.cwd, options);
		const active = new Map<string, { task: BashTask; controller: AbortController }>();
		const pending = new Set<AbortController>();
		// TaskBackgroundList owns the live view. Its footer adapter retains state but drops
		// additional metadata. Enrich the transcript without mirroring monitor or agent lifetimes.
		const offResult = pi.on("tool_result", (event) => {
			if (event.toolName !== "TaskBackgroundList" || event.isError) return;
			const details = event.details as { tasks?: unknown } | undefined;
			if (!Array.isArray(details?.tasks)) return;
			const tasks = details.tasks.map((row: unknown) => {
				if (
					!row ||
					typeof row !== "object" ||
					!("id" in row) ||
					typeof row.id !== "string" ||
					!("state" in row) ||
					typeof row.state !== "string"
				)
					return row;
				const job = "source" in row && row.source === "bash" ? active.get(row.id) : undefined;
				if (job) return { ...row, ...job.task };
				// A queued agent may not have started. Never invent timestamps from the list request.
				const startedAt = "startedAt" in row ? (row.startedAt ?? null) : null;
				return {
					status: row.state,
					done: false,
					error: null,
					...row,
					startedAt,
					updatedAt: "updatedAt" in row ? row.updatedAt : startedAt,
				};
			});
			return { details: { ...details, tasks } };
		});
		const publish = () => {
			pi.events.emit("footer-activity:set", {
				source: "bash",
				items: Array.from(active.values(), ({ task }) => ({
					...task,
					kind: "job",
					state: task.status,
					description: "Bash",
				})),
			});
		};
		const cancelTasks = () => {
			const hadActive = active.size > 0;
			active.clear();
			for (const controller of pending) controller.abort();
			pending.clear();
			return hadActive;
		};
		const cancelAll = () => {
			if (cancelTasks()) publish();
		};
		const sessionId = session.getSessionId();
		const offTree = onSessionTreeCommit(session, cancelAll);
		const offStop = pi.events.on("bash:rpc:stop", (data) => {
			const { id, requestId } = (data ?? {}) as { id?: unknown; requestId?: unknown };
			if (typeof requestId !== "string" || typeof id !== "string") return;
			const job = active.get(id);
			job?.controller.abort();
			pi.events.emit(
				`bash:rpc:stop:reply:${requestId}`,
				job ? { success: true, data: { id } } : { success: false, error: "Unknown Bash task" },
			);
		});
		let disposed = false;
		const dispose = () => {
			if (disposed) return false;
			disposed = true;
			offCall();
			offTree();
			offStop();
			offResult();
			offShutdown();
			offCleanup();
			return cancelTasks();
		};
		// Direct disposal has already invalidated pi. Only a live shutdown can clear the footer.
		const offCleanup = registerSessionResourceCleanup((id) => {
			if (id === undefined || id === sessionId) dispose();
		});
		const offShutdown = pi.on("session_shutdown", () => {
			if (dispose()) publish();
		});
		pi.registerCommand("bash-stop", {
			description: "Stop a background Bash task by id",
			handler: async (args, context) => {
				const job = active.get(args.trim());
				if (job) job.controller.abort();
				else context.ui.notify("Expected a running Bash task id: /bash-stop bg_…", "error");
			},
		});

		const tool = defineTool({
			...bash,
			description: `${bash.description} Eligible long commands continue as background tasks. Timeout remains a hard limit. Completion is announced automatically.`,
			parameters: Type.Object({
				...bash.parameters.properties,
				run_in_background: Type.Optional(
					Type.Boolean({
						description: "Start in the background immediately, or false to wait in the foreground.",
					}),
				),
			}),
			async execute(callId, input, signal, onUpdate, toolCtx) {
				const foreground = () => bash.execute(callId, input, signal, onUpdate, toolCtx);
				if (input.run_in_background === false || nested.has(input)) return foreground();
				const immediate = input.run_in_background === true;
				if (!immediate && input.timeout !== undefined && input.timeout <= budget) return foreground();
				const reason = foregroundReason(
					options.commandPrefix ? `${options.commandPrefix}\n${input.command}` : input.command,
				);
				if (reason || pending.size >= maxTasks) {
					if (immediate) throw new Error(reason ?? "Bash task capacity reached. Wait for completion.");
					return foreground();
				}

				const controller = new AbortController();
				pending.add(controller);
				const startedAt = Date.now();
				const output = new OutputAccumulator({ tempFilePrefix: bashToolConfig.tempFilePrefix });
				const tool = createShellToolDefinition(ctx.cwd, { ...bashToolConfig, createOutput: () => output }, options);
				let detached = false;
				const execution = tool.execute(
					callId,
					input,
					signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
					(update) => {
						if (!detached) onUpdate?.(update);
					},
					toolCtx,
				);
				let timer: NodeJS.Timeout | undefined;
				try {
					const deadline = new Promise<void>((resolve) => {
						timer = setTimeout(resolve, immediate ? 0 : budget * 1000);
					});
					const result = await Promise.race([execution, deadline]);
					if (result) return result;
					const outputPath = await output.persist();
					if (controller.signal.aborted || signal?.aborted) return await execution;
					const id = `bg_${randomUUID().replaceAll("-", "")}`;
					const task: BashTask = {
						id,
						status: "running",
						startedAt,
						updatedAt: Date.now(),
						done: false,
						error: null,
						outputPath,
					};
					const settle = async (error: string | null, exitCode?: number) => {
						if (!active.delete(id)) return;
						publish();
						const cancelled = controller.signal.aborted || signal?.aborted;
						if (cancelled) error = "Command aborted";
						const details: BashTask = {
							...task,
							done: true,
							status: cancelled ? "cancelled" : error ? "failed" : "completed",
							error,
							exitCode,
							updatedAt: Date.now(),
						};
						// A follow-up starts a turn immediately when nothing is streaming. Keep the
						// wake cancellable by abort, tree changes and disposal until the summary ends.
						const wait = getManualCompactionWait();
						if (wait) await wait;
						if (!pending.delete(controller) || session.getSessionId() !== sessionId) return;
						pi.sendMessage(
							{
								customType: "bash-task",
								display: true,
								details,
								content: `Bash task ${id} ${details.status}${error ? `: ${error}` : ""}. Output: ${outputPath}`,
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					};
					detached = true;
					active.set(id, { task, controller });
					publish();
					void execution.then(
						(completed) => {
							const { exit_code } = completed.structuredContent as { exit_code: number };
							return settle(completed.isError ? `exit code ${exit_code}` : null, exit_code);
						},
						(error: unknown) => {
							// Shell errors may include the entire output. Keep that in the private log.
							const timeout =
								error instanceof Error &&
								error.message.includes(`Command timed out after ${input.timeout} seconds.`);
							return settle(
								timeout
									? `timed out after ${input.timeout} seconds`
									: "Command stopped before returning an exit code",
							);
						},
					);
					return {
						content: [
							{
								type: "text",
								text: `Bash task ${id} is running. Output: ${outputPath}. You will be notified on completion. To cancel: /bash-stop ${id}`,
							},
						],
						details: { ...task, fullOutputPath: outputPath },
					};
				} catch (error) {
					controller.abort();
					await execution.catch(() => {});
					throw error;
				} finally {
					clearTimeout(timer);
					if (!detached) pending.delete(controller);
				}
			},
		});
		return { tool, cancelAll };
	}
}
