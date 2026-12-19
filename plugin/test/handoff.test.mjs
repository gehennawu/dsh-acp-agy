/**
 * Native-terminal handoff tests.
 *
 * A handoff returns a command string only; every child here is the bundled
 * offline stand-in or a tiny scripted ACP stand-in. The suite pins the busy
 * refusals, the exact shell-quoted command, real-exit waiting, and the cleared
 * live state with its two notices.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore, MemoryKvTable } from '../host/history-store.js'
import { buildHandoffCommand, isHandoffSessionId } from '../host/handoff.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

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
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Wait one fixed interval.
 * @param {number} ms - delay in milliseconds.
 * @returns {Promise<void>} resolution after the delay.
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Create one isolated fixture root.
 * @param {string} prefix - temp directory prefix.
 * @returns {string} canonical temporary directory.
 */
function fixtureRoot(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/**
 * Create one project directory under a fixture root.
 * @param {string} root - fixture root.
 * @param {string} name - directory name.
 * @returns {string} canonical project path.
 */
function projectDirectory(root, name) {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return realpathSync(path)
}

/**
 * Build the bundled offline fixture with isolated state and trace files.
 * @param {string} root - fixture root.
 * @param {string[]} [extra] - extra fixture arguments.
 * @returns {{config: object, state: string, trace: string}} fixture facts.
 */
function offlineFixture(root, extra = []) {
  const state = join(root, 'fixture-state.json')
  const trace = join(root, 'fixture-trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`, ...extra] },
  })
  return { config, state, trace }
}

/**
 * Serve the registered chat routes over a real HTTP listener.
 * @param {AntigravityChat} chat - chat state machine.
 * @param {object} config - normalized config.
 * @returns {Promise<{base: string, get: Function, post: Function, close: Function}>} running app.
 */
async function startApp(chat, config) {
  const routes = new Map()
  let disposed = false
  const dispose = registerChatRoutes({
    webServer: {
      register(route) {
        assert.equal(route.kind, 'exact')
        assert.equal(routes.has(route.path), false, `duplicate route ${route.path}`)
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }, chat, config)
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
  const base = `http://127.0.0.1:${address.port}${ROUTE_BASE}`
  /** Give setup sends the binding and stable key the browser always supplies. */
  const sendBody = payload => {
    const view = chat.getSnapshot()
    return {
      requestKey: `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      sendFence: typeof view.sendFence === 'string' ? view.sendFence : '',
      expectSessionId: typeof view.sessionId === 'string' ? view.sessionId : '',
      expectDirectory: typeof view.directory === 'string' ? view.directory : '',
      ...payload,
    }
  }
  return {
    base,
    async get(path) {
      return (await fetch(`${base}/${path}`)).json()
    },
    async post(path, payload) {
      return (await fetch(`${base}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(path === 'send' ? sendBody(payload) : payload),
      })).json()
    },
    async close() {
      if (disposed) return
      disposed = true
      dispose()
      assert.equal(routes.size, 0)
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(() => resolve()))
      chat.dispose()
    },
  }
}

/**
 * Read the fixture's process lifecycle trace.
 * @param {string} path - trace file.
 * @returns {Array<{type: string, event?: string, at?: number}>} lifecycle entries.
 */
function tracedLifecycle(path) {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return text.split('\n').filter(line => line.trim() !== '')
    .map(line => JSON.parse(line))
    .filter(entry => entry.type === 'process')
}

/**
 * Build a scripted ACP stand-in whose set_config_option answer is delayed, so
 * the option-change busy window is deterministic.
 * @param {string} root - fixture root.
 * @returns {string} script path.
 */
function slowOptionAgent(root) {
  const script = join(root, 'slow-option-agent.mjs')
  writeFileSync(script, `let buffer = ''
const option = value => ({ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: value, options: [{ value: 'A', name: 'A' }, { value: 'B', name: 'B' }] })
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n') }
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  for (;;) {
    const index = buffer.indexOf('\\n')
    if (index < 0) break
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id === undefined) continue
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: {}, sessionCapabilities: {} } } })
    } else if (message.method === 'session/new') {
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'slow-option-session', configOptions: [option('A')] } })
    } else if (message.method === 'session/set_config_option') {
      setTimeout(() => send({ jsonrpc: '2.0', id: message.id, result: { configOptions: [option(message.params.value)] } }), 400)
    } else {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unsupported' } })
    }
  }
})
`)
  return script
}

