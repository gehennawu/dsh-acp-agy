/**
 * Offline tests for the session-addressed ACP router.
 *
 * The real transport talks only to the bundled fixture.  No real Antigravity
 * process, account, credential, network endpoint or model is involved.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { AcpConnection, AcpError, DEFERRED } from '../host/acp-connection.js'
import { AcpRouter } from '../host/acp-router.js'

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/offline-acp-agent.mjs', import.meta.url))

/** Resolve after the predicate succeeds or fail with context. */
async function waitFor(predicate, timeoutMs = 5000, context = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(context())}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Resolve when a promise settles, without leaking a timer. */
function settlement(promise) {
  let settled = false
  void promise.then(() => { settled = true }, () => { settled = true })
  return () => settled
}

/** Read the fixture's request/process trace. */
function trace(path) {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch {
    return []
  }
}

/** Create a router harness with one temp fixture and observable gate lease. */
function harness(t, fixtureArgs = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-router-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'state.json')
  const tracePath = join(root, 'trace.jsonl')
  const router = new AcpRouter()
  let acquired = 0
  let released = 0
  const exits = []
  const connect = (overrides = {}) => router.create({
    command: process.execPath,
    args: [FIXTURE_PATH, `--state=${state}`, `--trace=${tracePath}`, ...fixtureArgs],
    cwd: root,
    env: process.env,
    acquire() {
      acquired += 1
      return () => { released += 1 }
    },
    onExit: exit => { exits.push(exit) },
    ...overrides,
  })
  t.after(async () => {
    router.dispose()
    await Promise.race([router.whenIdle(), new Promise(resolve => setTimeout(resolve, 5000))])
  })
  return {
    root,
    router,
    connect,
    exits,
    counts: () => ({ acquired, released }),
    trace: () => trace(tracePath),
    cleanup: async () => {
      router.dispose()
      await router.whenIdle()
    },
  }
}

/** Run the shared initialize handshake. */
async function initialize(connection) {
  return connection.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      plan: {},
      subagents: {},
      elicitation: { form: {}, url: {} },
    },
  }, { timeoutMs: 5000 })
}

/** Create a session in the fixture's working directory. */
async function createSession(connection, root) {
  return connection.request('session/new', { cwd: root, mcpServers: [] }, { timeoutMs: 5000 })
}

test('shares one initialized process, preserves early session notifications and isolates close', async t => {
  const h = harness(t)
  const seen = new Map()
  const notifyFor = name => (method, params) => {
    if (!seen.has(name)) seen.set(name, [])
    seen.get(name).push({ method, params })
  }
  const a = h.connect({ onNotification: notifyFor('a') })
  const b = h.connect({ onNotification: notifyFor('b') })
  const startA = a.start()
  const startB = b.start()
  assert.equal(h.router.active, true)
  assert.equal(h.counts().acquired, 1, 'the second virtual must not acquire while one process is running')
  await Promise.all([startA, startB])
  assert.equal(a.pid, b.pid)
  assert.ok(a.pid > 0)

  const [ia, ib] = await Promise.all([initialize(a), initialize(b)])
  assert.deepEqual(ia, ib)
  assert.notEqual(ia, ib, 'each chat receives its own result object')
  assert.equal(h.trace().filter(item => item.method === 'initialize').length, 1)

  const [sa, sb] = await Promise.all([createSession(a, h.root), createSession(b, h.root)])
  assert.notEqual(sa.sessionId, sb.sessionId)
  await waitFor(() => (seen.get('a') ?? []).some(item => item.params.sessionId === sa.sessionId)
    && (seen.get('b') ?? []).some(item => item.params.sessionId === sb.sessionId))
  assert.ok((seen.get('a') ?? []).every(item => item.params.sessionId !== sb.sessionId))
  assert.ok((seen.get('b') ?? []).every(item => item.params.sessionId !== sa.sessionId))
  assert.ok((seen.get('a') ?? []).some(item => item.params.update?.sessionUpdate === 'available_commands_update'),
    'early commands are replayed after session/new names the session')

  await assert.rejects(b.request('session/set_config_option', { sessionId: sa.sessionId, configId: 'mode', value: 'plan' }),
    error => error instanceof AcpError && error.code === 'session-not-owned')
  b.notify('session/cancel', { sessionId: sa.sessionId })
  assert.equal(h.trace().filter(item => item.method === 'session/cancel').length, 0)

  await b.request('session/close', { sessionId: sb.sessionId }, { timeoutMs: 5000 })
  assert.equal(h.router.active, true)
  assert.equal(a.live, true)
  const prompt = await a.request('session/prompt', {
    sessionId: sa.sessionId,
    prompt: [{ type: 'text', text: 'session A remains usable' }],
  }, { timeoutMs: 5000 })
  assert.equal(prompt.stopReason, 'end_turn')
  assert.equal(h.exits.length, 0)
  const releasedA = settlement(a.whenExited())
  a.close()
  await Promise.resolve()
  assert.equal(releasedA(), true, 'a non-final virtual resolves on detach')
  assert.equal(h.router.active, true)
  await waitFor(() => (seen.get('b') ?? []).length >= 1)
  assert.equal((seen.get('b') ?? []).filter(item => item.params.sessionId === sa.sessionId).length, 0,
    'detached session traffic is never forwarded to the remaining chat')
  const releasedB = settlement(b.whenExited())
  b.close()
  assert.equal(releasedB(), false, 'the final virtual waits for the actual child exit')
  await h.router.whenIdle()
  assert.equal(h.router.active, false)
  assert.equal(h.counts().acquired, 1)
  assert.equal(h.counts().released, 1)
  assert.equal(h.exits.length, 1, 'the real exit reaches the final attached virtual; detached chats are no longer retained')
  assert.equal(releasedB(), true)
})

