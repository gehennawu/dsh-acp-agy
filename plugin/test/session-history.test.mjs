import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore } from '../host/history-store.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'
import { MAX_LISTED_SESSIONS, MAX_LIST_PAGES } from '../host/session-history.js'

/**
 * Session-history contract tests.
 *
 * Every child process here is the bundled offline stand-in. The tests pin the
 * contract the browser half relies on: a scoped, bounded `session/list`; a
 * `session/resume` that re-verifies the id and adopts exactly that session;
 * failure paths that never fall through to `session/new`; and one serialized
 * child at a time. No real agent, account, network or credential is involved.
 */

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
 * Create one isolated fixture root.
 * @param {string} prefix - temp directory prefix.
 * @returns {string} real temporary directory.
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
 * Build an offline config that isolates fixture history and trace output.
 * @param {string} root - fixture root.
 * @param {string[]} [extra] - extra fixture arguments.
 * @returns {{config: object, state: string, trace: string}} config and fixture files.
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
 * Build the workspace registry seam for one chat object.
 * @param {Array<{path: string, title?: string}>} projects - registered projects.
 * @returns {() => Array<{path: string, title: string}>} workspace list.
 */
function workspaces(projects) {
  return () => projects.map(project => ({ path: project.path, title: project.title ?? 'Project' }))
}

/**
 * Serve the registered chat routes over a real HTTP listener.
 * @param {AntigravityChat} chat - chat state machine.
 * @param {object} config - normalized config.
 * @returns {Promise<{base: string, post: Function, get: Function, close: Function}>} running app.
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
    async post(path, payload) {
      const response = await fetch(`${base}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(path === 'send' ? sendBody(payload) : payload),
      })
      return response.json()
    },
    async get(path) {
      return (await fetch(`${base}/${path}`)).json()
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
 * Read the request messages recorded by the stand-in.
 * @param {string} path - trace file path.
 * @returns {Array<{pid: number, type: string, method: string, params: unknown}>} traced requests.
 */
function tracedRequests(path) {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line))
    .filter(entry => entry.type === 'request')
}

/**
 * Build an isolated app for lifecycle tests.
 * @param {import('node:test').TestContext} t - test context for cleanup.
 * @param {string} prefix - fixture root prefix.
 * @param {string[]} [extra] - extra fixture arguments.
 * @returns {Promise<{root: string, project: string, config: object, state: string, trace: string, chat: AntigravityChat, app: object}>} app facts.
 */
async function lifecycleApp(t, prefix, extra = []) {
  const root = fixtureRoot(prefix)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root, extra)
  const chat = new AntigravityChat(fixture.config, workspaces([{ path: project }]))
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())
  return { root, project, ...fixture, chat, app }
}

test('session setup surfaces only this agent’s display names on an authentication error', async t => {
  const { app, project, trace } = await lifecycleApp(t, 'agy-acp-auth-', ['--auth-required', '--auth-methods'])
  const expected = { code: 'auth-required', message: 'Authentication required', authMethods: ['Fixture Sign-in'] }
  assert.deepEqual(await app.post('connect', { directory: project }), { ok: false, error: expected })
  const snapshot = (await app.get('state')).value
  assert.equal(snapshot.phase, 'error')
  assert.deepEqual(snapshot.error, expected)
  assert.equal(snapshot.sessionId, null)
  assert.deepEqual(tracedRequests(trace).map(request => request.method), ['initialize', 'session/new'])
})

test('native listing reports authentication without guessing a method or issuing a prompt', async t => {
  const { app, project, trace } = await lifecycleApp(t, 'agy-acp-auth-list-', ['--auth-required'])
  assert.deepEqual(await app.post('sessions', { directory: project }), {
    ok: false, error: { code: 'auth-required', message: 'Authentication required', authMethods: [] },
  })
  assert.deepEqual(tracedRequests(trace).map(request => request.method), ['initialize', 'session/list'])
})

test('additional roots require registration, negotiation and fresh confirmation on native resume', async t => {
  const root = fixtureRoot('agy-acp-roots-')
  const project = projectDirectory(root, 'primary')
  const extra = projectDirectory(root, 'extra')
  const foreign = projectDirectory(root, 'unregistered')
  const fixture = offlineFixture(root, ['--additional-directories'])
  const chat = new AntigravityChat(fixture.config, workspaces([{ path: project }, { path: extra }]))
  const app = await startApp(chat, fixture.config)
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }) })
  for (const roots of [[foreign], [extra, extra], [project]]) {
    const rejected = await app.post('connect', { directory: project, additionalDirectories: roots })
    assert.equal(rejected.error.code, 'additional-directories-invalid')
  }
  assert.equal(tracedRequests(fixture.trace).length, 0)
  const created = await app.post('connect', { directory: project, additionalDirectories: [extra] })
  assert.equal(created.ok, true)
  const sessionId = created.value.sessionId
  assert.deepEqual(created.value.additionalDirectories, [extra])
  await app.post('disconnect', {})
  const listed = await app.post('sessions', { directory: project })
  assert.deepEqual(listed.value.sessions[0].additionalDirectories, [extra])
  const refused = await app.post('resume', { directory: project, sessionId })
  assert.equal(refused.error.code, 'additional-directories-changed')
  assert.equal(tracedRequests(fixture.trace).some(request => request.method === 'session/resume'), false)
  const resumed = await app.post('resume', { directory: project, sessionId, additionalDirectories: [extra] })
  assert.equal(resumed.ok, true)
  assert.deepEqual(resumed.value.additionalDirectories, [extra])
  assert.deepEqual(tracedRequests(fixture.trace).find(request => request.method === 'session/resume').params.additionalDirectories, [extra])
  const resumedPid = tracedRequests(fixture.trace).find(request => request.method === 'session/resume').pid
  await app.post('disconnect', {})
  await waitFor(() => tracedProcesses(fixture.trace).some(entry => entry.pid === resumedPid && entry.event === 'exit'))
})

