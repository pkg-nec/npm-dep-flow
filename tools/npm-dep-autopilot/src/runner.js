import { debugLog } from './debug.js'
import { AutopilotError, DeadlineReached } from './errors.js'
import { ignoreRecord } from './ignores.js'
import { chooseMethod, evaluateGate } from './merge-gate.js'
import { prBody, prPlan } from './naming.js'
import { drainCandidates, publishesImmediately, rankCandidates, SEVERITIES, skipKey } from './selector.js'

const MAX_POLL_FAILURES = 5
const MAX_LISTING_LAG_POLLS = 3

async function sync({ git, log }) {
  await git.fetch()
  if (await git.onWorkBranch()) {
    log('Discarding interrupted work on the work branch')
    await git.discardWork()
  }
  if (!await git.isClean()) throw new AutopilotError('The clone has tracked changes; the app needs a dedicated clone', 'CLONE_DIRTY')
  await git.syncDefault()
}

async function closeStalePrs({ git, gh, config, log }, open) {
  const { defaultBranch } = config
  const remaining = []
  let closed = 0
  for (const pr of open) {
    if (await git.isBasedOnDefault(pr.headRefName) !== false) {
      remaining.push(pr)
      continue
    }
    await gh.closePr(pr.number, `Closed by npm-dep-autopilot: this branch is behind ${defaultBranch}. A new pull request will be planned from the current ${defaultBranch}.`)
    log(`Closed stale PR ${pr.url}: ${pr.headRefName} is behind ${defaultBranch}`)
    closed += 1
  }
  return { open: remaining, closed }
}

// Merges every open PR whose gate is satisfied; the rest keep waiting. Returns
// the PRs still open and how many were merged or found already gone (a lagging
// PR list can still show a merged PR). With more than one open PR it merges none. A failed merge is logged, not thrown: the
// PR stays open and the next poll evaluates it again.
async function mergeReadyPrs({ gh, config, log }, open, reported, confirmed) {
  const remaining = []
  let merged = 0
  const logOnChange = (pr, line) => {
    if (reported.get(pr.number) === line) return
    reported.set(pr.number, line)
    log(line)
  }

  // The app publishes one PR at a time, so several open ones mean the repository is not in the expected state; its owner resolves that, and nothing is merged meanwhile.
  if (open.length > 1) {
    confirmed.clear()
    logOnChange({ number: 'multiple' }, `Not merging: ${open.length} open dependencies PRs (${open.map(pr => pr.url).join(', ')}); leave only one open so autopilot can merge it`)
    return { open, merged: 0 }
  }

  for (const pr of open) {
    // The label and author also match PRs a person opened by hand; only the app's own deps/* branches are merged.
    if (!pr.headRefName.startsWith('deps/')) {
      remaining.push(pr)
      continue
    }
    const state = await gh.prState(pr.number)
    if (state.state !== 'OPEN') {
      merged += 1
      continue
    }

    const { ready, reasons } = evaluateGate(state, config.defaultBranch)
    if (!ready) {
      confirmed.delete(pr.number)
      logOnChange(pr, `PR ${pr.url} is not ready to merge: ${reasons.join('; ')}`)
      remaining.push(pr)
      continue
    }

    // Checks that register late (workflow_run, external CI) are missing from a first all-green read, so a PR must be ready for the same head on two consecutive polls.
    if (confirmed.get(pr.number) !== state.headSha) {
      confirmed.set(pr.number, state.headSha)
      logOnChange(pr, `PR ${pr.url} is ready to merge; confirming on the next poll`)
      remaining.push(pr)
      continue
    }

    const method = chooseMethod(config.mergeMethod, state.commitCount)
    try {
      await gh.mergePr(pr.number, { method, sha: state.headSha })
      log(`Merged PR ${pr.url} (${method})`)
      merged += 1
    }
    catch (error) {
      if (error instanceof DeadlineReached) throw error
      logOnChange(pr, `Cannot merge PR ${pr.url}: ${error.message}`)
      remaining.push(pr)
    }
  }
  return { open: remaining, merged }
}

async function waitForOpenPrs(context, expectBranch) {
  const { git, gh, deadline, config, user, log } = context
  let expected = expectBranch
  let waited = false
  let failures = 0
  let lagPolls = 0
  let stateFailures = 0
  const reported = new Map()
  const confirmed = new Map()

  for (;;) {
    let open = null
    try {
      await git.fetch()
      const result = await closeStalePrs(context, await gh.openPrs(user))
      open = result.open
      failures = 0
      if (result.closed > 0) waited = true
    }
    catch (error) {
      if (error instanceof DeadlineReached) throw error
      failures += 1
      if (failures >= MAX_POLL_FAILURES) throw new AutopilotError(`Cannot poll open PRs: ${error.message}`, 'GH_UNAVAILABLE')
    }

    if (open && expected && open.some(pr => pr.headRefName === expected)) expected = null

    if (open && config.autoMerge) {
      try {
        const result = await mergeReadyPrs(context, open, reported, confirmed)
        open = result.open
        stateFailures = 0
        if (result.merged > 0) waited = true
      }
      catch (error) {
        if (error instanceof DeadlineReached) throw error
        stateFailures += 1
        if (stateFailures >= MAX_POLL_FAILURES) throw new AutopilotError(`Cannot read PR state: ${error.message}`, 'GH_UNAVAILABLE')
      }
    }

    if (open && expected && lagPolls < MAX_LISTING_LAG_POLLS) {
      lagPolls += 1
      log(`Waiting for the new PR ${expected} to appear in the PR list`)
    }
    else if (open?.length === 0) return waited
    else if (open) log(`Waiting for ${open.length} open dependencies PR(s)`)
    waited = true
    await deadline.sleep(config.pollIntervalSeconds * 1000)
  }
}