test('serializes setup and keeps an id exclusive even while another setup is pending', async t => {
  const h = harness(t)
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const sa = await createSession(a, h.root)

  const concurrentNew = Promise.all([a.request('session/new', { cwd: h.root, mcpServers: [] }, { timeoutMs: 5000 }),
    b.request('session/new', { cwd: h.root, mcpServers: [] }, { timeoutMs: 5000 })])
  const [na, nb] = await concurrentNew
  assert.notEqual(na.sessionId, nb.sessionId)
  assert.ok((await Promise.all([
    a.request('session/set_config_option', { sessionId: na.sessionId, configId: 'mode', value: 'plan' }, { timeoutMs: 5000 }),
    b.request('session/set_config_option', { sessionId: nb.sessionId, configId: 'mode', value: 'plan' }, { timeoutMs: 5000 }),
  ])).every(result => result.configOptions.some(option => option.id === 'mode')))

  await assert.rejects(a.request('session/resume', { sessionId: nb.sessionId, cwd: h.root, mcpServers: [] }, { timeoutMs: 5000 }),
    error => error instanceof AcpError && error.code === 'busy')
  await assert.rejects(b.request('session/resume', { sessionId: sa.sessionId, cwd: h.root, mcpServers: [] }, { timeoutMs: 5000 }),
    error => error instanceof AcpError && error.code === 'busy')
  await assert.rejects(b.request('session/fork', { sessionId: sa.sessionId, cwd: h.root, mcpServers: [] }, { timeoutMs: 5000 }),
    error => error instanceof AcpError && error.code === 'busy')
  assert.equal(h.trace().filter(item => item.method === 'session/resume').length, 0,
    'conflicting resume never reaches the agent')
})

