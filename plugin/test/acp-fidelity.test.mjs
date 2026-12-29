/**
 * Offline ACP display-fidelity tests.
 *
 * These tests talk only to the bundled stand-in agent. They cover the
 * protocol-to-view path (plans, diffs, resources, titles, bounded live view),
 * the optional DSH-side history copy (v2 fidelity fields, v1 compatibility,
 * per-conversation budgets, no approvals and no ACP replay) and the client's
 * display contract. No real agy process, account, network or deployment is
 * involved.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat, normalizePlanUpdate, normalizeToolDiffs } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import {
  ConversationStore,
  HISTORY_COMPATIBLE_VERSIONS,
  HISTORY_DOMAIN_VERSION,
  MAX_HISTORY_CONVERSATION_EXTRA_CHARS,
  MAX_HISTORY_EXTRA_CHARS,
  MemoryKvTable,
  conversationSchema,
} from '../host/history-store.js'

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

/** One isolated fixture root. @param {string} prefix - temp prefix. @returns {string} canonical directory. */
function fixtureRoot(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/**
 * Build an offline config with isolated fixture state and trace files.
 * @param {string} root - fixture root.
 * @returns {{config: object, state: string, trace: string}} fixture facts.
 */
function offlineFixture(root, extraArgs = []) {
  const state = join(root, 'fixture-state.json')
  const trace = join(root, 'fixture-trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`, ...extraArgs] },
  })
  return { config, state, trace }
}

/**
 * Read the stand-in's trace of received messages.
 * @param {string} path - trace file.
 * @returns {Array<object>} decoded trace lines.
 */
function traced(path) {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
  } catch {
    return []
  }
}

/**
 * Create one connected chat and its isolated fixture.
 * @param {import('node:test').TestContext} t - test context.
 * @param {string} prefix - temp prefix.
 * @param {object | null} [store] - optional history store.
 * @returns {Promise<{chat: AntigravityChat, config: object, project: string, trace: string, store: object | null}>} chat facts.
 */
async function connectedChat(t, prefix, store = null, extraArgs = []) {
  const root = fixtureRoot(prefix)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const fixture = offlineFixture(root, extraArgs)
  const chat = new AntigravityChat(fixture.config, () => [{ path: canonical, title: 'project' }], store)
  t.after(() => chat.dispose())
  const connected = await chat.connect(canonical)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  return { chat, config: fixture.config, project: canonical, trace: fixture.trace, store }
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
 * Find the newest agent transcript entry.
 * @param {AntigravityChat} chat - connected chat.
 * @returns {object} newest agent entry.
 */
function lastAgent(chat) {
  return [...chat.getSnapshot().transcript].reverse().find(entry => entry.kind === 'agent')
}

/**
 * Sum one field's characters across tool rows.
 * @param {Array<object>} tools - tool rows.
 * @param {'detail'|'diffs'} field - field to measure.
 * @returns {number} serialized character count.
 */
function toolFieldChars(tools, field) {
  let total = 0
  for (const tool of tools) {
    if (field === 'detail') total += typeof tool.detail === 'string' ? tool.detail.length : 0
    else if (Array.isArray(tool.diffs) && tool.diffs.length > 0) total += JSON.stringify(tool.diffs).length
  }
  return total
}

test('a title arriving before the session/new response is adopted for that session', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-early-title-', null, ['--title-on-new=Title before session response'])
  assert.equal(chat.getSnapshot().sessionTitle, 'Title before session response')
  assert.equal(chat.getSnapshot().phase, 'ready')
})

