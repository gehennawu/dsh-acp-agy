/**
 * Offline ACP tests for `session/fork` and `-32002` session-unavailable handling.
 *
 * Every check runs against `fixtures/offline-acp-agent.mjs` with temporary
 * state and workspace folders, never spawning real `agy`.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig, OFFLINE_AGENT_PATH } from '../host/config.js'
import { ConversationStore } from '../host/history-store.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {() => unknown} [describe] - failure context.
 * @returns {Promise<unknown>} truthy result.
 */
async function waitFor(predicate, timeoutMs = 10000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Create an isolated temporary workspace pair and fixture state path.
 * @param {import('node:test').TestContext} t - test context.
 * @returns {{root: string, mainDir: string, auxDir: string, stateFile: string}} temp paths.
 */
function isolatedFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-fork-')))
  const mainDir = realpathSync(mkdtempSync(join(root, 'main-')))
  const auxDir = realpathSync(mkdtempSync(join(root, 'aux-')))
  const stateFile = join(root, 'fixture-state.json')
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  return { root, mainDir, auxDir, stateFile }
}

/**
 * Create a chat backed by the offline fixture script with custom flags.
 *
 * Uses `mode: 'real'` pointed at `node fixtures/offline-acp-agent.mjs` with an
 * injected permissive process gate (so host-wide `agy` scans are not needed).
 * @param {import('node:test').TestContext} t - test context.
 * @param {string[]} [extraArgs] - extra fixture argv flags.
 * @param {{history?: ConversationStore | null, multiRoot?: boolean}} [options] - chat options.
 * @returns {{chat: AntigravityChat, mainDir: string, auxDir: string, config: ReturnType<typeof normalizeConfig>}} chat setup.
 */
function createFixtureChat(t, extraArgs = [], options = {}) {
  const { mainDir, auxDir, stateFile } = isolatedFixture(t)
  const config = normalizeConfig({
    mode: 'real',
    sessionWorkingDirectory: mainDir,
    real: {
      enabled: true,
      command: process.execPath,
      args: [OFFLINE_AGENT_PATH, `--state=${stateFile}`, ...extraArgs],
      workingDirectory: mainDir,
    },
  })
  const workspaces = options.multiRoot
    ? [{ path: mainDir, title: 'Main' }, { path: auxDir, title: 'Aux' }]
    : [{ path: mainDir, title: 'Main' }]
  const gate = { tryAcquire: () => ({ release: () => {} }) }
  const chat = new AntigravityChat(config, () => workspaces, options.history ?? null, null, null, null, gate)
  t.after(() => { chat.dispose() })
  return { chat, mainDir, auxDir, config }
}

/**
 * Serve registered routes over a temporary HTTP listener.
 * @param {Map<string, Function>} routes - mounted routes.
 * @returns {Promise<{base: string, close: () => Promise<void>}>} server handle.
 */
async function serveRoutes(routes) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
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
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('default offline agent does not advertise sessionCapabilities.fork and fork refuses cleanly', async t => {
  const config = normalizeConfig({ mode: 'offline' })
  const project = realpathSync(fileURLToPath(new URL('../fixtures/', import.meta.url)))
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'Fixture' }])
  t.after(() => { chat.dispose() })

  const connected = await chat.connect(project)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const snap = chat.getSnapshot()
  assert.equal(snap.sessionCapabilities?.fork, false)

  const forked = await chat.forkSession()
  assert.equal(forked.ok, false)
  assert.equal(forked.error.code, 'fork-unsupported')
  assert.equal(chat.getSnapshot().sessionId, snap.sessionId)
  assert.equal(chat.getSnapshot().phase, 'ready')
})

