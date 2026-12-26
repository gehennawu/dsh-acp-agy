/**
 * Host-side transcript-history tests.
 *
 * The store contract is tested against an in-memory table; these tests cover
 * the HTTP surface with the bundled offline ACP stand-in. The central claims
 * are that `/history/open` never starts a process or calls the agent, that the
 * live session fields survive the read-only view, and that the stored rows are
 * scoped and bounded.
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

/** Minimal ACP stand-in that answers a prompt without emitting any text. */
const EMPTY_TURN_AGENT = `#!/usr/bin/env node
let buffer = ''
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
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'empty-session' } })
    } else if (message.method === 'session/prompt') {
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
    } else if (message.method === 'session/cancel') {
      send({ jsonrpc: '2.0', id: message.id, result: {} })
    } else {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unsupported' } })
    }
  }
})
`

/**
 * In-memory table whose writes can be held to create a race window.
 */
class SlowPutTable extends MemoryKvTable {
  /** @type {number} */
  delayMs = 0

  /**
   * @param {string} key - record key.
   * @param {object} value - record value.
   * @returns {Promise<void>} resolution after the configured delay and the write.
   */
  async put(key, value) {
    if (this.delayMs > 0) await sleep(this.delayMs)
    await super.put(key, value)
  }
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
 * Build an offline fixture with isolated state and trace files.
 * @param {string} root - fixture root.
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
 * Read the fixture trace lines.
 * @param {string} path - trace file.
 * @returns {Array<{type: string, event?: string, method?: string}>} trace entries.
 */
function traced(path) {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
}

/**
 * Build a connected app and finish one turn, returning the app and fixture.
 * @param {import('node:test').TestContext} t - test context for cleanup.
 * @param {string} prefix - temp prefix.
 * @param {object} store - conversation store.
 * @param {string[]} [projectNames] - registered project directory names.
 * @returns {Promise<object>} app facts.
 */
async function connectedApp(t, prefix, store, projectNames = ['alpha']) {
  const root = fixtureRoot(prefix)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projects = projectNames.map(name => projectDirectory(root, name))
  const fixture = offlineFixture(root)
  const chat = new AntigravityChat(fixture.config, () => projects.map(path => ({ path, title: path })), store)
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())
  assert.equal((await app.post('connect', { directory: projects[0] })).ok, true)
  return { root, projects, chat, app, ...fixture }
}

test('a locally saved multi-root session resumes with the roots the user originally selected', async t => {
  const root = fixtureRoot('dsh-acp-history-roots-')
  const primary = projectDirectory(root, 'alpha')
  const extra = projectDirectory(root, 'beta')
  const { config, trace } = offlineFixture(root, ['--additional-directories'])
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const chat = new AntigravityChat(config, () => [primary, extra].map(path => ({ path })), store)
  const app = await startApp(chat, config)
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) })
  assert.equal((await app.post('connect', { directory: primary, additionalDirectories: [extra] })).ok, true)
  assert.equal((await app.post('send', { text: '/fixture-title' })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const row = await waitFor(async () => (await store.list(primary)).conversations[0])
  assert.deepEqual((await store.get(row.id)).additionalDirectories, [extra])
  await app.post('disconnect', {})
  const opened = await app.post('history/open', { id: row.id })
  assert.deepEqual(opened.value.viewingHistory.additionalDirectories, [extra])
  const resumed = await app.post('resume', { historyId: row.id })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.deepEqual(resumed.value.additionalDirectories, [extra])
  assert.deepEqual(traced(trace).find(entry => entry.method === 'session/resume').params.additionalDirectories, [extra])
})

