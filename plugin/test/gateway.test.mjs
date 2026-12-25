import test from 'node:test'
import assert from 'node:assert/strict'
import { describeLaunch, normalizeConfig, supportsMultiSession } from '../host/config.js'
import { AntigravityChat } from '../host/chat.js'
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
      assert.equal(snapshot.sessionId, null)
    } else {
      assert.equal(snapshot.relayAuth, 'accepted')
      assert.equal(snapshot.options.find(item => item.kind === 'model')?.currentValue, profile.model)
    }
  })
}
