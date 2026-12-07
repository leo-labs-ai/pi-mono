import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statfsSync, watch } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, release } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const dir = resolve(process.argv[2] ?? process.cwd());
const repeat = Number(process.argv[3] ?? 8);
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 30) throw new Error("repeat must be 1–30");

function optionalRead(path) {
	try {
		return readFileSync(path, "utf8").trim();
	} catch (error) {
		return { error: error.code ?? error.message };
	}
}

function inotifyRows() {
	try {
		return readdirSync("/proc/self/fdinfo").reduce((count, fd) => {
			const data = optionalRead(join("/proc/self/fdinfo", fd));
			return count + (typeof data === "string" ? data.match(/^inotify wd:/gm)?.length ?? 0 : 0);
		}, 0);
	} catch (error) {
		return { error: error.code ?? error.message };
	}
}

function counters() {
	return Object.fromEntries(
		["cpu.max", "cpu.stat", "cpuset.cpus.effective", "cpu.pressure", "memory.max", "memory.events", "memory.pressure"]
			.map((name) => [name, optionalRead(join("/sys/fs/cgroup", name))]),
	);
}

function say(record) {
	process.stdout.write(JSON.stringify(record) + "\n");
}

say({ type: "start", kernel: release(), node: process.version, platform: process.platform, workers: availableParallelism(), fs: statfsSync(dir).type.toString(16), cgroup: counters() });
const scratch = await mkdtemp(join(dir, "pmf12-runtime-"));
let bad = 0;
try {
	for (let i = 0; i < repeat; i++) {
		const file = "sample-" + i;
		const before = inotifyRows();
		const started = performance.now();
		const watcher = watch(scratch);
		const opened = performance.now();
		const after = inotifyRows();
		let timer;
		try {
			const event = new Promise((resolveEvent, reject) => {
				watcher.on("error", reject);
				watcher.on("change", (kind, name) => {
					if (name === file) resolveEvent({ kind, at: performance.now() });
				});
				timer = setTimeout(() => reject(new Error("watcher did not deliver the named event")), 10_000);
			});
			const spawn = performance.now();
			const child = exec(process.execPath, ["-e", 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], "probe", { flag: "wx" })', join(scratch, file)], { timeout: 10_000 });
			const [eventResult, childResult] = await Promise.allSettled([event, child.then(() => performance.now())]);
			if (eventResult.status === "fulfilled" && childResult.status === "fulfilled") {
				say({ type: "sample", i, before, after, openedMs: opened - started, event: eventResult.value.kind, eventAfterSpawnMs: eventResult.value.at - spawn, childExitMs: childResult.value - spawn });
			} else {
				bad++;
				say({ type: "sample-error", i, before, after, event: eventResult.status === "rejected" ? eventResult.reason.message : null, child: childResult.status === "rejected" ? childResult.reason.message : null });
			}
		} finally {
			clearTimeout(timer);
			watcher.close();
		}
	}
} finally {
	await rm(scratch, { recursive: true, force: true });
}
say({ type: "finish", errors: bad, cgroup: counters() });
process.exitCode = bad === 0 ? 0 : 1;
