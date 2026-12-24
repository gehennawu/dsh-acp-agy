import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeConfig } from '../host/config.js'
import { MultiChat } from '../host/multi-chat.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {string | (() => string)} [detail] - failure context.
 * @returns {Promise<unknown>} the truthy predicate value.
 */
async function waitFor(predicate, timeoutMs = 10000, detail = '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) {
      const message = typeof detail === 'function' ? detail() : detail
      throw new Error(`condition was not met: ${message}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** @param {number} milliseconds - delay. @returns {Promise<void>} resolves later. */
function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

/**
 * Read the fixture's line-delimited trace. A process can still be appending
 * its final line, so a partial trailing line is ignored.
 * @param {string} path - trace file.
 * @returns {any[]} decoded events.
 */
function traceEvents(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return text.split('\n').flatMap(line => {
    if (line.trim() === '') return []
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

/** @param {string} path - trace file. @returns {number[]} started fixture pids. */
function startedPids(path) {
  return traceEvents(path)
    .filter(event => event.type === 'process' && event.event === 'start')
    .map(event => event.pid)
}

/** @param {string} path - trace file. @returns {Set<number>} exited fixture pids. */
function exitedPids(path) {
  return new Set(traceEvents(path)
    .filter(event => event.type === 'process' && event.event === 'exit')
    .map(event => event.pid))
}

/** @param {string} path - trace file. @returns {any[]} received ACP requests. */
function requests(path) {
  return traceEvents(path).filter(event => event.type === 'request')
}

/**
 * Create an offline MultiChat with isolated history and process tracing.
 * The workspace is registered as the configured session default so the
 * facade accepts it without a fake DSH workspace list.
 * @param {import('node:test').TestContext} t - test context.
 * @param {{idleTimeoutMs?: number}} [options] - test overrides.
 * @returns {{chat: MultiChat, workspace: string, state: string, trace: string}} harness.
 */
function makeMultiChat(t, { idleTimeoutMs = 0, teardownTimeoutMs, extraArgs = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-multi-chat-'))
  const createdWorkspace = join(root, 'workspace')
  mkdirSync(createdWorkspace)
  const workspace = realpathSync(createdWorkspace)
  const state = join(root, 'sessions.json')
  const trace = join(root, 'trace.jsonl')
  const chat = new MultiChat(normalizeConfig({
    mode: 'offline',
    teardownTimeoutMs,
    sessionWorkingDirectory: workspace,
    idleTimeoutMs,
    offline: { args: [`--state=${state}`, `--trace=${trace}`, '--close', ...extraArgs] },
  }), () => [], null)
  t.after(async () => {
    await chat.dispose()
    const deadline = Date.now() + 3000
    while (startedPids(trace).some(pid => !exitedPids(trace).has(pid)) && Date.now() < deadline) {
      await sleep(20)
    }
    rmSync(root, { recursive: true, force: true })
  })
  return { chat, workspace, state, trace }
}

/**
 * Switch the facade and read that slot's view. Tests switch explicitly so
 * they also prove that the selected slot, not the newest session, owns input.
 * @param {MultiChat} chat - facade under test.
 * @param {string} slot - slot id.
 * @returns {ReturnType<MultiChat['getSnapshot']>} selected view.
 */
function view(chat, slot) {
  chat.selectSlot(slot)
  return chat.getSnapshot()
}

/**
 * Concatenate all text rendered in a transcript.
 * @param {any[]} transcript - display transcript.
 * @returns {string} visible text.
 */
function transcriptText(transcript) {
  return transcript
    .filter(entry => entry.kind === 'agent' || entry.kind === 'user')
    .map(entry => entry.text ?? '')
    .join('\n')
}

test('offline multi-chat shares one stand-in process across two sessions with isolated permissions', async t => {
  const { chat, workspace, trace } = makeMultiChat(t)
  const connectedA = await chat.connect(workspace, { newSession: true })
  assert.equal(connectedA.ok, true, JSON.stringify(connectedA))
  const first = chat.getSnapshot()
  const slotA = first.activeSlot
  const sessionA = first.sessionId
  assert.equal(typeof slotA, 'string')
  assert.equal(typeof sessionA, 'string')
  assert.equal(first.directory, workspace)
  assert.equal(first.liveSessions.length, 1)
  assert.equal(first.liveSessions[0].slot, slotA)
  assert.equal(first.liveSessions[0].sessionId, sessionA)
  assert.equal(Object.hasOwn(first.liveSessions[0], 'pendingPermission'), true)
  assert.equal(Object.hasOwn(first.liveSessions[0], 'pendingElicitation'), true)

  const connectedB = await chat.connect(workspace, { newSession: true })
  assert.equal(connectedB.ok, true, JSON.stringify(connectedB))
  const second = chat.getSnapshot()
  const slotB = second.activeSlot
  const sessionB = second.sessionId
  assert.notEqual(slotB, slotA)
  assert.notEqual(sessionB, sessionA)
  assert.equal(second.directory, workspace)
  assert.equal(second.liveSessions.length, 2)
  for (const live of second.liveSessions) {
    assert.equal(live.directory, workspace)
    assert.equal(Object.hasOwn(live, 'title'), true)
    assert.equal(Object.hasOwn(live, 'phase'), true)
    assert.equal(Object.hasOwn(live, 'pendingPermission'), true)
    assert.equal(Object.hasOwn(live, 'pendingElicitation'), true)
  }
  assert.equal(startedPids(trace).length, 1)
  assert.equal(requests(trace).filter(event => event.method === 'initialize').length, 1)

  view(chat, slotA)
  assert.equal(chat.send({ text: 'first conversation' }).ok, true)
  view(chat, slotB)
  assert.equal(chat.send({ text: 'second conversation' }).ok, true)

  await waitFor(() => chat.getSnapshot().liveSessions.length === 2
    && chat.getSnapshot().liveSessions.every(live => live.pendingPermission), 10000,
  () => JSON.stringify(chat.getSnapshot().liveSessions))
  const pendingA = view(chat, slotA).permission
  assert.equal(pendingA.toolCall.title, 'Offline stand-in permission check')
  assert.equal(chat.choosePermission('allow-once').ok, true)
  await waitFor(() => {
    const firstLive = chat.getSnapshot().liveSessions.find(live => live.slot === slotA)
    const secondLive = chat.getSnapshot().liveSessions.find(live => live.slot === slotB)
    return firstLive?.phase === 'ready' && !firstLive.pendingPermission && secondLive?.pendingPermission
  }, 10000, () => JSON.stringify(chat.getSnapshot().liveSessions))

  const pendingB = view(chat, slotB).permission
  assert.notEqual(pendingB.id, pendingA.id)
  assert.equal(chat.choosePermission('reject-once').ok, true)
  await waitFor(() => chat.getSnapshot().liveSessions.every(live => live.phase === 'ready' && !live.pendingPermission),
    10000, () => JSON.stringify(chat.getSnapshot().liveSessions))

  const viewA = view(chat, slotA)
  const viewB = view(chat, slotB)
  const textA = transcriptText(viewA.transcript)
  const textB = transcriptText(viewB.transcript)
  assert.match(textA, new RegExp(sessionA))
  assert.doesNotMatch(textA, new RegExp(sessionB))
  assert.match(textB, new RegExp(sessionB))
  assert.doesNotMatch(textB, new RegExp(sessionA))
  assert.match(textA, /first conversation/)
  assert.doesNotMatch(textA, /second conversation/)
  assert.match(textB, /second conversation/)
  assert.doesNotMatch(textB, /first conversation/)
  assert.equal(viewA.transcript.find(entry => entry.kind === 'agent').tools[0].status, 'completed')
  assert.equal(viewB.transcript.find(entry => entry.kind === 'agent').tools[0].status, 'failed')
  assert.equal(startedPids(trace).length, 1)
})

test('a child request withdrawal only advances its own virtual session queue', async t => {
  const { chat, workspace, trace } = makeMultiChat(t)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  assert.equal(chat.send({ text: '/fixture-child-permission-fifo' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission?.queuedCount === 1)
  const first = chat.getSnapshot().permission
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot
  const sessionB = chat.getSnapshot().sessionId
  assert.equal(chat.send({ text: '/fixture-child-withdraw' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission?.sourceSessionId === `${sessionB}:child-withdraw-b`)
  const sibling = chat.getSnapshot().permission
  assert.equal(chat.choosePermission('allow-once', first.id).error.code, 'permission-stale')
  assert.equal(chat.choosePermission('allow-once', sibling.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal(view(chat, slotA).permission.id, first.id)
  assert.equal(chat.choosePermission('reject-once', first.id).ok, true)
  assert.equal(chat.choosePermission('allow-once', chat.getSnapshot().permission.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal(view(chat, slotB).permission, null)
  assert.equal(startedPids(trace).length, 1)
})

test('cancelling one streaming session leaves another session and its pending permission intact', async t => {
  const { chat, workspace, trace } = makeMultiChat(t)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot
  const sessionB = chat.getSnapshot().sessionId

  view(chat, slotA)
  assert.equal(chat.send({ text: '/fixture-paced-stream ALPHA' }).ok, true)
  view(chat, slotB)
  assert.equal(chat.send({ text: 'second conversation waits for its permission' }).ok, true)

  await waitFor(() => {
    const a = view(chat, slotA)
    const b = view(chat, slotB)
    return a.phase === 'working' && a.transcript.some(entry => entry.kind === 'agent' && entry.streaming
      && entry.text.includes('ALPHA-chunk-'))
      && b.permission !== null && transcriptText(b.transcript).includes(sessionB)
  }, 10000, () => JSON.stringify([view(chat, slotA), view(chat, slotB)]))

  const permissionB = view(chat, slotB).permission
  assert.match(transcriptText(view(chat, slotA).transcript), /ALPHA-chunk-/)
  assert.doesNotMatch(transcriptText(view(chat, slotA).transcript), new RegExp(sessionB))
  assert.doesNotMatch(transcriptText(view(chat, slotB).transcript), /ALPHA-chunk-/)

  view(chat, slotA)
  assert.equal(chat.cancel().ok, true)
  await waitFor(() => view(chat, slotA).phase === 'ready', 10000,
    () => JSON.stringify(view(chat, slotA)))
  const cancelledA = view(chat, slotA).transcript.find(entry => entry.kind === 'agent')
  assert.equal(cancelledA.streaming, false)
  assert.equal(cancelledA.stopReason, 'cancelled')
  assert.match(cancelledA.text, /ALPHA-chunk-/)

  const stillPendingB = view(chat, slotB)
  assert.equal(stillPendingB.phase, 'working')
  assert.equal(stillPendingB.permission.id, permissionB.id)
  assert.equal(stillPendingB.cancelRequested, false)
  assert.equal(chat.choosePermission('allow-once').ok, true)
  await waitFor(() => view(chat, slotB).phase === 'ready', 10000,
    () => JSON.stringify(view(chat, slotB)))
  const completedB = view(chat, slotB)
  const textB = transcriptText(completedB.transcript)
  assert.match(textB, new RegExp(sessionB))
  assert.match(textB, /Permission was granted/)
  assert.doesNotMatch(textB, /ALPHA-chunk-/)
  assert.equal(completedB.transcript.find(entry => entry.kind === 'agent').stopReason, 'end_turn')
  assert.equal(startedPids(trace).length, 1)
  assert.equal(exitedPids(trace).size, 0)
})

test('closing one non-last session sends session/close without exiting the shared stand-in', async t => {
  const { chat, workspace, trace } = makeMultiChat(t)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  const sessionA = chat.getSnapshot().sessionId
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot
  const sessionB = chat.getSnapshot().sessionId
  await waitFor(() => startedPids(trace).length === 1, 10000)
  const pid = startedPids(trace)[0]

  view(chat, slotA)
  assert.equal(chat.send({ text: '/fixture-paced-stream ALPHA' }).ok, true)
  view(chat, slotB)
  assert.equal(chat.send({ text: '/fixture-paced-stream BRAVO' }).ok, true)
  await waitFor(() => {
    const a = view(chat, slotA)
    const b = view(chat, slotB)
    return a.phase === 'working' && transcriptText(a.transcript).includes('ALPHA-chunk-')
      && b.phase === 'working' && transcriptText(b.transcript).includes('BRAVO-chunk-')
  }, 10000, () => JSON.stringify([view(chat, slotA), view(chat, slotB)]))

  view(chat, slotA)
  assert.equal(chat.disconnect().ok, true)
  await waitFor(() => requests(trace).some(event => event.method === 'session/close'
    && event.params?.sessionId === sessionA), 10000,
  () => `session/close for ${sessionA} was not sent; trace=${JSON.stringify(traceEvents(trace))}`)
  await sleep(100)
  assert.equal(exitedPids(trace).has(pid), false)
  assert.equal(chat.getSnapshot().liveSessions.some(live => live.slot === slotA), false)
  const continuedB = view(chat, slotB)
  assert.equal(continuedB.phase, 'working')
  assert.equal(continuedB.sessionId, sessionB)
  const textB = transcriptText(continuedB.transcript)
  assert.match(textB, /BRAVO-chunk-/)
  assert.doesNotMatch(textB, /ALPHA-chunk-/)
  assert.doesNotMatch(textB, new RegExp(sessionA))
  await waitFor(() => view(chat, slotB).phase === 'ready', 10000,
    () => JSON.stringify(view(chat, slotB)))
  const completedB = view(chat, slotB)
  assert.match(transcriptText(completedB.transcript), /BRAVO-chunk-36/)
  assert.doesNotMatch(transcriptText(completedB.transcript), /ALPHA-chunk-/)
  assert.equal(completedB.transcript.find(entry => entry.kind === 'agent').stopReason, 'end_turn')
  assert.equal(startedPids(trace).length, 1)
  assert.equal(exitedPids(trace).has(pid), false)

  view(chat, slotB)
  assert.equal(chat.disconnect().ok, true)
  await waitFor(() => exitedPids(trace).has(pid), 10000,
    () => `last-session disconnect did not exit ${pid}; trace=${JSON.stringify(traceEvents(trace))}`)
})

test('an idle slot keeps its suspended identity while the shared process exits only after every slot is idle', async t => {
  const { chat, workspace, trace } = makeMultiChat(t, { idleTimeoutMs: 400 })
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  const sessionA = chat.getSnapshot().sessionId
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot
  const sessionB = chat.getSnapshot().sessionId
  await waitFor(() => startedPids(trace).length === 1, 10000)
  const pid = startedPids(trace)[0]

  view(chat, slotB)
  assert.equal(chat.send({ text: '/fixture-paced-stream BRAVO' }).ok, true)
  await waitFor(() => requests(trace).some(event => event.method === 'session/close'
    && event.params?.sessionId === sessionA), 10000,
  () => `idle slot ${sessionA} was not closed; trace=${JSON.stringify(traceEvents(trace))}`)
  assert.equal(exitedPids(trace).has(pid), false)
  const activeB = view(chat, slotB)
  assert.equal(activeB.phase, 'working')
  assert.match(transcriptText(activeB.transcript), /BRAVO-chunk-/)
  const suspendedA = chat.getSnapshot().liveSessions.find(live => live.slot === slotA)
  assert.notEqual(suspendedA, undefined)
  assert.equal(suspendedA.sessionId, sessionA)
  assert.equal(suspendedA.phase, 'idle')
  assert.equal(chat.getSnapshot().liveSessions.find(live => live.slot === slotB).sessionId, sessionB)
  assert.equal(exitedPids(trace).has(pid), false)

  await waitFor(() => view(chat, slotB).phase === 'ready', 10000,
    () => JSON.stringify(view(chat, slotB)))
  assert.match(transcriptText(view(chat, slotB).transcript), /BRAVO-chunk-36/)
  await waitFor(() => exitedPids(trace).has(pid), 10000,
    () => `shared worker ${pid} stayed after every slot went idle; trace=${JSON.stringify(traceEvents(trace))}`)
  assert.equal(startedPids(trace).length, 1)
  assert.equal(requests(trace).filter(event => event.method === 'initialize').length, 1)
  const remaining = chat.getSnapshot().liveSessions
  assert.equal(remaining.some(live => live.slot === slotA && live.sessionId === sessionA && live.phase === 'idle'), true)
  assert.equal(remaining.some(live => live.slot === slotB && live.sessionId === sessionB && live.phase === 'idle'), true)
})

test('an unanswered cancellation retires only the stuck session; resuming routes back to the same slot', async t => {
  const { chat, workspace, trace } = makeMultiChat(t, { teardownTimeoutMs: 300 })
  assert.equal((await chat.connect(workspace)).ok, true)
  const a = chat.getSnapshot()
  assert.equal(chat.send({ text: '/fixture-stalled-turn' }).ok, true)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const b = chat.getSnapshot()
  assert.equal((await chat.resumeSession(workspace, a.sessionId)).ok, true)
  assert.equal(chat.getSnapshot().activeSlot, a.activeSlot)
  assert.equal(requests(trace).filter(r => r.method === 'session/resume').length, 0)
  assert.equal(chat.cancel().ok, true)
  assert.equal(chat.selectSlot(b.activeSlot).ok, true)
  await waitFor(() => chat.getSnapshot().liveSessions.some(row => row.slot === a.activeSlot && row.phase === 'idle'))
  assert.equal(chat.getSnapshot().sessionId, b.sessionId)
  assert.equal(chat.getSnapshot().phase, 'ready')
  assert.equal((await chat.resumeSession(workspace, a.sessionId)).ok, true)
  assert.equal(chat.getSnapshot().activeSlot, a.activeSlot)
  assert.equal(chat.getSnapshot().phase, 'ready')
  assert.equal(requests(trace).filter(r => r.method === 'session/resume').length, 1)
  assert.equal(startedPids(trace).length, 1)
})

test('disposing the multi-chat facade exits the shared stand-in and refuses further sessions', async t => {
  const { chat, workspace, trace } = makeMultiChat(t)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot
  await waitFor(() => startedPids(trace).length === 1, 10000)
  const pid = startedPids(trace)[0]

  view(chat, slotA)
  assert.equal(chat.send({ text: '/fixture-paced-stream ALPHA' }).ok, true)
  view(chat, slotB)
  assert.equal(chat.send({ text: 'second conversation waits for permission' }).ok, true)
  await waitFor(() => {
    const a = view(chat, slotA)
    const b = view(chat, slotB)
    return a.phase === 'working' && transcriptText(a.transcript).includes('ALPHA-chunk-')
      && b.permission !== null
  }, 10000, () => JSON.stringify([view(chat, slotA), view(chat, slotB)]))

  await chat.dispose()
  await waitFor(() => exitedPids(trace).has(pid), 10000,
    () => `worker ${pid} did not exit; trace=${JSON.stringify(traceEvents(trace))}`)
  const closed = chat.getSnapshot()
  assert.equal(closed.liveSessions.length, 0)
  const refused = await chat.connect(workspace, { newSession: true })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'disposed')
  assert.equal(startedPids(trace).length, 1)
  assert.equal(requests(trace).filter(event => event.method === 'initialize').length, 1)
})

test('reconnecting from a sibling slot waits for the retiring shared process instead of failing busy', async t => {
  const { chat, workspace, trace } = makeMultiChat(t, { idleTimeoutMs: 250, extraArgs: ['--exit-delay=250'] })
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  const sessionA = chat.getSnapshot().sessionId
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot

  // Keep slotB busy briefly so slotA suspends into an idle slot while slotB stays live.
  assert.equal(chat.send({ text: '/fixture-paced-stream HOLD' }).ok, true)
  await waitFor(() => chat.getSnapshot().liveSessions.some(row => row.slot === slotA && row.phase === 'idle'), 10000)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000)
  const firstPid = startedPids(trace)[0]

  // Closing the only remaining live slot switches to paused slotA and starts stopping the shared child.
  const sessionB = chat.getSnapshot().sessionId
  assert.equal(chat.disconnect().ok, true)
  assert.equal(chat.getSnapshot().activeSlot, slotA)
  assert.equal(chat.getSnapshot().liveSessions.some(row => row.slot === slotB), false)

  // Wait until session/close finishes and the router begins its 250ms process exit delay.
  await waitFor(() => requests(trace).some(event => event.method === 'session/close'
    && event.params?.sessionId === sessionB), 5000)
  await sleep(50)
  assert.equal(exitedPids(trace).has(firstPid), false, 'old router child should still be inside its exit delay')

  // Resuming slotA while the old router child is retiring must wait for real exit and succeed cleanly.
  const resumed = await chat.resumeSession(workspace, sessionA)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(exitedPids(trace).has(firstPid), true)
  assert.equal(chat.getSnapshot().phase, 'ready')
  assert.equal(chat.getSnapshot().sessionId, sessionA)
})

test('background streaming chunks do not spam state revisions while phase and summary are unchanged', async t => {
  const { chat, workspace } = makeMultiChat(t)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot

  assert.equal(chat.send({ text: '/fixture-paced-stream BGSTREAM' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working' && transcriptText(chat.getSnapshot().transcript).includes('BGSTREAM-chunk-'), 10000)
  assert.equal(chat.selectSlot(slotA).ok, true)
  const revWhileBackgroundStreams = chat.getSnapshot().rev

  let wakes = 0
  const unwatch = chat.watchState(revWhileBackgroundStreams, () => { wakes += 1 })
  try {
    await sleep(150)
    assert.equal(wakes, 0, 'background text chunks must not wake foreground state watchers while summary is unchanged')
    await waitFor(() => chat.getSnapshot().liveSessions.find(row => row.slot === slotB)?.phase === 'ready', 10000)
    assert.equal(wakes, 1, 'watcher wakes once the background slot finishes and its summary changes')
  } finally {
    unwatch()
  }
})

test('closing a working non-last session sends session/cancel fallback when session/close times out', async t => {
  const { chat, workspace, trace } = makeMultiChat(t, { teardownTimeoutMs: 3000, extraArgs: ['--close-delay=1500'] })
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  const sessionA = chat.getSnapshot().sessionId
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot

  view(chat, slotA)
  assert.equal(chat.send({ text: '/fixture-paced-stream SLOWCLOSE' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working' && transcriptText(chat.getSnapshot().transcript).includes('SLOWCLOSE-chunk-'), 10000)

  assert.equal(chat.disconnect().ok, true)
  await waitFor(() => traceEvents(trace).some(event => event.type === 'notification'
    && event.method === 'session/cancel' && event.params?.sessionId === sessionA), 5000,
  () => `expected session/cancel fallback for ${sessionA}; trace=${JSON.stringify(traceEvents(trace))}`)
  assert.equal(view(chat, slotB).phase, 'ready')
})

test('liveSessions lists the most recently foregrounded session first', async t => {
  const { chat, workspace } = makeMultiChat(t)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot
  assert.deepEqual(chat.getSnapshot().liveSessions.map(row => row.slot), [slotB, slotA])

  assert.equal(chat.selectSlot(slotA).ok, true)
  assert.deepEqual(chat.getSnapshot().liveSessions.map(row => row.slot), [slotA, slotB])
})

test('queued follow-up sends on foreground slot while sibling streams and is fenced against slot switches', async t => {
  const { chat, workspace } = makeMultiChat(t)
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  const sessionA = chat.getSnapshot().sessionId
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot

  // Start a paced turn in slotB (background) and a paced turn in slotA (foreground).
  assert.equal(chat.send({ text: '/fixture-paced-stream SIBLING' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working' && transcriptText(chat.getSnapshot().transcript).includes('SIBLING-chunk-'), 10000)

  view(chat, slotA)
  assert.equal(chat.send({ text: '/fixture-paced-stream FIRST' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working' && transcriptText(chat.getSnapshot().transcript).includes('FIRST-chunk-'), 10000)
  const runningA = chat.getSnapshot()
  const runningTurnA = runningA.transcript.find(entry => entry.kind === 'agent' && entry.streaming === true)
  assert.ok(runningTurnA, 'foreground slot must expose its streaming turn for queueing')

  // Switching to slotB fences slotA's queued payload on both slot and session checks.
  view(chat, slotB)
  assert.equal(chat.acceptsSlot(slotA), false)
  const wrongSlotSend = chat.send({
    text: 'queued for A',
    requestKey: 'req-wrong-slot',
    sendFence: runningA.sendFence,
    expectSessionId: sessionA,
    expectDirectory: workspace,
    expectTurnId: runningTurnA.id,
    expectTurnAt: runningTurnA.at,
  })
  assert.equal(wrongSlotSend.ok, false)
  assert.equal(wrongSlotSend.error.code, 'session-changed')

  // Return to slotA, wait for its turn to finish, and dispatch the queued follow-up with full atomic fences.
  view(chat, slotA)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000)
  const queuedSend = chat.send({
    text: '/fixture-paced-stream FOLLOWUP-A',
    requestKey: 'req-queued-a',
    sendFence: runningA.sendFence,
    expectSessionId: sessionA,
    expectDirectory: workspace,
    expectTurnId: runningTurnA.id,
    expectTurnAt: runningTurnA.at,
  })
  assert.equal(queuedSend.ok, true, JSON.stringify(queuedSend))
  await waitFor(() => chat.getSnapshot().phase === 'ready' && transcriptText(chat.getSnapshot().transcript).includes('FOLLOWUP-A-chunk-36'), 10000)
  assert.doesNotMatch(transcriptText(chat.getSnapshot().transcript), /SIBLING-chunk-/)

  // Slot B completed its own turn independently without receiving slot A's queued message.
  view(chat, slotB)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000)
  assert.match(transcriptText(chat.getSnapshot().transcript), /SIBLING-chunk-36/)
  assert.doesNotMatch(transcriptText(chat.getSnapshot().transcript), /FOLLOWUP-A-chunk-/)
})

test('background slot reports lastAgentTurn and accepts sendToSlot without changing foreground selection', async t => {
  const { chat, workspace } = makeMultiChat(t)

  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotA = chat.getSnapshot().activeSlot
  const sessionA = chat.getSnapshot().sessionId
  assert.equal((await chat.connect(workspace, { newSession: true })).ok, true)
  const slotB = chat.getSnapshot().activeSlot

  // Start a turn in slotA, then switch foreground to slotB.
  view(chat, slotA)
  assert.equal(chat.send({ text: '/fixture-paced-stream BG-FIRST' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'working', 10000)
  const runningA = chat.getSnapshot()
  const runningTurnA = runningA.transcript.find(entry => entry.kind === 'agent')
  assert.ok(runningTurnA)

  view(chat, slotB)
  // Wait for slotA to finish in the background and advertise its finished lastAgentTurn in liveSessions.
  await waitFor(() => {
    const row = chat.getSnapshot().liveSessions.find(entry => entry.slot === slotA)
    return row?.phase === 'ready' && row?.lastAgentTurn?.id === runningTurnA.id && row?.lastAgentTurn?.stopReason === 'end_turn'
  }, 10000)

  // Dispatch slotA's queued follow-up directly via sendToSlot while slotB stays foregrounded.
  const bg = chat.sendToSlot(slotA, {
    text: '/fixture-paced-stream BG-SECOND',
    requestKey: 'req-bg-2',
    sendFence: runningA.sendFence,
    expectSessionId: sessionA,
    expectDirectory: workspace,
    expectTurnId: runningTurnA.id,
    expectTurnAt: runningTurnA.at,
  })
  assert.equal(bg.ok, true, JSON.stringify(bg))
  assert.equal(chat.getSnapshot().activeSlot, slotB, 'foreground slot remains slotB')
  assert.equal(bg.targetSnapshot.sessionId, sessionA)

  await waitFor(() => {
    const row = chat.getSnapshot().liveSessions.find(entry => entry.slot === slotA)
    return row?.phase === 'ready' && row?.lastAgentTurn?.id !== runningTurnA.id && row?.lastAgentTurn?.stopReason === 'end_turn'
  }, 10000)

  view(chat, slotA)
  assert.match(transcriptText(chat.getSnapshot().transcript), /BG-SECOND-chunk-36/)
})

test('real mode falls back to single-session and returns busy when CLI is below the version floor', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'agy-multi-floor-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const { OFFLINE_AGENT_PATH } = await import('../host/config.js')
  const { AgentProcessGate } = await import('../host/process-gate.js')
  const makeStubCli = version => ({
    read: () => ({ path: process.execPath, installedAt: '2026-01-01T00:00:00.000Z', installedVersion: version }),
    ensure: async () => ({ path: process.execPath, installedAt: '2026-01-01T00:00:00.000Z', installedVersion: version }),
    dispose() {},
  })
  const realCfg = normalizeConfig({
    mode: 'real',
    sessionWorkingDirectory: workspace,
    real: {
      enabled: true,
      command: process.execPath,
      args: [OFFLINE_AGENT_PATH, `--state=${join(workspace, 'sessions.json')}`, '--close'],
    },
  })

  // Below 1.5.28 on a non-PID-1 host: first session works, second connect/resume/listSessions returns busy.
  const oldChat = new MultiChat(realCfg, () => [], null, new AgentProcessGate(), { cliInfo: makeStubCli('1.5.27'), pid: 42 })
  t.after(() => oldChat.dispose())
  assert.equal((await oldChat.connect(workspace)).ok, true)
  const second = await oldChat.connect(workspace, { newSession: true })
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'busy')
  assert.match(second.error.message, /1\.5\.28/)
  const resumed = await oldChat.resumeSession(workspace, 'other-session')
  assert.equal(resumed.ok, false)
  assert.equal(resumed.error.code, 'busy')
  const listed = await oldChat.listSessions(workspace)
  assert.equal(listed.ok, false)
  assert.equal(listed.error.code, 'busy')
  assert.equal(oldChat.disconnect().ok, true)
  await waitFor(() => !oldChat.getProcessActive(), 5000)

  // Under container PID 1, 1.6.0 also falls back to single-session requiring 1.6.1.
  const pid1Old = new MultiChat(realCfg, () => [], null, new AgentProcessGate(), { cliInfo: makeStubCli('1.6.0'), pid: 1 })
  t.after(() => pid1Old.dispose())
  assert.equal((await pid1Old.connect(workspace)).ok, true)
  const pid1Second = await pid1Old.connect(workspace, { newSession: true })
  assert.equal(pid1Second.ok, false)
  assert.equal(pid1Second.error.code, 'busy')
  assert.match(pid1Second.error.message, /1\.6\.1/)
  assert.equal(pid1Old.disconnect().ok, true)
  await waitFor(() => !pid1Old.getProcessActive(), 5000)

  // At 1.6.1 under PID 1, multi-session succeeds.
  const pid1Ok = new MultiChat(realCfg, () => [], null, new AgentProcessGate(), { cliInfo: makeStubCli('1.6.1'), pid: 1 })
  t.after(() => pid1Ok.dispose())
  assert.equal((await pid1Ok.connect(workspace)).ok, true)
  assert.equal((await pid1Ok.connect(workspace, { newSession: true })).ok, true)
  assert.equal(pid1Ok.getSnapshot().liveSessions.length, 2)
})
