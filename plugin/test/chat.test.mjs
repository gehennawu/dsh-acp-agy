import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AcpConnection } from '../host/acp-connection.js'
import { AntigravityChat, buildPromptBlocks } from '../host/chat.js'
import { normalizeConfig, OFFLINE_AGENT_PATH } from '../host/config.js'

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
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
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
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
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
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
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
  const withImage = buildPromptBlocks('', [image], { image: true, audio: false, embeddedContext: false }, 1024)
  assert.equal(withImage[0].type, 'image')
  const audio = { name: 'clip.wav', mimeType: 'audio/wav', data: b64('RIFF') }
  assert.throws(
    () => buildPromptBlocks('', [audio], { image: true, audio: false, embeddedContext: true }, 1024),
    error => error.code === 'attachment-audio-unsupported',
  )
  const withAudio = buildPromptBlocks('', [audio], { image: false, audio: true, embeddedContext: false }, 1024)
  assert.deepEqual(withAudio, [{ type: 'audio', mimeType: 'audio/wav', data: audio.data }])
  // Even ASCII-looking PDF/video headers stay binary `blob` resources.
  const pdf = { name: 'doc.pdf', mimeType: 'application/pdf', data: b64('%PDF-1.4\n1 0 obj\n%%EOF') }
  const video = { name: 'clip.mp4', mimeType: 'video/mp4', data: b64('ftypisom') }
  const mediaBlocks = buildPromptBlocks('', [pdf, video], { image: false, audio: false, embeddedContext: true }, 1024)
  assert.equal(mediaBlocks[0].resource.blob, pdf.data)
  assert.equal(mediaBlocks[0].resource.text, undefined)
  assert.equal(mediaBlocks[1].resource.blob, video.data)
  assert.equal(mediaBlocks[1].resource.text, undefined)
})

test('real mode refuses to start without an explicit enablement', async t => {
  const disabled = new AntigravityChat(normalizeConfig({ mode: 'real' }))
  t.after(() => { disabled.dispose() })
  const outcome = await disabled.connect()
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'real-disabled')
  assert.equal(disabled.getSnapshot().phase, 'error')
  // The sidebar still offers recovery: a real row that cannot launch is
  // presented as setup even though the internal mode and error code stay real.
  assert.equal(disabled.getSnapshot().mode, 'setup')

  const missing = new AntigravityChat(normalizeConfig({ mode: 'real', real: { enabled: true } }))
  t.after(() => { missing.dispose() })
  const second = await missing.connect()
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'real-command-missing')
  assert.equal(missing.getSnapshot().mode, 'setup')
})

test('setup mode is presented and refuses to launch any session operation', async t => {
  const chat = new AntigravityChat(normalizeConfig(undefined))
  t.after(() => { chat.dispose() })
  assert.equal(chat.getSnapshot().mode, 'setup')
  assert.equal(chat.getSnapshot().phase, 'idle')

  const connected = await chat.connect()
  assert.equal(connected.ok, false)
  assert.equal(connected.error.code, 'setup-required')
  assert.equal(chat.getProcessActive(), false)
  assert.equal(chat.getSnapshot().mode, 'setup')

  const listed = await chat.listSessions()
  assert.equal(listed.ok, false)
  assert.equal(listed.error.code, 'setup-required')
  assert.equal(chat.getProcessActive(), false)

  const resumed = await chat.resumeSession(undefined, 'native-session-id')
  assert.equal(resumed.ok, false)
  assert.equal(resumed.error.code, 'setup-required')
  assert.equal(chat.getProcessActive(), false)
})

