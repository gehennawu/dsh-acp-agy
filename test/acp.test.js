import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import test from 'node:test'
import { connectAcp } from '../src/acp.js'

// Independent JSON-RPC peer: does not use the client's SDK or its serializer.
function peer(handler) {
  const lines = []
  const decoder = new StringDecoder('utf8')
  let pending = ''
  const io = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      pending += decoder.write(chunk)
      for (let end; (end = pending.indexOf('\n')) >= 0;) {
        const msg = JSON.parse(pending.slice(0, end))
        pending = pending.slice(end + 1)
        lines.push(msg)
        handler(msg, { reply, send })
      }
      done()
    },
  })
  function send(fields) { io.push(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n') }
  function reply(msg, result) { send({ id: msg.id, result }) }
  return { input: io, output: io, lines }
}

test('stdio negotiates v1 and opens a session without granting client capabilities', async () => {
  const wire = peer((m, { reply }) => {
    if (m.method === 'initialize') reply(m, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
    if (m.method === 'session/new') reply(m, { sessionId: 'fixture', configOptions: [] })
  })
  const acp = connectAcp(wire)
  try {
    assert.equal((await acp.initialize()).agentCapabilities.promptCapabilities.image, true)
    assert.equal((await acp.open('/fixture')).sessionId, 'fixture')
    assert.deepEqual(wire.lines.map(({ method, params }) => [method, params]), [
      ['initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-antigravity-acp-lab', version: '0.1.0' } }],
      ['session/new', { cwd: '/fixture', mcpServers: [] }],
    ])
  } finally { acp.close() }
})

test('public config, streaming and negotiated close work over subprocess stdio', async () => {
  // Never inherit the current shell's environment or invoke Antigravity.
  const child = spawn(process.execPath, [fileURLToPath(new URL('./stdio-peer.js', import.meta.url))], { env: {}, stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'close')
  const acp = connectAcp({ input: child.stdout, output: child.stdin })
  try {
    const { sessionId } = await acp.open('/fixture')
    assert.equal((await acp.setOption(sessionId, 'thought_level', 'high')).configOptions[0].currentValue, 'high')
    const updates = []
    assert.equal((await acp.prompt(sessionId, [{ type: 'text', text: '测试' }], value => updates.push(value))).stopReason, 'end_turn')
    assert.equal(updates[0].content.text, '测试')
    await acp.endSession(sessionId)
    child.stdin.end()
    assert.deepEqual(await exited, [0, null])
  } finally { acp.close(); child.kill() }
})

test('an unsupported wire version stops before opening a session', async () => {
  const wire = peer((m, { reply }) => reply(m, { protocolVersion: 2 }))
  const acp = connectAcp(wire)
  try {
    await assert.rejects(acp.open('/fixture'), /expected v1/)
    assert.deepEqual(wire.lines.map(m => m.method), ['initialize'])
  } finally { acp.close() }
})

test('authentication required does not trigger a fallback or a prompt', async () => {
  const wire = peer((m, { reply, send }) => {
    if (m.method === 'initialize') reply(m, { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Personal login' }] })
    if (m.method === 'session/new') send({ id: m.id, error: { code: -32000, message: 'Authentication required' } })
  })
  const acp = connectAcp(wire)
  try {
    await assert.rejects(acp.open('/fixture'), error => error.code === -32000)
    assert.deepEqual(wire.lines.map(m => m.method), ['initialize', 'session/new'])
  } finally { acp.close() }
})

test('an unadvertised image is rejected before the prompt is sent', async () => {
  const wire = peer((m, { reply }) => {
    if (m.method === 'initialize') reply(m, { protocolVersion: 1 })
    if (m.method === 'session/new') reply(m, { sessionId: 'fixture' })
  })
  const acp = connectAcp(wire)
  try {
    await acp.open('/fixture')
    await assert.rejects(acp.prompt('fixture', [{ type: 'image', data: 'AQID', mimeType: 'image/png' }], () => {}), /did not advertise image/)
    assert.deepEqual(wire.lines.map(m => m.method), ['initialize', 'session/new'])
  } finally { acp.close() }
})

test('cancellation sends a notification, cancels late permissions, and awaits the original reply', async () => {
  const controller = new AbortController()
  const wire = peer((m, { reply, send }) => {
    if (m.method === 'initialize') reply(m, { protocolVersion: 1 })
    if (m.method === 'session/new') reply(m, { sessionId: 'fixture' })
    if (m.method === 'session/prompt') setImmediate(() => controller.abort())
    if (m.method === 'session/cancel') {
      send({ id: 99, method: 'session/request_permission', params: { sessionId: 'fixture', toolCall: { toolCallId: 't1' }, options: [{ kind: 'reject_once', name: 'Reject', optionId: 'r' }] } })
    }
    if (m.id === 99 && m.result) reply(wire.lines.find(line => line.method === 'session/prompt'), { stopReason: 'cancelled' })
  })
  const acp = connectAcp(wire)
  try {
    await acp.open('/fixture')
    assert.deepEqual(await acp.prompt('fixture', [{ type: 'text', text: 'test' }], () => {}, controller.signal), { stopReason: 'cancelled' })
    assert.deepEqual(wire.lines.find(m => m.method === 'session/cancel'), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'fixture' } })
    assert.deepEqual(wire.lines.find(m => m.id === 99).result, { outcome: { outcome: 'cancelled' } })
  } finally { acp.close() }
})

test('prompt preserves inline image bytes, denies permission, and streams only its own updates', async () => {
  const prompt = [{ type: 'text', text: '看图' }, { type: 'image', mimeType: 'image/png', data: 'AQID' }]
  const wire = peer((m, { reply, send }) => {
    if (m.method === 'initialize') reply(m, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
    if (m.method === 'session/new') reply(m, { sessionId: 'fixture' })
    if (m.method === 'session/prompt') {
      send({ id: 99, method: 'session/request_permission', params: { sessionId: 'fixture', toolCall: { toolCallId: 't1', title: 'Touch local file' }, options: [{ kind: 'allow_once', name: 'Allow', optionId: 'a' }, { kind: 'reject_once', name: 'Reject', optionId: 'r' }] } })
    }
    if (m.id === 99 && m.result) {
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '图' } }
      send({ method: 'session/update', params: { sessionId: 'foreign', update } })
      send({ method: 'session/update', params: { sessionId: 'fixture', update } })
      reply(wire.lines.find(line => line.method === 'session/prompt'), { stopReason: 'end_turn' })
    }
  })
  const acp = connectAcp(wire)
  const updates = []
  try {
    await acp.open('/fixture')
    assert.equal((await acp.prompt('fixture', prompt, update => updates.push(update))).stopReason, 'end_turn')
    assert.deepEqual(updates.map(u => u.content.text), ['图'])
    assert.deepEqual(wire.lines.find(m => m.method === 'session/prompt').params, { sessionId: 'fixture', prompt })
    assert.deepEqual(wire.lines.find(m => m.id === 99).result, { outcome: { outcome: 'selected', optionId: 'r' } })
  } finally { acp.close() }
})
