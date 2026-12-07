import { AutopilotError } from './errors.js'

const PR_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      isDraft
      headRefOid
      baseRefName
      mergeStateStatus
      reviewDecision
      isMergeQueueEnabled
      commits(last: 1) {
        totalCount
        nodes { commit { oid statusCheckRollup { state } } }
      }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { isResolved }
      }
    }
  }
}`

// The rollup of the last listed commit only counts when that commit is the head the merge will be pinned to.
function checkState(pr) {
  const last = pr.commits.nodes[0]?.commit
  if (last && last.oid !== pr.headRefOid) return 'STALE'
  return last?.statusCheckRollup?.state ?? null
}

const MERGE_FLAGS = { squash: '--squash', merge: '--merge', rebase: '--rebase' }

export function createGh({ run, repo, signal }) {
  const exec = args => run('gh', args, { cwd: repo, signal })

  async function execOrThrow(args) {
    const result = await exec(args)
    if (result.code !== 0) throw new AutopilotError(`gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim()}`, 'GH_FAILED')
    return result.stdout
  }

  return {
    async assertLoggedIn() {
      const result = await exec(['auth', 'status'])
      if (result.code !== 0) throw new AutopilotError('gh has no active login session; run "gh auth login"', 'GH_NOT_LOGGED_IN')
    },
    async currentUser() {
      return (await execOrThrow(['api', 'user', '--jq', '.login'])).trim()
    },
    async openPrs(user) {
      const stdout = await execOrThrow(['pr', 'list', '--state', 'open', '--label', 'dependencies', '--author', user, '--json', 'number,headRefName,url'])
      return JSON.parse(stdout)
    },
    async closePr(number, comment) {
      await execOrThrow(['pr', 'close', String(number), '--comment', comment, '--delete-branch'])
    },
    async createPr({ branch, title, body, base }) {
      const stdout = await execOrThrow(['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', body, '--label', 'dependencies'])
      return stdout.trim()
    },
    async prState(number) {
      const stdout = await execOrThrow(['api', 'graphql', '-F', `number=${number}`, '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `query=${PR_STATE_QUERY}`])
      const pr = JSON.parse(stdout).data.repository.pullRequest
      return {
        state: pr.state,
        headSha: pr.headRefOid,
        baseRef: pr.baseRefName,
        draft: pr.isDraft,
        mergeState: pr.mergeStateStatus,
        reviewDecision: pr.reviewDecision,
        commitCount: pr.commits.totalCount,
        checks: checkState(pr),
        unresolvedThreads: pr.reviewThreads.nodes.filter(thread => !thread.isResolved).length,
        threadsTruncated: pr.reviewThreads.pageInfo.hasNextPage,
        mergeQueue: pr.isMergeQueueEnabled,
      }
    },
    // No --admin, --auto or --delete-branch: the requirements are never bypassed, and branch cleanup is the repository's own setting.
    async mergePr(number, { method, sha }) {
      await execOrThrow(['pr', 'merge', String(number), MERGE_FLAGS[method], '--match-head-commit', sha])
    },
    async ensureLabel() {
      const result = await exec(['label', 'create', 'dependencies'])
      if (result.code !== 0 && !result.stderr.includes('already exists')) {
        throw new AutopilotError(`gh label create failed: ${result.stderr.trim()}`, 'GH_FAILED')
      }
    },
  }
}
