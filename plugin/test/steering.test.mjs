import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore } from '../host/history-store.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {() => unknown} [describe] - failure context.
 * @param {number} [intervalMs] - polling interval.
 * @returns {Promise<unknown>} the truthy predicate value.
 */
async function waitFor(predicate, timeoutMs = 10000, describe = () => '', intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

/**
 * Create an isolated offline chat with optional fixture flags.
 * @param {import('node:test').TestContext} t - test context.
 * @param {string[]} [extraArgs] - extra fixture argv flags.
 * @param {ConversationStore | null} [history] - optional history store.
 * @returns {{chat: AntigravityChat, work: string}} chat and workspace.
 */
function fixtureChat(t, extraArgs = [], history = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-steer-')))
  const work = realpathSync(mkdtempSync(join(root, 'work-')))
  const state = join(root, 'fixture-state.json')
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, ...extraArgs] },
    sessionWorkingDirectory: work,
  })
  const chat = new AntigravityChat(config, () => [{ path: work, title: 'Steer workspace' }], history)
  t.after(() => { chat.dispose() })
  return { chat, work, config }
}

/**
 * Read the logical turn fence from the newest agent entry.
 * @param {object} snapshot - chat snapshot.
 * @returns {{id: string, at: number}} logical origin id and start time.
 */
function logicalTurn(snapshot) {
  const agent = snapshot.transcript.findLast(entry => entry.kind === 'agent')
  assert.ok(agent !== undefined, 'expected an agent turn in the transcript')
  return {
    id: typeof agent.originId === 'string' && agent.originId !== '' ? agent.originId : agent.id,
    at: typeof agent.originAt === 'number' ? agent.originAt : agent.at,
  }
}

/**
 * Send a keyed steer bound to the current conversation.
 * @param {AntigravityChat} chat - connected chat.
 * @param {string} text - message text.
 * @param {string} requestKey - idempotency key.
 * @returns {{ok: true, duplicate?: boolean} | {ok: false, error: {code: string, message: string}}} outcome.
 */
function steer(chat, text, requestKey) {
  const view = chat.getSnapshot()
  const turn = logicalTurn(view)
  return chat.send({
    text,
    steer: true,
    requestKey,
    sendFence: view.sendFence,
    expectSessionId: view.sessionId,
    expectDirectory: view.directory,
    expectTurnId: turn.id,
    expectTurnAt: turn.at,
  })
}

test('a mid-turn steer splits the transcript at the boundary and keeps the queue fence', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-steer-first' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('before-steer')
  }, 10000, () => JSON.stringify(chat.getSnapshot().transcript))
  const first = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')

  const sent = steer(chat, '/fixture-steer-slow steering', 'steer-1')
  assert.equal(sent.ok, true, JSON.stringify(sent))
  const during = chat.getSnapshot()
  assert.equal(during.phase, 'working')
  assert.deepEqual(during.transcript.map(entry => entry.kind), ['user', 'agent', 'user', 'agent'])
  const second = during.transcript[3]
  assert.equal(second.originId, first.id)
  assert.equal(second.originAt, first.at)
  assert.equal(second.streaming, true)

  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))
  const after = chat.getSnapshot()
  assert.deepEqual(after.transcript.map(entry => entry.kind), ['user', 'agent', 'user', 'agent'])
  assert.equal(after.transcript[1].streaming, false)
  assert.equal(after.transcript[1].stopReason, 'end_turn')
  assert.match(after.transcript[1].text, /before-steer/)
  assert.equal(after.transcript[3].streaming, false)
  assert.equal(after.transcript[3].stopReason, 'end_turn')
  assert.match(after.transcript[3].text, /trailing-after-end/)
  assert.match(after.transcript[3].text, /steering/)

  // A follow-up queued before the steer is still bound to the complete turn.
  const follow = chat.send({
    text: '/fixture-clear',
    requestKey: 'after-steer-queue',
    sendFence: after.sendFence,
    expectSessionId: after.sessionId,
    expectDirectory: after.directory,
    expectTurnId: first.id,
    expectTurnAt: first.at,
  })
  assert.equal(follow.ok, true, JSON.stringify(follow))
  await waitFor(() => chat.getSnapshot().phase === 'ready')
})

