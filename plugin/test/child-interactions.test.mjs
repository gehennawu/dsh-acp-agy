/**
 * Offline ACP child-session interaction tests.
 *
 * Declared child sessions may raise permission and elicitation requests. The
 * Host must keep same-kind requests FIFO, identify the source child on each
 * card, refuse unannounced sessions, and clean up only the cancelled child's
 * queued requests. Everything runs against the bundled offline stand-in.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {() => unknown} [describe] - failure context.
 * @returns {Promise<unknown>} truthy predicate value.
 */
async function waitFor(predicate, timeoutMs = 8000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Create one isolated offline chat.
 * @param {import('node:test').TestContext} t - test context.
 * @param {string} prefix - temp prefix.
 * @returns {Promise<{chat: AntigravityChat, root: string, trace: string}>} connected chat facts.
 */
async function connectedChat(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const trace = join(root, 'fixture-trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${join(root, 'fixture-state.json')}`, `--trace=${trace}`] },
  })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'project' }])
  t.after(() => chat.dispose())
  const connected = await chat.connect(canonical)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const rootSessionId = chat.getSnapshot().sessionId
  assert.equal(typeof rootSessionId, 'string')
  return { chat, root: rootSessionId, trace }
}

/**
 * Read the fixture's received-message trace.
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
 * Wait for a card while failing fast if the scripted turn ended without one.
 * @param {AntigravityChat} chat - connected chat.
 * @param {'permission' | 'elicitation'} kind - card field in the snapshot.
 * @param {string} label - failure context.
 * @param {{sourceSessionId?: string, queuedCount?: number}} [expected] - fields that must already be visible.
 * @returns {Promise<object>} the visible card.
 */
