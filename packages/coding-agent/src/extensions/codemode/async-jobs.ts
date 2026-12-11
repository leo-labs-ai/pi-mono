/**
 * Experimental opt-in async Code Mode job manager and `@options` parser.
 *
 * Default is strictly OFF. When disabled, blocking codemode execution is
 * unchanged and scripts passing async directives fail cleanly.
 *
 * Cache stability:
 * - Neither `codemode`'s tool schema nor `systemPrompt`/`tools[]` is mutated
 *   when async codemode is enabled, toggled, started, completed, or cancelled.
 * - Completion is delivered at most once as a trailing append-only custom
 *   message (`customType: "codemode-async-result"`, `deliverAs: "followUp"`,
 *   `triggerTurn: true`), never as a duplicate `toolResult` in cached history.
 */

import type { ImageContent, TextContent, Usage } from "@leo-labs-ai/pi-ai";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeSettings } from "../../core/settings-manager.ts";
import { writeOutputFile } from "../../utils/output-files.ts";

export const ASYNC_CODEMODE_ENV = "PI_EXPERIMENTAL_ASYNC_CODEMODE";
export const CODEMODE_ASYNC_RESULT_CUSTOM_TYPE = "codemode-async-result";
export const CODEMODE_FOOTER_SOURCE = "codemode";
export const CODEMODE_RPC_STOP_CHANNEL = "codemode:rpc:stop";
export const CODEMODE_RPC_LIST_CHANNEL = "codemode:rpc:list";
export const CODEMODE_ASYNC_CONTROL_CHANNEL = "codemode:async:control";

export const DEFAULT_ASYNC_MAX_CONCURRENT = SETTINGS_DEFAULTS.codemode.asyncMaxConcurrent;
export const HARD_ASYNC_MAX_CONCURRENT = 16;
export const DEFAULT_ASYNC_MAX_TIMEOUT_MS = SETTINGS_DEFAULTS.codemode.asyncMaxTimeoutMs;
export const HARD_ASYNC_MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** Reserved foreground QuickJS worker headroom so detached jobs do not starve foreground scripts. */
export const ASYNC_WORKER_FOREGROUND_HEADROOM = 2;

const asyncWorkerFloorProviders = new Set<() => number>();

/**
 * Register a live session's desired QuickJS worker floor while async codemode is enabled.
 * Returns an unsubscribe callback invoked on session shutdown.
 */
export function registerAsyncCodemodeWorkerFloor(provider: () => number): () => void {
	asyncWorkerFloorProviders.add(provider);
	return () => {
		asyncWorkerFloorProviders.delete(provider);
	};
}

/**
 * Compute the highest auto-sized QuickJS worker floor across active sessions with async
 * codemode enabled (0 when no session has async codemode enabled).
 */
export function getAsyncCodemodeWorkerFloor(): number {
	const ceiling = HARD_ASYNC_MAX_CONCURRENT + ASYNC_WORKER_FOREGROUND_HEADROOM;
	let floor = 0;
	for (const provider of asyncWorkerFloorProviders) {
		const wanted = provider();
		if (Number.isInteger(wanted) && wanted > floor) {
			floor = Math.min(wanted, ceiling);
		}
	}
	return floor;
}

const MAX_LABEL_CHARS = 120;
const MAX_HISTORY_RECORDS = 32;
const OPTIONS_PREFIX = "// @options:";
const ASYNC_OPTION_KEYS = ["async", "background", "detach_after_ms", "label"] as const;

/**
 * Early-rollout detached capability guard: interactive user-prompt tools and
 * recursive `codemode` cannot run inside a detached background script.
 * All other tools still run through `ctx.executeTool(..., { detached: true })`,
 * preserving validation, `tool_call`, `tool_result`, and permission hooks.
 */
const DETACHED_DENIED_TOOLS: ReadonlySet<string> = new Set(["codemode", "ask_user_question", "AskUserQuestion"]);

export function isDetachedToolAllowed(toolName: string): boolean {
	return !DETACHED_DENIED_TOOLS.has(toolName);
}