test('a delayed steer bound to an earlier logical turn is refused once the next turn starts', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-fork-context' }).ok, true)
  const firstView = chat.getSnapshot()
  const firstTurn = logicalTurn(firstView)
  const delayed = {
    text: 'for the earlier turn only',
    steer: true,
    requestKey: 'delayed-steer',
    sendFence: firstView.sendFence,
    expectSessionId: firstView.sessionId,
    expectDirectory: firstView.directory,
    expectTurnId: firstTurn.id,
    expectTurnAt: firstTurn.at,
  }
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  assert.equal(chat.send({ text: '/fixture-paced-stream delayed' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('delayed-chunk-01')
  }, 10000, () => JSON.stringify(chat.getSnapshot()))
  const refused = chat.send(delayed)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'turn-changed')

  const current = chat.getSnapshot()
  assert.equal(current.transcript.some(entry => entry.kind === 'user' && entry.text === delayed.text), false)
  assert.equal(chat.cancel().ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal(chat.getSnapshot().transcript.some(entry => typeof entry.text === 'string' && entry.text.includes('earlier turn only')), false)
})

test('a steered prompt that ends first waits for the logical turn before finalizing', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-paced-stream out-of-order' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('out-of-order-chunk-01')
  })
  const first = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
  assert.equal(steer(chat, 'fast steered reply', 'steer-out-of-order').ok, true)
  // The steered prompt answers quickly while the first prompt keeps streaming.
  await waitFor(() => {
    const entries = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')
    return entries.length === 2 && entries[1].text.includes('fast steered reply')
  }, 10000, () => JSON.stringify(chat.getSnapshot().transcript))
  assert.equal(chat.getSnapshot().phase, 'working', 'the first prompt still owns the turn')
  assert.equal(chat.getSnapshot().transcript[3].streaming, true, 'the active segment waits for earlier pending output')
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))
  const after = chat.getSnapshot()
  assert.equal(after.transcript[1].stopReason, 'end_turn')
  assert.equal(after.transcript[3].stopReason, 'end_turn')
  assert.equal(after.transcript[3].originId, first.id)
})

test('a cancelled earlier segment keeps the logical turn from releasing queued follow-ups', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-steer-first-cancels' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('before-cancel')
  }, 10000, () => JSON.stringify(chat.getSnapshot()))
  const sent = steer(chat, 'latest reply', 'steer-after-cancel')
  assert.equal(sent.ok, true, JSON.stringify(sent))
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))

  const after = chat.getSnapshot()
  const agents = after.transcript.filter(entry => entry.kind === 'agent')
  assert.equal(agents.length, 2)
  assert.equal(agents[0].stopReason, 'cancelled')
  assert.match(agents[0].text, /before-cancel/)
  assert.match(agents[1].text, /latest reply/)
  assert.equal(agents[1].stopReason, 'cancelled', 'the newest segment reports the whole logical turn outcome')

  const origin = logicalTurn(after)
  const queued = chat.send({
    text: '/fixture-clear',
    requestKey: 'queue-after-cancelled-steer',
    sendFence: after.sendFence,
    expectSessionId: after.sessionId,
    expectDirectory: after.directory,
    expectTurnId: origin.id,
    expectTurnAt: origin.at,
  })
  assert.equal(queued.ok, false)
  assert.equal(queued.error.code, 'turn-changed')
})

test('cancelling a steered turn ends every overlapping segment as cancelled', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-paced-stream cancelboth' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('cancelboth-chunk-01')
  })
  assert.equal(steer(chat, '/fixture-steer-slow cancelled', 'steer-cancel').ok, true)
  await waitFor(() => {
    const entries = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')
    return entries.length === 2 && entries[1].text.includes('cancelled-01')
  }, 10000, () => JSON.stringify(chat.getSnapshot().transcript))
  assert.equal(chat.getSnapshot().phase, 'working')
  assert.equal(chat.cancel().ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))
  const after = chat.getSnapshot()
  assert.equal(after.transcript[1].stopReason, 'cancelled')
  assert.equal(after.transcript[3].stopReason, 'cancelled')
  assert.equal(after.cancelRequested, false)
})

test('steering is refused unless the agent reports an official steering-capable version', async t => {
  const { chat, work } = fixtureChat(t)
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-paced-stream unsupported' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working')
  const refused = steer(chat, 'cannot steer this agent', 'steer-unsupported')
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'unsupported')
  assert.equal(chat.cancel().ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
})

test('a pending permission or question keeps steering closed', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: 'hello from the test' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null, 10000, () => JSON.stringify(chat.getSnapshot()))
  const refused = steer(chat, 'steer during approval', 'steer-permission')
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'busy')
  assert.equal(chat.choosePermission(null).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
})