async function planEntries(tools, projects) {
  const entries = []
  for (const project of projects) {
    for (const row of await tools.plan(project)) entries.push({ project, row })
  }
  return entries
}

// The stored ignores are separate from the runtime skip set, which a restart
// clears, and are reloaded on every selection so a new --ignore is honoured
// without restarting the app.
function createIgnores({ log, loadIgnores }) {
  const matched = new Map()
  let warned = false
  let recorded = null
  let firstReadOfCycle = true

  return {
    startCycle() {
      matched.clear()
      firstReadOfCycle = true
    },
    async read() {
      const { entries, unreadable, path } = await loadIgnores()
      if (unreadable && !warned) log(`Cannot read the ignore store ${path}; continuing with no ignored findings`)
      warned = unreadable
      const record = ignoreRecord(entries)
      if (firstReadOfCycle || record !== recorded) {
        debugLog(`ignores ${record}`)
        recorded = record
        firstReadOfCycle = false
      }
      return entries
    },
    collect(ignored) {
      for (const { project, row } of ignored) {
        // Bare module on purpose: operators paste this after --ignore, and an empty module really is `:<id>`; a relativePath fallback would be rejected.
        matched.set(skipKey(project, row), `${project.module}:${row.id.slice(0, 7)} (${row.package}@${row.version})`)
      }
    },
    report() {
      if (matched.size > 0) log(`Ignoring ${matched.size} finding(s): ${[...matched.values()].join(', ')}`)
    },
  }
}

async function selectFirst({ tools, config }, skip, ignores) {
  const entries = await planEntries(tools, config.projects)
  const stored = await ignores.read()
  let first = null
  // Every severity is ranked even once a candidate is found, so the cycle's
  // ignore report covers what it passed over at any severity.
  for (const severity of SEVERITIES) {
    const { candidates, ignored } = rankCandidates(entries, severity, skip, stored)
    ignores.collect(ignored)
    if (!first && candidates[0]) first = { severity, candidate: candidates[0] }
  }
  return first
}

async function selectDrain({ tools }, batch, skip, ignores) {
  const entries = await planEntries(tools, [batch.project])
  const { candidates, ignored } = rankCandidates(entries, batch.severity, skip, await ignores.read())
  ignores.collect(ignored)
  const [candidate] = drainCandidates(candidates, batch.project.module)
  return candidate ? { severity: batch.severity, candidate } : null
}

async function attemptUpgrade({ tools, git, log }, candidate, skip) {
  const before = await git.head()
  const { project, row, kind } = candidate
  try {
    const report = await tools.upgrade(project, row.id)
    skip.add(skipKey(project, row))
    if (report.commits.length === 0) return null

    return {
      id: report.id,
      severity: row.severity,
      kind,
      package: report.package,
      oldVersion: report.oldVersion,
      actions: report.actions,
      commits: report.commits.map(commit => commit.subject),
    }
  }
  catch (error) {
    if (error instanceof DeadlineReached) throw error
    log(`Upgrade of ${project.module || project.relativePath} ${row.id} failed: ${error.message}`)
    await git.resetHard(before)
    skip.add(skipKey(project, row))
    return null
  }
}

async function publish({ git, gh, config, log }, { module, items, singleFinding }) {
  await git.fetch()
  if (await git.hasNewDefaultCommits() && !await git.rebaseOnDefault()) {
    log('Rebase onto the default branch failed; abandoning unmerged commits')
    return { status: 'restart' }
  }

  const { branch, title } = prPlan({ module, items, singleFinding })
  const body = prBody(items)
  await gh.ensureLabel()
  await git.renameBranch(branch)
  await git.push(branch)
  const url = await gh.createPr({ branch, title, body, base: config.defaultBranch })
  log(`Created PR ${url}: ${title}`)
  return { status: 'published', branch }
}

async function workCycle(context, skip, ignores) {
  const { git } = context
  await git.createWorkBranch()
  ignores.startCycle()

  // DeadlineReached unwinds past report() on purpose: the cycle is abandoned and the next run reports its ignores again.
  const result = await applyUpgrades(context, skip, ignores)
  ignores.report()
  return result
}

async function applyUpgrades(context, skip, ignores) {
  const { log } = context
  let batch = null
  const items = []

  for (;;) {
    const next = batch ? await selectDrain(context, batch, skip, ignores) : await selectFirst(context, skip, ignores)

    if (!next) {
      if (items.length === 0) return { status: 'done' }
      return publish(context, { module: batch.project.module, items, singleFinding: false })
    }

    const { severity, candidate } = next
    const item = await attemptUpgrade(context, candidate, skip)
    if (!item) continue

    items.push(item)
    log(`Upgraded ${candidate.project.module || candidate.project.relativePath} ${candidate.row.package} (${severity})`)
    if (publishesImmediately(item)) {
      return publish(context, { module: candidate.project.module, items, singleFinding: true })
    }
    batch = { project: candidate.project, severity }
  }
}

export async function runAutopilot({ config, gh, git, tools, deadline, log, loadIgnores = async () => ({ entries: [], unreadable: false }) }) {
  const context = { config, gh, git, tools, deadline, log }
  const skip = new Set()
  const ignores = createIgnores({ log, loadIgnores })

  try {
    const user = await gh.currentUser()
    let expectBranch = null
    for (;;) {
      await sync(context)
      if (await waitForOpenPrs({ ...context, user }, expectBranch)) await sync(context)

      const result = await workCycle(context, skip, ignores)
      if (result.status === 'done') return 'done'
      if (result.status === 'restart') skip.clear()
      expectBranch = result.status === 'published' ? result.branch : null
    }
  }
  catch (error) {
    if (error instanceof DeadlineReached) return 'deadline'
    throw error
  }
}
