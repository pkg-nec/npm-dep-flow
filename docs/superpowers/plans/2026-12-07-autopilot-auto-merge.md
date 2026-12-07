# Autopilot auto-merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With `autoMerge: true`, autopilot merges its own `dependencies` PR once every check, branch-protection requirement, approval and review thread is satisfied, never using a bypass.

**Architecture:** A pure gate (`src/merge-gate.js`) decides from a normalized PR state. `gh.js` gains one read (`prState`, a single GraphQL query) and one write (`mergePr`). `waitForOpenPrs` in `src/runner.js` evaluates each remaining open PR after the stale-PR step and merges the ready ones; everything else keeps waiting as today.

**Tech Stack:** Node.js ESM, `node:test`, `gh` through the existing `run` abstraction.

**Spec:** `docs/superpowers/specs/2026-12-07-autopilot-auto-merge-design.md`

## Global Constraints

- All work is in `tools/npm-dep-autopilot/`. Run `npm ci --ignore-scripts && npm test` there.
- Lint from the repo root: `npm --prefix dev-tooling ci --ignore-scripts && npm --prefix dev-tooling run lint`, zero warnings, no rule-disable comments.
- Commit messages use Conventional Commits with scope `autopilot`. This work is in the worktree `worktrees/autopilot-auto-merge` on branch `feat/autopilot-auto-merge`; never commit from `tmp/`.
- Config keys: `autoMerge` (boolean, default `false`), `mergeMethod` (`"auto"` default, `"squash"`, `"merge"`, `"rebase"`). Unknown keys stay errors; `mergeMethod` without `autoMerge` is accepted and inert.
- Merge command never contains `--admin`, `--auto` or `--delete-branch`, and always `--match-head-commit <sha>`.
- `auto` method: one commit squashes, more than one creates a merge commit.
- Ready means all of: PR `OPEN`, not draft, not in a merge-queue repository, check rollup `SUCCESS` (no rollup, meaning no checks, is not ready), `mergeStateStatus` `CLEAN`, review decision `APPROVED` or none, zero unresolved review threads.
- Log lines, verbatim: `Merged PR <url> (<method>)`; `PR <url> is not ready to merge: <reason>; <reason>`; `Cannot merge PR <url>: <gh message>`. Each not-ready or cannot-merge line is logged only when its text differs from the last one logged for that PR.
- Version bump `0.3.0` → `0.4.0` (minor) in `package.json` and the two root `version` fields of `package-lock.json`, in the final commit only.

## Review Focus

1. The head commit moves between evaluation and merge: `gh pr merge` rejects the SHA pin; the PR must stay open, be logged and be retried, not crash the run.
2. A PR with unresolved review threads, or more threads than one query page returns, must not merge (truncated list counts as unresolved).
3. A PR with no checks at all (rollup absent) must not merge.
4. The PR list lags after a merge, so the next poll still lists a merged PR: it must not be merged again or logged as failing.
5. The repository disallows the chosen merge method: the failure is logged once, not every poll, and does not stop the run.

---

### Task 1: Config keys

**Files:**
- Modify: `src/config.js` (the `TOP_KEYS` set, validation, returned object)
- Test: `test/config.test.js`

**Interfaces:**
- Produces: `loadConfig()` result gains `autoMerge: boolean` and `mergeMethod: 'auto' | 'squash' | 'merge' | 'rebase'`.

- [ ] **Step 1: Write failing tests** in `test/config.test.js`, following its `base()`/`assertRejects` helpers:
  - default config has `autoMerge === false` and `mergeMethod === 'auto'`;
  - `{ autoMerge: true, mergeMethod: 'squash' }` round-trips;
  - rejects `autoMerge: 'yes'` (message matches `/autoMerge/`) and `mergeMethod: 'fast-forward'` (matches `/mergeMethod/`);
  - accepts `mergeMethod: 'merge'` with `autoMerge` absent.
- [ ] **Step 2:** Run `node --test test/config.test.js`; expect the new tests to FAIL.
- [ ] **Step 3:** Add both keys to `TOP_KEYS`, validate with `invalid(...)` like `pollIntervalSeconds`, return them from `loadConfig`.
- [ ] **Step 4:** Run `node --test test/config.test.js`; expect PASS.
- [ ] **Step 5: Commit** `feat(autopilot): add autoMerge and mergeMethod config keys`.

### Task 2: Merge gate

**Files:**
- Create: `src/merge-gate.js`
- Test: `test/merge-gate.test.js`

**Interfaces:**
- Produces: `evaluateGate(state) -> { ready: boolean, reasons: string[] }` and `chooseMethod(mergeMethod, commitCount) -> 'squash' | 'merge' | 'rebase'`.
- `state` is the normalized shape returned by `gh.prState` (Task 3): `{ state: 'OPEN'|'MERGED'|'CLOSED', headSha: string, draft: boolean, mergeState: string, reviewDecision: string|null, commitCount: number, checks: string|null, unresolvedThreads: number, threadsTruncated: boolean, mergeQueue: boolean }`. `checks` is the head commit's rollup state (`SUCCESS`, `PENDING`, `EXPECTED`, `FAILURE`, `ERROR`) or `null` when there are no checks.

