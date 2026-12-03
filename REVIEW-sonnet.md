# Review of PR #660 "Improve CodeMode template syntax errors" (Sonnet second opinion)

Head reviewed: `8e9ccb5bf` (fetched as `pr-660-review`), merge-base `0adf654cc`, base `origin/main` = `12de3c561`.

## Verdict: merge after fixes

The core mechanism is sound. The VM marks compile-time failures with `phase: "parse"`, and the host only adds the hint for parse-phase `SyntaxError`s. Runtime `SyntaxError`s such as `JSON.parse` failures are correctly excluded. The hint trigger is too narrow to help most real cases, and it also fires on scripts that don't have the problem. The PR also conflicts with `main` and lacks a package changelog entry. None of these are data-loss or safety problems.

## Findings

### 1. blocker: merge conflict with main in `.docs-freshness/cooldown.json`
`git merge-tree --write-tree origin/main pr-660-review` reports a content conflict. Main gained two entries (PR #664) in the same array position the PR appends to. `FORK-CHANGELOG.md` auto-merged. The branch is 15 commits behind main.
Fix: merge or rebase main and keep both sets of entries. Also consider dropping the cooldown entry from this PR, because it is bot-owned bookkeeping unrelated to the feature. The mismatch is that this PR records a "deferred" outcome for a changelog-drift suggestion on a PR that itself edits that changelog.

### 2. major: hint trigger is a keyword regex on the whole source, not the failing template
`packages/coding-agent/src/extensions/codemode/execute.ts:394-400`. The regex `/\b(?:content|markdown)\s*[:=]\s*`/i` tests the entire script, not the location of the error.
I ran `executeCodemode` on real scripts (probe, not committed):
- False negative, no hint: `tools.write({path, body: \`# T\n\`x\` y\`})`, `text: \`...\``, `const md = \`...\``, `const doc = \`...\``. All fail with `SyntaxError: Unexpected identifier 'x'` or `expecting ';'` and get no hint. The test at `codemode-template-diagnostic.test.ts` asserts that `const note = ...` gets no hint, so this narrowness is deliberate. But the PR's own stated goal (markdown with backticks written through `tools.write`) is only matched when the key is literally `content` or `markdown`. The `write` tool's `content` parameter is the main case, so the common case works.
- False positive, hint shown: `const content = \`ok\`; foo(;` is a plain syntax error with a valid template. It still gets the "template literal may contain unescaped backticks" hint, which is misleading. The negative tests only cover `'\`'` (quoted), never a valid `content = \`...\`` template followed by an unrelated syntax error.
Suggested fix, either of:
  (a) Use the failing position. The error stack gives `codemode.js:L:C`. Show the hint only if the source text from the previous unescaped backtick to that position is inside an open template, or at minimum if the failing line contains or follows a backtick.
  (b) Simpler: widen the key set (`body|text|data|markdown|content|md|doc`) and add a negative test for a valid template plus an unrelated syntax error, accepting some false positives.
Option (a) is more accurate, but I did not prototype it.

### 3. minor: no `packages/codemode/CHANGELOG.md` entry for the new public field
`CodemodeError.phase` (`packages/codemode/src/types.ts:77-78`) is public API of `@leo-labs-ai/pi-codemode`, and `packages/codemode/CHANGELOG.md` has an `## [Unreleased]` section. AGENTS.md requires the entry there. Suggested text under `### Added`: "`CodemodeError.phase` is `"parse"` when the script failed to compile, and absent when it threw while running." Also document it in the README Results section (`packages/codemode/README.md` ~line 351, `script` row).
I did not commit this on my branch. My branch is based on main, so it would document a field that main doesn't have yet.

### 4. minor: FORK-CHANGELOG entry overstates the behaviour
`FORK-CHANGELOG.md:58`: "Scripts containing backticks receive a possible cause..." In fact the hint needs a parse-phase `SyntaxError` and `content`/`markdown` followed by a backtick (finding 2). Reword to match, e.g. "A parse error in a script that assigns a template literal to `content` or `markdown` now includes a hint...". Also, the entry references #614 while the PR is #660. That may be intended because #614 is the issue.

### 5. nit: `parseScriptError` conditional spread
`packages/codemode/src/runtime/execution.ts:149`: `...(phase === "parse" ? { phase } : {})`. After the validation on line 145, `phase` is `"parse" | undefined`, so `phase` could be returned directly, like `name` and `stack` already are. The conditional only keeps the key absent. It is harmless, but it needs a reason if kept. The `phase !== "parse"` rejection on a wire value is a legitimate trust-boundary check.

### 6. nit: docs test extracts the example with a regex
`packages/coding-agent/test/suite/agent-session-codemode.test.ts` takes the first ```js block starting with `await tools.write(` on a single line from `docs/codemode.md`. Reformatting the doc example onto several lines breaks the test with "Missing CodeMode Markdown example". The error message is clear, and the coupling is intentional, so this is fine.

## What is good
- `phase` is set only in the compile `catch` in `vm.ts` (`describeParseException`), so runtime errors are never marked. Covered for both backends by `sandbox.test.ts` (`describe.each(BACKENDS)`): parse failure has `phase: "parse"`, `JSON.parse` failure has none.
- Error text stays the engine's message plus `codemode.js:L:C`. The hint is appended before the "No tool calls were made." summary, and nothing is removed from existing output.
- The new doc example is executed end to end through the harness and produces the expected file, including backticks.

## What I ran
Environment: the machine had Node 18 and the repo needs >=22.19, so I installed Node 22.23.5 under `/tmp/node22` (not in the repo). `npm ci --ignore-scripts` and `npm run build` in a scratch worktree `../pr-660` at the PR head.
- `npm run check` (full): exit 0, no errors or warnings. An earlier run failed only because of my own temporary probe file, which I deleted.
- `packages/coding-agent`: `test/codemode-template-diagnostic.test.ts` and `test/suite/agent-session-codemode.test.ts`: 2 files, 40 tests passed (the new test files pass).
- `packages/codemode`: `test/sandbox.test.ts`: 173 passed, 1 failed (`worker backend > limits and lifetime > fails a script whose output passes the limits...`, 5000 ms timeout). The same test fails identically on the merge-base source (`0adf654cc`), so it is pre-existing and not caused by this PR. It is probably timing-sensitive on this machine.
- Ad-hoc probe of 12 scripts through `executeCodemode` (findings 2 and the runtime-SyntaxError case), deleted afterwards.

Not verified: the remainder of the repo test suite (`./test.sh`) and the other `packages/codemode` test files. I did not test remote or Cloudflare sandbox paths, which only share `parseScriptError`. CI status for the PR is empty (`statusCheckRollup: []`), so there is no CI evidence either way. No code commit was made on my branch; this file is the only change.
