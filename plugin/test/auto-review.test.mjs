import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AntigravityChat,
  normalizeAutoReview,
  normalizePermissionToolCall,
} from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore, MemoryKvTable } from '../host/history-store.js'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

async function waitFor(predicate, timeoutMs = 10000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('normalizeAutoReview extracts bounded fields, redacts secrets and drops unknown keys', () => {
  assert.equal(normalizeAutoReview(null), null)
  assert.equal(normalizeAutoReview({ antigravity: {} }), null)
  assert.equal(normalizeAutoReview({ antigravity: { autoReview: { mode: 'auto' } } }), null)

  const normalized = normalizeAutoReview({
    unrelated: 'drop-me',
    antigravity: {
      other: 'drop-me-too',
      autoReview: {
        decision: 'escalated\nline',
        mode: 'accept-edits',
        extra: 'ignore',
        trigger: {
          type: 'force_ask_hook',
          detail: 'Hook asked because Bearer Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z failed\non /workspace/.env',
          secret: 'never-leak',
        },
      },
    },
  })

  assert.equal(normalized.decision, 'escalated line')
  assert.equal(normalized.mode, 'accept-edits')
  assert.equal(normalized.trigger.type, 'force_ask_hook')
  assert.ok(normalized.trigger.detail.includes('Bearer <redacted>'))
  assert.ok(normalized.trigger.detail.includes('/workspace/.env'))
  assert.equal(normalized.trigger.detail.includes('Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z'), false)
  assert.equal(JSON.stringify(normalized).includes('drop-me'), false)
  assert.equal(JSON.stringify(normalized).includes('never-leak'), false)

  const longDetail = normalizeAutoReview({
    antigravity: {
      autoReview: {
        decision: 'escalated',
        mode: 'auto',
        trigger: { type: 'default_grant', detail: 'protected rule '.repeat(40) },
      },
    },
  })
  assert.equal(longDetail.trigger.detail.length, 200)
  assert.equal(longDetail.trigger.detail.endsWith('…'), true)
})

test('normalizePermissionToolCall prioritizes outer request _meta, toolCall._meta, then recorded tool', () => {
  const fromOuter = normalizePermissionToolCall(
    {
      toolCallId: 't1',
      _meta: { antigravity: { autoReview: { decision: 'escalated', mode: 'auto', trigger: { type: 'default_fallback' } } } },
    },
    {
      toolCallId: 't1',
      autoReview: { decision: 'approved', mode: 'auto' },
    },
    {
      antigravity: { autoReview: { decision: 'escalated', mode: 'accept-edits', trigger: { type: 'cross_project_isolation', detail: '/tmp/out' } } },
    },
  )
  assert.deepEqual(fromOuter.autoReview, {
    decision: 'escalated',
    mode: 'accept-edits',
    trigger: { type: 'cross_project_isolation', detail: '/tmp/out' },
  })

  const fromToolMeta = normalizePermissionToolCall(
    {
      toolCallId: 't2',
      _meta: { antigravity: { autoReview: { decision: 'escalated', mode: 'auto', trigger: { type: 'secure_mode' } } } },
    },
    { toolCallId: 't2', autoReview: { decision: 'approved', mode: 'auto' } },
  )
  assert.deepEqual(fromToolMeta.autoReview, {
    decision: 'escalated',
    mode: 'auto',
    trigger: { type: 'secure_mode' },
  })

  const fromRecord = normalizePermissionToolCall(
    { toolCallId: 't3' },
    { toolCallId: 't3', autoReview: { decision: 'escalated', mode: 'auto', trigger: { type: 'effective_grant' } } },
  )
  assert.deepEqual(fromRecord.autoReview, {
    decision: 'escalated',
    mode: 'auto',
    trigger: { type: 'effective_grant' },
  })

  const absent = normalizePermissionToolCall({ toolCallId: 't4' })
  assert.equal('autoReview' in absent, false)
})

test('offline agent with --auto-review advertises capability, preserves tool/permission metadata and writes history cleanly', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-autoreview-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const state = join(root, 'fixture-state.json')
  const store = new ConversationStore(new MemoryKvTable())

  const withoutFlag = new AntigravityChat(
    normalizeConfig({ mode: 'offline', offline: { args: [`--state=${state}`] } }),
    () => [{ path: canonical, title: 'project' }],
  )
  t.after(() => withoutFlag.dispose())
  assert.equal((await withoutFlag.connect(canonical)).ok, true)
  assert.equal(withoutFlag.getSnapshot().agentCapabilities?.autoReview, false)
  withoutFlag.disconnect()
  assert.equal(withoutFlag.getSnapshot().agentCapabilities, null)

  const chat = new AntigravityChat(
    normalizeConfig({ mode: 'offline', offline: { args: [`--state=${state}`, '--auto-review'] } }),
    () => [{ path: canonical, title: 'project' }],
    store,
  )
  t.after(() => chat.dispose())
  assert.equal((await chat.connect(canonical)).ok, true)
  assert.equal(chat.getSnapshot().agentCapabilities?.autoReview, true)

  assert.equal(chat.send({ text: '/fixture-auto-review' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null, 10000, () => JSON.stringify(chat.getSnapshot()))

  const waiting = chat.getSnapshot()
  assert.deepEqual(waiting.permission.toolCall.autoReview, {
    decision: 'escalated',
    mode: 'auto',
    trigger: {
      type: 'cross_project_isolation',
      detail: '/outside/workspace/config.json',
    },
  })

  const turnWhileWaiting = waiting.transcript.find(entry => entry.kind === 'agent')
  const approvedTool = turnWhileWaiting.tools.find(tool => tool.title === 'Read workspace file')
  assert.equal(approvedTool.status, 'completed')
  assert.deepEqual(approvedTool.autoReview, {
    decision: 'approved',
    mode: 'auto',
  })

  assert.equal(chat.choosePermission('allow-once', waiting.permission.id).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 10000, () => JSON.stringify(chat.getSnapshot().error))

  const settled = chat.getSnapshot()
  const finishedTurn = settled.transcript.find(entry => entry.kind === 'agent')
  assert.deepEqual(finishedTurn.approvals[0].toolCall.autoReview, {
    decision: 'escalated',
    mode: 'auto',
    trigger: {
      type: 'cross_project_isolation',
      detail: '/outside/workspace/config.json',
    },
  })

  chat.disconnect()
  assert.equal(chat.getSnapshot().agentCapabilities, null)

  // Stored history remains valid under strict schema even when live tools carried autoReview.
  const listed = await waitFor(async () => {
    const rows = await store.list(canonical)
    return rows.conversations[0] ?? null
  }, 5000)
  const record = await waitFor(async () => {
    const value = await store.get(listed.id)
    return value !== null && value.messages.some(message => message.role === 'assistant') ? value : null
  }, 5000)
  const assistant = record.messages.find(message => message.role === 'assistant')
  assert.ok(assistant, 'assistant turn was persisted')
  assert.equal(assistant.tools.length, 2)
  assert.equal('autoReview' in assistant.tools[0], false)
  assert.equal('autoReview' in assistant.tools[1], false)
})

test('client auto-review formatter and renderers handle all documented triggers in EN and ZH', () => {
  const start = CLIENT_SOURCE.indexOf('// #region auto-review')
  const end = CLIENT_SOURCE.indexOf('// #endregion auto-review')
  assert.ok(start >= 0 && end > start, 'client.js must expose the auto-review region')
  const createEl = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const autoReview = new Function(
    'h',
    `${CLIENT_SOURCE.slice(start, end)}; return { AUTO_REVIEW_TRIGGERS, formatAutoReview, renderAutoReview }`,
  )(createEl)

  for (const key of [
    'autoReview.approved',
    'autoReview.approvedMode',
    'autoReview.escalated',
    'autoReview.escalatedMode',
    'autoReview.trigger.effective_grant',
    'autoReview.trigger.default_grant',
    'autoReview.trigger.cross_project_isolation',
    'autoReview.trigger.secure_mode',
    'autoReview.trigger.default_fallback',
    'autoReview.trigger.force_ask_hook',
  ]) {
    assert.equal(CLIENT_SOURCE.split(`'${key}':`).length - 1, 2, `both EN and ZH must define ${key}`)
  }

  const t = (key, params = {}) => `${key}:${JSON.stringify(params)}`
  const approvedNode = autoReview.renderAutoReview({ decision: 'approved', mode: 'accept-edits' }, t)
  assert.equal(approvedNode.props.className, 'dsh-agchat-autoreview')
  assert.equal(approvedNode.props['data-decision'], 'approved')
  assert.match(approvedNode.children[0].children[0], /autoReview\.approvedMode/)

  const escalatedNode = autoReview.renderAutoReview({
    decision: 'escalated',
    mode: 'auto',
    trigger: { type: 'cross_project_isolation', detail: '/outside/file' },
  }, t)
  assert.equal(escalatedNode.props['data-decision'], 'escalated')
  assert.match(escalatedNode.children[1].children[0], /autoReview\.trigger\.cross_project_isolation/)
  assert.equal(escalatedNode.children[2].type, 'code')
  assert.equal(escalatedNode.children[2].children[0], '/outside/file')

  const unknownNode = autoReview.renderAutoReview({
    decision: 'custom_verdict',
    mode: 'custom_mode',
    trigger: { type: 'future_trigger' },
  }, t)
  assert.equal(unknownNode.props['data-decision'], 'neutral')
  assert.equal(unknownNode.children[0].children[0], 'custom_verdict (custom_mode)')
  assert.equal(unknownNode.children[1].children[0], 'future_trigger')

  assert.equal(autoReview.renderAutoReview(null, t), null)
  assert.match(CLIENT_SOURCE, /renderAutoReview\(tool\.autoReview, t\)/)
})