test('plan_update operations replace by id, remove by id, and the client advertises plan', async t => {
  const { chat, trace } = await connectedChat(t, 'dsh-acp-plan-')
  await finishTurn(chat, '/fixture-plan-ops')
  const turn = lastAgent(chat)
  assert.equal(Array.isArray(turn.plans), true)
  assert.equal(turn.plans.length, 1, 'the Markdown plan was removed and the item plan was replaced')
  assert.equal(turn.plans[0].planId, 'plan-a')
  assert.equal(turn.plans[0].entries.length, 1)
  assert.equal(turn.plans[0].entries[0].content, 'First plan step (updated)')
  assert.equal(turn.plans[0].entries[0].priority, 'high')
  assert.equal(turn.plans[0].entries[0].status, 'in_progress')
  assert.ok(Number.isSafeInteger(turn.plans[0].startedAt) && Number.isSafeInteger(turn.plans[0].updatedAt))
  assert.ok(Number.isSafeInteger(turn.plans[0].entries[0].startedAt) && Number.isSafeInteger(turn.plans[0].entries[0].updatedAt))
  const initialize = traced(trace).find(line => line.method === 'initialize')
  assert.deepEqual(initialize.params.clientCapabilities.plan, {}, 'ACP v1 PlanCapabilities are advertised')

  // The baseline `plan` update still normalizes even when the agent chooses it.
  const legacy = normalizePlanUpdate({
    sessionUpdate: 'plan',
    entries: [{ content: 'Legacy item', priority: 'low', status: 'pending' }],
  })
  assert.deepEqual(legacy, {
    planId: 'plan',
    type: 'items',
    entries: [{ content: 'Legacy item', priority: 'low', status: 'pending' }],
  })
  assert.equal(normalizePlanUpdate({ sessionUpdate: 'plan', entries: 'no' }), null)
  assert.equal(normalizePlanUpdate({ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: '', content: 'x' } }), null)
})

test('one fidelity turn reaches the live view, the stored history and the read-only view without an ACP replay', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const { chat, project, trace } = await connectedChat(t, 'dsh-acp-fidelity-', store)
  await finishTurn(chat, '/fixture-fidelity')

  const snapshot = chat.getSnapshot()
  assert.equal(snapshot.sessionTitle, 'Scripted fidelity title')
  const turn = lastAgent(chat)
  assert.match(turn.text, /Fidelity turn streamed this reply/)
  assert.match(turn.thought, /Scripted reasoning/)
  assert.equal(turn.plans.length, 1)
  assert.equal(turn.plans[0].planId, 'plan-main')
  assert.equal(turn.plans[0].entries.length, 2)
  assert.equal(turn.tools.length, 1)
  assert.equal(turn.tools[0].kind, 'edit')
  assert.equal(turn.tools[0].diffs.length, 1)
  assert.equal(turn.tools[0].diffs[0].path, '/offline/example.txt')
  assert.match(turn.tools[0].diffs[0].newText, /second line/)
  assert.match(turn.tools[0].detail, /Editing the scripted file/)
  const elapsedMs = turn.tools[0].updatedAt - turn.tools[0].startedAt
  assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0)
  assert.deepEqual(turn.resources.map(resource => resource.kind), ['link', 'embedded'])
  assert.deepEqual(turn.resources.map(resource => resource.priority), [0.75, 0])
  assert.equal(turn.resources[0].uri, 'https://example.test/report.txt')
  assert.equal(turn.resources[0].description, 'A scripted report the agent linked but never read.')
  assert.equal(turn.resources[0].lastModified, '2026-01-02T03:04:05.000Z')
  assert.equal(turn.resources[1].description, null)
  assert.equal(turn.resources[1].lastModified, '2026-01-03T04:05:06.000Z')
  assert.match(turn.resources[1].preview, /Embedded resource body/)

  // Wait for the queued history writes, then inspect the stored row.
  const row = await waitFor(async () => {
    const listed = await store.list(project)
    return listed.conversations[0]
  }, 5000)
  const record = await waitUntilRecord(store, row.id)
  assert.equal(record.title, 'Scripted fidelity title')
  assert.deepEqual(record.messages.map(message => message.role), ['user', 'assistant'])
  const assistant = record.messages[1]
  assert.match(assistant.thought, /Scripted reasoning/)
  assert.equal(assistant.tools[0].diffs[0].newText, 'after line\nsecond line\n')
  assert.equal(assistant.tools[0].elapsedMs, elapsedMs)
  assert.equal(assistant.plans[0].planId, 'plan-main')
  assert.equal(assistant.resources.length, 2)
  assert.equal(assistant.resources[0].description, 'A scripted report the agent linked but never read.')
  assert.equal(assistant.resources[0].lastModified, '2026-01-02T03:04:05.000Z')
  assert.equal('approvals' in assistant, false, 'approval receipts are never stored')
  assert.doesNotMatch(JSON.stringify(assistant), /allow-once|permission/i)

  // Opening the stored view contacts no agent and replays nothing.
  writeFileSync(trace, '')
  const opened = await chat.openHistory(row.id)
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const viewed = chat.getSnapshot()
  const viewedTurn = viewed.transcript.find(entry => entry.kind === 'agent')
  assert.match(viewedTurn.thought, /Scripted reasoning/)
  assert.equal(viewedTurn.tools[0].diffs[0].path, '/offline/example.txt')
  assert.equal(viewedTurn.tools[0].elapsedMs, elapsedMs)
  assert.deepEqual(viewedTurn.resources.map(resource => resource.priority), [0.75, 0])
  assert.equal(viewedTurn.plans[0].entries[1].status, 'in_progress')
  assert.equal(viewedTurn.resources[1].kind, 'embedded')
  assert.equal(viewedTurn.resources[0].description, 'A scripted report the agent linked but never read.')
  assert.equal(viewedTurn.resources[0].lastModified, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(traced(trace), [], 'opening stored history must not start or contact an agent')
  assert.equal(chat.closeHistory().ok, true)
})