test('the history routes record, list, open, restore and delete without touching the agent', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const fixture = await connectedApp(t, 'dsh-acp-history-', store)
  const { app, chat, trace } = fixture
  const project = fixture.projects[0]

  const text = '\n    hello history\n    👩\u200d💻 می\u200cروم  \n'
  const sent = await app.post('send', { text })
  assert.equal(sent.ok, true)
  assert.equal(sent.value.transcript[0].text, text)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const listed = await app.get(`history?project=${encodeURIComponent(project)}`)
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.equal(listed.value.project, project)
  assert.equal(listed.value.conversations.length, 1)
  const row = listed.value.conversations[0]
  assert.equal(row.title, 'hello history 👩\u200d💻 می\u200cروم')
  assert.equal(row.messageCount, 2)
  assert.equal(typeof row.nativeSessionId, 'string')
  assert.equal(row.hasNative, true)
  assert.equal(listed.value.truncated, false)

  // A search query is answered from stored text, not from the native session:
  // the GET query parameter and the POST body both reach the store.
  const searched = await app.get(`history?project=${encodeURIComponent(project)}&q=${encodeURIComponent('HELLO')}`)
  assert.equal(searched.ok, true, JSON.stringify(searched))
  assert.equal(searched.value.total, 1)
  assert.equal(searched.value.searchTruncated, false)
  assert.deepEqual(searched.value.conversations.map(item => item.id), [row.id])
  const missed = await app.post('history', { project, q: 'nothing matches this' })
  assert.equal(missed.ok, true)
  assert.deepEqual(missed.value.conversations, [])
  assert.equal(missed.value.total, 1)

  // The client's documented body (`directory`) and the Host-side body
  // (`project`) both reach the listing; either key is accepted alone.
  const byDirectory = await app.post('history', { directory: project })
  assert.equal(byDirectory.ok, true)
  assert.deepEqual(byDirectory.value.conversations.map(item => item.id), [row.id])
  assert.equal(byDirectory.value.conversations[0].hasNative, true)
  const byProject = await app.post('history', { project })
  assert.deepEqual(byProject.value.conversations.map(item => item.id), [row.id])

  const stateBefore = chat.getSnapshot()
  const liveTranscript = stateBefore.transcript
  assert.equal(stateBefore.viewingHistory, null)

  // Everything from here on must be answered from the store alone: clear the
  // fixture trace so any spawned process or ACP request would show up.
  writeFileSync(trace, '')
  const opened = await app.post('history/open', { id: row.id })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.deepEqual(opened.value.viewingHistory, { id: row.id, title: row.title, project, nativeSessionId: row.nativeSessionId })
  assert.deepEqual(opened.value.transcript.map(entry => entry.kind), ['user', 'agent'])
  assert.equal(opened.value.transcript[0].text, text)
  assert.equal(typeof opened.value.transcript[1].text, 'string')
  assert.deepEqual(traced(trace), [], 'opening a stored conversation must not start or contact an agent')

  const stored = await store.get(row.id)
  assert.deepEqual(stored.messages.map(message => message.role), ['user', 'assistant'])
  assert.equal(stored.messages[0].text, text)

  const viewing = chat.getSnapshot()
  assert.deepEqual(viewing.viewingHistory, { id: row.id, title: row.title, project, nativeSessionId: row.nativeSessionId })
  assert.deepEqual(viewing.transcript.map(entry => entry.kind), ['user', 'agent'])
  assert.equal(viewing.phase, stateBefore.phase, 'the live phase is untouched')
  assert.equal(viewing.sessionId, stateBefore.sessionId, 'the live session id is untouched')
  assert.deepEqual(viewing.options, stateBefore.options, 'the live options are untouched')
  assert.equal(viewing.directory, stateBefore.directory)
  assert.equal((await app.post('send', { text: 'blocked by history view' })).error.code, 'busy')

  const closed = await app.post('history/close', {})
  assert.equal(closed.ok, true)
  assert.equal(closed.value.viewingHistory, null)
  assert.deepEqual(closed.value.transcript, liveTranscript, 'leaving history restores the live transcript')
  assert.equal(closed.value.phase, stateBefore.phase)
  assert.equal(closed.value.sessionId, stateBefore.sessionId)
  assert.deepEqual(closed.value.options, stateBefore.options)

  const removed = await app.post('history/delete', { id: row.id })
  assert.deepEqual(removed, { ok: true, value: { deleted: true } })
  assert.equal((await app.get(`history?project=${encodeURIComponent(project)}`)).value.conversations.length, 0)
  assert.equal((await app.post('history/open', { id: row.id })).error.code, 'history-not-found')
  assert.equal((await app.post('history/open', { id: 42 })).error.code, 'history-invalid')
})

