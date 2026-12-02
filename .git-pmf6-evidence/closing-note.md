# PMF-6 closing note

Pi now sends the continue instruction only on the request that resumes an automatically compacted turn. A new user request and a later compaction see the plain saved summary. The existing termination guard needed coverage, not another loop change.

- New local branch: `pmf-6/pr-640-opus-fixes`
- Exact head: `9e8b1f61871236f88b9f9810704b3e5613e5198a`
- Exact parent: `b4cae5c541e5651ae3279181207184d53f8ead36`, verified against PR #640 and its source branch before branching.
- Patch against the approved parent: `12 files changed, 115 insertions(+), 34 deletions(-)`.
- Tree diff against the original reviewed head `a1b2e904aba6cc0c33034e74f8be4ddb6b03658f`: `3662 files changed, 546098 insertions(+), 62987 deletions(-)`. This includes the intervening merges already on the approved parent; it is not the PMF-6 patch.
- No push, merge, PR edit, or branch replacement. Did not call Herdr `ready` because the lane must stay local-only.
- Herdr proof: `fix-opus-review-findings-7334`. The automatic recipe checks passed at 320 px in light and dark. The shared Chrome profile was busy, so the phone and desktop browser previews could not run.

## Regression coverage

`agent-session-compaction-continue.test.ts` now checks that the next user request and the second compaction receive the prior summary without the instruction. It exercises a terminating tool with a queued steering message, in addition to the existing follow-up case. The overflow retry and virtual-model tests now check for a plain saved summary and the instruction on the resuming request only.

Same compaction test file, new assertions against the approved parent:

```text
 Test Files  1 failed (1)
      Tests  2 failed | 5 passed (7)
```

Same file on the committed fix:

```text
 Test Files  1 passed (1)
      Tests  7 passed (7)
```

All focused coding-agent tests, including updated spy signatures, routed compaction, and low-level compaction:

```text
 Test Files  9 passed (9)
      Tests  125 passed (125)
```

Agent loop:

```text
 Test Files  1 passed (1)
      Tests  38 passed (38)
```

Used Node 24.22.1. Built only the schema workspace and hydrated the checked-in model snapshot to resolve test imports. No full build, full check, or live provider run.

## Also noticed

- m2: An options object could replace the trailing positional argument in a follow-up. The low-level signature and its explicit opt-in behavior are unchanged.
- m3: `session_before_compact` does not expose `continuesTurn`. The docs now say so. Extension-provided summaries retain their previous behavior.

## Corrected PR body

### Keep working after automatic compaction cuts the current turn

When Pi compacts the turn it is about to resume, it tells the model to continue instead of stopping with a status report. This applies to threshold compaction after a nonterminating tool batch and to overflow recovery that retries the turn. Pi sends the instruction with the resuming request only. It does not save the instruction in the session summary or pass it to subsequent compactions. Manual compaction, a cut in an older turn, and a request after the current turn ends do not add it.

The low-level `compact()` still takes an optional trailing `continuesTurn?: boolean`, not a `reason` parameter. Direct callers that explicitly pass `true` can request the annotated result. The session no longer uses that option when generating a saved summary; it adds the instruction at request time instead. The extension event does not expose the flag.

### Diff and tests

With the local follow-up applied, the PR diff against GitHub's reported base `0adf654ccd4f8829994c656fb7e39609a2ed42b3` is **17 files changed, 519 insertions, 73 deletions**. Before the follow-up, PR head `b4cae5c5` was **14 files changed, 421 insertions, 56 deletions**.

Focused local tests passed: 125 coding-agent tests and 38 agent-loop tests. On the approved parent, the new regression assertions show the instruction reaching both the next user request and a second compaction. They pass on the follow-up commit.
