# Review of leo-labs-ai/pi-mono PR #640 (Sonnet second opinion)

PR: "Keep pi agents working after automatic compaction" (draft, base `main`, head `work/1-keep-pi-agents-working-after-a` at `b4cae5c54`, written by a GPT lane).
Note: bare `gh pr view 640` resolves to the upstream repo's unrelated PR #640; everything here used `-R leo-labs-ai/pi-mono` and `git fetch origin pull/640/head`.

## Verdict: merge after fixes

The mechanism is sound and well tested. One major issue (a stale "continue now" imperative stays in the context after the turn ends) needs a fix or an explicit decision before merge. A small patch for the carry-forward half is included.

## What the PR does

An automatic compaction that cuts the turn the agent loop is about to resume now ends its summary with "This compaction ran automatically in the middle of your turn. The task is not finished. Continue it now ...".

- `packages/agent` adds optional `continuesAfterTools` to `PrepareNextTurnContext` and `PrepareRequestContext`. It is set from `hasMoreToolCalls`, so terminating tools do not count.
- `agent-session.ts` threads `continuesTurn` into `compact()` from the next-turn prepare hook, the routed (virtual model) prepare hook, and the post-run overflow retry. The other automatic paths and manual `/compact` pass `false`.
- `_checkCompaction` replaces its boolean with `phase: "pre-prompt" | "post-run"`. A pre-prompt overflow compaction does not resume the turn, so it gets the plain summary.
- `prepareCompaction` computes `splitsEarlierTurn`, so a cut in an older turn gets the plain summary.

I traced the loop, the call sites and the phase change. They match the intent: the post-run/pre-prompt split is right, terminating tools are handled, and the manual path is untouched.

## Findings

### Major

**M1. The instruction is persisted in the summary and survives after the turn is finished.**
`compaction.ts:1274-1276` appends the imperative to the stored summary. The summary is replayed on every later request as a user-role message (`core/messages.ts:11,186`). `prepareCompaction` also feeds the whole stored summary back as `previousSummary` (`compaction.ts:1081`, used at `:923` and in the split-turn history branch).

Evidence: I ran a scratch vitest case on the PR head. It used the PR's own overflow-retry scenario, let the turn finish, then sent an unrelated prompt.
- The request for "new unrelated question" still contained "The task is not finished. Continue it now" (`IN_NEXT_PROMPT_REQUEST: true`).
- `prepareCompaction(...).previousSummary` contained it too (`IN_PREVIOUS_SUMMARY: true`).

Consequences:
- After a finished turn, every later request carries "do not stop to report progress" until the next compaction.
- If the run is aborted or errors right after the compaction (the PR notes "Connection error." deaths after compaction), the user's next message competes with a standing "continue now" order.
- The next compaction's summarizer sees the sentence as input, in both the serialized-prompt path and the cache-safe replay path. It may copy it into the new summary, where nothing marks it as expired.
- The sentence is also shown to the user in the TUI compaction summary.

I could not verify how a real model reacts. The faux provider has no behavior, so this is a risk assessment and not a measured regression.

Suggested fix:
1. (Small, patched.) Strip the exact instruction from `previousSummary` in `prepareCompaction`. This covers the serialized-prompt path only.
2. (Decision for the author.) Stop persisting the imperative as summary text. Options:
   - Deliver it as a one-off message appended by `prepareNextTurn` and the overflow-retry path, not stored in the compaction entry.
   - Make it self-expiring, e.g. "If the user's request above is still unfinished, continue it ... a newer user message overrides this."
   The first is cleaner but larger. The second is a one-line wording change, but I did not test whether it weakens the effect.

### Minor

**m1. `splitsEarlierTurn` misclassifies mid-run user-role messages as new turns.** `compaction.ts:979-981,1120-1121`, via `isTurnStartMessage` at `:372`. A steering user message, a `!bash` execution or a visible custom message that sits after the cut in the same run counts as a turn start. The instruction is then dropped, although the loop is resuming that same turn (the old stop-and-report behaviour returns for that case). This is read from the code, not run. In the PR's own `compaction.test.ts` case (earlier prompt, response, "later" prompt, response), a steering message is indistinguishable from a real earlier turn. Fix: record a run-start boundary and compare against it, or accept and document the gap in `docs/compaction.md`.

