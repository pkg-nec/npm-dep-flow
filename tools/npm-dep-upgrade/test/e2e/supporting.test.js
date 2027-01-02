import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createProject } from './helpers/project.js'
import { supporting, direct, ago } from './fixtures/catalog.js'
import { plan, runUpgrade, assertSuccess, assertResolved } from './helpers/runner.js'

test('within-range upgrades resolve supporting releases under the default seven-day cutoff', async (t) => {
  const scenario = supporting()
  const helpers = scenario.packages['e2e-helper']
  helpers['3.0.3'] = { ...helpers['3.0.2'], manifest: { ...helpers['3.0.2'].manifest, version: '3.0.3' }, releasedAt: ago(1), seed: false }
  const f = await createProject(scenario, {}, t)
  delete f.env.npm_config_min_release_age
  await writeFile(path.join(f.root, '.npmrc'), `registry=${f.registry.url}\n`)
  const [row] = await plan(f)
  const output = await assertSuccess(f, await runUpgrade(f, [row.id, '--format', 'json']), '6.0.12')
  assert.ok(output.actions[0].supportingChanges.some(change => change.package === 'e2e-helper' && change.newVersion === '3.0.2'))
})

for (const multiple of [false, true]) test(`${multiple ? 'S02' : 'S01'} supporting helper major update`, async (t) => {
  const f = await createProject(supporting(multiple), {}, t), rows = await plan(f), row = rows.find(r => r.package === 'e2e-target' && r.resolution !== 'none')
  const output = await assertSuccess(f, await runUpgrade(f, [row.id, '--format', 'json']), undefined, { reproduce: true })
  assert.ok(output.actions[0].supportingChanges.some(c => c.package === 'e2e-helper' && c.newVersion === '3.0.2'))
  if (multiple) {
    await assertResolved(f, 'node_modules/e2e-parent-b', 'e2e-target', '6.0.9')
    await assertResolved(f, '', 'e2e-unrelated', '1.0.0')
  }
})
for (const variant of ['R01', 'R03 missing', 'R03 invalid', 'R04 A', 'R04 C']) test(`${variant} newest verifiable safe release`, async (t) => {
  const s = direct()
  let expected = '6.0.12'
  if (variant.startsWith('R03')) {
    s.packages['e2e-target']['6.0.12'].releasedAt = variant.endsWith('missing') ? undefined : 'invalid'
    expected = '6.0.10'
  }
  if (variant === 'R04 C') {
    s.advisories.push({ name: 'e2e-target', range: '>=6.0.10 <=6.0.12', id: 10002 })
    s.packages['e2e-target']['6.0.13'].releasedAt = ago(20)
    expected = '6.0.13'
  }
  const f = await createProject(s, {}, t), [row] = await plan(f)
  await assertSuccess(f, await runUpgrade(f, [row.id, '--format', 'json']), expected)
})

test('reports supporting dependency removals in the action result', async (t) => {
  const scenario = supporting()
  for (const version of ['6.0.10', '6.0.12']) delete scenario.packages['e2e-target'][version].manifest.dependencies
  const f = await createProject(scenario, {}, t), [row] = await plan(f)
  const result = await runUpgrade(f, [row.id, '--format', 'json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).actions[0].supportingChanges, [{ package: 'e2e-helper', oldLocation: 'node_modules/e2e-helper', newLocation: null, oldVersion: '2.0.5', newVersion: null }])
})
