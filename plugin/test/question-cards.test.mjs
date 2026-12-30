import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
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
  `${SOURCE.slice(regionStart, regionEnd)}; return { stripOptionMarkdown, parseQuestionOptionBody, extractQuestionOptions, insertDraftText }`,
)()

test('editing, quoting and quick answers preserve draft text on both sides of the caret', () => {
  const insert = parser.insertDraftText
  assert.deepEqual(insert('', '回答', null), { text: '回答', caret: 2 })
  assert.deepEqual(insert('a🙂b', '选项', 3), { text: 'a🙂选项b', caret: 5 })
  assert.deepEqual(insert('draft', 'A', 20), { text: 'draft\nA', caret: 7 })
  assert.deepEqual(insert('ab', 'x\r\ny', 1, true), { text: 'a\n> x\n> y\n\nb', caret: 11 })
})

test('switching choices replaces only an untouched answer from the same card', () => {
  const handler = SOURCE.slice(SOURCE.indexOf('const insertIntoComposer ='), SOURCE.indexOf('const send = async (resumeOptionsAck'))
  const choose = new Function('insertDraftText', `
    let text = 'ab'
    const draftStore = {getSnapshot: () => ({text})}, setText = v => { text = v }
    const viewing = false, historyViewBusy = false, pending = false, currentSessionId = 'session'
    const textareaRef = {}, caretRef = {}, lastCaretRef = {current:1}, filledOptionRef = {}
    ${handler}; return (v, id, suffix='') => { text += suffix; insertIntoComposer(v, false, id); return text }
  `)(parser.insertDraftText)
  assert.equal(choose('A', 1), 'aAb')
  assert.equal(choose('B', 1), 'aBb')
  assert.equal(choose('B', 1), 'aBb')
  assert.equal(choose('C', 1, '!'), 'aBCb!')
  assert.equal(choose('D', 2), 'aBCDb!')
})

test('composer shortcuts respect drafts, IME, menus and prior shortcut handlers', () => {
  const handler = SOURCE.slice(SOURCE.indexOf('const onComposerKeyDown'), SOURCE.indexOf('const onComposerChange'))
  const ime = SOURCE.slice(SOURCE.indexOf('function isComposingKey'), SOURCE.indexOf('\n    }', SOURCE.indexOf('function isComposingKey')) + 6)
  function press(key, event = {}, state = {}) {
    const calls = []
    const args = {
      viewing: false, historyViewBusy: false, menu: null, pending: false, text: '', attachments: [], readingFiles: 0,
      transcript: [{ kind: 'user', text: 'mine' }, { kind: 'agent', text: 'not mine' }],
      sessionMenuOpen: false, resumeBusy: false, localOpenInFlightRef: {}, snapshot: {},
      connectedDirectory: 'here', selectedDirectory: 'there', focusNewChatRef: {}, working: false, canSend: true,
      insertIntoComposer: value => calls.push(value), openProjectSearch: () => calls.push('search'),
      toggleSessionMenu: () => calls.push('picker'), requestSessionHistory: path => calls.push(path),
      send: () => calls.push('send'), queueDraft: () => calls.push('queue'), ...state,
    }
    const run = new Function(...Object.keys(args), `${ime}\n${handler}; return onComposerKeyDown`)(...Object.values(args))
    run({ key, preventDefault() {}, stopPropagation() {}, ...event })
    return calls
  }
  assert.deepEqual(press('ArrowUp'), ['mine'])
  assert.deepEqual(press('ArrowUp', {}, { text: 'draft' }), [])
  assert.deepEqual(press('ArrowUp', {}, { attachments: [{}] }), [])
  assert.deepEqual(press('ArrowUp', { nativeEvent: { keyCode: 229 } }), [])
  assert.deepEqual(press('k', { ctrlKey: true, defaultPrevented: true }), [])
  assert.deepEqual(press('k', { metaKey: true }), ['search'])
  assert.deepEqual(press(';', { ctrlKey: true }), ['picker', 'here'])
  assert.deepEqual(press('O', { ctrlKey: true, shiftKey: true }), [])
  assert.deepEqual(press('Enter', { metaKey: true }), ['send'])
  assert.deepEqual(press('Enter', { ctrlKey: true }, { working: true }), ['queue'])
  assert.deepEqual(press('Enter', {}, { menu: {}, composerMenu: false }), [])
})