test('disconnect stops the agent and keeps the transcript for review', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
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

test('audio capability is negotiated and -32602 media rejection surfaces media-rejected', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-media-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const gate = { tryAcquire: () => ({ release: () => {} }) }

  // 1. Default fixture keeps audio=false and rejects audio attachments before sending.
  const withoutAudio = new AntigravityChat(normalizeConfig({ mode: 'offline' }), () => [{ path: root, title: 'Root' }])
  t.after(() => withoutAudio.dispose())
  assert.equal((await withoutAudio.connect(root)).ok, true)
  assert.equal(withoutAudio.getSnapshot().capabilities.audio, false)
  const audioAttachment = { name: 'clip.mp3', mimeType: 'audio/mpeg', data: b64('ID3') }
  const rejectedLocal = withoutAudio.send({ text: 'listen', attachments: [audioAttachment] })
  assert.equal(rejectedLocal.ok, false)
  assert.equal(rejectedLocal.error.code, 'attachment-audio-unsupported')
  withoutAudio.disconnect()

  // 2. Fixture with --audio advertises promptCapabilities.audio and receives audio blocks.
  const withAudio = new AntigravityChat(normalizeConfig({
    mode: 'real',
    sessionWorkingDirectory: root,
    real: {
      enabled: true,
      command: process.execPath,
      args: [OFFLINE_AGENT_PATH, `--state=${join(root, 'state-audio.json')}`, '--audio'],
      workingDirectory: root,
    },
  }), () => [{ path: root, title: 'Root' }], null, null, null, null, gate)
  t.after(() => withAudio.dispose())
  assert.equal((await withAudio.connect(root)).ok, true)
  assert.equal(withAudio.getSnapshot().capabilities.audio, true)
  assert.equal(withAudio.send({ text: 'listen', attachments: [audioAttachment] }).ok, true)
  await waitFor(() => withAudio.getSnapshot().permission !== null)
  withAudio.choosePermission('allow-once')
  await waitFor(() => withAudio.getSnapshot().phase === 'ready')
  const audioSnap = withAudio.getSnapshot()
  const userEntry = audioSnap.transcript.find(entry => entry.kind === 'user')
  assert.equal(userEntry.attachments[0].type, 'audio')
  const agentReply = audioSnap.transcript.find(entry => entry.kind === 'agent')
  assert.match(agentReply.text, /audio: 1/)
  assert.match(agentReply.text, /Audio: audio\/mpeg/)
  withAudio.disconnect()

  // 3. -32602 on a prompt with attachments surfaces media-rejected.
  const rejecting = new AntigravityChat(normalizeConfig({
    mode: 'real',
    sessionWorkingDirectory: root,
    real: {
      enabled: true,
      command: process.execPath,
      args: [OFFLINE_AGENT_PATH, `--state=${join(root, 'state-reject.json')}`, '--reject-media-32602'],
      workingDirectory: root,
    },
  }), () => [{ path: root, title: 'Root' }], null, null, null, null, gate)
  t.after(() => rejecting.dispose())
  assert.equal((await rejecting.connect(root)).ok, true)
  const pdf = { name: 'big.pdf', mimeType: 'application/pdf', data: b64('%PDF-1.4') }
  assert.equal(rejecting.send({ text: 'read pdf', attachments: [pdf] }).ok, true)
  await waitFor(() => rejecting.getSnapshot().phase === 'ready')
  const rejectSnap = rejecting.getSnapshot()
  assert.equal(rejectSnap.transcript.findLast(entry => entry.kind === 'agent').error, 'media-rejected')
  assert.equal(rejectSnap.transcript.at(-1).kind, 'notice')
  assert.equal(rejectSnap.transcript.at(-1).text, 'media-rejected')
})

test('AcpConnection flushes a trailing JSON-RPC message without a newline at EOF', async t => {
  const script = [
    'process.stdin.setEncoding("utf8")',
    'process.stdin.once("data", line => {',
    '  const req = JSON.parse(line.trim())',
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } }))',
    '  process.exit(0)',
    '})',
  ].join('\n')
  const conn = new AcpConnection({
    command: process.execPath,
    args: ['-e', script],
    cwd: process.cwd(),
  })
  t.after(() => conn.close())
  await conn.start()
  const reply = await conn.request('initialize', { protocolVersion: 1 }, { timeoutMs: 3000 })
  assert.deepEqual(reply, { protocolVersion: 1 })
  await conn.whenExited()
})
