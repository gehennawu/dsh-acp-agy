import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeLaunch, normalizeConfig, supportsMultiSession } from '../host/config.js'
import { AcpConnection } from '../host/acp-connection.js'
import { AntigravityChat } from '../host/chat.js'
import { MultiChat } from '../host/multi-chat.js'
import { AgentProcessGate } from '../host/process-gate.js'
import { createSettings } from '../host/settings.js'
import { validateCustomApiInput } from '../host/custom-api.js'

const profile = { id: 'gw', name: 'Gateway', baseUrl: 'https://gateway.example.org/api', gateway: true,
  model: 'fixture-main', flashLite: 'org/lite', apiKey: 'fixture-only-test-key-12345' }
const api = overrides => ({ enabled: true, activeId: 'gw', profiles: [{ ...profile, ...overrides }] })
const config = overrides => normalizeConfig({ mode: 'real', real: {
  enabled: true, command: '/invalid/fixture-only', customApi: api(overrides),
  env: { GEMINI_API_KEY: 'other', AGY_LLM_GATEWAY_HEADERS: 'unused', GOOGLE_GEMINI_BASE_URL: 'https://unused.invalid' },
} })

test('gateway launch isolates endpoint, key and utility tier without touching direct API launch', () => {
  const cfg = config()
  assert.equal(supportsMultiSession(cfg, '1.6.4', 42), true)
  assert.equal(supportsMultiSession(cfg, '1.6.1', 1), true)
  assert.equal(supportsMultiSession(cfg, '1.5.27', 42), false)
  assert.equal(supportsMultiSession(cfg, '1.6.0', 1), false)
  assert.equal(supportsMultiSession(config({ model: '' }), '1.6.4', 42), false)
  const { args, env } = describeLaunch(cfg)
  assert.deepEqual(args, ['acp'])
  assert.deepEqual(describeLaunch(cfg, { multiSession: true }).args, ['acp', '--process-per-session'])
  assert.equal(env.AGY_LLM_GATEWAY_URL, profile.baseUrl)
  assert.equal(env.AGY_LLM_GATEWAY_API_KEY, profile.apiKey)
  assert.equal(env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, 'genai')
  assert.equal(env.AGY_ACP_ENABLE_GATEWAY_AUTH, 'true')
  assert.equal(env.AGY_LLM_GATEWAY_MODELS, 'fixture-main,org/lite')
  assert.equal(env.AGY_LLM_GATEWAY_TIER_FLASH_LITE, 'org/lite')
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'AGY_LLM_GATEWAY_HEADERS']) assert.equal(env[name], undefined)
  assert.equal(cfg.real.env.GEMINI_API_KEY, 'other')
  const fallback = describeLaunch(config({ flashLite: undefined })).env
  assert.equal(fallback.AGY_LLM_GATEWAY_TIER_FLASH_LITE, profile.model)
  assert.equal(fallback.AGY_LLM_GATEWAY_MODELS, profile.model)
})

test('invalid gateways cannot silently select direct API or reuse a key across destinations', () => {
  for (const patch of [{ model: '' }, { model: 'a,b' }, { flashLite: '../bad' }, { gateway: 'yes' }, { baseUrl: 'http://192.168.1.1' }]) {
    assert.equal(validateCustomApiInput(api(patch)).ok, false)
    assert.throws(() => describeLaunch(config(patch)))
  }
  for (const patch of [{ baseUrl: 'https://other.example.org' }, { gateway: false, flashLite: undefined }]) {
    assert.equal(validateCustomApiInput(api({ ...patch, apiKey: undefined }), [profile]).ok, false)
  }
})

test('gateway settings persist tier changes without sending stored secrets back', async () => {
  let row = { mode: 'real', real: { enabled: true, command: '/opt/agy' } }
  const settings = createSettings({ config: normalizeConfig(row), entry: {}, platform: 'linux',
    getEditor: () => ({ edit(_, fn) { row = fn(row) } }), chat: { withSettingsEdit: fn => fn() } })
  for (const patch of [{}, { flashLite: 'next', apiKey: undefined }]) {
    const saved = await settings.save({ ...settings.read().value, customApi: api(patch) })
    assert.equal(saved.ok, true)
    assert.equal(saved.value.customApi.profiles[0].gateway, true)
    assert.equal(saved.value.customApi.profiles[0].flashLite, patch.flashLite ?? profile.flashLite)
    assert.equal(JSON.stringify(saved).includes(profile.apiKey), false)
    assert.equal(row.real.customApi.profiles[0].apiKey, profile.apiKey)
  }
})

for (const [args, error, model] of [
  [['--require-gateway'], null],
  [['--require-key'], 'gateway-auth-unsupported'],
  [['--require-gateway', '--reject-key'], 'gateway-auth-failed'],
  [['--require-gateway', '--bad-key-result'], 'gateway-auth-failed'],
  [['--require-gateway'], 'gateway-model-unavailable', 'not-offered'],
]) {
  test(`offline gateway handshake: ${error ?? 'confirmed'} ${args.join(' ')}`, async t => {
    const fixture = normalizeConfig({ mode: 'offline', offline: { args } })
    const chat = new AntigravityChat(config({ model: model ?? profile.model }), undefined, null, null, null, null,
      new AgentProcessGate(), null, process.platform, null, () => describeLaunch(fixture))
    t.after(() => chat.dispose())
    const result = await chat.connect()
    const snapshot = chat.getSnapshot()
    assert.equal(result.ok, !error, result.error?.code)
    assert.equal(snapshot.customApi.gateway, true)
    assert.equal(JSON.stringify(snapshot).includes(profile.apiKey), false)
    if (error) {
      assert.equal(result.error.code, error)
      assert.equal(snapshot.relayAuth, 'failed')
      assert.equal(snapshot.sessionId, null)
    } else {
      assert.equal(snapshot.relayAuth, 'accepted')
      assert.equal(snapshot.options.find(item => item.kind === 'model')?.currentValue, profile.model)
    }
  })
}

