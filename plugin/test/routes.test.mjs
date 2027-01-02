import assert from 'node:assert/strict'
import { createServer, get } from 'node:http'
import test from 'node:test'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AntigravityChat } from '../host/chat.js'
import { describeLaunch, multiSessionMinVersion, normalizeConfig, PLUGIN_VERSION, supportsMultiSession } from '../host/config.js'
import { MultiChat } from '../host/multi-chat.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'
import { createSettings } from '../host/settings.js'
import { createReleaseNotes, MAX_RELEASE_NOTE_BODY_CHARS, parseReleaseNotes, RELEASE_NOTE_ENDPOINTS } from '../host/release-notes.js'

/**
 * Serve the registered routes over a real HTTP listener, as the Host would.
 * @param {Map<string, Function>} routes - path to handler.
 * @returns {Promise<{base: string, close: () => Promise<void>}>} running server facts.
 */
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

test('plugin upgrade rejects a live router and can answer after its own routes unload', async t => {
  const config = normalizeConfig({ mode: 'offline' })
  const directory = realpathSync(fileURLToPath(new URL('../fixtures/', import.meta.url)))
  const chat = new MultiChat(config, () => [{ path: directory }])
  const routes = new Map()
  const version = '99.0.0'
  const manager = {
    listBundles: async () => [{ name: 'dsh-acp-agy', version: PLUGIN_VERSION, update: 'registry', installed: true, enabled: true }],
    listVersions: async () => ({ status: 'listed', installed: PLUGIN_VERSION, registry: null,
      versions: [{ version, tags: ['latest'], bundle: true, prerelease: false }] }),
    async updateBundle(name, to) {
      assert.equal(name, 'dsh-acp-agy')
      dispose()
      await chat.dispose()
      return { to, step: 'install', result: { application: 'applied' } }
    },
  }
  const dispose = registerChatRoutes({
    get: key => key === 'pluginManager' ? manager : undefined,
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } },
  }, chat, config)
  const server = await serveRoutes(routes)
  t.after(async () => { dispose(); await chat.dispose(); await server.close() })
  const post = async action => (await (await fetch(`${server.base}/plugin-update/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version }),
  })).json()).value.status
  assert.equal((await chat.connect(directory)).ok, true)
  assert.equal(await post('check'), 'available')
  assert.equal(await post('install'), 'busy')
  await chat.disconnect()
  assert.equal(await post('install'), 'applied')
  assert.equal(routes.size, 0)
})

test('plugin upgrade waits for an in-flight session/close disconnect and still fails closed on timeout', async t => {
  const directory = realpathSync(fileURLToPath(new URL('../fixtures/', import.meta.url)))
  const slowClose = new MultiChat(
    normalizeConfig({ mode: 'offline', offline: { args: ['--close', '--close-delay=120'] }, teardownTimeoutMs: 2000 }),
    () => [{ path: directory }],
  )
  t.after(() => slowClose.dispose())
  assert.equal((await slowClose.connect(directory)).ok, true)
  assert.equal(slowClose.disconnect().ok, true)
  // Calling withPluginUpdate immediately (zero delay) while session/close is still in flight
  // must wait for session/close + router exit instead of falsely returning busy.
  let ran = false
  const applied = await slowClose.withPluginUpdate(async () => {
    ran = true
    return { ok: true }
  })
  assert.equal(applied.ok, true)
  assert.equal(ran, true)

  // When graceful teardown exceeds teardownTimeoutMs, withPluginUpdate stays fail-closed.
  const stuckClose = new MultiChat(
    normalizeConfig({ mode: 'offline', offline: { args: ['--close', '--close-delay=600'] }, teardownTimeoutMs: 120 }),
    () => [{ path: directory }],
  )
  t.after(() => stuckClose.dispose())
  assert.equal((await stuckClose.connect(directory)).ok, true)
  assert.equal(stuckClose.disconnect().ok, true)
  const timedOut = await stuckClose.withPluginUpdate(async () => ({ ok: true }))
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.error.code, 'busy')
})

test('official ACP arguments opt in once without mutating the saved profile and enforce version floors', () => {
  const realConfig = args => normalizeConfig({ mode: 'real', real: { enabled: true, command: '/test/agy', args } })
  const launch = (args, options) => describeLaunch(realConfig(args), options)
  const args = ['acp', '--sandbox']
  assert.deepEqual(launch(args).args, ['acp', '--process-per-session', '--sandbox'])
  assert.deepEqual(args, ['acp', '--sandbox'])
  assert.deepEqual(launch(launch(args).args).args, launch(args).args)
  assert.throws(() => launch(['acp', '--process-per-session=false']), /requires/)

  // Single-session fallback omits or strips --process-per-session for older/unknown CLIs.
  assert.deepEqual(launch(args, { multiSession: false }).args, ['acp', '--sandbox'])
  assert.deepEqual(launch(['acp', '--process-per-session', '--sandbox'], { multiSession: false }).args, ['acp', '--sandbox'])
  assert.deepEqual(launch(['acp', '--process-per-session=false', '--sandbox'], { multiSession: false }).args, ['acp', '--sandbox'])

  // Version floor checks: >= 1.5.28 normally, >= 1.6.1 under container PID 1, fail-closed when unknown.
  assert.equal(multiSessionMinVersion(42), '1.5.28')
  assert.equal(multiSessionMinVersion(1), '1.6.1')
  const cfg = realConfig(['acp'])
  assert.equal(supportsMultiSession(cfg, null, 42), false)
  assert.equal(supportsMultiSession(cfg, '1.5.27', 42), false)
  assert.equal(supportsMultiSession(cfg, '1.5.28', 42), true)
  assert.equal(supportsMultiSession(cfg, '1.6.0', 1), false)
  assert.equal(supportsMultiSession(cfg, '1.6.1', 1), true)
  assert.equal(supportsMultiSession(normalizeConfig({ mode: 'offline' }), null, 1), true)
})

test('owner routes reject stale or missing slot fences after opening a second session', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-route-slots-'))
  const config = normalizeConfig({ mode: 'offline', sessionWorkingDirectory: dir, offline: { args: [`--state=${join(dir, 'sessions.json')}`] } })
  const other = realpathSync(process.cwd())
  const chat = new MultiChat(config, () => [{ path: other }])
  const routes = new Map()
  const dispose = registerChatRoutes({ webServer: { register(route) {
    assert.equal(route.access, undefined)
    routes.set(route.path, route.handler)
    return () => routes.delete(route.path)
  } } }, chat, config)
  const server = await serveRoutes(routes)
  t.after(async () => { dispose(); await chat.dispose(); await server.close(); rmSync(dir, { recursive: true, force: true }) })
  const post = (path, body) => fetch(server.base + path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json())
  const initial = (await post('/select-workspace', { directory: dir, expectSlot: chat.getSnapshot().activeSlot })).value
  assert.equal(initial.phase, 'idle')
  assert.equal(chat.getProcessActive(), false)
  const a = (await post('/connect', { expectSlot: initial.activeSlot })).value
  const b = (await post('/connect', { expectSlot: a.activeSlot, newSession: true })).value
  assert.notEqual(b.sessionId, a.sessionId)
  for (const path of ['/disconnect', '/cancel', '/permission', '/config-option', '/connect', '/select-slot', '/select-workspace', '/resume']) {
    assert.equal((await post(path, { expectSlot: a.activeSlot })).error.code, 'session-changed')
    assert.equal((await post(path, {})).error.code, 'session-changed')
  }
  const back = await post('/select-slot', { expectSlot: b.activeSlot, slot: a.activeSlot })
  assert.equal(back.value.sessionId, a.sessionId)
  assert.equal(back.value.liveSessions.length, 2)
  assert.equal(chat.send({ text: '/fixture-stalled-turn' }).ok, true)
  const empty = (await post('/select-workspace', { expectSlot: a.activeSlot, directory: other })).value
  assert.equal(empty.sessionId, null)
  assert.deepEqual(empty.transcript, [])
  assert.equal(empty.liveSessions.length, 2)
  const c = (await post('/connect', { expectSlot: empty.activeSlot, directory: other, newSession: true })).value
  assert.equal(c.directory, other)
  // Background /send with targetSlot dispatches directly to slot B without changing foreground slot C.
  const bgSend = await post('/send', {
    targetSlot: b.activeSlot,
    requestKey: 'bg-route-1',
    sendFence: b.sendFence,
    expectSessionId: b.sessionId,
    expectDirectory: dir,
    text: 'background ping',
  })
  assert.equal(bgSend.ok, true)
  assert.equal(bgSend.value.activeSlot, c.activeSlot, 'foreground slot must not change')
  assert.equal(bgSend.targetSnapshot.sessionId, b.sessionId)
  const unknownTarget = await post('/send', {
    targetSlot: 'no-such-slot',
    requestKey: 'bg-route-bad',
    sendFence: b.sendFence,
    expectSessionId: b.sessionId,
    expectDirectory: dir,
    text: 'bad target',
  })
  assert.equal(unknownTarget.ok, false)
  assert.equal(unknownTarget.error.code, 'session-changed')
  const reenter = (await post('/select-workspace', { expectSlot: c.activeSlot, directory: dir })).value
  assert.equal(reenter.sessionId, a.sessionId, 'most recently selected, not most recently created')
  assert.equal(reenter.phase, 'working')
  assert.equal(reenter.liveSessions.length, 3)
  assert.equal((await post('/select-workspace', { expectSlot: a.activeSlot, directory: '/unknown' })).ok, false)
  assert.equal((await post('/disconnect', { expectSlot: a.activeSlot })).value.sessionId, b.sessionId)
})

test('owner settings routes discover without launch and serialize configuration edits', async t => {
  let raw = { mode: 'offline', real: { enabled: false, command: '', args: [], env: { EXAMPLE: 'private' } }, extra: 'preserved' }
  const config = normalizeConfig(raw)
  const chat = new AntigravityChat(config)
  const routes = new Map()
  let unblock
  let editing
  const started = new Promise(resolve => { editing = resolve })
  const pending = new Promise(resolve => { unblock = resolve })
  let rejectWrite = false
  const entry = {}
  const settings = createSettings({
    config, chat, entry, platform: 'linux',
    discover: ({ platform, command }) => ({ platform, path: command ? null : '/test/agy', source: command ? null : 'default' }),
    getEditor: () => ({ async edit(row, change) {
      assert.equal(row, entry)
      const next = change(raw)
      editing()
      await pending
      if (rejectWrite) throw new Error('higher layer override')
      raw = next
    } }),
  })
  const dispose = registerChatRoutes({ webServer: { register(route) {
    assert.equal(route.access, undefined)
    routes.set(route.path, route.handler)
    return () => { routes.delete(route.path) }
  } } }, chat, config, settings)
  const server = await serveRoutes(routes)
  t.after(async () => { unblock(); dispose(); chat.dispose(); await server.close() })
  const post = (suffix, input) => fetch(`${server.base}${suffix}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  }).then(res => res.json())
  const getSettings = () => fetch(`${server.base}/settings`).then(res => res.json())
  assert.deepEqual((await getSettings()).value, {
    mode: 'offline', command: null, defaultMode: null, autoCompactOverride: null, idleTimeoutMs: 1800000, maxAttachmentBytes: 262144, platform: 'linux', writable: true,
  })
  assert.equal((await fetch(`${server.base}/settings`, { method: 'POST', body: '{}' })).status, 415)
  assert.deepEqual(await post('/settings/discover', { command: '' }), {
    ok: true, value: { platform: 'linux', path: '/test/agy', source: 'default' },
  })
  assert.equal((await post('/settings', { mode: 'real', command: '/missing/agy', idleTimeoutMs: 0, maxAttachmentBytes: 1024 })).error.code, 'cli-not-found')
  const form = { mode: 'real', command: '', idleTimeoutMs: 0, maxAttachmentBytes: 1024 }
  const save = post('/settings', form)
  await started
  try {
    assert.equal((await post('/settings', form)).error.code, 'busy')
    assert.equal((await post('/connect', {})).error.code, 'busy')
  } finally { unblock() }
  assert.deepEqual((await save).value, { ...form, command: '/test/agy', defaultMode: null, autoCompactOverride: null, platform: 'linux', writable: true })
  assert.deepEqual(raw.real, { enabled: true, command: '/test/agy', args: ['acp'], env: { EXAMPLE: 'private' } })
  assert.equal(raw.extra, 'preserved')
  assert.equal(chat.getProcessActive(), false)
  rejectWrite = true
  assert.equal((await post('/settings', { ...form, mode: 'offline' })).error.code, 'settings-save-failed')
  assert.equal((await getSettings()).value.mode, 'real')
  const connect = await post('/connect', {})
  assert.equal(connect.ok, true)
  assert.equal((await post('/settings', { ...form, mode: 'offline' })).error.code, 'settings-session-active')
  assert.equal(chat.getProcessActive(), true)
  await post('/disconnect', {})
})