test('a rejected steer ends the logical turn, cancels overlapping output, and reports the error', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-paced-stream rejected' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working')
  const attempted = steer(chat, '/fixture-steer-reject', 'steer-reject')
  assert.equal(attempted.ok, true, JSON.stringify(attempted), 'the prompt RPC carries the eventual rejection')
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()), 1)
  const view = chat.getSnapshot()
  assert.deepEqual(view.transcript.slice(0, 4).map(entry => entry.kind), ['user', 'agent', 'user', 'agent'])
  assert.equal(view.transcript[1].stopReason, 'cancelled')
  assert.equal(view.transcript[3].stopReason, 'error')
  assert.equal(view.transcript[3].streaming, false)
  assert.ok(view.transcript.some(entry => entry.kind === 'notice' && entry.level === 'error'))

  const failedNotices = view.transcript.filter(entry => entry.kind === 'notice' && entry.level === 'error').length
  const follow = chat.send({
    text: '/fixture-fork-context',
    requestKey: 'after-rejected-steer',
    sendFence: view.sendFence,
    expectSessionId: view.sessionId,
    expectDirectory: work,
  })
  assert.equal(follow.ok, true, JSON.stringify(follow))
  await waitFor(() => {
    const current = chat.getSnapshot()
    return current.phase === 'ready'
      && current.transcript.some(entry => entry.kind === 'agent' && typeof entry.text === 'string' && entry.text.includes('Inherited from none'))
  }, 10000, () => JSON.stringify(chat.getSnapshot()))
  const afterFollow = chat.getSnapshot()
  assert.equal(
    afterFollow.transcript.filter(entry => entry.kind === 'notice' && entry.level === 'error').length,
    failedNotices,
    'the next prompt does not fail behind the cancelled request',
  )
  const lastAgent = afterFollow.transcript.findLast(entry => entry.kind === 'agent')
  assert.equal(lastAgent.stopReason, 'end_turn')
  assert.match(lastAgent.text, /Inherited from none/)
})

test('a rejected steer against a stalled turn times out to idle instead of ready', async t => {
  const { chat, work, config } = fixtureChat(t, ['--steering'])
  config.teardownTimeoutMs = 150
  assert.equal((await chat.connect(work)).ok, true)
  const sessionId = chat.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')
  assert.equal(chat.send({ text: '/fixture-stalled-turn' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working')
  const attempted = steer(chat, '/fixture-steer-reject', 'steer-stalled-reject')
  assert.equal(attempted.ok, true, JSON.stringify(attempted))
  await waitFor(() => chat.getSnapshot().phase === 'idle', 5000, () => JSON.stringify(chat.getSnapshot()))
  const view = chat.getSnapshot()
  assert.equal(view.phase, 'idle')
  assert.equal(view.sessionId, null)
  assert.equal(view.idleSession?.sessionId, sessionId)
  const agents = view.transcript.filter(entry => entry.kind === 'agent')
  assert.equal(agents.length, 2)
  assert.equal(agents[0].stopReason, 'cancelled')
  assert.equal(agents[1].stopReason, 'error')
  assert.match(agents[1].error ?? '', /waiting for a permission or question answer/)
  assert.equal(view.transcript.findLast(entry => entry.kind === 'notice')?.text, 'prompt-failed')
})

test('a media-rejected steer against a stalled turn preserves media-rejected notice and segment error', async t => {
  const { chat, work, config } = fixtureChat(t, ['--steering', '--reject-media-32602'])
  config.teardownTimeoutMs = 150
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-stalled-turn' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working')
  const running = chat.getSnapshot()
  const turn = logicalTurn(running)
  const attempted = chat.send({
    text: 'attach image',
    attachments: [{ name: 'pic.png', mimeType: 'image/png', data: Buffer.from([137, 80, 78, 71]).toString('base64') }],
    steer: true,
    requestKey: 'steer-media-stalled',
    sendFence: running.sendFence,
    expectSessionId: running.sessionId,
    expectDirectory: running.directory,
    expectTurnId: turn.id,
    expectTurnAt: turn.at,
  })
  assert.equal(attempted.ok, true, JSON.stringify(attempted))
  await waitFor(() => chat.getSnapshot().phase === 'idle', 5000, () => JSON.stringify(chat.getSnapshot()))
  const view = chat.getSnapshot()
  const agents = view.transcript.filter(entry => entry.kind === 'agent')
  assert.equal(agents.length, 2)
  assert.equal(agents[1].stopReason, 'error')
  assert.equal(agents[1].error, 'media-rejected')
  assert.equal(view.transcript.findLast(entry => entry.kind === 'notice')?.text, 'media-rejected')
})

test('steered segments keep non-overlapping durations in transcript and sessionStats', async t => {
  const { chat, work } = fixtureChat(t, ['--steering'])
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-paced-stream overlap' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('overlap-chunk-01')
  })
  assert.equal(steer(chat, '/fixture-steer-slow second', 'steer-duration').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))
  const view = chat.getSnapshot()
  const agents = view.transcript.filter(entry => entry.kind === 'agent')
  assert.equal(agents.length, 2)
  assert.equal(agents[0].durationMs, Math.max(0, agents[1].at - agents[0].at))
  assert.equal(view.sessionStats.durationMs, agents[0].durationMs + agents[1].durationMs)
})

