// Node emits a summary per test file and one final summary for the whole run.
export default async function* timings(events) {
	for await (const { type, data } of events) {
		if (type === "test:summary" && data.file) yield `${JSON.stringify([data.file, data.duration_ms])}\n`;
	}
}