test('the handoff command quotes both paths and rejects unsafe session ids', () => {
  assert.equal(
    buildHandoffCommand({
      executable: "/opt/agy bin/it's agy",
      cwd: "/tmp/a b/it's project",
      sessionId: 'offline-123-abc',
    }),
    "cd '/tmp/a b/it'\\''s project' && '/opt/agy bin/it'\\''s agy' --conversation offline-123-abc",
  )
  assert.equal(buildHandoffCommand({ executable: '/opt/agy', cwd: '/tmp/plain', sessionId: 'abc:1.2:3' }), "cd '/tmp/plain' && '/opt/agy' --conversation abc:1.2:3")
  assert.equal(buildHandoffCommand({ executable: 'agy', cwd: '/tmp/plain', sessionId: 'abc' }), null, 'relative executables are not used')
  assert.equal(buildHandoffCommand({ executable: '/opt/agy', cwd: 'relative', sessionId: 'abc' }), null)
  assert.equal(buildHandoffCommand({ executable: '/opt/agy', cwd: '/tmp/plain', sessionId: 'a b' }), null)
  assert.equal(buildHandoffCommand({ executable: '/opt/agy', cwd: '/tmp/plain', sessionId: 'a;b' }), null)
  assert.equal(buildHandoffCommand({ executable: '/opt/agy', cwd: '/tmp/plain', sessionId: '' }), null)
  assert.equal(
    buildHandoffCommand({ executable: 'C:\\Tools\\agy.exe', cwd: 'C:\\work', sessionId: 'abc', platform: 'win32' }),
    null,
    'Windows has no POSIX handoff command',
  )
  assert.equal(
    buildHandoffCommand({ executable: '/opt/agy', cwd: '/tmp/plain', sessionId: 'abc', platform: 'darwin' }),
    "cd '/tmp/plain' && '/opt/agy' --conversation abc",
    'macOS keeps its existing POSIX command',
  )
  assert.equal(
    buildHandoffCommand({ executable: '/opt/agy', cwd: '/tmp/plain', sessionId: 'abc', noServer: true }),
    "cd '/tmp/plain' && '/opt/agy' --no-server --conversation abc",
    'noServer adds --no-server ahead of --conversation',
  )
  assert.equal(isHandoffSessionId('abc-1_2.3:4'), true)
  assert.equal(isHandoffSessionId('a/b'), false)
  assert.equal(isHandoffSessionId('a\nb'), false)
})

test('handoff on Windows fails closed before the live session disconnects', async t => {
  const root = fixtureRoot('dsh-acp-handoff-win32-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root)
  fixture.config.real.command = 'C:\\Tools\\agy.exe'
  const chat = new AntigravityChat(
    fixture.config, () => [{ path: project, title: 'alpha' }],
    null, null, null, null, null, null, 'win32',
  )
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  const before = chat.getSnapshot()
  assert.equal(before.platform, 'win32')
  assert.equal(before.phase, 'ready')
  const response = await app.post('handoff', {})
  assert.equal(response.ok, false)
  assert.equal(response.error.code, 'handoff-unavailable')
  assert.match(response.error.message, /Windows/)
  const after = chat.getSnapshot()
  assert.equal(after.phase, 'ready', 'the refusal must not disconnect the conversation')
  assert.equal(after.sessionId, before.sessionId)
  assert.equal(chat.getProcessActive(), true, 'the ACP child keeps running')
})

test('handoff waits for the real child exit, clears state and returns the exact command', async t => {
  const root = fixtureRoot('dsh-acp-handoff-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, "alpha it's project")
  const fixture = offlineFixture(root, ['--exit-delay=250'])
  const executable = join(root, "agy bin", "it's agy")
  fixture.config.real.command = executable
  const chat = new AntigravityChat(fixture.config, () => [{ path: project, title: 'alpha' }])
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())

  const connected = await app.post('connect', { directory: project })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const sessionId = connected.value.sessionId
  assert.equal(typeof sessionId, 'string')

  const startedAt = Date.now()
  const response = await app.post('handoff', {})
  const elapsed = Date.now() - startedAt
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.deepEqual(response.value, {
    command: `cd '${project.replace(/'/g, "'\\''")}' && '${executable.replace(/'/g, "'\\''")}' --conversation ${sessionId}`,
    cwd: project,
    sessionId,
    project,
  })
  assert.ok(elapsed >= 200, `handoff returned before the delayed child exit (${elapsed} ms)`)

  const lifecycle = tracedLifecycle(fixture.trace)
  assert.deepEqual(lifecycle.map(entry => entry.event), ['start', 'exit'], 'the response must follow the observed exit')
  assert.ok(lifecycle[1].at <= Date.now())

  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.phase, 'idle')
  assert.equal(snapshot.sessionId, null)
  assert.equal(snapshot.directory, null)
  const notices = snapshot.transcript.filter(entry => entry.kind === 'notice').map(entry => entry.text)
  assert.deepEqual(notices.slice(-2), ['disconnected', 'handoff'])
})