test('additional roots do not silently open a single-root session on an unsupported agent', async t => {
  const root = fixtureRoot('agy-acp-roots-unsupported-')
  const project = projectDirectory(root, 'primary')
  const extra = projectDirectory(root, 'extra')
  const fixture = offlineFixture(root)
  const chat = new AntigravityChat(fixture.config, workspaces([{ path: project }, { path: extra }]))
  t.after(() => { chat.dispose(); rmSync(root, { recursive: true, force: true }) })
  const rejected = await chat.connect(project, { additionalDirectories: [extra] })
  assert.equal(rejected.error.code, 'additional-directories-unsupported')
  assert.deepEqual(tracedRequests(fixture.trace).map(request => request.method), ['initialize'])
})

test('idle resume reapplies the explicitly selected roots without relying on the browser', async t => {
  const root = fixtureRoot('agy-acp-roots-idle-')
  const project = projectDirectory(root, 'primary')
  const extra = projectDirectory(root, 'extra')
  const { config, trace } = offlineFixture(root, ['--additional-directories'])
  config.idleTimeoutMs = 150
  const chat = new AntigravityChat(config, workspaces([{ path: project }, { path: extra }]))
  t.after(() => { chat.dispose(); rmSync(root, { recursive: true, force: true }) })
  assert.equal((await chat.connect(project, { additionalDirectories: [extra] })).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  await waitFor(() => chat.getSnapshot().idleSession?.sessionId === sessionId)
  assert.deepEqual(chat.getSnapshot().idleSession.additionalDirectories, [extra])
  assert.equal((await chat.resumeSession(project, sessionId)).ok, true)
  assert.deepEqual(tracedRequests(trace).find(request => request.method === 'session/resume').params.additionalDirectories, [extra])
  chat.disconnect()
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length === 2)
})

/**
 * Read the process lifecycle events recorded by the stand-in.
 * @param {string} path - trace file path.
 * @returns {Array<{pid: number, type: string, event: string, at: number}>} lifecycle events.
 */
function tracedProcesses(path) {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line))
    .filter(entry => entry.type === 'process')
}

/**
 * Count the sessions persisted by the stand-in.
 * @param {string} path - history file path.
 * @returns {number} session count.
 */
function persistedSessionCount(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return Object.keys(parsed.sessions ?? {}).length
  } catch {
    return 0
  }
}

/**
 * Let the fixture record the session title from one prompt.
 * @param {AntigravityChat} chat - connected chat.
 * @param {string} text - first user message.
 * @returns {Promise<void>} resolution after the turn completes.
 */
