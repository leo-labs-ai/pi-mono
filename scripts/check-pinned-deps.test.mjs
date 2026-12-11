import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./check-pinned-deps.mjs", import.meta.url));

async function check(t, manifest, workspaceManifests = {}) {
	const root = await mkdtemp(join(tmpdir(), "pi-pinned-deps-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const [path, contents] of Object.entries({ "package.json": manifest, ...workspaceManifests })) {
		const file = join(root, path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, JSON.stringify(contents));
	}
	return spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
}

// #10865: internal workspace dependencies must not allow incompatible newer releases.
test("rejects internal and external registry dependency ranges in every direct dependency section", async (t) => {
	const result = await check(t, {
		dependencies: {
			"@earendil-works/pi-codemode": "^1.2.0",
			"@earendil-works/chord": "~1.2.0",
			external: "^1.0.0",
		},
		devDependencies: { "@leo-labs-ai/pi-ai": "1.x" },
		optionalDependencies: { "@leo-labs-ai/pi-tui": "*" },
	});
	assert.equal(result.status, 1);
	for (const dependency of [
		"dependencies.@earendil-works/pi-codemode",
		"dependencies.@earendil-works/chord",
		"dependencies.external",
		"devDependencies.@leo-labs-ai/pi-ai",
		"optionalDependencies.@leo-labs-ai/pi-tui",
	]) {
		assert.ok(result.stderr.includes(`${dependency} must be pinned`), result.stderr);
	}
});

test("accepts exact internal and external versions, exact registry aliases, and non-registry specifiers", async (t) => {
	const result = await check(t, {
		dependencies: {
			"@earendil-works/pi-codemode": "1.2.0",
			"@earendil-works/chord": "1.2.0",
			external: "1.0.0",
			alias: "npm:@earendil-works/pi-ai@1.1.0",
			local: "file:../local",
			workspace: "workspace:*",
		},
		devDependencies: { "@leo-labs-ai/pi-ai": "1.2.0" },
		optionalDependencies: { "@leo-labs-ai/pi-tui": "1.2.0-rc.1" },
	});
	assert.equal(result.status, 0, result.stderr);
});

// #696: npm can drop a duplicated runtime dependency from production installs.
test("rejects dependencies also listed as dev dependencies in any workspace package", async (t) => {
	const result = await check(t, { private: true, workspaces: ["packages/*", "apps/*"] }, {
		"packages/library/package.json": {
			name: "library",
			dependencies: { "@scope/runtime": "1.0.0" },
			devDependencies: { "@scope/runtime": "1.0.0" },
		},
		"apps/internal/package.json": {
			name: "internal",
			private: true,
			dependencies: { runtime: "1.0.0" },
			devDependencies: { runtime: "2.0.0" },
		},
	});
	assert.equal(result.status, 1, result.stderr);
	assert.ok(result.stderr.includes("library: @scope/runtime is declared in both dependencies and devDependencies"), result.stderr);
	assert.ok(result.stderr.includes("internal: runtime is declared in both dependencies and devDependencies"), result.stderr);
});

test("rejects registry alias ranges", async (t) => {
	const result = await check(t, {
		dependencies: { alias: "npm:@earendil-works/pi-ai@^1.2.0" },
	});
	assert.equal(result.status, 1);
	assert.match(result.stderr, /dependencies\.alias must be pinned/);
});
