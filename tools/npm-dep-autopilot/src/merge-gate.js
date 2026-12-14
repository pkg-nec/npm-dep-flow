const REVIEW_REASONS = {
  REVIEW_REQUIRED: 'approval is required',
  CHANGES_REQUESTED: 'changes are requested',
}

function checkReason(checks) {
  if (checks === null) return 'has no checks'
  if (checks === 'SUCCESS') return null
  if (checks === 'STALE') return 'checks do not cover the head commit'
  if (checks === 'PENDING' || checks === 'EXPECTED') return 'checks are still running'
  return 'a check failed'
}

function mergeStateReason(mergeState) {
  if (mergeState === 'CLEAN') return null
  if (mergeState === 'UNKNOWN') return 'merge state is still being computed'
  return `merge state is ${mergeState}`
}

function threadReason({ unresolvedThreads, threadsTruncated }) {
  if (threadsTruncated) return 'too many review threads to verify'
  if (unresolvedThreads === 1) return '1 review thread is unresolved'
  if (unresolvedThreads > 1) return `${unresolvedThreads} review threads are unresolved`
  return null
}

export function evaluateGate(state, defaultBranch) {
  const reasons = [
    state.state === 'OPEN' ? null : 'is not open',
    state.draft ? 'is a draft' : null,
    state.baseRef === defaultBranch ? null : `targets ${state.baseRef}, not ${defaultBranch}`,
    state.mergeQueue ? 'the repository uses a merge queue' : null,
    checkReason(state.checks),
    mergeStateReason(state.mergeState),
    REVIEW_REASONS[state.reviewDecision] ?? null,
    threadReason(state),
  ].filter(reason => reason !== null)

  return { ready: reasons.length === 0, reasons }
}

export function chooseMethod(mergeMethod, commitCount) {
  if (mergeMethod !== 'auto') return mergeMethod
  return commitCount === 1 ? 'squash' : 'merge'
}
