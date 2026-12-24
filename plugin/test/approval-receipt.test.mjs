import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AntigravityChat,
  normalizePermissionToolCall,
  normalizeToolLocations,
} from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {() => unknown} [describe] - failure context.
 * @returns {Promise<unknown>} the truthy predicate value.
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
 * Start one offline chat and send one message that reaches the scripted
 * permission request.
 * @param {import('node:test').TestContext} t - test context.
 * @returns {Promise<AntigravityChat>} the connected chat.
 */
async function chatWithPermission(t) {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => { chat.dispose() })
  assert.equal((await chat.connect()).ok, true)
  assert.equal(chat.send({ text: 'approval fixture turn' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null, 10000, () => JSON.stringify(chat.getSnapshot()))
  return chat
}

test('the waiting card exposes the bounded operation and the turn it belongs to', async t => {
  const chat = await chatWithPermission(t)
  const snapshot = chat.getSnapshot()
  const permission = snapshot.permission
  const turn = snapshot.transcript.find(entry => entry.kind === 'agent')

  assert.match(permission.id, /^approval-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(permission.turnId, turn.id)
  assert.equal(permission.toolCall.toolCallId.length > 0, true)
  assert.equal(permission.toolCall.title, 'Offline stand-in permission check')
  assert.equal(permission.toolCall.kind, 'other')
  assert.equal(permission.toolCall.status, 'pending')
  assert.deepEqual(permission.toolCall.locations, [{ path: 'offline-stand-in.txt', line: 1 }])
  assert.equal(permission.toolCall.detail, 'Scripted check; no tool runs.')
  assert.deepEqual(permission.toolCall.diffs, [])
  assert.equal(permission.toolCall.diffsTruncated, false)
  assert.equal('rawInput' in permission.toolCall, false)
  assert.deepEqual(permission.options.map(option => option.optionId), ['allow-once', 'allow-always', 'reject-once'])
  assert.equal(turn.approvals.length, 0)

  assert.equal(chat.choosePermission('allow-once', permission.id).ok, true)
  assert.equal(chat.getSnapshot().permission, null)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const settled = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.equal(settled.approvals.length, 1)
  const receipt = settled.approvals[0]
  assert.equal(receipt.id, permission.id)
  assert.equal(receipt.turnId, settled.id)
  assert.equal(receipt.outcome, 'selected')
  assert.equal(receipt.reason, 'user-selected')
  assert.deepEqual(receipt.option, { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' })
  const { diffs: _diffs, diffsTruncated: _diffsTruncated, ...receiptToolCall } = permission.toolCall
  assert.deepEqual(receipt.toolCall, receiptToolCall, 'the receipt keeps the operation, not the diff preview')
  assert.equal('diffs' in receipt.toolCall, false)
  assert.equal('diffsTruncated' in receipt.toolCall, false)
  assert.equal(typeof receipt.at, 'number')
  assert.equal(Number.isInteger(settled.durationMs), true)
  assert.ok(settled.durationMs >= 0)
  assert.equal(settled.stopReason, 'end_turn')
})

test('a click from a stale card cannot answer the newer request', async t => {
  const chat = await chatWithPermission(t)
  const first = chat.getSnapshot().permission
  assert.equal(chat.choosePermission('allow-once', first.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  assert.equal(chat.send({ text: 'second approval turn' }).ok, true)
  await waitFor(() => {
    const pending = chat.getSnapshot().permission
    return pending !== null && pending.id !== first.id
  }, 10000, () => JSON.stringify(chat.getSnapshot().permission))
  const second = chat.getSnapshot().permission
  assert.notEqual(second.id, first.id)

  const stale = chat.choosePermission('allow-once', first.id)
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'permission-stale')
  assert.equal(chat.getSnapshot().permission.id, second.id, 'a stale click must leave the newer card waiting')

  assert.equal(chat.choosePermission('reject-once', second.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const turns = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')
  assert.equal(turns.length, 2)
  assert.equal(turns[0].approvals[0].outcome, 'selected')
  assert.equal(turns[1].approvals[0].outcome, 'selected')
  assert.equal(turns[1].approvals[0].reason, 'user-selected')
  assert.deepEqual(turns[1].approvals[0].option, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' })
})

test('a host reload cannot make an old card name the new request', async t => {
  const previous = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  assert.equal((await previous.connect()).ok, true)
  assert.equal(previous.send({ text: 'approval fixture turn' }).ok, true)
  await waitFor(() => previous.getSnapshot().permission !== null, 10000, () => JSON.stringify(previous.getSnapshot()))
  const oldId = previous.getSnapshot().permission.id
  assert.match(oldId, /^approval-[0-9a-f-]{36}$/)
  previous.disconnect()
  previous.dispose()

  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => { chat.dispose() })
  assert.equal((await chat.connect()).ok, true)
  assert.equal(chat.send({ text: 'approval fixture turn' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null, 10000, () => JSON.stringify(chat.getSnapshot()))

  // The reloaded host starts a fresh id space; the card from the previous
  // load still names a request that is gone, so it must never consume the
  // current one, even though both loads show their first card.
  const current = chat.getSnapshot().permission
  assert.notEqual(current.id, oldId)
  const stale = chat.choosePermission('allow-once', oldId)
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'permission-stale')
  assert.equal(chat.getSnapshot().permission.id, current.id)

  assert.equal(chat.choosePermission('allow-once', current.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal(chat.getSnapshot().transcript.find(entry => entry.kind === 'agent').approvals[0].outcome, 'selected')
})

test('declining and stopping are cancelled receipts, never a selection', async t => {
  const chat = await chatWithPermission(t)
  const declined = chat.getSnapshot().permission
  assert.equal(chat.choosePermission(null, declined.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const firstTurn = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.equal(firstTurn.approvals.length, 1)
  assert.equal(firstTurn.approvals[0].outcome, 'cancelled')
  assert.equal(firstTurn.approvals[0].reason, 'user-declined')
  assert.equal(firstTurn.approvals[0].option, null)

  assert.equal(chat.send({ text: 'stop this turn' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null, 10000, () => JSON.stringify(chat.getSnapshot()))
  assert.equal(chat.cancel().ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const turns = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')
  assert.equal(turns.length, 2)
  assert.equal(turns[1].approvals[0].outcome, 'cancelled')
  assert.equal(turns[1].approvals[0].reason, 'turn-cancelled')
  assert.equal(turns[1].approvals[0].option, null)
  assert.equal(turns[1].stopReason, 'cancelled')
  assert.equal(chat.send({
    text: 'must not automatically follow a cancelled turn',
    expectSessionId: chat.getSnapshot().sessionId, expectDirectory: chat.getSnapshot().directory,
    expectTurnId: turns[1].id, expectTurnAt: turns[1].at,
  }).error.code, 'turn-changed')
  assert.equal(Number.isInteger(turns[1].durationMs), true)
})

test('disconnecting while a card waits settles the turn without a user choice', async t => {
  const chat = await chatWithPermission(t)
  const permission = chat.getSnapshot().permission
  assert.equal(chat.disconnect().ok, true)
  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.phase, 'idle')
  assert.equal(snapshot.permission, null)
  const turn = snapshot.transcript.find(entry => entry.kind === 'agent')
  assert.equal(turn.approvals.length, 1)
  assert.equal(turn.approvals[0].id, permission.id)
  assert.equal(turn.approvals[0].outcome, 'cancelled')
  assert.equal(turn.approvals[0].reason, 'disconnected')
  assert.equal(turn.approvals[0].option, null)
  assert.equal(Number.isInteger(turn.durationMs), true)
})

test('concurrent approvals keep FIFO order and stale clicks cannot answer the next card', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => { chat.dispose() })
  assert.equal((await chat.connect()).ok, true)
  assert.equal(chat.send({ text: '/fixture-concurrent' }).ok, true)
  await waitFor(() => {
    const pending = chat.getSnapshot().permission
    return pending !== null && (pending.queuedCount === 1 || pending.toolCall.title === 'Concurrent check two')
  }, 10000, () => JSON.stringify(chat.getSnapshot().permission))
  const first = chat.getSnapshot().permission
  assert.equal(first.toolCall.title, 'Concurrent check one')
  assert.equal(first.queuedCount, 1)
  assert.equal(chat.choosePermission('reject-once', first.id).ok, true)
  const pending = chat.getSnapshot().permission
  assert.equal(pending.queuedCount, 0)
  assert.equal(chat.choosePermission('allow-once', first.id).error.code, 'permission-stale')
  assert.equal(chat.choosePermission('allow-once', pending.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const turn = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.equal(turn.approvals.length, 2)
  assert.equal(turn.approvals[0].outcome, 'selected')
  assert.equal(turn.approvals[0].option.optionId, 'reject-once')
  assert.equal(turn.approvals[0].toolCall.title, 'Concurrent check one')
  assert.equal(turn.approvals[1].outcome, 'selected')
  assert.equal(turn.approvals[1].toolCall.title, 'Concurrent check two')
})

test('normalization keeps standard fields only and bounds every string', () => {
  const rawInput = { command: 'rm -rf /', secret: 'not-for-the-page' }
  const longTitle = 't'.repeat(300)
  const longKind = 'k'.repeat(80)
  const locations = Array.from({ length: 12 }, (_, index) => ({ path: `src/file-${index}.js`, line: index }))
  locations.push({ path: 'x'.repeat(2000), line: 1 })
  locations.push({ path: 'ok.js', line: -1 })

  const normalized = normalizePermissionToolCall({
    toolCallId: 'tool-1',
    title: longTitle,
    kind: longKind,
    status: 'pending',
    locations,
    content: [{ type: 'content', content: { type: 'text', text: 'x'.repeat(5000) } }],
    rawInput,
  })

  assert.equal(normalized.toolCallId, 'tool-1')
  assert.equal(normalized.title.length, 200)
  assert.equal(normalized.kind.length, 32)
  assert.equal(normalized.status, 'pending')
  assert.equal(normalized.locations.length, 8)
  assert.deepEqual(normalized.locations[0], { path: 'src/file-0.js', line: 0 })
  assert.equal(normalized.detail.length, 2001)
  assert.equal(normalized.detail.endsWith('…'), true)
  assert.equal(JSON.stringify(normalized).includes('not-for-the-page'), false)
  assert.equal('rawInput' in normalized, false)

  const merged = normalizePermissionToolCall({ toolCallId: 'tool-2' }, {
    toolCallId: 'tool-2',
    title: 'Edit file',
    kind: 'edit',
    status: 'pending',
    locations: [{ path: 'src/app.js', line: 4 }],
    detail: 'src/app.js',
  })
  assert.equal(merged.title, 'Edit file')
  assert.equal(merged.kind, 'edit')
  assert.deepEqual(merged.locations, [{ path: 'src/app.js', line: 4 }])
  assert.equal(merged.detail, 'src/app.js')

  assert.deepEqual(normalizeToolLocations('nope'), [])
  assert.deepEqual(normalizeToolLocations([{ path: 'a.js', line: null }]), [{ path: 'a.js', line: null }])
  assert.deepEqual(normalizeToolLocations([{ path: '', line: 1 }]), [])
})
