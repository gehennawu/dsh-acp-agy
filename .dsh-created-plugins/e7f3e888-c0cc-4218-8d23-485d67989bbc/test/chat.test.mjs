import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityChat, buildPromptBlocks } from '../host/chat.js'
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

/** Base64 of one UTF-8 string. */
const b64 = text => Buffer.from(text, 'utf8').toString('base64')

test('an offline ACP turn streams text, a tool call and a permission decision', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => { chat.dispose() })
  const connected = await chat.connect()
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const ready = chat.getSnapshot()
  assert.equal(ready.phase, 'ready')
  assert.equal(ready.mode, 'offline')
  assert.equal(ready.agent.name, 'offline-acp-stand-in')
  assert.equal(ready.protocolVersion, 1)
  assert.equal(ready.capabilities.image, true)
  assert.equal(ready.capabilities.embeddedContext, true)
  assert.equal(typeof ready.sessionId, 'string')
  assert.ok(ready.sessionId.length > 0)

  const sent = chat.send({
    text: 'hello from the test',
    attachments: [
      { name: 'note.txt', mimeType: 'text/plain', data: b64('attached text') },
      { name: 'pixel.png', mimeType: 'image/png', data: b64('not really a png') },
    ],
  })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal(chat.getSnapshot().phase, 'working')

  await waitFor(() => chat.getSnapshot().permission !== null, 10000, () => JSON.stringify(chat.getSnapshot()))
  const permission = chat.getSnapshot().permission
  assert.equal(permission.toolCall.title, 'Offline stand-in permission check')
  assert.deepEqual(permission.options.map(option => option.optionId), ['allow-once', 'allow-always', 'reject-once'])
  assert.equal(chat.choosePermission('allow-once').ok, true)
  assert.equal(chat.getSnapshot().permission, null)

  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const turn = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.equal(turn.streaming, false)
  assert.equal(turn.stopReason, 'end_turn')
  assert.match(turn.text, /Offline ACP stand-in/)
  assert.match(turn.text, /text: 1, image: 1, resource: 1/)
  assert.match(turn.text, /dsh-attachment:\/\/local\/note\.txt/)
  assert.equal(turn.tools.length, 1)
  assert.equal(turn.tools[0].toolCallId.length > 0, true)
  assert.equal(turn.tools[0].status, 'completed')
  const user = chat.getSnapshot().transcript.find(entry => entry.kind === 'user')
  assert.equal(user.text, 'hello from the test')
  assert.deepEqual(user.attachments.map(attachment => attachment.type), ['file', 'image'])
})