test('handoff refuses a working turn, a pending permission and a disconnected page', async t => {
  const root = fixtureRoot('dsh-acp-handoff-busy-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root)
  fixture.config.real.command = '/opt/agy'
  const chat = new AntigravityChat(fixture.config, () => [{ path: project, title: 'alpha' }])
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())

  assert.equal((await app.post('handoff', {})).error.code, 'not-connected')
  assert.equal((await app.post('connect', { directory: project })).ok, true)

  assert.equal((await app.post('send', { text: 'still working' })).ok, true)
  const working = await app.post('handoff', {})
  assert.equal(working.ok, false)
  assert.equal(working.error.code, 'busy')
  assert.match(working.error.message, /answering/)

  await waitFor(() => chat.getSnapshot().permission !== null)
  const pending = await app.post('handoff', {})
  assert.equal(pending.ok, false)
  assert.equal(pending.error.code, 'busy')
  assert.match(pending.error.message, /permission/)

  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
})

test('handoff refuses while an option change is being applied', async t => {
  const root = fixtureRoot('dsh-acp-handoff-option-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const script = slowOptionAgent(root)
  const config = normalizeConfig({ mode: 'offline', offline: { script }, real: { command: '/opt/agy' } })
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'alpha' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  const changing = app.post('config-option', { configId: 'model', value: 'B' })
  await sleep(60)
  const refused = await app.post('handoff', {})
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'busy')
  assert.match(refused.error.message, /option/)
  assert.equal((await changing).ok, true)
})

test('handoff refuses while a session operation is in flight', async t => {
  const root = fixtureRoot('dsh-acp-handoff-sessionop-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root, ['--list-delay=800'])
  fixture.config.real.command = '/opt/agy'
  const chat = new AntigravityChat(fixture.config, () => [{ path: project, title: 'alpha' }])
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())

  const listing = app.post('sessions', { directory: project })
  listing.catch(() => {})
  await waitFor(() => chat.getProcessActive())
  const refused = await app.post('handoff', {})
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'busy')
  assert.match(refused.error.message, /session operation/)
  assert.equal((await listing).ok, true)
})

test('handoff refuses while a saved history view is open', async t => {
  const root = fixtureRoot('dsh-acp-handoff-history-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root)
  fixture.config.real.command = '/opt/agy'
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const id = await store.appendUser({ project, nativeSessionId: 'native-history', text: 'saved row' })
  const chat = new AntigravityChat(fixture.config, () => [{ path: project, title: 'alpha' }], store)
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  assert.equal((await app.post('history/open', { id })).ok, true)
  const refused = await app.post('handoff', {})
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'busy')
  assert.match(refused.error.message, /history view/)
  assert.equal((await app.post('history/close', {})).ok, true)
})

test('handoff needs the configured absolute real.command', async t => {
  const root = fixtureRoot('dsh-acp-handoff-command-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root)
  const chat = new AntigravityChat(fixture.config, () => [{ path: project, title: 'alpha' }])
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  const refused = await app.post('handoff', {})
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'real-command-missing')
})