test('gateway multi-slot chat shares one process and authenticates once across slots and listing', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-gateway-multi-')))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const state = join(root, 'sessions.json')
  const trace = join(root, 'trace.jsonl')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = normalizeConfig({
    mode: 'offline',
    sessionWorkingDirectory: workspace,
    offline: { args: [`--state=${state}`, `--trace=${trace}`, '--close', '--require-gateway'] },
  })
  const realCfg = normalizeConfig({
    mode: 'real',
    sessionWorkingDirectory: workspace,
    real: { enabled: true, command: '/invalid/fixture-only', customApi: api() },
  })
  const cliInfo = {
    read: () => ({ installedVersion: '1.6.4', executable: '/invalid/fixture-only', error: null }),
    ensure: async () => ({ installedVersion: '1.6.4', executable: '/invalid/fixture-only', error: null }),
    dispose: () => {},
  }
  const chat = new MultiChat(realCfg, () => [{ path: workspace, title: 'workspace' }], null, new AgentProcessGate(), {
    cliInfo,
    pid: 42,
    launchSpec: () => describeLaunch(fixture),
  })
  t.after(async () => { await chat.dispose() })

  const first = await chat.connect(workspace, { newSession: true })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(chat.getSnapshot().relayAuth, 'accepted')
  assert.equal(chat.getSnapshot().options.find(item => item.kind === 'model')?.currentValue, profile.model)

  const second = await chat.connect(workspace, { newSession: true })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(chat.getSnapshot().liveSessions.length, 2)
  assert.equal(chat.getSnapshot().relayAuth, 'accepted')
  assert.equal(chat.getSnapshot().options.find(item => item.kind === 'model')?.currentValue, profile.model)

  const listed = await chat.listSessions(workspace)
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.ok(listed.value.sessions.length >= 2)

  const events = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const starts = events.filter(event => event.type === 'process' && event.event === 'start')
  const auths = events.filter(event => event.type === 'request' && event.method === 'authenticate')
  assert.equal(starts.length, 1)
  assert.equal(auths.length, 1)
})

test('gateway resume and fork confirm configured primary model and fail closed when unavailable', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-gateway-rf-')))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const state = join(root, 'sessions.json')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const makeFixture = extra => normalizeConfig({
    mode: 'offline',
    sessionWorkingDirectory: workspace,
    offline: { args: [`--state=${state}`, '--require-gateway', '--fork', ...extra] },
  })
  const makeChat = (overrides, extra = []) => new AntigravityChat(
    normalizeConfig({
      mode: 'real',
      sessionWorkingDirectory: workspace,
      real: { enabled: true, command: '/invalid/fixture-only', customApi: api(overrides) },
    }),
    () => [{ path: workspace, title: 'workspace' }],
    null, null, null, null, new AgentProcessGate(), null, process.platform, null,
    () => describeLaunch(makeFixture(extra)),
  )

  // Resume enforces primary model on a seeded session whose saved model is Fixture A.
  const chat = makeChat({}, ['--seed=1'])
  t.after(() => chat.dispose())
  const listed = await chat.listSessions(workspace)
  assert.equal(listed.ok, true)
  const seededId = listed.value.sessions[0].id
  const resumed = await chat.resumeSession(workspace, seededId)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(chat.getSnapshot().options.find(item => item.kind === 'model')?.currentValue, profile.model)

  // Fork re-confirms primary model even if the live session switched away before forking.
  const modelOpt = chat.getSnapshot().options.find(item => item.kind === 'model')
  const switched = await chat.setOption(modelOpt.id, 'Fixture A')
  assert.equal(switched.ok, true)
  const forked = await chat.forkSession()
  assert.equal(forked.ok, true, JSON.stringify(forked))
  assert.equal(chat.getSnapshot().options.find(item => item.kind === 'model')?.currentValue, profile.model)

  // Fork fails closed if the gateway omits the configured primary model from the forked branch.
  const dropModel = list => list.flatMap(item => (Array.isArray(item.options)
    ? [{ ...item, options: dropModel(item.options) }]
    : item.value === profile.model ? [] : [item]))
  const originalRequest = AcpConnection.prototype.request
  AcpConnection.prototype.request = async function (method, params, options) {
    const res = await originalRequest.call(this, method, params, options)
    if (method === 'session/fork' && Array.isArray(res?.configOptions)) {
      return {
        ...res,
        configOptions: res.configOptions.map(opt => (opt.category === 'model'
          ? { ...opt, currentValue: 'Fixture A', options: dropModel(opt.options) }
          : opt)),
      }
    }
    return res
  }
  try {
    const badFork = await chat.forkSession()
    assert.equal(badFork.ok, false)
    assert.equal(badFork.error.code, 'gateway-model-unavailable')
    assert.equal(chat.getSnapshot().sessionId, null)
    assert.equal(chat.getSnapshot().relayAuth, 'failed')
  } finally {
    AcpConnection.prototype.request = originalRequest
  }

  // Resume rejects when the configured primary model is not offered by the gateway.
  const badResumeChat = makeChat({ model: 'not-offered' })
  t.after(() => badResumeChat.dispose())
  const badResume = await badResumeChat.resumeSession(workspace, seededId)
  assert.equal(badResume.ok, false)
  assert.equal(badResume.error.code, 'gateway-model-unavailable')
  assert.equal(badResumeChat.getSnapshot().sessionId, null)
})
