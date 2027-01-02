// Standalone worker: only npm's in-memory resolver and private lock serialization.
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

const key = e => JSON.stringify([e.location ?? e.from, e.requestedName, e.type])
const types = { prod: 'dependencies', dev: 'devDependencies', peer: 'peerDependencies', peerOptional: 'peerDependencies', optional: 'optionalDependencies' }

function graph(tree) {
  const nodes = [], edges = []
  for (const n of tree.inventory.values()) {
    nodes.push({ location: n.location, name: n.package.name || n.name, version: n.version, resolved: n.resolved || null, integrity: n.integrity || null })
    for (const e of n.edgesOut.values()) {
      const fields = n === tree ? ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].filter(field => Object.hasOwn(n.package[field] || {}, e.name) && !(field === 'dependencies' && Object.hasOwn(n.package.optionalDependencies || {}, e.name))) : [types[e.type] || e.type]
      for (const type of fields) edges.push({ from: n.location, to: e.to?.location ?? null, requestedName: e.name, type, rawSpec: n === tree ? n.package[type][e.name] : e.rawSpec, effectiveSpec: e.spec, optional: e.optional, valid: e.valid })
    }
  }
  return { nodes, edges }
}

const equal = (a, b) => !!a && !!b && a.name === b.name && a.version === b.version && a.resolved === b.resolved && a.integrity === b.integrity

function closure(g, starts) {
  const found = new Set(), pending = [...starts]
  const next = new Map()
  for (const e of g.edges) {
    if (!next.has(e.from)) next.set(e.from, [])
    if (e.to !== null) next.get(e.from).push(e.to)
  }
  for (let i = 0;
    i < pending.length;
    i++) if (!found.has(pending[i])) {
    found.add(pending[i])
    pending.push(...(next.get(pending[i]) || []))
  }
  return found
}

