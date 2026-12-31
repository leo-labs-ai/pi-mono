# Unit test shards

The `CI` workflow uses the two jobs that already build the workspace.
`unit-tests` builds the pi-env daemon and runs shard 0. `fork-safety-check`
runs shard 1 and the original fork checks. Inspect **both** for unit coverage.
The MCP conformance job is separate. Local `./test.sh` still runs the full suite.

Run `node scripts/ci-test-shards.mjs plan 2` from the repository root to see
file counts and weights without running tests. The planner reads tracked
tests in `scripts/` and `packages/`. It splits the heaviest eligible suite
by file and keeps smaller suites intact to avoid repeated test startup.
It assigns the longest remaining group to the lightest shard. The daemon
tests stay on shard 0. Durable stays together for its two retention modes,
store and workerd runs. Keep `scripts/ci/run-shard.mjs` in sync with workspace
test commands when adding a runner or changing the pass list.

Each job passes its zero-based index and the matrix size to `test.sh`.
The runner verifies the reported files against its plan. Node and Vitest
report milliseconds per file, summed over repeated passes. Weights exclude
installation, builds and parallel scheduling. A missing or null entry uses
the median known duration, or equal weight if there are no samples.
The initial measurements come from local runs and will change on CI.

## Refresh timings

1. After successful CI runs, manually run **Refit CI test timings** on main.
   It examines the five most recent successful runs, ignores fork artifacts,
   and takes the latest available report for each shard in each run.
2. Download `test-timings-pr` and unpack `test-timings.patch`. An empty
   patch means the table is current. Otherwise apply it to a branch based
   on the same main revision with `git apply test-timings.patch`.
3. Inspect `git diff -- .github/test-timings.json` and rerun the plan.
   Each current file gets the median of its valid samples or keeps its
   previous entry. The refit drops deleted files. Submit the timing change
   for review. The workflow cannot write to the repository.

Compare the duration of the slower shard and the sum of all job minutes
on similar runs before changing the matrix. The weights alone cannot
establish a saving.
