import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@leo-labs-ai/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { limitHookContext } from "../../../src/core/extensions/hook-context.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// #612: before_agent_start messages are Pi's additional hook context.
describe("hook context budget", () => {
	let harness: Harness | undefined;
	let directory: string;
	const tempVariable = process.platform === "win32" ? "TEMP" : "TMPDIR";
	const base = { customType: "noisy", display: false };

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "hook-test-"));
		vi.stubEnv(tempVariable, directory);
		vi.stubEnv("PI_HOOK_CONTEXT_MAX_TOKENS", undefined);
	});

	afterEach(async () => {
		harness?.cleanup();
		harness = undefined;
		await rm(directory, { recursive: true, force: true });
	});

	function outputPath(preview: string): string {
		const path = preview.match(/Full output: (.+)\]/)?.[1];
		if (!path) throw new Error("Missing hook output path");
		return path;
	}

	it("keeps only a head, file path and tail in the transcript and model request", async () => {
		const content = `HEAD${"a".repeat(6000)}PRIVATE_MIDDLE${"b".repeat(6000)}TAIL`;
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => ({ message: { customType: "noisy", content, display: false } }));
				},
			],
		});
		let request = "";
		harness.setResponses([
			(context) => {
				request = getMessageText(context.messages.at(-1));
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("hello");

		const transcript = harness.sessionManager.buildSessionContext().messages;
		const preview = getMessageText(transcript.find((message) => message.role === "custom"));
		expect(preview.length).toBeLessThanOrEqual(2500 * 4);
		expect(preview.startsWith("HEAD")).toBe(true);
		expect(preview.endsWith("TAIL")).toBe(true);
		expect(preview).not.toContain("PRIVATE_MIDDLE");
		expect(request).toBe(preview);
		const path = outputPath(preview);
		expect(await readFile(path, "utf8")).toBe(content);
		if (process.platform !== "win32") expect((await stat(path)).mode & 0o077).toBe(0);
	});

	it("passes small, exact-limit and UI-only messages through without writing files", async () => {
		for (const message of [
			{ ...base, content: "  small\n" },
			{ ...base, content: "a".repeat(10_000) },
			{ ...base, content: "b".repeat(10_001), modelVisible: false },
		]) {
			expect(await limitHookContext(message)).toBe(message);
		}
		expect(await readdir(directory)).toEqual([]);
	});

	it("shares the configured budget across text blocks and preserves images and metadata", async () => {
		vi.stubEnv("PI_HOOK_CONTEXT_MAX_TOKENS", "100");
		const image = { type: "image", data: "AQID", mimeType: "image/png" } as const;
		const first = { type: "text", text: "A".repeat(200) } as const;
		const last = { type: "text", text: "B".repeat(201) } as const;
		const message = { ...base, display: true, details: { id: 1 }, content: [first, image, last] };
		const result = await limitHookContext(message);
		expect(result).toMatchObject({
			display: true,
			details: message.details,
			content: [expect.anything(), image, expect.anything()],
		});
		if (typeof result.content === "string") throw new Error("Expected mixed content");
		const preview = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		expect(preview).toMatch(/^A+\n\[Hook context truncated\..+\]\nB+$/);
		expect(preview.length).toBeLessThanOrEqual(400);
		expect(await readFile(outputPath(preview), "utf8")).toBe(first.text + last.text);
	});

	it("keeps distinct recoverable files and whole Unicode characters even with a tiny budget", async () => {
		vi.stubEnv("PI_HOOK_CONTEXT_MAX_TOKENS", "1");
		const contents = ["𐐀first𐐁", "𐐀second𐐁"];
		const results = await Promise.all(contents.map((content) => limitHookContext({ ...base, content })));
		for (const [i, result] of results.entries()) {
			const preview = getMessageText(result);
			expect(preview).toMatch(/^𐐀\n\[Hook context truncated\..+\]\n𐐁$/);
			expect(await readFile(outputPath(preview), "utf8")).toBe(contents[i]);
		}
	});

	it("falls back to the default for invalid limits and stays bounded when saving fails", async () => {
		vi.stubEnv("PI_HOOK_CONTEXT_MAX_TOKENS", "invalid");
		vi.stubEnv(tempVariable, join(directory, "missing"));
		const content = `HEAD${"x".repeat(10_000)}TAIL`;
		const preview = getMessageText(await limitHookContext({ ...base, content }));
		expect(preview).toMatch(/^HEADx+\n\[Hook context truncated\. Could not save.+\]\nx+TAIL$/);
		expect(preview.length).toBe(10_000);
		expect(preview).not.toContain("Full output:");
	});
});
