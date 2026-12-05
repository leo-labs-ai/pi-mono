import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-duplicate-tests.ts", import.meta.url));

async function run(t: { after: (fn: () => Promise<void>) => void }, files: Record<string, string>) {
	const root = await mkdtemp(join(tmpdir(), "pi-dup-tests-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const [name, text] of Object.entries(files)) {
		const path = join(root, name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, text);
	}
	return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

test("flags identical bodies and duplicate titles inside one describe", async (t) => {
	const result = await run(t, {
		"same.test.ts": `
			describe("group", () => {
				it("alpha", () => {
					const x = 1; // kept
					return x + 2;
				});
				it("beta", () => { const x=1; return x+2; });
				it("same", () => { return 1; });
				it("same", () => { return 2; });
			});
			describe("other", () => {
				it("alpha", () => { const x = 1; return x + 2; });
			});
		`,
	});
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/dup test: "beta" at same\.test\.ts:\d+ is identical to same\.test\.ts:\d+\. Delete one or parametrise with it\.each\./,
	);
	assert.match(
		result.stderr,
		/dup test: "same" at same\.test\.ts:\d+ duplicates title at same\.test\.ts:\d+\. Rename one\./,
	);
	assert.doesNotMatch(result.stderr, /dup test: "alpha"/);
});

test("flags identical bodies when the file has no describe", async (t) => {
	const result = await run(t, {
		"top.test.ts": `
			test("left", () => { return 1; });
			test("right", () => {
				return 1; /* same value */
			});
		`,
	});
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/dup test: "right" at top\.test\.ts:\d+ is identical to top\.test\.ts:\d+\. Delete one or parametrise with it\.each\./,
	);
});

test("accepts distinct cases, significant literal text, it.each, and copies in another file", async (t) => {
	const result = await run(t, {
		"ok.test.ts": `
			describe("group", () => {
				it("one", () => { return "a b"; });
				it("two", () => { return "ab"; });
				it("re", () => { return /a+b/; });
				it("re spaced", () => { return /a + b/; });
				it.each([1, 2])("n %s", (n) => { return n; });
			});
		`,
		"other.test.ts": `
			test("one", () => { return "a b"; });
		`,
	});
	assert.equal(result.status, 0, result.stderr);
});

test("allowlists a duplicate only when the entry gives a reason and matches", async (t) => {
	const source = `
		describe("group", () => {
			it("alpha", () => { return 1; });
			it("beta", () => { return 1; });
		});
	`;
	const allowed = await run(t, {
		"kept.test.ts": source,
		"scripts/duplicate-test-allowlist.json": JSON.stringify([
			{
				file: "kept.test.ts",
				kind: "body",
				title: "beta",
				reason: "same assertion, inputs come from the title",
			},
		]),
	});
	assert.equal(allowed.status, 0, allowed.stderr);

	const blank = await run(t, {
		"kept.test.ts": source,
		"scripts/duplicate-test-allowlist.json": JSON.stringify([
			{ file: "kept.test.ts", kind: "body", title: "beta", reason: "   " },
		]),
	});
	assert.equal(blank.status, 1);
	assert.match(blank.stderr, /need file, kind, title, and a reason/);
});