export interface CodemodeAsyncConfig {
	readonly enabled: boolean;
	readonly defaultDetachAfterMs: number | undefined;
	readonly maxConcurrent: number;
	readonly maxTimeoutMs: number;
}

export function resolveCodemodeAsyncConfig(
	settings: CodemodeSettings | undefined,
	runtimeOverride?: boolean,
	envValue: string | undefined = process.env[ASYNC_CODEMODE_ENV],
): CodemodeAsyncConfig {
	const rawConcurrent = settings?.asyncMaxConcurrent ?? DEFAULT_ASYNC_MAX_CONCURRENT;
	const maxConcurrent =
		typeof rawConcurrent === "number" && Number.isInteger(rawConcurrent)
			? Math.min(Math.max(rawConcurrent, 1), HARD_ASYNC_MAX_CONCURRENT)
			: DEFAULT_ASYNC_MAX_CONCURRENT;

	const rawTimeout = settings?.asyncMaxTimeoutMs ?? DEFAULT_ASYNC_MAX_TIMEOUT_MS;
	const maxTimeoutMs =
		typeof rawTimeout === "number" && Number.isInteger(rawTimeout) && rawTimeout > 0
			? Math.min(rawTimeout, HARD_ASYNC_MAX_TIMEOUT_MS)
			: DEFAULT_ASYNC_MAX_TIMEOUT_MS;

	const rawDetachAfter = settings?.asyncDetachAfterMs;
	const defaultDetachAfterMs =
		typeof rawDetachAfter === "number" && Number.isInteger(rawDetachAfter) && rawDetachAfter >= 0
			? Math.min(rawDetachAfter, maxTimeoutMs)
			: undefined;

	let enabled = settings?.async === true;
	if (runtimeOverride !== undefined) {
		enabled = runtimeOverride;
	}
	if (envValue !== undefined && envValue.trim() !== "") {
		const normalized = envValue.trim().toLowerCase();
		if (normalized === "0" || normalized === "false" || normalized === "off") {
			enabled = false;
		} else if ((normalized === "1" || normalized === "true" || normalized === "on") && runtimeOverride !== false) {
			enabled = true;
		}
	}

	return { enabled, defaultDetachAfterMs, maxConcurrent, maxTimeoutMs };
}

export type CodemodeDetachPolicy =
	| { readonly kind: "blocking" }
	| { readonly kind: "immediate" }
	| { readonly kind: "after"; readonly ms: number };

export interface ParsedCodemodeAsyncOptions {
	readonly detach: CodemodeDetachPolicy;
	readonly label: string | undefined;
	readonly timeoutMs: number | undefined;
	/** Source with async-only keys stripped so `@earendil-works/pi-codemode` parses cleanly. */
	readonly hostSource: string;
}

function sanitizeLabel(raw: string): string | undefined {
	// Strip ASCII control chars so labels stay single-line and safe in notices.
	let cleaned = "";
	for (const ch of raw) {
		const code = ch.charCodeAt(0);
		if (code >= 0x20 && code !== 0x7f) cleaned += ch;
	}
	const trimmed = cleaned.trim().slice(0, MAX_LABEL_CHARS);
	return trimmed.length > 0 ? trimmed : undefined;
}