async function waitForCard(chat, kind, label, expected = {}) {
  const deadline = Date.now() + 5000
  for (;;) {
    const snapshot = chat.getSnapshot()
    const card = snapshot[kind]
    if (card !== null
      && (expected.sourceSessionId === undefined || card.sourceSessionId === expected.sourceSessionId)
      && (expected.queuedCount === undefined || card.queuedCount === expected.queuedCount)) {
      return card
    }
    if (snapshot.phase === 'ready') {
      const last = snapshot.transcript.filter(entry => entry.kind === 'agent').at(-1)
      throw new Error(`${label}: no matching ${kind} card (${JSON.stringify(card)}); transcript=${JSON.stringify(last?.text ?? '')}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`${label}: no matching ${kind} card; snapshot=${JSON.stringify(card)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Assert the source and queue fields every child card exposes.
 * @param {object} card - permission or elicitation card.
 * @param {{sessionId: string, title: string, queuedCount: number}} expected - expected source facts.
 * @returns {void}
 */
function assertCardSource(card, expected) {
  assert.equal(card.sourceSessionId, expected.sessionId)
  assert.equal(card.sourceTitle, expected.title)
  assert.equal(card.queuedCount, expected.queuedCount)
}

/**
 * Send one scripted prompt and require it to be accepted.
 * @param {AntigravityChat} chat - connected chat.
 * @param {string} text - scripted prompt command.
 * @returns {void}
 */
function startPrompt(chat, text) {
  assert.equal(chat.send({ text }).ok, true)
}

/**
 * Wait for the scripted turn to settle and return its root agent text.
 * @param {AntigravityChat} chat - connected chat.
 * @returns {Promise<string>} latest root agent text.
 */
async function settledAgentText(chat) {
  await waitFor(() => chat.getSnapshot().phase === 'ready', 8000, () => JSON.stringify(chat.getSnapshot().error))
  const snapshot = chat.getSnapshot()
  return snapshot.transcript.filter(entry => entry.kind === 'agent').at(-1)?.text ?? ''
}

test('a declared child approval is followed by that child question on source-labeled cards', async t => {
  const { chat, root } = await connectedChat(t, 'dsh-acp-child-qa-')
  startPrompt(chat, '/fixture-child-permission-question')
  const childId = `${root}:child-permission-question`

  const permission = await waitForCard(chat, 'permission', 'child approval', { sourceSessionId: childId, queuedCount: 0 })
  assertCardSource(permission, { sessionId: childId, title: 'Approval then question', queuedCount: 0 })
  assert.match(permission.id, /^approval-/)
  assert.equal(permission.toolCall.title, 'Child approval before question')
  assert.equal(chat.choosePermission('allow-once', permission.id).ok, true)

  const question = await waitForCard(chat, 'elicitation', 'child question after approval', { sourceSessionId: childId, queuedCount: 0 })
  assertCardSource(question, { sessionId: childId, title: 'Approval then question', queuedCount: 0 })
  assert.match(question.id, /^elicitation-/)
  assert.equal(question.message, 'Which follow-up should the child take?')
  assert.equal(chat.answerElicitation({
    requestId: question.id,
    action: 'accept',
    content: { answer: 'from-child' },
  }).ok, true)

  const text = await settledAgentText(chat)
  assert.match(text, /Child permission-question: permission=selected:allow-once; question=accept:\{"answer":"from-child"\}/)
})

test('two child permission requests keep arrival order and show only the waiting count', async t => {
  const { chat, root } = await connectedChat(t, 'dsh-acp-child-permission-fifo-')
  startPrompt(chat, '/fixture-child-permission-fifo')
  const firstId = `${root}:child-fifo-a`
  const secondId = `${root}:child-fifo-b`

  const first = await waitForCard(chat, 'permission', 'first child approval', { sourceSessionId: firstId, queuedCount: 1 })
  assertCardSource(first, { sessionId: firstId, title: 'FIFO child one', queuedCount: 1 })
  assert.equal(first.toolCall.title, 'First child approval')
  assert.equal(chat.choosePermission('reject-once', first.id).ok, true)

  const second = await waitForCard(chat, 'permission', 'second child approval', { sourceSessionId: secondId, queuedCount: 0 })
  assert.notEqual(second.id, first.id)
  assertCardSource(second, { sessionId: secondId, title: 'FIFO child two', queuedCount: 0 })
  assert.equal(second.toolCall.title, 'Second child approval')
  assert.equal(chat.choosePermission('allow-once', first.id).error.code, 'permission-stale')
  assert.equal(chat.getSnapshot().permission.id, second.id)
  assert.equal(chat.choosePermission('allow-once', second.id).ok, true)

  const text = await settledAgentText(chat)
  assert.match(text, /Child permission FIFO: first=selected:reject-once; second=selected:allow-once/)
})

test('withdrawing an earlier child request leaves its same-kind queued sibling pending', async t => {
  const { chat, root } = await connectedChat(t, 'dsh-acp-child-withdraw-')
  startPrompt(chat, '/fixture-child-withdraw')
  const withdrawnId = `${root}:child-withdraw-a`
  const siblingId = `${root}:child-withdraw-b`

  const sibling = await waitForCard(chat, 'permission', 'sibling after withdrawal', { sourceSessionId: siblingId, queuedCount: 0 })
  assertCardSource(sibling, { sessionId: siblingId, title: 'Sibling child', queuedCount: 0 })
  assert.equal(sibling.toolCall.title, 'Sibling child approval')
  assert.equal(chat.choosePermission('allow-once', sibling.id).ok, true)

  const text = await settledAgentText(chat)
  assert.match(text, /Child withdraw: withdrawn=cancelled; sibling=selected:allow-once/)
  const turn = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent').at(-1)
  const withdrawnReceipt = turn.approvals.find(receipt => receipt.toolCall.title === 'Withdraw child approval')
  assert.ok(withdrawnReceipt)
  assert.equal(withdrawnReceipt.outcome, 'cancelled')
  assert.equal(withdrawnReceipt.reason, 'superseded')
  assert.equal(withdrawnReceipt.sourceSessionId, withdrawnId)
  assert.equal(withdrawnReceipt.sourceTitle, 'Withdrawn child')
  const siblingReceipt = turn.approvals.find(receipt => receipt.toolCall.title === 'Sibling child approval')
  assert.ok(siblingReceipt)
  assert.equal(siblingReceipt.outcome, 'selected')
  assert.equal(siblingReceipt.sourceSessionId, siblingId)
  assert.equal(siblingReceipt.sourceTitle, 'Sibling child')
})

test('two child questions keep arrival order and a stale id cannot answer the next card', async t => {
  const { chat, root } = await connectedChat(t, 'dsh-acp-child-question-fifo-')
  startPrompt(chat, '/fixture-child-question-fifo')
  const firstId = `${root}:child-question-fifo-a`
  const secondId = `${root}:child-question-fifo-b`

  const first = await waitForCard(chat, 'elicitation', 'first child question', { sourceSessionId: firstId, queuedCount: 1 })
  assertCardSource(first, { sessionId: firstId, title: 'Question child one', queuedCount: 1 })
  assert.equal(first.message, 'First child question')
  assert.equal(chat.answerElicitation({
    requestId: first.id,
    action: 'accept',
    content: { answer: 'alpha' },
  }).ok, true)

  const second = await waitForCard(chat, 'elicitation', 'second child question', { sourceSessionId: secondId, queuedCount: 0 })
  assert.notEqual(second.id, first.id)
  assertCardSource(second, { sessionId: secondId, title: 'Question child two', queuedCount: 0 })
  assert.equal(second.message, 'Second child question')
  assert.equal(chat.answerElicitation({
    requestId: first.id,
    action: 'accept',
    content: { answer: 'stale' },
  }).error.code, 'elicitation-stale')
  assert.equal(chat.getSnapshot().elicitation.id, second.id)
  assert.equal(chat.answerElicitation({
    requestId: second.id,
    action: 'accept',
    content: { answer: 'beta' },
  }).ok, true)

  const text = await settledAgentText(chat)
  assert.match(text, /Child question FIFO: first=accept:\{"answer":"alpha"\}; second=accept:\{"answer":"beta"\}/)
})

test('requests from an unannounced session are refused without hiding a declared child card', async t => {
  const { chat, root } = await connectedChat(t, 'dsh-acp-child-stranger-')
  startPrompt(chat, '/fixture-child-stranger')
  const knownId = `${root}:child-known`

  const permission = await waitForCard(chat, 'permission', 'known child approval after strangers', { sourceSessionId: knownId, queuedCount: 0 })
  assertCardSource(permission, { sessionId: knownId, title: 'Known child', queuedCount: 0 })
  assert.equal(permission.toolCall.title, 'Known child approval')
  assert.equal(chat.getSnapshot().elicitation, null, 'the stranger question must never surface as a card')
  assert.equal(chat.getSnapshot().permission.sourceSessionId.includes('stranger'), false)
  assert.equal(chat.choosePermission('allow-once', permission.id).ok, true)

  const text = await settledAgentText(chat)
  assert.match(text, /Child stranger: permission=cancelled; question=cancel; known=selected:allow-once/)
  assert.equal(chat.getSnapshot().permission, null)
  assert.equal(chat.getSnapshot().elicitation, null)
})

test('cancelling one child clears its queued cards and keeps the sibling cards answerable', async t => {
  const { chat, root, trace } = await connectedChat(t, 'dsh-acp-child-cancel-queue-')
  startPrompt(chat, '/fixture-child-cancel-queue')
  const cancelledId = `${root}:child-cancel-a`
  const keptId = `${root}:child-cancel-b`

  const firstPermission = await waitForCard(chat, 'permission', 'cancel child approval', { sourceSessionId: cancelledId, queuedCount: 1 })
  assertCardSource(firstPermission, { sessionId: cancelledId, title: 'Canceled child', queuedCount: 1 })
  const firstQuestion = await waitForCard(chat, 'elicitation', 'cancel child question', { sourceSessionId: cancelledId, queuedCount: 1 })
  assertCardSource(firstQuestion, { sessionId: cancelledId, title: 'Canceled child', queuedCount: 1 })
  assert.equal(chat.getSnapshot().subagents.items.some(item => item.sessionId === cancelledId), true)

  assert.equal(chat.cancelSubagent(cancelledId).ok, true)
  await waitFor(() => {
    const snapshot = chat.getSnapshot()
    return snapshot.permission?.sourceSessionId === keptId && snapshot.permission.queuedCount === 0
      && snapshot.elicitation?.sourceSessionId === keptId && snapshot.elicitation.queuedCount === 0
  }, 5000, () => JSON.stringify(chat.getSnapshot()))

  const keptPermission = chat.getSnapshot().permission
  assert.notEqual(keptPermission.id, firstPermission.id)
  assertCardSource(keptPermission, { sessionId: keptId, title: 'Kept child', queuedCount: 0 })
  assert.equal(keptPermission.toolCall.title, 'Kept child approval')
  const keptQuestion = chat.getSnapshot().elicitation
  assert.notEqual(keptQuestion.id, firstQuestion.id)
  assertCardSource(keptQuestion, { sessionId: keptId, title: 'Kept child', queuedCount: 0 })
  assert.equal(keptQuestion.message, 'Kept child question')
  assert.equal(chat.getSnapshot().phase, 'working', 'cancelling one child must not cancel the root turn')

  assert.equal(chat.choosePermission('allow-once', keptPermission.id).ok, true)
  assert.equal(chat.answerElicitation({
    requestId: keptQuestion.id,
    action: 'accept',
    content: { answer: 'kept' },
  }).ok, true)

  const text = await settledAgentText(chat)
  assert.match(text, /Child cancel queue: cancelledPermission=cancelled; keptPermission=selected:allow-once; cancelledQuestion=cancel; keptQuestion=accept:\{"answer":"kept"\}/)
  const cancels = traced(trace).filter(line => line.type === 'notification' && line.method === 'session/cancel')
  assert.equal(cancels.length > 0, true)
  assert.equal(cancels.every(line => line.params?.sessionId === cancelledId), true, 'no root or sibling cancel may be sent')
})

test('declining a child permission cancels only that request and keeps the root turn running', async t => {
  const { chat, root, trace } = await connectedChat(t, 'dsh-acp-child-decline-')
  startPrompt(chat, '/fixture-child-permission-decline')
  const childId = `${root}:child-decline`

  const first = await waitForCard(chat, 'permission', 'first child approval', { sourceSessionId: childId, queuedCount: 0 })
  assertCardSource(first, { sessionId: childId, title: 'Declining child', queuedCount: 0 })
  assert.equal(first.toolCall.title, 'Decline child approval')
  assert.equal(chat.choosePermission(null, first.id).ok, true)

  const second = await waitForCard(chat, 'permission', 'child approval after decline', { sourceSessionId: childId, queuedCount: 0 })
  assert.notEqual(second.id, first.id)
  assertCardSource(second, { sessionId: childId, title: 'Declining child', queuedCount: 0 })
  assert.equal(second.toolCall.title, 'Child approval after decline')
  assert.equal(chat.choosePermission('allow-once', second.id).ok, true)

  const text = await settledAgentText(chat)
  assert.match(text, /Child permission decline: first=cancelled; second=selected:allow-once; rootCancelled=false/)
  const cancels = traced(trace).filter(line => line.type === 'notification' && line.method === 'session/cancel')
  assert.deepEqual(cancels, [], 'declining a child permission must not send session/cancel')
})

test('a child can outlive the root turn and its cancelled idle update retires a pending question', async t => {
  const { chat, root } = await connectedChat(t, 'dsh-acp-child-background-')
  startPrompt(chat, '/fixture-child-outlives-turn')
  await settledAgentText(chat)
  const { permission, elicitation } = chat.getSnapshot()
  assert.equal(permission.sourceSessionId, `${root}:background`)
  assert.equal(elicitation.sourceSessionId, permission.sourceSessionId)
  assert.equal(chat.send({ text: 'blocked while waiting' }).error.code, 'busy')
  assert.equal(chat.choosePermission('allow-once', permission.id).ok, true)
  await waitFor(() => chat.getSnapshot().elicitation === null)
  const turn = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
  assert.equal(turn.approvals[0].sourceSessionId, permission.sourceSessionId)
  assert.equal(turn.elicitations[0].reason, 'turn-cancelled')
})

test('sixteen parallel tool calls keep interleaved updates bound to their own ids', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-parallel-tools-')
  startPrompt(chat, '/fixture-parallel-tools')
  await settledAgentText(chat)

  const snapshot = chat.getSnapshot()
  const turn = snapshot.transcript.filter(entry => entry.kind === 'agent').at(-1)
  assert.ok(turn)
  assert.equal(turn.tools.length, 16)
  assert.deepEqual(
    turn.tools.map(tool => tool.toolCallId),
    Array.from({ length: 16 }, (_, index) => `offline-parallel-tool-${index}`),
    'updates must patch the created tools in place without duplicating or reordering them',
  )
  for (let index = 0; index < 16; index += 1) {
    const tool = turn.tools[index]
    assert.equal(tool.status, 'completed')
    assert.equal(tool.title, `Finished task ${index}`)
    assert.equal(tool.detail, `Finished task ${index}.`)
    assert.equal(tool.kind, index % 2 === 0 ? 'read' : 'other')
  }
})