test('permission requests and deferred answers stay with the owning session', async t => {
  const h = harness(t)
  const calls = new Map()
  const make = name => {
    const list = []
    calls.set(name, list)
    const connection = h.connect({
      onRequest: (id, method, params) => {
        list.push({ id, method, sessionId: params.sessionId })
        if (method === 'session/request_permission') {
          connection.respond(id, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
          return DEFERRED
        }
        connection.respondError(id, -32601, 'not used in this test')
        return DEFERRED
      },
    })
    return connection
  }
  const a = make('a')
  const b = make('b')
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const [sa, sb] = await Promise.all([createSession(a, h.root), createSession(b, h.root)])
  const prompts = await Promise.all([
    a.request('session/prompt', { sessionId: sa.sessionId, prompt: [{ type: 'text', text: 'permission A' }] }, { timeoutMs: 7000 }),
    b.request('session/prompt', { sessionId: sb.sessionId, prompt: [{ type: 'text', text: 'permission B' }] }, { timeoutMs: 7000 }),
  ])
  assert.equal(prompts.length, 2)
  const permissionsA = calls.get('a').filter(call => call.method === 'session/request_permission')
  const permissionsB = calls.get('b').filter(call => call.method === 'session/request_permission')
  assert.equal(permissionsA.length, 1)
  assert.equal(permissionsB.length, 1)
  assert.equal(permissionsA[0].sessionId, sa.sessionId)
  assert.equal(permissionsB[0].sessionId, sb.sessionId)
  assert.notEqual(permissionsA[0].id, permissionsB[0].id)
})

test('subagent announcements bind child and nested traffic to the announcing root only', async t => {
  const h = harness(t)
  const received = { a: [], b: [] }
  const a = h.connect({ onNotification: (method, params) => received.a.push(params) })
  const b = h.connect({ onNotification: (method, params) => received.b.push(params) })
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const [sa, sb] = await Promise.all([createSession(a, h.root), createSession(b, h.root)])
  await Promise.all([
    a.request('session/prompt', { sessionId: sa.sessionId, prompt: [{ type: 'text', text: '/fixture-subagents' }] }, { timeoutMs: 7000 }),
    b.request('session/prompt', { sessionId: sb.sessionId, prompt: [{ type: 'text', text: 'plain B' }] }, { timeoutMs: 7000 }),
  ])
  const child = `${sa.sessionId}:child-1`
  const nested = `${child}:nested`
  assert.ok(received.a.some(params => params.sessionId === child))
  assert.ok(received.a.some(params => params.update?.sessionId === nested),
    'the nested child is announced on its parent child session')
  assert.ok(received.a.every(params => params.sessionId !== sb.sessionId))
  assert.ok(received.b.every(params => params.sessionId !== sa.sessionId && params.sessionId !== child && params.sessionId !== nested))
  a.notify('session/cancel', { sessionId: child })
  await waitFor(() => h.trace().some(item => item.method === 'session/cancel' && item.params.sessionId === child))
  b.notify('session/cancel', { sessionId: sa.sessionId })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(h.trace().filter(item => item.method === 'session/cancel' && item.params.sessionId === sa.sessionId).length, 0)
})

test('a timed-out session close quarantines the id without disturbing another live session', async t => {
  const h = harness(t, ['--close-delay=150'])
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const [sa, sb] = await Promise.all([createSession(a, h.root), createSession(b, h.root)])
  await assert.rejects(a.request('session/close', { sessionId: sa.sessionId }, { timeoutMs: 20 }),
    error => error instanceof AcpError && error.code === 'timeout')
  const detached = settlement(a.whenExited())
  a.close()
  await Promise.resolve()
  assert.equal(detached(), true)
  await assert.rejects(b.request('session/resume', { sessionId: sa.sessionId, cwd: h.root, mcpServers: [] }, { timeoutMs: 5000 }),
    error => error instanceof AcpError && error.code === 'busy',
    'an ambiguous close must keep the native id quarantined')
  const reply = await b.request('session/prompt', { sessionId: sb.sessionId, prompt: [{ type: 'text', text: 'still healthy' }] }, { timeoutMs: 7000 })
  assert.equal(reply.stopReason, 'end_turn')
  assert.equal(h.router.active, true)
  await b.request('session/close', { sessionId: sb.sessionId }, { timeoutMs: 5000 })
  b.close()
  await h.router.whenIdle()
  await Promise.resolve()
  assert.equal(h.router.active, false)
})

test('closing the final virtual waits for real exit and releases the gate once', async t => {
  const h = harness(t, ['--exit-delay=120'])
  const a = h.connect()
  await a.start()
  await initialize(a)
  const exitEvent = settlement(a.whenExited())
  const idle = settlement(h.router.whenIdle())
  a.close()
  assert.equal(exitEvent(), false)
  assert.equal(idle(), false)
  assert.equal(h.counts().released, 0)
  assert.equal(h.router.active, true)
  await h.router.whenIdle()
  assert.equal(exitEvent(), true)
  assert.equal(idle(), true)
  assert.equal(h.router.active, false)
  assert.equal(h.counts().released, 1)
  assert.equal(h.exits.length, 1)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.counts().released, 1)
  assert.equal(h.exits.length, 1)
})