export function parseCodemodeAsyncOptions(source: string, config: CodemodeAsyncConfig): ParsedCodemodeAsyncOptions {
	const firstNewline = source.indexOf("\n");
	const firstLine = firstNewline === -1 ? source : source.slice(0, firstNewline);
	const rest = firstNewline === -1 ? "" : source.slice(firstNewline);
	const trimmed = firstLine.replace(/\r$/, "").trimStart();

	if (!trimmed.startsWith(OPTIONS_PREFIX)) {
		if (!config.enabled || config.defaultDetachAfterMs === undefined) {
			return { detach: { kind: "blocking" }, label: undefined, timeoutMs: undefined, hostSource: source };
		}
		const detach: CodemodeDetachPolicy =
			config.defaultDetachAfterMs === 0 ? { kind: "immediate" } : { kind: "after", ms: config.defaultDetachAfterMs };
		return {
			detach,
			label: undefined,
			timeoutMs: config.maxTimeoutMs,
			hostSource: `${OPTIONS_PREFIX} {"timeout_ms":${config.maxTimeoutMs}}\n${source}`,
		};
	}

	const directive = trimmed.slice(OPTIONS_PREFIX.length).trim();
	let parsed: unknown;
	try {
		parsed = JSON.parse(directive);
	} catch {
		// Let @earendil-works/pi-codemode report its canonical JSON parse error.
		return { detach: { kind: "blocking" }, label: undefined, timeoutMs: undefined, hostSource: source };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { detach: { kind: "blocking" }, label: undefined, timeoutMs: undefined, hostSource: source };
	}

	const fields: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
	const hasAsyncKeys = ASYNC_OPTION_KEYS.some((key) => Object.hasOwn(fields, key));

	if (!config.enabled) {
		if (hasAsyncKeys) {
			throw new Error(
				`Async codemode is disabled (experimental, default off). Enable with ${ASYNC_CODEMODE_ENV}=1 or settings.codemode.async=true.`,
			);
		}
		return { detach: { kind: "blocking" }, label: undefined, timeoutMs: undefined, hostSource: source };
	}

	let asyncFlag: boolean | undefined;
	if (Object.hasOwn(fields, "async")) {
		if (typeof fields.async !== "boolean") throw new Error("@options field `async` must be a boolean");
		asyncFlag = fields.async;
		delete fields.async;
	}

	let backgroundFlag: boolean | undefined;
	if (Object.hasOwn(fields, "background")) {
		if (typeof fields.background !== "boolean") throw new Error("@options field `background` must be a boolean");
		backgroundFlag = fields.background;
		delete fields.background;
	}

	if (asyncFlag !== undefined && backgroundFlag !== undefined && asyncFlag !== backgroundFlag) {
		throw new Error("@options fields `async` and `background` cannot disagree");
	}
	const explicitAsync = asyncFlag ?? backgroundFlag;

	let detachAfterMs: number | undefined;
	if (Object.hasOwn(fields, "detach_after_ms")) {
		const raw = fields.detach_after_ms;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
			throw new Error("@options field `detach_after_ms` must be a non-negative integer");
		}
		if (raw > config.maxTimeoutMs) {
			throw new Error(`@options field \`detach_after_ms\` (${raw}) exceeds maxTimeoutMs (${config.maxTimeoutMs})`);
		}
		detachAfterMs = raw;
		delete fields.detach_after_ms;
	}

	let label: string | undefined;
	if (Object.hasOwn(fields, "label")) {
		if (typeof fields.label !== "string") throw new Error("@options field `label` must be a string");
		label = sanitizeLabel(fields.label);
		delete fields.label;
	}

	let detach: CodemodeDetachPolicy;
	if (explicitAsync === false) {
		if (detachAfterMs !== undefined) {
			throw new Error("@options cannot combine `async: false` with `detach_after_ms`");
		}
		detach = { kind: "blocking" };
	} else if (explicitAsync === true) {
		detach =
			detachAfterMs !== undefined && detachAfterMs > 0
				? { kind: "after", ms: detachAfterMs }
				: { kind: "immediate" };
	} else {
		const effectiveAfter = detachAfterMs ?? config.defaultDetachAfterMs;
		detach =
			effectiveAfter === undefined
				? { kind: "blocking" }
				: effectiveAfter === 0
					? { kind: "immediate" }
					: { kind: "after", ms: effectiveAfter };
	}

	const rawTimeout = fields.timeout_ms;
	const existingTimeout =
		typeof rawTimeout === "number" && Number.isSafeInteger(rawTimeout) && rawTimeout > 0 ? rawTimeout : undefined;

	let effectiveTimeoutMs = existingTimeout;
	if (detach.kind !== "blocking") {
		if (existingTimeout !== undefined) {
			if (existingTimeout > config.maxTimeoutMs) {
				throw new Error(
					`Detached codemode timeout_ms (${existingTimeout}) exceeds configured ceiling (${config.maxTimeoutMs} ms)`,
				);
			}
		} else {
			fields.timeout_ms = config.maxTimeoutMs;
			effectiveTimeoutMs = config.maxTimeoutMs;
		}
	}

	const hostSource =
		Object.keys(fields).length === 0 ? `//${rest}` : `${OPTIONS_PREFIX} ${JSON.stringify(fields)}${rest}`;

	return { detach, label, timeoutMs: effectiveTimeoutMs, hostSource };
}

