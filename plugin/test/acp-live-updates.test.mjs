/**
 * Offline ACP live-update tests: v1 `notice`, `compaction_update` and
 * `compaction_summary_chunk`.
 *
 * These tests speak only to the bundled stand-in agent. They cover the
 * advertised client capability, the bounded live rendering path, the
 * ID-addressed patch semantics, the terminal state a disconnect or process
 * exit must impose, and the rule that neither notice nor compaction text is
 * written to the optional DSH-side history. No real agy process, account,
 * network or deployment is involved.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AntigravityChat,
  isInferredCompactionDrop,
  normalizeCompactionBlock,
  normalizeCompactionSummary,
  normalizeNotice,
  parseCompactCommand,
} from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore, MemoryKvTable } from '../host/history-store.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {() => unknown} [describe] - failure context.
 * @returns {Promise<unknown>} the truthy predicate value.
 */
async function waitFor(predicate, timeoutMs = 10000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Create one isolated fixture root.
 * @param {string} prefix - temp prefix.
 * @returns {string} canonical directory.
 */
function fixtureRoot(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/**
 * Create one connected chat and its isolated fixture.
 * @param {import('node:test').TestContext} t - test context.
 * @param {string} prefix - temp prefix.
 * @param {object | null} [store] - optional history store.
 * @returns {Promise<{chat: AntigravityChat, project: string, trace: string, store: object | null}>} chat facts.
 */
async function connectedChat(t, prefix, store = null) {
  const root = fixtureRoot(prefix)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const state = join(root, 'fixture-state.json')
  const trace = join(root, 'fixture-trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`] },
  })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'project' }], store)
  t.after(() => chat.dispose())
  const connected = await chat.connect(canonical)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  return { chat, project: canonical, trace, store }
}

/**
 * Send one scripted prompt and wait for the turn to settle.
 * @param {AntigravityChat} chat - connected chat.
 * @param {string} text - scripted prompt.
 * @returns {Promise<void>} resolution after the turn is ready again.
 */
async function finishTurn(chat, text) {
  assert.equal(chat.send({ text }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 15000, () => JSON.stringify(chat.getSnapshot().error))
}

/**
 * Read the stand-in's trace of received messages.
 * @param {string} path - trace file.
 * @returns {Array<object>} decoded trace lines.
 */
function traced(path) {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line))
  } catch {
    return []
  }
}

/**
 * Project one compaction row's summary text.
 * @param {object} entry - compaction transcript row.
 * @returns {string} text blocks joined in order.
 */
function summaryText(entry) {
  return (Array.isArray(entry.summary) ? entry.summary : [])
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/**
 * Read one compaction row by agent-owned id.
 * @param {AntigravityChat} chat - connected chat.
 * @param {string} compactionId - agent-owned id.
 * @returns {object | undefined} the row.
 */
function compactionRow(chat, compactionId) {
  return chat.getSnapshot().transcript.find(entry => entry.kind === 'compaction' && entry.compactionId === compactionId)
}

test('initialize advertises the complete notice and compaction session contract', async t => {
  const { trace } = await connectedChat(t, 'dsh-acp-live-init-')
  const initialize = traced(trace).find(line => line.method === 'initialize')
  assert.ok(initialize, 'the client must initialize the stand-in')
  assert.deepEqual(initialize.params.clientCapabilities.session, {
    notices: {},
    compaction: {},
  }, '{} is required for both complete session extension contracts')
  // Advertising these markers must not widen any filesystem or terminal access.
  assert.deepEqual(initialize.params.clientCapabilities.fs, { readTextFile: false, writeTextFile: false })
  assert.equal(initialize.params.clientCapabilities.terminal, false)
})

test('a live notice is bounded, shown in the live view and never stored', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const { chat, project } = await connectedChat(t, 'dsh-acp-live-notice-', store)
  await finishTurn(chat, '/fixture-notices')

  const notices = chat.getSnapshot().transcript.filter(entry => entry.kind === 'acp-notice')
  assert.equal(notices.length, 4)
  assert.deepEqual(notices.map(entry => entry.severity), ['info', 'warning', 'error', 'debug'])
  assert.equal(notices[0].title, 'Scripted live notice')
  assert.equal(notices[0].description, 'A notice is shown once and never stored.')
  assert.equal(notices[1].description, null)
  assert.ok(notices[2].title.length <= 200, `title was ${notices[2].title.length}`)
  assert.ok(notices[2].description.length <= 2000, `description was ${notices[2].description.length}`)
  assert.equal(notices[3].severity, 'debug', 'an agent-defined severity is retained as a hint')

  // The store keeps the conversation, never the notice text.
  const listed = await waitFor(async () => {
    const rows = await store.list(project)
    return rows.conversations[0]
  }, 5000)
  const record = await waitFor(async () => {
    const value = await store.get(listed.id)
    return value !== null && value.messages.some(message => message.role === 'assistant') ? value : null
  }, 5000)
  assert.deepEqual(record.messages.map(message => message.role), ['user', 'assistant'])
  assert.doesNotMatch(JSON.stringify(record), /Scripted live notice|Scripted quota warning|Long notice/)
  assert.match(record.messages[1].text, /Notices were delivered/)

  // The read-only view is rebuilt from stored rows, so no notice reappears.
  const opened = await chat.openHistory(listed.id)
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(chat.getSnapshot().transcript.some(entry => entry.kind === 'acp-notice'), false)
  assert.equal(chat.closeHistory().ok, true)
})

