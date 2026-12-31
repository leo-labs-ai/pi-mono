// Invoked only through test.sh so test subprocesses inherit its isolated environment.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve } from "node:path";
import { planShards, testFiles, workspace } from "../ci-test-shards.mjs";

export function runShard(files, run) {
	const groups = Object.groupBy(files, workspace);
	for (const [cwd, selected] of Object.entries(groups)) {
		const paths = selected.map((file) => resolve(file));
		if (cwd === "." || cwd === "packages/tui") {
			run(cwd, [
				"--test",
				"--test-reporter=dot",
				"--test-reporter-destination=stdout",
				`--test-reporter=${resolve("scripts/ci/node-timings.mjs")}`,
				`--test-reporter-destination=${join(tmpdir(), cwd === "." ? "scripts.jsonl" : "tui.jsonl")}`,
				...paths,
			]);
			continue;
		}

		const vitest = [
			resolve("node_modules/vitest/dist/cli.js"),
			"--run",
			"--reporter=dot",
			"--reporter=github-actions",
			`--reporter=${resolve("scripts/ci/vitest-timings.mjs")}`,
		];
		if (cwd === "packages/durable") {
			run(cwd, vitest);
			run(cwd, vitest, { PI_DURABLE_DOCUMENT_RETENTION_MS: "0" });
			run(cwd, [...vitest, "--config", "vitest.store.config.ts"]);
			run(cwd, [...vitest, "--config", "test-workers/vitest.config.ts"]);
		} else if (cwd === "packages/evals") {
			run(cwd, [...vitest, "--config", "vitest.test.config.ts", ...paths]);
		} else {
			run(cwd, [...vitest, ...paths]);
		}
	}
}

if (import.meta.main) {
	const [index, count, output] = process.argv.slice(2);
	const timings = JSON.parse(readFileSync(".github/test-timings.json", "utf8"));
	const shard = planShards(testFiles(), timings, Number(count))[Number(index)];
	if (!shard) throw new Error("Invalid shard index");
	console.log(`Shard ${index} of ${count} (zero-based), ${shard.files.length} files, weight ${shard.weight}`);
	const log = join(tmpdir(), "vitest.jsonl");
	const logs = [log, join(tmpdir(), "scripts.jsonl"), join(tmpdir(), "tui.jsonl")];
	for (const path of logs) writeFileSync(path, "");
	runShard(shard.files, (cwd, args, env) => {
		console.log(`Running ${cwd} tests`);
		// Match the workspace binaries that npm would put on the test script's PATH.
		const PATH = [resolve(cwd, "node_modules/.bin"), resolve("node_modules/.bin"), process.env.PATH].join(delimiter);
		execFileSync(process.execPath, args, {
			cwd,
			stdio: "inherit",
			env: { ...process.env, ...env, PATH, PI_TEST_TIMINGS: log },
		});
	});

	const totals = {};
	for (const path of logs) {
		for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
			const [name, ms] = JSON.parse(line);
			const file = relative(".", name);
			totals[file] = (totals[file] ?? 0) + Math.max(1, Math.round(ms));
		}
	}
	const planned = new Set(shard.files);
	const missing = shard.files.filter((file) => !Number.isSafeInteger(totals[file]));
	const extra = Object.keys(totals).filter((file) => !planned.has(file));
	if (missing.length || extra.length) {
		throw new Error(`Reported tests differ from plan. Missing or invalid [${missing}], extra [${extra}]`);
	}
	writeFileSync(output, JSON.stringify(totals));
}
