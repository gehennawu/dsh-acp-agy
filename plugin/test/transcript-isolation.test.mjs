import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Unit and contract tests for long-conversation streaming render isolation:
 * snapshot structural sharing (`reconcileSnapshot`), `TranscriptEntry` memo
 * comparator (`areTranscriptEntryPropsEqual`), and TimelinePane tab scroll reset.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function extractRegion(name) {
  const start = SOURCE.indexOf(`// #region ${name}`)
  const end = SOURCE.indexOf(`// #endregion ${name}`)
  assert.ok(start >= 0 && end > start, `client.js must expose the ${name} region`)
  return SOURCE.slice(start, end)
}

const RECONCILE_REGION = extractRegion('snapshot-reconcile')
const MEMO_REGION = extractRegion('transcript-memo')
const DIFF_REGION = extractRegion('diff-lines')

const helpers = runInNewContext(
  `${RECONCILE_REGION}\n${MEMO_REGION}\n({ jsonValueEqual, reconcileListById, reconcileTranscriptEntry, reconcileSnapshot, areTranscriptEntryPropsEqual, createTranscriptEntryActions })`,
)

const diffHelpers = runInNewContext(
  `${DIFF_REGION}\n({ getToolLineDiff })`,
)

test('reconcileSnapshot returns the exact previous snapshot when a poll has no changes', () => {
  const prev = {
    phase: 'ready',
    sessionId: 'sess-1',
    transcript: [
      { id: 'u-1', kind: 'user', text: 'hi' },
      { id: 'a-1', kind: 'agent', text: 'hello', streaming: false, tools: [] },
    ],
    permission: null,
  }
  const next = JSON.parse(JSON.stringify(prev))
  assert.equal(helpers.reconcileSnapshot(prev, next), prev)
})

test('reconcileSnapshot preserves earlier entries and completed tool references during streaming', () => {
  const doneDiff = { path: 'a.js', oldText: 'one\ntwo', newText: 'one\nTHREE', truncated: false }
  const prev = {
    phase: 'working',
    sessionId: 'sess-1',
    transcript: [
      { id: 'u-1', kind: 'user', text: 'first turn' },
      { id: 'a-1', kind: 'agent', text: 'done reply', streaming: false, tools: [{ toolCallId: 't-old', status: 'completed', title: 'Read' }] },
      { id: 'u-2', kind: 'user', text: 'second turn' },
      {
        id: 'a-2',
        kind: 'agent',
        text: 'stream chunk 1',
        streaming: true,
        tools: [
          { toolCallId: 't-1', status: 'completed', title: 'Edit a.js', diffs: [doneDiff] },
          { toolCallId: 't-2', status: 'in_progress', title: 'Run tests' },
        ],
        plans: [{ planId: 'p1', entries: [{ content: 'step 1', status: 'in_progress' }] }],
      },
    ],
    permission: { id: 'perm-1', turnId: 'a-2', toolCall: { toolCallId: 't-2', title: 'Run tests' } },
  }

  // Prime the WeakMap diff cache on the previous completed tool diff object.
  const cachedDiff = diffHelpers.getToolLineDiff(prev.transcript[3].tools[0].diffs[0])
  assert.ok(cachedDiff !== null)

  // Simulate a freshly JSON-parsed `/state` response where only the active
  // streaming entry's text and second tool changed.
  const next = JSON.parse(JSON.stringify(prev))
  next.transcript[3].text = 'stream chunk 1 + chunk 2'
  next.transcript[3].tools[1].status = 'completed'

  const reconciled = helpers.reconcileSnapshot(prev, next)
  assert.notEqual(reconciled, prev)
  assert.equal(reconciled.transcript[0], prev.transcript[0], 'earlier user entry keeps exact reference')
  assert.equal(reconciled.transcript[1], prev.transcript[1], 'earlier agent entry keeps exact reference')
  assert.equal(reconciled.transcript[2], prev.transcript[2], 'latest user entry keeps exact reference')
  assert.notEqual(reconciled.transcript[3], prev.transcript[3], 'streaming agent entry updates')
  assert.equal(reconciled.transcript[3].tools[0], prev.transcript[3].tools[0], 'completed tool inside active turn keeps exact reference')
  assert.equal(
    diffHelpers.getToolLineDiff(reconciled.transcript[3].tools[0].diffs[0]),
    cachedDiff,
    'TOOL_LINE_DIFFS WeakMap stays warm across streaming polls',
  )
  assert.notEqual(reconciled.transcript[3].tools[1], prev.transcript[3].tools[1], 'updated tool replaces its reference')
  assert.equal(reconciled.transcript[3].plans, prev.transcript[3].plans, 'unchanged plans array stays shared')
  assert.equal(reconciled.permission, prev.permission, 'unchanged permission payload stays shared')
})

