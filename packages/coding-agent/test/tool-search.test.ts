import type { AgentTool } from "@leo-labs-ai/pi-agent-core";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { ToolNamespace } from "../src/core/extensions/types.ts";
import { createCodemodeDescription } from "../src/extensions/codemode/tool.ts";
import { Bm25Ranker, createToolSearchDocument, tokenize } from "../src/extensions/tool-search/tool.ts";

function tool(name: string, description: string, properties: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Unsafe({ type: "object", properties }),
		execute: async () => ({ content: [], details: undefined }),
	};
}

describe("tokenize", () => {
	it("splits camelCase and snake_case, drops stop words, and folds plurals", () => {
		expect(tokenize("listIssues for the GitHub_repo")).toEqual(["list", "issue", "git", "hub", "repo"]);
		expect(tokenize("searches queries HTTPServer")).toEqual(["search", "query", "http", "server"]);
	});
});

describe("Bm25Ranker", () => {
	const tools = [
		tool("mcp__github__list_issues", "List issues in a repository.", {
			state: { type: "string", description: "open or closed" },
		}),
		tool("mcp__github__create_pull_request", "Open a pull request."),
		tool("mcp__linear__search_issues", "Search Linear issues by text."),
		tool("mcp__docs__search", "Search the documentation."),
	];
	const documents = tools.map((entry) => createToolSearchDocument(entry));

	it("ranks by term relevance and respects the limit", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("issue", documents, 8).map((match) => match.name)).toEqual([
			"mcp__linear__search_issues",
			"mcp__github__list_issues",
		]);
		expect(ranker.rank("pull requests", documents, 8)[0].name).toBe("mcp__github__create_pull_request");
		expect(ranker.rank("search", documents, 1)).toHaveLength(1);
		// Property names and descriptions are searchable.
		expect(ranker.rank("closed", documents, 8).map((match) => match.name)).toEqual(["mcp__github__list_issues"]);
	});

	it("scores terms most MCP tools share only from the tool name", () => {
		const cua = { name: "mcp__cua_driver", instructions: "Read results back. No shell; read files elsewhere." };
		const documents = [
			createToolSearchDocument(tool("mcp__cua_driver__page", "Page text, with consent."), cua),
			createToolSearchDocument(tool("mcp__cua_driver__clipboard_read", "Clipboard contents."), cua),
			createToolSearchDocument(tool("mcp__cua_driver__get_window_state", "Window state."), cua),
			createToolSearchDocument(tool("mcp__cua_driver__launch_app", "Launch an app."), cua),
			createToolSearchDocument(tool("mcp__cua_driver__set_value", "Set a value."), cua),
			createToolSearchDocument(tool("notes", "Read a file from the shell.")),
		];
		const names = (query: string) => new Bm25Ranker().rank(query, documents, 8).map((match) => match.name);
		// "read", "file" and "shell" are in every document: only names and non-MCP tools match them.
		expect(names("read file shell").sort()).toEqual(["mcp__cua_driver__clipboard_read", "notes"]);
		expect(names("window state")).toEqual(["mcp__cua_driver__get_window_state"]);
		// A rare description word still loads the MCP tool.
		expect(names("consent")).toEqual(["mcp__cua_driver__page"]);
	});

	it("keeps description matches in small catalogs", () => {
		const documents = [
			tool("mcp__x__capture", "Take a screenshot of the window."),
			tool("mcp__x__snap", "Screenshot one region."),
		].map((entry) => createToolSearchDocument(entry));
		const names = new Bm25Ranker().rank("screenshot", documents, 8).map((match) => match.name);
		expect(names.sort()).toEqual(["mcp__x__capture", "mcp__x__snap"]);
	});

	it("returns nothing for unknown or empty queries", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("kubernetes", documents, 8)).toEqual([]);
		expect(ranker.rank("the", documents, 8)).toEqual([]);
		// Known v1 limit: no synonyms, so "tickets" does not find "issues".
		expect(ranker.rank("tickets", documents, 8)).toEqual([]);
	});

	it("requires every + term in matching metadata (#653)", () => {
		const ranker = new Bm25Ranker();
		const cloudflare = createToolSearchDocument(
			tool("mcp__cloudflare__execute", "Search messages and update resources."),
		);
		const slack = createToolSearchDocument(tool("mcp__slack__search", "Search Slack messages."));
		expect(ranker.rank("+slack search messages", [cloudflare], 1)).toEqual([]);
		expect(ranker.rank("search (+slack) messages", [cloudflare], 1)).toEqual([]);
		expect(ranker.rank("search,+slack messages", [cloudflare], 1)).toEqual([]);
		expect(ranker.rank("+slack search messages", [cloudflare, slack], 8).map((match) => match.name)).toEqual([
			"mcp__slack__search",
		]);
		expect(ranker.rank("+slack +missing search", [slack], 8)).toEqual([]);
		expect(ranker.rank("+the search", [slack], 8)).toEqual([]);
		expect(ranker.rank("+ search", [slack], 8)).toEqual([]);
		const neutralName = createToolSearchDocument(tool("mcp__x__run", "Search Slack messages."));
		expect(new Bm25Ranker({ genericShare: 0, genericMinDocuments: 1 }).rank("+slack", [neutralName], 8)).toHaveLength(
			1,
		);
	});

	it("includes the namespace in the search text", () => {
		const document = createToolSearchDocument(tool("mcp__x__run", "Run it."), {
			name: "mcp__x",
			description: "Kubernetes cluster tools",
		});
		expect(new Bm25Ranker().rank("kubernetes", [document], 8)).toEqual([
			{ name: "mcp__x__run", score: expect.any(Number) },
		]);
	});
});

