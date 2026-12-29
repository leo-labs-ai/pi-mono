// Eligibility for unattended execution, not a permission gate. Unknown syntax stays foreground.
const simpleCommands = new Set([
	"echo",
	"printf",
	"sleep",
	"pwd",
	"wc",
	"head",
	"tail",
	"seq",
	"true",
	"false",
	"exit",
]);
const gitReads = new Set(["status", "log", "show", "diff", "ls-files", "rev-parse", "grep"]);
const gitReadOption =
	/^(?:--(?:short|stat|oneline|name-only|name-status|porcelain|no-pager|no-color|cached|staged|quiet|exit-code|files-with-matches|line-number)|-[npsu]+\d*|--)$/;

export function foregroundReason(command: string): string | undefined {
	// Don't guess what a quote, substitution, escape, redirect or asynchronous list will execute.
	if (!command.trim() || /[^a-zA-Z0-9_./:=,%+@ ;&|\t\n-]/.test(command) || /(?<!&)&(?!&)|&&&/.test(command)) {
		return "Keep shell expansions, redirections and background operators in the foreground.";
	}
	for (const part of command.split(/&&|\|\|?|[;\n]/)) {
		if (!part.trim()) continue;
		const [name, ...args] = part.trim().split(/[ \t]+/);
		if (simpleCommands.has(name)) continue;
		if (name === "cd") return "Use git -C or the command's own path option instead of chaining cd.";
		if (name === "git") {
			let i = 0;
			while (i < args.length) {
				if (/^(?:-C|--git-dir|--work-tree)$/.test(args[i])) i += 2;
				else if (/^(?:--(?:git-dir|work-tree)=.+|-C.+|--no-pager)$/.test(args[i])) i++;
				else break;
			}
			if (gitReads.has(args[i]) && args.slice(i + 1).every((arg) => !arg.startsWith("-") || gitReadOption.test(arg)))
				continue;
		}
		if (
			/^(npm|pnpm|yarn)$/.test(name) &&
			/^(?:(?:--prefix|--dir|-C) \S+ )?(?:run )?(?:test|check|build)$/.test(args.join(" "))
		)
			continue;
		if (/^(rm|mv|sudo|chmod|chown|dd|git)$/.test(name))
			return "Keep potentially destructive commands in the foreground.";
		return "Only simple read, test, build and wait commands can be backgrounded.";
	}
	return undefined;
}
