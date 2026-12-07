import { Readable, Writable } from 'node:stream'
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

const CLIENT = { name: 'dsh-antigravity-acp-lab', version: '0.1.0' }

function deadline(ms, signal) {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([timeout, signal]) : timeout
}

// The caller owns the streams. The bundle only connects in-memory fixture streams.
export function connectAcp({ input, output }) {
  const stream = ndJsonStream(Writable.toWeb(output), Readable.toWeb(input), { maxMessageBytes: 16 * 1024 * 1024 })
  let active
  const connection = client()
    .onRequest('session/request_permission', ({ params }) => {
      const reject = active && params.sessionId === active.sessionId && !active.signal?.aborted &&
        params.options.find(option => option.kind === 'reject_once')
      return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } }
    })
    .onNotification('session/update', ({ params }) => {
      if (active && params.sessionId === active.sessionId) active.update(params.update)
    })
    .connect(stream)
  const { agent } = connection
  let initialization
  function initialize(signal) {
    return initialization ??= agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: CLIENT,
    }, { signal: deadline(15_000, signal) }).then(result => {
      if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error('Unsupported ACP protocol version; expected v1.')
      return result
    }).catch(error => {
      connection.close(error)
      throw error
    })
  }
  return {
    initialize,
    async open(cwd, signal) {
      await initialize(signal)
      return agent.request('session/new', { cwd, mcpServers: [] }, { signal: deadline(15_000, signal) })
    },
    async setOption(sessionId, configId, value, signal) {
      await initialize()
      return agent.request('session/set_config_option', { sessionId, configId, value }, { signal: deadline(15_000, signal) })
    },
    async endSession(sessionId) {
      const initialized = await initialize()
      if (initialized.agentCapabilities?.sessionCapabilities?.close) {
        await agent.request('session/close', { sessionId }, { signal: AbortSignal.timeout(2000) })
      }
    },
    async prompt(sessionId, prompt, update, signal) {
      const initialized = await initialize()
      if (prompt.some(part => part.type === 'image') && !initialized.agentCapabilities?.promptCapabilities?.image) {
        throw new Error('This ACP agent did not advertise image input.')
      }
      if (active) throw new Error('An ACP prompt is already active.')
      signal?.throwIfAborted()
      active = { sessionId, update, signal }
      let grace
      const cancel = () => {
        grace = setTimeout(() => connection.close(new Error('ACP cancellation was not acknowledged.')), 3000)
        grace.unref()
        void agent.notify('session/cancel', { sessionId }).catch(error => connection.close(error))
      }
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        return await agent.request('session/prompt', { sessionId, prompt }, { signal: AbortSignal.timeout(180_000) })
      } catch (error) {
        connection.close(error)
        throw error
      } finally {
        clearTimeout(grace)
        signal?.removeEventListener('abort', cancel)
        active = undefined
      }
    },
    close() { connection.close() },
  }
}
