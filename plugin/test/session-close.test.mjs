import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat, SESSION_CLOSE_TIMEOUT_MS } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

/**
 * Best-effort ACP `session/close` tests.
 *
 * Every child here is the bundled offline stand-in; no real agent, account or
 * network is involved. The contract under test: an advertised `close` makes a
 * disconnect ask the agent to release its session before the transport is
 * stopped, under a short deadline and behind the existing reap barrier; an
 * agent that does not advertise it is stopped exactly as before; and the
 * synchronous `disconnect()` answer never waits for either.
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
  return {
    base,
    async post(path, payload) {
      const response = await fetch(`${base}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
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
 * Read every JSON line the stand-in wrote.
 * @param {string} path - trace file path.
 * @returns {Array<{pid: number, type: string, event?: string, method?: string, params?: unknown}>} trace entries.
 */
function traced(path) {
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
}

/**
 * Requests of one method, in the order the stand-in received them.
 * @param {string} path - trace file path.
 * @param {string} method - JSON-RPC method.
 * @returns {Array<{pid: number, method: string, params: unknown}>} matching requests.
 */
function tracedRequests(path, method) {
  return traced(path).filter(entry => entry.type === 'request' && entry.method === method)
}

/**
 * Process lifecycle events in the order the stand-in reported them.
 * @param {string} path - trace file path.
 * @returns {Array<{pid: number, event: string}>} start/exit events.
 */
function tracedProcesses(path) {
  return traced(path).filter(entry => entry.type === 'process')
}

/**
 * Build one isolated app for a lifecycle test.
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

/**
 * Assert one child's `session/close` came before its observed exit, and that a
 * later child only started after that exit.
 * @param {string} trace - trace file path.
 * @param {string} sessionId - session the close request must name.
 * @returns {{closePid: number, exitPid: number}} the retired child's facts.
 */
function assertClosedBeforeExit(trace, sessionId) {
  const entries = traced(trace)
  const closeIndex = entries.findIndex(entry => entry.type === 'request'
    && entry.method === 'session/close' && entry.params?.sessionId === sessionId)
  assert.notEqual(closeIndex, -1, `no session/close request for ${sessionId}`)
  const closePid = entries[closeIndex].pid
  const exitIndex = entries.findIndex((entry, index) => index > closeIndex
    && entry.type === 'process' && entry.event === 'exit' && entry.pid === closePid)
  assert.notEqual(exitIndex, -1, 'the closed child was never observed exiting after session/close')
  // The next child may start only after the retired one's observed exit; a
  // start that appears between the request and the exit would mean overlap.
  const nextStart = entries.findIndex((entry, index) => index > closeIndex
    && entry.type === 'process' && entry.event === 'start')
  if (nextStart !== -1) {
    assert.ok(nextStart > exitIndex, 'the next child started before the closed child exited')
  }
  return { closePid, exitPid: entries[exitIndex].pid }
}

test('disconnect asks the advertised session/close before the child exits and still answers synchronously', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-close-success-', ['--close', '--exit-delay=250'])
  const { chat, app, project, trace } = fixture

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')

  const stopStarted = Date.now()
  const stopped = chat.disconnect()
  const stopElapsed = Date.now() - stopStarted
  assert.equal(stopped.ok, true)
  assert.ok(stopElapsed < 200, `disconnect waited ${stopElapsed} ms for the ACP round trip`)
  assert.equal(chat.getSnapshot().phase, 'idle')

  await waitFor(() => tracedRequests(trace, 'session/close').length === 1)
  assert.equal(tracedRequests(trace, 'session/close')[0].params.sessionId, sessionId)

  // The barrier, not the close answer, gates the next launch: connect must wait
  // for the delayed exit even though the close request was already answered.
  const reconnectStarted = Date.now()
  const reconnected = await chat.connect(project)
  const waited = Date.now() - reconnectStarted
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected))
  assert.ok(waited >= 200, `connect started before the retired child exited (${waited} ms)`)
  assertClosedBeforeExit(trace, sessionId)
  assert.equal(tracedRequests(trace, 'session/close').length, 1, 'a new child must not add a close for the old session')

  chat.disconnect()
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length >= 2)
})