test('a continued native session appends to the same stored conversation', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const fixture = await connectedApp(t, 'dsh-acp-history-resume-', store)
  const { app, chat } = fixture
  const project = fixture.projects[0]

  const sendTurn = async text => {
    assert.equal((await app.post('send', { text })).ok, true)
    await waitFor(() => chat.getSnapshot().permission !== null)
    assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
    await waitFor(() => chat.getSnapshot().phase === 'ready')
  }

  await sendTurn('first message')
  const before = await app.get(`history?project=${encodeURIComponent(project)}`)
  assert.equal(before.value.conversations.length, 1)
  const row = before.value.conversations[0]
  assert.equal(typeof row.nativeSessionId, 'string')

  assert.equal((await app.post('disconnect', {})).ok, true)
  const sessions = await app.post('sessions', { directory: project })
  assert.equal(sessions.ok, true, JSON.stringify(sessions))
  assert.ok(sessions.value.sessions.some(session => session.id === row.nativeSessionId))
  const resumed = await app.post('resume', { directory: project, sessionId: row.nativeSessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))

  await sendTurn('second message')
  const after = await app.get(`history?project=${encodeURIComponent(project)}`)
  assert.equal(after.value.conversations.length, 1, 'continue must reuse the stored conversation')
  assert.equal(after.value.conversations[0].id, row.id)
  const opened = await app.post('history/open', { id: row.id })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.deepEqual(opened.value.viewingHistory, { id: row.id, title: 'first message', project, nativeSessionId: row.nativeSessionId })
  const record = await store.get(row.id)
  assert.deepEqual(record.messages.map(message => message.role), ['user', 'assistant', 'notice', 'user', 'assistant'])
  assert.equal(record.messages[3].text, 'second message')
  assert.equal(record.title, 'first message', 'the original title survives a resume')
})

