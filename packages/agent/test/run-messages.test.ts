import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
} from "@leo-labs-ai/pi-ai";
import { describe, expect, it } from "vitest";
import { Agent, type AgentMessage, runAgentLoop, type StreamFn } from "../src/index.ts";

function responses(...messages: AssistantMessage[]): StreamFn {
	return () => {
		const stream = createAssistantMessageEventStream();
		stream.end(messages.shift()!);
		return stream;
	};
}

describe("session-backed run messages", () => {
	// #332: the headless session persists message_end and replaces the request context each turn.
	it("does not keep a second run array when turn hooks only need the current response", async () => {
		const log: AgentMessage[] = [];
		let eagerMessages = 0;
		let reads = 0;
		let readsBeforeEnd = 0;
		let end: AgentMessage[] = [];
		const agent = new Agent({
			streamFn: responses(...Array.from({ length: 40 }, (_, i) => fauxAssistantMessage(String(i)))),
			getMessageLog: () => ({
				get length() {
					return log.length;
				},
				at(index) {
					reads++;
					return log[index];
				},
			}),
			prepareRequest: () => ({ context: { messages: log.slice(-2) } }),
			finishTurn(turn) {
				const descriptor = Object.getOwnPropertyDescriptor(turn, "newMessages");
				eagerMessages = Math.max(eagerMessages, descriptor?.value?.length ?? 0);
				readsBeforeEnd = reads;
				if (log.length < 41) return { action: "continue" };
			},
		});
		agent.subscribe((event) => {
			if (event.type === "message_end") log.push(event.message);
			if (event.type === "agent_end") end = event.messages;
		});
		await agent.prompt("start");
		expect(log).toHaveLength(41);
		expect(eagerMessages).toBe(0);
		// One identity check per append and exactly one replay at agent_end, not one per turn.
		expect(readsBeforeEnd).toBe(log.length);
		expect(reads).toBe(2 * log.length);
		expect(end).toEqual(log);
		expect(end).not.toBe(log);
	});

	it("returns the prompt snapshot, unlogged steering and logged responses on explicit end", async () => {
		const original = { role: "user", content: "start", timestamp: 1 } as const;
		const prompts: AgentMessage[] = [original];
		const steering = { role: "user", content: "steer", timestamp: 2 } as const;
		const reply = fauxAssistantMessage("done");
		const log: (AgentMessage | undefined)[] = [];
		let end: AgentMessage[] | undefined;
		const result = await runAgentLoop(
			prompts,
			{ messages: [] },
			{
				model: createFauxCore({}).getModel(),
				convertToLlm: () => [],
				getSteeringMessages: async () => [steering],
				finishTurn: () => ({ action: "end" }),
			},
			(event) => {
				if (event.type === "message_end" && event.message !== steering) log.push(undefined, event.message);
				if (event.type === "message_end" && event.message === original) prompts[0] = steering;
				if (event.type === "agent_end") end = event.messages;
			},
			undefined,
			responses(reply),
			log,
		);
		expect(result).toBe(end);
		expect(result).toEqual([original, steering, reply]);
	});

	it("keeps one live array across early hook reads, tool results and agent_end", async () => {
		const log: AgentMessage[] = [];
		const first = fauxAssistantMessage(fauxToolCall("unknown", {}), { stopReason: "toolUse" });
		const last = fauxAssistantMessage("done");
		let early: AgentMessage[] | undefined;
		let next: AgentMessage[] | undefined;
		let end: AgentMessage[] | undefined;
		const agent = new Agent({
			streamFn: responses(first, last),
			getMessageLog: () => log,
			finishTurn(turn) {
				early ??= turn.newMessages;
			},
			prepareNextTurnWithContext(turn) {
				next = turn.newMessages;
				return { context: { messages: [] } };
			},
		});
		agent.subscribe((event) => {
			if (event.type === "message_end") log.push(event.message);
			if (event.type === "agent_end") end = event.messages;
		});
		await agent.prompt("start");
		expect(early).toBe(next);
		expect(early).toBe(end);
		expect(end).toEqual(log);
		expect(end?.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(end?.[2]).toMatchObject({ isError: true });
	});

	it.each(["aborted", "error"] as const)(
		"limits an %s continuation to its own emitted messages",
		async (stopReason) => {
			const history = { role: "user", content: "before", timestamp: 1 } as const;
			const log: AgentMessage[] = [history];
			const failed = fauxAssistantMessage("failed", { stopReason });
			const agent = new Agent({
				initialState: { messages: log },
				streamFn: responses(failed),
				getMessageLog: () => log,
				finishTurn(turn) {
					turn.newMessages = [];
					return { action: "continue" };
				},
			});
			let end: AgentMessage[] = [];
			agent.subscribe((event) => {
				if (event.type === "message_end") log.push(history, event.message);
				if (event.type === "agent_end") end = event.messages;
			});
			await agent.continue();
			expect(end).toEqual([failed]);
			expect(end[0]).toBe(failed);
		},
	);
});