test('an agent that does not advertise close is stopped without a session/close request', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-close-unsupported-', ['--exit-delay=100'])
  const { chat, app, project, trace } = fixture

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')

  const stopStarted = Date.now()
  assert.equal(chat.disconnect().ok, true)
  assert.ok(Date.now() - stopStarted < 200, 'disconnect must not wait for a close the agent never advertised')

  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'exit'))
  assert.deepEqual(tracedRequests(trace, 'session/close'), [], 'no close may be sent without the capability')
  assert.equal(tracedProcesses(trace).filter(entry => entry.event === 'exit').length, 1)

  // The unconditional kill still releases the barrier.
  assert.equal((await chat.connect(project)).ok, true)
  chat.disconnect()
})

test('a silent session/close is bounded by the short deadline and never overlaps the next child', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-close-timeout-', ['--close', '--close-delay=4000'])
  const { chat, project, trace } = fixture

  assert.equal((await chat.connect(project)).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')

  assert.equal(chat.disconnect().ok, true)
  await waitFor(() => tracedRequests(trace, 'session/close').length === 1)
  assert.equal(tracedRequests(trace, 'session/close')[0].params.sessionId, sessionId)

  const reconnectStarted = Date.now()
  const reconnected = await chat.connect(project)
  const waited = Date.now() - reconnectStarted
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected))
  assert.ok(waited >= SESSION_CLOSE_TIMEOUT_MS - 100, `the barrier released before the close deadline (${waited} ms)`)
  assert.ok(waited < 3000, `the close deadline did not stop the silent agent (${waited} ms)`)
  assertClosedBeforeExit(trace, sessionId)

  const lifecycle = tracedProcesses(trace)
  assert.equal(lifecycle[0].event, 'start')
  assert.equal(lifecycle[1].event, 'exit')
  assert.equal(lifecycle[1].pid, lifecycle[0].pid)
  assert.ok(lifecycle.length >= 3 && lifecycle[2].event === 'start' && lifecycle[2].pid !== lifecycle[0].pid,
    'the replacement child started before the silent child exited')
  chat.disconnect()
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length >= 2, 4000)
})

