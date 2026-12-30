/**
 * ACP v1 stable subagent-session tests.
 *
 * Everything here runs against the bundled offline stand-in: no real agy, no
 * account, no network. The contract under test is the stable v1 subagent
 * surface — the advertised `subagents` capability, announced child sessions
 * and their work-state snapshots, session-directed message upserts/chunks,
 * the single-child cancel allowlist, and the restricted-session rule that
 * nothing else is ever sent for a child. The legacy launch ledger inferred
 * from tool calls remains the degraded view when no child is announced.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const CHAT = readFileSync(new URL('../host/chat.js', import.meta.url), 'utf8')
const FIXTURE = readFileSync(new URL('../fixtures/offline-acp-agent.mjs', import.meta.url), 'utf8')

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {() => unknown} [describe] - failure context.
 * @returns {Promise<unknown>} the truthy predicate value.
 */
async function waitFor(predicate, timeoutMs = 15000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Create one isolated fixture root.
 * @param {string} prefix - temp prefix.
 * @returns {string} canonical directory.
 */
function fixtureRoot(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/**
 * Build an offline config with isolated fixture state and trace files.
 * @param {string} root - fixture root.
 * @param {string[]} [extraArgs] - extra stand-in arguments.
 * @returns {{config: object, state: string, trace: string}} fixture facts.
 */
function offlineFixture(root, extraArgs = []) {
  const state = join(root, 'fixture-state.json')
  const trace = join(root, 'fixture-trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`, ...extraArgs] },
  })
  return { config, state, trace }
}

/**
 * Read the stand-in's trace of received messages.
 * @param {string} path - trace file.
 * @returns {Array<object>} decoded trace lines.
 */
function traced(path) {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
  } catch {
    return []
  }
}

/**
 * Create one connected chat and its isolated fixture.
 * @param {import('node:test').TestContext} t - test context.
 * @param {string} prefix - temp prefix.
 * @param {string[]} [extraArgs] - extra stand-in arguments.
 * @returns {Promise<{chat: AntigravityChat, project: string, trace: string}>} chat facts.
 */
async function connectedChat(t, prefix, extraArgs = []) {
  const root = fixtureRoot(prefix)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const fixture = offlineFixture(root, extraArgs)
  const chat = new AntigravityChat(fixture.config, () => [{ path: canonical, title: 'project' }])
  t.after(() => chat.dispose())
  const connected = await chat.connect(canonical)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  return { chat, project: canonical, trace: fixture.trace }
}

/**
 * Send one scripted prompt and wait for the turn to settle.
 * @param {AntigravityChat} chat - connected chat.
 * @param {string} text - scripted prompt.
 * @returns {Promise<void>} resolution after the turn is ready again.
 */