export type CodemodeAsyncJobState = "running" | "completed" | "failed" | "timed_out" | "cancelled";

export interface CodemodeAsyncJobSnapshot {
	readonly id: string;
	readonly toolCallId: string;
	readonly label?: string;
	readonly state: CodemodeAsyncJobState;
	readonly startedAt: number;
	readonly endedAt?: number;
	readonly timeoutMs: number;
	readonly logPath?: string;
	readonly error?: string;
	readonly deliveryError?: string;
}

export interface CodemodeAsyncDeliveryMessage {
	readonly customType: typeof CODEMODE_ASYNC_RESULT_CUSTOM_TYPE;
	readonly content: string | (TextContent | ImageContent)[];
	readonly display: boolean;
	readonly usage?: Usage;
	readonly details: {
		readonly jobId: string;
		readonly toolCallId: string;
		readonly label?: string;
		readonly state: CodemodeAsyncJobState;
		readonly logPath?: string;
	};
}

export interface CodemodeAsyncEventBus {
	on(channel: string, handler: (data: unknown) => void): () => void;
	emit(channel: string, data: unknown): void;
}

export interface CodemodeAsyncManagerHooks {
	readonly deliverCompletion: (message: CodemodeAsyncDeliveryMessage) => Promise<void> | void;
	readonly events?: Pick<CodemodeAsyncEventBus, "emit">;
}

interface InternalJob {
	readonly id: string;
	readonly toolCallId: string;
	readonly label?: string;
	readonly startedAt: number;
	readonly timeoutMs: number;
	readonly epoch: number;
	readonly controller: AbortController;
	state: CodemodeAsyncJobState;
	endedAt?: number;
	logPath?: string;
	error?: string;
	deliveryError?: string;
	delivered: boolean;
	cancelReason?: string;
	settledPromise?: Promise<void>;
	resolveSettled?: () => void;
}

let globalJobSequence = 0;

export function nextCodemodeAsyncJobId(): string {
	globalJobSequence += 1;
	return `cm_${process.pid}_${globalJobSequence}`;
}

/**
 * Race-free latch ensuring a script with `detach_after_ms` either returns
 * inline once OR detaches once and delivers at most one completion message.
 */
export class DetachLatch {
	private current: "pending" | "completed_inline" | "detached";

	constructor(initial: "pending" | "detached") {
		this.current = initial;
	}

	tryCompleteInline(): boolean {
		if (this.current !== "pending") return false;
		this.current = "completed_inline";
		return true;
	}

	tryDetach(): boolean {
		if (this.current !== "pending") return false;
		this.current = "detached";
		return true;
	}

	get state(): "pending" | "completed_inline" | "detached" {
		return this.current;
	}
}

export class CodemodeAsyncJobManager {
	private readonly hooks: CodemodeAsyncManagerHooks;
	private readonly active = new Map<string, InternalJob>();
	private readonly history: CodemodeAsyncJobSnapshot[] = [];
	private epoch = 0;
	private runtimeOverride: boolean | undefined;

	constructor(hooks: CodemodeAsyncManagerHooks) {
		this.hooks = hooks;
	}

	get sessionEpoch(): number {
		return this.epoch;
	}

	get runtimeEnabledOverride(): boolean | undefined {
		return this.runtimeOverride;
	}