test('the snapshot keeps the agent option description and group headings', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-options-')
  const options = chat.getSnapshot().options
  const model = options.find(option => option.kind === 'model')
  assert.equal(model.description, 'The scripted model used by the offline stand-in.')
  assert.deepEqual(model.choices.map(choice => [choice.value, choice.group]), [
    ['Fixture A', 'Scripted models'],
    ['Fixture B', 'Scripted models'],
  ])
  const effort = options.find(option => option.kind === 'thought_level')
  assert.equal(effort.description, 'The scripted reasoning effort for the current model.')
  assert.equal(effort.choices[0].group, 'Scripted levels')
  assert.equal(options.find(option => option.kind === 'mode').description, 'The scripted permission mode.')
  assert.deepEqual(options.map(option => option.kind), ['model', 'thought_level', 'mode'], 'only the three supported kinds are projected')
})

test('output reported only on a completed tool update becomes the tool detail', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-tool-output-')
  await finishTurn(chat, '/fixture-tool-output')
  const turn = lastAgent(chat)
  assert.equal(turn.tools.length, 1)
  assert.equal(turn.tools[0].status, 'completed')
  assert.equal(turn.tools[0].detail, 'result line one\nresult line two')
  assert.deepEqual(turn.tools[0].diffs, [])
})

/**
 * Wait until the store has the full record with an assistant row.
 * @param {ConversationStore} store - history store.
 * @param {string} id - conversation id.
 * @returns {Promise<object>} stored record.
 */
async function waitUntilRecord(store, id) {
  return waitFor(async () => {
    const record = await store.get(id)
    if (record !== null && record.messages.some(message => message.role === 'assistant')) return record
    return null
  }, 5000)
}

test('an agent title-only turn updates the stored title without inventing an assistant row', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const { chat, project } = await connectedChat(t, 'dsh-acp-title-', store)
  await finishTurn(chat, '/fixture-title')
  assert.equal(chat.getSnapshot().sessionTitle, 'Renamed by the agent')
  const row = await waitFor(async () => {
    const listed = await store.list(project)
    return listed.conversations[0]
  }, 5000)
  const record = await store.get(row.id)
  assert.equal(record.title, 'Renamed by the agent')
  assert.deepEqual(record.messages.map(message => message.role), ['user'], 'a title-only turn stores no empty assistant row')
})

test('live presentation preserves event order without duplicating text or splitting on a tool update', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-order-')
  await finishTurn(chat, '/fixture-message-order')
  const turn = lastAgent(chat)
  assert.equal(turn.text, 'Before tool. After tool. Still here. Last message.')
  assert.deepEqual(turn.presentation.map(item => item.kind === 'text' ? turn.text.slice(item.start, item.end) : item.kind), [
    'Before tool. ', 'tool', 'After tool. Still here. ', 'resource', 'Last message.',
  ])
  assert.equal(turn.resources[0].presentationIndex, turn.presentation[3].index)
  assert.equal(turn.tools[0].status, 'completed')
})

test('the live view bounds tool rows, diffs, details, plans and resources per turn', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-bounds-')
  await finishTurn(chat, '/fixture-bounds')
  const turn = lastAgent(chat)
  assert.equal(turn.tools.length <= 100, true, `tools were ${turn.tools.length}`)
  assert.equal(toolFieldChars(turn.tools, 'diffs') <= 131072, true)
  assert.equal(turn.tools.some(tool => tool.diffsTruncated === true), true,
    'a tool whose diffs the turn budget dropped must say the preview is incomplete')
  assert.equal(toolFieldChars(turn.tools, 'detail') <= 65536, true)
  assert.equal(turn.resources.length <= 16, true)
  assert.equal(JSON.stringify(turn.plans).length <= 32768, true)
  assert.equal(turn.plans.length <= 8, true)
  // The newest rows are the ones that survive; the oldest are dropped first.
  assert.equal(turn.tools.at(-1).toolCallId, 'offline-bulk-109')
  assert.equal(turn.resources.at(-1).name, 'bulk-19.txt')
})