const PARENT_STRATEGY = 'upgrade-via-parent-dependency'
const isParent = choice => choice.strategy === PARENT_STRATEGY
export function verifyResolution(before, after, item, choices, semver) {
  const withinRange = choices.filter(c => !isParent(c)), parents = choices.filter(isParent)
  const oldNodes = new Map(before.nodes.map(n => [n.location, n])), nodes = new Map(after.nodes.map(n => [n.location, n]))
  const selected = new Map(withinRange.flatMap(c => c.affectedConsumers.map(e => [key(e), c])))
  const parentSelected = new Set(parents.flatMap(c => c.affectedConsumers.map(key)))
  for (const choice of parents) {
    const old = oldNodes.get(choice.targetLocation), landed = nodes.get(choice.targetLocation)
    if (!old || old.name !== choice.targetPackage || old.version !== choice.currentVersion) throw new Error('Ancestor installation changed since planning')
    if (!landed || landed.name !== choice.targetPackage || landed.version !== choice.targetVersion) throw new Error('Ancestor did not resolve to the tested version')
    for (const n of before.nodes) if (n.name === choice.targetPackage && n.location !== choice.targetLocation && !equal(n, nodes.get(n.location))) throw new Error('Another ancestor installation changed')
  }
  const parentLocations = parents.map(c => c.targetLocation)
  const parentClosureBefore = closure(before, parentLocations), parentClosureAfter = closure(after, parentLocations)
  const scoped = new Set([...closure(before, [item.targetLocation]), ...parentClosureBefore, ...parentClosureAfter])
  const oldIncoming = before.edges.filter(e => e.to === item.targetLocation)
  for (const n of before.nodes) if (n.location && n.name !== item.package && !equal(n, nodes.get(n.location)) && !scoped.has(n.location)) throw new Error('Unrelated parent installation changed')
  for (const old of before.edges) {
    const oldNode = oldNodes.get(old.to)
    if (oldNode?.name !== item.package) continue
    const current = after.edges.find(e => key(e) === key(old))
    const currentNode = nodes.get(current?.to)
    if (oldIncoming.includes(old)) {
      const choice = selected.get(key(old))
      if (!choice && (parentSelected.has(key(old)) || parentClosureBefore.has(old.from))) {
        // The ancestor's own change may remove this dependency; if it survives it must satisfy its current declaration.
        if (current && (!currentNode || currentNode.name !== item.package || !semver.validRange(current.rawSpec) || !semver.satisfies(currentNode.version, current.rawSpec))) throw new Error('Original consumer requirement not satisfied')
        continue
      }
      // After an ancestor upgrade a consumer may declare a different range than before; judge it by what it declares now.
      const declared = parents.length && current ? current.rawSpec : old.rawSpec
      if (!currentNode || currentNode.name !== item.package || !semver.validRange(declared) || !semver.satisfies(currentNode.version, declared)) throw new Error('Original consumer requirement not satisfied')
      // An ancestor's new closure may let npm dedupe the shared installation upward; moving a consumer to a newer
      // valid release of the same installation is permitted then, but never to an older one or to another location.
      const upgradedInPlace = parents.length > 0 && !choice && current.to === old.to && semver.gt(currentNode.version, oldNode.version)
      if (choice ? currentNode.version !== choice.targetVersion : !equal(oldNode, currentNode) && !upgradedInPlace) throw new Error('Consumer resolved outside intended scope')
    }
    else if (oldNode?.name === item.package && !equal(oldNode, currentNode) && !parentClosureBefore.has(old.from)) throw new Error('Another target installation changed')
  }
  const newTargets = oldIncoming.map(e => after.edges.find(x => key(x) === key(e))?.to).filter(x => x !== undefined)
  const allowed = new Set([...closure(before, [item.targetLocation]), ...closure(after, newTargets), ...parentClosureBefore, ...parentClosureAfter])
  for (const n of [...before.nodes, ...after.nodes]) if (n.location && !equal(oldNodes.get(n.location), nodes.get(n.location)) && !allowed.has(n.location)) throw new Error('Unrelated installation changed')
  for (const e of after.edges) if (e.to === null ? !e.optional : e.valid === false) throw new Error('Invalid dependency graph after resolution')
}
// A consumer branch is cleared when nothing reachable from where the consumer now lives is still an affected
// installation of the package, so removing a dependency clears it but a descendant that reintroduces the
// vulnerability does not. Affected installations the consumer already reached by another route are other findings.
export function computeCoverage(before, after, item, semver) {
  const oldNodes = new Map(before.nodes.map(n => [n.location, n])), nodes = new Map(after.nodes.map(n => [n.location, n]))
  const safe = n => semver.gt(n.version, item.version) && item.advisories.every(a => !semver.satisfies(n.version, a.range))
  const clearedConsumers = [], remainingConsumers = []
  for (const e of before.edges.filter(e => e.to === item.targetLocation)) {
    const holder = oldNodes.get(e.from), here = nodes.get(e.from)
    const holders = here && holder && here.name === holder.name
      ? [e.from]
      : after.nodes.filter(n => n.location && holder && n.name === holder.name && oldNodes.get(n.location)?.name !== holder.name).map(n => n.location)
    const known = closure({ edges: before.edges.filter(x => x !== e) }, [e.from])
    // Another original consumer's edge into the target is that consumer's own branch, not a route of this one.
    const others = new Set(before.edges.filter(x => x.to === item.targetLocation && x.from !== e.from).map(key))
    const reachable = closure({ edges: after.edges.filter(x => !others.has(key(x))) }, holders)
    const affected = [...reachable].some((location) => {
      const n = nodes.get(location)
      return n?.name === item.package && !safe(n) && !(location !== item.targetLocation && known.has(location) && equal(oldNodes.get(location), n))
    })
    ;
    (affected ? remainingConsumers : clearedConsumers).push({ location: e.from, requestedName: e.requestedName, type: e.type })
  }
  let resolution = 'complete'
  if (!clearedConsumers.length) resolution = 'none'
  else if (remainingConsumers.length) resolution = 'partial'
  return { resolution, clearedConsumers, remainingConsumers }
}
// An action whose consumers are all already cleared (dependency removed or resolved to a safe version) is skipped.
export function choiceSatisfied(current, choice, item, semver) {
  const nodes = new Map(current.nodes.map(n => [n.location, n]))
  return choice.affectedConsumers.every((consumer) => {
    const edge = current.edges.find(e => key(e) === key(consumer))
    if (!edge) return true
    const node = nodes.get(edge.to)
    return !!node && node.name === item.package && semver.gt(node.version, item.version) && item.advisories.every(a => !semver.satisfies(node.version, a.range))
  })
}

