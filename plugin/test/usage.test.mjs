/**
 * ACP usage-update tests.
 *
 * The stand-in emits a usage update at reply end; malformed payloads must be
 * ignored and the value resets when the session ends.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat, normalizeUsageUpdate } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @returns {Promise<unknown>} the truthy value.
 */
async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition was not met')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Serve the registered chat routes over a real HTTP listener.
 * @param {AntigravityChat} chat - chat state machine.
 * @param {object} config - normalized config.
 * @returns {Promise<{base: string, post: Function, close: Function}>} running app.
 */
async function startApp(chat, config) {
  const routes = new Map()
  let disposed = false
  const dispose = registerChatRoutes({
    webServer: {
      register(route) {
        assert.equal(route.kind, 'exact')
        assert.equal(routes.has(route.path), false, `duplicate route ${route.path}`)
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }, chat, config)
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const handler = routes.get(path)
    if (handler === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${ROUTE_BASE}`
  /** Give setup sends the binding and stable key the browser always supplies. */
  const sendBody = payload => {
    const view = chat.getSnapshot()
    return {
      requestKey: `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      sendFence: typeof view.sendFence === 'string' ? view.sendFence : '',
      expectSessionId: typeof view.sessionId === 'string' ? view.sessionId : '',
      expectDirectory: typeof view.directory === 'string' ? view.directory : '',
      ...payload,
    }
  }
  return {
    base,
    async post(path, payload) {
      return (await fetch(`${base}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(path === 'send' ? sendBody(payload) : payload),
      })).json()
    },
    async close() {
      if (disposed) return
      disposed = true
      dispose()
      assert.equal(routes.size, 0)
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(() => resolve()))
      chat.dispose()
    },
  }
}

test('usage normalization accepts finite numbers and a well-formed optional cost', () => {
  const at = '2026-01-01T00:00:00.000Z'
  assert.deepEqual(normalizeUsageUpdate({ used: 10, size: 100 }, at), { used: 10, size: 100, updatedAt: at })
  assert.deepEqual(
    normalizeUsageUpdate({ used: 0, size: 0, cost: { amount: 0.5, currency: 'USD' } }, at),
    { used: 0, size: 0, updatedAt: at, cost: { amount: 0.5, currency: 'USD' } },
  )
  assert.deepEqual(
    normalizeUsageUpdate({ used: 10, size: 100, cost: { amount: 'free', currency: 7 } }, at),
    { used: 10, size: 100, updatedAt: at },
    'an invalid cost is dropped without discarding the counters',
  )
  for (const payload of [
    null,
    {},
    { used: '10', size: 100 },
    { used: 10, size: -1 },
    { used: Number.NaN, size: 100 },
    { used: Infinity, size: 100 },
  ]) {
    assert.equal(normalizeUsageUpdate(payload, at), null, JSON.stringify(payload))
  }
  assert.deepEqual(
    normalizeUsageUpdate({ used: 10, size: 100, cost: { amount: Number.NaN, currency: 'USD' } }, at),
    { used: 10, size: 100, updatedAt: at },
  )
  assert.deepEqual(
    normalizeUsageUpdate({ used: 10, size: 100, cost: { amount: 1, currency: '' } }, at),
    { used: 10, size: 100, updatedAt: at },
  )
})

test('explicit compact overrides estimate a ceiling without rewriting ACP size', () => {
  for (const raw of ['500000', '500K', '0.5M', '50%']) {
    assert.deepEqual(normalizeUsageUpdate({ used: 250000, size: 1000000 }, 'now', raw),
      { used: 250000, size: 1000000, updatedAt: 'now', compactEstimate: 500000 })
  }
  for (const raw of ['', 'auto', '0%', '200%', '1M', '-20', '5.3', '80Kx']) {
    assert.equal(normalizeUsageUpdate({ used: 3, size: 1000000 }, 'now', raw).compactEstimate, undefined)
  }
})

test('a reply-end usage update reaches the snapshot, bad payloads are ignored, disconnect clears it', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-usage-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'alpha')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const config = normalizeConfig({ mode: 'offline' })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'alpha' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())

  assert.equal((await app.post('connect', { directory: canonical })).ok, true)
  assert.equal(chat.getSnapshot().usage, null, 'no usage until the agent sends one')
  assert.equal((await app.post('send', { text: 'normal turn' })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  await waitFor(() => chat.getSnapshot().usage !== null)

  const usage = chat.getSnapshot().usage
  assert.equal(usage.used, 1234)
  assert.equal(usage.size, 8192)
  assert.deepEqual(usage.cost, { amount: 0.0123, currency: 'USD' })
  assert.equal(Number.isNaN(Date.parse(usage.updatedAt)), false)

  assert.equal((await app.post('send', { text: '/fixture-usage-bad' })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.deepEqual(chat.getSnapshot().usage, usage, 'a malformed usage update must not replace the last good one')

  assert.equal((await chat.setOption('thought_level', 'High')).ok, true)
  assert.deepEqual(chat.getSnapshot().usage, usage)
  assert.equal((await chat.setOption('model', 'Fixture B')).ok, true)
  assert.equal(chat.getSnapshot().usage, null, 'old model capacity must not linger')

  assert.equal((await app.post('disconnect', {})).ok, true)
  assert.equal(chat.getSnapshot().usage, null, 'disconnect clears usage')
})
