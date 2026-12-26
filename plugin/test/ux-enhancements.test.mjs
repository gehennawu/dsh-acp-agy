import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore, MemoryKvTable } from '../host/history-store.js'
import { MultiChat } from '../host/multi-chat.js'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function extractRegion(name) {
  const start = SOURCE.indexOf(`// #region ${name}`)
  const end = SOURCE.indexOf(`// #endregion ${name}`)
  assert.ok(start >= 0 && end > start, `client.js must expose region ${name}`)
  return SOURCE.slice(start, end)
}

function memoryStorage() {
  const map = new Map()
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  }
}

async function waitFor(predicate, timeoutMs = 10000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function fixtureChat(t, extraArgs = [], history = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-ux-')))
  const work = realpathSync(mkdtempSync(join(root, 'work-')))
  const state = join(root, 'fixture-state.json')
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, ...extraArgs] },
    sessionWorkingDirectory: work,
  })
  const chat = new AntigravityChat(config, () => [{ path: work, title: 'UX workspace' }], history)
  t.after(() => { chat.dispose() })
  return { chat, work, config }
}

test('renameSession is strictly capability-gated, adopts server title, and syncs history', async t => {
  // Without --session-title, sessionCapabilities.title is false and renameSession refuses.
  const plain = fixtureChat(t)
  assert.equal((await plain.chat.connect(plain.work)).ok, true)
  assert.equal(plain.chat.getSnapshot().sessionCapabilities?.title, false)
  const unsupported = await plain.chat.renameSession('New name')
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.error.code, 'rename-unsupported')

  // With --session-title, renameSession sends session/set_title and persists the updated title.
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const capable = fixtureChat(t, ['--session-title'], store)
  assert.equal((await capable.chat.connect(capable.work)).ok, true)
  assert.equal(capable.chat.getSnapshot().sessionCapabilities?.title, true)
  assert.equal(capable.chat.send({ text: '/fixture-fork-context' }).ok, true)
  await waitFor(() => capable.chat.getSnapshot().phase === 'ready')

  const blank = await capable.chat.renameSession('   ')
  assert.equal(blank.ok, false)
  assert.equal(blank.error.code, 'rename-invalid')

  const renamed = await capable.chat.renameSession('  Architecture Review  ')
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(capable.chat.getSnapshot().sessionTitle, 'Architecture Review')

  const listed = await store.list(capable.work)
  assert.equal(listed.conversations[0]?.title, 'Architecture Review')

  // Agent -32602 rejection maps to rename-invalid without mutating the title.
  const rejected = fixtureChat(t, ['--session-title', '--reject-title'])
  assert.equal((await rejected.chat.connect(rejected.work)).ok, true)
  const fail = await rejected.chat.renameSession('Will fail')
  assert.equal(fail.ok, false)
  assert.equal(fail.error.code, 'rename-invalid')

  // MultiChat delegates renameSession and clearUsage cleanly.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-multi-ux-')))
  const work = realpathSync(mkdtempSync(join(root, 'work-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  let cleared = 0
  const cfg = normalizeConfig({
    mode: 'offline',
    offline: { args: ['--session-title'] },
    sessionWorkingDirectory: work,
  })
  const multi = new MultiChat(cfg, () => [{ path: work, title: 'Multi' }], null, null, {
    quota: {
      async get() { return { ok: true, value: { groups: [], fetchedAt: '2026-01-01T00:00:00Z', stale: false } } },
      clear() { cleared += 1 },
      async dispose() {},
    },
  })
  t.after(() => { multi.dispose() })
  assert.equal((await multi.connect(work)).ok, true)
  assert.equal((await multi.renameSession('Multi Renamed')).ok, true)
  assert.equal(multi.getSnapshot().sessionTitle, 'Multi Renamed')
  assert.equal(multi.clearUsage().ok, true)
  assert.equal(cleared, 1)
})

test('cancelled turns persist stopReason to DSH history and restore it in offline history preview', async t => {
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const { chat, work } = fixtureChat(t, [], store)
  assert.equal((await chat.connect(work)).ok, true)
  assert.equal(chat.send({ text: '/fixture-paced-stream stop-test' }).ok, true)
  await waitFor(() => {
    const agent = chat.getSnapshot().transcript.findLast(entry => entry.kind === 'agent')
    return typeof agent?.text === 'string' && agent.text.includes('stop-test-chunk-01')
  })
  assert.equal(chat.cancel().ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  const listed = await store.list(work)
  assert.equal(listed.conversations.length, 1)
  const record = await store.get(listed.conversations[0].id)
  const assistant = record.messages.find(msg => msg.role === 'assistant')
  assert.equal(assistant?.stopReason, 'cancelled')

  assert.equal(chat.disconnect().ok, true)
  const opened = await chat.openHistory(record.id)
  assert.equal(opened.ok, true)
  const previewAgent = chat.getSnapshot().transcript.find(entry => entry.kind === 'agent')
  assert.equal(previewAgent?.stopReason, 'cancelled')
})

test('Orca mid-turn behavior, sound alert preferences, and slot-tagged browser notifications round-trip', () => {
  const api = runInNewContext(
    `${extractRegion('browser-notify')}\n${extractRegion('client-preferences')}\n({ readMidTurnBehavior, writeMidTurnBehavior, readSoundPreference, writeSoundPreference, nextNotificationEvent, createClientPreferencesStore })`,
    {},
  )
  const storage = memoryStorage()
  assert.equal(api.readMidTurnBehavior(storage), 'queue')
  assert.equal(api.writeMidTurnBehavior(storage, 'steer'), 'steer')
  assert.equal(api.readMidTurnBehavior(storage), 'steer')
  assert.equal(api.writeMidTurnBehavior(storage, 'invalid'), 'queue')
  assert.equal(api.readMidTurnBehavior(storage), 'queue')

  assert.equal(api.readSoundPreference(storage), false)
  assert.equal(api.writeSoundPreference(storage, true), true)
  assert.equal(api.readSoundPreference(storage), true)
  assert.equal(api.writeSoundPreference(storage, false), false)

  const store = api.createClientPreferencesStore(() => storage)
  assert.equal(store.getSnapshot().midTurnBehavior, 'queue')
  assert.equal(store.getSnapshot().soundEnabled, false)
  store.setMidTurnBehavior('steer')
  store.setSoundEnabled(true)
  assert.equal(store.getSnapshot().midTurnBehavior, 'steer')
  assert.equal(store.getSnapshot().soundEnabled, true)

  const t = key => key
  const waiting = api.nextNotificationEvent(
    { working: true, permissionKey: null, elicitationKey: null, finishedEntryId: null },
    {
      connected: true,
      viewing: false,
      working: true,
      activeSlot: 'slot-1',
      permission: { id: 'p1', toolCall: { toolCallId: 't1', title: 'Write file' } },
      elicitation: null,
      lastEntry: null,
      hidden: false,
      liveSessions: [
        { slot: 'slot-1', sessionId: 's1', directory: '/w', phase: 'working', pendingPermission: true },
        { slot: 'slot-2', sessionId: 's2', directory: '/w2', title: 'Bg Task', phase: 'working', pendingPermission: false },
      ],
    },
    t,
  )
  assert.equal(waiting.event?.kind, 'waiting')
  assert.equal(waiting.event?.slot, 'slot-1')

  const bgDone = api.nextNotificationEvent(
    waiting.state,
    {
      connected: true,
      viewing: false,
      working: true,
      activeSlot: 'slot-1',
      permission: { id: 'p1', toolCall: { toolCallId: 't1', title: 'Write file' } },
      elicitation: null,
      lastEntry: null,
      hidden: false,
      liveSessions: [
        { slot: 'slot-1', sessionId: 's1', directory: '/w', phase: 'working', pendingPermission: true },
        { slot: 'slot-2', sessionId: 's2', directory: '/w2', title: 'Bg Task', phase: 'ready', pendingPermission: false },
      ],
    },
    t,
  )
  assert.equal(bgDone.event?.kind, 'done')
  assert.equal(bgDone.event?.slot, 'slot-2')
})

test('ux-helpers manage snippets, recently closed sessions, diff review formatting, Markdown export, and Mermaid parsing', () => {
  const api = runInNewContext(
    `const historyPinStore = null; const formatEntryTime = () => ({ text: '10:00' });\n${extractRegion('ux-helpers')}\n({ readPromptSnippets, writePromptSnippets, readRecentlyClosed, recordRecentlyClosed, removeRecentlyClosed, formatDiffReviewPrompt, formatTranscriptAsMarkdown, parseMermaidDiagram })`,
    {},
  )
  const storage = memoryStorage()

  const plain = value => JSON.parse(JSON.stringify(value))
  // Prompt snippets round-trip and sanitize invalid entries.
  assert.deepEqual(plain(api.readPromptSnippets(storage)), [])
  const saved = api.writePromptSnippets([
    { id: 's1', title: 'Review PR', body: 'Check edge cases and tests.' },
    { id: 's1', title: 'Duplicate', body: 'Ignored' },
    { id: 's2', title: '   ', body: 'No title' },
  ], storage)
  assert.equal(saved.length, 1)
  assert.deepEqual(plain(api.readPromptSnippets(storage)), [{ id: 's1', title: 'Review PR', body: 'Check edge cases and tests.' }])

  // Recently closed sessions record, deduplicate, and remove.
  api.recordRecentlyClosed({ sessionId: 'sess-1', directory: '/w/a', title: 'First' }, storage)
  api.recordRecentlyClosed({ sessionId: 'sess-2', directory: '/w/b', title: 'Second' }, storage)
  api.recordRecentlyClosed({ sessionId: 'sess-1', directory: '/w/a', title: 'First Updated' }, storage)
  const closed = plain(api.readRecentlyClosed(storage))
  assert.deepEqual(closed.map(item => item.sessionId), ['sess-1', 'sess-2'])
  assert.equal(closed[0].title, 'First Updated')
  assert.deepEqual(plain(api.removeRecentlyClosed('sess-1', storage)).map(item => item.sessionId), ['sess-2'])

  // Diff review prompt groups annotations by file with line ranges and snippets.
  const reviewPrompt = api.formatDiffReviewPrompt([
    { path: 'src/a.js', startLine: 10, endLine: 12, side: 'new', snippet: 'const x = 1\nconst y = 2', comment: 'Extract helper' },
    { path: 'src/a.js', startLine: 4, endLine: 4, side: 'old', snippet: 'oldCall()', comment: 'Keep compatibility' },
  ])
  assert.match(reviewPrompt, /### `src\/a\.js`/)
  assert.match(reviewPrompt, /\*\*L10-12\*\*: Extract helper/)
  assert.match(reviewPrompt, /\*\*L4 \(removed\)\*\*: Keep compatibility/)
  assert.match(reviewPrompt, /const x = 1/)

  // Markdown export includes title, workspace, user/assistant turns, tools, and abnormal stopReason.
  const exported = api.formatTranscriptAsMarkdown({
    title: 'Design Session',
    directory: '/workspace/demo',
    transcript: [
      { kind: 'user', at: 1000, text: 'Explain the diff', attachments: [{ name: 'shot.png' }] },
      { kind: 'agent', at: 2000, text: 'Here is the summary.', tools: [{ title: 'Read file' }], stopReason: 'cancelled' },
    ],
  })
  assert.match(exported, /^# Design Session/)
  assert.match(exported, /> Workspace: `\/workspace\/demo`/)
  assert.match(exported, /Attachments: shot\.png/)
  assert.match(exported, /Tools \(1\): Read file/)
  assert.match(exported, /\[Stopped: cancelled\]/)

  // Mermaid parser handles flowchart, sequenceDiagram, stateDiagram, pie, and fails safely on unsupported input.
  const flow = api.parseMermaidDiagram('flowchart LR\n  A[Client] -->|RPC| B(Host)\n  B -.-> C{Agent}')
  assert.equal(flow?.kind, 'flowchart')
  assert.equal(flow.dir, 'LR')
  assert.equal(flow.nodes.length, 3)
  assert.equal(flow.edges.length, 2)
  assert.equal(flow.edges[0].label, 'RPC')
  assert.equal(flow.edges[1].style, 'dashed')

  const seq = api.parseMermaidDiagram('sequenceDiagram\n  participant U as User\n  participant A as Agent\n  U->>A: prompt\n  A-->>U: reply')
  assert.equal(seq?.kind, 'sequence')
  assert.equal(seq.actors.length, 2)
  assert.equal(seq.messages.length, 2)
  assert.equal(seq.messages[1].dashed, true)

  const state = api.parseMermaidDiagram('stateDiagram-v2\n  [*] --> Idle\n  Idle --> Working : send\n  Working --> [*]')
  assert.equal(state?.kind, 'flowchart')
  assert.equal(state.edges.length, 3)

  const pie = api.parseMermaidDiagram('pie title Languages\n  "JS" : 70\n  "CSS" : 30')
  assert.equal(pie?.kind, 'pie')
  assert.equal(pie.title, 'Languages')
  assert.equal(pie.slices.length, 2)

  assert.equal(api.parseMermaidDiagram('gantt\n  title Unsupported'), null)
  assert.equal(api.parseMermaidDiagram('flowchart TD'), null)
})
