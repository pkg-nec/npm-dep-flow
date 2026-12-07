import assert from 'node:assert/strict'
import test from 'node:test'
import { createGh } from '../src/gh.js'

function fakeRun(results) {
  const calls = []
  const run = async (command, args, options) => {
    calls.push({ command, args, options })
    return results.shift() ?? { code: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}

test('assertLoggedIn runs gh auth status and rejects with GH_NOT_LOGGED_IN', async () => {
  const { run, calls } = fakeRun([{ code: 1, stdout: '', stderr: 'not logged in' }])
  await assert.rejects(createGh({ run, repo: '/repo' }).assertLoggedIn(), { code: 'GH_NOT_LOGGED_IN' })
  assert.deepEqual(calls[0].args, ['auth', 'status'])
  assert.equal(calls[0].command, 'gh')
  assert.equal(calls[0].options.cwd, '/repo')
  assert.notEqual(calls[0].options.cmdShim, true)
})

test('assertLoggedIn resolves when gh succeeds', async () => {
  const { run } = fakeRun([{ code: 0, stdout: '', stderr: '' }])
  await createGh({ run, repo: '/repo' }).assertLoggedIn()
})

test('currentUser returns the trimmed login', async () => {
  const { run, calls } = fakeRun([{ code: 0, stdout: 'maw\n', stderr: '' }])
  assert.equal(await createGh({ run, repo: '/repo' }).currentUser(), 'maw')
  assert.deepEqual(calls[0].args, ['api', 'user', '--jq', '.login'])
})

test('openPrs lists open dependencies PRs by author', async () => {
  const { run, calls } = fakeRun([{ code: 0, stdout: '[{"number":7,"headRefName":"deps/web/x-1"}]', stderr: '' }])
  const prs = await createGh({ run, repo: '/repo' }).openPrs('maw')

  assert.deepEqual(prs, [{ number: 7, headRefName: 'deps/web/x-1' }])
  assert.deepEqual(calls[0].args, ['pr', 'list', '--state', 'open', '--label', 'dependencies', '--author', 'maw', '--json', 'number,headRefName,url'])
})

test('openPrs throws on failure', async () => {
  const { run } = fakeRun([{ code: 1, stdout: '', stderr: 'network' }])
  await assert.rejects(createGh({ run, repo: '/repo' }).openPrs('maw'), { code: 'GH_FAILED' })
})

test('closePr closes with a comment and deletes the branch', async () => {
  const { run, calls } = fakeRun([{ code: 0, stdout: '', stderr: '' }])
  await createGh({ run, repo: '/repo' }).closePr(7, 'why')

  assert.deepEqual(calls[0].args, ['pr', 'close', '7', '--comment', 'why', '--delete-branch'])
})

test('closePr throws GH_FAILED on failure', async () => {
  const { run } = fakeRun([{ code: 1, stdout: '', stderr: 'denied' }])
  await assert.rejects(createGh({ run, repo: '/repo' }).closePr(7, 'why'), { code: 'GH_FAILED' })
})

test('createPr passes branch, title, body, base and the dependencies label', async () => {
  const { run, calls } = fakeRun([{ code: 0, stdout: 'https://github.com/o/r/pull/9\n', stderr: '' }])
  const url = await createGh({ run, repo: '/repo' }).createPr({ branch: 'deps/web/x-1', title: 'deps(web): t', body: 'b', base: 'main' })

  assert.equal(url, 'https://github.com/o/r/pull/9')
  assert.deepEqual(calls[0].args, ['pr', 'create', '--base', 'main', '--head', 'deps/web/x-1', '--title', 'deps(web): t', '--body', 'b', '--label', 'dependencies'])
})

test('ensureLabel tolerates an existing label but not other failures', async () => {
  const exists = fakeRun([{ code: 1, stdout: '', stderr: 'label with name "dependencies" already exists' }])
  await createGh({ run: exists.run, repo: '/repo' }).ensureLabel()
  assert.deepEqual(exists.calls[0].args, ['label', 'create', 'dependencies'])

  const broken = fakeRun([{ code: 1, stdout: '', stderr: 'permission denied' }])
  await assert.rejects(createGh({ run: broken.run, repo: '/repo' }).ensureLabel(), { code: 'GH_FAILED' })
})

function prResponse(overrides = {}) {
  const pr = {
    state: 'OPEN',
    isDraft: false,
    headRefOid: 'abc123',
    baseRefName: 'main',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    isMergeQueueEnabled: false,
    commits: {
      totalCount: 2,
      nodes: [{ commit: { oid: 'abc123', statusCheckRollup: { state: 'SUCCESS' } } }],
    },
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: [{ isResolved: true }, { isResolved: false }, { isResolved: true }],
    },
    ...overrides,
  }
  return JSON.stringify({ data: { repository: { pullRequest: pr } } })
}

test('prState reads one GraphQL query and normalizes the PR', async () => {
  const { run, calls } = fakeRun([{ code: 0, stdout: prResponse(), stderr: '' }])
  const state = await createGh({ run, repo: '/repo' }).prState(7)

  assert.deepEqual(state, {
    state: 'OPEN',
    headSha: 'abc123',
    baseRef: 'main',
    draft: false,
    mergeState: 'CLEAN',
    reviewDecision: null,
    commitCount: 2,
    checks: 'SUCCESS',
    unresolvedThreads: 1,
    threadsTruncated: false,
    mergeQueue: false,
  })
  const { args } = calls[0]
  assert.deepEqual(args.slice(0, 2), ['api', 'graphql'])
  assert.ok(args.includes('number=7'))
  assert.ok(args.includes('owner={owner}'))
  assert.ok(args.includes('name={repo}'))
  const query = args.find(arg => arg.startsWith('query='))
  for (const field of ['state', 'isDraft', 'headRefOid', 'baseRefName', 'oid', 'mergeStateStatus', 'reviewDecision', 'isMergeQueueEnabled', 'totalCount', 'statusCheckRollup', 'reviewThreads(first: 100)', 'hasNextPage', 'isResolved']) {
    assert.ok(query.includes(field), `query selects ${field}`)
  }
})

test('prState reports no checks when the commit has no rollup', async () => {
  const response = prResponse({ commits: { totalCount: 1, nodes: [{ commit: { oid: 'abc123', statusCheckRollup: null } }] } })
  const { run } = fakeRun([{ code: 0, stdout: response, stderr: '' }])

  assert.equal((await createGh({ run, repo: '/repo' }).prState(7)).checks, null)
})

test('prState marks checks stale when the last commit is not the head', async () => {
  const response = prResponse({ commits: { totalCount: 2, nodes: [{ commit: { oid: 'older', statusCheckRollup: { state: 'SUCCESS' } } }] } })
  const { run } = fakeRun([{ code: 0, stdout: response, stderr: '' }])

  assert.equal((await createGh({ run, repo: '/repo' }).prState(7)).checks, 'STALE')
})

test('prState flags a truncated thread list', async () => {
  const response = prResponse({ reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } })
  const { run } = fakeRun([{ code: 0, stdout: response, stderr: '' }])

  assert.equal((await createGh({ run, repo: '/repo' }).prState(7)).threadsTruncated, true)
})

