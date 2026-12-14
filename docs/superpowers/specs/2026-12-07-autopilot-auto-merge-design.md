# Autopilot: optionally merge its own dependencies PRs

Date: 2026-12-07

## Intent and the why

Autopilot opens a `dependencies` pull request and then waits for a person to
merge it. Teams whose repositories have solid unit and end-to-end tests want
to skip that step and let fixes ship unattended. The change adds an opt-in
mode in which autopilot merges its own PR once the repository's own rules say
it is ready, so the loop can run from one fix to the next without a human.

Two modes result: "proposes fixes" (today, the default) and "ships fixes".

## Goals

- A top-level config key `autoMerge` (boolean, default `false`). With it off,
  behavior is exactly as today, and existing configs keep working.
- With it on, on every poll of the wait step (README step 3) autopilot merges
  an open dependencies PR only when all of these hold:
  1. Every check on the head commit has completed successfully, required or
     not. A PR with no checks at all is not mergeable, because "all checks
     pass" cannot be shown. Pending checks mean wait.
  2. The PR is not a draft and GitHub reports it mergeable with every branch
     protection requirement met (`mergeStateStatus` is `CLEAN`).
  3. If the repository requires approvals, the review decision is approved.
  4. Every review thread is resolved.
- The merge never bypasses requirements, even when the token is allowed to:
  no `--admin`, no bypass options, and autopilot's own checks above run
  regardless of what GitHub would allow the token to do.
- A new optional key `mergeMethod`: `"auto"` (default when `autoMerge` is on),
  `"squash"`, `"merge"` or `"rebase"`. `auto` squashes a PR with one commit
  and creates a merge commit for a PR with several.
- Every decision is logged, so an operator can see why a PR is waiting.

## Non-goals

- Using GitHub's native `gh pr merge --auto`. It enforces only what branch
  protection marks as required, and would merge immediately in an
  unprotected repository.
- Re-running or fixing failing checks, requesting reviews, resolving
  comments, or closing PRs whose checks failed. Such a PR stays open until a
  person acts.
- Changing how PRs are planned, branched, titled or rebased.
- Merge queues. If the repository uses one, the PR is not merged by this
  feature (see Open for the builder).

## Anti-goals

- Merging because the token happens to be able to. A merge that only
  succeeds through a bypass permission is a failure of this feature.
- Merging a commit the checks did not see. A push after the evaluation must
  not be merged.
- A silent change of default behavior for anyone who does not set the key.

## Constraints

- Autopilot only talks to `gh` and `git` through their command-line
  interfaces (`gh.js`, `subprocess.js`); launching stays in `subprocess.js`.
- Config validation stays strict: unknown keys are errors, and
  `mergeMethod` without `autoMerge` is accepted but inert (builder's call:
  or rejected; keep it consistent with how the loader treats other keys).
- Version: minor bump of `npm-dep-autopilot` in the final commit only, with
  `package-lock.json` in sync. README, `--help` and tests are updated.
- Lint with zero warnings; tests use the existing fake `gh`.

## Approaches

- **A. Autopilot checks every gate itself, then merges (chosen).** One `gh`
  read per open PR per poll, then `gh pr merge --match-head-commit <sha>`
  with the chosen method and no `--admin`/`--auto`. Fits the existing poll
  loop and is the only option where "no bypass" is enforced by us. Costs
  the most code.
- **B. `gh pr merge --auto`.** Least code, but gates only on required
  checks, cannot explain why a PR waits and would merge in an unprotected
  repository. Rejected.
- **C. Both.** Adds complexity without closing the gaps above. Rejected.

## Design

- `gh.js` gains `prState(number)`: one `gh pr view --json` (or `gh api
  graphql`) call returning head SHA, draft flag, `mergeStateStatus`,
  `reviewDecision`, commit count, the check rollup and the review threads
  with their resolved flags. It gains `mergePr(number, { method, sha })`.
- A pure function in a new `src/merge-gate.js` takes that state and returns
  either "ready" or a list of reasons, so the rules are unit-testable
  without `gh`.
- `runner.js`: in `waitForOpenPrs`, after stale PRs are closed and when
  `autoMerge` is on, each remaining PR is evaluated. Ready PRs are merged
  and logged (`Merged PR <url> (<method>)`); others log one line with the
  reasons, only when the reasons change, to avoid one line per poll. The
  loop then continues as today: once the PR no longer appears in the open
  list, autopilot syncs and plans again.
- `auto` method: commit count 1 means squash, otherwise merge commit.
- Failure handling: a failed state read counts as a poll failure like today.
  A failed merge (for example the repository disallows the chosen method, or
  the head moved) is logged with the `gh` message, the PR stays open, and the
  next poll evaluates again. It is not fatal.

## What is left to the builder

- The exact `gh` fields and GraphQL query, verified against a real `gh`;
  `mergeStateStatus` values other than `CLEAN` (`UNSTABLE`, `HAS_HOOKS`,
  `BEHIND`, `BLOCKED`, `DIRTY`, `UNKNOWN`) all map to "not ready" with a
  reason. `UNKNOWN` is retried, not treated as failure.
- Treatment of skipped and neutral checks (suggested: neutral and skipped
  count as passing, anything else not) and of status contexts versus check
  runs.
- Merge queue detection and the "already merged" race after a lagging PR
  list.
- Whether to also delete the remote branch (suggested: no, as today).
- README section, `--help` text, test plan and commit split (suggested:
  gate function and config, then `gh`/runner wiring, then docs, then the
  version bump last).
