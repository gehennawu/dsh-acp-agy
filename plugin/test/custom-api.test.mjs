import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { AntigravityChat } from '../host/chat.js'
import { describeLaunch, normalizeConfig, supportsMultiSession } from '../host/config.js'
import {
  getCustomApiSnapshotMeta,
  hasCustomApiEnabled,
  isLocalOrPrivateHost,
  maskApiKey,
  MAX_CUSTOM_API_PROFILES,
  validateCustomApiBaseUrl,
  validateCustomApiInput,
} from '../host/custom-api.js'
import { MultiChat } from '../host/multi-chat.js'
import { AgentProcessGate } from '../host/process-gate.js'
import { redact } from '../host/redact.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'
import { createSettings } from '../host/settings.js'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

async function serveRoutes(routes) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const handler = routes.get(path)
    if (handler === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}${ROUTE_BASE}`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

test('base URL validator allows https and localhost/private http while blocking public http and unsafe URLs', () => {
  const allowed = [
    ['https://anyrouter.top/', 'https://anyrouter.top'],
    ['https://api.example.com/gemini///', 'https://api.example.com/gemini'],
    ['https://proxy.example.com:8443/v1beta', 'https://proxy.example.com:8443/v1beta'],
    ['http://localhost:8080/', 'http://localhost:8080'],
    ['http://api.localhost:3000/gemini/', 'http://api.localhost:3000/gemini'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://127.1.2.3:9000/', 'http://127.1.2.3:9000'],
    ['http://[::1]:8080/', 'http://[::1]:8080'],
    ['http://10.0.0.5:3000', 'http://10.0.0.5:3000'],
    ['http://172.16.0.1:3000', 'http://172.16.0.1:3000'],
    ['http://172.31.255.254:3000', 'http://172.31.255.254:3000'],
    ['http://192.168.1.20:8080/v1', 'http://192.168.1.20:8080/v1'],
    ['http://100.64.0.1:3000', 'http://100.64.0.1:3000'],
    ['http://100.127.255.1:3000', 'http://100.127.255.1:3000'],
    ['http://[fd00::1]:8080', 'http://[fd00::1]:8080'],
    ['http://[fc12::34]:8080', 'http://[fc12::34]:8080'],
    ['http://[::ffff:127.0.0.1]:8080', 'http://[::ffff:7f00:1]:8080'],
    ['http://[::ffff:192.168.1.2]:8080', 'http://[::ffff:c0a8:102]:8080'],
    ['http://new-api:3000/', 'http://new-api:3000'],
    ['http://host.docker.internal:8080', 'http://host.docker.internal:8080'],
    ['http://relay.local:8080', 'http://relay.local:8080'],
    ['http://gateway.lan:8080', 'http://gateway.lan:8080'],
    ['http://proxy.home.arpa:8080', 'http://proxy.home.arpa:8080'],
  ]
  for (const [input, expected] of allowed) {
    const result = validateCustomApiBaseUrl(input)
    assert.deepEqual(result, { ok: true, value: expected }, input)
  }

  const insecure = [
    'http://anyrouter.top',
    'http://api.example.com/v1',
    'http://8.8.8.8:8080',
    'http://172.32.0.1:8080',
    'http://100.128.0.1:8080',
    'http://169.254.169.254/latest',
    'http://0.0.0.0:3000',
    'http://[fe80::1]:8080',
    'http://[::]:8080',
    'http://[2001:4860:4860::8888]',
  ]
  for (const input of insecure) {
    const result = validateCustomApiBaseUrl(input)
    assert.equal(result.ok, false, input)
    assert.equal(result.code, 'custom-api-url-insecure', input)
  }

  const invalid = [
    '',
    '   ',
    'not-a-url',
    'ftp://example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@example.com',
    'https://example.com?key=secret',
    'https://example.com#frag',
    'https://example.com\n',
  ]
  for (const input of invalid) {
    const result = validateCustomApiBaseUrl(input)
    assert.equal(result.ok, false, input)
    assert.equal(result.code, 'custom-api-url-invalid', input)
  }
  assert.equal(isLocalOrPrivateHost('169.254.169.254'), false)
  assert.equal(isLocalOrPrivateHost('localhost.'), true)
})

test('settings support multi-profile CRUD, switching, key preservation/rotation, and profile persistence on Linux and Windows', async () => {
  for (const platform of ['linux', 'win32']) {
    const command = platform === 'win32' ? 'C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe' : '/opt/agy'
    let row = { mode: 'real', real: { command, enabled: true, args: ['acp'] } }
    let retirements = 0
    const settings = createSettings({
      retireKeyMethod: () => { retirements++ },
      config: normalizeConfig(row),
      entry: {},
      platform,
      discover: ({ command: typed }) => ({ platform, path: typed || command, source: 'configured' }),
      getEditor: () => ({ edit: (_, change) => { row = change(row) } }),
      chat: { withSettingsEdit: fn => fn() },
    })

    const base = settings.read().value
    assert.equal(base.customApi, undefined)

    // Add two profiles and activate the first one.
    const key1 = 'sk-alpha-secret-1111'
    const key2 = 'sk-beta-secret-2222'
    const firstSave = await settings.save({
      ...base,
      customApi: {
        enabled: true,
        activeId: 'p1',
        profiles: [
          { id: 'p1', name: 'AnyRouter', baseUrl: 'https://anyrouter.top/', apiKey: key1, model: 'gemini-4-neon' },
          { id: 'p2', name: 'Local Relay', baseUrl: 'http://192.168.1.50:3000/gemini/', apiKey: key2 },
        ],
      },
    })
    assert.equal(firstSave.ok, true, JSON.stringify(firstSave))
    assert.equal(row.real.customApi.profiles[0].apiKey, key1, 'key stored directly in DSH profile config')
    assert.equal(row.real.customApi.profiles[0].baseUrl, 'https://anyrouter.top')
    assert.equal(row.real.customApi.profiles[0].model, 'gemini-4-neon')
    assert.equal(row.real.customApi.profiles[1].baseUrl, 'http://192.168.1.50:3000/gemini')
    assert.equal(row.real.customApi.profiles[1].model, undefined)

    // GET /settings projection must never echo plaintext keys.
    const serializedRead = JSON.stringify([firstSave.value, settings.read().value])
    assert.equal(serializedRead.includes(key1), false)
    assert.equal(serializedRead.includes(key2), false)
    assert.equal(firstSave.value.customApi.profiles[0].hasApiKey, true)
    assert.equal(firstSave.value.customApi.profiles[0].apiKeyPreview, maskApiKey(key1))
    assert.equal(firstSave.value.customApi.profiles[0].model, 'gemini-4-neon')
    assert.equal(firstSave.value.customApi.profiles[1].model, null)

    // Launch uses active profile p1 in single-session Gemini key mode and strips
    // conflicting inherited gateway, ADC, Vertex, and differently-cased key vars.
    let cfg = normalizeConfig({
      ...row,
      real: {
        ...row.real,
        env: {
          AGY_LLM_GATEWAY_URL: 'https://stale-gateway.example',
          AGY_LLM_GATEWAY_API_KEY: 'stale-gw-key',
          AGY_ACP_ENABLE_GATEWAY_AUTH: 'true',
          AGY_ADC_AUTH: 'true',
          GOOGLE_API_KEY: 'stale-google-key',
          GOOGLE_GENAI_USE_VERTEXAI: 'true',
          gemini_api_key: 'lowercase-stale-key',
          google_gemini_base_url: 'https://lowercase-stale.example',
        },
      },
    })
    assert.equal(supportsMultiSession(cfg, '1.6.4'), false)
    let launch = describeLaunch(cfg)
    assert.deepEqual(launch.args, ['--settings', '{"modelProvider":"gemini"}', 'acp'])
    assert.equal(launch.env.GEMINI_API_KEY, key1)
    assert.equal(launch.env.GOOGLE_GEMINI_BASE_URL, 'https://anyrouter.top')
    for (const stale of [
      'AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY', 'AGY_ACP_ENABLE_GATEWAY_AUTH',
      'AGY_ADC_AUTH', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI',
      'gemini_api_key', 'google_gemini_base_url',
    ]) {
      assert.equal(launch.env[stale], undefined)
    }

    // Changing a direct profile's baseUrl without entering a new key must fail closed.
    const urlChangedWithoutKey = await settings.save({
      ...base,
      customApi: {
        enabled: true,
        activeId: 'p1',
        profiles: [
          { id: 'p1', name: 'AnyRouter', baseUrl: 'https://other-provider.example.com', apiKey: '' },
          { id: 'p2', name: 'Local Relay', baseUrl: 'http://192.168.1.50:3000/gemini' },
        ],
      },
    })
    assert.equal(urlChangedWithoutKey.ok, false)
    assert.equal(urlChangedWithoutKey.error.code, 'custom-api-key-missing')

    // Edit profile p2 name + switch activeId to p2 while omitting apiKey -> keeps stored keys!
    const secondSave = await settings.save({
      ...base,
      customApi: {
        enabled: true,
        activeId: 'p2',
        profiles: [
          { id: 'p1', name: 'AnyRouter', baseUrl: 'https://anyrouter.top' },
          { id: 'p2', name: 'LAN New-API', baseUrl: 'http://192.168.1.50:3000/gemini', apiKey: '' },
        ],
      },
    })
    assert.equal(secondSave.ok, true)
    assert.equal(row.real.customApi.profiles[0].apiKey, key1)
    assert.equal(row.real.customApi.profiles[1].apiKey, key2)
    cfg = normalizeConfig(row)
    launch = describeLaunch(cfg)
    assert.equal(launch.env.GEMINI_API_KEY, key2)
    assert.equal(launch.env.GOOGLE_GEMINI_BASE_URL, 'http://192.168.1.50:3000/gemini')

    // Rotate key on p2.
    const key2Rotated = 'sk-beta-rotated-9999'
    const rotated = await settings.save({
      ...base,
      customApi: {
        enabled: true,
        activeId: 'p2',
        profiles: [
          { id: 'p1', name: 'AnyRouter', baseUrl: 'https://anyrouter.top' },
          { id: 'p2', name: 'LAN New-API', baseUrl: 'http://192.168.1.50:3000/gemini', apiKey: key2Rotated },
        ],
      },
    })
    assert.equal(rotated.ok, true)
    assert.equal(row.real.customApi.profiles[1].apiKey, key2Rotated)
    assert.equal(rotated.value.customApi.profiles[1].apiKeyPreview, maskApiKey(key2Rotated))

    assert.equal(retirements, 0)
    // Disable customApi while keeping profiles saved -> reverts to multi-session default launch.
    const disabled = await settings.save({
      ...base,
      customApi: {
        enabled: false,
        activeId: 'p2',
        profiles: [
          { id: 'p1', name: 'AnyRouter', baseUrl: 'https://anyrouter.top' },
          { id: 'p2', name: 'LAN New-API', baseUrl: 'http://192.168.1.50:3000/gemini' },
        ],
      },
    })
    assert.equal(disabled.ok, true)
    assert.equal(retirements, 1)
    assert.equal(disabled.value.customApi.enabled, false)
    assert.equal(disabled.value.customApi.profiles.length, 2)
    cfg = normalizeConfig(row)
    assert.equal(supportsMultiSession(cfg, '1.6.4'), true)
    launch = describeLaunch(cfg)
    assert.deepEqual(launch.args, ['acp', '--process-per-session'])
    assert.equal(launch.env.GEMINI_API_KEY === process.env.GEMINI_API_KEY, true)
    assert.equal(launch.env.GOOGLE_GEMINI_BASE_URL === process.env.GOOGLE_GEMINI_BASE_URL, true)
    assert.equal(launch.env.GEMINI_API_KEY === key1 || launch.env.GEMINI_API_KEY === key2, false)

    // Delete all profiles -> cleans up row.real.customApi.
    const cleared = await settings.save({
      ...base,
      customApi: { enabled: false, activeId: null, profiles: [] },
    })
    assert.equal(cleared.ok, true)
    assert.equal(cleared.value.customApi, undefined)
    assert.equal(row.real.customApi, undefined)
  }
})

test('saving customApi supersedes legacy anyRouter and validates error cases', async () => {
  let row = { mode: 'real', real: { command: '/opt/agy', enabled: true, anyRouter: true } }
  const settings = createSettings({
    config: normalizeConfig(row),
    entry: {},
    platform: 'linux',
    readRelayKey: () => null,
    getEditor: () => ({ edit: (_, change) => { row = change(row) } }),
    chat: { withSettingsEdit: fn => fn() },
  })
  assert.equal(settings.read().value.anyRouter, true)

  const form = { mode: 'real', command: '/opt/agy', idleTimeoutMs: 1800000, maxAttachmentBytes: 262144 }
  assert.equal((await settings.save({ ...form, customApi: { enabled: true, activeId: null, profiles: [] } })).error.code, 'custom-api-profile-required')
  assert.equal((await settings.save({
    ...form,
    customApi: { enabled: false, activeId: null, profiles: [{ id: 'p1', name: 'NoKey', baseUrl: 'https://api.example.com' }] },
  })).error.code, 'custom-api-key-missing')
  assert.equal((await settings.save({
    ...form,
    customApi: { enabled: false, activeId: null, profiles: [{ id: 'p1', name: 'BadUrl', baseUrl: 'http://example.com', apiKey: 'sk-123456789' }] },
  })).error.code, 'custom-api-url-insecure')
  assert.equal((await settings.save({
    ...form,
    customApi: { enabled: false, activeId: null, profiles: [{ id: 'p1', name: 'BadKey', baseUrl: 'https://example.com', apiKey: 'sk bad key' }] },
  })).error.code, 'custom-api-key-invalid')
  assert.equal((await settings.save({
    ...form,
    customApi: { enabled: false, activeId: null, profiles: [{ id: 'p1', name: 'BadModel', baseUrl: 'https://example.com', apiKey: 'sk-123456789', model: 'bad\nmodel' }] },
  })).error.code, 'custom-api-model-invalid')

  const tooMany = Array.from({ length: MAX_CUSTOM_API_PROFILES + 1 }, (_, i) => ({
    id: `p${i}`, name: `P${i}`, baseUrl: 'https://example.com', apiKey: 'sk-123456789',
  }))
  assert.equal(validateCustomApiInput({ enabled: false, activeId: null, profiles: tooMany }).error.code, 'custom-api-too-many')

  // Saving customApi clears legacy anyRouter even if legacy key file is absent.
  const coexistence = normalizeConfig({
    mode: 'real',
    real: {
      enabled: true,
      command: '/opt/agy',
      anyRouter: true,
      customApi: {
        enabled: false,
        activeId: 'p1',
        profiles: [{ id: 'p1', name: 'Saved', baseUrl: 'https://api.example.com', apiKey: 'sk-123456789' }],
      },
    },
  })
  assert.equal(coexistence.real.anyRouter, false)
  assert.equal(hasCustomApiEnabled(coexistence), false)
  assert.equal(getCustomApiSnapshotMeta(coexistence), null)
  const migrated = await settings.save({
    ...form,
    customApi: {
      enabled: true,
      activeId: 'p1',
      profiles: [{ id: 'p1', name: 'AnyRouter', baseUrl: 'https://anyrouter.top', apiKey: 'sk-migrated-1234' }],
    },
  })
  assert.equal(migrated.ok, true)
  assert.equal(row.real.anyRouter, undefined)
  assert.equal(migrated.value.anyRouter, undefined)
  assert.equal(migrated.value.customApi.enabled, true)
})

test('malformed hand-edited customApi fails closed on launch instead of falling back to Google OAuth', () => {
  const missingActive = normalizeConfig({
    mode: 'real',
    real: { enabled: true, command: '/opt/agy', customApi: { enabled: true, activeId: 'missing', profiles: [] } },
  })
  assert.throws(() => describeLaunch(missingActive), { code: 'custom-api-profile-missing' })

  const missingKey = normalizeConfig({
    mode: 'real',
    real: {
      enabled: true,
      command: '/opt/agy',
      customApi: { enabled: true, activeId: 'p1', profiles: [{ id: 'p1', name: 'Broken', baseUrl: 'https://api.example.com', apiKey: '' }] },
    },
  })
  assert.throws(() => describeLaunch(missingKey), { code: 'custom-api-key-missing' })

  const insecureUrl = normalizeConfig({
    mode: 'real',
    real: {
      enabled: true,
      command: '/opt/agy',
      customApi: { enabled: true, activeId: 'p1', profiles: [{ id: 'p1', name: 'Broken', baseUrl: 'http://public.example.com', apiKey: 'sk-123456789' }] },
    },
  })
  assert.throws(() => describeLaunch(insecureUrl), { code: 'custom-api-url-insecure' })
})

test('default ACP sign-in errors distinguish session authentication from terminal login in both locales', () => {
  const messages = [...CLIENT_SOURCE.matchAll(/'error\.auth-required': '([^']+)'/g)].map(match => match[1])
  assert.equal(messages.length, 2)
  for (const message of messages) {
    assert.match(message, /ACP/)
    assert.match(message, /agy login --status/)
    assert.doesNotMatch(message, /agy logout/)
  }
})

test('customApi profile runs explicit ACP gemini-api-key auth, applies advertised default model, and exposes only safe metadata', async t => {
  const secretKey = 'sk-private-custom-api-key-987654'
  const fixture = normalizeConfig({ mode: 'offline', offline: { args: ['--require-key'] } })
  const config = normalizeConfig({
    mode: 'real',
    real: {
      enabled: true,
      command: '/invalid/fixture-only',
      customApi: {
        enabled: true,
        activeId: 'relay-1',
        profiles: [{ id: 'relay-1', name: 'My Relay', baseUrl: 'https://relay.example.com/v1', apiKey: secretKey, model: 'fixture b' }],
      },
    },
  })
  const chat = new AntigravityChat(config, undefined, null, null, null, null, new AgentProcessGate(), null, process.platform, null,
    () => describeLaunch(fixture))
  t.after(() => chat.dispose())
  const result = await chat.connect()
  assert.equal(result.ok, true, JSON.stringify(result))
  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.relayAuth, 'accepted')
  assert.equal(snapshot.options.find(item => item.kind === 'model')?.currentValue, 'Fixture B')
  assert.deepEqual(snapshot.customApi, {
    id: 'relay-1',
    name: 'My Relay',
    baseUrl: 'https://relay.example.com/v1',
    host: 'relay.example.com',
    model: 'fixture b',
    legacy: false,
  })
  assert.equal(JSON.stringify(snapshot).includes(secretKey), false)
  assert.equal(redact(`apiKey=${secretKey}`).includes(secretKey), false)
  assert.equal(redact(`api_key: ${secretKey}`).includes(secretKey), false)
})

test('customApi default model that is not advertised by ACP leaves agent default intact', async t => {
  const fixture = normalizeConfig({ mode: 'offline', offline: { args: ['--require-key'] } })
  const config = normalizeConfig({
    mode: 'real',
    real: {
      enabled: true,
      command: '/invalid/fixture-only',
      customApi: {
        enabled: true,
        activeId: 'relay-1',
        profiles: [{ id: 'relay-1', name: 'My Relay', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-private-key-1234', model: 'unlisted-model' }],
      },
    },
  })
  const chat = new AntigravityChat(config, undefined, null, null, null, null, new AgentProcessGate(), null, process.platform, null,
    () => describeLaunch(fixture))
  t.after(() => chat.dispose())
  const result = await chat.connect()
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(chat.getSnapshot().options.find(item => item.kind === 'model')?.currentValue, 'Fixture A')
})

test('HTTP /settings endpoint round-trips multi-profile custom API settings', async t => {
  let raw = { mode: 'real', real: { enabled: true, command: '/test/agy', args: ['acp'] } }
  const config = normalizeConfig(raw)
  const chat = new MultiChat(config)
  const routes = new Map()
  const settings = createSettings({
    config,
    chat,
    entry: {},
    platform: 'linux',
    discover: ({ command }) => ({ platform: 'linux', path: command || '/test/agy', source: 'configured' }),
    getEditor: () => ({ edit: (_, change) => { raw = change(raw) } }),
  })
  const dispose = registerChatRoutes({
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } },
  }, chat, config, settings)
  const server = await serveRoutes(routes)
  t.after(async () => { dispose(); await chat.dispose(); await server.close() })

  const key = 'sk-http-route-secret-12345'
  const saved = await fetch(`${server.base}/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'real',
      command: '/test/agy',
      idleTimeoutMs: 1800000,
      maxAttachmentBytes: 262144,
      customApi: {
        enabled: true,
        activeId: 'local-1',
        profiles: [{ id: 'local-1', name: 'Local', baseUrl: 'http://127.0.0.1:8080/', apiKey: key }],
      },
    }),
  }).then(r => r.json())
  assert.equal(saved.ok, true)
  assert.equal(saved.value.customApi.profiles[0].baseUrl, 'http://127.0.0.1:8080')
  assert.equal(saved.value.customApi.profiles[0].hasApiKey, true)
  assert.equal(JSON.stringify(saved).includes(key), false)

  const reread = await fetch(`${server.base}/settings`).then(r => r.json())
  assert.equal(reread.ok, true)
  assert.deepEqual(reread.value, saved.value)
})

