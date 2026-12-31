// Timings guide placement only. The checkout decides which tests must run.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const timingsPath = ".github/test-timings.json";

export function testFiles() {
	const files = execFileSync("git", ["ls-files", "-z", "--", "scripts", "packages"], { encoding: "utf8" });
	return files
		.split("\0")
		.filter(
			(file) =>
				/^scripts\/[^/]+\.test\.(mjs|ts)$/.test(file) ||
				/^packages\/[^/]+\/.+\.(test|spec)\.[cm]?[jt]sx?$/.test(file),
		);
}

function median(values) {
	values.sort((a, b) => a - b);
	const mid = Math.floor(values.length / 2);
	return values.length % 2 ? values[mid] : Math.round((values[mid - 1] + values[mid]) / 2);
}

function measured(value) {
	return Number.isSafeInteger(value) && value > 0;
}

export function workspace(file) {
	return file.match(/^packages\/[^/]+/)?.[0] ?? ".";
}

export function planShards(files, timings, count) {
	if (!Number.isInteger(count) || count < 1 || count > files.length) throw new Error("Invalid shard count");
	const known = files.map((file) => timings[file]).filter(measured);
	const fallback = known.length ? median(known) : 1;
	const weight = (file) => (measured(timings[file]) ? timings[file] : fallback);
	const shards = Array.from({ length: count }, () => ({ files: [], weight: 0 }));
	const suites = Object.entries(Object.groupBy(files.toSorted(), workspace))
		.map(([cwd, files]) => ({ cwd, files, weight: files.reduce((sum, file) => sum + weight(file), 0) }))
		.sort((a, b) => b.weight - a.weight);

	// Limit repeated runner startup to the heaviest splittable suite. Keep the
	// daemon on one builder and preserve all four passes of Durable together.
	const split = suites.find(
		({ cwd, files }) => files.length > 1 && cwd !== "packages/env" && cwd !== "packages/durable",
	);
	const groups = [];
	for (const suite of suites) {
		if (suite.cwd === "packages/env") {
			shards[0] = { files: suite.files, weight: suite.weight };
		} else if (suite === split) {
			for (const file of suite.files) groups.push({ files: [file], weight: weight(file) });
		} else {
			groups.push(suite);
		}
	}
	for (const group of groups.sort((a, b) => b.weight - a.weight)) {
		const target = shards.reduce((a, b) => (b.weight < a.weight ? b : a));
		target.files.push(...group.files);
		target.weight += group.weight;
	}
	if (shards.some((shard) => !shard.files.length)) throw new Error("More shards than independent test groups");
	return shards;
}

export function refit(files, timings, reports) {
	let updated = 0;
	const next = {};
	for (const file of files.toSorted()) {
		const samples = reports.map((report) => report[file]).filter(measured);
		if (samples.length) updated++;
		next[file] = samples.length ? median(samples) : (timings[file] ?? null);
	}
	if (!updated) throw new Error("No matching timing samples. Run CI before refitting.");
	return next;
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2);
	const files = testFiles();
	const timings = JSON.parse(readFileSync(timingsPath, "utf8"));
	if (command === "refit") {
		const reports = args.map((path) => JSON.parse(readFileSync(path, "utf8")));
		writeFileSync(timingsPath, `${JSON.stringify(refit(files, timings, reports), null, "\t")}\n`);
	} else if (command === "plan") {
		const shards = planShards(files, timings, Number(args[0]));
		console.table(shards.map((shard) => ({ files: shard.files.length, weight: shard.weight })));
	} else {
		throw new Error("Expected plan COUNT or refit REPORT...");
	}
}