- [ ] **Step 1: Write failing tests**, one per rule, using a `readyState()` fixture that passes everything:
  - `evaluateGate(readyState())` → `{ ready: true, reasons: [] }`;
  - each of these alone gives `ready: false` with exactly one reason: `state: 'MERGED'` (`'is not open'`), `draft: true` (`'is a draft'`), `mergeQueue: true` (`'the repository uses a merge queue'`), `checks: null` (`'has no checks'`), `checks: 'PENDING'` (`'checks are still running'`), `checks: 'FAILURE'` (`'a check failed'`), `mergeState: 'BLOCKED'` (`'merge state is BLOCKED'`), `reviewDecision: 'REVIEW_REQUIRED'` (`'approval is required'`), `reviewDecision: 'CHANGES_REQUESTED'` (`'changes are requested'`), `unresolvedThreads: 2` (`'2 review threads are unresolved'`), `threadsTruncated: true` (`'too many review threads to verify'`);
  - `reviewDecision: null` is ready; two failures produce two reasons in the order above;
  - `chooseMethod('auto', 1) === 'squash'`, `chooseMethod('auto', 3) === 'merge'`, `chooseMethod('rebase', 3) === 'rebase'`.
- [ ] **Step 2:** Run `node --test test/merge-gate.test.js`; expect FAIL (module missing).
- [ ] **Step 3:** Implement both exports in `src/merge-gate.js`. `EXPECTED` counts as pending, `ERROR` as failed. `mergeState: 'UNKNOWN'` gives the reason `'merge state is still being computed'`.
- [ ] **Step 4:** Run it; expect PASS.
- [ ] **Step 5: Commit** `feat(autopilot): add the merge gate`.

### Task 3: `gh` adapter

**Files:**
- Modify: `src/gh.js` (add two methods to the returned object)
- Test: `test/gh.test.js`

**Interfaces:**
- Consumes: the state shape from Task 2.
- Produces: `gh.prState(number) -> Promise<state>`; `gh.mergePr(number, { method, sha }) -> Promise<void>`.

- [ ] **Step 1: Write failing tests** with the existing `fakeRun` helper:
  - `prState(7)` runs `gh api graphql` with `-F number=7`, `-F owner={owner}`, `-F name={repo}` and a query selecting `state`, `isDraft`, `headRefOid`, `mergeStateStatus`, `reviewDecision`, `isMergeQueueEnabled`, `commits { totalCount }`, the last commit's `statusCheckRollup { state }`, and `reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }`; given a canned response with 3 threads (1 unresolved) it returns `{ state: 'OPEN', headSha, draft: false, mergeState: 'CLEAN', reviewDecision: null, commitCount: 2, checks: 'SUCCESS', unresolvedThreads: 1, threadsTruncated: false, mergeQueue: false }`;
  - a response whose commit has `statusCheckRollup: null` gives `checks: null`; `hasNextPage: true` gives `threadsTruncated: true`;
  - `prState` throws `GH_FAILED` on a non-zero exit;
  - `mergePr(7, { method: 'squash', sha: 'abc' })` runs exactly `['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc']`; `merge` maps to `--merge`, `rebase` to `--rebase`; the args never include `--admin`, `--auto` or `--delete-branch`;
  - `mergePr` throws `GH_FAILED` carrying the trimmed stderr on failure.
- [ ] **Step 2:** Run `node --test test/gh.test.js`; expect the new tests to FAIL.
- [ ] **Step 3:** Implement both with the existing `execOrThrow` and a module-level `QUERY` constant; the real field names are verified against `gh api graphql` in Task 6.
- [ ] **Step 4:** Run it; expect PASS.
- [ ] **Step 5: Commit** `feat(autopilot): read PR merge state and merge through gh`.

### Task 4: Runner wiring

**Files:**
- Modify: `src/runner.js` (`waitForOpenPrs` plus a new `mergeReadyPrs`)
- Test: `test/runner.test.js` (extend `makeEnv`)

**Interfaces:**
- Consumes: `evaluateGate`, `chooseMethod` (Task 2); `gh.prState`, `gh.mergePr` (Task 3); `config.autoMerge`, `config.mergeMethod` (Task 1).
- Produces: `async function mergeReadyPrs(context, open, reported: Map<number, string>) -> Promise<{ open, merged: number }>`. `open` is the list without the PRs merged now. Per-PR `mergePr` errors are caught and logged, never thrown, except `DeadlineReached`. A `prState` error propagates so `waitForOpenPrs` counts it as a poll failure.