test('session/fork branches the idle live session on the same ACP child, isolates history and notes non-replay', async t => {
  const history = new ConversationStore()
  const { chat, mainDir, config } = createFixtureChat(t, ['--fork', '--fork-title=Branched Check'], { history })
  const routes = new Map()
  const disposeRoutes = registerChatRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }, chat, config)
  const server = await serveRoutes(routes)
  t.after(async () => {
    disposeRoutes()
    await server.close()
  })

  const post = async (suffix, body) => (await fetch(`${server.base}${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })).json()

  assert.equal((await chat.connect(mainDir)).ok, true)
  const initial = chat.getSnapshot()
  assert.equal(initial.sessionCapabilities?.fork, true)
  const pidBefore = chat.getDiagnostics().child.pid
  assert.equal(typeof pidBefore, 'number')

  // Complete one turn on the source session so it has transcript + history.
  assert.equal(chat.send({ text: '/fixture-clear' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const sourceSnap = chat.getSnapshot()
  const sourceId = sourceSnap.sessionId
  const sourceFence = sourceSnap.sendFence
  assert.ok(sourceSnap.transcript.some(entry => entry.kind === 'user'))

  // Route validates required bindings and rejects stale fences / wrong session.
  const missingBody = await post('/fork', {})
  assert.equal(missingBody.ok, false)
  assert.equal(missingBody.error.code, 'invalid-request')

  const staleFence = await post('/fork', {
    sendFence: 'stale-fence',
    expectSessionId: sourceId,
    expectDirectory: mainDir,
  })
  assert.equal(staleFence.ok, false)
  assert.equal(staleFence.error.code, 'send-fence-stale')

  const wrongSession = await post('/fork', {
    sendFence: sourceFence,
    expectSessionId: 'wrong-session',
    expectDirectory: mainDir,
  })
  assert.equal(wrongSession.ok, false)
  assert.equal(wrongSession.error.code, 'session-changed')

  // Valid fork switches to a new session id on the exact same ACP child PID.
  const forked = await post('/fork', {
    sendFence: sourceFence,
    expectSessionId: sourceId,
    expectDirectory: mainDir,
  })
  assert.equal(forked.ok, true, JSON.stringify(forked))
  const after = forked.value
  assert.equal(after.phase, 'ready')
  assert.notEqual(after.sessionId, sourceId)
  assert.notEqual(after.sendFence, sourceFence)
  assert.equal(after.directory, mainDir)
  assert.equal(after.sessionTitle, 'Branched Check')
  assert.deepEqual(after.commands.map(c => c.name), ['fixture-plan', 'fixture-review'])
  assert.equal(after.options.find(item => item.kind === 'model')?.currentValue, 'Fixture A')
  assert.equal(chat.getDiagnostics().child.pid, pidBefore, 'fork must reuse the same ACP child process')

  // Old messages are NOT replayed; only the explicit non-replay notice is shown.
  assert.equal(after.transcript.length, 1)
  assert.equal(after.transcript[0].kind, 'notice')
  assert.equal(after.transcript[0].level, 'info')
  assert.equal(after.transcript[0].text, 'forked')

  // Stale fence from the parent session is refused on /send.
  const staleSend = await post('/send', {
    text: '/fixture-fork-context',
    requestKey: 'stale-parent-key',
    sendFence: sourceFence,
    expectSessionId: sourceId,
    expectDirectory: mainDir,
  })
  assert.equal(staleSend.ok, false)
  assert.equal(staleSend.error.code, 'session-changed')

  // Prompting the branch inherits the source session id in the agent and creates an isolated DSH history row.
  const sent = await post('/send', {
    text: '/fixture-fork-context',
    requestKey: 'fork-turn-1',
    sendFence: after.sendFence,
    expectSessionId: after.sessionId,
    expectDirectory: mainDir,
  })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const branchAgent = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.match(branchAgent.text, new RegExp(`Inherited from ${sourceId}`))

  const listed = await history.list(mainDir)
  assert.equal(listed.conversations.length, 2)
  const sourceRecord = listed.conversations.find(row => row.nativeSessionId === sourceId)
  const branchRecord = listed.conversations.find(row => row.nativeSessionId === after.sessionId)
  assert.ok(sourceRecord && branchRecord && sourceRecord.id !== branchRecord.id)

  // Deleting the branch history leaves the source history intact.
  await history.delete(branchRecord.id)
  const afterDelete = await history.list(mainDir)
  assert.deepEqual(afterDelete.conversations.map(row => row.nativeSessionId), [sourceId])
})

test('fork refuses busy, multi-workspace, history-view, rejection and same-id replies without losing the source session', async t => {
  // 1. Multi-workspace sessions are refused in v1 instead of dropping roots.
  const multi = createFixtureChat(t, ['--fork', '--additional-directories'], { multiRoot: true })
  assert.equal((await multi.chat.connect(multi.mainDir, { additionalDirectories: [multi.auxDir] })).ok, true)
  const multiFork = await multi.chat.forkSession()
  assert.equal(multiFork.ok, false)
  assert.equal(multiFork.error.code, 'fork-multi-root-unsupported')
  multi.chat.disconnect()

  // 2. Rejected fork leaves source session intact.
  const rejected = createFixtureChat(t, ['--fork', '--reject-fork'])
  assert.equal((await rejected.chat.connect(rejected.mainDir)).ok, true)
  const sourceBeforeReject = rejected.chat.getSnapshot()
  const rejectOutcome = await rejected.chat.forkSession()
  assert.equal(rejectOutcome.ok, false)
  assert.equal(rejectOutcome.error.code, 'fork-failed')
  assert.equal(rejected.chat.getSnapshot().sessionId, sourceBeforeReject.sessionId)
  assert.equal(rejected.chat.getSnapshot().sendFence, sourceBeforeReject.sendFence)
  assert.equal(rejected.chat.getSnapshot().phase, 'ready')
  rejected.chat.disconnect()

  // 3. Same-id fork response is rejected as fork-invalid.
  const sameId = createFixtureChat(t, ['--fork', '--fork-same-id'])
  assert.equal((await sameId.chat.connect(sameId.mainDir)).ok, true)
  const sameSourceId = sameId.chat.getSnapshot().sessionId
  const sameOutcome = await sameId.chat.forkSession()
  assert.equal(sameOutcome.ok, false)
  assert.equal(sameOutcome.error.code, 'fork-invalid')
  assert.equal(sameId.chat.getSnapshot().sessionId, sameSourceId)
  sameId.chat.disconnect()

  // 4. Busy guards: working turn, permission waiting, history view, and concurrent fork.
  const history = new ConversationStore()
  const delayed = createFixtureChat(t, ['--fork', '--fork-delay=150'], { history })
  assert.equal((await delayed.chat.forkSession()).error.code, 'not-connected')
  assert.equal((await delayed.chat.connect(delayed.mainDir)).ok, true)
  assert.equal(delayed.chat.send({ text: 'trigger permission' }).ok, true)
  assert.equal((await delayed.chat.forkSession()).error.code, 'busy')
  await waitFor(() => delayed.chat.getSnapshot().permission !== null)
  assert.equal((await delayed.chat.forkSession()).error.code, 'busy')
  delayed.chat.choosePermission('allow-once')
  await waitFor(() => delayed.chat.getSnapshot().phase === 'ready')

  const saved = (await history.list(delayed.mainDir)).conversations[0]
  assert.equal((await delayed.chat.openHistory(saved.id)).ok, true)
  assert.equal((await delayed.chat.forkSession()).error.code, 'busy')
  delayed.chat.closeHistory()

  const firstFork = delayed.chat.forkSession()
  const secondFork = delayed.chat.forkSession()
  assert.equal((await secondFork).error.code, 'busy')
  assert.equal(delayed.chat.send({ text: 'blocked during fork' }).error.code, 'busy')
  assert.equal((await firstFork).ok, true)
})

test('1.5.23 -32002 on prompt, config-option and fork surfaces session-unavailable without retrying; <=1.5.22 keeps generic failures', async t => {
  // 1.5.23 path: -32002 for unknown runtime session
  const modern = createFixtureChat(t, ['--fork', '--unknown-session-32002'])
  assert.equal((await modern.chat.connect(modern.mainDir)).ok, true)
  assert.equal(modern.chat.send({ text: '/fixture-drop-session' }).ok, true)
  await waitFor(() => modern.chat.getSnapshot().phase === 'ready')

  // session/set_config_option -> session-unavailable
  const modelOption = modern.chat.getSnapshot().options.find(item => item.kind === 'model')
  const altChoice = modelOption.choices.find(choice => choice.value !== modelOption.currentValue)
  const optionOutcome = await modern.chat.setOption(modelOption.id, altChoice.value)
  assert.equal(optionOutcome.ok, false)
  assert.equal(optionOutcome.error.code, 'session-unavailable')
  assert.doesNotMatch(optionOutcome.error.message, /unknown session/i)

  // session/fork -> session-unavailable
  const forkOutcome = await modern.chat.forkSession()
  assert.equal(forkOutcome.ok, false)
  assert.equal(forkOutcome.error.code, 'session-unavailable')

  // session/prompt -> turn.error = 'session-unavailable', stopReason = 'error', notice = 'session-unavailable'
  assert.equal(modern.chat.send({ text: 'hello after expire' }).ok, true)
  await waitFor(() => modern.chat.getSnapshot().phase === 'ready')
  const snap = modern.chat.getSnapshot()
  const failedTurn = snap.transcript.findLast(entry => entry.kind === 'agent')
  assert.equal(failedTurn.stopReason, 'error')
  assert.equal(failedTurn.error, 'session-unavailable')
  const lastNotice = snap.transcript.at(-1)
  assert.equal(lastNotice.kind, 'notice')
  assert.equal(lastNotice.level, 'error')
  assert.equal(lastNotice.text, 'session-unavailable')
  modern.chat.disconnect()

  // <=1.5.22 path: -32602 keeps generic option-failed and prompt-failed
  const legacy = createFixtureChat(t, [])
  assert.equal((await legacy.chat.connect(legacy.mainDir)).ok, true)
  assert.equal(legacy.chat.send({ text: '/fixture-drop-session' }).ok, true)
  await waitFor(() => legacy.chat.getSnapshot().phase === 'ready')

  const legacyOpt = legacy.chat.getSnapshot().options.find(item => item.kind === 'model')
  const legacyAlt = legacyOpt.choices.find(choice => choice.value !== legacyOpt.currentValue)
  const legacyOptOutcome = await legacy.chat.setOption(legacyOpt.id, legacyAlt.value)
  assert.equal(legacyOptOutcome.ok, false)
  assert.equal(legacyOptOutcome.error.code, 'option-failed')

  assert.equal(legacy.chat.send({ text: 'hello legacy expire' }).ok, true)
  await waitFor(() => legacy.chat.getSnapshot().phase === 'ready')
  assert.equal(legacy.chat.getSnapshot().transcript.at(-1).text, 'prompt-failed')
})

test('ordinary fork with older agent and message IDs cannot silently fork from the wrong turn', async t => {
  const { chat, mainDir } = createFixtureChat(t, ['--fork', '--fork-message-id', '--legacy-fork'])
  assert.equal((await chat.connect(mainDir)).ok, true)
  assert.equal(chat.send({ text: '/fixture-clear' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const snap = chat.getSnapshot()
  assert.equal(snap.transcript.find(entry => entry.kind === 'agent').forkMessageId, undefined)
  assert.equal((await chat.forkSession({ messageId: 'msg-step-1' })).error.code, 'fork-unsupported')
  assert.equal(chat.getSnapshot().sessionId, snap.sessionId)
  assert.equal((await chat.forkSession()).ok, true)
})

test('1.5.28 per-turn fork captures messageId, sends _meta.jetbrains.air.fork, and surfaces -32602 as fork-message-invalid', async t => {
  const { chat, mainDir, config } = createFixtureChat(t, ['--fork', '--fork-message-id'])
  const routes = new Map()
  const disposeRoutes = registerChatRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }, chat, config)
  const server = await serveRoutes(routes)
  t.after(async () => {
    disposeRoutes()
    await server.close()
  })

  const post = async (suffix, body) => (await fetch(`${server.base}${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })).json()

  assert.equal((await chat.connect(mainDir)).ok, true)
  assert.equal(chat.send({ text: 'turn one' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  chat.choosePermission('allow-once')
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const snap = chat.getSnapshot()
  const agentTurn = snap.transcript.find(entry => entry.kind === 'agent')
  assert.equal(typeof agentTurn.forkMessageId, 'string')
  assert.ok(agentTurn.forkMessageId.startsWith('msg-step-'))

  // Empty or non-string messageId is rejected at the route boundary.
  const badRoute = await post('/fork', {
    sendFence: snap.sendFence,
    expectSessionId: snap.sessionId,
    expectDirectory: mainDir,
    messageId: '   ',
  })
  assert.equal(badRoute.ok, false)
  assert.equal(badRoute.error.code, 'invalid-request')

  // Unknown messageId rejected by agent with -32602 surfaces fork-message-invalid.
  const unknownMsg = await post('/fork', {
    sendFence: snap.sendFence,
    expectSessionId: snap.sessionId,
    expectDirectory: mainDir,
    messageId: 'msg-does-not-exist',
  })
  assert.equal(unknownMsg.ok, false)
  assert.equal(unknownMsg.error.code, 'fork-message-invalid')
  assert.equal(chat.getSnapshot().sessionId, snap.sessionId)

  // Valid messageId forks via _meta.jetbrains.air.fork and switches to the branch.
  const forked = await post('/fork', {
    sendFence: snap.sendFence,
    expectSessionId: snap.sessionId,
    expectDirectory: mainDir,
    messageId: agentTurn.forkMessageId,
  })
  assert.equal(forked.ok, true, JSON.stringify(forked))
  const after = forked.value
  assert.notEqual(after.sessionId, snap.sessionId)

  assert.equal(chat.send({ text: '/fixture-fork-context' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const contextReply = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.match(contextReply.text, new RegExp(`Inherited from ${snap.sessionId} at ${agentTurn.forkMessageId}`))
})
