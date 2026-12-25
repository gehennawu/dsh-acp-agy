import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeConfig } from '../host/config.js'
import { createSettings } from '../host/settings.js'
import { AgentProcessGate } from '../host/process-gate.js'

const key = '{"methodId":"gemini-api-key"}\n'
test('only a committed transition from relay to default retires the key method', async () => {
  let row = { mode: 'real', real: { enabled: true, command: '/opt/agy', anyRouter: true } }
  let reject = true
  let calls = 0
  const settings = createSettings({ config: normalizeConfig(row), entry: {}, platform: 'linux',
    chat: { withSettingsEdit: fn => fn() },
    getEditor: () => ({ edit(_, change) { if (reject) throw Error('write failed'); row = change(row) } }),
    retireKeyMethod: real => { assert.equal(real.anyRouter, false); calls++ },
  })
  const input = { ...settings.read().value, anyRouter: false }
  assert.equal((await settings.save(input)).ok, false)
  assert.equal(calls, 0)
  reject = false
  assert.equal((await settings.save(input)).ok, true)
  assert.equal(calls, 1)
  await settings.save({ ...input, idleTimeoutMs: 0 })
  assert.equal(calls, 1)
})

test('direct and gateway transitions retire only the previous method, never Google', async () => {
  const profiles = ['direct', 'gw', 'gw2'].map(id => ({ id, name: id, baseUrl: 'https://example.org',
    apiKey: 'fixture-key', model: 'fixture-main', gateway: id !== 'direct' }))
  let row = { mode: 'real', real: { enabled: true, command: '/opt/agy' } }
  const calls = []
  const settings = createSettings({ config: normalizeConfig(row), entry: {}, platform: 'linux',
    chat: { withSettingsEdit: fn => fn() }, getEditor: () => ({ edit(_, change) { row = change(row) } }),
    retireKeyMethod: (_, { methodId }) => calls.push(methodId),
  })
  for (const activeId of ['direct', 'gw', 'gw2', 'direct', 'gw', null]) {
    const result = await settings.save({ ...settings.read().value,
      customApi: { profiles, enabled: activeId !== null, activeId: activeId ?? 'gw' } })
    assert.equal(result.ok, true)
  }
  assert.deepEqual(calls, ['gemini-api-key', 'gateway', 'gemini-api-key', 'gateway'])
})

test('retire only a complete, regular, single-method marker under an idle process lease', async t => {
  const { retireKeyMethod } = await import('../host/acp-auth-state.js')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-switch-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cache = join(home, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(cache, { recursive: true })
  const path = join(cache, 'acp-auth-state.json')
  const gate = new AgentProcessGate()
  const run = (env = {}, lease = gate) => retireKeyMethod({ env, args: ['acp'] }, { home, env: {}, gate: lease })
  for (const text of ['{}', '{', '{"methodId":"oauth-personal"}', '{"methodId":"agent-platform"}',
    '{"other":1,"methodId":"gemini-api-key"}', '{"methodId":"other","methodId":"gemini-api-key"}', key.padEnd(4097)]) {
    writeFileSync(path, text)
    run()
    assert.equal(readFileSync(path, 'utf8'), text)
  }
  writeFileSync(path, key)
  run({}, new AgentProcessGate(() => 'unavailable'))
  run({}, new AgentProcessGate(() => 'busy'))
  run({ AGY_ADC_AUTH: 'true' })
  run({ GEMINI_HOME: home })
  run({ GEMINI_API_KEY: 'fixture' })
  assert.equal(readFileSync(path, 'utf8'), key)
  const customApi = { enabled: true, activeId: 'a', profiles: [{ id: 'a', gateway: false }] }
  const real = { env: {}, args: ['acp'], customApi }
  assert.equal(retireKeyMethod(real, { home, env: {}, gate }), undefined)
  customApi.profiles[0].gateway = true
  const backup = retireKeyMethod(real, { home, env: {}, gate })
  assert.equal(existsSync(path), false)
  assert.equal(readFileSync(backup, 'utf8'), key)
  assert.equal(gate.held, false)
  const gateway = '{"methodId":"gateway"}'
  writeFileSync(path, gateway)
  run()
  assert.equal(readFileSync(path, 'utf8'), gateway)
  const gatewayBackup = retireKeyMethod({ env: {}, args: ['acp'] }, { home, env: {}, gate, methodId: 'gateway' })
  assert.equal(readFileSync(gatewayBackup, 'utf8'), gateway)
  assert.equal(existsSync(path), false)
  if (process.platform !== 'win32') {
    symlinkSync(backup, path)
    run()
    assert.equal(readFileSync(path, 'utf8'), key)
    rmSync(path)

    // Ancestor symlink on HOME is allowed while symlinks inside .gemini remain rejected.
    const aliasParent = realpathSync(mkdtempSync(join(tmpdir(), 'agy-home-alias-')))
    t.after(() => rmSync(aliasParent, { recursive: true, force: true }))
    const homeAlias = join(aliasParent, 'home-link')
    symlinkSync(home, homeAlias)
    writeFileSync(path, key)
    const aliasBackup = retireKeyMethod({ env: {}, args: ['acp'] }, { home: homeAlias, env: {}, gate })
    assert.equal(existsSync(path), false)
    assert.equal(readFileSync(aliasBackup, 'utf8'), key)
  }

  // Gateway env overrides also skip marker retirement.
  writeFileSync(path, key)
  run({ AGY_LLM_GATEWAY_API_KEY: 'fixture' })
  run({ AGY_ACP_ENABLE_GATEWAY_AUTH: 'true' })
  assert.equal(readFileSync(path, 'utf8'), key)
})

test('retires previous key marker when switching to offline or changing CLI path in the same save', async () => {
  let row = { mode: 'real', real: { enabled: true, command: '/opt/agy', anyRouter: true } }
  const calls = []
  const settings = createSettings({
    config: normalizeConfig(row),
    entry: {},
    platform: 'linux',
    discover: ({ command }) => ({ path: command || '/opt/agy-next', source: 'manual' }),
    chat: { withSettingsEdit: fn => fn() },
    getEditor: () => ({ edit(_, change) { row = change(row) } }),
    retireKeyMethod: (_, { methodId }) => calls.push(methodId),
  })
  const toOffline = await settings.save({ ...settings.read().value, mode: 'offline' })
  assert.equal(toOffline.ok, true)
  assert.deepEqual(calls, ['gemini-api-key'])

  let row2 = { mode: 'real', real: { enabled: true, command: '/opt/agy', anyRouter: true } }
  const calls2 = []
  const settings2 = createSettings({
    config: normalizeConfig(row2),
    entry: {},
    platform: 'linux',
    discover: ({ command }) => ({ path: command || '/opt/agy-next', source: 'manual' }),
    chat: { withSettingsEdit: fn => fn() },
    getEditor: () => ({ edit(_, change) { row2 = change(row2) } }),
    retireKeyMethod: (_, { methodId }) => calls2.push(methodId),
  })
  const disableAndMoveCli = await settings2.save({ ...settings2.read().value, command: '/opt/agy-next', anyRouter: false })
  assert.equal(disableAndMoveCli.ok, true)
  assert.deepEqual(calls2, ['gemini-api-key'])
})