test('settings allow real mode on Windows and macOS and refuse hosts without native process admission', async () => {
  let raw = { mode: 'offline', real: { enabled: false, command: '', args: [] } }
  const windows = createSettings({
    config: normalizeConfig(raw), entry: {}, platform: 'win32',
    chat: { withSettingsEdit: edit => edit() },
    discover: ({ platform, command }) => ({ platform, path: command, source: 'configured' }),
    getEditor: () => ({ async edit(row, change) { raw = change(raw) } }),
  })
  const saved = await windows.save({
    mode: 'real', command: 'C:\\Tools\\agy.exe', idleTimeoutMs: 0, maxAttachmentBytes: 1024,
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(saved.value.platform, 'win32')
  assert.equal(saved.value.mode, 'real')
  assert.equal(raw.real.enabled, true)
  assert.equal(raw.real.command, 'C:\\Tools\\agy.exe')

  let macRaw = { mode: 'offline', real: { enabled: false, command: '', args: [] } }
  const mac = createSettings({
    config: normalizeConfig(macRaw), entry: {}, platform: 'darwin',
    chat: { withSettingsEdit: edit => edit() },
    discover: ({ platform, command }) => ({ platform, path: command, source: 'configured' }),
    getEditor: () => ({ async edit(row, change) { macRaw = change(macRaw) } }),
  })
  const macSaved = await mac.save({
    mode: 'real', command: '/opt/homebrew/bin/agy', idleTimeoutMs: 0, maxAttachmentBytes: 1024,
  })
  assert.equal(macSaved.ok, true, JSON.stringify(macSaved))
  assert.equal(macSaved.value.platform, 'darwin')
  assert.equal(macSaved.value.mode, 'real')
  assert.equal(macRaw.real.enabled, true)
  assert.equal(macRaw.real.command, '/opt/homebrew/bin/agy')

  const unsupported = createSettings({
    config: normalizeConfig({}), entry: {}, platform: 'freebsd',
    getEditor: () => ({ edit() { assert.fail('must not write') } }),
  })
  const result = await unsupported.save({ mode: 'real', command: '/opt/agy', idleTimeoutMs: 0, maxAttachmentBytes: 1024 })
  assert.equal(result.error.code, 'process-check-unavailable')
})

test('settings present setup for fresh or unusable rows and demand an explicit path there', async () => {
  const inspect = config => createSettings({
    config, entry: {}, platform: 'linux',
    getEditor: () => ({ edit() { assert.fail('must not write') } }),
  })
  assert.equal(inspect(normalizeConfig(undefined)).read().value.mode, 'setup')
  assert.equal(inspect(normalizeConfig({ mode: 'weird' })).read().value.mode, 'setup')
  assert.equal(inspect(normalizeConfig({ mode: 'real' })).read().value.mode, 'setup')
  assert.equal(inspect(normalizeConfig({ mode: 'real', real: { enabled: true } })).read().value.mode, 'setup')
  assert.equal(inspect(normalizeConfig({ mode: 'real', real: { enabled: true, command: '/opt/agy' } })).read().value.mode, 'real')
  assert.equal(inspect(normalizeConfig({ mode: 'offline' })).read().value.mode, 'offline')

  // A candidate shown by discovery must be chosen explicitly first; a blank
  // field must not enable whichever executable a PATH search happens to find.
  const fresh = inspect(normalizeConfig(undefined))
  const blank = await fresh.save({ mode: 'real', command: '', idleTimeoutMs: 0, maxAttachmentBytes: 1024 })
  assert.equal(blank.error.code, 'cli-path-required')
  const disabled = inspect(normalizeConfig({ mode: 'real' }))
  const disabledBlank = await disabled.save({ mode: 'real', command: '', idleTimeoutMs: 0, maxAttachmentBytes: 1024 })
  assert.equal(disabledBlank.error.code, 'cli-path-required')
})

test('a blank path on an already enabled real row still uses discovery', async () => {
  let raw = {
    mode: 'real', real: { enabled: true, command: '/opt/agy', args: ['acp'] },
    idleTimeoutMs: 1800000, maxAttachmentBytes: 262144,
  }
  const settings = createSettings({
    config: normalizeConfig(raw), entry: {}, platform: 'linux',
    chat: { withSettingsEdit: edit => edit() },
    discover: ({ platform, command }) => ({ platform, path: command === '' ? '/found/agy' : command, source: 'default' }),
    getEditor: () => ({ async edit(row, change) { raw = change(raw) } }),
  })
  const saved = await settings.save({ mode: 'real', command: '', idleTimeoutMs: 1800000, maxAttachmentBytes: 262144 })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(raw.real.command, '/found/agy')
})

test('settings persist, validate and clear defaultMode while keeping omitted callers compatible', async () => {
  let raw = {
    mode: 'real', real: { enabled: true, command: '/opt/agy', args: ['acp'] },
    defaultMode: 'accept-edits', idleTimeoutMs: 1800000, maxAttachmentBytes: 262144,
  }
  let writes = 0
  const settings = createSettings({
    config: normalizeConfig(raw), entry: {}, platform: 'linux',
    chat: { withSettingsEdit: edit => edit() },
    discover: ({ platform, command }) => ({ platform, path: command, source: 'configured' }),
    getEditor: () => ({ async edit(row, change) { writes += 1; raw = change(raw) } }),
  })
  assert.equal(settings.read().value.defaultMode, 'accept-edits')

  // Omitting defaultMode preserves the configured value and does not cause a spurious write.
  const noop = await settings.save({ mode: 'real', command: '/opt/agy', idleTimeoutMs: 1800000, maxAttachmentBytes: 262144 })
  assert.equal(noop.ok, true)
  assert.equal(noop.value.defaultMode, 'accept-edits')
  assert.equal(writes, 0)

  // Reject control characters, non-strings, and overlong values before editing.
  assert.equal((await settings.save({ ...settings.read().value, defaultMode: 'plan\n' })).error.code, 'invalid-request')
  assert.equal((await settings.save({ ...settings.read().value, defaultMode: 'x'.repeat(129) })).error.code, 'invalid-request')
  assert.equal((await settings.save({ ...settings.read().value, defaultMode: 42 })).error.code, 'invalid-request')
  assert.equal(writes, 0)

  // Updating trims whitespace and writes through; blank clears back to null.
  const updated = await settings.save({ ...settings.read().value, defaultMode: '  plan  ' })
  assert.equal(updated.ok, true)
  assert.equal(updated.value.defaultMode, 'plan')
  assert.equal(raw.defaultMode, 'plan')
  assert.equal(writes, 1)

  const cleared = await settings.save({ ...settings.read().value, defaultMode: '   ' })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.value.defaultMode, null)
  assert.equal(raw.defaultMode, null)
  assert.equal(writes, 2)
})

test('settings persist, validate and clear autoCompactOverride in real.env while preserving other env vars', async () => {
  let raw = {
    mode: 'real',
    real: {
      enabled: true,
      command: '/opt/agy',
      args: ['acp'],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_AUTO_COMPACT_OVERRIDE: '512k' },
    },
    idleTimeoutMs: 1800000,
    maxAttachmentBytes: 262144,
  }
  let writes = 0
  const settings = createSettings({
    config: normalizeConfig(raw), entry: {}, platform: 'linux',
    chat: { withSettingsEdit: edit => edit() },
    discover: ({ platform, command }) => ({ platform, path: command, source: 'configured' }),
    getEditor: () => ({ async edit(row, change) { writes += 1; raw = change(raw) } }),
  })
  assert.equal(settings.read().value.autoCompactOverride, '512K')

  // Omitting autoCompactOverride keeps the configured env entry without writing.
  const noop = await settings.save({ mode: 'real', command: '/opt/agy', idleTimeoutMs: 1800000, maxAttachmentBytes: 262144 })
  assert.equal(noop.ok, true)
  assert.equal(noop.value.autoCompactOverride, '512K')
  assert.equal(writes, 0)

  for (const invalid of ['auto', '0', '0%', '101%', '5.3', '512K\n', 512000]) {
    assert.equal((await settings.save({ ...settings.read().value, autoCompactOverride: invalid })).error.code, 'auto-compact-invalid', String(invalid))
  }
  assert.equal(writes, 0)

  const updated = await settings.save({ ...settings.read().value, autoCompactOverride: ' 700k ' })
  assert.equal(updated.ok, true)
  assert.equal(updated.value.autoCompactOverride, '700K')
  assert.deepEqual(raw.real.env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_AUTO_COMPACT_OVERRIDE: '700K' })
  assert.equal(writes, 1)

  const cleared = await settings.save({ ...settings.read().value, autoCompactOverride: '   ' })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.value.autoCompactOverride, null)
  assert.deepEqual(raw.real.env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
  assert.equal(writes, 2)
})

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @returns {Promise<unknown>} the truthy value.
 */