describe("codemode description catalog", () => {
	const plain = tool("read_notes", "Read notes.");
	const github = ["a", "b", "c"].map((suffix) => tool(`mcp__github__${suffix}`, `GitHub ${suffix}.`));
	const docs = [tool("mcp__docs__search", "Search docs."), tool("mcp__docs__long", "Long ".repeat(200))];
	const all = [plain, ...github, ...docs];
	const namespaces = new Map<string, ToolNamespace>([
		...github.map((entry) => [entry.name, { name: "mcp__github", description: "GitHub server" }] as const),
		...docs.map((entry) => [entry.name, { name: "mcp__docs" }] as const),
	]);

	it("lists everything without a budget", () => {
		const description = createCodemodeDescription(all, { namespaces });
		expect(description).toContain("Nested tools:");
		expect(description).toContain("## mcp__github\nGitHub server");
		expect(description).toContain("## mcp__docs\n\n### `mcp__docs");
		// The search guidance is always there, so tools that appear later do not change it.
		expect(description).toContain("find unlisted tools, such as MCP tools");
		// #10555: the lookup helpers are async; without `await` scripts serialize the promise as {}.
		expect(description).toContain("`await searchTools(query, { limit?, namespace? })`");
		expect(description).toContain("`await describeTool(name)`");
		expect(description).toContain("`await describeNamespace(name)`");
	});

	it("fills the budget round-robin, cheapest first, and says what is missing", () => {
		// Each small section costs about 42 tokens: one tool per group, then one more.
		const description = createCodemodeDescription(all, { namespaces, inlineBudget: 170 });
		expect(description).toContain("### `read_notes`");
		expect(description).toContain("## mcp__docs (some tools not listed)");
		expect(description).toContain("### `mcp__docs__search`");
		expect(description).not.toContain("### `mcp__docs__long`");
		expect(description).toContain("## mcp__github (some tools not listed)");
		expect(description).toContain("find unlisted tools, such as MCP tools");
		// Deterministic: the same input gives the same description.
		expect(createCodemodeDescription(all, { namespaces, inlineBudget: 170 })).toBe(description);
	});

	it("leaves deferred tools and their namespaces out entirely", () => {
		const deferred = new Set(github.map((entry) => entry.name));
		const description = createCodemodeDescription(all, { namespaces, deferred });
		expect(description).not.toContain("mcp__github");
		// Deferred tools, such as those of a server that connects later, do not change the description.
		expect(description).toBe(createCodemodeDescription([plain, ...docs], { namespaces }));
	});

	it("leaves namespace instructions out", () => {
		const description = createCodemodeDescription(github, {
			namespaces: new Map(
				github.map((entry) => [entry.name, { name: "mcp__github", instructions: "Long usage guide." }] as const),
			),
		});
		expect(description).toContain("## mcp__github\n\n### `mcp__github__a`");
		expect(description).not.toContain("Long usage guide.");
	});

	it("lists only namespaces with a zero budget", () => {
		const description = createCodemodeDescription(all, { namespaces, inlineBudget: 0 });
		expect(description).toContain("## mcp__docs (tools not listed)");
		expect(description).not.toContain("codemode tool declaration:");
	});
});