test('dispose stops the process for all chats and refuses later attaches', async t => {
  const h = harness(t)
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const waits = [settlement(a.whenExited()), settlement(b.whenExited())]
  h.router.dispose()
  assert.throws(() => h.connect(), error => error instanceof AcpError && error.code === 'disposed')
  await h.router.whenIdle()
  assert.equal(h.router.active, false)
  assert.ok(waits.every(settled => settled()))
  assert.equal(h.counts().released, 1)
  assert.equal(h.exits.length, 1)
  await assert.rejects(b.request('initialize', {}), error => error instanceof AcpError && error.code === 'connection-closed')
})

test('resume accepts an empty id response, binds the source and replays early child updates', async t => {
  const h = harness(t, ['--subagent-on-resume'])
  const received = { a: [], b: [] }
  const a = h.connect({ onNotification: (method, params) => received.a.push(params) })
  const b = h.connect({ onNotification: (method, params) => received.b.push(params) })
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const created = await createSession(a, h.root)
  await a.request('session/close', { sessionId: created.sessionId }, { timeoutMs: 5000 })
  const resumed = await b.request('session/resume', {
    sessionId: created.sessionId, cwd: h.root, mcpServers: [],
  }, { timeoutMs: 5000 })
  assert.equal(resumed.sessionId, undefined, 'the fixture proves resume may omit its id')
  assert.ok(Array.isArray(resumed.configOptions))
  const child = `${created.sessionId}:resumed-child`
  assert.ok(received.b.some(params => params.update?.sessionId === child),
    'the early child announcement was held until resume established ownership')
  assert.ok(received.a.every(params => params.update?.sessionId !== child))
  await assert.rejects(a.request('session/set_config_option', { sessionId: created.sessionId, configId: 'mode', value: 'plan' }),
    error => error instanceof AcpError && error.code === 'session-not-owned')
  const prompt = await b.request('session/prompt', {
    sessionId: created.sessionId, prompt: [{ type: 'text', text: 'resumed with its native id' }],
  }, { timeoutMs: 7000 })
  assert.equal(prompt.stopReason, 'end_turn')
})

test('a trailing setup queue is safe across session close and resume of the same id', async t => {
  const h = harness(t, ['--close-delay=60'])
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const created = await createSession(a, h.root)
  const closing = a.request('session/close', { sessionId: created.sessionId }, { timeoutMs: 5000 })
  const resuming = b.request('session/resume', {
    sessionId: created.sessionId, cwd: h.root, mcpServers: [],
  }, { timeoutMs: 5000 })
  await closing
  const result = await resuming
  assert.equal(result.sessionId, undefined)
  const prompt = await b.request('session/prompt', {
    sessionId: created.sessionId, prompt: [{ type: 'text', text: 'the queued resume owns it now' }],
  }, { timeoutMs: 7000 })
  assert.equal(prompt.stopReason, 'end_turn')
})

test('a successful fork retires its source when close is advertised, and times out safely', async t => {
  const h = harness(t, ['--fork', '--close', '--close-delay=150'])
  const a = h.connect({ closeTimeoutMs: 20 })
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const created = await createSession(a, h.root)
  const forked = await a.request('session/fork', {
    sessionId: created.sessionId, cwd: h.root, mcpServers: [],
  }, { timeoutMs: 5000 })
  assert.ok(forked.sessionId && forked.sessionId !== created.sessionId)
  await assert.rejects(a.request('session/prompt', {
    sessionId: created.sessionId, prompt: [{ type: 'text', text: 'the old branch must not be reused' }],
  }), error => error instanceof AcpError && error.code === 'session-not-owned')
  await assert.rejects(b.request('session/resume', {
    sessionId: created.sessionId, cwd: h.root, mcpServers: [],
  }, { timeoutMs: 5000 }), error => error instanceof AcpError && error.code === 'busy',
  'an unconfirmed close quarantines the old branch')
  const prompt = await a.request('session/prompt', {
    sessionId: forked.sessionId, prompt: [{ type: 'text', text: 'the fork itself still works' }],
  }, { timeoutMs: 7000 })
  assert.equal(prompt.stopReason, 'end_turn')
  assert.ok(h.trace().some(item => item.method === 'session/close' && item.params?.sessionId === created.sessionId),
    'the router attempted close on the unused source')
})