test('opening history from an idle page keeps phase idle and records the disconnect notice', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const fixture = await connectedApp(t, 'dsh-acp-history-idle-', store)
  const { app, chat } = fixture
  const project = fixture.projects[0]

  assert.equal((await app.post('send', { text: 'turn for history' })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal((await app.post('disconnect', {})).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'idle')

  const row = (await app.get(`history?project=${encodeURIComponent(project)}`)).value.conversations[0]
  const opened = await app.post('history/open', { id: row.id })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(opened.value.phase, 'idle')
  assert.equal(opened.value.sessionId, null)
  assert.deepEqual(opened.value.options, [])
  assert.deepEqual(opened.value.viewingHistory, { id: row.id, title: 'turn for history', project, nativeSessionId: row.nativeSessionId })

  const record = await store.get(row.id)
  assert.deepEqual(record.messages.map(message => message.role), ['user', 'assistant', 'notice'])
  assert.equal(record.messages.at(-1).text, 'disconnected')

  const closed = await app.post('history/close', {})
  assert.equal(closed.value.phase, 'idle')
  assert.equal(closed.value.viewingHistory, null)
})

test('history is project-scoped, readable while a turn runs or waits, and closed-then-open is safe', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const fixture = await connectedApp(t, 'dsh-acp-history-scope-', store, ['alpha', 'beta'])
  const { app, chat, projects } = fixture
  const [alpha, beta] = projects
  const seeded = await store.appendUser({ project: alpha, nativeSessionId: 'native-seed-a', text: 'stored alpha' })
  await store.appendUser({ project: beta, nativeSessionId: 'native-seed-b', text: 'stored beta' })

  const alphaList = await app.post('history', { project: alpha })
  assert.equal(alphaList.ok, true)
  assert.deepEqual(alphaList.value.conversations.map(item => item.title), ['stored alpha'])
  const betaList = await app.get(`history?directory=${encodeURIComponent(beta)}`)
  assert.deepEqual(betaList.value.conversations.map(item => item.title), ['stored beta'])

  // Start a turn and open the read-only history view while the turn is running and waiting for permission.
  assert.equal((await app.post('send', { text: 'turn in flight' })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  const pendingPermissionId = chat.getSnapshot().permission.id
  const openedWhileBusy = await app.post('history/open', { id: seeded })
  assert.equal(openedWhileBusy.ok, true, JSON.stringify(openedWhileBusy))
  assert.equal(openedWhileBusy.value.phase, 'working')
  assert.equal(openedWhileBusy.value.permission?.id, pendingPermissionId)
  assert.deepEqual(openedWhileBusy.value.viewingHistory, { id: seeded, title: 'stored alpha', project: alpha, nativeSessionId: 'native-seed-a' })
  assert.deepEqual(openedWhileBusy.value.transcript.map(entry => entry.text), ['stored alpha'])
  assert.equal(chat.sessionSummary('slot-a')?.lastAgentTurn?.streaming, true, 'session summary keeps tracking the live turn while viewing history')

  // Closing the history view restores the running live transcript and waiting permission card.
  const closedWhileBusy = await app.post('history/close', {})
  assert.equal(closedWhileBusy.ok, true)
  assert.equal(closedWhileBusy.value.viewingHistory, null)
  assert.equal(closedWhileBusy.value.phase, 'working')
  assert.equal(closedWhileBusy.value.permission?.id, pendingPermissionId)
  assert.equal(closedWhileBusy.value.transcript.some(entry => entry.text === 'turn in flight'), true)

  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: pendingPermissionId })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const opened = await app.post('history/open', { id: seeded })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.deepEqual(opened.value.viewingHistory, { id: seeded, title: 'stored alpha', project: alpha, nativeSessionId: 'native-seed-a' })
  assert.deepEqual(opened.value.transcript.map(entry => entry.text), ['stored alpha'])
  assert.deepEqual(chat.getSnapshot().viewingHistory, { id: seeded, title: 'stored alpha', project: alpha, nativeSessionId: 'native-seed-a' })

  // Switching directly to another record keeps exactly one saved live view.
  assert.equal((await app.post('history/close', {})).ok, true)
  assert.equal((await app.post('history/open', { id: seeded })).ok, true)
  assert.equal((await app.post('history/close', {})).ok, true)
  assert.equal(chat.getSnapshot().viewingHistory, null)

  assert.deepEqual(await app.post('history/delete', { id: 'missing-id' }), { ok: true, value: { deleted: false } })
  assert.equal((await app.post('history/delete', { id: seeded })).value.deleted, true)
})

