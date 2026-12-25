import assert from 'node:assert/strict'
import test from 'node:test'
import { overrideScopeMatches, shadowingCopies } from '../src/resolver-worker.js'

const node = (location, name, version) => ({ location, name, version })
const edge = (from, to, rawSpec, extra = {}) => ({ from, to, requestedName: 'a', type: 'dependencies', rawSpec, effectiveSpec: rawSpec, valid: true, ...extra })
const item = { package: 'a', version: '1.2.3', targetLocation: 'node_modules/w/node_modules/a' }
const choice = { affectedConsumers: [{ location: 'node_modules/w', requestedName: 'a', type: 'dependencies' }] }

// w keeps a nested a@1.2.3; its dependency h shares the root a@1.2.5 that the override restates.
const before = {
  nodes: [node('', 'app', '1.0.0'), node('node_modules/a', 'a', '1.2.5'), node('node_modules/w', 'w', '1.0.0'), node('node_modules/w/node_modules/a', 'a', '1.2.3'), node('node_modules/h', 'h', '1.0.0'), node('node_modules/o', 'o', '1.0.0')],
  edges: [edge('node_modules/w', 'node_modules/w/node_modules/a', '^1.2.0'), edge('node_modules/h', 'node_modules/a', '^1.2.0'), edge('node_modules/o', 'node_modules/a', '^1.2.0')],
}
const restate = changes => ({ ...before, edges: before.edges.map(e => (changes[e.from] ? { ...e, ...changes[e.from] } : e)) })

test('an override restating only the selected consumer edge matches', () => {
  assert.equal(overrideScopeMatches(before, restate({ 'node_modules/w': { effectiveSpec: '1.2.5', valid: false } }), item, choice), true)
})

test('an override may also restate a descendant edge that already resolves to a satisfying installation', () => {
  const probe = restate({ 'node_modules/w': { effectiveSpec: '1.2.5', valid: false }, 'node_modules/h': { effectiveSpec: '1.2.5' } })
  assert.equal(overrideScopeMatches(before, probe, item, choice), true)
})

test('an override that would move another consumer does not match', () => {
  const invalid = restate({ 'node_modules/w': { effectiveSpec: '1.2.5', valid: false }, 'node_modules/h': { effectiveSpec: '1.2.4', valid: false } })
  assert.equal(overrideScopeMatches(before, invalid, item, choice), false)
  const moved = restate({ 'node_modules/w': { effectiveSpec: '1.2.5', valid: false }, 'node_modules/h': { effectiveSpec: '1.2.5', to: 'node_modules/h/node_modules/a' } })
  assert.equal(overrideScopeMatches(before, moved, item, choice), false)
})

test('an override that misses a selected consumer edge does not match', () => {
  assert.equal(overrideScopeMatches(before, restate({ 'node_modules/h': { effectiveSpec: '1.2.5' } }), item, choice), false)
  assert.equal(overrideScopeMatches(before, before, item, choice), false)
})

test('a selected consumer left on an invalid nested copy that only it reaches is reported as shadowing', () => {
  const after = restate({ 'node_modules/w': { effectiveSpec: '1.2.5', valid: false } })
  assert.deepEqual(shadowingCopies(after, choice), ['node_modules/w/node_modules/a'])
})

test('a copy is not shadowing when the selected consumer resolved or another consumer still reaches it', () => {
  assert.deepEqual(shadowingCopies(restate({ 'node_modules/w': { effectiveSpec: '1.2.5', to: 'node_modules/a' } }), choice), [])
  const shared = restate({ 'node_modules/w': { effectiveSpec: '1.2.5', valid: false }, 'node_modules/o': { to: 'node_modules/w/node_modules/a' } })
  assert.deepEqual(shadowingCopies(shared, choice), [])
})