// A scoped override matches when it restates every selected consumer edge into the package and changes no other such edge,
// except one that already resolves to an installation satisfying the restated requirement, which therefore stays put.
// npm applies an override to the consumer's whole dependency subtree, so a dependency of the consumer that shares a
// safe copy is restated too.
export function overrideScopeMatches(scopeBefore, probe, item, choice) {
  const selected = new Set(choice.affectedConsumers.map(key)), oldEdges = new Map(scopeBefore.edges.map(e => [key(e), e]))
  const nodes = new Map(scopeBefore.nodes.map(n => [n.location, n]))
  const affected = probe.edges.filter((e) => {
    const old = oldEdges.get(key(e))
    return old && nodes.get(old.to)?.name === item.package && e.effectiveSpec !== old.effectiveSpec
  })
  return affected.length > 0 && choice.affectedConsumers.every(e => affected.some(x => key(x) === key(e)))
    && affected.every(e => selected.has(key(e)) || (e.valid && e.to === oldEdges.get(key(e)).to))
}
// npm keeps an ancestor copy that satisfies a restated requirement but will not dedupe a nearer copy that shadows it when
// that copy has dependencies under a different override set, so the selected consumer stays on its invalid copy. These
// are the copies a selected consumer still reaches through an invalid edge and nothing else reaches.
export function shadowingCopies(after, choice) {
  const selected = new Set(choice.affectedConsumers.map(key))
  const stuck = new Set(after.edges.filter(e => selected.has(key(e)) && e.to !== null && e.valid === false).map(e => e.to))
  return [...stuck].filter(location => after.edges.every(e => e.to !== location || selected.has(key(e)))).sort()
}

function mergeRule(base, route, name, version, nodes, rootEdges, semver) {
  const location = route[0], n = nodes.get(location), selector = `${n.name}@${n.version}`
  const old = base[selector]
  let value
  if (old === undefined) value = {}
  else if (typeof old === 'string') value = { '.': old }
  else value = structuredClone(old)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unsupported override scope')
  const rootEdge = rootEdges.find(e => e.to === location)
  if (rootEdge && !Object.hasOwn(value, '.')) value['.'] = `$${rootEdge.requestedName}`
  if (route.length > 1) value = mergeRule(value, route.slice(1), name, version, nodes, rootEdges, semver)
  else {
    const existing = typeof value[name] === 'string' ? value[name] : value[name]?.['.']
    if (existing && (!semver.validRange(existing) || !semver.satisfies(version, existing))) throw new Error('Unsupported existing override policy')
    const requirement = version.includes('+') ? `>=${version} <=${version}` : version
    value[name] = value[name] && typeof value[name] === 'object' ? { ...value[name], '.': requirement } : requirement
  }
  return { [selector]: value, ...Object.fromEntries(Object.entries(base).filter(([k]) => k !== selector)) }
}

const DAY_MS = 86_400_000

// The release-age cutoff from npm configuration: never fewer than seven days, bounded by an explicit `before`.
function releaseCutoff(config, now = Date.now()) {
  const configured = Number(config.get('min-release-age') || 0)
  const before = config.get('before')
  const explicit = before ? new Date(before).getTime() : Infinity
  if (!Number.isFinite(configured) || Number.isNaN(explicit)) throw new Error('Invalid release-age policy')
  return Math.min(now - Math.max(7, configured) * DAY_MS, explicit)
}

