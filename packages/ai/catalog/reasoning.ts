import type { ThinkingLevelMap } from "../src/types.ts";
import { THINKING_LEVELS } from "../src/utils/model-operations.ts";
import type { ModelsDevReasoningOption } from "./sources/models-dev.ts";

/**
 * Converts models.dev verified effort values into Pi's selectable thinking levels.
 * Values without a Pi equivalent (`default` and JSON `null`) are intentionally
 * omitted.
 */
export function getEffortThinkingLevelMap(options: readonly ModelsDevReasoningOption[]): ThinkingLevelMap | undefined {
	const effortValues = options.flatMap((option) => (option.type === "effort" ? option.values : []));
	if (effortValues.length === 0) return undefined;

	const supported = new Set(effortValues);
	if (!THINKING_LEVELS.some((level) => supported.has(level)) && !supported.has("none")) return undefined;

	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of THINKING_LEVELS) {
		if (level === "persistent") {
			if (supported.has(level)) map.persistent = level;
		} else {
			map[level] = supported.has(level) ? level : null;
		}
	}
	return map;
}
