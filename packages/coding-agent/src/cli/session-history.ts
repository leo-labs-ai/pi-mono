import { APP_NAME } from "../config.ts";
import { listSessionHistory, recordProjectMove } from "../core/session-history.ts";

export function runSessionHistoryCommand(args: string[], cwd: string, agentDir: string): number {
	const usage = `${APP_NAME} session-history [--moved-from <absolute-old-path>]`;
	if (args.includes("--help") || args.includes("-h")) {
		console.log(`Usage: ${usage}
List transcript paths for the current project and its recorded moves as a JSON array.
With --moved-from, record an explicit move into the current project and print its record path and session count.
Only the active profile's default Pi session store is used.`);
		return 0;
	}
	const [flag, previous] = args;
	if (args.length > 0 && (args.length !== 2 || flag !== "--moved-from" || !previous || previous.startsWith("-"))) {
		console.error(`Usage: ${usage}`);
		return 2;
	}
	try {
		const output = previous ? recordProjectMove(cwd, previous, agentDir) : listSessionHistory(cwd, agentDir);
		console.log(JSON.stringify(output));
		return 0;
	} catch (error) {
		console.error(`Session history: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}