**m2. Extensions cannot take part.** `session_before_compact` carries `willRetry` but not `continuesTurn`, so an extension-supplied compaction (the emit in `_runAutoCompaction`) never gets the instruction and cannot know it should add one. Fix: add `continuesTurn` to the event, or document the gap.

**m3. No test or changelog at the `packages/agent` layer.** `types.ts:178,195` and `agent-loop.ts:183,196,234,291` add public fields. `packages/agent/test/agent-loop.test.ts` does not assert the flag (the existing agent tests pass). The only coverage is indirect, through coding-agent integration tests. `packages/agent/CHANGELOG.md` has no entry. Fix: add one loop test with a terminating tool and a nonterminating tool, and one changelog line.

**m4. Branch is behind main and conflicts.** Base is `0adf654`, main is `d180521`. `git merge-tree` shows a content conflict in `packages/coding-agent/CHANGELOG.md` (FORK-CHANGELOG auto-merges). Trivial, but rebase or merge before landing.

**m5. PR body is stale.** It describes a `reason?: "manual" | "threshold" | "overflow"` argument and a "known limitation" (post-run compaction also gets the line). Later commits replaced both with `continuesTurn` and the phase logic. It also says the pre-commit check was skipped. Rewrite the body.

**m6. `compact()` now takes 15 positional parameters** (`compaction.ts:1173-1187`). Adding a trailing boolean follows the existing pattern but is easy to misorder; an options bag would be safer. Not for this PR.

## Test coverage

Covered well:
- Nonterminating vs terminating tool, in both the plain and routed paths.
- Plain summary after a completed answer.
- Plain summary on a pre-prompt overflow compaction, and on manual compaction.
- Overflow retry gets the instruction.
- `splitsEarlierTurn` true and false.
- The `compact()` unit matrix.

Not covered:
- The carry-forward into the next compaction and later requests (M1; the patch adds a unit test for `previousSummary`).
- Steering, bash or custom messages after the cut (m1).
- An extension-supplied compaction (m2).
- The agent-loop flag in isolation (m3).
- Abort or error between the continuing compaction and the next request.

## What I ran

Environment: system Node is 18, which cannot run vitest, so I used Node 24.22.3 at `/home/luke/.local/share/node-v24.22.3`. I made a scratch worktree of the PR head, ran `npm ci --ignore-scripts`, and copied `@rolldown/binding-linux-x64-gnu@1.2.18` into `node_modules` by hand (npm skipped that optional dependency). I ran `hydrate-model-snapshot` for the generated model data. No tracked file changed from setup.

- `packages/coding-agent`, the PR's test files: compaction-summary-reasoning, compaction, suite/agent-session-compaction-continue, suite/agent-session-compaction, suite/virtual-models and agent-session-auto-compaction-queue together: 6 files, 111 passed, 2 skipped. suite/regressions/8328-zero-usage-auto-compaction ran with the other compaction suites in a second command: 6 files passed, 1 skipped; 37 tests passed, 8 skipped.
- `packages/agent`: agent-loop.test.ts and agent.test.ts, 81 passed.
- `npm run check` (biome with `--write`, changelog, pinned-deps, runtime-deps, ts-imports, entry-graphs, install-lock, hydrate, browser-smoke) ran through to the end with no errors printed and no file changes. I piped it through `tail`, so I did not capture the exit code, and I did not read the root `tsc` portion of the output. A separate `tsc --noEmit -p .` in the worktree printed nothing.
- GitHub checks on the PR head all show SUCCESS (gate, unit-tests, check, review, fork-safety-check, mcp-conformance).

Not verified: real-model behavior (M1, and whether the instruction actually fixes the stop-and-report failure), the m1 misclassification at runtime, the interactive TUI, `npm test`, `./test.sh`, and the full `npm run build`.

## Fix commit

`review/pr-640-suggested-fix.patch` (commit `4ec05e447` on this branch) is a patch against the PR head. It is a patch file, not source, because this branch is based on `main`, which does not contain the PR code.
- It strips the instruction from `previousSummary` in `prepareCompaction` (`compaction.ts`, 4 lines) and adds one unit test in `compaction.test.ts`.
- I checked it on the PR head: the new test fails without the source change and `compaction.test.ts` passes with it (28 passed, 2 skipped). Biome and `tsc --noEmit` were clean.
- It does not address the transcript residue in M1; that needs the author's decision.
- Apply with `git apply review/pr-640-suggested-fix.patch` on the PR branch.