test('prState throws GH_FAILED on failure', async () => {
  const { run } = fakeRun([{ code: 1, stdout: '', stderr: 'boom' }])
  await assert.rejects(createGh({ run, repo: '/repo' }).prState(7), { code: 'GH_FAILED' })
})

test('mergePr pins the head commit and never bypasses requirements', async () => {
  for (const [method, flag] of [['squash', '--squash'], ['merge', '--merge'], ['rebase', '--rebase']]) {
    const { run, calls } = fakeRun([{ code: 0, stdout: '', stderr: '' }])
    await createGh({ run, repo: '/repo' }).mergePr(7, { method, sha: 'abc' })

    assert.deepEqual(calls[0].args, ['pr', 'merge', '7', flag, '--match-head-commit', 'abc'])
    for (const forbidden of ['--admin', '--auto', '--delete-branch']) assert.ok(!calls[0].args.includes(forbidden))
  }
})

test('mergePr throws GH_FAILED carrying the trimmed gh message', async () => {
  const { run } = fakeRun([{ code: 1, stdout: '', stderr: ' head commit changed \n' }])
  await assert.rejects(createGh({ run, repo: '/repo' }).mergePr(7, { method: 'squash', sha: 'abc' }), { code: 'GH_FAILED', message: /head commit changed/ })
})
