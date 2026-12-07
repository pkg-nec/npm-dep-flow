import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseMethod, evaluateGate } from '../src/merge-gate.js'

const readyState = (overrides = {}) => ({
  state: 'OPEN',
  headSha: 'abc123',
  baseRef: 'main',
  draft: false,
  mergeState: 'CLEAN',
  reviewDecision: null,
  commitCount: 1,
  checks: 'SUCCESS',
  unresolvedThreads: 0,
  threadsTruncated: false,
  mergeQueue: false,
  ...overrides,
})

test('a fully satisfied PR is ready', () => {
  assert.deepEqual(evaluateGate(readyState(), 'main'), { ready: true, reasons: [] })
})

test('an approved PR is ready', () => {
  assert.equal(evaluateGate(readyState({ reviewDecision: 'APPROVED' }), 'main').ready, true)
})

const blockers = [
  [{ state: 'MERGED' }, 'is not open'],
  [{ draft: true }, 'is a draft'],
  [{ mergeQueue: true }, 'the repository uses a merge queue'],
  [{ checks: null }, 'has no checks'],
  [{ checks: 'PENDING' }, 'checks are still running'],
  [{ checks: 'EXPECTED' }, 'checks are still running'],
  [{ checks: 'STALE' }, 'checks do not cover the head commit'],
  [{ baseRef: 'release' }, 'targets release, not main'],
  [{ checks: 'FAILURE' }, 'a check failed'],
  [{ checks: 'ERROR' }, 'a check failed'],
  [{ mergeState: 'BLOCKED' }, 'merge state is BLOCKED'],
  [{ mergeState: 'BEHIND' }, 'merge state is BEHIND'],
  [{ mergeState: 'UNKNOWN' }, 'merge state is still being computed'],
  [{ reviewDecision: 'REVIEW_REQUIRED' }, 'approval is required'],
  [{ reviewDecision: 'CHANGES_REQUESTED' }, 'changes are requested'],
  [{ unresolvedThreads: 2 }, '2 review threads are unresolved'],
  [{ threadsTruncated: true }, 'too many review threads to verify'],
]

for (const [overrides, reason] of blockers) {
  test(`${JSON.stringify(overrides)} blocks the merge with "${reason}"`, () => {
    assert.deepEqual(evaluateGate(readyState(overrides), 'main'), { ready: false, reasons: [reason] })
  })
}

test('several blockers are all reported, in rule order', () => {
  const result = evaluateGate(readyState({ draft: true, checks: 'FAILURE', unresolvedThreads: 1 }), 'main')

  assert.equal(result.ready, false)
  assert.deepEqual(result.reasons, ['is a draft', 'a check failed', '1 review thread is unresolved'])
})

test('chooseMethod squashes one commit and merges several in auto mode', () => {
  assert.equal(chooseMethod('auto', 1), 'squash')
  assert.equal(chooseMethod('auto', 3), 'merge')
})

test('chooseMethod returns an explicit method unchanged', () => {
  assert.equal(chooseMethod('rebase', 3), 'rebase')
  assert.equal(chooseMethod('squash', 3), 'squash')
  assert.equal(chooseMethod('merge', 1), 'merge')
})
