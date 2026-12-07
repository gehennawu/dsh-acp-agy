import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'

const order = ['initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'session/close']
const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
const reply = (request, result) => send({ id: request.id, result })
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const m = JSON.parse(line)
  assert.equal(m.jsonrpc, '2.0')
  assert.equal(m.method, order.shift())
  if (m.method === 'initialize') {
    assert.equal(m.params.protocolVersion, 1)
    reply(m, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } })
  } else if (m.method === 'session/new') {
    reply(m, { sessionId: 'child-fixture' })
  } else if (m.method === 'session/set_config_option') {
    assert.deepEqual(m.params, { sessionId: 'child-fixture', configId: 'thought_level', value: 'high' })
    reply(m, { configOptions: [{ id: 'thought_level', name: 'Thinking level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] }] })
  } else if (m.method === 'session/prompt') {
    assert.deepEqual(m.params, { sessionId: 'child-fixture', prompt: [{ type: 'text', text: '测试' }] })
    send({ method: 'session/update', params: { sessionId: 'child-fixture', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '测试' } } } })
    reply(m, { stopReason: 'end_turn' })
  } else if (m.method === 'session/close') {
    assert.deepEqual(m.params, { sessionId: 'child-fixture' })
    reply(m, {})
    break
  }
}
assert.equal(order.length, 0)
