import { createHash } from "node:crypto";
import {
	fauxAssistantMessage,
	type Message,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@leo-labs-ai/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

function prefixHash(messages: Message[], options: SimpleStreamOptions | undefined): string {
	return createHash("sha256")
		.update(JSON.stringify([options?.reasoning, messages]))
		.digest("hex");
}

describe("#610 compaction effort", () => {
	let harness: Harness;
	let efforts: SimpleStreamOptions["reasoning"][];

	beforeEach(async () => {
		harness = await createHarness({
			models: [
				{ id: "reasoner", reasoning: true },
				{ id: "other", reasoning: true },
			],
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		efforts = [];
	});

	afterEach(() => harness.cleanup());

	function summary(_context: TranscriptContext, options: SimpleStreamOptions | undefined) {
		efforts.push(options?.reasoning);
		return fauxAssistantMessage("Checkpoint");
	}

	it("keeps the live request prefix when high is selected before compaction", async () => {
		const { session } = harness;
		let prefixLength = 0;
		let liveHash = "";
		const summaries: { effort: SimpleStreamOptions["reasoning"]; hash: string }[] = [];
		harness.setResponses([
			(context, options) => {
				prefixLength = context.messages.length;
				liveHash = prefixHash(context.messages, options);
				return fauxAssistantMessage("First answer");
			},
			(context, options) => {
				summaries.push({
					effort: options?.reasoning,
					hash: prefixHash(context.messages.slice(0, prefixLength), options),
				});
				return fauxAssistantMessage("Checkpoint");
			},
		]);
		session.setThinkingLevel("low");
		await session.prompt("First turn");
		session.setThinkingLevel("high");
		await session.compact();

		expect(summaries).toEqual([{ effort: "low", hash: liveHash }]);
		expect(session.thinkingLevel).toBe("high");
	});

	it.each(["error", "aborted"] as const)(
		"keeps the pin on stopReason %s and retires it only after success",
		async (stopReason) => {
			const { session, sessionManager } = harness;
			harness.setResponses([
				fauxAssistantMessage("First answer"),
				(_context, options) => {
					efforts.push(options?.reasoning);
					return fauxAssistantMessage("Partial", { stopReason, errorMessage: "Interrupted" });
				},
				summary,
				fauxAssistantMessage("Next window"),
				summary,
				summary,
			]);
			session.setThinkingLevel("low");
			await session.prompt("First turn");
			session.setThinkingLevel("high");
			const leaf = sessionManager.getLeafId();
			await expect(session.compact()).rejects.toThrow(
				stopReason === "aborted" ? "Compaction cancelled" : "Interrupted",
			);
			expect(sessionManager.getLeafId()).toBe(leaf);
			expect(session.thinkingLevel).toBe("high");
			await session.compact();
			expect(efforts).toEqual(["low", "low"]);

			// The retained low reply predates the checkpoint. Both halves now belong to the high window.
			await session.prompt("Continue");
			session.setThinkingLevel("medium");
			await session.compact();
			expect(efforts).toEqual(["low", "low", "high", "high"]);
		},
	);

	// #610: neither the split-turn heading nor the other summary can replace missing text.
	const thinkingOnly = fauxAssistantMessage({ type: "thinking", thinking: "Deliberating" });
	it.each([
		{ missing: "turn prefix without history", turns: 1, responses: [thinkingOnly] },
		{ missing: "history", turns: 2, responses: [thinkingOnly, fauxAssistantMessage("Turn summary")] },
		{
			missing: "turn prefix after history",
			turns: 2,
			responses: [fauxAssistantMessage("History"), fauxAssistantMessage(" \n\t")],
		},
	])("keeps the instruction and pin on an empty $missing summary", async ({ turns, responses }) => {
		const { session, sessionManager } = harness;
		harness.setResponses([fauxAssistantMessage("First answer"), fauxAssistantMessage("Second answer")]);
		session.setThinkingLevel("low");
		await session.prompt("Keep the original plan");
		if (turns === 2) await session.prompt("Continue");
		session.setThinkingLevel("high");
		const leaf = sessionManager.getLeafId();
		const messages = structuredClone(session.messages);

		harness.setResponses(responses);
		await expect(session.compact()).rejects.toThrow("no summary text");
		expect(sessionManager.getLeafId()).toBe(leaf);
		expect(session.messages).toEqual(messages);

		harness.setResponses([summary, summary]);
		await session.compact();
		expect(efforts).toEqual(turns === 1 ? ["low"] : ["low", "low"]);
	});

	it.each([
		{ first: "off", latest: "high", expected: "high" },
		{ first: "high", latest: "off", expected: undefined },
	] as const)(
		"uses the latest reply's effort after a change from $first to $latest",
		async ({ first, latest, expected }) => {
			const { session } = harness;
			harness.setResponses([fauxAssistantMessage("First"), fauxAssistantMessage("Second"), summary, summary]);
			session.setThinkingLevel(first);
			await session.prompt("One");
			session.setThinkingLevel(latest);
			await session.prompt("Two");
			// No reply used this selection, so it wrote no cached prefix.
			session.setThinkingLevel("medium");
			await session.compact();
			expect(efforts).toEqual([expected, expected]);
		},
	);

	it("uses the latest effort for both automatic summaries after a later turn changes effort", async () => {
		const { session, settingsManager } = harness;
		harness.setResponses([fauxAssistantMessage("First"), fauxAssistantMessage("Second"), summary, summary]);
		session.setThinkingLevel("medium");
		await session.prompt("One");
		session.setThinkingLevel("high");
		session.subscribe((event) => {
			if (event.type === "agent_end") {
				settingsManager.applyOverrides({ compaction: { reserveTokens: harness.getModel().contextWindow - 1 } });
			}
		});
		await session.prompt("Two");
		expect(harness.eventsOfType("compaction_end").at(-1)?.reason).toBe("threshold");
		expect(efforts).toEqual(["high", "high"]);
	});

	it("skips a failed reply when looking for the latest effort", async () => {
		const { session } = harness;
		harness.setResponses([
			fauxAssistantMessage("First"),
			fauxAssistantMessage("Partial", { stopReason: "error", errorMessage: "Interrupted" }),
			summary,
			summary,
		]);
		session.setThinkingLevel("low");
		await session.prompt("One");
		session.setThinkingLevel("high");
		await session.prompt("Two");
		await session.compact();
		expect(efforts).toEqual(["low", "low"]);
	});

	it("does not borrow another model's pin or enable thinking for standalone fallback", async () => {
		const { session } = harness;
		harness.setResponses([
			fauxAssistantMessage("First"),
			fauxAssistantMessage("Second"),
			(_context, options) => {
				efforts.push(options?.reasoning);
				return fauxAssistantMessage("Partial", { stopReason: "length" });
			},
			summary,
			summary,
		]);
		session.setThinkingLevel("low");
		await session.prompt("One");
		await session.setModel(harness.models[1]);
		session.setThinkingLevel("high");
		await session.prompt("Two");
		session.setThinkingLevel("off");
		await session.compact();
		expect(efforts).toEqual(["high", undefined, undefined]);
	});
});
