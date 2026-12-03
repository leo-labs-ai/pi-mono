# Sonnet review of PR #694 (PMF-13: codemode store full must not abort the script, #692)

Reviewed head: `8d098e154` (`pr-694-review`), merge-base `12de3c561`; `origin/main` is now `d132b7b0d`.

## Verdict: merge after fixes

The core change is correct and well tested: a `store()` write over a limit is skipped, returns `false`, adds a console warning, and the script keeps its output and other writes. I found no blocker. One major finding (a warning per failed write) should be fixed or consciously accepted before merge. The rest is minor.

## Findings

### 1. major: one long warning per failed write; a loop can still fail the script and floods the result
`packages/codemode/src/runtime/prelude-source.ts:316` (`skipWrite`), called at `:344` and `:353`.

Problem: every skipped write emits its own `store() warning:` console item. The full-store message is about 530 characters, because it includes the hint and the five largest keys. A script that stores records in a loop on a full store gets one warning per record.

Measured (ad-hoc probe, worker backend, store filled to about 1.0 MiB):
- 200 failing writes in a loop returned 200 console items, 106,890 characters of warnings. All of it goes to the model-visible result.
- Arithmetic, not observed: `MAX_OUTPUT_CHARS` is 16 MiB, so about 31k failing writes at 530 characters each would exceed it. `output()` then fails the script with the output-limit `RangeError`, which is the abort this PR removes. I could not reproduce it, because my 50,000-write probe hit its 60 s timeout first (2,207 items by then) on a host at load average about 65.

Suggested fix: warn in full once per script, for example one `warned` flag in the prelude. Later skipped writes return `false` silently, or add one short line such as `store("k") not saved (store full)` that is also capped. The existing tests each skip one write per script, so they would still pass. Add a test for repeated failures.

I did not commit this: whether to warn once, cap, or dedupe per key is a design choice for the author.

### 2. minor: `largestKeys()` sorts every stored key on every failed write
`prelude-source.ts:304-312`.

Measured: with 60,000 small keys stored, 20 failing writes took about 9.3 s (about 0.45 s each, on a loaded host). A store of 60k keys is extreme (1 MiB allows more tiny keys than that), so this is minor. The fix for finding 1 removes most of the cost. Otherwise compute the top 5 in one pass instead of sorting.

### 3. minor: full-store message does not say the key keeps its earlier value, and its numbers include the old copy
`prelude-source.ts:353-360`; compare `:347`.

When `store("a", big)` replaces an existing key and the store is full, only the per-value branch says "The key keeps its earlier value." The full-store branch omits it. "already use N" also counts the old copy of that key, with no note. Suggested fix: move the `previous > 0` sentence into `skipWrite`, or add it to both messages. Add a test for replacing an existing key in the full-store branch; none exists.

### 4. minor: the only failure signal is a console line
Intended by #692 and documented, but scripts that ignore the return value now continue with stale state. For example, a cursor `store("cursor", n)` is skipped and the next call `load`s the old cursor. Previously this failed loudly. Suggested fix: one line in `docs/codemode.md` and the tool description showing `if (!store(...))`. No code change needed.

### 5. minor: changelog placement
The PR adds entries to the package changelogs (`packages/codemode`, `packages/coding-agent`, `packages/durable`) and nothing to `FORK-CHANGELOG.md`. The header of `FORK-CHANGELOG.md` says package changelogs are reserved for upstream-style and upstreamable changes. The #693 fix used the package changelog too, so there is precedent. I could not tell which the maintainers want. Maintainers should decide.

### Info
- `store()` return type changed from `undefined` to `boolean`, and the codemode changelog lists it under Breaking Changes. This is correct.
- `skipWrite` calls `output()`, which can throw the output-limit `RangeError`. That is consistent with other output calls, and there is no test. I do not consider it a defect.
- The branch is `BEHIND` main. `git merge-tree --write-tree origin/main pr-694-review` reports no conflicts. GitHub checks on the PR (gate, unit-tests, check, review, fork-safety-check, mcp-conformance) are all SUCCESS.
- The new tests are real regression tests. With the PR's `sandbox.test.ts` applied to `origin/main`'s source, 12 tests fail (4 new tests on each of the worker, inline and remote backends). They pass on the PR head.

## What I ran
Node 24.22.3 (system node is 18, below the repo's `>=22.19`). `npm ci --ignore-scripts` and `npm run build` in a scratch worktree. The host was heavily loaded (load average about 65 to 80).

- `npm run check`: exit 0.
- `packages/codemode/test/sandbox.test.ts` on the PR: 178 passed, 2 failed. Both failures are `fails a script whose output passes the limits, even if it catches the error`, on the worker and remote backends, with a 5 s timeout. The same test times out on `origin/main` with identical setup, so I treat it as pre-existing or load-related.
- `packages/coding-agent/test/suite/agent-session-codemode.test.ts`: 34 passed, including the new test.
- `packages/durable` `codemode-describe.test.ts` passes. `codemode.test.ts` has 3 failures (replay/timeout tests). The same 3 fail on `origin/main`, so they are unrelated.
- `npm run build` ran the build gate. 2 failures out of 536 tests, both 30 s timeouts (jiti extension loading), unrelated to codemode.
- Ad-hoc probes `/tmp/probe694.ts` and `/tmp/probe694b.ts` for findings 1 and 2.

## Not verified
- The output-limit abort at about 31k warnings (arithmetic only, see finding 1).
- The Durable runtime path with a live Durable harness: only the description string changed there and its describe test passes.
- Whether the coding-agent truncates a very large console block before it reaches the model.
- Interactive-mode rendering of the warning.

## Fixes committed on this branch
None. No finding had a single obviously safe fix; finding 1 needs a design decision. Only `REVIEW-sonnet.md` is committed.