test('custom answer survives rejected and uncertain sends and left-click sends single option directly without composer fill', async () => {
  const start = SOURCE.indexOf('const sendSingleCustom = async')
  const end = SOURCE.indexOf('const selectOption =', start)
  assert.ok(start > 0 && end > start)
  let texts = { 'q-1': ' answer ' }
  let checked = {}
  let sels = { 'q-1': ['qopt-1'] }
  const updateMap = (getter, setter) => fn => setter(typeof fn === 'function' ? fn(getter()) : fn)
  const submit = new Function(
    'current', 'currentCustom', 'disabled', 'onSend', 'setCustomTexts', 'setCustomChecked', 'setSelections',
    `${SOURCE.slice(start, end)}; return sendSingleCustom()`,
  )
  await submit({ id: 'q-1' }, texts['q-1'], false, async () => undefined, updateMap(() => texts, v => { texts = v }), updateMap(() => checked, v => { checked = v }), updateMap(() => sels, v => { sels = v }))
  assert.equal(texts['q-1'], ' answer ')
  assert.equal(checked['q-1'], true)
  assert.deepEqual(sels, {})

  await submit({ id: 'q-1' }, ' answer ', false, async text => { assert.equal(text, 'answer'); texts = { 'q-1': 'new' }; return true }, updateMap(() => texts, v => { texts = v }), updateMap(() => checked, v => { checked = v }), updateMap(() => sels, v => { sels = v }))
  assert.equal(texts['q-1'], 'new')

  texts = { 'q-1': ' answer ' }
  checked = { 'q-1': true }
  await submit({ id: 'q-1' }, ' answer ', false, async () => true, updateMap(() => texts, v => { texts = v }), updateMap(() => checked, v => { checked = v }), updateMap(() => sels, v => { sels = v }))
  assert.equal(texts['q-1'], '')
  assert.equal(checked['q-1'], false)

  const card = SOURCE.slice(start, SOURCE.indexOf('function collectTimelinePlans', start))
  assert.match(card, /onClick: \(\) => selectOption\(item\)/)
  assert.doesNotMatch(card, /onFill/)
})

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

