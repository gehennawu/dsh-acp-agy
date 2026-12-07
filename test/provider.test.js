import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import * as plugin from '../index.js'

const route = 'acp-antigravity-lab'
const installDir = process.env.DSH_INSTALL_DIR

async function runtime() {
  const require = createRequire(`${installDir}/package.json`)
  const load = name => import(pathToFileURL(require.resolve(name)))
  const { Context } = await load('@deepseek-ai/cordis')
  const { LlmRuntime } = await load('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  ctx.plugin(LlmRuntime)
  const reads = []
  ctx.provide('attachments', {
    async readImage(ref) {
      reads.push(ref)
      return { data: Uint8Array.of(1, 2, 3), ref }
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  return { ctx, reads }
}

async function collect(stream) { return Array.fromAsync(stream) }

test('real DSH registry stays empty by default and disposes an explicitly enabled offline route', { skip: !installDir }, async () => {
  const { ctx, reads } = await runtime()
  plugin.apply(ctx, {})
  assert.deepEqual(ctx.llm.listProviders(), [])
  const scope = ctx.plugin(plugin, { offlineDemo: true })
  await new Promise(resolve => setImmediate(resolve))
  try {
    assert.deepEqual(ctx.llm.listProviders(), [{ id: route, name: 'Antigravity ACP (offline)' }])
    assert.deepEqual((await ctx.llm.listModels(route)).map(m => m.id), ['fixture-model'])
    const options = { provider: route, model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }
    const chunks = await collect(ctx.llm.stream(options))
    assert.deepEqual(chunks, [
      { type: 'block-start', blockType: 'text', index: 0 },
      { type: 'text-delta', text: '离线 ACP 替身响应。', index: 0 },
      { type: 'block-end', block: { type: 'text', text: '离线 ACP 替身响应。' }, index: 0 },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    assert.deepEqual((await ctx.llm.resolveModelInfo(route, 'fixture-model')).reasoning.efforts.map(e => e.id), ['low', 'high'])
    const configured = await collect(ctx.llm.stream({ ...options, reasoningEffort: 'high' }))
    assert.deepEqual(configured, chunks)
    const attachment = { attachmentId: 'fixture', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
    assert.deepEqual((await ctx.llm.listModels(route))[0].inputModalities, ['text', 'image'])
    const withImage = { ...options, messages: [{ role: 'user', content: [...options.messages[0].content, { type: 'image', attachment }] }] }
    assert.deepEqual(await collect(ctx.llm.stream(withImage)), chunks)
    assert.deepEqual(reads, [attachment])
    const title = await collect(ctx.llm.stream({ ...options, purpose: 'session-title' }))
    assert.equal(title.at(-1).reason.failure.code, 'UNSUPPORTED')
  } finally { await scope.dispose() }
  assert.deepEqual(ctx.llm.listProviders(), [])
})