test('areTranscriptEntryPropsEqual isolates earlier turns from unrelated re-renders while updating on real changes', () => {
  const entry = { id: 'a-1', kind: 'agent', text: 'completed answer', streaming: false }
  const forkableEntry = { id: 'a-2', kind: 'agent', text: 'branchable', streaming: false, forkMessageId: 'msg-2' }
  const t = key => key
  const markdown = () => []
  const baseProps = {
    entry,
    anchorId: undefined,
    latest: false,
    t,
    markdown,
    isUsageReply: false,
    suspendedNotice: false,
    suppressError: false,
    elapsed: null,
    waiting: false,
    approvalTool: null,
    verificationHandoff: false,
    sentImages: null,
    questionOptions: null,
    forkDisabled: false,
    handoffDisabled: false,
    questionDisabled: false,
    onForkMessage: () => {},
    onHandoff: () => {},
    onReuse: () => {},
    onResend: () => {},
    onAnswerQuestion: () => {},
    onDismissQuestion: () => {},
    onOpenRuntime: () => {},
    onOpenTimelineActivity: () => {},
    onRevealActivity: () => {},
    onPreviewAttachment: () => {},
    onPreviewImage: () => {},
  }

  // Stable callback identities and irrelevant disabled flips must not
  // re-render a completed earlier entry.
  assert.equal(
    helpers.areTranscriptEntryPropsEqual(baseProps, {
      ...baseProps,
      forkDisabled: true,
      handoffDisabled: true,
      questionDisabled: true,
    }),
    true,
  )

  // Callback identity is compared too: a fresh inline handler fails closed
  // instead of stranding a memoized entry with a stale closure.
  for (const prop of [
    'onForkMessage', 'onHandoff', 'onReuse', 'onResend', 'onAnswerQuestion',
    'onDismissQuestion', 'onOpenRuntime', 'onOpenTimelineActivity', 'onRevealActivity',
    'onPreviewAttachment', 'onPreviewImage',
  ]) {
    assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, [prop]: () => {} }), false,
      `${prop} must trigger a re-render when its identity changes`)
  }

  // Real changes must trigger re-render.
  assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, entry: { ...entry } }), false)
  assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, elapsed: 1200 }), false)
  assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, latest: true }), false)
  assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, onResend: null }), false)
  assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, onPreviewImage: null }), false)
  assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, sentImages: { name: 'a.png', src: 'data:image/png;base64,AA==' } }), false)
  assert.equal(helpers.areTranscriptEntryPropsEqual(baseProps, { ...baseProps, markdown: () => [] }), false)

  // Conditional disabled flags matter when their corresponding UI is active.
  const forkProps = { ...baseProps, entry: forkableEntry, forkDisabled: false }
  assert.equal(helpers.areTranscriptEntryPropsEqual(forkProps, { ...forkProps, forkDisabled: true }), false)

  const verifyProps = { ...baseProps, verificationHandoff: true, handoffDisabled: false }
  assert.equal(helpers.areTranscriptEntryPropsEqual(verifyProps, { ...verifyProps, handoffDisabled: true }), false)

  const qOptions = { questionId: 'q1', questions: [{ id: 'q1', options: [{ label: 'Yes' }] }] }
  const qProps = { ...baseProps, questionOptions: qOptions, questionDisabled: false }
  assert.equal(
    helpers.areTranscriptEntryPropsEqual(qProps, { ...qProps, questionOptions: JSON.parse(JSON.stringify(qOptions)) }),
    true,
    'structurally identical question options avoid re-rendering on composer keystrokes',
  )
  assert.equal(helpers.areTranscriptEntryPropsEqual(qProps, { ...qProps, questionDisabled: true }), false)
})