test('a prompt failure while elicitation is waiting settles the card and keeps the session ready', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => chat.dispose())
  assert.equal((await chat.connect()).ok, true)

  assert.equal(chat.send({ text: '/fixture-elicitation-fail' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready' && chat.getSnapshot().transcript.some(entry => entry.kind === 'notice'))
  const snap = chat.getSnapshot()
  assert.equal(snap.elicitation, null)
  const failedTurn = snap.transcript.find(entry => entry.kind === 'agent')
  assert.equal(failedTurn.stopReason, 'error')
  assert.equal(failedTurn.elicitations.length, 1)
  assert.equal(failedTurn.elicitations[0].action, 'cancel')
  assert.equal(failedTurn.elicitations[0].reason, 'turn-failed')

  // The session remains usable for subsequent turns (1.5.31 auth-rebind recovery).
  assert.equal(chat.send({ text: '/fixture-clear' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready' && chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent').length === 2)
  assert.equal(chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')[1].stopReason, 'end_turn')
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

  // Regression: verification/summary reports with `请确认` or follow-up questions must not turn into option cards.
  const verificationReport = `### 验证
- \`cd plugin && npm run build\`：11 项检查全部通过。
- \`cd plugin && npm test\`：518 通过，0 失败（1 项可选依赖跳过）。

请在已登录的 DSH Web 页面按 **F5** 刷新后，直接拖动对话区左右两侧边缘的竖向手柄体验并验收视觉与手感（注：本次未检测到环境变量 \`DSH_PROFILE_DIR\`，请确认线上指向当前工作树 \`plugin/\`）。`
  assert.equal(parser.extractQuestionOptions(verificationReport), null)

  const summaryWithFollowUp = `### 主要改动
- 修复了布局错位
- 补充了单元测试

需要我帮你提交到 git 吗？`
  assert.equal(parser.extractQuestionOptions(summaryWithFollowUp), null)

  const headingWithUnrelatedChoice = `### 验证
- \`npm run build\`：通过
- \`npm test\`：通过

接下来你想先看哪个文件？`
  assert.equal(parser.extractQuestionOptions(headingWithUnrelatedChoice), null)

  const enVerificationFollowUp = `### Verification
- \`npm run build\`: 11 checks passed.
- \`npm test\`: 518 passed, 0 failed.

Would you like me to commit and push these changes?`
  assert.equal(parser.extractQuestionOptions(enVerificationFollowUp), null)

  const explanatoryQaZh = `为什么会出现这个问题？
1. 缓存没有失效。
2. 监听事件没有解绑。`
  assert.equal(parser.extractQuestionOptions(explanatoryQaZh), null)

  const explanatoryQaEn = `How does this work?
1. First it parses the input.
2. Then it renders the view.`
  assert.equal(parser.extractQuestionOptions(explanatoryQaEn), null)

  const cliDocs = `Supported options:
- \`--json\`: Output as JSON
- \`--quiet\`: Suppress logs`
  assert.equal(parser.extractQuestionOptions(cliDocs), null)

  const nestedSubBullets = `你更想先了解哪部分：
- **主要改动**：
  - 修改了 A
  - 修改了 B`
  assert.equal(parser.extractQuestionOptions(nestedSubBullets), null)

  // Genuine choice questions with bullets or neutral option intro + choice closing still work.
  const zhBulletChoice = `你更想先做哪一项？
- 优化性能
- 补齐测试`
  const parsedBullet = parser.extractQuestionOptions(zhBulletChoice)
  assert.ok(parsedBullet !== null)
  assert.equal(parsedBullet.items.length, 2)
  assert.equal(parsedBullet.items[0].label, '优化性能')

  const neutralIntroClosingChoice = `目前有两个方案：
1. **方案一**：本地缓存
2. **方案二**：服务端实时读取

你更倾向哪一种？`
  const parsedNeutral = parser.extractQuestionOptions(neutralIntroClosingChoice)
  assert.ok(parsedNeutral !== null)
  assert.equal(parsedNeutral.prompt, '你更倾向哪一种？')
  assert.equal(parsedNeutral.items.length, 2)

  const enProceedChoice = `How would you like to proceed?
1. Keep current layout
2. Add collapsible sidebar`
  const parsedProceed = parser.extractQuestionOptions(enProceedChoice)
  assert.ok(parsedProceed !== null)
  assert.equal(parsedProceed.items.length, 2)

  // Multi-select prompt detection + multiple consecutive choice questions at the end of a reply.
  const multiPrompt = `请选择你希望开启的功能（可多选）：
1. 暗色高对比
2. 紧凑行距`
  const parsedMulti = parser.extractQuestionOptions(multiPrompt)
  assert.ok(parsedMulti !== null)
  assert.equal(parsedMulti.multi, true)
  assert.equal(parsedMulti.questions.length, 1)
  assert.equal(parsedMulti.questions[0].multi, true)

  const multiQuestionPrompt = `问题一：你更倾向哪种主题风格？
1. 极简边框
2. 卡片阴影

另外，功能开关你想选哪些（可多选）？
1. 快捷键提示
2. 自动折叠`
  const parsedTwo = parser.extractQuestionOptions(multiQuestionPrompt)
  assert.ok(parsedTwo !== null)
  assert.equal(parsedTwo.questions.length, 2)
  assert.equal(parsedTwo.questions[0].multi, false)
  assert.equal(parsedTwo.questions[1].multi, true)
})

test('client renders ElicitationCard and QuestionOptionsCard with square checkboxes, direct click send, and multi-question tabs/skip/submit', async () => {
  assert.match(SOURCE, /function ElicitationCard\(\{ elicitation, t, disabled, respond \}\)/)
  assert.match(SOURCE, /function QuestionOptionsCard\(\{ options, t, disabled, onSend, onDismiss \}\)/)
  assert.match(SOURCE, /h\(ElicitationCard, \{/)
  assert.match(SOURCE, /h\(QuestionOptionsCard, \{/)
  assert.match(SOURCE, /postAction\('\/elicitation', \{ \.\.\.payload, requestId: elicitation\.id \}\)/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-icon/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-option/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-checkbox/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-checkbox \{[^}]*border-radius:5px;/)
  assert.doesNotMatch(SOURCE, /\.dsh-agchat-qcard-checkbox\[data-kind="single"\]/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-tab\[data-done="true"\]:not\(\[data-active="true"\]\)/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-custom-row:focus-within:not\(\[data-selected="true"\]\)/)
  assert.match(SOURCE, /\.dsh-agchat-elicitation \.dsh-agchat-qcard-option:hover:not\(:disabled\):not\(\[data-selected="true"\]\)/)
  assert.match(SOURCE, /\.dsh-agchat-elicitation \.dsh-agchat-qcard-fields \{[^}]*overflow-y:auto;/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-tabs/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-custom-row/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-option-row \+ \.dsh-agchat-qcard-option-row::before/)
  assert.match(SOURCE, /\.dsh-agchat-qcard-option-row\[data-recommended="true"\]/)
  assert.match(SOURCE, /var\(--dsw-alias-state-business-tertiary\)/)
  for (const key of ['question.optionsHint', 'question.multiHint', 'question.skip', 'question.submit', 'question.next', 'question.prev', 'question.step', 'question.customAria', 'question.selectedCount']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} exists in en and zh`)
  }

  // Interactive harness verification for both cards without composer injection.
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
  })
  const makeHarness = () => {
    const states = []
    let cursor = 0
    return {
      reset() { cursor = 0 },
      useState(init) {
        const idx = cursor++
        if (idx >= states.length) states[idx] = typeof init === 'function' ? init() : init
        return [states[idx], (next) => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
      },
      useEffect() {},
      useRef(init) { return { current: init } },
    }
  }
  const regionStart = SOURCE.indexOf('function initialElicitationValues')
  const regionEnd = SOURCE.indexOf('// #region timeline-pane')
  assert.ok(regionStart > 0 && regionEnd > regionStart)
  const hooks = makeHarness()
  const { ElicitationCard, QuestionOptionsCard } = runInNewContext(
    `${SOURCE.slice(regionStart, regionEnd)}\n({ ElicitationCard, QuestionOptionsCard })`,
    {
      h,
      useState: hooks.useState,
      useEffect: hooks.useEffect,
      useRef: hooks.useRef,
      QuestionIcon: () => h('svg', { 'data-icon': 'question' }),
      CloseIcon: () => h('svg', { 'data-icon': 'close' }),
      CheckIcon: () => h('svg', { 'data-icon': 'check' }),
      SendIcon: () => h('svg', { 'data-icon': 'send' }),
      isComposingKey: () => false,
    },
  )
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const c of node.children || []) findAll(c, pred, out)
    return out
  }

  // 1) Single question left-click sends immediately and custom row renders square checkbox.
  const sentSingle = []
  let dismissed = 0
  const singleOpts = {
    prompt: '选哪一个？',
    multi: false,
    items: [
      { id: 'qopt-1', marker: '1', label: '方案 A', description: '', recommended: true, replyText: '方案 A' },
      { id: 'qopt-2', marker: '2', label: '方案 B', description: '', recommended: false, replyText: '方案 B' },
    ],
  }
  hooks.reset()
  const tree1 = QuestionOptionsCard({
    options: singleOpts, t, disabled: false,
    onSend: async (txt) => { sentSingle.push(txt); return true },
    onDismiss: () => { dismissed += 1 },
  })
  assert.equal(findAll(tree1, n => n.props?.className === 'dsh-agchat-qcard-custom-row').length, 1)
  assert.equal(findAll(tree1, n => n.props?.className === 'dsh-agchat-qcard-checkbox').length, 3)
  findAll(tree1, n => n.props?.className === 'dsh-agchat-qcard-option')[0].props.onClick()
  assert.deepEqual(sentSingle, ['方案 A'])

  // 2) Multi-question / multi-select renders tabs, toggles checkboxes + custom input, then submits.
  const hooksMulti = makeHarness()
  const { QuestionOptionsCard: QCardMulti } = runInNewContext(
    `${SOURCE.slice(regionStart, regionEnd)}\n({ QuestionOptionsCard })`,
    {
      h,
      useState: hooksMulti.useState,
      useEffect: hooksMulti.useEffect,
      useRef: hooksMulti.useRef,
      QuestionIcon: () => h('svg', { 'data-icon': 'question' }),
      CloseIcon: () => h('svg', { 'data-icon': 'close' }),
      CheckIcon: () => h('svg', { 'data-icon': 'check' }),
      SendIcon: () => h('svg', { 'data-icon': 'send' }),
      isComposingKey: () => false,
    },
  )
  const sentMulti = []
  const multiOpts = {
    prompt: '问题二',
    multi: true,
    items: [],
    questions: [
      { id: 'q-1', prompt: '主题？', multi: false, items: [{ id: 'a', marker: '1', label: '浅色', description: '', recommended: false, replyText: '浅色' }] },
      { id: 'q-2', prompt: '特性：', multi: true, items: [{ id: 'b', marker: '1', label: '紧凑', description: '', recommended: false, replyText: '紧凑' }] },
    ],
  }
  const renderMulti = () => {
    hooksMulti.reset()
    return QCardMulti({ options: multiOpts, t, disabled: false, onSend: async (txt) => { sentMulti.push(txt); return true }, onDismiss: () => { dismissed += 1 } })
  }
  let mTree = renderMulti()
  assert.equal(findAll(mTree, n => n.props?.className === 'dsh-agchat-qcard-tab').length, 2)
  // Clicking Q1 single-select option checks it and auto-advances to Q2 tab without manual click.
  findAll(mTree, n => n.props?.className === 'dsh-agchat-qcard-option')[0].props.onClick()
  assert.deepEqual(sentMulti, [])
  mTree = renderMulti()
  const qTabs = findAll(mTree, n => n.props?.className === 'dsh-agchat-qcard-tab')
  assert.equal(qTabs[1].props['data-active'], 'true')
  const pendingSubmit = findAll(mTree, n => n.children.includes('question.submit'))[0]
  assert.equal(pendingSubmit.props.disabled, true)
  await pendingSubmit.props.onClick()
  assert.deepEqual(sentMulti, [])
  findAll(mTree, n => n.props?.className === 'dsh-agchat-qcard-option')[0].props.onClick()
  mTree = renderMulti()
  findAll(mTree, n => n.props?.className === 'dsh-agchat-qcard-input')[0].props.onChange({ target: { value: '自定义' } })
  mTree = renderMulti()
  const submitBtn = findAll(mTree, n => n.type === 'button' && n.children.includes('question.submit'))[0]
  assert.ok(submitBtn && submitBtn.props.disabled === false)
  await submitBtn.props.onClick()
  assert.equal(sentMulti.length, 1)
  assert.equal(sentMulti[0], '1. 主题？ 浅色\n2. 特性：紧凑、自定义')

  // 3) Multi-field ElicitationCard renders tabs, auto-advances on single-select, and submits across fields.
  const hooksEl = makeHarness()
  const { ElicitationCard: ElCard } = runInNewContext(
    `${SOURCE.slice(regionStart, regionEnd)}\n({ ElicitationCard })`,
    {
      h,
      useState: hooksEl.useState,
      useEffect: hooksEl.useEffect,
      useRef: hooksEl.useRef,
      QuestionIcon: () => h('svg', { 'data-icon': 'question' }),
      CloseIcon: () => h('svg', { 'data-icon': 'close' }),
      CheckIcon: () => h('svg', { 'data-icon': 'check' }),
      SendIcon: () => h('svg', { 'data-icon': 'send' }),
      isComposingKey: () => false,
    },
  )
  const responses = []
  const elProp = {
    id: 'el-1',
    title: '配置选择',
    message: 'The agent has 2 questions.',
    fields: [
      { name: 'theme', title: '主题', kind: 'single_select', required: true, options: [{ value: 'dark', title: '(Recommended) 深色（适合夜间使用的主题）', description: '' }] },
      { name: 'features', title: '特性', kind: 'multi_select', required: false, minItems: null, maxItems: null, options: [{ value: 'a', title: 'A (Recommended)', description: '保留说明' }] },
    ],
  }
  const renderEl = () => {
    hooksEl.reset()
    return ElCard({ elicitation: elProp, t, disabled: false, respond: (p) => responses.push(p) })
  }
  let elTree = renderEl()
  const cardText = part => findAll(elTree, n => n.props?.className === `dsh-agchat-qcard-${part}`).flatMap(n => n.children)
  assert.deepEqual(cardText('subtitle'), ['elicitation.count:{"count":2}'])
  assert.deepEqual(cardText('option-label'), ['深色'])
  assert.deepEqual(cardText('option-desc'), ['适合夜间使用的主题'])
  assert.deepEqual(cardText('badge'), ['question.recommended'])
  assert.equal(findAll(elTree, n => n.props?.className === 'dsh-agchat-qcard-tab').length, 2)
  assert.equal(findAll(elTree, n => n.props?.className === 'dsh-agchat-qcard-checkbox').length, 1)
  findAll(elTree, n => n.props?.className === 'dsh-agchat-qcard-option')[0].props.onClick()
  elTree = renderEl()
  assert.deepEqual(cardText('option-label'), ['A'])
  assert.deepEqual(cardText('option-desc'), ['保留说明'])
  assert.deepEqual(cardText('badge'), ['question.recommended'])
  assert.equal(findAll(elTree, n => n.props?.className === 'dsh-agchat-qcard-tab')[1].props['data-active'], 'true')
  assert.equal(findAll(elTree, n => n.children.includes('elicitation.submit'))[0].props.disabled, true)
  findAll(elTree, n => n.props?.className === 'dsh-agchat-qcard-option')[0].props.onClick()
  elTree = renderEl()
  assert.equal(findAll(elTree, n => n.children.includes('elicitation.submit'))[0].props.disabled, false)
  findAll(elTree, n => n.type === 'button' && n.children.includes('elicitation.submit'))[0].props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(responses)), [{ action: 'accept', content: { theme: 'dark', features: ['a'] } }])
})

test('ElicitationCard keeps companion other fields inline on the same page and skips only the current page', () => {
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
  })
  const makeHarness = () => {
    const states = []
    let cursor = 0
    return {
      reset() { cursor = 0 },
      useState(init) {
        const idx = cursor++
        if (idx >= states.length) states[idx] = typeof init === 'function' ? init() : init
        return [states[idx], (next) => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
      },
      useEffect() {},
      useRef(init) { return { current: init } },
    }
  }
  const regionStart = SOURCE.indexOf('function initialElicitationValues')
  const regionEnd = SOURCE.indexOf('// #region timeline-pane')
  const makeCard = () => {
    const hooks = makeHarness()
    const mod = runInNewContext(
      `${SOURCE.slice(regionStart, regionEnd)}\n({ ElicitationCard, QuestionOptionsCard, groupElicitationPages })`,
      {
        h,
        useState: hooks.useState,
        useEffect: hooks.useEffect,
        useRef: hooks.useRef,
        QuestionIcon: () => h('svg', { 'data-icon': 'question' }),
        CloseIcon: () => h('svg', { 'data-icon': 'close' }),
        CheckIcon: () => h('svg', { 'data-icon': 'check' }),
        SendIcon: () => h('svg', { 'data-icon': 'send' }),
        isComposingKey: () => false,
      },
    )
    return { ...mod, hooks }
  }
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const c of node.children || []) findAll(c, pred, out)
    return out
  }

  // 1) Grouping keeps other/custom text fields paired with their choice fields while preserving genuine separate text fields.
  const { groupElicitationPages } = makeCard()
  const groupedNonInterleaved = groupElicitationPages([
    { name: 'q0', title: 'Q1', kind: 'single_select', required: false, options: [{ value: 'a', title: 'A', description: '' }] },
    { name: 'q1', title: 'Q2', kind: 'multi_select', required: false, options: [{ value: 'b', title: 'B', description: '' }] },
    { name: 'q0_other', title: 'other', kind: 'text', required: false, format: null },
    { name: 'q1_other', title: 'Other', kind: 'text', required: false, format: null },
  ])
  assert.equal(groupedNonInterleaved.length, 2)
  assert.equal(groupedNonInterleaved[0].otherField?.name, 'q0_other')
  assert.equal(groupedNonInterleaved[1].otherField?.name, 'q1_other')

  const groupedSeparateNote = groupElicitationPages([
    { name: 'modules', title: 'Modules', kind: 'multi_select', required: true, options: [{ value: 'host', title: 'Host', description: '' }] },
    { name: 'note', title: 'Extra note', kind: 'text', required: false, format: null },
  ])
  assert.equal(groupedSeparateNote.length, 2)
  assert.equal(groupedSeparateNote[0].otherField, null)

  // 2) Single question + companion `other` field renders as 1 page (no tabs) with inline custom input.
  const singleCtx = makeCard()
  const singleResponses = []
  const singleEl = {
    id: 'el-single-other',
    title: '选择方案',
    fields: [
      {
        name: 'answer',
        title: '你倾向哪种方案？',
        description: '',
        kind: 'single_select',
        required: false,
        options: [
          { value: 'a', title: '方案 A', description: '' },
          { value: 'b', title: '方案 B', description: '' },
        ],
      },
      { name: 'other', title: 'other', description: '', kind: 'text', required: false, format: null },
    ],
  }
  const renderSingle = () => {
    singleCtx.hooks.reset()
    return singleCtx.ElicitationCard({ elicitation: singleEl, t, disabled: false, respond: (p) => singleResponses.push(p) })
  }
  let sTree = renderSingle()
  assert.equal(findAll(sTree, n => n.props?.className === 'dsh-agchat-qcard-tab').length, 0, 'single question + other must not split into 2 tabs')
  assert.equal(findAll(sTree, n => n.props?.className === 'dsh-agchat-qcard-option').length, 2)
  assert.equal(findAll(sTree, n => n.props?.className === 'dsh-agchat-qcard-custom-row').length, 1)
  findAll(sTree, n => n.props?.className === 'dsh-agchat-qcard-input')[0].props.onChange({ target: { value: '我的自定义方案' } })
  sTree = renderSingle()
  const sendOtherBtn = findAll(sTree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsh-agchat-qcard-other-send'))[0]
  assert.ok(sendOtherBtn && sendOtherBtn.props.disabled === false)
  sendOtherBtn.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(singleResponses)), [{ action: 'accept', content: { other: '我的自定义方案' } }])

  // 2b) Explicit `other` sentinel option in enum syncs with inline custom row and hides duplicate button.
  const sentinelCtx = makeCard()
  const sentinelResponses = []
  const sentinelEl = {
    id: 'el-sentinel',
    title: '选择框架',
    fields: [
      {
        name: 'framework',
        title: '框架',
        description: '',
        kind: 'single_select',
        required: true,
        options: [
          { value: 'react', title: 'React', description: '' },
          { value: 'vue', title: 'Vue', description: '' },
          { value: 'other', title: 'Other', description: '' },
        ],
      },
      { name: 'framework_other', title: 'Other', description: '', kind: 'text', required: false, format: null },
    ],
  }
  const renderSentinel = () => {
    sentinelCtx.hooks.reset()
    return sentinelCtx.ElicitationCard({ elicitation: sentinelEl, t, disabled: false, respond: (p) => sentinelResponses.push(p) })
  }
  let sentTree = renderSentinel()
  assert.equal(findAll(sentTree, n => n.props?.className === 'dsh-agchat-qcard-tab').length, 0)
  assert.equal(findAll(sentTree, n => n.props?.className === 'dsh-agchat-qcard-option').length, 2, 'sentinel Other button is replaced by inline custom row')
  findAll(sentTree, n => n.props?.className === 'dsh-agchat-qcard-input')[0].props.onChange({ target: { value: 'Svelte' } })
  sentTree = renderSentinel()
  findAll(sentTree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsh-agchat-qcard-other-send'))[0].props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(sentinelResponses)), [{ action: 'accept', content: { framework: 'other', framework_other: 'Svelte' } }])

  // 3) Multi-question form with `other` fields: 2 tabs (not 4), Skip skips only current page and advances.
  const multiCtx = makeCard()
  const multiResponses = []
  const multiEl = {
    id: 'el-multi-skip',
    title: '多项确认',
    fields: [
      {
        name: 'q0',
        title: '主题风格',
        description: '',
        kind: 'single_select',
        required: false,
        options: [
          { value: 'light', title: '浅色', description: '' },
          { value: 'dark', title: '深色', description: '' },
        ],
      },
      { name: 'q0_other', title: 'other', description: '', kind: 'text', required: false, format: null },
      {
        name: 'q1',
        title: '附加特性',
        description: '',
        kind: 'multi_select',
        required: false,
        minItems: null,
        maxItems: null,
        options: [
          { value: 'compact', title: '紧凑', description: '' },
          { value: 'keys', title: '快捷键', description: '' },
        ],
      },
      { name: 'q1_other', title: 'other', description: '', kind: 'text', required: false, format: null },
    ],
  }
  const renderMultiEl = () => {
    multiCtx.hooks.reset()
    return multiCtx.ElicitationCard({ elicitation: multiEl, t, disabled: false, respond: (p) => multiResponses.push(p) })
  }
  let mElTree = renderMultiEl()
  assert.equal(findAll(mElTree, n => n.props?.className === 'dsh-agchat-qcard-tab').length, 2, '2 questions with other fields produce 2 tabs, not 4')
  assert.equal(findAll(mElTree, n => n.props?.className === 'dsh-agchat-qcard-custom-row').length, 1, 'other input is inline on page 1')
  // Skip page 1 -> must NOT decline whole card; must advance to page 2.
  findAll(mElTree, n => n.type === 'button' && n.children.includes('elicitation.decline'))[0].props.onClick()
  assert.deepEqual(multiResponses, [], 'skipping page 1 must not decline the whole elicitation')
  mElTree = renderMultiEl()
  const tabsAfterSkip1 = findAll(mElTree, n => n.props?.className === 'dsh-agchat-qcard-tab')
  assert.equal(tabsAfterSkip1[0].props['data-skipped'], 'true')
  assert.equal(tabsAfterSkip1[1].props['data-active'], 'true')
  const submit = () => findAll(mElTree, n => n.children.includes('elicitation.submit'))[0].props
  const toggle = () => {
    findAll(mElTree, n => n.props?.className === 'dsh-agchat-qcard-option')[0].props.onClick()
    mElTree = renderMultiEl()
  }
  const typeOther = value => {
    findAll(mElTree, n => n.props?.className === 'dsh-agchat-qcard-input')[0].props.onChange({ target: { value } })
    mElTree = renderMultiEl()
  }
  assert.equal(submit().disabled, true)
  submit().onClick()
  assert.deepEqual(multiResponses, [])
  toggle()
  assert.equal(submit().disabled, false)
  toggle()
  assert.equal(submit().disabled, true)
  typeOther('自定义')
  assert.equal(submit().disabled, false)
  typeOther('   ')
  assert.equal(submit().disabled, true)
  // Answer page 2 with option + custom other text, then submit -> page 1 omitted, page 2 submitted.
  toggle()
  typeOther('自定义特性')
  submit().onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(multiResponses)), [
    { action: 'accept', content: { q1: ['compact'], q1_other: '自定义特性' } },
  ])

  // 4) Skipping last page when page 1 IS answered keeps page 1 intact (does not decline); skipping ALL pages declines.
  const keepCtx = makeCard()
  const keepResponses = []
  const renderKeep = () => {
    keepCtx.hooks.reset()
    return keepCtx.ElicitationCard({ elicitation: multiEl, t, disabled: false, respond: (p) => keepResponses.push(p) })
  }
  let kTree = renderKeep()
  // Answer page 1 -> auto-advances to page 2.
  findAll(kTree, n => n.props?.className === 'dsh-agchat-qcard-option')[1].props.onClick()
  kTree = renderKeep()
  assert.equal(findAll(kTree, n => n.props?.className === 'dsh-agchat-qcard-tab')[1].props['data-active'], 'true')
  // Skip page 2 -> must NOT decline because page 1 is answered.
  findAll(kTree, n => n.type === 'button' && n.children.includes('elicitation.decline'))[0].props.onClick()
  assert.deepEqual(keepResponses, [])
  kTree = renderKeep()
  findAll(kTree, n => n.type === 'button' && n.children.includes('elicitation.submit'))[0].props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(keepResponses)), [{ action: 'accept', content: { q0: 'dark' } }])

  // 5) Jumping to page 2 first and skipping jumps back to unskipped page 1; skipping page 1 then declines.
  const allSkipCtx = makeCard()
  const allSkipResponses = []
  const renderAllSkip = () => {
    allSkipCtx.hooks.reset()
    return allSkipCtx.ElicitationCard({ elicitation: multiEl, t, disabled: false, respond: (p) => allSkipResponses.push(p) })
  }
  let aTree = renderAllSkip()
  findAll(aTree, n => n.props?.className === 'dsh-agchat-qcard-tab')[1].props.onClick()
  aTree = renderAllSkip()
  findAll(aTree, n => n.type === 'button' && n.children.includes('elicitation.decline'))[0].props.onClick()
  assert.deepEqual(allSkipResponses, [], 'skipping page 2 while page 1 is unskipped moves to page 1')
  aTree = renderAllSkip()
  assert.equal(findAll(aTree, n => n.props?.className === 'dsh-agchat-qcard-tab')[0].props['data-active'], 'true')
  // Now skip page 1 -> all pages are skipped with 0 answers, so it declines immediately without looping back to page 2.
  findAll(aTree, n => n.type === 'button' && n.children.includes('elicitation.decline'))[0].props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(allSkipResponses)), [{ action: 'decline' }])
})

test('ElicitationCard hides skip on required pages while keeping required validation and optional page skipping', () => {
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
  })
  const states = []
  let cursor = 0
  const hooks = {
    reset() { cursor = 0 },
    useState(init) {
      const idx = cursor++
      if (idx >= states.length) states[idx] = typeof init === 'function' ? init() : init
      return [states[idx], (next) => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
    },
    useEffect() {},
    useRef(init) { return { current: init } },
  }
  const regionStart = SOURCE.indexOf('function initialElicitationValues')
  const regionEnd = SOURCE.indexOf('// #region timeline-pane')
  const { ElicitationCard } = runInNewContext(
    `${SOURCE.slice(regionStart, regionEnd)}\n({ ElicitationCard })`,
    {
      h,
      useState: hooks.useState,
      useEffect: hooks.useEffect,
      useRef: hooks.useRef,
      QuestionIcon: () => h('svg', { 'data-icon': 'question' }),
      CloseIcon: () => h('svg', { 'data-icon': 'close' }),
      CheckIcon: () => h('svg', { 'data-icon': 'check' }),
      SendIcon: () => h('svg', { 'data-icon': 'send' }),
      isComposingKey: () => false,
    },
  )
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const c of node.children || []) findAll(c, pred, out)
    return out
  }
  const el = {
    id: 'el-required-pages',
    title: 'Required setup',
    fields: [
      {
        name: 'theme',
        title: 'Theme',
        description: '',
        kind: 'single_select',
        required: true,
        options: [
          { value: 'light', title: 'Light', description: '' },
          { value: 'dark', title: 'Dark', description: '' },
        ],
      },
      {
        name: 'note',
        title: 'Optional note',
        description: '',
        kind: 'text',
        required: false,
        format: null,
      },
    ],
  }
  const responses = []
  const render = () => {
    hooks.reset()
    return ElicitationCard({ elicitation: el, t, disabled: false, respond: (payload) => responses.push(payload) })
  }
  const skipButtons = tree => findAll(tree, n => n.type === 'button' && n.children.includes('elicitation.decline'))
  const submitButton = tree => findAll(tree, n => n.type === 'button' && n.children.includes('elicitation.submit'))[0]
  const nextButton = tree => findAll(tree, n => n.type === 'button' && n.children.includes('question.next'))[0]

  let tree = render()
  assert.equal(findAll(tree, n => n.props?.className === 'dsh-agchat-qcard-tab').length, 2)
  assert.equal(skipButtons(tree).length, 0, 'required pages must not offer skip')

  // Advancing is allowed, but answering the last page alone cannot enable Submit.
  nextButton(tree).props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => n.props?.className === 'dsh-agchat-qcard-tab')[1].props['data-active'], 'true')
  assert.equal(skipButtons(tree).length, 1, 'optional pages keep skip')
  assert.equal(submitButton(tree).props.disabled, true)
  findAll(tree, n => n.props?.className === 'dsh-agchat-qcard-input')[0].props.onChange({ target: { value: 'note' } })
  tree = render()
  assert.equal(submitButton(tree).props.disabled, true)
  submitButton(tree).props.onClick()
  assert.deepEqual(responses, [])
  findAll(tree, n => n.props?.className === 'dsh-agchat-qcard-tab')[0].props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => n.props?.className === 'dsh-agchat-qcard-tab')[0].props['data-active'], 'true')
  assert.equal(skipButtons(tree).length, 0)

  // Answer the required page, skip the optional page, then submit only the
  // completed answer so skipped optional fields stay omitted.
  findAll(tree, n => n.props?.className === 'dsh-agchat-qcard-option')[0].props.onClick()
  tree = render()
  assert.equal(skipButtons(tree).length, 1)
  skipButtons(tree)[0].props.onClick()
  tree = render()
  submitButton(tree).props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(responses)), [{ action: 'accept', content: { theme: 'light' } }])

  // A field made mandatory through minItems (not `required`) is equally
  // non-skippable because empty input fails validation.
  hooks.reset()
  states.length = 0
  const minItemsResponses = []
  const minItemsTree = ElicitationCard({
    elicitation: {
      id: 'el-min-items',
      title: 'Pick at least one',
      fields: [
        {
          name: 'tags',
          title: 'Tags',
          description: '',
          kind: 'multi_select',
          required: false,
          minItems: 1,
          maxItems: null,
          options: [{ value: 'a', title: 'A', description: '' }],
        },
        {
          name: 'note',
          title: 'Optional note',
          description: '',
          kind: 'text',
          required: false,
          format: null,
        },
      ],
    },
    t,
    disabled: false,
    respond: payload => minItemsResponses.push(payload),
  })
  assert.equal(skipButtons(minItemsTree).length, 0)
})