	setRuntimeEnabledOverride(value: boolean | undefined): void {
		this.runtimeOverride = value;
	}

	get activeCount(): number {
		return this.active.size;
	}

	/** Reserve a bounded job slot before spawning a detached script. */
	startJob(options: {
		toolCallId: string;
		label?: string;
		timeoutMs: number;
		maxConcurrent: number;
	}): { ok: true; job: InternalJob } | { ok: false; error: string } {
		if (this.active.size >= options.maxConcurrent) {
			return {
				ok: false,
				error: `Async codemode capacity reached (${options.maxConcurrent} concurrent detached job(s) running). Wait for a job to finish, or cancel one through the async codemode stop RPC.`,
			};
		}
		const id = nextCodemodeAsyncJobId();
		let resolveSettled: (() => void) | undefined;
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		const job: InternalJob = {
			id,
			toolCallId: options.toolCallId,
			label: options.label,
			startedAt: Date.now(),
			timeoutMs: options.timeoutMs,
			epoch: this.epoch,
			controller: new AbortController(),
			state: "running",
			delivered: false,
			settledPromise,
			resolveSettled,
		};
		this.active.set(id, job);
		return { ok: true, job };
	}

	/** Announce a job on the `footer-activity:set` bus once it has visibly detached. */
	publishFooterActivity(): void {
		const events = this.hooks.events;
		if (!events) return;
		const items = [...this.active.values()].map((job) => ({
			id: job.id,
			kind: "job",
			state: "running",
			description: job.label ?? "async codemode",
			startedAt: job.startedAt,
			timeoutMs: job.timeoutMs,
		}));
		events.emit("footer-activity:set", { source: CODEMODE_FOOTER_SOURCE, items });
	}

	/** Release a job that finished inline before `detach_after_ms` elapsed. */
	releaseInline(jobId: string): void {
		const job = this.active.get(jobId);
		if (!job) return;
		this.active.delete(jobId);
		job.resolveSettled?.();
		this.publishFooterActivity();
	}

	/** Cancel one running job by id. Returns `true` if found and cancelled. */
	cancelJob(jobId: string, reason = "Cancelled by request"): boolean {
		const job = this.active.get(jobId);
		if (!job) return false;
		job.cancelReason = reason;
		job.controller.abort(new Error(reason));
		return true;
	}

	/** Invalidate work from this session before aborting it, so late settlement cannot deliver. */
	async shutdown(reason: string): Promise<void> {
		this.epoch += 1;
		await this.cancelAll(reason);
	}

