/**
 * Native ACP mode option tests.
 *
 * `mode` is an ordinary select option in the agent's `session/new`/`resume`
 * config options; this suite pins its normalization, the existing
 * `session/set_config_option` path, and the `current_mode_update` notification.
 * Only the bundled offline stand-in is started.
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
import { sessionOptions } from '../host/session-options.js'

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
 * Read the fixture's JSON-lines trace.
 * @param {string} path - trace file.
 * @returns {Array<{type: string, method?: string, params?: unknown}>} trace entries.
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

test('session options keep model, thought_level and mode and reject other categories', () => {
  const select = (id, category, currentValue, values) => ({
    id, category, type: 'select', currentValue,
    options: values.map(value => ({ value, name: value })),
  })
  const options = sessionOptions([
    select('model', 'model', 'Fixture A', ['Fixture A', 'Fixture B']),
    select('thought_level', 'thought_level', 'Low', ['Low', 'High']),
    select('mode', 'mode', 'default', ['default', 'plan']),
    select('vendor_extra', 'vendor_extra', 'one', ['one', 'two']),
    { id: 'other', name: 'Other', type: 'text', currentValue: 'x', options: [] },
  ])
  assert.deepEqual(options.map(option => option.kind), ['model', 'thought_level', 'mode'])
  assert.deepEqual(options.find(option => option.kind === 'mode'), {
    id: 'mode',
    kind: 'mode',
    name: 'mode',
    currentValue: 'default',
    choices: [{ value: 'default', name: 'default' }, { value: 'plan', name: 'plan' }],
  })
})

test('an option whose current value is not listed keeps the agent\'s value', () => {
  const options = sessionOptions([
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'High',
      options: [{ value: 'Low', name: 'Low' }, { value: 'Medium', name: 'Medium' }],
    },
  ])
  assert.equal(options.length, 1, 'a stale current value must not erase the selector')
  assert.equal(options[0].kind, 'thought_level')
  assert.equal(options[0].currentValue, 'High')
  assert.deepEqual(options[0].choices.map(choice => choice.value), ['Low', 'Medium', 'High'])
})

test('mode is a native select option that survives set, agent update and resume', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-mode-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'alpha')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const state = join(root, 'fixture-state.json')
  const trace = join(root, 'fixture-trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`] },
  })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'alpha' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const connected = await app.post('connect', { directory: canonical })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const sessionId = connected.value.sessionId
  const mode = connected.value.options.find(option => option.kind === 'mode')
  assert.ok(mode, 'connect snapshot must expose the mode option')
  assert.equal(mode.id, 'mode')
  assert.equal(mode.currentValue, 'default')
  assert.deepEqual(mode.choices.map(choice => choice.value), ['default', 'accept-edits', 'auto', 'plan'])

  const unknown = await app.post('config-option', { configId: 'mode', value: 'turbo' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'option-invalid')
  assert.equal(chat.getSnapshot().options.find(option => option.kind === 'mode').currentValue, 'default')

  const changed = await app.post('config-option', { configId: 'mode', value: 'plan' })
  assert.equal(changed.ok, true, JSON.stringify(changed))
  assert.equal(changed.value.options.find(option => option.kind === 'mode').currentValue, 'plan')
  const request = traced(trace).filter(entry => entry.type === 'request' && entry.method === 'session/set_config_option').at(-1)
  assert.deepEqual(request.params, { sessionId, configId: 'mode', value: 'plan' })

  assert.equal((await app.post('send', { text: '/fixture-mode auto' })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal(
    chat.getSnapshot().options.find(option => option.kind === 'mode').currentValue,
    'auto',
    'current_mode_update must update the mode option',
  )

  assert.equal((await app.post('config-option', { configId: 'mode', value: 'plan' })).ok, true)
  assert.equal((await app.post('disconnect', {})).ok, true)
  const resumed = await app.post('resume', { directory: canonical, sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.options.find(option => option.kind === 'mode').currentValue, 'plan')
})

test('continuing an existing session applies the configured mode before ready', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-resume-mode-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'fixture-state.json')
  const trace = join(root, 'fixture-trace.jsonl')
  const offline = { args: [`--state=${state}`, `--trace=${trace}`] }
  const workspaces = () => [{ path: root, title: 'Fixture' }]
  const initialConfig = normalizeConfig({ mode: 'offline', offline })
  const initial = new AntigravityChat(initialConfig, workspaces)
  t.after(() => initial.dispose())
  const seed = await initial.connect(root)
  assert.equal(seed.ok, true, JSON.stringify(seed))
  const { sessionId } = initial.getSnapshot()
  assert.equal(initial.getSnapshot().options.find(option => option.kind === 'mode').currentValue, 'default')
  assert.equal(initial.disconnect().ok, true)
  await waitFor(() => traced(trace).some(entry => entry.type === 'process' && entry.event === 'exit'))
  writeFileSync(trace, '')

  const store = new ConversationStore({ table: new MemoryKvTable() })
  const historyId = await store.appendUser({ project: root, nativeSessionId: sessionId, text: 'saved transcript' })
  const config = normalizeConfig({ mode: 'offline', defaultMode: 'accept-edits', offline })
  const app = await startApp(new AntigravityChat(config, workspaces, store), config)
  t.after(() => app.close())
  const preview = await app.post('history/open', { id: historyId })
  assert.equal(preview.ok, true)
  assert.deepEqual(traced(trace), [], 'opening the preview does not start the agent')
  const resumed = await app.post('resume', { historyId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.phase, 'ready')
  assert.equal(resumed.value.sessionId, sessionId)
  assert.equal(resumed.value.viewingHistory, null)
  assert.deepEqual(resumed.value.transcript.map(entry => entry.text), ['saved transcript'])
  assert.equal(resumed.value.options.find(option => option.kind === 'mode').currentValue, 'accept-edits')
  const requests = traced(trace).filter(entry => entry.type === 'request')
  assert.deepEqual(requests.map(entry => entry.method), ['initialize', 'session/list', 'session/resume', 'session/set_config_option'])
  assert.deepEqual(requests.at(-1).params, { sessionId, configId: 'mode', value: 'accept-edits' })
})

test('a configured defaultMode is applied to a fresh session only when the agent offers it', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-default-mode-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'alpha')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)

  const offered = join(root, 'offered.jsonl')
  const config = normalizeConfig({ mode: 'offline', defaultMode: 'accept-edits', offline: { args: [`--trace=${offered}`] } })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'alpha' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())
  const connected = await app.post('connect', { directory: canonical })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  assert.equal(connected.value.phase, 'ready')
  assert.equal(connected.value.options.find(option => option.kind === 'mode').currentValue, 'accept-edits', 'a fresh session starts on the configured mode')
  const switches = traced(offered).filter(entry => entry.type === 'request' && entry.method === 'session/set_config_option')
  assert.deepEqual(switches.map(entry => entry.params), [{ sessionId: connected.value.sessionId, configId: 'mode', value: 'accept-edits' }])
  assert.equal((await app.post('disconnect', {})).ok, true)

  for (const defaultMode of ['turbo', 'default']) {
    const trace = join(root, `no-switch-${defaultMode}.jsonl`)
    const quietConfig = normalizeConfig({ mode: 'offline', defaultMode, offline: { args: [`--trace=${trace}`] } })
    const quiet = new AntigravityChat(quietConfig, () => [{ path: canonical, title: 'alpha' }])
    const quietApp = await startApp(quiet, quietConfig)
    const outcome = await quietApp.post('connect', { directory: canonical })
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.value.options.find(option => option.kind === 'mode').currentValue, 'default', `${defaultMode}: the agent's own mode stays`)
    assert.equal(traced(trace).filter(entry => entry.type === 'request' && entry.method === 'session/set_config_option').length, 0, `${defaultMode}: no switch request`)
    await quietApp.close()
  }
})

test('a refused default mode does not prevent starting or continuing a chat', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-refused-mode-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'alpha')
  mkdirSync(project, { recursive: true })
  const script = join(root, 'refusing-agent.mjs')
  // Advertise the same mode on new and resume, but refuse every switch.
  writeFileSync(script, `
import { createInterface } from 'node:readline'
const modes = ['default', 'accept-edits', 'auto', 'plan']
const options = current => [{ id: 'mode', category: 'mode', type: 'select', currentValue: current, options: modes.map(value => ({ value, name: value })) }]
const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
createInterface({ input: process.stdin }).on('line', line => {
  if (line.trim() === '') return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } }, agentInfo: { name: 'refusing stub' }, authMethods: [] } })
  else if (message.method === 'session/new') send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'stub-session', configOptions: options('default') } })
  else if (message.method === 'session/list') send({ jsonrpc: '2.0', id: message.id, result: { sessions: [{ sessionId: 'stub-session', cwd: process.cwd() }] } })
  else if (message.method === 'session/resume') send({ jsonrpc: '2.0', id: message.id, result: { configOptions: options('default') } })
  else if (message.method === 'session/set_config_option') send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'unsupported option' } })
  else send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })
})
`)
  const config = normalizeConfig({ mode: 'offline', defaultMode: 'accept-edits', offline: { script } })
  const chat = new AntigravityChat(config, () => [{ path: realpathSync(project), title: 'alpha' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())
  const connected = await app.post('connect', { directory: realpathSync(project) })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  assert.equal(connected.value.phase, 'ready')
  assert.equal(connected.value.options.find(option => option.kind === 'mode').currentValue, 'default', 'the agent keeps its own mode')
  assert.equal((await app.post('disconnect', {})).ok, true)
  const resumed = await app.post('resume', { directory: realpathSync(project), sessionId: connected.value.sessionId })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.phase, 'ready')
  assert.equal(resumed.value.options.find(option => option.kind === 'mode').currentValue, 'default', 'the refused mode is not shown as applied')
})

test('switching model honors the model family server default thought_level instead of forcing medium', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-family-effort-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'alpha')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const state = join(root, 'fixture-state.json')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, '--model-family-effort'] },
  })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'alpha' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const connected = await app.post('connect', { directory: canonical })
  assert.equal(connected.ok, true)
  assert.equal(connected.value.options.find(option => option.kind === 'model').currentValue, 'Fixture A')
  assert.equal(connected.value.options.find(option => option.kind === 'thought_level').currentValue, 'Low')

  const switched = await app.post('config-option', { configId: 'model', value: 'Fixture B' })
  assert.equal(switched.ok, true, JSON.stringify(switched))
  assert.equal(switched.value.options.find(option => option.kind === 'model').currentValue, 'Fixture B')
  assert.equal(switched.value.options.find(option => option.kind === 'thought_level').currentValue, 'High')
  assert.deepEqual(
    switched.value.options.find(option => option.kind === 'thought_level').choices.map(choice => choice.value),
    ['Low', 'Medium', 'High'],
  )
})