async function finishTurn(chat, text) {
  assert.equal(chat.send({ text }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 15000, () => JSON.stringify(chat.getSnapshot().error))
}

/**
 * Serve the registered routes over a real HTTP listener.
 * @param {AntigravityChat} chat - chat state machine.
 * @param {object} config - normalized config.
 * @returns {Promise<{base: string, post: Function, close: Function}>} running app.
 */
async function startApp(chat, config) {
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }
  const disposeRoutes = registerChatRoutes(ctx, chat, config)
  const server = createServer((req, res) => {
    const handler = routes.get(new URL(req.url, 'http://localhost').pathname)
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
    async post(path, body) {
      const response = await fetch(`${this.base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      return response.json()
    },
    async close() {
      disposeRoutes()
      await new Promise(resolve => server.close(() => resolve()))
    },
  }
}

test('the client advertises ACP v1 subagents and keeps the launch ledger as a fallback', async t => {
  const { chat, trace } = await connectedChat(t, 'dsh-acp-subagents-')
  const initialize = traced(trace).find(line => line.type === 'request' && line.method === 'initialize')
  assert.deepEqual(initialize.params.clientCapabilities.subagents, {}, 'SubagentCapabilities are advertised')

  await finishTurn(chat, '/fixture-subagents')
  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.subagents.items.length, 2)
  const child = snapshot.subagents.items[0]
  assert.equal(child.parentSessionId, snapshot.sessionId)
  assert.equal(child.title, 'Test investigator')
  assert.match(child.description, /scripted integration failures/)
  assert.equal(child.canCancel, true, 'the parent advertised capabilities.cancel')
  assert.equal(child.state, 'running')
  assert.equal(child.cwd, snapshot.directory)
  const nested = snapshot.subagents.items[1]
  assert.equal(nested.parentSessionId, child.sessionId, 'a child can own a child')
  assert.equal(nested.canCancel, false, 'omitted capabilities permit nothing')
  assert.equal(nested.state, null, 'an unset state stays unconfirmed')

  assert.equal(child.toolCalls, 1)
  assert.equal(child.activity, 'Run integration tests')
  const tool = [...snapshot.transcript].reverse().find(entry => entry.kind === 'agent')?.tools.at(-1)
  assert.equal(tool.subagentSessionId, child.sessionId, 'a session content item links the tool call')
  assert.equal(tool.subagent.source, 'invoke', 'the inferred launch ledger still describes the call')
  assert.equal(snapshot.transcript.some(entry => Array.isArray(entry.tools)
    && entry.tools.some(row => row.title === 'Run integration tests')), false, 'child tool calls never enter the root transcript')
})

test('session-directed messages upsert and chunk in both transcript views', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-subagent-messages-')
  await finishTurn(chat, '/fixture-subagents')
  const snapshot = chat.getSnapshot()
  const child = snapshot.subagents.items[0]
  const messages = snapshot.subagents.messages
  assert.equal(messages.length, 2)
  const incoming = messages.find(message => message.sessionId === child.sessionId)
  const outgoing = messages.find(message => message.sessionId === snapshot.sessionId)
  assert.equal(incoming.messageId, 'child-msg-1')
  assert.equal(incoming.senderSessionId, snapshot.sessionId)
  assert.equal(incoming.recipientSessionId, child.sessionId)
  assert.equal(incoming.senderMessageId, 'parent-msg-1')
  assert.equal(incoming.text, 'Find the failing integration tests. Start with Windows.', 'chunks append in receive order')
  assert.equal(incoming.truncated, false)
  assert.equal(outgoing.messageId, 'parent-msg-1')
  assert.equal(outgoing.senderSessionId, snapshot.sessionId)
  assert.equal(outgoing.recipientSessionId, child.sessionId)
  assert.equal(outgoing.recipientMessageId, 'child-msg-1')
  assert.equal(outgoing.text, 'Find the failing integration tests.')
  assert.equal('key' in outgoing, false, 'the internal upsert key never reaches the page')
})

test('only an announced child with an explicit cancel capability is cancelled', async t => {
  const { chat, trace } = await connectedChat(t, 'dsh-acp-subagent-cancel-')
  await finishTurn(chat, '/fixture-subagents')
  const before = chat.getSnapshot()
  const child = before.subagents.items[0]
  const nested = before.subagents.items[1]

  assert.equal(chat.cancelSubagent('not-a-child').error.code, 'subagent-unknown')
  assert.equal(chat.cancelSubagent(nested.sessionId).error.code, 'subagent-cancel-unsupported')
  assert.equal(chat.cancelSubagent(42).error.code, 'subagent-invalid')
  assert.equal(chat.cancelSubagent(child.sessionId).ok, true)
  await waitFor(() => chat.getSnapshot().subagents.items[0].state === 'idle')
  const after = chat.getSnapshot()
  assert.equal(after.subagents.items[0].stopReason, 'cancelled')
  assert.equal(after.subagents.items[0].cancelRequested, false, 'the agent snapshot replaces the request hint')

  const lines = traced(trace)
  const cancel = lines.find(line => line.type === 'notification'
    && line.method === 'session/cancel' && line.params?.sessionId === child.sessionId)
  assert.ok(cancel, 'the child cancel reached the agent')
  const childRequests = lines.filter(line => line.type === 'request' && line.params?.sessionId === child.sessionId)
  assert.deepEqual(childRequests, [], 'no other client request may address a child session')

  // Reuse is allowed: the same child can receive more work, and the upserted
  // messages are patched in place instead of duplicated.
  await finishTurn(chat, '/fixture-subagents')
  const reused = chat.getSnapshot()
  assert.equal(reused.subagents.items[0].state, 'running')
  assert.equal(reused.subagents.items[0].cancelRequested, false, 'a new state snapshot clears the request hint')
  assert.equal(reused.subagents.messages.length, 2)

  chat.disconnect()
  assert.equal(chat.cancelSubagent(child.sessionId).error.code, 'not-connected')
  assert.deepEqual(chat.getSnapshot().subagents.items, [], 'a new connection starts with no children')
})

test('the cancel route targets a child only when the body names one', async t => {
  const { chat, trace } = await connectedChat(t, 'dsh-acp-subagent-route-')
  const config = normalizeConfig({ mode: 'offline' })
  const app = await startApp(chat, config)
  t.after(() => app.close())
  await finishTurn(chat, '/fixture-subagents')
  const child = chat.getSnapshot().subagents.items[0]

  const bodyless = await app.post('/cancel')
  assert.equal(bodyless.ok, false)
  assert.equal(bodyless.error.code, 'idle', 'a bodyless cancel still targets the root turn')

  const invalid = await app.post('/cancel', { sessionId: 42 })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'subagent-invalid')

  const targeted = await app.post('/cancel', { sessionId: child.sessionId })
  assert.equal(targeted.ok, true)
  assert.equal(targeted.value.subagents.items[0].cancelRequested, true)
  await waitFor(() => chat.getSnapshot().subagents.items[0].state === 'idle')
  assert.equal(traced(trace).some(line => line.method === 'session/cancel'
    && line.params?.sessionId === child.sessionId), true)
})

test('announced state, labels and messages stay within their display caps', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-subagent-bounds-')
  await finishTurn(chat, '/fixture-subagent-flood')
  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.subagents.items.length, 32, 'at most 32 children are kept')
  for (const item of snapshot.subagents.items) {
    assert.ok(item.title.length <= 200)
    assert.ok(item.description.length <= 500)
  }
  const messages = snapshot.subagents.messages
  assert.ok(messages.length > 0 && messages.length <= 64)
  let total = 0
  for (const message of messages) {
    assert.ok(message.text.length <= 2000)
    assert.equal(message.truncated, true, 'a clipped message is marked')
    total += message.text.length
  }
  assert.ok(total <= 32768, 'the message character budget holds')
})

test('announcements patch fields and preserve unrecognized state values', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-subagent-patches-')
  await finishTurn(chat, '/fixture-subagent-patches')
  const snapshot = chat.getSnapshot()
  const patched = snapshot.subagents.items.find(item => item.sessionId.endsWith(':patch-child'))
  assert.equal(patched.title, 'Patch subject', 'an omitted field keeps its previous value')
  assert.equal(patched.description, 'Patched description')
  assert.deepEqual(patched.additionalDirectories, [snapshot.directory], 'an omitted list is unchanged')
  assert.equal(patched.canCancel, false, 'capabilities: null clears the set')
  assert.equal(patched.state, null, 'state: null clears the snapshot without inventing idle')
  assert.equal(patched.stopReason, null)
  assert.equal(chat.cancelSubagent(patched.sessionId).error.code, 'subagent-cancel-unsupported')

  const unknown = snapshot.subagents.items.find(item => item.sessionId.endsWith(':unknown-child'))
  assert.equal(unknown.state, 'custom_state', 'an unrecognized state string is kept')
  assert.equal(unknown.stopReason, 'custom_reason')
  assert.equal(unknown.cwd, null, 'a non-absolute cwd is refused')
  assert.equal(unknown.canCancel, false, 'omitted capabilities permit nothing')

  const sanitized = snapshot.subagents.items.find(item => item.sessionId.endsWith(':sanitized-child'))
  assert.equal(sanitized.title, 'research: Code base Reviewer')
  assert.equal(sanitized.description, 'Checks diffs')
  assert.equal(sanitized.activity, 'Read file')
})

test('a resume adopts child announcements that arrive before its response', async t => {
  const { chat, project } = await connectedChat(t, 'dsh-acp-subagent-resume-', ['--subagent-on-resume'])
  const sessionId = chat.getSnapshot().sessionId
  chat.disconnect()
  const listed = await chat.listSessions(project)
  assert.equal(listed.ok, true)
  const resumed = await chat.resumeSession(project, sessionId)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.subagents.items.length, 1)
  assert.equal(snapshot.subagents.items[0].sessionId, `${sessionId}:resumed-child`)
  assert.equal(snapshot.subagents.items[0].state, 'running', 'resume traffic before the response is current')
  assert.equal(snapshot.subagents.items[0].canCancel, true)
})

test('the page renders announced children, messages and one bounded cancel control', () => {
  assert.match(CHAT, /subagents: \{\},/)
  assert.match(CLIENT, /function collectProtocolSubagentRows\(/)
  assert.match(CLIENT, /function mergeSubagentRows\(/)
  assert.match(CLIENT, /mergeSubagentRows\(transcript, viewing \|\| offlinePreview \? null : snapshot\?\.subagents, timelineNow\)/)
  assert.match(CLIENT, /postAction\('\/cancel', \{ sessionId: row\.sessionId \}\)/)
  assert.match(CLIENT, /className: 'dsh-agchat-subagent-cancel'/)
  assert.match(CLIENT, /className: 'dsh-agchat-subagent-message'/)
  assert.match(CLIENT, /'subagents\.protocol\.note'/)
  for (const state of ['requires_action', 'idle', 'cancelled', 'cancelling']) {
    assert.equal(CLIENT.split(`'subagents.state.${state}'`).length - 1 >= 2, true, `both dictionaries carry ${state}`)
  }
  assert.match(FIXTURE, /function sendSubagentUpdate\(/)
  assert.match(FIXTURE, /if \(!clientSubagentCapability\) return false/)
  assert.match(FIXTURE, /clientSubagentCapability = typeof params\?\.clientCapabilities\?\.subagents === 'object'/)
})
