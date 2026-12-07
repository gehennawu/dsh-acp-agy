const failure = (code, message, kind = 'error') => ({ type: 'finish', reason: { kind, failure: { code, message } } })
const IMAGE_LIMIT = 8 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function selector(options, category) {
  return options?.find(option => option.type === 'select' && (option.category === category || option.id === category))
}

function choices(option) {
  return (option?.options ?? []).flatMap(item => item.options ?? [item])
}

async function select(acp, sessionId, config, category, value, signal) {
  signal.throwIfAborted()
  const option = selector(config, category)
  if (!choices(option).some(choice => choice.value === value)) throw new Error('Unsupported ACP session option.')
  if (option.currentValue === value) return config
  const { configOptions } = await acp.setOption(sessionId, option.id, value, signal)
  if (selector(configOptions, category)?.currentValue !== value) throw new Error('ACP did not confirm the requested option.')
  return configOptions
}

async function userPrompt(messages, attachments, signal) {
  const last = messages.at(-1)
  if (last?.role !== 'user') throw new Error('ACP requires a direct user prompt.')
  const prompt = []
  let size = 0
  for (const block of last.content) {
    signal.throwIfAborted()
    if (block.type === 'text') {
      size += Buffer.byteLength(block.text)
      prompt.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && !block.offloaded && attachments) {
      const { attachment } = block
      if (!IMAGE_TYPES.has(attachment.mediaType) || attachment.bytes > IMAGE_LIMIT - size) throw new Error('Unsupported ACP image.')
      const { data, ref } = await attachments.readImage(attachment, signal)
      size += data.byteLength
      if (size > IMAGE_LIMIT || !IMAGE_TYPES.has(ref.mediaType)) throw new Error('Unsupported ACP image.')
      prompt.push({ type: 'image', mimeType: ref.mediaType, data: Buffer.from(data).toString('base64') })
    } else {
      throw new Error('ACP cannot send this input.')
    }
    if (size > IMAGE_LIMIT) throw new Error('ACP input budget exceeded.')
  }
  if (!prompt.length) throw new Error('ACP requires a nonempty prompt.')
  return prompt
}

export function registerOfflineProvider(ctx, openPeer) {
  const route = 'acp-antigravity-lab'
  const attachments = ctx.get('attachments')
  const shutdown = new AbortController()
  const peers = new Set()

  async function run(signal, work) {
    signal.throwIfAborted()
    const peer = openPeer()
    peers.add(peer)
    let sessionId
    try {
      const initialized = await peer.acp.initialize(signal)
      const session = await peer.acp.open('/offline-fixture', signal)
      sessionId = session.sessionId
      signal.throwIfAborted()
      return await work(peer.acp, session, initialized)
    } finally {
      try { if (sessionId && !signal.aborted) await peer.acp.endSession(sessionId) } catch { /* transport is closed below */ }
      peers.delete(peer)
      peer.close()
    }
  }

  const capability = initialized => Boolean(attachments && initialized.agentCapabilities?.promptCapabilities?.image)
  const modelInfo = (choice, initialized) => ({ provider: route, id: choice.value, name: choice.name, inputModalities: capability(initialized) ? ['text', 'image'] : ['text'] })

  const adapter = {
    providerInfo: () => ({ id: route, name: 'Antigravity ACP (offline)' }),
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }),
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({ width: image.width, height: image.height, maxImageBytes: IMAGE_LIMIT, imageTargetBytes: Math.min(image.bytes, IMAGE_LIMIT) }),
    listModels: () => run(shutdown.signal, async (_acp, session, initialized) => choices(selector(session.configOptions, 'model')).map(choice => modelInfo(choice, initialized))),
    resolveModel(_provider, model, signal) {
      const live = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal
      return run(live, async (acp, session, initialized) => {
        const choice = choices(selector(session.configOptions, 'model')).find(item => item.value === model)
        if (!choice) throw new Error('Model is not advertised by ACP.')
        const config = await select(acp, session.sessionId, session.configOptions, 'model', model, live)
        const efforts = choices(selector(config, 'thought_level')).map(item => ({ id: item.value, name: item.name }))
        return { ...modelInfo(choice, initialized), ...(efforts.length ? { reasoning: { efforts } } : {}) }
      })
    },
    async prepareCall(provider, model, signal) {
      return { model: await adapter.resolveModel(provider, model, signal), stream: options => adapter.stream(options) }
    },
    async *stream(options) {
      if (options.purpose || options.messages.at(-1)?.role !== 'user') {
        yield failure('UNSUPPORTED', 'The offline ACP route only accepts direct user turns.')
        return
      }
      const abandoned = new AbortController()
      const signal = AbortSignal.any([shutdown.signal, abandoned.signal, ...(options.signal ? [options.signal] : [])])
      let wake
      let done = false
      let result
      let failed = false
      let units = 0
      let eventCount = 0
      const queue = []
      const notify = () => { wake?.(); wake = undefined }
      const work = run(signal, async (acp, session, initialized) => {
        const config = await select(acp, session.sessionId, session.configOptions, 'model', options.model, signal)
        if (options.reasoningEffort) await select(acp, session.sessionId, config, 'thought_level', options.reasoningEffort, signal)
        const prompt = await userPrompt(options.messages, capability(initialized) ? attachments : undefined, signal)
        return acp.prompt(session.sessionId, prompt, update => {
          if (signal.aborted || update.content?.type !== 'text') return
          const type = { agent_message_chunk: 'text', agent_thought_chunk: 'reasoning' }[update.sessionUpdate]
          if (!type) return
          const text = update.content.text
          units += text.length
          if (units > 1_000_000 || ++eventCount > 10_000) { abandoned.abort(); return }
          queue.push({ type, text })
          notify()
        }, signal)
      }).then(value => { result = value }, () => { failed = true }).finally(() => { done = true; notify() })
      try {
        let block
        let index = -1
        for (;;) {
          for (const { type, text } of queue.splice(0)) {
            if (block?.type !== type) {
              if (block) yield { type: 'block-end', index, block }
              block = { type, text: '' }
              yield { type: 'block-start', index: ++index, blockType: type }
            }
            block.text += text
            yield { type: `${type}-delta`, index, text }
          }
          if (done && !queue.length) break
          if (!queue.length) await new Promise(resolve => { wake = resolve })
        }
        if (block) yield { type: 'block-end', index, block }
        if (options.signal?.aborted || shutdown.signal.aborted || result?.stopReason === 'cancelled') {
          yield failure('ABORTED', 'ACP turn cancelled.', 'aborted')
        } else if (failed || abandoned.signal.aborted) {
          yield failure('INVALID_REQUEST', 'Offline ACP turn failed or input is unsupported.')
        } else if (result?.stopReason === 'end_turn') {
          yield { type: 'finish', reason: { kind: 'stop' } }
        } else if (result?.stopReason === 'max_tokens') {
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        } else {
          yield failure('UNSUPPORTED', 'ACP stopped without completing the turn.')
        }
      } finally {
        abandoned.abort()
        await work
      }
    },
  }
  let unregister
  try { unregister = ctx.llm.registerAdapter([route], adapter) } catch (error) { shutdown.abort(); throw error }
  return () => {
    shutdown.abort()
    for (const peer of peers) peer.close()
    unregister()
  }
}
