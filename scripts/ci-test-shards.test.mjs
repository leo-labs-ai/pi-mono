import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, matchesGlob, resolve } from "node:path";
import test from "node:test";
import { runShard } from "./ci/run-shard.mjs";
import { planShards, refit, testFiles } from "./ci-test-shards.mjs";

test("longest first, least loaded, stable ties independent of discovery order", () => {
	const times = { a: 1, b: 1, c: 5, d: 7, e: 9, f: 10 };
	const files = Object.keys(times);
	const shards = planShards(files, times, 3);
	assert.deepEqual(
		shards.map((s) => s.files),
		[
			["f", "b"],
			["e", "a"],
			["d", "c"],
		],
	);
	assert.deepEqual(planShards(files.reverse(), times, 3), shards);
});

test("new files use the measured median and stale entries never select tests", () => {
	const files = ["new", "a", "b", "bad"];
	const shards = planShards(files, { old: 4000, a: 2, b: 8, bad: -1 }, 1);
	assert.deepEqual(shards, [{ files: ["b", "bad", "new", "a"], weight: 20 }]);
	assert.deepEqual(
		planShards(files, {}, 2).map((s) => s.weight),
		[2, 2],
	);
	for (const count of [0, 1.5, 5]) assert.throws(() => planShards(files, {}, count));
});

test("splits the costliest eligible suite and starts a smaller suite only once", () => {
	const times = {
		"packages/heavy/a": 8,
		"packages/heavy/b": 7,
		"packages/light/c": 3,
		"packages/light/d": 2,
	};
	const [first, second] = planShards(Object.keys(times), times, 2);
	assert.deepEqual(first.files, ["packages/heavy/a"]);
	assert.deepEqual(second.files, ["packages/heavy/b", "packages/light/c", "packages/light/d"]);
});

test("refit takes medians for current files only and preserves missing measurements", () => {
	assert.deepEqual(
		refit(["a", "b", "c"], { b: 9, old: 1 }, [
			{ a: 30, b: -1 },
			{ a: 20, b: "2" },
			{ a: 9000, old: 1 },
		]),
		{ a: 30, b: 9, c: null },
	);
	assert.throws(() => refit(["a"], {}, [{ a: null }]), /No matching/);
});

// Use the workspace runners' globs independently of the planner and timing table.
test("repository discovery matches the Node and Vitest test patterns", () => {
	const tracked = execFileSync("git", ["ls-files", "-z", "scripts", "packages"], { encoding: "utf8" });
	const expected = tracked.split("\0").filter((file) => {
		if (file.startsWith("scripts/")) return matchesGlob(file, "scripts/*.test.{mjs,ts}");
		if (file.startsWith("packages/tui/")) return matchesGlob(file, "packages/tui/test/*.test.ts");
		if (file.startsWith("packages/evals/")) return matchesGlob(file, "packages/evals/test/**/*.test.ts");
		if (file.startsWith("packages/durable/test-workers/")) {
			return matchesGlob(file, "packages/durable/test-workers/*.test.ts");
		}
		return matchesGlob(file, "packages/*/**/*.{test,spec}.?(c|m)[jt]s?(x)");
	});
	assert.deepEqual(testFiles().sort(), expected.sort());
});

test("the repository plan covers each file once and preserves suite-specific commands", () => {
	const files = testFiles();
	const timings = JSON.parse(readFileSync(".github/test-timings.json", "utf8"));
	const shards = planShards(files, timings, 2);
	assert.deepEqual(shards.flatMap((s) => s.files).sort(), files.sort());
	assert.ok(shards[0].files.some((f) => f.startsWith("packages/env/")));
	assert.ok(!shards[1].files.some((f) => f.startsWith("packages/env/")));
	const commands = [];
	const vitest = resolve("node_modules/vitest/dist/cli.js");
	for (const shard of shards) {
		const emitted = [];
		runShard(shard.files, (cwd, args, env) => {
			commands.push({ cwd, args, env });
			for (const arg of args) {
				if (isAbsolute(arg) && arg !== vitest) emitted.push(arg);
			}
		});
		// Durable runs by config, so only the other workspaces pass explicit paths.
		const explicit = shard.files.filter((file) => !file.startsWith("packages/durable/"));
		assert.deepEqual(emitted.sort(), explicit.map((file) => resolve(file)).sort());
	}
	const durable = commands.filter((c) => c.cwd === "packages/durable");
	assert.equal(durable.length, 4);
	assert.equal(durable[1].env.PI_DURABLE_DOCUMENT_RETENTION_MS, "0");
	assert.equal(durable[2].args.at(-1), "vitest.store.config.ts");
	assert.equal(durable[3].args.at(-1), "test-workers/vitest.config.ts");
	assert.ok(commands.some((c) => c.args.includes("vitest.test.config.ts")));
	assert.ok(commands.some((c) => c.cwd === "packages/tui" && c.args.includes("--test")));
});