async function runFirstTurn(chat, text) {
  assert.equal(chat.send({ text }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal(chat.choosePermission('allow-once').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
}

test('session listing is scoped, bounded and never creates a session', async t => {
  const root = fixtureRoot('dsh-acp-sessions-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, state, trace } = offlineFixture(root)
  const registered = workspaces([{ path: project, title: 'Alpha' }])

  const creator = new AntigravityChat(config, registered)
  const connected = await creator.connect(project)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const sessionId = creator.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')
  creator.disconnect()
  creator.dispose()
  assert.equal(persistedSessionCount(state), 1)

  writeFileSync(trace, '')
  const chat = new AntigravityChat(config, registered)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const listed = await app.post('sessions', { directory: project })
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.equal(listed.value.canResume, true)
  assert.equal(listed.value.sessions.length, 1)
  assert.deepEqual(Object.keys(listed.value.sessions[0]).sort(), ['id', 'title', 'updatedAt'])
  assert.equal(listed.value.sessions[0].id, sessionId)
  assert.equal(typeof listed.value.sessions[0].title, 'string')
  assert.equal(Number.isNaN(Date.parse(listed.value.sessions[0].updatedAt)), false)

  // A listing spawns a short-lived child but not a conversation.
  assert.equal(chat.getSnapshot().phase, 'idle')
  assert.equal(chat.getSnapshot().sessionId, null)
  const requests = tracedRequests(trace)
  assert.deepEqual(requests.map(entry => entry.method), ['initialize', 'session/list'])
  assert.equal(requests[1].params.cwd, project)
  assert.equal(persistedSessionCount(state), 1)
})

test('resume continues the same native session without replay or a prompt', async t => {
  const root = fixtureRoot('dsh-acp-resume-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, state, trace } = offlineFixture(root)
  const registered = workspaces([{ path: project, title: 'Alpha' }])

  const creator = new AntigravityChat(config, registered)
  assert.equal((await creator.connect(project)).ok, true)
  await runFirstTurn(creator, 'first message')
  const sessionId = creator.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')
  creator.disconnect()
  creator.dispose()
  assert.equal(persistedSessionCount(state), 1)

  writeFileSync(trace, '')
  const chat = new AntigravityChat(config, registered)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const resumed = await app.post('resume', { directory: project, sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.phase, 'ready')
  assert.equal(resumed.value.sessionId, sessionId)
  assert.equal(resumed.value.directory, project)
  assert.equal(resumed.value.mode, 'offline')
  assert.equal(resumed.value.error, null)
  assert.deepEqual(resumed.value.transcript, [])
  assert.equal(resumed.value.agent.name, 'offline-acp-stand-in')
  assert.equal(resumed.value.protocolVersion, 1)
  assert.equal(resumed.value.capabilities.image, true)
  assert.deepEqual(resumed.value.commands.map(item => item.name), ['fixture-plan', 'fixture-review'])
  assert.equal(resumed.value.options.find(item => item.kind === 'model').currentValue, 'Fixture A')

  const resumeRequests = tracedRequests(trace)
  assert.deepEqual(resumeRequests.map(entry => entry.method), ['initialize', 'session/list', 'session/resume'])
  assert.deepEqual(resumeRequests[2].params, { sessionId, cwd: project, mcpServers: [] })
  assert.equal(resumeRequests.some(entry => entry.method === 'session/new'), false)
  assert.equal(resumeRequests.some(entry => entry.method === 'session/prompt'), false)
  assert.equal(resumeRequests.some(entry => entry.method === 'session/load'), false)

  const sent = await app.post('send', { text: 'continue please' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal(sent.value.phase, 'working')
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const stateAfter = await app.get('state')
  const turn = stateAfter.value.transcript.find(entry => entry.kind === 'agent')
  assert.match(turn.text, new RegExp(`Session: ${sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  const prompts = tracedRequests(trace).filter(entry => entry.method === 'session/prompt')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].params.sessionId, sessionId)
  assert.equal(resumeRequests.length + 1, tracedRequests(trace).length)
})

test('invalid, foreign and malformed session ids fail closed without a new session', async t => {
  const root = fixtureRoot('dsh-acp-invalid-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = projectDirectory(root, 'alpha')
  const beta = projectDirectory(root, 'beta')
  const { config, state, trace } = offlineFixture(root)
  const registered = workspaces([{ path: alpha, title: 'Alpha' }, { path: beta, title: 'Beta' }])

  const creator = new AntigravityChat(config, registered)
  assert.equal((await creator.connect(alpha)).ok, true)
  const sessionId = creator.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')
  creator.disconnect()
  creator.dispose()

  writeFileSync(trace, '')
  const chat = new AntigravityChat(config, registered)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const foreign = await app.post('resume', { directory: beta, sessionId })
  assert.equal(foreign.ok, false)
  assert.equal(foreign.error.code, 'session-not-found')
  const unknown = await app.post('resume', { directory: alpha, sessionId: 'not-a-session' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'session-not-found')
  const malformed = await app.post('resume', { directory: alpha, sessionId: 42 })
  assert.equal(malformed.ok, false)
  assert.equal(malformed.error.code, 'session-invalid')
  const missing = await app.post('resume', { directory: alpha })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'session-invalid')
  const blank = await app.post('resume', { directory: alpha, sessionId: '   ' })
  assert.equal(blank.ok, false)
  assert.equal(blank.error.code, 'session-invalid')
  const unregistered = await app.post('resume', { directory: join(root, 'missing'), sessionId })
  assert.equal(unregistered.ok, false)
  assert.equal(unregistered.error.code, 'project-invalid')
  const nonCanonical = await app.post('resume', { directory: `${alpha}/`, sessionId })
  assert.equal(nonCanonical.ok, false)
  assert.equal(nonCanonical.error.code, 'project-invalid')

  assert.equal(chat.getSnapshot().phase, 'idle')
  assert.equal(chat.getSnapshot().sessionId, null)
  assert.equal(persistedSessionCount(state), 1)
  const requests = tracedRequests(trace)
  assert.deepEqual(requests.map(entry => entry.method), ['initialize', 'session/list', 'initialize', 'session/list'])
  for (const method of ['session/new', 'session/resume', 'session/prompt', 'session/load']) {
    assert.equal(requests.some(entry => entry.method === method), false, `${method} must not run on failure`)
  }
})

test('percent-encoded cwds are validated by canonical identity, not by prefix', async t => {
  const root = fixtureRoot('dsh-acp-encoded-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = projectDirectory(root, 'My Project')
  const beta = projectDirectory(root, 'My Project Extra')
  const { config, state, trace } = offlineFixture(root)
  const registered = workspaces([{ path: alpha, title: 'Alpha' }, { path: beta, title: 'Beta' }])

  const creator = new AntigravityChat(config, registered)
  assert.equal((await creator.connect(alpha)).ok, true)
  const alphaId = creator.getSnapshot().sessionId
  creator.disconnect()
  assert.equal((await creator.connect(beta)).ok, true)
  const betaId = creator.getSnapshot().sessionId
  creator.disconnect()
  creator.dispose()

  writeFileSync(trace, '')
  const chat = new AntigravityChat(config, registered)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const alphaList = await app.post('sessions', { directory: alpha })
  assert.equal(alphaList.ok, true, JSON.stringify(alphaList))
  assert.deepEqual(alphaList.value.sessions.map(item => item.id), [alphaId])
  const betaList = await app.post('sessions', { directory: beta })
  assert.deepEqual(betaList.value.sessions.map(item => item.id), [betaId])

  const mismatched = await app.post('resume', { directory: alpha, sessionId: betaId })
  assert.equal(mismatched.ok, false)
  assert.equal(mismatched.error.code, 'session-not-found')

  const resumed = await app.post('resume', { directory: alpha, sessionId: alphaId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.sessionId, alphaId)
  assert.equal(resumed.value.directory, alpha)
  assert.equal(tracedRequests(trace).some(entry => entry.method === 'session/new'), false)
})

test('unsupported list or resume capabilities are reported, not worked around', async t => {
  const root = fixtureRoot('dsh-acp-unsupported-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')

  {
    const fixture = offlineFixture(root, ['--no-list'])
    const chat = new AntigravityChat(fixture.config, workspaces([{ path: project }]))
    const app = await startApp(chat, fixture.config)
    try {
      const listed = await app.post('sessions', { directory: project })
      assert.equal(listed.ok, false)
      assert.equal(listed.error.code, 'list-unsupported')
      const resumed = await app.post('resume', { directory: project, sessionId: 'anything' })
      assert.equal(resumed.ok, false)
      assert.equal(resumed.error.code, 'list-unsupported')
      const requests = tracedRequests(fixture.trace)
      assert.deepEqual(requests.map(entry => entry.method), ['initialize', 'initialize'])
    } finally {
      await app.close()
    }
  }

  {
    const fixture = offlineFixture(root, ['--no-resume'])
    const chat = new AntigravityChat(fixture.config, workspaces([{ path: project }]))
    const app = await startApp(chat, fixture.config)
    try {
      const listed = await app.post('sessions', { directory: project })
      assert.equal(listed.ok, true, JSON.stringify(listed))
      assert.equal(listed.value.canResume, false)
      const resumed = await app.post('resume', { directory: project, sessionId: 'anything' })
      assert.equal(resumed.ok, false)
      assert.equal(resumed.error.code, 'resume-unsupported')
      assert.equal(tracedRequests(fixture.trace).some(entry => entry.method === 'session/resume'), false)
    } finally {
      await app.close()
    }
  }
})

test('session operations serialize and teardown aborts the in-flight child', async t => {
  const root = fixtureRoot('dsh-acp-race-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, trace } = offlineFixture(root)
  const registered = workspaces([{ path: project }])
  const chat = new AntigravityChat(config, registered)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const connectedRequests = tracedRequests(trace).length
  const listing = await app.post('sessions', { directory: project })
  assert.equal(listing.ok, false)
  assert.equal(listing.error.code, 'busy')
  const resuming = await app.post('resume', { directory: project, sessionId: 'anything' })
  assert.equal(resuming.ok, false)
  assert.equal(resuming.error.code, 'busy')
  assert.equal(tracedRequests(trace).length, connectedRequests)
  chat.disconnect()

  const pending = chat.listSessions(project)
  const competingResume = await chat.resumeSession(project, 'anything')
  assert.equal(competingResume.ok, false)
  assert.equal(competingResume.error.code, 'busy')
  const competingConnect = await chat.connect(project)
  assert.equal(competingConnect.ok, false)
  assert.equal(competingConnect.error.code, 'busy')
  const listed = await pending
  assert.equal(listed.ok, true, JSON.stringify(listed))

  const interrupted = chat.listSessions(project)
  assert.equal(chat.disconnect().ok, true)
  const aborted = await interrupted
  assert.equal(aborted.ok, false)
  assert.equal(aborted.error.code, 'not-connected')
  assert.equal(chat.getSnapshot().phase, 'idle')
  assert.equal(chat.getSnapshot().sessionId, null)

  const reconnected = await chat.connect(project)
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected))
  chat.disconnect()
  const interruptedResume = chat.resumeSession(project, 'not-a-session')
  assert.equal(chat.disconnect().ok, true)
  const abortedResume = await interruptedResume
  assert.equal(abortedResume.ok, false)
  assert.equal(abortedResume.error.code, 'not-connected')
  assert.equal(chat.getSnapshot().phase, 'idle')
  assert.equal(chat.getSnapshot().sessionId, null)

  const reconnectedAgain = await chat.connect(project)
  assert.equal(reconnectedAgain.ok, true, JSON.stringify(reconnectedAgain))
  chat.disconnect()
})

test('listing pagination is bounded and stops at the session cap', async t => {
  const root = fixtureRoot('dsh-acp-pages-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, trace } = offlineFixture(root, ['--seed=55', '--page-size=7'])
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const listed = await app.post('sessions', { directory: project })
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.equal(listed.value.canResume, true)
  assert.equal(listed.value.sessions.length, MAX_LISTED_SESSIONS)
  assert.equal(new Set(listed.value.sessions.map(item => item.id)).size, MAX_LISTED_SESSIONS)
  for (const item of listed.value.sessions) assert.match(item.title, /^Seeded session /)
  const pages = tracedRequests(trace).filter(entry => entry.method === 'session/list')
  assert.ok(pages.length > 1, 'the fixture should have returned multiple pages')
  assert.ok(pages.length <= MAX_LIST_PAGES, `asked for ${pages.length} pages, cap is ${MAX_LIST_PAGES}`)
  assert.equal(pages[0].params.cwd, project)
  assert.equal('cursor' in pages[0].params, false)
  assert.equal(typeof pages[1].params.cursor, 'string')
})

test('a one-shot listing child is observed exiting before the next launch', async t => {
  const root = fixtureRoot('dsh-acp-exit-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  // The stand-in lingers after SIGTERM, so an unwaited close would let the next
  // child start first. Overlapping 1.5.17 processes can resume each other's
  // sessions, so the Host must wait for the observed exit event.
  const { config, trace } = offlineFixture(root, ['--exit-delay=250'])
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await app.post('sessions', { directory: project })).ok, true)
  assert.equal((await app.post('sessions', { directory: project })).ok, true)
  await waitFor(() => tracedProcesses(trace).length >= 4)
  const lifecycle = tracedProcesses(trace)
  assert.deepEqual(lifecycle.map(entry => entry.event), ['start', 'exit', 'start', 'exit'])
  assert.equal(lifecycle[0].pid, lifecycle[1].pid)
  assert.equal(lifecycle[2].pid, lifecycle[3].pid)
  assert.notEqual(lifecycle[0].pid, lifecycle[2].pid)
})

test('a live disconnect holds the reap barrier before the next listing', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-live-list-', ['--exit-delay=250'])
  assert.equal((await fixture.chat.connect(fixture.project)).ok, true)
  assert.equal(fixture.chat.disconnect().ok, true)
  const listed = await fixture.app.post('sessions', { directory: fixture.project })
  assert.equal(listed.ok, true, JSON.stringify(listed))
  await waitFor(() => tracedProcesses(fixture.trace).length >= 4)
  const lifecycle = tracedProcesses(fixture.trace)
  assert.deepEqual(lifecycle.map(entry => entry.event), ['start', 'exit', 'start', 'exit'])
  assert.equal(lifecycle[0].pid, lifecycle[1].pid)
  assert.notEqual(lifecycle[0].pid, lifecycle[2].pid)
})

test('a live disconnect holds the reap barrier before the next connect', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-live-connect-', ['--exit-delay=250'])
  assert.equal((await fixture.chat.connect(fixture.project)).ok, true)
  assert.equal(fixture.chat.disconnect().ok, true)
  const reconnected = await fixture.chat.connect(fixture.project)
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected))
  fixture.chat.disconnect()
  await waitFor(() => tracedProcesses(fixture.trace).length >= 4)
  const lifecycle = tracedProcesses(fixture.trace)
  assert.deepEqual(lifecycle.map(entry => entry.event), ['start', 'exit', 'start', 'exit'])
  assert.equal(lifecycle[0].pid, lifecycle[1].pid)
  assert.notEqual(lifecycle[0].pid, lifecycle[2].pid)
})

test('a live disconnect holds the reap barrier before the next resume', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-live-resume-', ['--exit-delay=250'])
  assert.equal((await fixture.chat.connect(fixture.project)).ok, true)
  const sessionId = fixture.chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')
  fixture.chat.disconnect()
  await waitFor(() => tracedProcesses(fixture.trace).length >= 2)
  writeFileSync(fixture.trace, '')
  assert.equal((await fixture.chat.connect(fixture.project)).ok, true)
  fixture.chat.disconnect()
  const resumed = await fixture.chat.resumeSession(fixture.project, sessionId)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  const beforeExit = tracedProcesses(fixture.trace)
  assert.deepEqual(beforeExit.map(entry => entry.event), ['start', 'exit', 'start'])
  assert.equal(beforeExit[0].pid, beforeExit[1].pid)
  assert.notEqual(beforeExit[0].pid, beforeExit[2].pid)
  fixture.chat.disconnect()
  await waitFor(() => tracedProcesses(fixture.trace).length >= 4)
})

test('disconnect during a listing keeps the barrier until that child exits', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-abort-barrier-', ['--exit-delay=300', '--list-delay=500'])
  const pending = fixture.chat.listSessions(fixture.project)
  await waitFor(() => tracedProcesses(fixture.trace).some(entry => entry.event === 'start'))
  assert.equal(fixture.chat.disconnect().ok, true)
  const aborted = await pending
  assert.equal(aborted.ok, false)
  assert.equal(aborted.error.code, 'not-connected')
  const reconnected = await fixture.chat.connect(fixture.project)
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected))
  fixture.chat.disconnect()
  await waitFor(() => tracedProcesses(fixture.trace).length >= 4)
  const lifecycle = tracedProcesses(fixture.trace)
  assert.deepEqual(lifecycle.map(entry => entry.event), ['start', 'exit', 'start', 'exit'])
  assert.equal(lifecycle[0].pid, lifecycle[1].pid)
  assert.notEqual(lifecycle[0].pid, lifecycle[2].pid)
})

test('a teardown timeout fails closed until the child really exits', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-teardown-timeout-', ['--exit-delay=1500'])
  fixture.config.teardownTimeoutMs = 100
  const first = await fixture.app.post('sessions', { directory: fixture.project })
  assert.equal(first.ok, true, JSON.stringify(first))
  const blocked = await fixture.app.post('sessions', { directory: fixture.project })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'busy')
  assert.equal(tracedProcesses(fixture.trace).filter(entry => entry.event === 'start').length, 1)

  await waitFor(() => tracedProcesses(fixture.trace).some(entry => entry.event === 'exit'), 4000)
  const third = await fixture.app.post('sessions', { directory: fixture.project })
  assert.equal(third.ok, true, JSON.stringify(third))
  const lifecycle = tracedProcesses(fixture.trace)
  const events = lifecycle.map(entry => entry.event)
  const firstStart = events.indexOf('start')
  const firstExit = events.indexOf('exit')
  const secondStart = events.indexOf('start', firstStart + 1)
  assert.ok(firstExit !== -1 && secondStart !== -1 && firstExit < secondStart)
  await waitFor(() => tracedProcesses(fixture.trace).filter(entry => entry.event === 'exit').length >= 2, 4000)
})

test('host closes idle ACP child via disconnect while preserving sessionId and transcript for /resume', async t => {
  const root = fixtureRoot('dsh-acp-idle-disconnect-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, trace } = offlineFixture(root)
  config.idleTimeoutMs = 120
  const registered = workspaces([{ path: project, title: 'Alpha' }])
  const chat = new AntigravityChat(config, registered)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const originalSessionId = chat.getSnapshot().sessionId
  assert.equal(typeof originalSessionId, 'string')

  // An active turn / waiting permission must NOT be idle-disconnected even past idleTimeoutMs.
  assert.equal(chat.send({ text: 'first turn' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(chat.getSnapshot().phase, 'working')
  assert.ok(chat.getSnapshot().permission !== null)

  assert.equal(chat.choosePermission('allow-once').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const readyTranscriptCount = chat.getSnapshot().transcript.length
  assert.ok(readyTranscriptCount >= 2)

  // Once idle in `ready`, the host auto-calls disconnect(), keeping transcript and idleSession.
  await waitFor(() => chat.getSnapshot().phase === 'idle', 4000)
  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'exit'), 4000)
  const idleView = chat.getSnapshot()
  assert.equal(idleView.sessionId, null)
  assert.deepEqual(idleView.idleSession, {
    sessionId: originalSessionId,
    directory: project,
    title: null,
  })
  assert.equal(idleView.transcript.at(-1).text, 'disconnected')
  assert.ok(idleView.transcript.length > readyTranscriptCount)

  // Continuing via /resume reconnects to the original native session without losing prior turns.
  const resumed = await app.post('resume', { directory: project, sessionId: originalSessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.phase, 'ready')
  assert.equal(resumed.value.sessionId, originalSessionId)
  assert.equal(resumed.value.idleSession, null)
  assert.equal(resumed.value.transcript.some(entry => entry.kind === 'user' && entry.text === 'first turn'), true)
  assert.equal(resumed.value.transcript.some(entry => entry.kind === 'notice' && entry.text === 'disconnected'), false)
  assert.equal(tracedRequests(trace).some(entry => entry.method === 'session/resume'), true)
  assert.equal(tracedRequests(trace).filter(entry => entry.method === 'session/new').length, 1)

  // Prevent timer firing again before explicit manual disconnect, then verify manual disconnect clears idleSession.
  assert.equal(chat.disconnect().ok, true)
  const manualAfter = chat.getSnapshot()
  assert.equal(manualAfter.phase, 'idle')
  assert.equal(manualAfter.idleSession, null)
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length >= 2, 4000)
})

test('idle resume restores the confirmed model and mode before the next prompt', async t => {
  const root = fixtureRoot('dsh-acp-idle-options-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, state, trace } = offlineFixture(root)
  config.idleTimeoutMs = 250
  config.defaultMode = 'accept-edits'
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  assert.equal((await app.post('config-option', { configId: 'model', value: 'Fixture B' })).ok, true)
  assert.equal((await app.post('config-option', { configId: 'mode', value: 'plan' })).ok, true)
  await waitFor(() => chat.getSnapshot().idleSession !== null)
  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'exit'))

  // Simulate a native resume that advertises different current selections.
  const stored = JSON.parse(readFileSync(state, 'utf8'))
  Object.assign(stored.sessions[sessionId], { model: 'Fixture A', mode: 'default' })
  writeFileSync(state, JSON.stringify(stored))

  const resumed = await app.post('resume', { directory: project, sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.options.find(option => option.kind === 'model').currentValue, 'Fixture B')
  assert.equal(resumed.value.options.find(option => option.kind === 'mode').currentValue, 'plan')
  assert.equal((await app.post('send', { text: 'continue' })).ok, true)
  await waitFor(() => tracedRequests(trace).some(entry => entry.method === 'session/prompt'))
  const requests = tracedRequests(trace)
  assert.deepEqual(requests.slice(requests.findIndex(entry => entry.method === 'session/resume') + 1).map(entry => entry.method), [
    'session/set_config_option', 'session/set_config_option', 'session/prompt',
  ])
})

test('missing and rejected idle options block prompts until current settings are acknowledged', async t => {
  const root = fixtureRoot('dsh-acp-idle-option-reject-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, state, trace } = offlineFixture(root, ['--hide-resumed-model-b', '--reject-resumed-mode'])
  config.idleTimeoutMs = 250
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  assert.equal((await app.post('config-option', { configId: 'model', value: 'Fixture B' })).ok, true)
  assert.equal((await app.post('config-option', { configId: 'mode', value: 'plan' })).ok, true)
  await waitFor(() => chat.getSnapshot().idleSession !== null)
  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'exit'))
  const stored = JSON.parse(readFileSync(state, 'utf8'))
  Object.assign(stored.sessions[sessionId], { model: 'Fixture A', mode: 'default' })
  writeFileSync(state, JSON.stringify(stored))

  const resumed = await app.post('resume', { directory: project, sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  const draft = { text: 'keep this draft' }
  assert.equal((await app.post('send', draft)).error?.code, 'resume-options-changed')
  assert.equal(tracedRequests(trace).some(entry => entry.method === 'session/prompt'), false)
  const warning = resumed.value.resumeOptionsWarning
  assert.deepEqual(warning.changes, [
    { kind: 'model', previous: 'Fixture B', current: 'Fixture A' },
    { kind: 'mode', previous: 'plan', current: 'default' },
  ])
  const requests = tracedRequests(trace)
  assert.deepEqual(requests.slice(requests.findIndex(entry => entry.method === 'session/resume') + 1).map(entry => entry.params.configId), ['mode'])
  assert.equal((await app.post('send', { ...draft, resumeOptionsAck: 'stale' })).error?.code, 'resume-options-changed')
  const sent = await app.post('send', { ...draft, resumeOptionsAck: warning.id })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal(sent.value.resumeOptionsWarning, null)
  await waitFor(() => tracedRequests(trace).some(entry => entry.method === 'session/prompt'))
})

test('idle option restoration survives a manual disconnect after idle suspension', async t => {
  const root = fixtureRoot('dsh-acp-idle-last-options-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, state, trace } = offlineFixture(root)
  config.idleTimeoutMs = 150
  config.defaultMode = 'accept-edits'
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  assert.equal((await app.post('config-option', { configId: 'model', value: 'Fixture B' })).ok, true)
  assert.equal((await app.post('config-option', { configId: 'mode', value: 'plan' })).ok, true)
  await waitFor(() => chat.getSnapshot().idleSession !== null)
  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'exit'))

  const stored = JSON.parse(readFileSync(state, 'utf8'))
  Object.assign(stored.sessions[sessionId], { model: 'Fixture A', mode: 'default' })
  writeFileSync(state, JSON.stringify(stored))

  const parked = await app.post('disconnect', {})
  assert.equal(parked.ok, true, JSON.stringify(parked))
  assert.equal(parked.value.idleSession, null)
  assert.equal(parked.value.lastSession?.sessionId, sessionId)

  const resumed = await app.post('resume', { directory: project, sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.options.find(option => option.kind === 'model').currentValue, 'Fixture B')
  assert.equal(resumed.value.options.find(option => option.kind === 'mode').currentValue, 'plan')
  assert.equal(resumed.value.resumeOptionsWarning, null)
})

test('missing idle options still require review after idle suspension becomes lastSession', async t => {
  const root = fixtureRoot('dsh-acp-idle-last-review-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, state, trace } = offlineFixture(root, ['--hide-resumed-model-b', '--reject-resumed-mode'])
  config.idleTimeoutMs = 150
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  assert.equal((await app.post('config-option', { configId: 'model', value: 'Fixture B' })).ok, true)
  assert.equal((await app.post('config-option', { configId: 'mode', value: 'plan' })).ok, true)
  await waitFor(() => chat.getSnapshot().idleSession !== null)
  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'exit'))
  const stored = JSON.parse(readFileSync(state, 'utf8'))
  Object.assign(stored.sessions[sessionId], { model: 'Fixture A', mode: 'default' })
  writeFileSync(state, JSON.stringify(stored))

  const parked = await app.post('disconnect', {})
  assert.equal(parked.ok, true, JSON.stringify(parked))
  assert.equal(parked.value.idleSession, null)
  const resumed = await app.post('resume', { directory: project, sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.deepEqual(resumed.value.resumeOptionsWarning?.changes, [
    { kind: 'model', previous: 'Fixture B', current: 'Fixture A' },
    { kind: 'mode', previous: 'plan', current: 'default' },
  ])
  const blocked = await app.post('send', { text: 'keep this draft' })
  assert.equal(blocked.error?.code, 'resume-options-changed')
  assert.equal(tracedRequests(trace).some(entry => entry.method === 'session/prompt'), false)
})

test('repeated resume bounds prior history without losing cumulative usage stats', async t => {
  const root = fixtureRoot('dsh-acp-resumed-bounds-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config, trace } = offlineFixture(root)
  const store = new ConversationStore()
  const chat = new AntigravityChat(config, workspaces([{ path: project }]), store)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  assert.equal((await chat.disconnect()).ok, true)
  const usage = {
    totalTokens: 10,
    inputTokens: 6,
    uncachedInputTokens: 4,
    outputTokens: 4,
    thoughtTokens: 0,
    cachedReadTokens: 2,
    cachedWriteTokens: 0,
  }
  for (let index = 0; index < 250; index += 1) {
    await store.appendUser({ project, nativeSessionId: sessionId, text: `seed user ${index}` })
    await store.appendAssistant({
      project,
      nativeSessionId: sessionId,
      text: `seed assistant ${index}`,
      usage,
      durationMs: 1,
    })
  }
  const listed = await chat.listHistory(project)
  assert.equal(listed.ok, true)
  assert.equal(listed.value.conversations[0].messageCount, 500)
  assert.equal((await chat.openHistory(listed.value.conversations[0].id)).ok, true)

  const first = await chat.resumeSession(undefined, undefined, listed.value.conversations[0].id)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(chat.getSnapshot().transcript.length, 500)
  assert.equal(chat.getSnapshot().sessionStats.turns, 250)
  assert.equal(chat.getSnapshot().tokenUsage.totalTokens, 2500)

  assert.equal(chat.send({ text: 'live turn before parking' }).ok, true)
  const answered = new Set()
  await waitFor(() => {
    const snapshot = chat.getSnapshot()
    if (snapshot.permission !== null && !answered.has(snapshot.permission.id)) {
      answered.add(snapshot.permission.id)
      assert.equal(chat.choosePermission(snapshot.permission.options?.[0]?.optionId ?? 'allow-once', snapshot.permission.id).ok, true)
    }
    return snapshot.phase === 'ready'
      && snapshot.transcript.some(entry => entry.kind === 'agent' && entry.streaming !== true && entry.text.includes('Permission was granted'))
  }, 15000)
  assert.equal(chat.disconnect().ok, true)

  const second = await chat.resumeSession(project, sessionId)
  assert.equal(second.ok, true, JSON.stringify(second))
  const resumed = chat.getSnapshot()
  assert.equal(resumed.transcript.length, 500)
  assert.equal(resumed.transcript[0].text, 'seed user 1')
  assert.equal(resumed.sessionStats.turns, 251)
  assert.equal(resumed.tokenUsage.totalTokens, 3800)
  assert.equal(tracedRequests(trace).some(entry => entry.method === 'session/resume'), true)
})

test('lastSession resumes with saved additional roots when session/list omits them', async t => {
  const root = fixtureRoot('dsh-acp-last-roots-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const primary = projectDirectory(root, 'alpha')
  const extra = projectDirectory(root, 'beta')
  const { config, trace } = offlineFixture(root, ['--additional-directories', '--hide-list-additional-directories'])
  const chat = new AntigravityChat(config, workspaces([{ path: primary }, { path: extra }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const connected = await app.post('connect', { directory: primary, additionalDirectories: [extra] })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  assert.deepEqual(connected.value.additionalDirectories, [extra])
  const { sessionId } = chat.getSnapshot()
  const parked = await app.post('disconnect', {})
  assert.equal(parked.ok, true, JSON.stringify(parked))
  assert.deepEqual(parked.value.lastSession?.additionalDirectories, [extra])

  const resumed = await app.post('resume', { directory: primary, sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.deepEqual(resumed.value.additionalDirectories, [extra])
  const resumeRequest = tracedRequests(trace).filter(entry => entry.method === 'session/resume').at(-1)
  assert.deepEqual(resumeRequest.params.additionalDirectories, [extra])
})

test('live rolling transcript trim preserves cumulative stats through resume', async t => {
  const root = fixtureRoot('dsh-acp-live-trim-stats-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config } = offlineFixture(root)
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  for (let index = 0; index < 5; index += 1) {
    assert.equal(chat.send({ text: 'x'.repeat(200000) }).ok, true)
    const answered = new Set()
    await waitFor(() => {
      const snapshot = chat.getSnapshot()
      if (snapshot.permission !== null && !answered.has(snapshot.permission.id)) {
        answered.add(snapshot.permission.id)
        assert.equal(chat.choosePermission(snapshot.permission.options?.[0]?.optionId ?? 'allow-once', snapshot.permission.id).ok, true)
      }
      const latest = snapshot.transcript.at(-1)
      return snapshot.phase === 'ready' && latest?.kind === 'agent' && latest.streaming !== true
    }, 15000)
  }
  const live = chat.getSnapshot()
  assert.ok(live.transcript.length < 10, `rolling trim should drop old live entries, got ${live.transcript.length}`)
  assert.equal(live.sessionStats.turns, 5)
  assert.equal(live.tokenUsage.totalTokens, 6500)
  assert.equal(chat.disconnect().ok, true)

  const resumed = await chat.resumeSession(project, sessionId)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  const snapshot = chat.getSnapshot()
  assert.ok(snapshot.transcript.length < 10)
  assert.equal(snapshot.sessionStats.turns, 5)
  assert.equal(snapshot.tokenUsage.totalTokens, 6500)
})

test('resumed history enforces its character budget on a single oversized entry', async t => {
  const root = fixtureRoot('dsh-acp-resumed-single-entry-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config } = offlineFixture(root)
  const chat = new AntigravityChat(config, workspaces([{ path: project }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  assert.equal(chat.send({ text: '/fixture-huge-image' }).ok, true)
  await waitFor(() => {
    const snapshot = chat.getSnapshot()
    const latest = snapshot.transcript.at(-1)
    return snapshot.phase === 'ready' && latest?.kind === 'agent' && latest.streaming !== true
  }, 15000)
  const live = chat.getSnapshot()
  assert.equal(live.transcript.find(entry => entry.kind === 'agent')?.images?.length, 1)
  assert.equal(live.sessionStats.turns, 1)
  assert.equal(live.tokenUsage.totalTokens, 1300)
  assert.equal(chat.disconnect().ok, true)

  const resumed = await chat.resumeSession(project, sessionId)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.transcript.length, 0)
  assert.equal(snapshot.sessionStats.turns, 1)
  assert.equal(snapshot.tokenUsage.totalTokens, 1300)
})
