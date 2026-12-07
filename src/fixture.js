import { PassThrough, Readable, Writable } from 'node:stream'
import { agent, ndJsonStream } from '@agentclientprotocol/sdk'
import { connectAcp } from './acp.js'

export const fixtureModel = {
  id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fixture-model',
  options: [{ value: 'fixture-model', name: 'Offline fixture' }],
}
const levels = ['low', 'high'].map(value => ({ value, name: value }))

export function openFixture() {
  const toAgent = new PassThrough()
  const toClient = new PassThrough()
  const options = [fixtureModel, { id: 'thought_level', name: 'Thinking level', category: 'thought_level', type: 'select', currentValue: 'low', options: levels }]
  const transport = ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent))
  const remote = agent()
    .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} }, promptCapabilities: { image: true } } }))
    .onRequest('session/new', () => ({ sessionId: 'offline-fixture', configOptions: options }))
    .onRequest('session/set_config_option', ({ params }) => {
      const option = options.find(item => item.id === params.configId)
      if (option?.options.some(item => item.value === params.value)) {
        return { configOptions: options.map(item => item === option ? { ...item, currentValue: params.value } : item) }
      }
      throw new Error('Fixture configuration is unsupported.')
    })
    .onRequest('session/prompt', async ({ client, params }) => {
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '离线 ACP 替身响应。' } },
      })
      return { stopReason: 'end_turn' }
    })
    .onNotification('session/cancel', () => {})
    .onRequest('session/close', () => ({}))
    .connect(transport)
  const acp = connectAcp({ input: toClient, output: toAgent })
  return {
    acp,
    close() {
      acp.close()
      remote.close()
      toAgent.destroy()
      toClient.destroy()
    },
  }
}