test('verification-required replies without a usable HTTPS link surface an inline terminal handoff action', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = source.indexOf('// #region inline-links')
  const end = source.indexOf('// #endregion inline-links')
  assert.ok(start >= 0 && end > start, 'client.js must expose the inline-links region')
  const helpers = new Function(
    'h',
    `${source.slice(start, end)}; return { needsTerminalVerification }`,
  )(() => null)

  assert.equal(helpers.needsTerminalVerification({ kind: 'agent', streaming: false, text: '⚠ Verification Required' }), true)
  assert.equal(helpers.needsTerminalVerification({ kind: 'agent', streaming: false, text: 'Verify your account to continue.' }), true)
  assert.equal(helpers.needsTerminalVerification({
    kind: 'agent',
    streaming: false,
    text: '',
    error: 'HTTP 403 VALIDATION_REQUIRED: https://accounts.google.com/v3/signin/continue?<redacted>',
  }), true)
  assert.equal(helpers.needsTerminalVerification({
    kind: 'acp-notice',
    severity: 'warning',
    title: 'Verification Required',
    description: 'Please verify your account in your browser to continue.',
  }), true)

  // Already has a usable link, is still streaming, or is a long normal reply discussing verification.
  assert.equal(helpers.needsTerminalVerification({
    kind: 'agent',
    streaming: false,
    text: 'Verification Required: https://accounts.google.com/v3/signin/continue?hl=en',
  }), false)
  assert.equal(helpers.needsTerminalVerification({ kind: 'agent', streaming: true, text: '⚠ Verification Required' }), false)
  assert.equal(helpers.needsTerminalVerification({
    kind: 'agent',
    streaming: false,
    text: `Here is how Verification Required works in detail: ${'a'.repeat(300)}`,
  }), false)
  assert.equal(helpers.needsTerminalVerification({ kind: 'user', text: 'Verification Required' }), false)

  // UI wiring reuses the existing Linux-only handoff confirmation flow without adding routes.
  assert.match(source, /className: 'dsh-agchat-verify-handoff'/)
  assert.match(source, /onHandoff: connected && snapshot\?\.platform === 'linux' \? transcriptEntryActions\.handoff : null/)
  assert.match(source, /handoff: \(\) => \{[\s\S]{0,160}setHandoffConfirm\(true\)/)
  assert.match(source, /t\(onHandoff \? 'handoff\.verifyHint' : 'handoff\.verifyHintNoTerminal'\)/)
})

function versionedHandoffAgent(root, filename, agentInfo) {
  const script = join(root, filename)
  writeFileSync(script, `let buffer = ''
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n') }
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  for (;;) {
    const index = buffer.indexOf('\\n')
    if (index < 0) break
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id === undefined) continue
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: ${JSON.stringify(agentInfo)}, agentCapabilities: { promptCapabilities: {}, sessionCapabilities: {} } } })
    } else if (message.method === 'session/new') {
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'ver-session-1' } })
    } else {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unsupported' } })
    }
  }
})
`)
  return script
}

test('handoff adds --no-server only when Antigravity ACP Server reports 1.6.0 or later', async t => {
  const root = fixtureRoot('dsh-acp-handoff-noserver-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')

  for (const [label, agentInfo, expectNoServer] of [
    ['agy-1.6.0.mjs', { name: 'Antigravity ACP Server', version: '1.6.0' }, true],
    ['agy-1.6.1.mjs', { name: 'Antigravity ACP Server', version: '1.6.1' }, true],
    ['agy-1.5.32.mjs', { name: 'Antigravity ACP Server', version: '1.5.32' }, false],
    ['other-2.0.0.mjs', { name: 'Other Agent', version: '2.0.0' }, false],
  ]) {
    const script = versionedHandoffAgent(root, label, agentInfo)
    const config = normalizeConfig({ mode: 'offline', offline: { script }, real: { command: '/opt/agy' } })
    const chat = new AntigravityChat(config, () => [{ path: project, title: 'alpha' }])
    const app = await startApp(chat, config)
    try {
      assert.equal((await app.post('connect', { directory: project })).ok, true, label)
      const response = await app.post('handoff', {})
      assert.equal(response.ok, true, `${label}: ${JSON.stringify(response)}`)
      const expectedFlags = expectNoServer ? '--no-server --conversation' : '--conversation'
      assert.equal(response.value.command, `cd '${project}' && '/opt/agy' ${expectedFlags} ver-session-1`, label)
    } finally {
      await app.close()
    }
  }
})