test('history is refused before a storage store exists and unknown projects are rejected', async t => {
  const root = fixtureRoot('dsh-acp-history-off-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root)
  const chat = new AntigravityChat(fixture.config, () => [{ path: project, title: 'alpha' }])
  const app = await startApp(chat, fixture.config)
  t.after(() => app.close())

  assert.equal((await app.post('history', { project })).error.code, 'history-unavailable')
  assert.equal((await app.post('history/open', { id: 'anything' })).error.code, 'history-unavailable')
  assert.equal((await app.post('history/delete', { id: 'anything' })).error.code, 'history-unavailable')
  assert.equal(chat.getSnapshot().viewingHistory, null)
  assert.equal((await app.post('history/close', {})).ok, true)
})

test('an overlapping history open and connect never leave a live session behind a read-only view', async t => {
  const root = fixtureRoot('dsh-acp-history-race-')
  const project = projectDirectory(root, 'alpha')
  const fixture = offlineFixture(root)
  const table = new SlowPutTable()
  const store = new ConversationStore({ table })
  const chat = new AntigravityChat(fixture.config, () => [{ path: project, title: 'alpha' }], store)
  const app = await startApp(chat, fixture.config)
  t.after(async () => {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })

  const id = await store.appendUser({ project, nativeSessionId: 'native-race', text: 'race window' })
  // Hold the store's write chain so `/history/open` is still waiting when the
  // concurrent connect arrives 30 ms later.
  table.delayMs = 400
  const pendingWrite = store.appendAssistant({ project, nativeSessionId: 'native-race', text: 'holds the chain' })
  const opening = app.post('history/open', { id })
  await sleep(30)
  const connected = await app.post('connect', { directory: project })
  const opened = await opening
  await pendingWrite

  assert.equal(connected.ok, false, 'connect must be refused while a history open is in flight')
  assert.equal(connected.error.code, 'busy')
  assert.match(connected.error.message, /history view/)
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.deepEqual(opened.value.viewingHistory, { id, title: 'race window', project, nativeSessionId: 'native-race' })
  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.phase, 'idle')
  assert.equal(snapshot.sessionId, null)
  assert.deepEqual(traced(fixture.trace), [], 'the refused connect must not spawn an agent process')
})

test('an assistant turn with no text and no images is not stored', async t => {
  const root = fixtureRoot('dsh-acp-history-empty-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const script = join(root, 'empty-agent.mjs')
  writeFileSync(script, EMPTY_TURN_AGENT)
  const config = normalizeConfig({ mode: 'offline', offline: { script } })
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'alpha' }], store)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await app.post('connect', { directory: project })).ok, true)
  assert.equal((await app.post('send', { text: 'only the user speaks' })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const row = (await app.get(`history?project=${encodeURIComponent(project)}`)).value.conversations[0]
  const record = await store.get(row.id)
  assert.deepEqual(record.messages.map(message => message.role), ['user'], 'a blank assistant turn must not be stored')
  assert.equal(record.summary.messageCount, 1)
  assert.equal(row.messageCount, 1)
})