test('a replacing connect closes the old session before the new child starts', async t => {
  const root = fixtureRoot('dsh-acp-close-replace-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = projectDirectory(root, 'alpha')
  const beta = projectDirectory(root, 'beta')
  const { config, trace } = offlineFixture(root, ['--close', '--exit-delay=200'])
  const chat = new AntigravityChat(config, workspaces([{ path: alpha }, { path: beta }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const first = await app.post('connect', { directory: alpha })
  assert.equal(first.ok, true, JSON.stringify(first))
  const firstSession = first.value.sessionId
  assert.equal(typeof firstSession, 'string')

  const replaced = await app.post('connect', { directory: beta, replace: true })
  assert.equal(replaced.ok, true, JSON.stringify(replaced))
  assert.notEqual(replaced.value.sessionId, firstSession)
  assert.equal(replaced.value.directory, beta)
  assertClosedBeforeExit(trace, firstSession)
  assert.equal(tracedRequests(trace, 'session/close').length, 1)

  chat.disconnect()
  await waitFor(() => tracedRequests(trace, 'session/close').length === 2)
  assert.equal(tracedRequests(trace, 'session/close').length, 2, 'the replacement session is closed on its own disconnect')
})

test('handoff closes the live session first, keeps its own guards and returns the native command', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-close-handoff-', ['--close', '--exit-delay=200'])
  const { root, chat, app, project, config, trace } = fixture
  config.real.command = join(root, 'agy')

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')

  const handed = await app.post('handoff', {})
  assert.equal(handed.ok, true, JSON.stringify(handed))
  assert.equal(handed.value.sessionId, sessionId)
  assert.match(handed.value.command, /--conversation /u)
  // The existing guard set is untouched: a handoff still needs a live, ready
  // session and still refuses a working turn.
  assert.equal((await app.post('handoff', {})).error.code, 'not-connected')
  assert.equal(chat.getSnapshot().phase, 'idle')
  assertClosedBeforeExit(trace, sessionId)
  assert.equal(tracedRequests(trace, 'session/close').length, 1)
})

test('handoff does not return a terminal command when a competing resume claims the session', async t => {
  const { root, chat, project, config, trace } = await lifecycleApp(t, 'dsh-acp-close-handoff-race-', ['--close', '--exit-delay=300'])
  config.real.command = join(root, 'agy')
  assert.equal((await chat.connect(project)).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  const handoff = chat.handoff()
  await waitFor(() => tracedRequests(trace, 'session/close').length === 1)
  const resumed = chat.resumeSession(project, sessionId)
  const handed = await handoff
  assert.equal(handed.ok, false)
  assert.equal(handed.error.code, 'busy')
  assert.equal(handed.value, undefined)
  assert.equal((await resumed).ok, true)
  assert.equal(chat.getSnapshot().sessionId, sessionId)
  assertClosedBeforeExit(trace, sessionId)
})

test('the idle shutdown closes the session and keeps it resumable', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-close-idle-', ['--close'])
  const { chat, app, project, config, trace } = fixture
  config.idleTimeoutMs = 120

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')

  await waitFor(() => chat.getSnapshot().phase === 'idle', 4000)
  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'exit'), 4000)
  assert.deepEqual(chat.getSnapshot().idleSession, { sessionId, directory: project, title: null })
  assert.equal(tracedRequests(trace, 'session/close').length, 1)
  assert.equal(tracedRequests(trace, 'session/close')[0].params.sessionId, sessionId)
})

test('a close is sent once per child: repeated disconnects and one-shot children add none', async t => {
  const fixture = await lifecycleApp(t, 'dsh-acp-close-race-', ['--close', '--exit-delay=200', '--list-delay=300'])
  const { chat, app, project, trace } = fixture

  // A one-shot listing child has no adopted live session, so retiring the page
  // must not invent a session/close for it.
  const pending = app.post('sessions', { directory: project })
  await waitFor(() => tracedProcesses(trace).some(entry => entry.event === 'start'))
  assert.equal(chat.disconnect().ok, true)
  assert.equal((await pending).ok, false)
  assert.deepEqual(tracedRequests(trace, 'session/close'), [], 'a one-shot child never gets a close')

  // An established conversation is closed exactly once, whatever the caller does.
  assert.equal((await chat.connect(project)).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')
  assert.equal(chat.disconnect().ok, true)
  assert.equal(chat.disconnect().ok, true)
  await waitFor(() => tracedRequests(trace, 'session/close').length === 1)
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length >= 2)

  // A preempted turn still closes its own live session, never the next one.
  assert.equal((await chat.connect(project)).ok, true)
  const nextSession = chat.getSnapshot().sessionId
  assert.notEqual(nextSession, sessionId)
  assert.equal(chat.send({ text: 'still working' }).ok, true)
  assert.equal(chat.getSnapshot().phase, 'working')
  assert.equal(chat.disconnect().ok, true)
  assert.equal(chat.getSnapshot().phase, 'idle')
  assert.equal(chat.getSnapshot().sessionId, null)
  await waitFor(() => tracedRequests(trace, 'session/close').length === 2)
  const closes = tracedRequests(trace, 'session/close')
  assert.deepEqual(closes.map(request => request.params.sessionId), [sessionId, nextSession])
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length >= 3)
  assert.equal(tracedRequests(trace, 'session/close').length, 2, 'no close may be re-sent after the child exited')
})