test('cancelling a turn answers the pending permission as cancelled', async t => {
  const chat = new AntigravityChat(normalizeConfig({}))
  t.after(() => { chat.dispose() })
  assert.equal((await chat.connect()).ok, true)
  assert.equal(chat.send({ text: 'cancel this turn' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null, 10000, () => JSON.stringify(chat.getSnapshot()))
  const cancelled = chat.cancel()
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
  assert.equal(chat.getSnapshot().permission, null)
  assert.equal(chat.getSnapshot().cancelRequested, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const turn = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.equal(turn.stopReason, 'cancelled')
  assert.equal(chat.cancel().ok, false)
})

test('a second message is refused while the agent answers', async t => {
  const chat = new AntigravityChat(normalizeConfig({}))
  t.after(() => { chat.dispose() })
  await chat.connect()
  assert.equal(chat.send({ text: 'first' }).ok, true)
  const second = chat.send({ text: 'second' })
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'busy')
  await waitFor(() => chat.getSnapshot().permission !== null)
  chat.choosePermission(null)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
})

test('a keyed send is idempotent on one fence and refuses a stale or conflicting replay', async t => {
  const chat = new AntigravityChat(normalizeConfig({}))
  t.after(() => { chat.dispose() })
  assert.equal((await chat.connect()).ok, true)
  const view = chat.getSnapshot()
  const input = {
    text: '/fixture-clear',
    requestKey: 'chat-key-1',
    sendFence: view.sendFence,
    expectSessionId: view.sessionId,
    expectDirectory: view.directory,
  }
  assert.equal(typeof view.sendFence, 'string')
  assert.equal(chat.send(input).ok, true)

  // The duplicate answers from the ledger even while the first turn runs.
  const workingReplay = chat.send(input)
  assert.equal(workingReplay.ok, true)
  assert.equal(workingReplay.duplicate, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const settledReplay = chat.send(input)
  assert.equal(settledReplay.ok, true)
  assert.equal(settledReplay.duplicate, true)
  assert.equal(chat.getSnapshot().transcript.filter(entry => entry.kind === 'user').length, 1)

  assert.equal(chat.send({ ...input, text: '/fixture-status' }).error.code, 'request-conflict')
  assert.equal(chat.send({ ...input, sendFence: 'stale-fence' }).error.code, 'send-fence-stale')

  // The same text on a new key is a new draft and reaches the agent again.
  assert.equal(chat.send({ ...input, requestKey: 'chat-key-2' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal(chat.getSnapshot().transcript.filter(entry => entry.kind === 'user').length, 2)
})

test('a live ACP session answers an unimplemented client request with method-not-found', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => chat.dispose())
  assert.equal((await chat.connect()).ok, true)
  assert.equal(chat.send({ text: '/fixture-unsupported-client-request' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.equal(chat.getSnapshot().transcript.find(row => row.kind === 'agent')?.text, 'Unsupported method rejected.')
})

test('prompt text retains its original characters and whitespace, but blank text is omitted', () => {
  const capabilities = { image: false, embeddedContext: true }
  const text = '\n    👩\u200d💻 می\u200cروم  \n'
  assert.deepEqual(buildPromptBlocks(text, [], capabilities, 1024), [{ type: 'text', text }])
  assert.throws(() => buildPromptBlocks('\t \n', [], capabilities, 1024), /neither text nor attachments/)
  const attachment = { name: 'note.txt', mimeType: 'text/plain', data: b64('body') }
  assert.deepEqual(buildPromptBlocks('\t \n', [attachment], capabilities, 1024), buildPromptBlocks('', [attachment], capabilities, 1024))
})

test('attachments are refused when the agent lacks the capability', () => {
  const text = { name: 'note.txt', mimeType: 'text/plain', data: b64('body') }
  const image = { name: 'shot.png', mimeType: 'image/png', data: b64('bytes') }
  assert.throws(
    () => buildPromptBlocks('', [text], { image: false, embeddedContext: false }, 1024),
    /embedded context/,
  )
  assert.throws(
    () => buildPromptBlocks('', [image], { image: false, embeddedContext: true }, 1024),
    /image prompt support/,
  )
  assert.throws(() => buildPromptBlocks('', [], { image: false, embeddedContext: false }, 1024), /neither text nor attachments/)
  assert.throws(() => buildPromptBlocks('x', [text], { image: false, embeddedContext: true }, 1), /exceeds/)
  const binary = { name: 'blob.bin', mimeType: 'application/octet-stream', data: Buffer.from([0, 1, 2, 3]).toString('base64') }
  const blocks = buildPromptBlocks('', [binary], { image: false, embeddedContext: true }, 1024)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'resource')
  assert.equal(blocks[0].resource.blob, binary.data)
  assert.equal(blocks[0].resource.uri, 'dsh-attachment://local/blob.bin')
  const embedded = buildPromptBlocks('', [text], { image: false, embeddedContext: true }, 1024)
  assert.equal(embedded[0].resource.text, 'body')
  const withImage = buildPromptBlocks('', [image], { image: true, embeddedContext: false }, 1024)
  assert.equal(withImage[0].type, 'image')
})

test('real mode refuses to start without an explicit enablement', async t => {
  const disabled = new AntigravityChat(normalizeConfig({ mode: 'real' }))
  t.after(() => { disabled.dispose() })
  const outcome = await disabled.connect()
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'real-disabled')
  assert.equal(disabled.getSnapshot().phase, 'error')

  const missing = new AntigravityChat(normalizeConfig({ mode: 'real', real: { enabled: true } }))
  t.after(() => { missing.dispose() })
  const second = await missing.connect()
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'real-command-missing')
})

test('disconnect stops the agent and keeps the transcript for review', async t => {
  const chat = new AntigravityChat(normalizeConfig({}))
  t.after(() => { chat.dispose() })
  await chat.connect()
  chat.send({ text: 'one message' })
  await waitFor(() => chat.getSnapshot().permission !== null)
  chat.choosePermission('reject-once')
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const before = chat.getSnapshot().transcript.length
  chat.disconnect()
  const after = chat.getSnapshot()
  assert.equal(after.phase, 'idle')
  assert.equal(after.sessionId, null)
  assert.equal(after.permission, null)
  assert.ok(after.transcript.length >= before)
  assert.equal(after.transcript.at(-1).text, 'disconnected')
  assert.equal(chat.send({ text: 'not allowed' }).error.code, 'not-connected')
  await chat.connect()
  assert.equal(chat.getSnapshot().transcript.length, 0)
})

test('a subagent launch keeps bounded role, prompt and live timestamps', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => { chat.dispose() })
  const connected = await chat.connect()
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const sent = chat.send({ text: '/fixture-subagent' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const turn = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent').at(-1)
  assert.equal(turn.tools.length, 1)
  const tool = turn.tools[0]
  assert.equal(tool.title, 'invoke_subagent')
  assert.equal(tool.status, 'completed')
  assert.deepEqual(tool.subagent, {
    source: 'invoke',
    count: 1,
    role: 'research',
    prompt: 'Find the tests that cover subagents.',
  })
  assert.equal(Number.isFinite(tool.startedAt), true)
  assert.equal(Number.isFinite(tool.updatedAt), true)
  assert.ok(tool.updatedAt >= tool.startedAt)
})