test('malformed notices are ignored instead of inventing a row', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-notice-bad-')
  await finishTurn(chat, '/fixture-notices-bad')
  assert.equal(chat.getSnapshot().transcript.some(entry => entry.kind === 'acp-notice'), false)
  const agent = [...chat.getSnapshot().transcript].reverse().find(entry => entry.kind === 'agent')
  assert.match(agent.text, /Malformed notices were ignored/)
})

test('the live notice count is capped and drops the oldest notice first', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-notice-flood-')
  await finishTurn(chat, '/fixture-notices-flood')
  const notices = chat.getSnapshot().transcript.filter(entry => entry.kind === 'acp-notice')
  assert.equal(notices.length, 20)
  assert.equal(notices[0].title, 'Flood notice 5', 'the oldest five notices fell off')
  assert.equal(notices.at(-1).title, 'Flood notice 24')
})

test('compaction updates and chunks form one row per id at the first-seen position', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const { chat, project } = await connectedChat(t, 'dsh-acp-live-compaction-', store)
  await finishTurn(chat, '/fixture-compaction')

  const transcript = chat.getSnapshot().transcript
  const rows = transcript.filter(entry => entry.kind === 'compaction')
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map(entry => entry.compactionId), ['compact-first', 'compact-main', 'compact-second'])
  assert.equal(new Set(rows.map(entry => entry.compactionId)).size, rows.length, 'a later update patches in place')

  const first = compactionRow(chat, 'compact-first')
  assert.equal(first.status, 'completed')
  assert.equal(summaryText(first), 'Initial summary. Appended chunk.')
  assert.equal(first.closedBy, null)

  const main = compactionRow(chat, 'compact-main')
  assert.equal(main.status, 'completed')
  assert.equal(summaryText(main), 'Replacement summary from compaction_update.',
    'a summary field on a later update replaces the accumulated chunks')
  assert.match(main.meta, /"stage":"replaced"/)

  const second = compactionRow(chat, 'compact-second')
  assert.equal(second.status, 'failed')
  assert.equal(second.error, 'Scripted compaction failure')
  assert.deepEqual(second.summary, [])

  // The first update fixed each row's position; later updates only patched it,
  // so the three rows keep their first-seen order after the prompt.
  const userIndex = transcript.findIndex(entry => entry.kind === 'user')
  const firstIndex = transcript.indexOf(first)
  assert.ok(userIndex < firstIndex, 'compaction stays at its first-seen timeline position')

  // Compactions belong to the agent's live session, not to stored history.
  const listed = await waitFor(async () => {
    const rows = await store.list(project)
    return rows.conversations[0]
  }, 5000)
  const record = await waitFor(async () => {
    const value = await store.get(listed.id)
    return value !== null && value.messages.some(message => message.role === 'assistant') ? value : null
  }, 5000)
  assert.doesNotMatch(JSON.stringify(record), /Replacement summary|Scripted compaction failure|compact-main/)
})

