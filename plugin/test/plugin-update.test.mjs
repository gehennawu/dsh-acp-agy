import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig, PLUGIN_VERSION } from '../host/config.js'
import { MultiChat } from '../host/multi-chat.js'
import { createPluginUpdate } from '../host/plugin-update.js'

const name = 'dsh-acp-agy'
const version = '99.1.0'
function fixture(t) {
  const chat = new MultiChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => chat.dispose())
  const calls = []
  const latest = { version, bundle: true, tags: ['latest'], prerelease: false }
  const bundle = { name, update: 'registry', version: PLUGIN_VERSION, installed: true, enabled: true }
  const list = { status: 'listed', installed: PLUGIN_VERSION, versions: [latest], registry: 'https://registry.example' }
  const result = { step: 'install', to: version, result: { application: 'applied' } }
  const manager = {
    listBundles: async () => [bundle],
    listVersions: async () => list,
    async updateBundle(...args) { calls.push(args); return result },
  }
  const updates = createPluginUpdate(() => manager, chat, async () => version)
  return { updates, manager, chat, bundle, list, latest, calls, result }
}

test('only a checked registry latest can update; settings and ACP lifecycle share the fence', async t => {
  const { updates, chat, calls, manager, list } = fixture(t)
  assert.equal((await updates.install(version)).value.status, 'stale')
  assert.equal((await updates.check()).value.status, 'available')
  assert.equal((await updates.install('other')).value.status, 'stale')
  await chat.withSettingsEdit(async () => assert.equal((await updates.install(version)).value.status, 'busy'))
  const original = manager.updateBundle
  manager.updateBundle = async (...args) => {
    assert.equal(chat.getProcessActive(), true)
    assert.equal((await updates.install(version)).value.status, 'busy')
    assert.equal((await chat.listSessions('.')).error.code, 'busy')
    return original(...args)
  }
  assert.equal((await updates.install(version)).value.status, 'applied')
  assert.equal(chat.getProcessActive(), false)
  assert.deepEqual(calls, [[name, version, { registry: list.registry }]])
})

test('links and Git copies compare only, even when a manager offers updateBundle', async t => {
  const { bundle, updates, calls } = fixture(t)
  for (const kind of [undefined, 'git']) {
    bundle.update = kind
    assert.equal((await updates.check()).value.status, 'manual')
    assert.equal((await updates.install(version)).value.status, 'stale')
  }
  assert.deepEqual(calls, [])
})

test('revalidate before installing; ignore next, refuse incompatible and changed targets', async t => {
  const { latest, list, updates, calls, manager } = fixture(t)
  latest.tags = ['next']
  assert.equal((await updates.check()).value.status, 'current')
  latest.tags = ['latest']
  await updates.check()
  latest.incompatible = {}
  assert.equal((await updates.install(version)).value.status, 'incompatible')
  delete latest.incompatible
  await updates.check()
  latest.version = '99.2.0'
  assert.equal((await updates.install(version)).value.status, 'stale')
  list.installed = '99.0.0'
  assert.equal((await updates.check()).value.status, 'stale')
  manager.listVersions = async () => { throw new Error('private diagnostics') }
  assert.equal((await updates.check()).value.status, 'checking-failed')
  assert.deepEqual(calls, [])
})

test('changing registry or unloading during preflight invalidates confirmation', async t => {
  const { updates, list, manager, calls } = fixture(t)
  await updates.check()
  list.registry = null
  assert.equal((await updates.install(version)).value.status, 'stale')
  await updates.check()
  manager.listVersions = async () => { updates.dispose(); return list }
  assert.equal((await updates.install(version)).value.status, 'stale')
  assert.deepEqual(calls, [])
})

test('manager result distinguishes restart, failed removal and successful rollback', async t => {
  const { result, updates } = fixture(t)
  for (const [step, application, expected] of [['install', 'restart-required', 'restart-required'], ['remove', 'applied', 'failed'], ['install', 'failed', 'restored']]) {
    result.step = step
    result.result.application = application
    if (expected === 'restored') result.restore = { application: 'applied' }
    await updates.check()
    assert.equal((await updates.install(version)).value.status, expected)
  }
})

test('unloading during updateBundle reports stale instead of failed', async t => {
  const { updates, manager } = fixture(t)
  await updates.check()
  manager.updateBundle = async () => {
    updates.dispose()
    throw new Error('reloading plugin')
  }
  assert.equal((await updates.install(version)).value.status, 'stale')
})
