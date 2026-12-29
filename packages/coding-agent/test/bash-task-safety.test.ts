import { describe, expect, it } from "vitest";
import { foregroundReason } from "../src/extensions/bash-tasks/safety.ts";

// #227: this corpus measures eligibility, not permission to run a foreground command.
describe("Bash handoff safety", () => {
	const eligible = [
		"git -C ../repo status --short",
		"git --git-dir=repo/.git --work-tree=repo diff --stat",
		"git --git-dir repo/.git --work-tree repo log -n 5",
		"git -C repo --no-pager show HEAD",
		"npm --prefix packages/app run check",
		"pnpm --dir packages/app test",
		"yarn -C packages/app build",
		"sleep 60",
		"echo waiting; sleep 0.2; echo done",
		"git status && sleep 1 || exit 1",
		"git ls-files | wc -l",
	];
	it(`has zero false positives across ${eligible.length} supported expert commands`, () => {
		expect(eligible.filter(foregroundReason)).toEqual([]);
	});

	it.each([
		"cd repo && git status",
		"sleep 1; cd ..; rm -r dir",
		"sleep 1\nrm file",
		"sleep 1 && git -C repo clean -fd",
		"git --work-tree=repo reset --hard",
		"git diff --output=out",
		"git diff --ext-diff",
		"git -c alias.x=reset x",
		"sleep 1 | sudo tee file",
		"echo $(pwd)",
		"echo `pwd`",
		"echo ok > file",
		"sleep 2 & wait",
		"sleep 1; unknown",
		"printf data | sort -o path",
		"sleep 1; git grep --open-files-in-pager=cmd needle",
		"git status; dd if=file of=other",
		"grep -r needle .",
		"find / -name target",
		"rg needle .",
		"find . -delete",
		"rg --pre cmd needle",
	])("keeps %s foreground", (command) => {
		expect(foregroundReason(command)).toBeTruthy();
	});
});
