import { expect, it } from "vitest";
import { createMcpExtension } from "../../../src/extensions/mcp/index.ts";
import { createHarness, createTestUiContext } from "../harness.ts";

// #729: the startup report uses the manager row's status; /mcp prints the stored error in full.
it.each([
	{
		failure: new TypeError("fetch failed", {
			cause: Object.assign(new Error("connect https://example.invalid/?token=private"), { code: "ECONNREFUSED" }),
		}),
		expected: "fetch failed: ECONNREFUSED",
	},
	{
		// Node fetch reports this when an HTTPS URL points to a plain HTTP server.
		failure: new TypeError("fetch failed", {
			cause: Object.assign(new Error("wrong version number\nlease=private"), {
				code: "ERR_SSL_WRONG_VERSION_NUMBER",
			}),
		}),
		expected: "fetch failed: ERR_SSL_WRONG_VERSION_NUMBER",
	},
	{
		failure: new Error("fetch failed", { cause: new Error("socket hang up\nAuthorization: Bearer private") }),
		expected: "fetch failed: socket hang up",
	},
	{
		failure: new TypeError("fetch failed", {
			cause: new Error("connection closed", { cause: { code: "UND_ERR_SOCKET" } }),
		}),
		expected: "fetch failed: UND_ERR_SOCKET",
	},
	{
		failure: new TypeError("fetch failed", { cause: new Error("connect ETIMEDOUT 127.0.0.1 lease=private") }),
		expected: "fetch failed: ETIMEDOUT",
	},
	{
		failure: new TypeError("fetch failed", {
			cause: Object.assign(new Error("Authorization: Bearer private"), { code: "PRIVATE_TOKEN" }),
		}),
		expected: "fetch failed",
	},
	{
		failure: new Error("fetch failed", { cause: new Error("lease=private") }),
		expected: "fetch failed",
	},
	{ failure: new Error("connection closed"), expected: "connection closed" },
])("reports the MCP connection failure as $expected", async ({ failure, expected }) => {
	const mcp = createMcpExtension({
		loadConfig: () => ({
			servers: [{ name: "docs", config: { command: "unused", exposure: "direct" }, source: "test" }],
			errors: [],
		}),
		createTransport: () => {
			throw failure;
		},
	});
	const harness = await createHarness({ extensionFactories: [mcp] });
	try {
		const notifications: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		await harness.session.prompt("/mcp");
		expect(notifications).toEqual([
			`MCP servers need attention:\n  docs: failed: ${expected}\nRun /mcp to fix.`,
			`docs: failed (direct)\n    ${expected}`,
		]);
	} finally {
		harness.cleanup();
	}
});