- [ ] **Step 1: Extend `makeEnv`** with `prStates` (map PR number to a queue of states, last one repeats, default a ready state with `commitCount: 1`) and `mergeFails` (queue of errors), faking `gh.prState` (event `state:<n>`) and `gh.mergePr` (event `merge:<n>:<method>:<sha>`; throws the next failure).
- [ ] **Step 2: Write failing tests** (all with `runConfig: { ...config, autoMerge: true, mergeMethod: 'auto' }` unless stated):
  - `autoMerge` off: no `state:` or `merge:` events, and the PR is waited on as today;
  - a ready one-commit PR is merged with `merge:1:squash:<sha>`, logs `Merged PR <url> (squash)`, and the run then syncs again and works; a three-commit PR merges with `merge`;
  - a not-ready PR (`checks: 'PENDING'`) logs `PR <url> is not ready to merge: checks are still running` once across several polls, and again only when the reason changes;
  - after `Merged`, a later poll listing the same PR with state `MERGED` makes no second `merge:` event (Review Focus 4);
  - `mergePr` rejecting logs `Cannot merge PR <url>: <message>`, keeps the PR open, merges on a later poll once it stops failing, and an identical repeated failure is logged once (Review Focus 1 and 5);
  - `unresolvedThreads: 1`, `threadsTruncated: true`, and `checks: null` each prevent any `merge:` event (Review Focus 2 and 3);
  - `prState` failing five polls in a row throws `GH_UNAVAILABLE` as listing failures do.
- [ ] **Step 3:** Run `node --test test/runner.test.js`; expect the new tests to FAIL.
- [ ] **Step 4: Implement.** Call `mergeReadyPrs` inside the poll `try`, after `closeStalePrs` and after the `expected` branch is cleared, only when `config.autoMerge`. A successful merge sets `waited = true` and removes the PR from `open`, so an empty list returns to the sync step. State `MERGED` or `CLOSED` makes the PR skipped silently (the list is lagging); the next listing will drop it.
- [ ] **Step 5:** Run `npm test`; expect PASS.
- [ ] **Step 6: Commit** `feat(autopilot): merge ready dependencies PRs when autoMerge is on`.

### Task 5: Executable test, docs and repo guide

**Files:**
- Modify: `test/helpers/fake-bin.js` (fake `gh`), `test/cli.test.js`, `README.md`, `../../AGENTS.md` (the "Working on npm-dep-autopilot" section)

- [ ] **Step 1:** Teach the fake `gh` to answer `api graphql` with a ready PR state (JSON in the shape the real query returns) and `pr merge` (record the call, then make `pr list` return `[]`). Follow how `pr list` and `pr create` are faked.
- [ ] **Step 2: Write a failing test** in `test/cli.test.js`, in the style of its existing executable tests: with `autoMerge: true` in the config and the fake `gh` listing the created PR as open, the run logs `Merged PR`, `gh-calls.log` holds a `pr merge` call with `--match-head-commit` and without `--admin`, and exit code is 0; with `autoMerge` absent, `gh-calls.log` holds no `pr merge`.
- [ ] **Step 3:** Run `node --test test/cli.test.js`; expect FAIL, then PASS after Step 1 is complete.
- [ ] **Step 4: Docs.** In `README.md`: add both keys to the config table; in Behavior step 3 say a ready PR is merged when `autoMerge` is on; add a section "Merging automatically" listing the readiness rules, the `mergeMethod` values, that no bypass is ever used (even when the token could), that remote branch deletion is left to the repository's own setting, the not-supported merge queue, and that `--ignore` must be added before a PR can land. Scope the existing "review the PR before merging" sentence to runs with `autoMerge` off. Add one line about `autoMerge` to `AGENTS.md`.
- [ ] **Step 5:** Run `npm test` in the tool directory and the shared lint; expect both clean.
- [ ] **Step 6: Commit** `docs(autopilot): document autoMerge` (include the test and fake changes in a preceding `test(autopilot): cover autoMerge end to end` commit).

### Task 6: Real-`gh` check and version bump

- [ ] **Step 1 (manual, needs a sandbox GitHub repo with "Automatically delete head branches" on):** run `gh api graphql` with the `QUERY` from `src/gh.js` against a real PR and confirm every field resolves (in particular `isMergeQueueEnabled` and `reviewThreads`); then run autopilot with `autoMerge: true` on a repo with a ready PR and confirm the PR merges and its remote branch disappears. If a field name is wrong, fix `gh.js` and its test in an extra `fix(autopilot)` commit before Step 2. Report any step you could not run.
- [ ] **Step 2:** Bump `version` to `0.4.0` in `package.json` and the two root `version` fields in `package-lock.json`.
- [ ] **Step 3:** Run `npm test` and the shared lint; expect PASS and zero warnings.
- [ ] **Step 4: Commit** `chore(autopilot): release 0.4.0`.