test('a permission carrying only a tool id shows the recorded tool diff structurally', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const { chat } = await connectedChat(t, 'dsh-acp-permission-', store)
  assert.equal(chat.send({ text: '/fixture-mixed-permission' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null, 10000)
  const permission = chat.getSnapshot().permission
  assert.equal(permission.toolCall.title, 'Mixed edit check', 'title falls back to the recorded tool')
  assert.equal(permission.toolCall.diffs.length, 1)
  const diff = permission.toolCall.diffs[0]
  assert.equal(diff.path, '/offline/mixed.txt')
  assert.equal(diff.oldText.startsWith('old-'), true)
  assert.equal(diff.oldText.length, 2001, 'the recorded 6000-character side is clipped with an ellipsis')
  assert.equal(diff.newText, 'NEW-MARKER after the long original')
  assert.equal(diff.truncated, true)
  assert.equal(permission.toolCall.diffsTruncated, false, 'clipping one side is not an omitted diff')
  assert.doesNotMatch(permission.toolCall.detail, /NEW-MARKER|old-/,
    'the same diff must not be rendered again as plain text')
  assert.equal(chat.choosePermission('allow-once').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const turn = lastAgent(chat)
  assert.equal(turn.tools[0].status, 'completed')
})

test('history schema accepts version-1 rows and caps version-2 fidelity fields', () => {
  const at = '2026-01-01T00:00:00.000Z'
  const v1 = {
    id: 'v1', project: '/p', nativeSessionId: 'n', title: 'old', createdAt: at, updatedAt: at,
    messages: [{ role: 'assistant', text: 'text only', at }],
    summary: { messageCount: 1 },
  }
  assert.equal(conversationSchema.safeParse(v1).success, true)
  const v2 = {
    ...v1,
    messages: [{
      role: 'assistant',
      text: 'reply',
      at,
      thought: 'thinking',
      tools: [{
        toolCallId: 't1',
        title: 'edit',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: '/p/a.txt', line: 1 }],
        detail: 'done',
        diffs: [{ path: '/p/a.txt', oldText: 'a', newText: 'b', truncated: false }],
      }],
      plans: [{ planId: 'p1', type: 'items', entries: [{ content: 'step', priority: 'high', status: 'pending' }] }],
      resources: [{
        kind: 'link', name: 'a.txt', title: null, uri: 'file:///p/a.txt', mimeType: 'text/plain',
        size: 1, preview: '', truncated: false,
      }],
    }],
    summary: { messageCount: 1 },
  }
  assert.equal(conversationSchema.safeParse(v2).success, true)
  const overlongDiff = structuredClone(v2)
  overlongDiff.messages[0].tools[0].diffs[0].newText = 'x'.repeat(5000)
  assert.equal(conversationSchema.safeParse(overlongDiff).success, false)
  const unknown = structuredClone(v2)
  unknown.messages[0].approvals = []
  assert.equal(conversationSchema.safeParse(unknown).success, false, 'approvals are not a stored field')
})

test('a conversation degrades the oldest extras to text instead of dropping messages', async () => {
  const table = new MemoryKvTable()
  let tick = 0
  const store = new ConversationStore({ table, now: () => 1_700_000_000_000 + tick++ })
  await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'start' })
  for (let index = 0; index < 30; index += 1) {
    await store.appendAssistant({
      project: '/p',
      nativeSessionId: 'n',
      text: `reply-${index}`,
      thought: `thought-${index}-${'x'.repeat(10000)}`,
      tools: [{
        toolCallId: `tool-${index}`,
        title: `tool ${index}`,
        kind: 'read',
        status: 'completed',
        detail: 'detail',
      }],
    })
  }
  const id = (await store.list('/p')).conversations[0].id
  const record = await store.get(id)
  assert.equal(record.messages.length, 31, 'every message is retained')
  assert.equal(record.summary.messageCount, 31)
  let extras = 0
  for (const message of record.messages) {
    extras += JSON.stringify({
      thought: message.thought,
      tools: message.tools,
      plans: message.plans,
      resources: message.resources,
    }).length
  }
  assert.equal(extras <= MAX_HISTORY_CONVERSATION_EXTRA_CHARS, true, `extras were ${extras}`)
  assert.equal(record.messages[0].role, 'user')
  assert.equal(record.messages[1].thought, undefined, 'the oldest assistant row degraded first')
  assert.equal(record.messages.at(-1).thought.startsWith('thought-29-'), true, 'the newest row keeps its extras')
  assert.equal(record.messages.every(message => typeof message.text === 'string'), true)
})