test('a disconnected history list and preview start no agent; only explicit continuation resumes the viewed session', async t => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table })
  const { app, chat, trace, projects: [project] } = await connectedApp(t, 'dsh-acp-history-resume-', store)
  const sessionId = chat.getSnapshot().sessionId
  const id = await store.appendUser({ project, nativeSessionId: sessionId, text: 'stored transcript' })
  const missing = await store.appendUser({ project, nativeSessionId: 'removed-native-id', text: 'still readable' })
  const unlinked = 'unlinked-history'
  await table.put(unlinked, { ...(await store.get(id)), id: unlinked, nativeSessionId: null })
  assert.equal((await app.post('disconnect', {})).ok, true)
  await waitFor(() => traced(trace).some(entry => entry.event === 'exit'))
  const traceStart = traced(trace).length

  const listed = await app.post('history', { directory: project })
  assert.equal(listed.ok, true)
  assert.equal(listed.value.conversations.length, 3)
  assert.equal((await app.post('resume', { historyId: id })).error.code, 'history-not-found')
  assert.equal((await app.post('history/open', { id: unlinked })).value.viewingHistory.nativeSessionId, null)
  assert.equal((await app.post('resume', { historyId: unlinked })).error.code, 'session-invalid')
  const preview = await app.post('history/open', { id })
  assert.equal(preview.value.phase, 'idle')
  assert.equal(preview.value.sessionId, null)
  assert.deepEqual(preview.value.transcript.map(entry => entry.text), ['stored transcript', 'disconnected'])
  assert.equal((await app.post('resume', { historyId: missing })).error.code, 'history-not-found')
  assert.equal((await app.post('resume', { directory: project, sessionId })).error.code, 'busy')
  assert.equal((await app.post('history/close', {})).value.viewingHistory, null)
  assert.equal((await app.post('history', { directory: project })).ok, true)
  assert.equal(traced(trace).length, traceStart, 'listing, opening and returning make no ACP calls')

  assert.equal((await app.post('history/open', { id: missing })).ok, true)
  const failed = await app.post('resume', { historyId: missing })
  assert.equal(failed.error.code, 'session-not-found')
  assert.equal(chat.getSnapshot().viewingHistory.id, missing)
  assert.deepEqual(chat.getSnapshot().transcript.map(entry => entry.text), ['still readable'])

  // A long stored transcript can exceed the rolling limit for new live entries.
  const record = await store.get(id)
  const messages = Array.from({ length: 201 }, (_, index) => ({
    ...record.messages[0], text: `older message ${index + 1}`,
  })).concat(record.messages)
  await table.put(id, { ...record, messages, summary: { messageCount: messages.length } })
  const reopened = await app.post('history/open', { id })
  assert.equal(reopened.ok, true)
  assert.equal(reopened.value.transcript.length, messages.length)
  assert.equal(reopened.value.transcript.at(-1).text, 'disconnected')
  const savedTranscript = reopened.value.transcript.slice(0, -1)
  const resumed = await app.post('resume', { historyId: id, sessionId: 'ignored', directory: 'ignored' })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.sessionId, sessionId)
  assert.equal(resumed.value.viewingHistory, null)
  assert.deepEqual(resumed.value.transcript, savedTranscript)
  assert.deepEqual((await app.get('state')).value.transcript, savedTranscript)
  const methods = traced(trace).slice(traceStart).filter(entry => entry.method).map(entry => entry.method)
  assert.deepEqual(methods, ['initialize', 'session/list', 'initialize', 'session/list', 'session/resume'])

  assert.equal((await app.post('send', { text: 'a new message' })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const afterTurn = (await app.get('state')).value.transcript
  assert.deepEqual(afterTurn.slice(0, savedTranscript.length), savedTranscript)
  assert.equal(afterTurn[savedTranscript.length].text, 'a new message')
  assert.equal(afterTurn[savedTranscript.length + 1].kind, 'agent')

  const otherPreview = await app.post('history/open', { id: missing })
  assert.deepEqual(otherPreview.value.transcript.map(entry => entry.text), ['still readable'])
  assert.deepEqual((await app.post('history/close', {})).value.transcript, afterTurn)
  assert.equal((await app.post('disconnect', {})).ok, true)
  const fresh = await app.post('connect', { directory: project })
  assert.equal(fresh.ok, true, JSON.stringify(fresh))
  assert.deepEqual(fresh.value.transcript, [], 'a different session must not inherit the saved transcript')
})