test('a confirmed fork-source close releases the old id for an exclusive later resume', async t => {
  const h = harness(t, ['--fork', '--close'])
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const created = await createSession(a, h.root)
  const forked = await a.request('session/fork', {
    sessionId: created.sessionId, cwd: h.root, mcpServers: [],
  }, { timeoutMs: 5000 })
  const resumed = await b.request('session/resume', {
    sessionId: created.sessionId, cwd: h.root, mcpServers: [],
  }, { timeoutMs: 5000 })
  assert.ok(Array.isArray(resumed.configOptions))
  assert.ok(h.trace().some(item => item.method === 'session/close' && item.params?.sessionId === created.sessionId))
  const reply = await a.request('session/prompt', {
    sessionId: forked.sessionId, prompt: [{ type: 'text', text: 'fork remains independently active' }],
  }, { timeoutMs: 7000 })
  assert.equal(reply.stopReason, 'end_turn')
})

test('a repeated agent RPC id never replaces the existing approval owner', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-router-rpc-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tracePath = join(root, 'fake-trace.jsonl')
  const script = `
    const fs = require('node:fs')
    const readline = require('node:readline')
    let next = 0
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line)
      fs.appendFileSync(${JSON.stringify(tracePath)}, line + '\\n')
      if (message.method === 'initialize') {
        send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (message.method === 'session/new') {
        send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fake-session-' + (++next) } })
      } else if (message.method === 'session/prompt') {
        send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: {
          sessionId: 'fake-session-1', toolCall: { toolCallId: 'one' }, options: [{ optionId: 'allow', name: 'Allow' }],
        } })
        send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: {
          sessionId: 'fake-session-2', toolCall: { toolCallId: 'two' }, options: [{ optionId: 'deny', name: 'Deny' }],
        } })
      }
    })
  `
  const router = new AcpRouter()
  t.after(async () => { router.dispose(); await router.whenIdle() })
  const calls = { a: [], b: [] }
  const make = name => {
    const connection = router.create({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: process.env,
      acquire: () => () => {},
      onRequest: (id, method, params) => {
        calls[name].push({ id, method, sessionId: params.sessionId })
        return DEFERRED
      },
    })
    return connection
  }
  const a = make('a')
  const b = make('b')
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const created = await createSession(a, root)
  assert.equal(created.sessionId, 'fake-session-1')
  const prompt = a.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'ask' }] })
  void prompt.catch(() => {})
  await waitFor(() => calls.a.length === 1)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(trace(tracePath).some(item => item.id === 77), false,
    'the conflicting request is dropped, never answered with the original id')
  assert.equal(calls.b.length, 0, 'the colliding second approval is dropped, not routed')
  assert.equal(calls.a[0].sessionId, 'fake-session-1')
  a.respond(77, { outcome: { outcome: 'selected', optionId: 'allow' } })
  await waitFor(() => trace(tracePath).some(item => item.id === 77 && item.result?.outcome?.outcome === 'selected'))
  assert.equal(calls.a.length, 1)
  assert.equal(calls.b.length, 0)
  router.dispose()
  await router.whenIdle()
})

test('detaching a non-final virtual aborts its unanswered direct request without closing the shared child', async t => {
  const h = harness(t)
  let asked = false
  const a = h.connect({
    onRequest: () => {
      asked = true
      return DEFERRED
    },
  })
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  await initialize(a)
  const created = await createSession(a, h.root)
  let signal
  const original = AcpConnection.prototype.request
  AcpConnection.prototype.request = function (method, params, options) {
    if (method === 'session/prompt') signal = options?.signal
    return original.call(this, method, params, options)
  }
  try {
    const prompt = a.request('session/prompt', {
      sessionId: created.sessionId, prompt: [{ type: 'text', text: 'wait for approval' }],
    })
    await waitFor(() => asked)
    assert.ok(signal instanceof AbortSignal)
    assert.equal(signal.aborted, false)
    a.close()
    await assert.rejects(prompt, error => error instanceof AcpError && error.code === 'connection-closed')
    assert.equal(signal.aborted, true, 'the real transport drops its pending entry on this signal')
    assert.equal(h.router.active, true)
    assert.equal(b.live, true)
  } finally {
    AcpConnection.prototype.request = original
  }
})