test('compaction patch fields follow omission, null and clear semantics', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-compaction-patch-')
  await finishTurn(chat, '/fixture-compaction-patch')

  const patched = compactionRow(chat, 'compact-patch')
  assert.equal(patched.status, 'completed')
  assert.deepEqual(patched.summary, [], '[] clears the summary')
  assert.equal(patched.error, null, 'error: null clears the stored error')
  assert.equal(patched.meta, null, '_meta: null clears the stored metadata')

  const kept = compactionRow(chat, 'compact-keep')
  assert.equal(kept.status, 'completed')
  assert.equal(summaryText(kept), 'Kept summary.', 'an omitted summary keeps the stored value')
  assert.match(kept.meta, /"stage":"kept"/, 'an omitted _meta keeps the stored value')
})

test('notice and compaction payloads stay within their bounds', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-bounds-')
  await finishTurn(chat, '/fixture-compaction-bounds')

  const row = compactionRow(chat, 'compact-bounds')
  assert.ok(row, 'the bounded compaction exists')
  const summary = Array.isArray(row.summary) ? row.summary : []
  assert.ok(summary.length <= 32, `summary blocks were ${summary.length}`)
  assert.ok(summaryText(row).length <= 32768, `summary text was ${summaryText(row).length}`)
  assert.equal(row.truncated, true)
  assert.ok(summary.some(block => block.type === 'image' && typeof block.data === 'string'))
  assert.ok(summary.some(block => block.type === 'image' && block.omitted === true))
  assert.ok(summary.some(block => block.type === 'audio' && block.omitted === true))
  assert.ok(row.meta.length <= 2049, `meta was ${row.meta.length}`)
})

test('disconnect settles an in-progress compaction as cancelled', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-stall-')
  assert.equal(chat.send({ text: '/fixture-compaction-stall' }).ok, true)
  await waitFor(() => {
    const row = compactionRow(chat, 'compact-stall')
    return row?.status === 'in_progress'
  }, 10000, () => JSON.stringify(chat.getSnapshot().transcript))
  assert.equal(chat.disconnect().ok, true)
  const row = await waitFor(() => {
    const value = compactionRow(chat, 'compact-stall')
    return value?.status === 'cancelled' ? value : null
  }, 5000)
  assert.equal(row.closedBy, 'disconnected')
  assert.equal(chat.getSnapshot().phase, 'idle')
})

