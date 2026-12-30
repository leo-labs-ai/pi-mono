import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEventResult } from "./types.ts";

type HookMessage = NonNullable<BeforeAgentStartEventResult["message"]>;

/** Bound each hook's model-visible text before it reaches either the session or the provider. */
export async function limitHookContext(message: HookMessage): Promise<HookMessage> {
	const { content } = message;
	if (message.modelVisible === false || !content) return message;

	// Match the four-characters-per-token estimate used for compaction.
	const configured = Number(process.env.PI_HOOK_CONTEXT_MAX_TOKENS);
	const maxChars = (Number.isSafeInteger(configured) && configured > 0 ? configured : 2500) * 4;
	const text =
		typeof content === "string"
			? content
			: content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("");
	if (text.length <= maxChars) return message;

	const notice = await saveHookOutput(text);
	// For tiny budgets, keep the recovery path even when the notice alone exceeds the limit.
	const available = Math.max(4, maxChars - notice.length);
	let head = Math.ceil(available / 2);
	let tail = text.length - Math.floor(available / 2);
	if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--;
	if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++;

	if (typeof content === "string") {
		return { ...message, content: text.slice(0, head) + notice + text.slice(tail) };
	}

	// Slice across text blocks as one budget, leaving images in their original order.
	const preview: typeof content = [];
	let offset = 0;
	for (const part of content) {
		if (part.type === "image") {
			preview.push(part);
			continue;
		}
		const end = offset + part.text.length;
		let excerpt = part.text.slice(0, Math.max(0, head - offset));
		if (offset <= head && head < end) excerpt += notice;
		if (end > tail) excerpt += part.text.slice(Math.max(0, tail - offset));
		if (excerpt) preview.push({ ...part, text: excerpt });
		offset = end;
	}
	return { ...message, content: preview };
}

async function saveHookOutput(text: string): Promise<string> {
	let directory: string | undefined;
	try {
		directory = await mkdtemp(join(tmpdir(), "pi-hook-output-"));
		const path = join(directory, "output.txt");
		await writeFile(path, text, { mode: 0o600, flag: "wx" });
		return `\n[Hook context truncated. Full output: ${path}]\n`;
	} catch {
		if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
		return "\n[Hook context truncated. Could not save full output to the temporary directory.]\n";
	}
}