test('whenStopping resolves immediately while live and waits only while the shared child is retiring', async t => {
  const h = harness(t, ['--exit-delay=200'])
  const a = h.connect()
  await a.start()
  await initialize(a)
  assert.equal(h.router.closing, false)
  await h.router.whenStopping()

  a.close()
  assert.equal(h.router.closing, true)
  let stopped = false
  const wait = h.router.whenStopping().then(() => { stopped = true })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(stopped, false)
  await wait
  assert.equal(stopped, true)
  assert.equal(h.router.active, false)
  assert.equal(h.router.closing, false)
})

test('a failed initialize does not stay permanently cached on a live router', async t => {
  const h = harness(t)
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  const original = AcpConnection.prototype.request
  let attempts = 0
  AcpConnection.prototype.request = function (method, params, options) {
    if (method === 'initialize' && attempts === 0) {
      attempts += 1
      return Promise.reject(new AcpError('timeout', 'simulated initialize timeout'))
    }
    return original.call(this, method, params, options)
  }
  try {
    await assert.rejects(initialize(a), error => error instanceof AcpError && error.code === 'timeout')
    const recovered = await initialize(b)
    assert.equal(recovered.protocolVersion, 1)
  } finally {
    AcpConnection.prototype.request = original
  }
})

test('authenticate is deduplicated and cached per methodId on the shared router', async t => {
  const h = harness(t, ['--require-gateway'])
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  const initParams = {
    protocolVersion: 1,
    clientCapabilities: { auth: { _meta: { gateway: true } }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'router-test', version: '0.0.0' },
  }
  await Promise.all([a.request('initialize', initParams), b.request('initialize', initParams)])

  const [resA, resB] = await Promise.all([
    a.request('authenticate', { methodId: 'gateway' }),
    b.request('authenticate', { methodId: 'gateway' }),
  ])
  assert.deepEqual(resA, {})
  assert.deepEqual(resB, {})

  const c = h.connect()
  await c.start()
  const resC = await c.request('authenticate', { methodId: 'gateway' })
  assert.deepEqual(resC, {})

  const authRequests = h.trace().filter(event => event.type === 'request' && event.method === 'authenticate')
  assert.equal(authRequests.length, 1)
})

test('closing one virtual during authenticate does not abort another virtual and failed authenticate is not cached', async t => {
  const h = harness(t, ['--require-gateway'])
  const a = h.connect()
  const b = h.connect()
  await Promise.all([a.start(), b.start()])
  const initParams = {
    protocolVersion: 1,
    clientCapabilities: { auth: { _meta: { gateway: true } }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'router-test', version: '0.0.0' },
  }
  await a.request('initialize', initParams)

  const original = AcpConnection.prototype.request
  let releaseFirst
  let authAttempts = 0
  AcpConnection.prototype.request = function (method, params, options) {
    if (method === 'authenticate') {
      authAttempts += 1
      if (authAttempts === 1) {
        return new Promise((resolve, reject) => {
          releaseFirst = () => reject(new AcpError('timeout', 'simulated auth timeout'))
        })
      }
    }
    return original.call(this, method, params, options)
  }
  try {
    const authA = a.request('authenticate', { methodId: 'gateway' })
    const authB = b.request('authenticate', { methodId: 'gateway' })
    a.close()
    await assert.rejects(authA, error => error instanceof AcpError && error.code === 'connection-closed')
    releaseFirst()
    await assert.rejects(authB, error => error instanceof AcpError && error.code === 'timeout')
    const recovered = await b.request('authenticate', { methodId: 'gateway' })
    assert.deepEqual(recovered, {})
    assert.equal(authAttempts, 2)
  } finally {
    AcpConnection.prototype.request = original
  }
})