test('client-side custom API helpers match Host validation, dirty tracking, and restart reconciliation', () => {
  const start = CLIENT_SOURCE.indexOf('const MAX_CUSTOM_API_PROFILES = 20')
  const end = CLIENT_SOURCE.indexOf('function PluginUpdateSection(', start)
  assert.ok(start >= 0 && end > start)
  const helpers = runInNewContext(
    `${CLIENT_SOURCE.slice(start, end)}\n;({ validateCustomApiUrlClient, commitProfileEditorToCustomApi, normalizeSettingsView, settingsDraft, settingsDraftIsDirty, settingsMatchAttempt })`,
    { URL },
  )
  assert.equal(helpers.validateCustomApiUrlClient('https://anyrouter.top/').value, 'https://anyrouter.top')
  assert.equal(helpers.validateCustomApiUrlClient('http://127.0.0.1:8080/').value, 'http://127.0.0.1:8080')
  assert.equal(helpers.validateCustomApiUrlClient('http://192.168.1.2:3000').value, 'http://192.168.1.2:3000')
  assert.equal(helpers.validateCustomApiUrlClient('http://example.com').code, 'custom-api-url-insecure')
  assert.equal(helpers.validateCustomApiUrlClient('http://169.254.169.254').code, 'custom-api-url-insecure')

  const view = helpers.normalizeSettingsView({
    mode: 'real',
    command: '/opt/agy',
    idleTimeoutMs: 1800000,
    maxAttachmentBytes: 262144,
    platform: 'linux',
    writable: true,
    customApi: {
      enabled: true,
      activeId: 'p1',
      profiles: [{ id: 'p1', name: 'Primary', baseUrl: 'https://api.example.com', hasApiKey: true, apiKeyPreview: 'sk-1…8901' }],
    },
  })
  const draft = helpers.settingsDraft(view)
  assert.equal(helpers.settingsDraftIsDirty(view, draft), false)

  const committed = helpers.commitProfileEditorToCustomApi(draft.customApi, {
    id: 'p2', name: 'Local', baseUrl: 'http://localhost:8080/', model: 'gemini-4-carbon', apiKey: 'sk-local-key-1234', hasApiKey: false, apiKeyPreview: null,
  })
  assert.equal(committed.ok, true)
  assert.equal(committed.value.profiles[1].model, 'gemini-4-carbon')
  assert.equal(helpers.settingsDraftIsDirty(view, { ...draft, customApi: committed.value }), true)

  const sent = {
    mode: 'real',
    command: '/opt/agy',
    idleTimeoutMs: 1800000,
    maxAttachmentBytes: 262144,
    customApi: {
      enabled: true,
      activeId: 'p1',
      profiles: [
        { id: 'p1', name: 'Primary', baseUrl: 'https://api.example.com' },
        { id: 'p2', name: 'Local', baseUrl: 'http://localhost:8080', model: 'gemini-4-carbon', apiKey: 'sk-local-key-1234' },
      ],
    },
  }
  const updatedView = helpers.normalizeSettingsView({
    mode: 'real',
    command: '/opt/agy',
    idleTimeoutMs: 1800000,
    maxAttachmentBytes: 262144,
    platform: 'linux',
    writable: true,
    customApi: {
      enabled: true,
      activeId: 'p1',
      profiles: [
        { id: 'p1', name: 'Primary', baseUrl: 'https://api.example.com', model: null, hasApiKey: true, apiKeyPreview: 'sk-1…8901' },
        { id: 'p2', name: 'Local', baseUrl: 'http://localhost:8080', model: 'gemini-4-carbon', hasApiKey: true, apiKeyPreview: 'sk-l…1234' },
      ],
    },
  })
  assert.equal(helpers.settingsMatchAttempt(updatedView, sent), true)
  assert.equal(helpers.settingsMatchAttempt(view, sent), false)
  const legacyView = helpers.normalizeSettingsView({
    mode: 'real', command: '/opt/agy', idleTimeoutMs: 600000, maxAttachmentBytes: 262144, platform: 'linux', writable: true, anyRouter: true,
  })
  const legacySent = { mode: 'real', command: '/opt/agy', anyRouter: true, idleTimeoutMs: 600000, maxAttachmentBytes: 262144 }
  assert.equal(helpers.settingsMatchAttempt(legacyView, legacySent), true)
  assert.equal(helpers.settingsMatchAttempt({ ...legacyView, anyRouter: false }, legacySent), false)

  const editor = { ...draft.customApi.profiles[0], gateway: true, originalGateway: false, model: 'fixture-main', flashLite: 'org/lite' }
  const commit = patch => helpers.commitProfileEditorToCustomApi(draft.customApi, { ...editor, ...patch })
  assert.equal(commit({ apiKey: '' }).error.code, 'custom-api-key-missing')
  assert.equal(commit({ apiKey: 'test-only', baseUrl: 'http://192.168.1.2' }).ok, false)
  assert.equal(commit({ apiKey: 'test-only', flashLite: 'bad,id' }).ok, false)
  // Changing a direct profile's baseUrl in the client editor also requires re-entering the key.
  const directEditor = {
    ...draft.customApi.profiles[0],
    originalGateway: false,
    originalBaseUrl: draft.customApi.profiles[0].baseUrl,
  }
  assert.equal(
    helpers.commitProfileEditorToCustomApi(draft.customApi, { ...directEditor, baseUrl: 'https://other.example.com', apiKey: '' }).error.code,
    'custom-api-key-missing',
  )
  assert.equal(
    helpers.commitProfileEditorToCustomApi(draft.customApi, { ...directEditor, baseUrl: 'https://api.example.com/', apiKey: '' }).ok,
    true,
  )
  const gateway = commit({ apiKey: 'test-only' })
  assert.equal(gateway.ok, true)
  assert.equal(gateway.value.profiles[0].flashLite, 'org/lite')
  const gatewayView = helpers.normalizeSettingsView({ ...view, customApi: { ...view.customApi, profiles: [editor] } })
  const gatewayDraft = helpers.settingsDraft(gatewayView)
  assert.equal(helpers.settingsDraftIsDirty(gatewayView, gatewayDraft), false)
  gatewayDraft.customApi.profiles[0].flashLite = 'other'
  assert.equal(helpers.settingsDraftIsDirty(gatewayView, gatewayDraft), true)
})
