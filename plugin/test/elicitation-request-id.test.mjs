/**
 * Offline elicitation request-id tests.
 *
 * Questions use unpredictable, per-card ids so an old page cannot answer a
 * card created by a replacement host instance. The HTTP route requires the
 * id the page rendered while the in-process method keeps accepting older
 * callers that omit it.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

const UUID_ID = /^elicitation-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition was not met')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function connectedChat(t) {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => chat.dispose())
  assert.equal((await chat.connect()).ok, true)
  return chat
}

async function pendingElicitation(chat) {
  assert.equal(chat.send({ text: '/fixture-elicitation' }).ok, true)
  return await waitFor(() => chat.getSnapshot().elicitation)
}

test('elicitation ids stay unique across host instances and reject an old instance id', async t => {
  const first = await connectedChat(t)
  const firstCard = await pendingElicitation(first)
  assert.match(firstCard.id, UUID_ID)
  assert.equal(first.answerElicitation({
    requestId: 'elicitation-wrong',
    action: 'accept',
    content: { choice: 'card' },
  }).error.code, 'elicitation-stale')
  assert.equal(first.getSnapshot().elicitation.id, firstCard.id)
  first.dispose()

  const second = await connectedChat(t)
  const secondCard = await pendingElicitation(second)
  assert.match(secondCard.id, UUID_ID)
  assert.notEqual(secondCard.id, firstCard.id)

  const stale = second.answerElicitation({
    requestId: firstCard.id,
    action: 'accept',
    content: { choice: 'card' },
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'elicitation-stale')
  assert.equal(second.getSnapshot().elicitation.id, secondCard.id)

  const accepted = second.answerElicitation({
    requestId: secondCard.id,
    action: 'accept',
    content: { choice: 'card' },
  })
  assert.equal(accepted.ok, true, JSON.stringify(accepted))
  assert.equal(second.getSnapshot().elicitation, null)
})

test('HTTP elicitation answers require the non-empty request id of the waiting card', async t => {
  const chat = await connectedChat(t)
  const pending = await pendingElicitation(chat)
  const routes = new Map()
  const dispose = registerChatRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }, chat, normalizeConfig({ mode: 'offline' }))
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
  t.after(async () => {
    dispose()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(() => resolve()))
  })
  const url = `http://127.0.0.1:${server.address().port}${ROUTE_BASE}/elicitation`
  const answer = payload => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  for (const requestId of [undefined, null, '', 123]) {
    const body = { action: 'accept', content: { choice: 'card' } }
    if (requestId !== undefined) body.requestId = requestId
    const response = await answer(body)
    assert.equal(response.status, 400, JSON.stringify(requestId))
    assert.equal((await response.json()).error.code, 'invalid-request')
    assert.equal(chat.getSnapshot().elicitation.id, pending.id)
  }

  const accepted = await answer({
    requestId: pending.id,
    action: 'accept',
    content: { choice: 'card' },
  })
  assert.equal(accepted.status, 200)
  const outcome = await accepted.json()
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  assert.equal(outcome.value.elicitation, null)
})