test('a real JSON single unit saved as version 1 opens under version 2 and rewrites safely', async t => {
  const load = await loadJsonBackend()
  if (load === null) {
    t.skip('@deepseek-ai/dsh-storage-json is not installed beside DSH')
    return
  }
  const root = fixtureRoot('dsh-acp-json-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const at = '2026-01-01T00:00:00.000Z'
  const saved = {
    unit: { name: 'antigravity_chat', version: 1 },
    global: null,
    tables: {
      conversations: {
        'conv-v1': {
          id: 'conv-v1',
          project: '/workspace/v1',
          nativeSessionId: 'native-v1',
          title: 'Version one',
          createdAt: at,
          updatedAt: at,
          messages: [{ role: 'user', text: 'from v1', at }],
          summary: { messageCount: 1 },
        },
      },
    },
  }
  writeFileSync(join(root, 'antigravity_chat.json'), JSON.stringify(saved))

  const backend = new load.JsonStorageBackend(root)
  t.after(() => backend.close())
  const unit = await backend.kv.open({
    name: 'antigravity_chat',
    version: HISTORY_DOMAIN_VERSION,
    compatibleVersions: HISTORY_COMPATIBLE_VERSIONS,
    tables: ['conversations'],
    hasGlobal: false,
    layout: 'single',
  })
  const state = await unit.loadAll()
  assert.deepEqual(state.tables.conversations['conv-v1'], saved.tables.conversations['conv-v1'])
  assert.equal(JSON.parse(readFileSync(join(root, 'antigravity_chat.json'), 'utf8')).unit.version, 1, 'a read does not restamp')

  const table = {
    get: key => state.tables.conversations[key],
    entries: () => Object.entries(state.tables.conversations),
    put: async (key, value) => {
      await unit.putRecord('conversations', key, value)
      state.tables.conversations[key] = value
    },
    delete: async key => {
      await unit.deleteRecord('conversations', key)
      const existed = key in state.tables.conversations
      delete state.tables.conversations[key]
      return existed
    },
  }
  const store = new ConversationStore({ table })
  const record = await store.get('conv-v1')
  assert.equal(record.title, 'Version one')
  await store.updateTitle({ project: '/workspace/v1', nativeSessionId: 'native-v1', title: 'Version two title' })
  await store.appendAssistant({
    project: '/workspace/v1',
    nativeSessionId: 'native-v1',
    text: 'new reply',
    thought: 'new thinking',
  })
  await unit.close()

  const reopened = JSON.parse(readFileSync(join(root, 'antigravity_chat.json'), 'utf8'))
  assert.equal(reopened.unit.version, HISTORY_DOMAIN_VERSION)
  const record2 = reopened.tables.conversations['conv-v1']
  assert.equal(record2.title, 'Version two title')
  assert.deepEqual(record2.messages[0], { role: 'user', text: 'from v1', at }, 'the version-1 row keeps its shape')
  assert.equal(record2.messages[1].thought, 'new thinking')
  assert.equal(conversationSchema.safeParse(record2).success, true)
})

/**
 * Load the real JSON backend from the running DSH installation when present.
 * @returns {Promise<{JsonStorageBackend: Function} | null>} backend module or null.
 */
async function loadJsonBackend() {
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install !== 'string' || install === '') return null
  const path = join(install, 'node_modules', '@deepseek-ai', 'dsh-storage-json', 'lib', 'index.js')
  try {
    const module = await import(path)
    return typeof module.JsonStorageBackend === 'function' ? module : null
  } catch {
    return null
  }
}