test('stored history keeps user, assistant, user, assistant order across a steer', async t => {
  const history = new ConversationStore()
  const { chat, work } = fixtureChat(t, ['--steering'], history)
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-steer-first' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('before-steer')
  })
  assert.equal(steer(chat, '/fixture-steer-slow stored', 'steer-stored').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))
  const listed = await history.list(work)
  assert.ok(listed.conversations.length > 0)
  const record = await history.get(listed.conversations[0].id)
  assert.ok(record !== null)
  assert.deepEqual(record.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant'])
  assert.match(record.messages[0].text, /\/fixture-steer-first/)
  assert.match(record.messages[1].text, /before-steer/)
  assert.match(record.messages[2].text, /fixture-steer-slow stored/)
  assert.match(record.messages[3].text, /stored/)
})

test('consecutive steers keep every history row in transcript order', async t => {
  const history = new ConversationStore()
  const { chat, work } = fixtureChat(t, ['--steering'], history)
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-paced-stream triple' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('triple-chunk-01')
  })
  assert.equal(steer(chat, 'fast middle reply', 'steer-middle').ok, true)
  await waitFor(() => {
    const entries = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')
    return entries.length === 2 && entries[1].text.includes('fast middle reply')
  })
  assert.equal(steer(chat, '/fixture-steer-slow third reply', 'steer-third').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))
  const listed = await history.list(work)
  const record = await history.get(listed.conversations[0].id)
  assert.deepEqual(record.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  assert.match(record.messages[2].text, /fast middle reply/)
  assert.match(record.messages[4].text, /fixture-steer-slow third reply/)
})

test('POST /send forwards a boolean steer flag to the running turn', async t => {
  const { chat, work, config } = fixtureChat(t, ['--steering'])
  const routes = new Map()
  const dispose = registerChatRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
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
  t.after(async () => {
    dispose()
    await new Promise(resolve => server.close(() => resolve()))
  })
  const base = `http://127.0.0.1:${server.address().port}${ROUTE_BASE}`
  const post = async (path, body) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await chat.connect(work)).ok, true)
  const initial = chat.getSnapshot()
  const first = await post('/send', {
    text: '/fixture-steer-first',
    requestKey: 'route-first',
    sendFence: initial.sendFence,
    expectSessionId: initial.sessionId,
    expectDirectory: work,
  })
  assert.equal(first.body.ok, true, JSON.stringify(first.body))
  assert.equal(first.body.value.steeringSupported, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('before-steer')
  })
  const view = chat.getSnapshot()
  const turn = logicalTurn(view)
  const invalid = await post('/send', {
    text: 'bad flag',
    steer: 'yes',
    requestKey: 'route-invalid',
    sendFence: view.sendFence,
    expectSessionId: view.sessionId,
    expectDirectory: work,
  })
  assert.equal(invalid.status, 400)
  const unbound = await post('/send', {
    text: 'steer without a logical turn',
    steer: true,
    requestKey: 'route-steer-unbound',
    sendFence: view.sendFence,
    expectSessionId: view.sessionId,
    expectDirectory: work,
  })
  assert.equal(unbound.status, 200)
  assert.equal(unbound.body.ok, false)
  assert.equal(unbound.body.error.code, 'turn-changed')
  const steered = await post('/send', {
    text: '/fixture-steer-slow route-steer',
    steer: true,
    requestKey: 'route-steer',
    sendFence: view.sendFence,
    expectSessionId: view.sessionId,
    expectDirectory: work,
    expectTurnId: turn.id,
    expectTurnAt: turn.at,
  })
  assert.equal(steered.body.ok, true, JSON.stringify(steered.body))
  assert.deepEqual(steered.body.value.transcript.map(entry => entry.kind), ['user', 'agent', 'user', 'agent'])
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot()))
})
