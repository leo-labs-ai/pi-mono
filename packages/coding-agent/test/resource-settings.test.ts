import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { collectSettingsDiagnostics } from "../src/core/settings-diagnostics.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

// leo-labs-ai/pi-mono#669
describe("resource settings", () => {
	let tempDir: string;
	let agentDir: string;
	let cwd: string;
	let projectConfigDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-resource-settings-"));
		agentDir = join(tempDir, "agent");
		cwd = join(tempDir, "project");
		projectConfigDir = join(cwd, ".pi");
		mkdirSync(agentDir);
		mkdirSync(projectConfigDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it.each(["user", "project"])(
		"reports bad %s settings and still loads valid resource paths and patterns",
		async (scope) => {
			const configDir = scope === "user" ? agentDir : projectConfigDir;
			const settingsPath = join(configDir, "settings.json");
			const settings = JSON.stringify({
				extensions: {},
				skills: false,
				prompts: [
					"./templates",
					42,
					"templates/*.md",
					"!templates/skip-*.md",
					"+templates/skip-keep.md",
					"-templates/drop.md",
				],
				themes: null,
			});
			writeFileSync(settingsPath, settings);
			mkdirSync(join(configDir, "templates"));
			for (const name of ["keep", "skip-keep", "skip-other", "drop"]) {
				writeFileSync(join(configDir, "templates", `${name}.md`), `Prompt ${name}`);
			}

			const manager = SettingsManager.create(cwd, agentDir);
			const expectedWarnings = [
				'"extensions" must be an array of paths or patterns; the value is ignored',
				'"skills" must be an array of paths or patterns; the value is ignored',
				'"prompts[1]" must be a string path or pattern; the entry is ignored',
				'"themes" must be an array of paths or patterns; the value is ignored',
			].map((warning) => ({ type: "warning", message: `Invalid settings file ${settingsPath}: ${warning}` }));
			const startupWarnings = collectSettingsDiagnostics(manager);
			const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: manager });
			await loader.reload();

			expect(startupWarnings).toEqual(expectedWarnings);
			expect(collectSettingsDiagnostics(manager)).toEqual(expectedWarnings);
			expect(
				loader
					.getPrompts()
					.prompts.map((prompt) => prompt.name)
					.sort(),
			).toEqual(["keep", "skip-keep"]);
			expect(readFileSync(settingsPath, "utf8")).toBe(settings);
		},
	);

	it("keeps legacy skill migration and validates project skill paths when trusted", async () => {
		const skillDir = join(agentDir, "custom", "legacy-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: legacy-skill\ndescription: A legacy skill\n---\nInstructions.",
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ skills: { enableSkillCommands: false, customDirectories: ["./custom"] } }),
		);
		const projectSettingsPath = join(projectConfigDir, "settings.json");
		writeFileSync(
			projectSettingsPath,
			JSON.stringify({ enableSkillCommands: true, skills: { enableSkillCommands: false, customDirectories: {} } }),
		);
		const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: manager });
		await loader.reload();

		expect(collectSettingsDiagnostics(manager)).toEqual([]);
		expect(manager.getEnableSkillCommands()).toBe(false);
		expect(loader.getSkills().skills.some((skill) => skill.name === "legacy-skill")).toBe(true);

		manager.setProjectTrusted(true);
		expect(collectSettingsDiagnostics(manager)).toEqual([
			{
				type: "warning",
				message: `Invalid settings file ${projectSettingsPath}: "skills.customDirectories" must be an array of paths or patterns; the value is ignored`,
			},
		]);
		expect(manager.getEnableSkillCommands()).toBe(true);
		expect(manager.getSkillPaths()).toEqual(["./custom"]);
	});
});