	/** Cancel active jobs without invalidating their completion notices. */
	async cancelAll(reason: string): Promise<number> {
		const jobs = [...this.active.values()];
		for (const job of jobs) {
			job.cancelReason = reason;
			job.controller.abort(new Error(reason));
		}
		await Promise.allSettled(
			jobs.map(async (job) => {
				if (!job.settledPromise) return;
				await Promise.race([
					job.settledPromise,
					new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 5000);
						timer.unref?.();
					}),
				]);
			}),
		);
		this.publishFooterActivity();
		return jobs.length;
	}

	/** Record settlement, persist a log artifact, and deliver completion at most once. */
	async finishDetached(options: {
		job: InternalJob;
		state: Exclude<CodemodeAsyncJobState, "running">;
		outputText: string;
		error?: string;
		storeWarning?: string;
		usage?: Usage;
	}): Promise<void> {
		const { job, state, outputText, error, storeWarning, usage } = options;
		if (job.delivered) return;
		job.delivered = true;
		job.state = state;
		job.endedAt = Date.now();
		if (error) job.error = error;

		const logBody = [
			`[${job.id} ${state} origin=${job.toolCallId}${job.label ? ` label=${job.label}` : ""}]`,
			storeWarning ? `[warning: ${storeWarning}]` : "",
			outputText,
		]
			.filter(Boolean)
			.join("\n");
		try {
			job.logPath = await writeOutputFile("pi-codemode-async", ".log", logBody);
		} catch {
			// Best-effort log persistence; never drop completion delivery if tmpdir fails.
		}

		this.active.delete(job.id);
		this.recordHistory(this.toSnapshot(job));
		this.publishFooterActivity();

		if (job.epoch === this.epoch) {
			const notice = formatCodemodeAsyncCompletion({
				jobId: job.id,
				toolCallId: job.toolCallId,
				label: job.label,
				state,
				outputText,
				logPath: job.logPath,
				storeWarning,
			});
			try {
				await this.hooks.deliverCompletion({
					customType: CODEMODE_ASYNC_RESULT_CUSTOM_TYPE,
					content: notice,
					display: true,
					...(usage ? { usage } : {}),
					details: {
						jobId: job.id,
						toolCallId: job.toolCallId,
						...(job.label ? { label: job.label } : {}),
						state,
						...(job.logPath ? { logPath: job.logPath } : {}),
					},
				});
			} catch (deliveryErr) {
				job.deliveryError = deliveryErr instanceof Error ? deliveryErr.message : String(deliveryErr);
				this.replaceLatestHistory(this.toSnapshot(job));
			}
		}
		job.resolveSettled?.();
	}

	listJobs(): { active: CodemodeAsyncJobSnapshot[]; recent: CodemodeAsyncJobSnapshot[] } {
		return {
			active: [...this.active.values()].map((job) => this.toSnapshot(job)),
			recent: [...this.history],
		};
	}

	private toSnapshot(job: InternalJob): CodemodeAsyncJobSnapshot {
		return {
			id: job.id,
			toolCallId: job.toolCallId,
			...(job.label ? { label: job.label } : {}),
			state: job.state,
			startedAt: job.startedAt,
			...(job.endedAt !== undefined ? { endedAt: job.endedAt } : {}),
			timeoutMs: job.timeoutMs,
			...(job.logPath ? { logPath: job.logPath } : {}),
			...(job.error ? { error: job.error } : {}),
			...(job.deliveryError ? { deliveryError: job.deliveryError } : {}),
		};
	}

	private recordHistory(snapshot: CodemodeAsyncJobSnapshot): void {
		this.history.unshift(snapshot);
		if (this.history.length > MAX_HISTORY_RECORDS) {
			this.history.length = MAX_HISTORY_RECORDS;
		}
	}

	private replaceLatestHistory(snapshot: CodemodeAsyncJobSnapshot): void {
		const idx = this.history.findIndex((item) => item.id === snapshot.id);
		if (idx >= 0) this.history[idx] = snapshot;
	}
}

export function formatCodemodeAsyncAccepted(options: {
	jobId: string;
	toolCallId: string;
	label?: string;
	timeoutMs: number;
}): string {
	const labelPart = options.label ? ` (${options.label})` : "";
	const timeoutSec = Math.ceil(options.timeoutMs / 1000);
	return [
		"Async codemode job accepted",
		`job_id: ${options.jobId}`,
		`tool_call_id: ${options.toolCallId}`,
		`status: running${labelPart}`,
		`timeout_s: ${timeoutSec}`,
		"Completion will be delivered once as a follow-up message when it finishes; you may answer the user or continue other work now.",
	].join("\n");
}

export function formatCodemodeAsyncCompletion(options: {
	jobId: string;
	toolCallId: string;
	label?: string;
	state: Exclude<CodemodeAsyncJobState, "running">;
	outputText: string;
	logPath?: string;
	storeWarning?: string;
}): string {
	const labelPart = options.label ? ` (${options.label})` : "";
	const lines = [
		`Async codemode job ${options.jobId}${labelPart} ${options.state} (origin tool_call_id: ${options.toolCallId})`,
	];
	if (options.logPath) lines.push(`log: ${options.logPath}`);
	if (options.storeWarning) lines.push(`warning: ${options.storeWarning}`);
	if (options.outputText.trim().length > 0) {
		lines.push("", options.outputText.trimEnd());
	}
	return lines.join("\n");
}