test('an observed agent exit settles an in-progress compaction as cancelled', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-crash-')
  assert.equal(chat.send({ text: '/fixture-compaction-crash' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'error', 10000, () => JSON.stringify(chat.getSnapshot().error))
  const row = compactionRow(chat, 'compact-crash')
  assert.ok(row, 'the pre-exit compaction row remains visible')
  assert.equal(row.status, 'cancelled')
  assert.equal(row.closedBy, 'agent-exited')
})

test('normalizers reject malformed fields and bound every retained string', () => {
  assert.equal(normalizeNotice({ severity: 'info' }), null, 'a notice needs a title')
  assert.equal(normalizeNotice({ title: 'No severity' }), null)
  assert.equal(normalizeNotice({ severity: 'info', title: '   ' }), null)
  assert.equal(normalizeNotice({ severity: 7, title: 'Bad severity' }), null)
  assert.equal(normalizeNotice({ severity: 'info', title: 'Bad description', description: 9 }), null)
  const notice = normalizeNotice({ severity: 'warning', title: ` t${'x'.repeat(400)} `, description: `d${'y'.repeat(3000)}` })
  assert.equal(notice.severity, 'warning')
  assert.ok(notice.title.length <= 200)
  assert.ok(notice.description.length <= 2000)

  assert.equal(normalizeCompactionBlock(null), null)
  assert.equal(normalizeCompactionBlock({ type: 'text', text: '  ' }).text, '  ')
  const clipped = normalizeCompactionBlock({ type: 'text', text: 'x'.repeat(20000) })
  assert.equal(clipped.text.length, 8192)
  assert.equal(clipped.truncated, true)
  const largeImage = normalizeCompactionBlock({ type: 'image', mimeType: 'image/png', data: 'z'.repeat(70000) })
  assert.equal(largeImage.omitted, true)
  assert.equal(normalizeCompactionBlock({ type: 'image', mimeType: 'image/png', data: 'z' }).data, 'z')
  assert.equal(normalizeCompactionBlock({ type: 'audio', mimeType: 'audio/wav', data: 'zzz' }).omitted, true)
  assert.equal(normalizeCompactionBlock({ type: 'resource_link', uri: 'https://example.test/a', name: 'a' }).kind, 'link')

  assert.equal(normalizeCompactionSummary('no'), null)
  const bounded = normalizeCompactionSummary([
    { type: 'text', text: 't'.repeat(40000) },
    ...Array.from({ length: 40 }, (_, index) => ({ type: 'text', text: `b${index}` })),
  ])
  assert.equal(bounded.blocks.length, 32)
  assert.ok(bounded.blocks.filter(block => block.type === 'text').map(block => block.text).join('').length <= 32768)
  assert.equal(bounded.truncated, true)
})

test('the client renders notices and compactions from the live snapshot only', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const host = readFileSync(new URL('../host/chat.js', import.meta.url), 'utf8')
  assert.match(source, /function AcpNotice\(props\)/)
  assert.match(source, /function CompactionRow\(props\)/)
  assert.match(source, /entry\.kind === 'acp-notice'/)
  assert.match(source, /entry\.kind === 'compaction'/)
  assert.match(source, /dsh-agchat-acp-notice/)
  assert.match(source, /dsh-agchat-compaction/)
  assert.match(source, /data-severity/)
  assert.match(source, /data-status/)
  assert.match(source, /t\('compaction\.title'\)/)
  assert.match(source, /compaction\.status\./)
  assert.ok(source.includes("'compaction.status.in_progress'"))
  assert.ok(source.includes("'compaction.closed.disconnected'"))
  // The live notice branch must not reach the history-writing helper.
  const noticeStart = host.indexOf('#onNotice(update) {')
  const noticeEnd = host.indexOf('#onCompaction(update) {', noticeStart)
  assert.ok(noticeStart >= 0 && noticeEnd > noticeStart, 'the notice handler must exist')
  assert.doesNotMatch(host.slice(noticeStart, noticeEnd), /#persistNotice|#recordHistory|#persistUser|#persistAssistantTurn/)
})

test('linkifyText turns safe http(s) URLs in notices and errors into clickable links', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = source.indexOf('// #region inline-links')
  const end = source.indexOf('// #endregion inline-links')
  assert.ok(start >= 0 && end > start, 'client.js must expose the inline-links region')
  const createEl = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const inlineLinks = new Function(
    'h',
    `${source.slice(start, end)}; return { safeInlineHref, linkifyText }`,
  )(createEl)

  assert.equal(inlineLinks.linkifyText('plain error without urls'), 'plain error without urls')

  const sentence = 'Account suspended. Appeal at https://support.google.com/accounts/contact/suspended?p=antigravity_appeal&hl=en.'
  const linked = inlineLinks.linkifyText(sentence)
  assert.ok(Array.isArray(linked))
  const anchor = linked.find(node => typeof node === 'object' && node !== null && node.type === 'a')
  assert.ok(anchor, 'renders an anchor element')
  assert.equal(anchor.props.className, 'dsh-agchat-inline-link')
  assert.equal(anchor.props.href, 'https://support.google.com/accounts/contact/suspended?p=antigravity_appeal&hl=en')
  assert.equal(anchor.props.target, '_blank')
  assert.equal(anchor.props.rel, 'noopener noreferrer')
  assert.equal(linked.at(-1), '.', 'trailing sentence punctuation stays outside the link')

  const wiki = inlineLinks.linkifyText('See (https://en.wikipedia.org/wiki/Foo_(bar)) for context.')
  const wikiAnchor = wiki.find(node => typeof node === 'object' && node !== null && node.type === 'a')
  assert.equal(wikiAnchor.props.href, 'https://en.wikipedia.org/wiki/Foo_(bar)')

  const creds = inlineLinks.linkifyText('Do not link https://user:pass@example.com/path or javascript:alert(1)')
  assert.equal(typeof creds, 'string', 'credentials-bearing and non-http(s) URLs stay literal text')

  // Verify the five notice/error render paths pass through linkifyText.
  assert.match(source, /dsh-agchat-acp-notice-title' \}, linkifyText\(entry\.title\)/)
  assert.match(source, /dsh-agchat-acp-notice-body' \}, linkifyText\(entry\.description\)/)
  assert.match(source, /dsh-agchat-compaction-error', role: 'alert' \}, linkifyText\(entry\.error\)/)
  assert.match(source, /dsh-agchat-notice', 'data-level': 'error' \}, linkifyText\(errorText\(t, \{ code: entry\.error/)
  assert.match(source, /dsh-agchat-error-detail' \}, linkifyText\(agentError\.message\)/)
})

test('a mid-turn error keeps its opening explanation and safe appeal URL within the turn-error cap', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-error-link-')
  assert.equal(chat.send({ text: '/fixture-prompt-error-link' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot().error))
  const turn = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
  assert.ok(turn, 'failed agent turn is recorded')
  assert.equal(turn.stopReason, 'error')
  assert.match(turn.error, /^HTTP 403 Forbidden:/)
  assert.ok(turn.error.length > 400, 'opening explanation is not clipped to 400 chars')
  assert.ok(turn.error.includes('Bearer <redacted>'), 'credentials in the error are still redacted')
  assert.ok(
    turn.error.includes('https://support.google.com/accounts/contact/suspended?p=antigravity_appeal&hl=en'),
    'appeal URL with safe query params survives redaction intact',
  )
})

test('parseCompactCommand and isInferredCompactionDrop enforce safe bounds', () => {
  assert.deepEqual(parseCompactCommand('/compact'), { bare: true, hasInstructions: false })
  assert.deepEqual(parseCompactCommand('  /COMPACT  '), { bare: true, hasInstructions: false })
  assert.deepEqual(parseCompactCommand('/compact', true), { bare: false, hasInstructions: false })
  assert.deepEqual(parseCompactCommand('/compact keep key decisions'), { bare: false, hasInstructions: true })
  assert.equal(parseCompactCommand('explain /compact'), null)
  assert.equal(parseCompactCommand('/compactify'), null)

  assert.equal(isInferredCompactionDrop(508000, 36000), true)
  assert.equal(isInferredCompactionDrop(508000, 495000), false, 'small drop does not trigger auto inference')
  assert.equal(isInferredCompactionDrop(25000, 15000), false, 'auto inference requires >= 20k drop')
  assert.equal(isInferredCompactionDrop(25000, 15000, { pendingManual: true }), true, 'pending manual allows smaller real drops')
  assert.equal(isInferredCompactionDrop(10000, 9500, { pendingManual: true }), false)
  assert.equal(isInferredCompactionDrop(0, 0), false)
})

test('silent /compact records duration immediately and fills token drop on the next turn', async t => {
  const store = new ConversationStore(new MemoryKvTable())
  const { chat, project } = await connectedChat(t, 'dsh-acp-live-silent-compact-', store)
  await finishTurn(chat, '/fixture-usage 182400')
  await finishTurn(chat, '/compact')

  let rows = chat.getSnapshot().transcript.filter(entry => entry.kind === 'compaction')
  assert.equal(rows.length, 1, 'silent /compact inserts one inferred compaction card')
  assert.equal(rows[0].inferred, true)
  assert.equal(rows[0].trigger, 'manual')
  assert.equal(rows[0].status, 'completed')
  assert.equal(rows[0].beforeTokens, 182400)
  assert.equal(rows[0].afterTokens, null)
  assert.equal(rows[0].awaitingUsage, true)
  assert.ok(typeof rows[0].durationMs === 'number' && rows[0].durationMs >= 20)

  await finishTurn(chat, '/fixture-usage 31200')
  rows = chat.getSnapshot().transcript.filter(entry => entry.kind === 'compaction')
  assert.equal(rows.length, 1, 'the next turn updates the pending card in place without duplicating it')
  assert.equal(rows[0].beforeTokens, 182400)
  assert.equal(rows[0].afterTokens, 31200)
  assert.equal(rows[0].awaitingUsage, false)

  const listed = await waitFor(async () => {
    const listedRows = await store.list(project)
    return listedRows.conversations[0]
  }, 5000)
  const record = await waitFor(async () => {
    const value = await store.get(listed.id)
    return value !== null && value.messages.some(message => message.role === 'assistant') ? value : null
  }, 5000)
  assert.doesNotMatch(JSON.stringify(record), /inferred-compaction|beforeTokens|afterTokens/)
})

test('usage drop infers automatic compaction, ignores noise and model switches, and yields to protocol compaction_update', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-live-auto-compact-')
  await finishTurn(chat, '/fixture-usage 508000')
  await finishTurn(chat, '/fixture-usage 495000')
  assert.equal(
    chat.getSnapshot().transcript.filter(entry => entry.kind === 'compaction').length,
    0,
    'minor usage fluctuation must not create an inferred compaction card',
  )

  await finishTurn(chat, '/fixture-usage 36000')
  let rows = chat.getSnapshot().transcript.filter(entry => entry.kind === 'compaction')
  assert.equal(rows.length, 1, 'steep drop creates one auto-compaction card')
  assert.equal(rows[0].inferred, true)
  assert.equal(rows[0].trigger, 'auto')
  assert.equal(rows[0].beforeTokens, 495000)
  assert.equal(rows[0].afterTokens, 36000)
  assert.equal(rows[0].durationMs, null)

  // Protocol `compaction_update` takes precedence and prevents duplicate inferred cards.
  await finishTurn(chat, '/fixture-usage 508000')
  await finishTurn(chat, '/fixture-compaction-protocol-drop')
  rows = chat.getSnapshot().transcript.filter(entry => entry.kind === 'compaction')
  assert.equal(rows.length, 2, 'protocol compaction must not trigger an extra inferred row for the same drop')
  assert.equal(rows[1].compactionId, 'compact-proto-drop')
  assert.equal(rows[1].inferred, undefined)

  // Switching models resets the baseline so a lower reading on the new model is not misread as compaction.
  await finishTurn(chat, '/fixture-usage 508000')
  const modelOption = chat.getSnapshot().options.find(option => option.kind === 'model')
  const otherModel = modelOption?.choices.find(choice => choice.value !== modelOption.currentValue)
  assert.ok(modelOption && otherModel, 'fixture exposes an alternate model choice')
  const switched = await chat.setOption(modelOption.id, otherModel.value)
  assert.equal(switched.ok, true)
  await finishTurn(chat, '/fixture-usage 36000')
  rows = chat.getSnapshot().transcript.filter(entry => entry.kind === 'compaction')
  assert.equal(rows.length, 2, 'usage change across a model switch must not infer compaction')
})

test('client formats compaction metrics with compact numbers, duration and exact tooltip', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const fmtStart = source.indexOf('function formatTokens(value) {')
  const fmtEnd = source.indexOf('function roundedCacheUnits(', fmtStart)
  const regionStart = source.indexOf('// #region compaction-metrics')
  const regionEnd = source.indexOf('// #endregion compaction-metrics')
  assert.ok(fmtStart >= 0 && fmtEnd > fmtStart)
  assert.ok(regionStart >= 0 && regionEnd > regionStart)
  const { formatCompactionMetrics } = new Function(
    `${source.slice(fmtStart, fmtEnd)}\n${source.slice(regionStart, regionEnd)}; return { formatCompactionMetrics }`,
  )()
  const zh = {
    'compaction.metrics.range': '上下文 {before} → {after}',
    'compaction.metrics.before': '压缩前 {before}',
    'compaction.metrics.after': '当前上下文 {after}',
    'compaction.metrics.duration': '耗时 {duration}',
    'compaction.metrics.awaiting': '下次发消息后更新',
    'compaction.metrics.exactRange': '{before} → {after} tokens',
  }
  const t = (key, vars = {}) => String(zh[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''))

  const pending = formatCompactionMetrics({ beforeTokens: 182400, afterTokens: null, durationMs: 48000, awaitingUsage: true }, t)
  assert.equal(pending.text, '压缩前 182.4k · 耗时 48s · 下次发消息后更新')
  assert.equal(pending.title, null)

  const settled = formatCompactionMetrics({ beforeTokens: 182400, afterTokens: 31200, durationMs: 48000, awaitingUsage: false }, t)
  assert.equal(settled.text, '上下文 182.4k → 31.2k · 耗时 48s')
  assert.equal(settled.title, '182,400 → 31,200 tokens')

  const auto = formatCompactionMetrics({ beforeTokens: 508000, afterTokens: 36000, durationMs: null, awaitingUsage: false }, t)
  assert.equal(auto.text, '上下文 508k → 36k')
  assert.equal(auto.title, '508,000 → 36,000 tokens')

  assert.match(source, /dsh-agchat-compaction-metrics/)
  assert.ok(source.includes("'compaction.inferred.manual'"))
  assert.ok(source.includes("'compaction.inferred.auto'"))
})