test('transcript action facades stay stable while dispatching to the latest handlers', () => {
  const actions = helpers.createTranscriptEntryActions()
  const names = ['forkMessage', 'handoff', 'dismissQuestion', 'previewAttachment', 'previewImage', 'revealActivity']
  const stable = names.map(name => actions[name])
  const seen = []
  actions.update(Object.fromEntries(names.map(name => [name, (...args) => seen.push([name, 'old', ...args])])))
  actions.forkMessage('message-1')
  actions.previewImage({ mimeType: 'image/png', data: 'old' }, 0, [])
  actions.update(Object.fromEntries(names.map(name => [name, (...args) => seen.push([name, 'new', ...args])])))
  actions.forkMessage('message-2')
  actions.previewImage({ mimeType: 'image/png', data: 'new' }, 1, [])
  actions.update({})
  assert.doesNotThrow(() => actions.dismissQuestion('entry-1'))

  assert.deepEqual(seen, [
    ['forkMessage', 'old', 'message-1'],
    ['previewImage', 'old', { mimeType: 'image/png', data: 'old' }, 0, []],
    ['forkMessage', 'new', 'message-2'],
    ['previewImage', 'new', { mimeType: 'image/png', data: 'new' }, 1, []],
  ])
  assert.deepEqual(names.map(name => actions[name]), stable, 'entry callbacks keep identity across handler updates')
})

test('ChatPage wires React.memo, reconciled setSnapshot, and TimelinePane tab scroll reset', () => {
  assert.match(SOURCE, /TranscriptEntry = typeof React\.memo === 'function'\s*\n\s*\? React\.memo\(TranscriptEntry, areTranscriptEntryPropsEqual\)/)
  assert.match(SOURCE, /const setSnapshot = useCallback\(\(next\) => \{[\s\S]*?setSnapshotRaw\(prev => reconcileSnapshot\(prev, next\)\)\s*\}, \[\]\)/)
  assert.match(SOURCE, /h\('div', \{\s*key: activeTab,\s*className: 'dsh-agchat-timeline-scroll',[\s\S]*?role: 'tabpanel',?\s*\}/)
  assert.match(SOURCE, /transcriptEntryActionsRef\.current = createTranscriptEntryActions\(\)/)
  assert.match(SOURCE, /useLayoutEffect\(\(\) => \{\s*transcriptEntryActions\.update\(\{[\s\S]*?revealActivity: revealTranscriptNode/)
  for (const [prop, method] of [
    ['onRevealActivity', 'revealActivity'],
    ['onForkMessage', 'forkMessage'],
    ['onHandoff', 'handoff'],
    ['onDismissQuestion', 'dismissQuestion'],
    ['onPreviewAttachment', 'previewAttachment'],
    ['onPreviewImage', 'previewImage'],
  ]) {
    assert.match(SOURCE, new RegExp(`${prop}:[^\\n]*transcriptEntryActions\\.${method}`),
      `${prop} must use the stable entry action facade`)
  }
  assert.match(SOURCE, /const renderedTranscript = useMemo\(\(\) => \{/)
  assert.match(SOURCE, /const renderedPlanDock = useMemo\(\(\) => \{/)
  assert.match(SOURCE, /const renderedTimelinePane = useMemo\(\(\) => \{/)
  assert.match(SOURCE, /const renderedTurnNav = useMemo\(\(\) => \(/)
  assert.match(SOURCE, /const textareaMetricsRef = useRef\(\{ height: 0, length: 0, newlines: 0, context: '' \}\)/)
  assert.doesNotMatch(SOURCE, /area\.style\.height = 'auto'/, 'avoid forced layout collapse on every keystroke')
})

test('reconcileSnapshot short-circuits on rev mismatch and preserves unchanged top-level metadata references', () => {
  const prev = {
    rev: 1,
    phase: 'working',
    liveSessions: [{ slot: 'a', sessionId: 's1', phase: 'working' }],
    options: [{ id: 'model', currentValue: 'm1' }],
    projects: [{ path: '/p', name: 'p' }],
    subagents: { items: [], messages: [] },
    transcript: [{ id: 'u1', kind: 'user', text: 'hi' }, { id: 'a1', kind: 'agent', text: 'hel', streaming: true }],
  }
  const next = {
    rev: 2,
    phase: 'working',
    liveSessions: [{ slot: 'a', sessionId: 's1', phase: 'working' }],
    options: [{ id: 'model', currentValue: 'm1' }],
    projects: [{ path: '/p', name: 'p' }],
    subagents: { items: [], messages: [] },
    transcript: [{ id: 'u1', kind: 'user', text: 'hi' }, { id: 'a1', kind: 'agent', text: 'hello', streaming: true }],
  }
  const reconciled = helpers.reconcileSnapshot(prev, next)
  assert.notEqual(reconciled, prev)
  assert.equal(reconciled.transcript[0], prev.transcript[0])
  assert.equal(reconciled.liveSessions, prev.liveSessions)
  assert.equal(reconciled.options, prev.options)
  assert.equal(reconciled.projects, prev.projects)
  assert.equal(reconciled.subagents, prev.subagents)
})