test('GET /history?view=latest reads the newest conversation offline and disconnect keeps lastSession for continue', async t => {
  const root = fixtureRoot('dsh-acp-latest-history-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectA = projectDirectory(root, 'alpha')
  const projectB = projectDirectory(root, 'beta')
  const { config, trace } = offlineFixture(root)
  const store = new ConversationStore({ table: new MemoryKvTable() })

  const oldId = await store.appendUser({ project: projectA, nativeSessionId: 'native-a', text: 'older alpha prompt' })
  await new Promise(resolve => setTimeout(resolve, 15))
  const newId = await store.appendUser({ project: projectB, nativeSessionId: 'native-b', text: 'newest beta prompt' })

  const chat = new AntigravityChat(config, () => [
    { path: projectA, title: 'alpha' },
    { path: projectB, title: 'beta' },
  ], store)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  // Global latest picks the newest conversation across registered projects without starting agy.
  const latestAll = await app.get('history?view=latest')
  assert.equal(latestAll.ok, true, JSON.stringify(latestAll))
  assert.equal(latestAll.value.conversation.id, newId)
  assert.equal(latestAll.value.conversation.project, projectB)
  assert.equal(latestAll.value.conversation.nativeSessionId, 'native-b')
  assert.deepEqual(latestAll.value.conversation.transcript.map(entry => entry.text), ['newest beta prompt'])
  assert.equal(chat.getSnapshot().viewingHistory, null, 'view=latest must not enter viewingHistory mode')
  assert.equal(traced(trace).length, 0, 'view=latest must never spawn agy')

  // Scoped latest returns the chosen project's newest conversation.
  const latestAlpha = await app.get(`history?view=latest&directory=${encodeURIComponent(projectA)}`)
  assert.equal(latestAlpha.ok, true)
  assert.equal(latestAlpha.value.conversation.id, oldId)
  assert.equal(latestAlpha.value.conversation.project, projectA)
  assert.equal(traced(trace).length, 0)

  // Connect, run a turn, disconnect -> snapshot keeps lastSession + transcript so Continue can resume seamlessly.
  const connected = await app.post('connect', { directory: projectA })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const liveSessionId = connected.value.sessionId
  assert.equal((await app.post('send', { text: 'hello before disconnect' })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const disconnected = await app.post('disconnect', {})
  assert.equal(disconnected.ok, true)
  assert.equal(disconnected.value.phase, 'idle')
  assert.equal(disconnected.value.lastSession?.sessionId, liveSessionId)
  assert.equal(disconnected.value.lastSession?.directory, projectA)
  assert.equal(disconnected.value.transcript.at(-1).text, 'disconnected')

  // Repeated disconnect while already idle must keep lastSession intact.
  const disconnectedAgain = await app.post('disconnect', {})
  assert.equal(disconnectedAgain.ok, true)
  assert.equal(disconnectedAgain.value.lastSession?.sessionId, liveSessionId)
  assert.equal(disconnectedAgain.value.lastSession?.directory, projectA)

  const continued = await app.post('resume', { directory: projectA, sessionId: liveSessionId })
  assert.equal(continued.ok, true, JSON.stringify(continued))
  assert.equal(continued.value.sessionId, liveSessionId)
  assert.equal(continued.value.lastSession, null)
  assert.equal(continued.value.transcript.some(entry => entry.text === 'hello before disconnect'), true)
  assert.equal(continued.value.transcript.some(entry => entry.kind === 'notice' && entry.text === 'disconnected'), false)
})

test('resuming a long archive trims serialized characters without changing stored history', async t => {
  const root = fixtureRoot('dsh-acp-resume-chars-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config } = offlineFixture(root)
  const store = new ConversationStore()
  const chat = new AntigravityChat(config, () => [{ path: project }], store)
  const app = await startApp(chat, config)
  t.after(() => app.close())
  const connected = await app.post('connect', { directory: project })
  const nativeSessionId = connected.value.sessionId
  assert.equal((await app.post('disconnect', {})).ok, true)
  // Escaped characters consume twice as much space on the wire as in text.
  for (let i = 0; i < 16; i++) {
    await store.appendUser({ project, nativeSessionId, text: `${i}:` + '\\'.repeat(30000) })
  }
  const id = await store.appendUser({ project, nativeSessionId, text: 'latest' })
  assert.equal((await app.post('history/open', { id })).ok, true)
  const resumed = await app.post('resume', { historyId: id })
  assert.equal(resumed.ok, true)
  const entries = resumed.value.transcript
  assert.equal(entries.at(-1).text, 'latest')
  assert.ok(entries.length > 1 && entries.length < 17)
  assert.ok(entries.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0) <= 800000)
  assert.equal((await store.get(id)).messages.length, 17)
})

test('sidebar latest in B leaves A suspended until explicit continuation of B', async t => {
  const root = fixtureRoot('dsh-acp-cross-project-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = projectDirectory(root, 'alpha')
  const b = projectDirectory(root, 'beta')
  const { config, trace } = offlineFixture(root)
  config.idleTimeoutMs = 120
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const chat = new AntigravityChat(config, () => [{ path: a }, { path: b }], store)
  const app = await startApp(chat, config)
  t.after(() => app.close())
  const first = await app.post('connect', { directory: b })
  const id = await store.appendUser({ project: b, nativeSessionId: first.value.sessionId, text: 'beta only' })
  assert.equal((await app.post('disconnect', {})).ok, true)
  await waitFor(() => traced(trace).some(entry => entry.event === 'exit'))
  assert.equal((await app.post('connect', { directory: a })).ok, true)
  await waitFor(() => chat.getSnapshot().idleSession?.directory === a && traced(trace).filter(e => e.event === 'exit').length === 2)
  const before = traced(trace).length
  const recent = await app.get(`history?view=latest&directory=${encodeURIComponent(b)}`)
  assert.equal(recent.value.conversation.id, id)
  assert.equal(chat.getSnapshot().idleSession.directory, a)
  assert.equal(chat.getSnapshot().viewingHistory, null)
  assert.equal(traced(trace).length, before)
  assert.equal((await app.post('history/open', { id })).ok, true)
  const resumed = await app.post('resume', { historyId: id })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.directory, b)
  assert.equal(resumed.value.idleSession, null)
  assert.equal(resumed.value.transcript[0].text, 'beta only')
})

test('disconnecting an idle-suspended session preserves it as lastSession for continue', async t => {
  const root = fixtureRoot('dsh-acp-idle-disconnect-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = projectDirectory(root, 'alpha')
  const { config } = offlineFixture(root)
  config.idleTimeoutMs = 80
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'alpha' }], store)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const connected = await app.post('connect', { directory: project })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const liveSessionId = connected.value.sessionId
  await waitFor(() => chat.getSnapshot().idleSession?.sessionId === liveSessionId)
  assert.equal(chat.getSnapshot().lastSession, null)

  const disconnected = await app.post('disconnect', {})
  assert.equal(disconnected.ok, true)
  assert.equal(disconnected.value.idleSession, null)
  assert.equal(disconnected.value.lastSession?.sessionId, liveSessionId)
  assert.equal(disconnected.value.lastSession?.directory, project)

  const continued = await app.post('resume', { directory: project, sessionId: liveSessionId })
  assert.equal(continued.ok, true, JSON.stringify(continued))
  assert.equal(continued.value.sessionId, liveSessionId)
})

test('cross-project history search (all=1 / allProjects) searches every stored project without spawning agy', async t => {
  const root = fixtureRoot('dsh-acp-hist-global-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = projectDirectory(root, 'alpha')
  const b = projectDirectory(root, 'beta')
  const { config, trace } = offlineFixture(root)
  const store = new ConversationStore({ table: new MemoryKvTable() })
  await store.appendUser({ project: a, nativeSessionId: 's-a', text: 'needle in alpha' })
  await store.appendUser({ project: b, nativeSessionId: 's-b', text: 'needle in beta' })
  const chat = new AntigravityChat(config, () => [{ path: a }, { path: b }], store)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const byGet = await app.get(`history?q=needle&all=1`)
  assert.equal(byGet.ok, true)
  assert.equal(byGet.value.allProjects, true)
  assert.deepEqual(byGet.value.conversations.map(row => row.project).sort(), [a, b])

  const byPost = await app.post('history', { directory: a, q: 'needle', allProjects: true })
  assert.equal(byPost.ok, true)
  assert.equal(byPost.value.allProjects, true)
  assert.equal(byPost.value.conversations.length, 2)

  const scoped = await app.post('history', { directory: a, q: 'needle', allProjects: false })
  assert.equal(scoped.ok, true)
  assert.equal(scoped.value.conversations.length, 1)
  assert.equal(traced(trace).length, 0, 'cross-project history search never starts agy')
})