const MAX_REPAIR_PASSES = 5
const hasProblemEdges = tree => [...tree.inventory.values()].some(n => [...n.edgesOut.values()].some(e => (e.to ? !e.valid : !e.optional)))

// Phase 1 lands the ancestor on exactly the tested release (npm's named update, capped at that release's publication
// time). That cap would also hold back everything the new release brings in, so phase 2 removes those new or changed
// installations from the tree and lets npm resolve them again under the real cutoff: the newest releases that are old
// enough, with every other installation left untouched. No overrides, no manifest edits, no hand-edited lockfile.
async function landAncestor({ Arborist, opts, choice, releasedAt, cutoff, load }) {
  const current = new Map((await load()).nodes.map(n => [n.location, n]))
  const first = await new Arborist({ ...opts, before: new Date(Math.min(releasedAt, cutoff)) }).buildIdealTree({ update: { names: [choice.targetPackage] } })
  await first.meta.save()
  const stale = graph(first).nodes.filter(n => n.location && n.location !== choice.targetLocation && !equal(current.get(n.location), n)).map(n => n.location).sort((a, b) => a.length - b.length)
  if (!stale.length) return first
  const arborist = new Arborist({ ...opts, before: new Date(cutoff) })
  const virtual = await arborist.loadVirtual()
  for (const location of stale) {
    const node = virtual.inventory.get(location)
    if (node) node.parent = null
  }
  arborist.virtualTree = virtual
  let ideal = await arborist.buildIdealTree()
  await ideal.meta.save()
  // npm only revisits the invalid edges of installations reachable from the root when the tree is loaded. A surviving
  // installation whose only route ran through a removed one, such as the dependent of a removed ancestor copy, is not
  // reachable then, so it keeps an edge to a nested copy removed above. Loading the saved lockfile again makes it
  // reachable, and npm places the missing copy under the cutoff while every valid installation stays as it is.
  for (let pass = 0; pass < MAX_REPAIR_PASSES && hasProblemEdges(ideal); pass++) {
    ideal = await new Arborist({ ...opts, before: new Date(cutoff) }).buildIdealTree()
    await ideal.meta.save()
  }
  return ideal
}