async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition was not met')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

test('the sidebar routes expose one ACP conversation over HTTP', async t => {
  const config = normalizeConfig({ mode: 'offline' })
  const project = realpathSync(fileURLToPath(new URL('../fixtures/', import.meta.url)))
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'Example project' }])
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) {
        assert.equal(route.kind, 'exact')
        assert.equal(routes.has(route.path), false, `duplicate route ${route.path}`)
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  const disposeRoutes = registerChatRoutes(ctx, chat, config)
  assert.equal(routes.size, 30)
  const server = await serveRoutes(routes)
  t.after(async () => {
    disposeRoutes()
    assert.equal(routes.size, 0)
    await server.close()
    chat.dispose()
  })

  const state = await (await fetch(`${server.base}/state`)).json()
  assert.equal(state.ok, true)
  assert.equal(state.value.phase, 'idle')
  assert.equal(state.value.mode, 'offline')
  assert.equal(state.value.platform, process.platform, 'the page can hide platform-specific actions')
  assert.deepEqual(state.value.limits, { maxAttachmentBytes: 262144, maxAttachments: 8 })

  const readProcess = async () => (await fetch(`${server.base}/state?view=process`)).json()
  assert.deepEqual(await readProcess(), { ok: true, value: { active: false } })

  const early = await (await fetch(`${server.base}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: 'too early', requestKey: 'early-1', sendFence: 'early-fence',
      expectSessionId: 'not-yet-connected', expectDirectory: project,
    }),
  })).json()
  assert.equal(early.ok, false)
  assert.equal(early.error.code, 'session-changed')

  const unbound = await fetch(`${server.base}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'too early', requestKey: 'early-2' }),
  })
  assert.equal(unbound.status, 400)
  assert.equal((await unbound.json()).error.code, 'invalid-request')

  const unfenced = await fetch(`${server.base}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: 'too early', requestKey: 'early-3', expectSessionId: 'not-yet-connected', expectDirectory: project,
    }),
  })
  assert.equal(unfenced.status, 400)
  assert.equal((await unfenced.json()).error.code, 'invalid-request')

  const post = async (path, payload) => (await fetch(`${server.base}/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })).json()
  assert.ok(state.value.projects.some(item => item.path === project && item.name === 'Example project'))
  assert.equal((await post('connect', { directory: 'not-a-registered-project' })).error.code, 'project-invalid')
  const connected = await post('connect', { directory: project })
  assert.equal(connected.ok, true)
  assert.equal(connected.value.phase, 'ready')
  assert.equal(connected.value.directory, project)
  assert.deepEqual(await readProcess(), { ok: true, value: { active: true } })
  assert.deepEqual(connected.value.commands, [
    { name: 'fixture-plan', description: 'Draft a scripted plan', hint: 'goal to plan' },
    { name: 'fixture-review', description: 'Review the current scripted change', hint: null },
  ])
  assert.equal((await post('connect', { directory: state.value.defaultDirectory })).error.code, 'already-connected')
  assert.equal(connected.value.options.find(item => item.kind === 'model').currentValue, 'Fixture A')
  assert.equal((await post('config-option', { configId: 'model', value: 'not-advertised' })).error.code, 'option-invalid')
  const changed = await post('config-option', { configId: 'thought_level', value: 'High' })
  assert.equal(changed.value.options.find(item => item.kind === 'thought_level').currentValue, 'High')
  const switched = await post('config-option', { configId: 'model', value: 'Fixture B' })
  assert.equal(switched.ok, true)
  assert.equal(switched.value.options.find(item => item.kind === 'model').currentValue, 'Fixture B')
  assert.deepEqual(switched.value.options.find(item => item.kind === 'thought_level').choices.map(item => item.value), ['Medium'])

  const firstSend = {
    text: 'hello over http',
    attachments: [{ name: 'a.txt', mimeType: 'text/plain', data: Buffer.from('abc').toString('base64') }],
    requestKey: 'http-turn-1',
    sendFence: connected.value.sendFence,
    expectSessionId: connected.value.sessionId,
    expectDirectory: project,
  }
  const sent = await post('send', firstSend)
  assert.equal(sent.ok, true)
  assert.equal(sent.value.phase, 'working')
  assert.deepEqual(sent.value.transcript.find(entry => entry.kind === 'user').attachmentSubmission,
    { sendFence: firstSend.sendFence, requestKey: firstSend.requestKey })

  await waitFor(() => chat.getSnapshot().commands.some(item => item.name === 'fixture-status'))
  const replaced = await (await fetch(`${server.base}/state`)).json()
  assert.deepEqual(replaced.value.commands.map(item => item.name), ['fixture-status', 'fixture-clear'])

  await waitFor(() => chat.getSnapshot().permission !== null)
  const waiting = await (await fetch(`${server.base}/state`)).json()
  assert.equal(waiting.value.permission.options.length, 3)
  const waitingId = waiting.value.permission.id
  assert.match(waitingId, /^approval-[0-9a-f-]{36}$/)
  assert.equal((await post('config-option', { configId: 'model', value: 'Fixture A' })).error.code, 'busy')

  // Answering a card names the card. Missing, empty or malformed ids and an
  // answer with no optionId (which is not the explicit null cancel) are
  // refused by the route, and a stale id must leave the waiting card alone.
  const answerStatus = async payload => fetch(`${server.base}/permission`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  for (const payload of [
    { optionId: 'allow-once' },
    { optionId: 'allow-once', requestId: '' },
    { optionId: 'allow-once', requestId: 42 },
    { requestId: waitingId },
  ]) {
    const refused = await answerStatus(payload)
    assert.equal(refused.status, 400)
    assert.equal((await refused.json()).error.code, 'invalid-request')
  }
  const staleAnswer = await post('permission', { optionId: 'allow-once', requestId: 'approval-1' })
  assert.equal(staleAnswer.ok, false)
  assert.equal(staleAnswer.error.code, 'permission-stale')
  const stillWaiting = await (await fetch(`${server.base}/state`)).json()
  assert.equal(stillWaiting.value.permission.id, waitingId, 'a refused answer must not consume the card')
  assert.equal(stillWaiting.value.phase, 'working')

  const granted = await post('permission', { optionId: 'allow-once', requestId: waitingId })
  assert.equal(granted.ok, true)
  assert.equal(granted.value.permission, null)

  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const finished = await (await fetch(`${server.base}/state`)).json()
  const turn = finished.value.transcript.find(entry => entry.kind === 'agent')
  assert.equal(turn.stopReason, 'end_turn')
  assert.match(turn.text, /dsh-attachment:\/\/local\/a\.txt/)
  // The same accepted submission replayed after its turn settled answers from
  // the ledger: no second user row and no second prompt to the agent.
  const replay = await post('send', firstSend)
  assert.equal(replay.ok, true)
  assert.equal(replay.duplicate, true)
  assert.equal(replay.value.rev, finished.value.rev, 'an accepted stable id does not change the view')
  assert.equal(replay.value.transcript.filter(entry => entry.kind === 'user').length, 1)
  assert.equal((await post('send', { ...firstSend, text: 'same key, different text' })).error.code, 'request-conflict')
  assert.equal((await post('send', { ...firstSend, sendFence: 'stale-fence' })).error.code, 'send-fence-stale')
  const fence = {
    sendFence: connected.value.sendFence,
    expectSessionId: connected.value.sessionId, expectDirectory: project, expectTurnId: turn.id, expectTurnAt: turn.at,
  }
  assert.equal((await post('send', {
    text: 'wrong session', requestKey: 'stale-session-1', ...fence, expectSessionId: 'other',
  })).error.code, 'session-changed')
  assert.equal((await post('send', {
    text: 'held queue, now in another workspace', requestKey: 'stale-workspace-1',
    ...fence, expectDirectory: '/other',
  })).error.code, 'session-changed')
  assert.equal((await post('send', {
    text: 'wrong reply', requestKey: 'stale-turn-1', ...fence, expectTurnAt: turn.at + 1,
  })).error.code, 'turn-changed')
  assert.equal(chat.getSnapshot().rev, finished.value.rev, 'a stale queue entry must not change the transcript')

  const wrongMethod = await fetch(`${server.base}/state`, { method: 'POST', body: '{}' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET, HEAD')

  assert.equal((await (await fetch(`${server.base}/plugin-update`)).json()).value.status, 'idle')
  assert.equal((await fetch(`${server.base}/plugin-update/check`)).status, 405)
  assert.equal((await fetch(`${server.base}/plugin-update/install`, { method: 'POST', body: '{}' })).status, 415)
  const cliUpdateView = await fetch(`${server.base}/cli-update`).then(res => res.json())
  assert.equal(cliUpdateView.ok, true)
  assert.equal(cliUpdateView.value.supported, false)
  const badNotes = await fetch(`${server.base}/release-notes?target=other`).then(res => res.json())
  assert.equal(badNotes.ok, false)
  assert.equal(badNotes.error.code, 'invalid-request')
  const wrongCliMethod = await fetch(`${server.base}/cli-update/check`, { method: 'GET' })
  assert.equal(wrongCliMethod.status, 405)
  assert.equal(wrongCliMethod.headers.get('allow'), 'POST')
  assert.equal((await post('cli-update/check', {})).error.code, 'update-unavailable')
  assert.equal((await post('cli-update/install', {})).error.code, 'update-unavailable')

  const malformed = await fetch(`${server.base}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  })
  assert.equal(malformed.status, 400)
  assert.equal((await malformed.json()).error.code, 'invalid-request')

  const clearBody = { text: '/fixture-clear', requestKey: 'clear-1', ...fence }
  const cleared = await post('send', clearBody)
  assert.equal(cleared.ok, true)
  await waitFor(() => chat.getSnapshot().commands.length === 0)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const clearedState = await (await fetch(`${server.base}/state`)).json()
  assert.deepEqual(clearedState.value.commands, [])
  const clearReplay = await post('send', clearBody)
  assert.equal(clearReplay.ok, true)
  assert.equal(clearReplay.duplicate, true)
  assert.equal(
    clearReplay.value.transcript.filter(entry => entry.kind === 'user').length,
    cleared.value.transcript.filter(entry => entry.kind === 'user').length,
    'a replayed keyed draft adds no turn after its turn settled',
  )
  assert.equal((await post('send', { ...clearBody, text: '/fixture-status' })).error.code, 'request-conflict')
  // The same text with a new key is a new draft and is still sent.
  const afterClear = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
  const sameTextAgain = await post('send', {
    ...clearBody, requestKey: 'clear-2', expectTurnId: afterClear.id, expectTurnAt: afterClear.at,
  })
  assert.equal(sameTextAgain.ok, true)
  assert.notEqual(sameTextAgain.duplicate, true)
  assert.equal(
    sameTextAgain.value.transcript.filter(entry => entry.kind === 'user').length,
    cleared.value.transcript.filter(entry => entry.kind === 'user').length + 1,
  )
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  // A queued submission carries the same stable key and turn/time fence. Its
  // accepted replay still answers from the ledger after that turn settled.
  const latest = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
  const queueBody = {
    text: '/fixture-clear', requestKey: 'queue-1',
    sendFence: connected.value.sendFence,
    expectSessionId: connected.value.sessionId, expectDirectory: project,
    expectTurnId: latest.id, expectTurnAt: latest.at,
  }
  assert.equal((await post('send', queueBody)).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const queueReplay = await post('send', queueBody)
  assert.equal(queueReplay.ok, true)
  assert.equal(queueReplay.duplicate, true)
  assert.equal((await post('send', { text: 'duplicate queue dispatch', requestKey: 'stale-turn-2', ...fence })).error.code, 'turn-changed')

  const disconnected = await (await fetch(`${server.base}/disconnect`, { method: 'POST' })).json()
  assert.equal(disconnected.ok, true)
  assert.equal(disconnected.value.phase, 'idle')
  assert.deepEqual(disconnected.value.commands, [])
  assert.deepEqual(await readProcess(), { ok: true, value: { active: false } })

  const reconnected = await post('connect', { directory: project })
  assert.equal(reconnected.ok, true)
  assert.deepEqual(reconnected.value.commands.map(item => item.name), ['fixture-plan', 'fixture-review'])
  assert.equal((await post('send', {
    text: 'stale tab, previous session', requestKey: 'stale-switch-1',
    sendFence: connected.value.sendFence,
    expectSessionId: connected.value.sessionId, expectDirectory: project,
  })).error.code, 'session-changed')
  assert.equal((await (await fetch(`${server.base}/disconnect`, { method: 'POST' })).json()).ok, true)

  // Kept last: an oversized body is refused before it is fully read, so the
  // server may reset that connection rather than keep it alive.
  const oversized = await fetch(`${server.base}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ text: 'x'.repeat(4 * 1024 * 1024) }),
  })
  assert.equal(oversized.status, 413)
  assert.equal((await oversized.json()).error.code, 'request-too-large')
})

