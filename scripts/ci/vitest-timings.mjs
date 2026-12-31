// Record file execution time, including every pass of the Durable suite.
import { appendFileSync } from "node:fs";

export default class Timings {
	onTestModuleEnd(testModule) {
		const { duration } = testModule.diagnostic();
		appendFileSync(process.env.PI_TEST_TIMINGS, `${JSON.stringify([testModule.moduleId, duration])}\n`);
	}
}
