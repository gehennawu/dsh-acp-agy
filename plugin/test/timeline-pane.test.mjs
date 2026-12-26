import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { applyPlanUpdate, normalizeToolCallPlan } from '../host/chat.js'
import { ConversationStore, MemoryKvTable, conversationSchema } from '../host/history-store.js'

/**
 * Contract and behavior tests for plan transition timing, history persistence,
 * upgraded red-box PlanDock split trigger, and the two-tab right TimelinePane.
 *
 * Every check runs offline against extracted client regions and in-memory host
 * stores without starting `agy`.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const planRegionStart = SOURCE.indexOf('// #region plan-dock')
const planRegionEnd = SOURCE.indexOf('// #endregion plan-dock')
assert.ok(planRegionStart >= 0 && planRegionEnd > planRegionStart, 'client.js must expose the plan-dock region')
const PLAN_REGION = SOURCE.slice(planRegionStart, planRegionEnd)

const timelineRegionStart = SOURCE.indexOf('// #region timeline-pane')
const timelineRegionEnd = SOURCE.indexOf('// #endregion timeline-pane')
assert.ok(timelineRegionStart >= 0 && timelineRegionEnd > timelineRegionStart, 'client.js must expose the timeline-pane region')
const TIMELINE_REGION = SOURCE.slice(timelineRegionStart, timelineRegionEnd)

function createHarness() {
  const h = (type, props, ...children) => ({
    type,
    props: props === null || props === undefined ? {} : props,
    children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
  })
  const React = { Fragment: 'Fragment' }
  const CloseIcon = () => h('svg', { 'data-icon': 'close' })
  const scrollRegionAttributes = (className, label) => ({ className, 'aria-label': label })
  const TOOL_KIND_MARKS = new Map([['execute', '⌘'], ['edit', '✎'], ['read', '☰']])
  const TOOL_STATUS_LABELS = new Map([
    ['completed', 'completed'],
    ['in_progress', 'running'],
    ['failed', 'failed'],
  ])
  const toolStatusTone = (status) => {
    const lower = typeof status === 'string' ? status.trim().toLowerCase() : ''
    if (lower === 'completed') return 'done'
    if (lower === 'in_progress' || lower === 'running') return 'running'
    if (lower === 'failed' || lower === 'error') return 'error'
    return 'neutral'
  }
  const countToolFailures = (tools) => tools.filter(tool => toolStatusTone(tool?.status) === 'error').length
  const formatToolDuration = (tool, running = false) => {
    if (running) return null
    const ms = Number.isFinite(tool?.elapsedMs)
      ? tool.elapsedMs
      : (Number.isFinite(tool?.startedAt) && Number.isFinite(tool?.updatedAt) ? tool.updatedAt - tool.startedAt : null)
    return ms === null || ms < 0 ? null : `${ms} ms`
  }
  const isComposingKey = () => false
  return runInNewContext(
    `${PLAN_REGION}\n${TIMELINE_REGION}\n({ formatPlanDuration, planElapsedMs, stepElapsedMs, planProgressOf, planEntries, PlanDock, collectTimelinePlans, collectTimelineTools, collectTimelineChanges, TimelinePane })`,
    {
      h,
      React,
      CloseIcon,
      scrollRegionAttributes,
      TOOL_KIND_MARKS,
      TOOL_STATUS_LABELS,
      toolStatusTone,
      countToolFailures,
      formatToolDuration,
      isComposingKey,
    },
  )
}

function byClass(node, className) {
  if (node === null || typeof node !== 'object') return null
  if (node.props?.className === className) return node
  for (const child of node.children ?? []) {
    const found = byClass(child, className)
    if (found !== null) return found
  }
  return null
}

function allByClass(node, className, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (node.props?.className === className) out.push(node)
  for (const child of node.children ?? []) allByClass(child, className, out)
  return out
}

const translate = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)

test('applyPlanUpdate records local transition timing without fabricating skipped start times', () => {
  const plans = []
  applyPlanUpdate(plans, {
    planId: 'p1',
    type: 'items',
    entries: [
      { content: 'Inspect layout', priority: 'high', status: 'in_progress' },
      { content: 'Write tests', priority: 'medium', status: 'pending' },
    ],
  }, 1000)

  assert.equal(plans[0].startedAt, 1000)
  assert.equal(plans[0].updatedAt, 1000)
  assert.equal(plans[0].completedAt, undefined)
  assert.equal(plans[0].entries[0].startedAt, 1000)
  assert.equal(plans[0].entries[1].startedAt, undefined)

  // Step 1 completes after 4s, step 2 jumps straight from pending -> completed (no fabricated elapsedMs).
  applyPlanUpdate(plans, {
    planId: 'p1',
    type: 'items',
    entries: [
      { content: 'Inspect layout', priority: 'high', status: 'completed' },
      { content: 'Write tests', priority: 'medium', status: 'completed' },
    ],
  }, 5000)

  assert.equal(plans[0].startedAt, 1000)
  assert.equal(plans[0].updatedAt, 5000)
  assert.equal(plans[0].completedAt, 5000)
  assert.equal(plans[0].entries[0].startedAt, 1000)
  assert.equal(plans[0].entries[0].completedAt, 5000)
  assert.equal(plans[0].entries[0].elapsedMs, 4000)
  assert.equal(plans[0].entries[1].completedAt, 5000)
  assert.equal(plans[0].entries[1].elapsedMs, undefined, 'a jumped step must not invent a duration')

  // Later update adding a new pending step clears plan completedAt while keeping prior step timings intact.
  applyPlanUpdate(plans, {
    planId: 'p1',
    type: 'items',
    entries: [
      { content: 'Inspect layout', priority: 'high', status: 'completed' },
      { content: 'Write tests', priority: 'medium', status: 'completed' },
      { content: 'Commit', priority: 'low', status: 'pending' },
    ],
  }, 7500)

  assert.equal(plans[0].completedAt, undefined)
  assert.equal(plans[0].entries[0].completedAt, 5000)
  assert.equal(plans[0].entries[0].elapsedMs, 4000)
  assert.equal(plans[0].entries[2].startedAt, undefined)
})

test('history store persists plan and step elapsedMs while omitting live wall clocks and accepting legacy plans', async () => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table })
  const plans = []
  applyPlanUpdate(plans, {
    planId: 'p-hist',
    type: 'items',
    entries: [
      { content: 'Step one', priority: 'high', status: 'in_progress' },
      { content: 'Step two', priority: 'medium', status: 'pending' },
    ],
  }, 10000)
  applyPlanUpdate(plans, {
    planId: 'p-hist',
    type: 'items',
    entries: [
      { content: 'Step one', priority: 'high', status: 'completed' },
      { content: 'Step two', priority: 'medium', status: 'completed' },
    ],
  }, 16500)

  const id = await store.appendUser({
    project: '/workspace/demo',
    nativeSessionId: 'sess-1',
    text: 'Do the work',
  })
  assert.ok(typeof id === 'string' && id !== '')
  await store.appendAssistant({
    project: '/workspace/demo',
    nativeSessionId: 'sess-1',
    text: 'Done',
    plans,
  })

  const stored = await store.get(id)
  const storedPlan = stored.messages[1].plans[0]
  assert.equal(storedPlan.elapsedMs, 6500)
  assert.equal('startedAt' in storedPlan, false, 'live clocks are never written to history')
  assert.equal('completedAt' in storedPlan, false)
  assert.equal(storedPlan.entries[0].elapsedMs, 6500)
  assert.equal('startedAt' in storedPlan.entries[0], false)
  assert.equal(storedPlan.entries[1].elapsedMs, undefined)

  // Legacy record without elapsedMs still validates cleanly under strict schema.
  const legacy = structuredClone(stored)
  delete legacy.messages[1].plans[0].elapsedMs
  delete legacy.messages[1].plans[0].entries[0].elapsedMs
  assert.equal(conversationSchema.safeParse(legacy).success, true)
})

test('PlanDock switches to a split-pane toggle button when onOpenTimeline is passed and stays inline otherwise', () => {
  const { PlanDock, planProgressOf, planEntries } = createHarness()
  const plan = {
    planId: 'plan-ui',
    type: 'items',
    startedAt: 1000,
    updatedAt: 4000,
    entries: [
      { content: 'Audit', priority: 'high', status: 'completed', startedAt: 1000, completedAt: 3000, elapsedMs: 2000 },
      { content: 'Implement', priority: 'medium', status: 'in_progress', startedAt: 3000, updatedAt: 4000 },
    ],
  }
  let toggled = 0
  const splitDock = PlanDock({
    plan,
    progress: planProgressOf(plan),
    currentEntry: plan.entries[1],
    streaming: true,
    onOpenTimeline: () => { toggled += 1 },
    timelineOpen: true,
    now: 5000,
    t: translate,
  })
  assert.equal(splitDock.type, 'div')
  assert.equal(splitDock.props['data-mode'], 'split')
  assert.equal(splitDock.props['data-timeline-open'], 'true')
  const button = splitDock.children[0]
  assert.equal(button.type, 'button')
  assert.equal(button.props['aria-expanded'], true)
  assert.equal(byClass(button, 'dsh-agchat-plan-dock-percent').children[0], '50.00%')
  assert.equal(byClass(button, 'dsh-agchat-plan-dock-count'), null, 'the split row shows percent only, like the Host dock')
  assert.ok(byClass(button, 'dsh-agchat-plan-dock-expand') !== null)
  button.props.onClick()
  assert.equal(toggled, 1)

  const timelineList = planEntries(plan, 'k', translate, { streaming: true, now: 5000, showMeta: true })
  const times = allByClass(timelineList, 'dsh-agchat-plan-time').map(node => node.children[0])
  assert.deepEqual(times, ['2s', '2s'])
  assert.equal(allByClass(timelineList, 'dsh-agchat-plan-priority').length, 1, 'only high-priority steps carry a priority tag')

  const pendingTimeline = planEntries({
    ...plan,
    entries: [...plan.entries, { content: 'Ship', priority: 'low', status: 'pending' }],
  }, 'k', translate, { streaming: true, now: 5000, showMeta: true, variant: 'timeline' })
  const timelineSteps = allByClass(pendingTimeline, 'dsh-agchat-timeline-step')
  assert.deepEqual(
    timelineSteps.map(step => byClass(step, 'dsh-agchat-timeline-step-pct').children[0]),
    ['100%', '…', '0%'],
  )
  assert.equal(byClass(timelineSteps[2], 'dsh-agchat-timeline-step-mark').children[0].props['data-mark'], 'pending')
})

test('TimelinePane renders both Plan and Activity tabs, multi-plan pager, and overlay fallback', () => {
  const { collectTimelinePlans, collectTimelineTools, TimelinePane } = createHarness()
  const transcript = [
    {
      id: 'a1',
      kind: 'agent',
      streaming: false,
      plans: [{
        planId: 'plan-1',
        type: 'items',
        elapsedMs: 12000,
        entries: [{ content: 'First step', priority: 'medium', status: 'completed', elapsedMs: 12000 }],
      }],
      tools: [{ toolCallId: 't1', kind: 'read', title: 'Read client.js', status: 'completed', elapsedMs: 40 }],
    },
    {
      id: 'a2',
      kind: 'agent',
      streaming: true,
      plans: [{
        planId: 'plan-2',
        type: 'items',
        startedAt: 1000,
        updatedAt: 4000,
        entries: [
          { content: 'Build pane', priority: 'high', status: 'completed', elapsedMs: 2000 },
          { content: 'Verify tests', priority: 'medium', status: 'in_progress', startedAt: 3000, updatedAt: 4000 },
        ],
      }],
      tools: [
        { toolCallId: 't2', kind: 'execute', title: 'npm test', status: 'failed', elapsedMs: 300, detail: '1 failed' },
      ],
    },
  ]
  const plans = collectTimelinePlans(transcript)
  const activity = collectTimelineTools(transcript)
  assert.equal(plans.length, 2)
  assert.equal(activity.totalTools, 2)
  assert.equal(activity.failedTools, 1)

  // Closed pane renders nothing.
  assert.equal(TimelinePane({ open: false, t: translate }), null)

  // Plan tab defaults to newest plan with pager and summary card.
  let switchedIndex = null
  const planView = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'plan',
    plans,
    planIndex: null,
    onPlanIndexChange: value => { switchedIndex = value },
    activity,
    subagents: [],
    now: 6000,
    t: translate,
  })
  assert.equal(planView.type, 'aside')
  assert.equal(planView.props['data-mode'], 'split')
  assert.ok(byClass(planView, 'dsh-agchat-timeline-topbar') !== null)
  assert.equal(byClass(planView, 'dsh-agchat-timeline-pager-pos').children[0], '2 / 2')
  assert.equal(byClass(planView, 'dsh-agchat-timeline-percent-num').children[0], '50')
  assert.equal(byClass(planView, 'dsh-agchat-timeline-percent-unit').children[0], '%')
  const steps = allByClass(planView, 'dsh-agchat-timeline-step')
  assert.equal(steps.length, 2)
  assert.equal(byClass(steps[0], 'dsh-agchat-timeline-step-mark').children[0].props['data-mark'], 'done')
  assert.equal(byClass(steps[0], 'dsh-agchat-timeline-step-pct').children[0], '100%')
  const runningSvg = byClass(steps[1], 'dsh-agchat-timeline-step-mark').children[0]
  assert.equal(runningSvg.props['data-mark'], 'running')
  assert.equal(runningSvg.children.length, 8, 'running mark renders the 8-tick activity spinner')
  assert.ok(runningSvg.children.every(tick => tick.type === 'line' && tick.props.className === 'dsh-agchat-spinner-tick'))
  assert.equal(byClass(steps[1], 'dsh-agchat-timeline-step-pct').children[0], '…')
  const prevBtn = allByClass(planView, 'dsh-agchat-timeline-pager-btn')[0]
  prevBtn.props.onClick()
  assert.equal(switchedIndex, 0)

  // Activity tab renders tool timeline nodes, and overlay mode adds a backdrop.
  const activityView = TimelinePane({
    open: true,
    mode: 'overlay',
    tab: 'activity',
    plans,
    activity,
    subagents: [{
      source: 'protocol',
      sessionId: 'child-1',
      title: 'Researcher',
      role: 'Researcher',
      state: 'running',
      canCancel: true,
      cancelRequested: false,
      toolCalls: 3,
      prompt: 'Check layout tokens',
      count: 1,
      startedAt: 2000,
    }],
    now: 6000,
    t: translate,
  })
  assert.equal(activityView.type, 'Fragment')
  assert.ok(byClass(activityView, 'dsh-agchat-timeline-backdrop') !== null)
  assert.equal(allByClass(activityView, 'dsh-agchat-timeline-event').length, 2, 'activity tab shows the 2 tool events')

  // Subagents tab renders subagent timeline nodes, cancel action, and inter-session messages.
  let cancelledRow = null
  const subagentsView = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'subagents',
    plans,
    activity,
    subagents: [{
      source: 'protocol',
      sessionId: 'child-1',
      title: 'Researcher',
      role: 'Researcher',
      state: 'running',
      canCancel: true,
      cancelRequested: false,
      toolCalls: 3,
      prompt: 'Check layout tokens',
      count: 1,
      startedAt: 2000,
    }],
    subagentMessages: [{
      sessionId: 'child-1',
      messageId: 'm1',
      senderSessionId: 'root-1',
      recipientSessionId: 'child-1',
      text: 'Focus on header tokens',
      truncated: false,
    }],
    rootSessionId: 'root-1',
    onCancelSubagent: row => { cancelledRow = row },
    now: 6000,
    t: translate,
  })
  const cancelBtn = byClass(subagentsView, 'dsh-agchat-subagent-cancel')
  assert.ok(cancelBtn !== null)
  cancelBtn.props.onClick()
  assert.equal(cancelledRow.sessionId, 'child-1')
  assert.equal(allByClass(subagentsView, 'dsh-agchat-timeline-event').length, 1, 'subagents tab renders 1 subagent event')
  assert.equal(allByClass(subagentsView, 'dsh-agchat-subagent-message').length, 1, 'subagents tab renders inter-session messages')

  // Clicking the failed chip switches filter to 'failed'; filtered view hides successful tools and expands error details.
  let nextFilter = null
  const chips = allByClass(activityView, 'dsh-agchat-timeline-chip')
  const failedChip = chips.find(chip => chip.props['data-tone'] === 'error')
  assert.ok(failedChip !== undefined)
  assert.equal(failedChip.props['aria-pressed'], false)

  const filteredView = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'activity',
    plans,
    activity,
    activityFilter: 'failed',
    onActivityFilterChange: value => { nextFilter = value },
    subagents: [],
    now: 6000,
    t: translate,
  })
  const filteredEvents = allByClass(filteredView, 'dsh-agchat-timeline-event')
  assert.equal(filteredEvents.length, 1, 'only the failed tool remains visible')
  assert.equal(filteredEvents[0].props['data-tone'], 'error')
  assert.equal(byClass(filteredEvents[0], 'dsh-agchat-timeline-event-detail').props['data-expanded'], 'true')
  const activeFailedChip = allByClass(filteredView, 'dsh-agchat-timeline-chip').find(chip => chip.props['data-tone'] === 'error')
  assert.equal(activeFailedChip.props['aria-pressed'], true)
  activeFailedChip.props.onClick()
  assert.equal(nextFilter, 'all', 'clicking the active failed chip toggles back to all events')
})

test('normalizeToolCallPlan parses update_steps rawInput and feeds transition timing', () => {
  assert.equal(normalizeToolCallPlan('Run grep', { steps: [{ title: 'Not a plan', status: 'done' }] }), null)
  assert.equal(normalizeToolCallPlan('Run update_steps', { steps: [] }), null)

  const parsed = normalizeToolCallPlan('Run update_steps', {
    steps: [
      { title: 'Add host timing', status: 'done' },
      { title: 'Build UI', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' },
      { title: 'Skipped step', status: 'skipped' },
      { title: 'Failed step', status: 'failed' },
    ],
  })
  assert.deepEqual(parsed, {
    planId: 'update_steps',
    type: 'items',
    entries: [
      { content: 'Add host timing', priority: 'medium', status: 'completed' },
      { content: 'Build UI', priority: 'medium', status: 'in_progress' },
      { content: 'Run tests', priority: 'medium', status: 'pending' },
      { content: 'Skipped step', priority: 'medium', status: 'skipped' },
      { content: 'Failed step', priority: 'medium', status: 'failed' },
    ],
  })

  // Serialized JSON rawInput is also accepted within bounds.
  const fromJson = normalizeToolCallPlan('update_steps', JSON.stringify({
    steps: [{ title: 'Ship', status: 'completed' }],
  }))
  assert.equal(fromJson?.entries[0].status, 'completed')

  // Folding consecutive update_steps calls records step and plan elapsed durations.
  const plans = []
  applyPlanUpdate(plans, parsed, 1000)
  const doneAll = normalizeToolCallPlan('Run update_steps', {
    steps: [
      { title: 'Add host timing', status: 'done' },
      { title: 'Build UI', status: 'done' },
      { title: 'Run tests', status: 'done' },
    ],
  })
  applyPlanUpdate(plans, doneAll, 4500)
  assert.equal(plans.length, 1)
  assert.equal(plans[0].planId, 'update_steps')
  assert.equal(plans[0].startedAt, 1000)
  assert.equal(plans[0].completedAt, 4500)
  assert.equal(plans[0].entries[1].elapsedMs, 3500)
})

test('ChatPage defaults the timeline pane closed and translates all timeline keys in both locales', () => {
  assert.match(SOURCE, /const \[timelineExpanded, setTimelineOpen\] = useState\(false\)/,
    'timeline panel stays closed by default when a plan arrives')
  assert.doesNotMatch(TIMELINE_REGION, /markdown\(/, 'plan documents stay literal inside the timeline pane')
  assert.doesNotMatch(TIMELINE_REGION, /dangerouslySetInnerHTML/)
  for (const key of [
    'timeline.title',
    'timeline.tab.plan',
    'timeline.tab.activity',
    'timeline.tab.changes',
    'timeline.tab.subagents',
    'timeline.changes.empty',
    'timeline.changes.files',
    'timeline.changes.filesOne',
    'timeline.changes.edits',
    'timeline.changes.editsOne',
    'timeline.changes.viewActivity',
    'timeline.plan.progress',
    'timeline.plan.elapsed',
    'plan.dock.openTimeline',
    'plan.dock.closeTimeline',
  ]) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} exists in both EN and ZH dictionaries`)
  }
})

test('collectTimelineChanges aggregates session diffs by path and TimelinePane renders the Changes tab', () => {
  const { collectTimelineChanges, TimelinePane } = createHarness()
  const transcript = [
    {
      id: 'a1',
      kind: 'agent',
      tools: [
        {
          toolCallId: 't1',
          title: 'Edit client.js',
          status: 'completed',
          diffs: [
            { path: '/workspace/plugin/client.js', oldText: 'a\nb', newText: 'a\nB\nc', truncated: false },
            { path: '/workspace/plugin/README.md', oldText: 'old', newText: 'new', truncated: false },
          ],
        },
      ],
    },
    {
      id: 'a2',
      kind: 'agent',
      tools: [
        {
          toolCallId: 't2',
          title: 'Polish client.js',
          status: 'completed',
          diffs: [
            { path: '/workspace/plugin/client.js', oldText: 'c', newText: 'C', truncated: false },
          ],
        },
        {
          toolCallId: 't3',
          title: 'Awaiting approval',
          status: 'pending',
          diffs: [
            { path: '/workspace/plugin/pending-edit.js', oldText: 'proposed', newText: 'approved', truncated: false },
          ],
        },
        {
          toolCallId: 't4',
          title: 'Failed attempt',
          status: 'failed',
          diffs: [
            { path: '/workspace/plugin/failed-edit.js', oldText: 'before', newText: 'rejected', truncated: false },
          ],
        },
      ],
    },
  ]

  const changes = collectTimelineChanges(transcript)
  assert.equal(changes.files.length, 2)
  assert.equal(changes.totalEdits, 3)
  assert.equal(changes.files[0].path, '/workspace/plugin/client.js')
  assert.equal(changes.files[0].name, 'client.js')
  assert.equal(changes.files[0].edits.length, 2)
  assert.equal(changes.files[1].name, 'README.md')
  assert.equal(changes.files[1].edits.length, 1)
  assert.deepEqual(Array.from(changes.files, file => file.path), [
    '/workspace/plugin/client.js',
    '/workspace/plugin/README.md',
  ], 'pending and failed tool diffs must not count as completed changes')

  const changesView = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'changes',
    changes,
    t: translate,
  })
  const tabs = allByClass(changesView, 'dsh-agchat-timeline-tab')
  assert.equal(tabs.length, 4)
  assert.equal(tabs[2].props['aria-selected'], true)
  const fileCards = allByClass(changesView, 'dsh-agchat-timeline-change')
  assert.equal(fileCards.length, 2)
  assert.equal(byClass(fileCards[0], 'dsh-agchat-timeline-change-name').children[0], 'client.js')
  assert.equal(byClass(fileCards[0], 'dsh-agchat-timeline-change-edits').children[0], 'timeline.changes.edits:{"count":2}')
  const summary = byClass(changesView, 'dsh-agchat-timeline-summary-top')
  assert.deepEqual(summary.children[0].children, ['timeline.changes.files:{"count":2}'])

  const emptyView = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'changes',
    changes: collectTimelineChanges([]),
    t: translate,
  })
  assert.ok(byClass(emptyView, 'dsh-agchat-timeline-empty') !== null)
  assert.deepEqual(byClass(emptyView, 'dsh-agchat-timeline-empty').children[0].children, ['timeline.changes.empty'])
  assert.match(SOURCE, /'timeline\.changes\.empty': '本会话暂无已完成的文件修改。'/)
  assert.match(SOURCE, /'timeline\.changes\.files': '已完成 \{count\} 个文件的修改'/)
})

test('TimelinePane supports Activity kind filters, keyword search, and Jump-to-Turn callbacks', () => {
  const { collectTimelineTools, collectTimelineChanges, TimelinePane } = createHarness()
  const transcript = [
    {
      id: 'turn-a',
      kind: 'agent',
      tools: [
        { toolCallId: 't1', kind: 'read', title: 'Read package.json', status: 'completed', locations: [{ path: '/work/package.json' }] },
        { toolCallId: 't2', kind: 'execute', title: 'Run lint', status: 'completed', detail: 'eslint clean' },
      ],
    },
    {
      id: 'turn-b',
      kind: 'agent',
      tools: [
        {
          toolCallId: 't3',
          kind: 'edit',
          title: 'Edit routes.js',
          status: 'completed',
          diffs: [{ path: '/work/routes.js', oldText: 'a', newText: 'b' }],
        },
      ],
    },
  ]
  const activity = collectTimelineTools(transcript)
  const changes = collectTimelineChanges(transcript)

  // Kind filter narrows visible tools and exposes kind chips when multiple kinds exist.
  let pickedKind = null
  let jumpedTo = null
  const byKind = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'activity',
    activity,
    activityKindFilter: 'execute',
    onActivityKindFilterChange: k => { pickedKind = k },
    activityQuery: '',
    onActivityQueryChange: () => {},
    onJumpToTurn: id => { jumpedTo = id },
    t: translate,
  })
  const kindEvents = allByClass(byKind, 'dsh-agchat-timeline-event')
  assert.equal(kindEvents.length, 1)
  assert.equal(byClass(kindEvents[0], 'dsh-agchat-timeline-event-title').children[0], 'Run lint')
  const kindRow = byClass(byKind, 'dsh-agchat-timeline-kind-row')
  assert.ok(kindRow !== null)
  const jumpBtn = byClass(byKind, 'dsh-agchat-timeline-jump')
  assert.ok(jumpBtn !== null)
  jumpBtn.props.onClick()
  assert.equal(jumpedTo, 'turn-a')
  kindRow.children[0].props.onClick()
  assert.equal(pickedKind, 'all')

  // Keyword query matches path, title, or detail case-insensitively.
  const byQuery = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'activity',
    activity,
    activityQuery: 'PACKAGE.JSON',
    onActivityQueryChange: () => {},
    t: translate,
  })
  assert.equal(allByClass(byQuery, 'dsh-agchat-timeline-event').length, 1)

  // Changes tab exposes Jump-to-Turn using the recorded entryId.
  let jumpedChange = null
  const changeView = TimelinePane({
    open: true,
    mode: 'split',
    tab: 'changes',
    changes,
    onJumpToTurn: id => { jumpedChange = id },
    t: translate,
  })
  const changeJump = byClass(changeView, 'dsh-agchat-timeline-jump')
  assert.ok(changeJump !== null)
  changeJump.props.onClick()
  assert.equal(jumpedChange, 'turn-b')
})