test('the permission route carries a bound reject and the explicit null cancel', { timeout: 20000 }, async t => {
  const config = normalizeConfig({ mode: 'offline' })
  const project = realpathSync(fileURLToPath(new URL('../fixtures/', import.meta.url)))
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'Example project' }])
  const routes = new Map()
  const ctx = { webServer: { register({ path, handler }) {
    routes.set(path, handler)
    return () => routes.delete(path)
  } } }
  const disposeRoutes = registerChatRoutes(ctx, chat, config)
  const server = await serveRoutes(routes)
  t.after(async () => {
    disposeRoutes()
    chat.dispose()
    await server.close()
  })
  const post = async (path, payload) => (await fetch(`${server.base}/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })).json()
  const connected = await post('connect', { directory: project })
  assert.equal(connected.ok, true)
  const fence = {
    sendFence: connected.value.sendFence,
    expectSessionId: connected.value.sessionId,
    expectDirectory: connected.value.directory,
  }
  assert.equal((await post('send', { text: 'approval fixture turn', requestKey: 'http-permission-1', ...fence })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  const first = chat.getSnapshot().permission

  // A reject is a selection bound to the card, never the cancel outcome.
  const rejected = await post('permission', { optionId: 'reject-once', requestId: first.id })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.value.permission, null)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const firstTurn = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
  assert.equal(firstTurn.approvals[0].outcome, 'selected')
  assert.deepEqual(firstTurn.approvals[0].option, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' })
  assert.equal(firstTurn.approvals[0].id, first.id)

  // The page's "Decline and cancel turn" sends an explicit null option, which
  // the strict optionId check must keep accepting.
  assert.equal((await post('send', {
    text: 'permission to cancel over http', requestKey: 'http-permission-2',
    ...fence, expectTurnId: firstTurn.id, expectTurnAt: firstTurn.at,
  })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  const second = chat.getSnapshot().permission
  assert.notEqual(second.id, first.id)
  const cancelled = await post('permission', { optionId: null, requestId: second.id })
  assert.equal(cancelled.ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const secondTurn = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
  assert.equal(secondTurn.approvals[0].outcome, 'cancelled')
  assert.equal(secondTurn.approvals[0].reason, 'user-declined')
  assert.equal(secondTurn.approvals[0].option, null)
})

test('state long-poll wakes on change and cleans up on disconnect or unload', { timeout: 5000 }, async t => {
  const config = normalizeConfig({ mode: 'offline' })
  const chat = new AntigravityChat(config)
  const watch = chat.watchState.bind(chat)
  let opened = 0
  let unsubscribed = 0
  chat.watchState = (rev, wake) => {
    opened += 1
    const stop = watch(rev, wake)
    return () => { unsubscribed += 1; stop() }
  }
  const routes = new Map()
  const ctx = { webServer: { register({ path, handler }) {
    routes.set(path, handler)
    return () => routes.delete(path)
  } } }
  let dispose = registerChatRoutes(ctx, chat, config)
  const server = await serveRoutes(routes)
  const controller = new AbortController()
  t.after(async () => { controller.abort(); dispose(); chat.dispose(); await server.close() })
  const path = `${server.base}/state`
  const read = async (cursor = null) => (await fetch(cursor === null ? path : `${path}?since=${encodeURIComponent(cursor)}`, {
    signal: controller.signal,
  })).json()
  const initial = await read()
  assert.ok(initial.cursor)
  const response = read(initial.cursor)
  await waitFor(() => opened === 1)
  const outcome = await chat.connect(chat.getSnapshot().defaultDirectory)
  assert.equal(outcome.ok, true)
  const updated = await response
  assert.ok(updated.value.rev > initial.value.rev)
  assert.notEqual(updated.cursor, initial.cursor)
  assert.equal(unsubscribed, 1)

  const current = await read()
  const cancelled = get(`${path}?since=${encodeURIComponent(current.cursor)}`)
  cancelled.on('error', () => {})
  t.after(() => cancelled.destroy())
  await waitFor(() => opened === 2)
  cancelled.destroy()
  await waitFor(() => unsubscribed === 2)

  const waitingOnUnload = read(current.cursor)
  await waitFor(() => opened === 3)
  dispose()
  const unloaded = await waitingOnUnload
  assert.equal(unloaded.error.code, 'reloading')
  assert.equal(unsubscribed, 3)
  dispose = registerChatRoutes(ctx, chat, config)
  const reloaded = await read(current.cursor)
  assert.notEqual(reloaded.cursor, current.cursor, 'a previous host cursor returns immediately')
  assert.equal(reloaded.value.rev, current.value.rev)
})

test('release notes service fetches fixed public endpoints, caches results and falls back cleanly', async () => {
  const parsed = parseReleaseNotes([
    { tag_name: 'v0.4.0', name: 'Release 0.4.0', published_at: '2026-12-25T00:00:00Z', draft: false, prerelease: false, body: 'Notes\r\nLine 2' },
    { tag_name: 'v0.5.0-draft', name: 'Draft', draft: true, body: 'Hidden' },
  ])
  assert.deepEqual(parsed, [
    { tag: 'v0.4.0', name: 'Release 0.4.0', publishedAt: '2026-12-25T00:00:00Z', prerelease: false, body: 'Notes\nLine 2' },
  ])
  const longBody = 'x'.repeat(25000)
  assert.equal(parseReleaseNotes([{ tag_name: '1.6.6', name: '1.6.6', body: longBody }])[0].body.length, 25000)
  const overBody = 'y'.repeat(MAX_RELEASE_NOTE_BODY_CHARS + 50)
  assert.equal(parseReleaseNotes([{ tag_name: '1.6.7', name: '1.6.7', body: overBody }])[0].body.length, MAX_RELEASE_NOTE_BODY_CHARS + 1)
  assert.equal(parseReleaseNotes({}), null)

  let now = 1_000_000
  let failNext = false
  const requested = []
  const notes = createReleaseNotes({
    now: () => now,
    cacheMs: 60_000,
    fetch: async (url, init) => {
      requested.push({ url, redirect: init.redirect })
      if (failNext) return { ok: false, status: 503, text: async () => '' }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify([
          { tag_name: 'v1.6.4', name: '1.6.4', published_at: '2026-12-24T00:00:00Z', body: '## Fixes\n- Item' },
        ]),
      }
    },
  })

  const invalid = await notes.read('evil')
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'invalid-request')
  assert.equal(requested.length, 0)

  const first = await notes.read('cli')
  assert.equal(first.ok, true)
  assert.equal(first.value.target, 'cli')
  assert.equal(first.value.stale, false)
  assert.equal(first.value.entries[0].tag, 'v1.6.4')
  assert.equal(requested.length, 1)
  assert.equal(requested[0].url, RELEASE_NOTE_ENDPOINTS.cli)
  assert.equal(requested[0].redirect, 'error')

  // Within cache window, no extra network request is issued.
  const second = await notes.read('cli')
  assert.equal(second.ok, true)
  assert.equal(requested.length, 1)

  // Failed forced refresh preserves cached data marked stale.
  failNext = true
  const stale = await notes.read('cli', { refresh: true })
  assert.equal(stale.ok, true)
  assert.equal(stale.value.stale, true)
  assert.equal(stale.value.entries[0].tag, 'v1.6.4')
  assert.equal(requested.length, 2)

  // First-time failure without cache returns an error envelope.
  const failed = await notes.read('plugin')
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'release-notes-unavailable')
  notes.dispose()
})

test('POST /rename and POST /usage clear enforce owner checks and input validation', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-route-ux-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = realpathSync(mkdtempSync(join(root, 'proj-')))
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: ['--session-title'] },
    sessionWorkingDirectory: project,
  })
  let clearedCount = 0
  const quota = {
    async get() { return { ok: true, value: { groups: [], fetchedAt: '2026-01-01T00:00:00Z', stale: false } } },
    clear() { clearedCount += 1 },
    async dispose() {},
  }
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'Proj' }], null, null, quota)
  const routes = new Map()
  const disposeRoutes = registerChatRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }, chat, config)
  const server = await serveRoutes(routes)
  t.after(async () => {
    disposeRoutes()
    await server.close()
    chat.dispose()
  })

  // POST /usage { action: 'clear' } clears cached quota; unknown action is rejected.
  const badUsage = await fetch(`${server.base}/usage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'other' }),
  })
  assert.equal(badUsage.status, 400)

  const cleared = await (await fetch(`${server.base}/usage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'clear' }),
  })).json()
  assert.equal(cleared.ok, true)
  assert.equal(clearedCount, 1)

  // POST /rename rejects missing/blank title with 400 and renames a live title-capable session.
  const badRename = await fetch(`${server.base}/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '   ' }),
  })
  assert.equal(badRename.status, 400)

  const connected = await (await fetch(`${server.base}/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ directory: project }),
  })).json()
  assert.equal(connected.ok, true)
  assert.equal(connected.value.sessionCapabilities?.title, true)

  const renamed = await (await fetch(`${server.base}/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Refactor ACP routes' }),
  })).json()
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(renamed.value.sessionTitle, 'Refactor ACP routes')
})
