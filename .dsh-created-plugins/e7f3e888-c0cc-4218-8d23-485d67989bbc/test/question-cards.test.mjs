import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AntigravityChat,
  normalizeElicitationRequest,
  validateElicitationContent,
} from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const regionStart = SOURCE.indexOf('// #region question-options')
const regionEnd = SOURCE.indexOf('// #endregion question-options')
assert.ok(regionStart >= 0 && regionEnd > regionStart, 'client.js must expose the question-options region')
const parser = new Function(
  `${SOURCE.slice(regionStart, regionEnd)}; return { stripOptionMarkdown, parseQuestionOptionBody, extractQuestionOptions }`,
)()

async function waitFor(predicate, timeoutMs = 10000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function serveRoutes(routes) {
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
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}${ROUTE_BASE}`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

test('normalizeElicitationRequest bounds and normalizes form schemas', () => {
  const card = normalizeElicitationRequest({
    mode: 'form',
    message: '  Pick your approach  ',
    requestedSchema: {
      type: 'object',
      title: 'Choice',
      description: 'Select one option',
      required: ['choice', 'tags'],
      properties: {
        choice: {
          type: 'string',
          title: 'Approach',
          oneOf: [
            { const: 'a', title: 'Option A', description: 'First choice' },
            { const: 'b', title: 'Option B' },
          ],
        },
        tags: {
          type: 'array',
          title: 'Tags',
          minItems: 1,
          items: { enum: ['ui', 'host'] },
        },
        confirm: { type: 'boolean', title: 'Proceed?', default: true },
        count: { type: 'integer', title: 'Count', minimum: 1, maximum: 5 },
      },
    },
  })
  assert.equal(card.mode, 'form')
  assert.equal(card.title, 'Choice')
  assert.equal(card.fields.length, 4)
  assert.equal(card.fields[0].kind, 'single_select')
  assert.deepEqual(card.fields[0].options, [
    { value: 'a', title: 'Option A', description: 'First choice' },
    { value: 'b', title: 'Option B', description: '' },
  ])
  assert.equal(card.fields[1].kind, 'multi_select')
  assert.equal(card.fields[2].kind, 'boolean')
  assert.equal(card.fields[3].kind, 'integer')

  assert.equal(normalizeElicitationRequest({ mode: 'url', url: 'https://example.test' }), null)
  assert.equal(normalizeElicitationRequest({ mode: 'form', message: '', requestedSchema: {} }), null)
})

test('validateElicitationContent enforces required fields, enums and numeric bounds', () => {
  const card = normalizeElicitationRequest({
    mode: 'form',
    message: 'Configure run',
    requestedSchema: {
      type: 'object',
      required: ['choice', 'count'],
      properties: {
        choice: { type: 'string', enum: ['fast', 'safe'] },
        count: { type: 'integer', minimum: 1, maximum: 10 },
        modules: { type: 'array', items: { enum: ['a', 'b'] }, maxItems: 1 },
      },
    },
  })
  assert.equal(validateElicitationContent(card, {}).ok, false)
  assert.equal(validateElicitationContent(card, { choice: 'unknown', count: 2 }).ok, false)
  assert.equal(validateElicitationContent(card, { choice: 'fast', count: 1.5 }).ok, false)
  assert.equal(validateElicitationContent(card, { choice: 'fast', count: 20 }).ok, false)
  assert.equal(validateElicitationContent(card, { choice: 'fast', count: 2, modules: ['a', 'b'] }).ok, false)
  assert.deepEqual(
    validateElicitationContent(card, { choice: 'safe', count: 3, modules: ['a'] }),
    { ok: true, content: { choice: 'safe', count: 3, modules: ['a'] } },
  )
})

test('elicitation/create advertises capability, pauses turn, answers over HTTP and records live receipt', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-elicit-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const trace = join(root, 'trace.jsonl')
  const state = join(root, 'state.json')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`] },
  })
  const chat = new AntigravityChat(config)
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  const dispose = registerChatRoutes(ctx, chat, config)
  const server = await serveRoutes(routes)
  t.after(async () => {
    dispose()
    await server.close()
    chat.dispose()
  })

  assert.equal((await chat.connect()).ok, true)
  const traced = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const init = traced.find(line => line.method === 'initialize')
  assert.deepEqual(init.params.clientCapabilities.elicitation, { form: {}, url: {} })

  assert.equal(chat.send({ text: '/fixture-elicitation' }).ok, true)
  await waitFor(() => chat.getSnapshot().elicitation !== null, 10000, () => JSON.stringify(chat.getSnapshot()))
  const pending = chat.getSnapshot().elicitation
  assert.equal(pending.title, 'Implementation option')
  assert.equal(pending.fields[0].kind, 'single_select')
  assert.equal(chat.handoff().then ? (await chat.handoff()).error.code : null, 'busy')

  const stale = await (await fetch(`${server.base}/elicitation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'elicitation-wrong', action: 'accept', content: { choice: 'card' } }),
  })).json()
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'elicitation-stale')

  const bad = await (await fetch(`${server.base}/elicitation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: pending.id, action: 'accept', content: { choice: 'invalid' } }),
  })).json()
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'elicitation-invalid')
  assert.equal(chat.getSnapshot().elicitation.id, pending.id)

  const accepted = await (await fetch(`${server.base}/elicitation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: pending.id, action: 'accept', content: { choice: 'card' } }),
  })).json()
  assert.equal(accepted.ok, true)
  assert.equal(accepted.value.elicitation, null)

  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const turn = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.match(turn.text, /Elicitation accepted: \{"choice":"card"\}/)
  assert.equal(turn.elicitations.length, 1)
  assert.equal(turn.elicitations[0].action, 'accept')
  assert.equal(turn.elicitations[0].summary, 'Clickable card (Recommended)')
})

test('multi-select elicitation works end-to-end and cancel settles elicitation cleanly', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => chat.dispose())
  assert.equal((await chat.connect()).ok, true)

  assert.equal(chat.send({ text: '/fixture-elicitation-multi' }).ok, true)
  await waitFor(() => chat.getSnapshot().elicitation !== null)
  const first = chat.getSnapshot().elicitation
  assert.equal(first.fields[0].kind, 'multi_select')
  assert.equal(first.fields[1].kind, 'text')
  assert.equal(chat.answerElicitation({
    requestId: first.id,
    action: 'accept',
    content: { modules: ['host', 'client'], note: 'keep existing theme' },
  }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const firstTurn = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')[0]
  assert.match(firstTurn.text, /"modules":\["host","client"\]/)
  assert.match(firstTurn.text, /"note":"keep existing theme"/)

  assert.equal(chat.send({ text: '/fixture-elicitation' }).ok, true)
  await waitFor(() => chat.getSnapshot().elicitation !== null)
  assert.equal(chat.cancel().ok, true)
  assert.equal(chat.getSnapshot().elicitation, null)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const secondTurn = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')[1]
  assert.equal(secondTurn.elicitations[0].action, 'cancel')
  assert.equal(secondTurn.elicitations[0].reason, 'turn-cancelled')
})

test('extractQuestionOptions parses trailing Chinese and English option questions and ignores code or summaries', () => {
  const zhQuestion = `我们可以从以下几种方式中选择：
1. **接入原生协议（推荐）**：直接通过 ACP 协议接收提问。
2. **解析纯文本**：在消息末尾识别编号选项并渲染卡片。
3. **两者都做**：兼顾结构化表单与文本选项。

你想选哪一种？`
  const parsedZh = parser.extractQuestionOptions(zhQuestion)
  assert.ok(parsedZh !== null)
  assert.equal(parsedZh.items.length, 3)
  assert.deepEqual(parsedZh.items[0], {
    id: 'qopt-1',
    marker: '1',
    label: '接入原生协议',
    description: '直接通过 ACP 协议接收提问。',
    recommended: true,
    replyText: '接入原生协议',
  })
  assert.equal(parsedZh.items[2].label, '两者都做')

  const enLettered = `Which theme style do you prefer?
A. Minimal border — subtle outline card
B. Elevated surface (Recommended) — matches composer shadow`
  const parsedEn = parser.extractQuestionOptions(enLettered)
  assert.ok(parsedEn !== null)
  assert.equal(parsedEn.items.length, 2)
  assert.equal(parsedEn.items[1].recommended, true)
  assert.equal(parsedEn.items[1].marker, 'B')

  const nonQuestionList = `Here are the steps I completed:
1. Updated the host state machine.
2. Added unit tests.
3. Verified the build output.`
  assert.equal(parser.extractQuestionOptions(nonQuestionList), null)

  const listInsideCode = `Which snippet looks better?
\`\`\`md
1. Option A
2. Option B
\`\`\``
  assert.equal(parser.extractQuestionOptions(listInsideCode), null)
})

test('client renders ElicitationCard and QuestionOptionsCard with DSH theme tokens', () => {
  assert.match(SOURCE, /function ElicitationCard\(\{ elicitation, t, disabled, respond \}\)/)
  assert.match(SOURCE, /function QuestionOptionsCard\(\{ options, t, disabled, onSend, onFill, onDismiss \}\)/)
  assert.match(SOURCE, /h\(ElicitationCard, \{/)
  assert.match(SOURCE, /h\(QuestionOptionsCard, \{/)
  assert.match(SOURCE, /postAction\('\/elicitation', \{ \.\.\.payload, requestId: elicitation\.id \}\)/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-option/)
  assert.match(SOURCE, /var\(--dsw-alias-state-business-tertiary\)/)
})