test('the client renders plans, diffs, long-detail folds, resources and titles without links', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end))
  const plan = section('    function PlanList(', '    function ToolDetail(')
  assert.match(plan, /dsh-agchat-plan/)
  assert.match(plan, /dsh-agchat-plan-chevron/)
  assert.match(plan, /t\('plan\.summary'/)
  assert.match(plan, /plan\.status/)
  assert.match(plan, /plan\?\.type === 'markdown'/)
  const detail = section('    function ToolDetail(', '    function ToolDiff(')
  assert.match(detail, /dsh-agchat-tool-detail-fold/)
  assert.match(detail, /t\('tools\.detail\.more'/)
  assert.match(detail, /scrollRegionAttributes\('dsh-agchat-tool-detail'/)
  const diff = section('    function ToolDiff(', '    function ToolCallList(')
  assert.match(diff, /dsh-agchat-diff-old/)
  assert.match(diff, /dsh-agchat-diff-new/)
  assert.match(diff, /scrollRegionAttributes\('dsh-agchat-diff-old'/)
  const list = section('    function ToolCallList(', '    function PermissionCard(')
  assert.match(list, /h\(PlanList, \{ plans, t, initiallyOpen: plans\.length === 1, streaming, now: streaming \? Date\.now\(\) : undefined \}\)/)
  assert.match(list, /h\(ToolDiff, \{/)
  const entry = section('    function ResourceCard(', '    function TranscriptEntry(')
  assert.match(entry, /dsh-agchat-resource-uri/)
  assert.doesNotMatch(entry, /href:/, 'agent resource URIs are never clickable links')
  const transcript = section('    function TranscriptEntry(', '    function ChatPage(')
  assert.match(transcript, /h\(ResourceCard, \{/)
  assert.match(transcript, /tools, plans, thought/)
  assert.match(source, /snapshot\.sessionTitle/)
  assert.match(source, /tabIndex = 0/)
  assert.match(source, /dsh-agchat-plan-chevron/)
  assert.match(source, /dsh-agchat-tool-detail-fold\[open\] \.dsh-agchat-tool-detail \{ max-height:none/)
  assert.match(source, /dsh-agchat-activity-plan/)
  assert.match(source, /'session\.title': '\{title\}'/)
})

test('diff normalization keeps two independent capped sides and rejects truncated URIs', async () => {
  const diffs = normalizeToolDiffs([{
    type: 'diff',
    path: '/p/long.txt',
    oldText: 'o'.repeat(10000),
    newText: 'n'.repeat(10000),
  }])
  assert.equal(diffs.length, 1)
  assert.equal(diffs[0].oldText.length, 8192)
  assert.equal(diffs[0].newText.length, 8192)
  assert.equal(diffs[0].truncated, true)
  const { normalizeMessageResource } = await import('../host/chat.js')
  assert.equal(normalizeMessageResource({
    type: 'resource_link',
    uri: `https://example.test/${'x'.repeat(3000)}`,
    name: 'too-long',
  }), null, 'over-long URIs are dropped, never truncated into a clickable link')
})

test('resource cards keep bounded descriptions and valid annotations only', async () => {
  const { normalizeMessageResource } = await import('../host/chat.js')
  const linked = normalizeMessageResource({
    type: 'resource_link',
    uri: 'https://example.test/report.txt',
    name: 'report.txt',
    description: '  line one\nline two  ',
    annotations: { lastModified: '2026-02-03T04:05:06+02:00' },
  })
  assert.deepEqual(linked, {
    kind: 'link',
    name: 'report.txt',
    title: null,
    uri: 'https://example.test/report.txt',
    mimeType: null,
    size: null,
    description: 'line one line two',
    lastModified: '2026-02-03T02:05:06.000Z',
    preview: '',
    truncated: false,
  })

  const bounded = normalizeMessageResource({
    type: 'resource_link',
    uri: 'file:///offline/long.txt',
    name: 'long.txt',
    description: 'd'.repeat(500),
    annotations: { lastModified: 'not-a-date', priority: 1.01 },
  })
  assert.equal(bounded.description.length, 300)
  assert.equal(bounded.lastModified, null)
  assert.equal(bounded.priority, undefined)
  assert.equal(normalizeMessageResource({
    type: 'resource_link',
    uri: 'file:///offline/number.txt',
    name: 'number.txt',
    annotations: { lastModified: '1' },
  }).lastModified, null)

  const old = normalizeMessageResource({
    type: 'resource',
    resource: { uri: 'file:///offline/notes.md', text: 'Embedded body.' },
  })
  assert.equal(old.description, null)
  assert.equal(old.lastModified, null)

  const embedded = normalizeMessageResource({
    type: 'resource',
    annotations: { lastModified: '2026-03-04T05:06:07.000Z' },
    resource: { uri: 'file:///offline/notes.md', text: 'Embedded body.' },
  })
  assert.equal(embedded.lastModified, '2026-03-04T05:06:07.000Z')
})