const raisable = /^[~^]\s*\d+\.\d+\.\d+(?:[+-][\w.+-]+)?\s*$/
// A direct declaration of the upgraded ancestor follows the release it now installs: ^1.0.0 becomes ^1.1.0, keeping the
// operator. Other forms (aliases, tags, wider ranges) still admit the release and stay as written. Null means no change.
export function raiseDirectRanges(manifestBytes, after, choice, semver) {
  const installed = after.nodes.find(n => n.location === choice.targetLocation)?.version
  if (!installed) return null
  const manifest = JSON.parse(manifestBytes)
  let changed = false
  for (const e of after.edges) {
    if (e.from !== '' || e.to !== choice.targetLocation || !['dependencies', 'devDependencies', 'optionalDependencies'].includes(e.type)) continue
    const spec = manifest[e.type]?.[e.requestedName]
    if (typeof spec !== 'string' || !raisable.test(spec) || !semver.gt(installed, semver.minVersion(spec.trim().slice(1)))) continue
    manifest[e.type][e.requestedName] = spec.trim()[0] + installed
    changed = true
  }
  if (!changed) return null
  const text = manifestBytes.toString(), indent = /\n([\t ]+)"/.exec(text)?.[1], newline = text.includes('\r\n') ? '\r\n' : '\n'
  return Buffer.from(JSON.stringify(manifest, null, indent).replaceAll('\n', newline) + (text.endsWith('\n') ? newline : ''))
}
export async function resolveRequest(request) {
  const require = createRequire(path.join(request.npmPath, 'package.json'))
  const Arborist = require('@npmcli/arborist'), Config = require('@npmcli/config'), semver = require('semver')
  const { definitions, shorthands, flatten } = require('@npmcli/config/lib/definitions')
  const config = new Config({ npmPath: request.npmPath, definitions, shorthands, flatten, cwd: request.projectRoot, env: process.env, argv: [] })
  await config.load()
  config.validate()
  if (!config.valid) throw new Error('Invalid npm resolver configuration')
  const opts = { ...config.flat, path: request.root, ignoreScripts: true, audit: false, fund: false, preferOnline: true }
  const cutoff = releaseCutoff(config)
  if (request.enforceAge) {
    // Arborist accepts an absolute cutoff. Final verification requires it for every changed package.
    opts.before = new Date(cutoff)
    delete opts.minReleaseAgeExclude
  }
  else {
    delete opts.before
    delete opts.minReleaseAge
  }
  const load = async () => graph(await new Arborist(opts).loadVirtual())
  const before = await load(), original = await readFile(path.join(request.root, 'package.json'))
  const snapshots = [], accepted = [], skipped = []
  for (let choiceIndex = 0;
    choiceIndex < request.choices.length;
    choiceIndex++) {
    const choice = request.choices[choiceIndex], startFiles = await Promise.all(['package.json', 'package-lock.json'].map(n => readFile(path.join(request.root, n))))
    const scopeBefore = await load()
    if (!isParent(choice) && accepted.length && choiceSatisfied(scopeBefore, choice, request.item, semver)) {
      skipped.push(choiceIndex)
      continue
    }
    if (isParent(choice)) {
      // npm's named update under the original declarations, capped at the tested release's publication time so the
      // ancestor lands on exactly that version. No overrides, no declaration edits.
      const restore = () => Promise.all(['package.json', 'package-lock.json'].map((n, i) => writeFile(path.join(request.root, n), startFiles[i])))
      const releasedAt = Date.parse(request.releaseTimes?.[`${choice.targetPackage}@${choice.targetVersion}`])
      if (!Number.isFinite(releasedAt) || releasedAt > cutoff) throw new Error('Ancestor release is not old enough under the release-age policy')
      let after = graph(await landAncestor({ Arborist, opts, choice, releasedAt, cutoff, load }))
      try {
        if (!(await readFile(path.join(request.root, 'package.json'))).equals(startFiles[0])) throw new Error('Ancestor update changed the manifest')
        verifyResolution(before, after, request.item, [...accepted, choice], semver)
        const raised = raiseDirectRanges(startFiles[0], after, choice, semver)
        if (raised) {
          // Re-save so the lockfile's root entry carries the raised range; the installed tree must not move.
          await writeFile(path.join(request.root, 'package.json'), raised)
          const tree = await new Arborist(opts).buildIdealTree()
          await tree.meta.save()
          const resaved = graph(tree)
          if (resaved.nodes.length !== after.nodes.length || resaved.nodes.some(n => !equal(after.nodes.find(old => old.location === n.location), n))) throw new Error('Raising the declared range changed the installed tree')
          after = resaved
        }
      }
      catch (error) {
        await restore()
        throw error
      }
      accepted.push(choice)
      snapshots.push({ choiceIndex, graph: after, files: Object.fromEntries(await Promise.all(['package.json', 'package-lock.json'].map(async n => [n, (await readFile(path.join(request.root, n))).toString('base64')]))) })
      continue
    }
    const manifest = JSON.parse(startFiles[0])
    const scopeNodes = new Map(scopeBefore.nodes.map(n => [n.location, n])), scopeParents = new Map(), scopeRootEdges = scopeBefore.edges.filter(e => e.from === '')
    for (const e of scopeBefore.edges) {
      if (!scopeParents.has(e.to)) scopeParents.set(e.to, new Set())
      scopeParents.get(e.to).add(e.from)
    }
    let finalManifest = startFiles[0], mutation
    if (choice.affectedConsumers.some(e => e.location === '')) {
      for (const e of choice.affectedConsumers.filter(e => e.location === '')) {
        const spec = manifest[e.type]?.[e.requestedName]
        if (!/^[~^]\s*\d/.test(spec)) throw new Error('Unsupported direct declaration')
        manifest[e.type][e.requestedName] = spec.trim()[0] + choice.targetVersion
      }
      const indent = /\n([\t ]+)"/.exec(startFiles[0].toString())?.[1]
      const newline = startFiles[0].includes('\r\n') ? '\r\n' : '\n'
      finalManifest = Buffer.from(JSON.stringify(manifest, null, indent).replaceAll('\n', newline) + (startFiles[0].toString().endsWith('\n') ? newline : ''))
      mutation = structuredClone(manifest)
      for (const e of choice.affectedConsumers.filter(e => e.location === '')) mutation[e.type][e.requestedName] = choice.targetVersion.includes('+') ? `>=${choice.targetVersion} <=${choice.targetVersion}` : choice.targetVersion
    }
    else {
      let routes = choice.affectedConsumers.map(e => [e.location]), matched = false
      const attempted = new Set()
      for (let depth = 1;
        routes.length && depth <= scopeNodes.size;
        depth++) {
        mutation = structuredClone(manifest)
        mutation.overrides = structuredClone(manifest.overrides || {})
        try {
          for (const route of routes) mutation.overrides = mergeRule(mutation.overrides, route, choice.targetPackage, choice.targetVersion, scopeNodes, scopeRootEdges, semver)
        }
        catch { break }
        const signature = JSON.stringify(mutation.overrides)
        if (attempted.has(signature)) break
        attempted.add(signature)
        await writeFile(path.join(request.root, 'package.json'), JSON.stringify(mutation))
        if (overrideScopeMatches(scopeBefore, await load(), request.item, choice)) {
          matched = true
          break
        }
        routes = routes.flatMap(route => [...(scopeParents.get(route[0]) || [])].map(p => p === '' ? route : [p, ...route]))
        if (routes.length > 1024) break
      }
      if (!matched) {
        await writeFile(path.join(request.root, 'package.json'), startFiles[0])
        if (request.strict) throw new Error('Cannot express selected consumer scope')
        continue
      }
    }
    await writeFile(path.join(request.root, 'package.json'), JSON.stringify(mutation))
    let arb = new Arborist(opts), tree = await arb.buildIdealTree()
    const shadowing = shadowingCopies(graph(tree), choice)
    if (shadowing.length) {
      // Without the shadowing copies npm resolves the selected consumers again, here to the copy it chose to keep.
      arb = new Arborist(opts)
      const virtual = await arb.loadVirtual()
      for (const location of shadowing) {
        const node = virtual.inventory.get(location)
        if (node) node.parent = null
      }
      arb.virtualTree = virtual
      tree = await arb.buildIdealTree()
    }
    await tree.meta.save()
    await writeFile(path.join(request.root, 'package.json'), finalManifest)
    arb = new Arborist(opts)
    tree = await arb.buildIdealTree()
    await tree.meta.save()
    const after = graph(tree)
    try {
      verifyResolution(before, after, request.item, [...accepted, choice], semver)
    }
    catch (error) {
      await Promise.all(['package.json', 'package-lock.json'].map((n, i) => writeFile(path.join(request.root, n), startFiles[i])))
      if (request.strict) throw error
      continue
    }
    accepted.push(choice)
    snapshots.push({ choiceIndex, graph: after, files: Object.fromEntries(await Promise.all(['package.json', 'package-lock.json'].map(async n => [n, (await readFile(path.join(request.root, n))).toString('base64')]))) })
  }
  const after = await load()
  return { schemaVersion: 1, choices: accepted, graph: after, before, snapshots, coverage: computeCoverage(before, after, request.item, semver), skipped, manifestChanged: !(await readFile(path.join(request.root, 'package.json'))).equals(original), freshAt: request.startedAt }
}
if (process.argv[2]) {
  try {
    process.stdout.write(JSON.stringify(await resolveRequest(JSON.parse(await readFile(process.argv[2], 'utf8')))))
  }
  catch {
    process.stderr.write('Dependency resolver failed; check registry access, npm configuration, and dependency constraints\n')
    process.exitCode = 1
  }
}
