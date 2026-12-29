import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

// Pin the client rendering contract without loading the DSH page or starting agy.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const tools = source.slice(source.indexOf('    function ToolCallList('), source.indexOf('    function TranscriptEntry('))
const entry = source.slice(source.indexOf('    function TranscriptEntry('))

test('even a single tool goes through the collapsible group', () => {
  assert.match(tools, /const disclosure = h\('details', \{\s*className: 'dsh-agchat-tools-group',\s*open,/)
  assert.doesNotMatch(tools, /return cards/, 'small groups must not bypass the disclosure')
})

test('one collapsed-by-default activity disclosure holds reasoning, permission receipts and tools', () => {
  assert.match(entry, /const \[open, setOpen\] = useState\(false\)/)
  assert.match(tools, /onClick: \(event\) => \{\s*event\.preventDefault\(\)\s*setOpen\(!open\)/)
  assert.match(tools, /h\('div', \{ className: 'dsh-agchat-activity-thought' \}, thought\)/)
  assert.match(tools, /hasReceipts \? h\('div', \{ className: 'dsh-agchat-receipts' \}, approvalReceipts\) : null/)
  assert.match(tools, /tools\.length === 0 && !thought && plans\.length === 0 && !hasReceipts/)
  assert.match(entry, /hasActivity \? h\(ToolCallList, \{\s*tools, plans, thought: entry\.thought/)
  assert.match(entry, /approvals\.length > 0/)
  assert.match(entry, /approvalReceipts, t, onOpenRuntime/)
  assert.match(entry, /entry\.streaming \? elapsed : entry\.durationMs/)
})

test('the collapsed summary still announces failed or cancelled tools', () => {
  assert.match(tools, /'data-unsuccessful': unsuccessfulCount > 0/)
  assert.match(tools, /t\('tools\.unsuccessful', \{ summary: base(?: \|\| planProgress)?, count: unsuccessfulCount \}\)/)
  assert.equal([...source.matchAll(/'tools\.unsuccessful': '/g)].length, 2)
})

test('tool details precede the assistant answer in the same turn', () => {
  const toolCall = entry.indexOf('h(ToolCallList,')
  const answer = entry.indexOf('h(AssistantText,')
  assert.ok(toolCall >= 0 && answer >= 0 && toolCall < answer, 'the answer must not be followed by tool output')
})

test('the streaming summary stays first and commands have a dedicated line below it', () => {
  const transcriptEntry = entry.slice(0, entry.indexOf('\n    }\n') + '\n    }\n'.length)
  assert.match(transcriptEntry, /hasActivity = entry\.streaming === true/)
  assert.match(transcriptEntry, /hasActivity \? h\(ToolCallList,/)
  assert.equal([...transcriptEntry.matchAll(/runningStatus\(/g)].length, 1)
  assert.match(transcriptEntry, /streaming: entry\.streaming, status, waiting,\s*elapsed: entry\.streaming \? elapsed : entry\.durationMs/)
  assert.match(tools, /streaming \? h\('span', \{ role: 'status' \}, status\) : base/)
  const disclosure = tools.slice(tools.indexOf("const disclosure = h('details'"), tools.indexOf('return disclosure'))
  assert.match(disclosure, /\}, line,[\s\S]*?streaming && tools\.length > 0 \? h\('span', \{\s*className: 'dsh-agchat-activity-command'/)
  assert.match(source, /\.dsh-agchat-activity-command \{ display:block; min-height:20px;[^}]*white-space:nowrap; overflow:hidden; text-overflow:ellipsis;/)
  assert.match(transcriptEntry, /command: entry\.streaming && !waiting \? runningCommand\(tools, t\) : ''/)
  assert.doesNotMatch(transcriptEntry, /className: 'dsh-agchat-running'|formatDurationMs\(elapsed\)/,
    'the status and timer must not be drawn again below the same active turn')
})

test('inline tools stay folded inside the activity disclosure during streaming and after turn end', () => {
  assert.doesNotMatch(entry, /dsh-agchat-activity-jump/)
  assert.doesNotMatch(entry, /item\.kind === 'tool'/)
  assert.match(entry, /setOpen\(true\)\s*setActivityJump\(\{ kind, target \}\)/)
  assert.match(entry, /entry\.streaming === true \? null : h\(EditedFilesCard, \{ tools, onActivityJump: jumpToActivity, t \}\)/)
  assert.match(tools, /onClick: \(\) => onActivityJump\('diff', target\)/)
  assert.match(tools, /useLayoutEffect\(\(\) => \{\s*if \(!open \|\| activityJump/)
})

test('running status prioritizes approvals, active tools and thought-only output', () => {
  const start = source.indexOf('    const TOOL_STATUS_LABELS =')
  const end = source.indexOf('    const TOOL_STATUS_MARKS =', start)
  const helpers = source.split('// #region turn-activity-format')[1].split('// #endregion turn-activity-format')[0]
  const { runningStatus, runningCommand, formatToolDuration } = runInNewContext(
    `${source.slice(start, end)}\n${helpers}\n({ runningStatus, runningCommand, formatToolDuration })`,
    { formatDurationMs: ms => String(ms) },
  )
  const t = (key, data) => data ? `${key}:${data.title ?? data.count}` : key
  const list = [{ status: 'in_progress', title: 'Read' }, { status: 'pending', title: 'Edit' }]
  assert.equal(runningStatus({}, list, true, { title: 'Edit' }, t), 'activity.waiting:Edit')
  assert.equal(runningStatus({}, list, true, null, t), 'activity.waitingResponse')
  assert.equal(runningStatus({}, list, false, null, t), 'thinking.streaming')
  assert.equal(runningCommand(list, t), 'activity.running:Read')
  list[0].status = 'completed'
  assert.equal(runningStatus({}, list, false, null, t), 'thinking.streaming')
  assert.equal(runningCommand(list, t), '')
  assert.equal(
    runningCommand([{ status: 'pending', title: 'A' }, { status: 'pending', title: 'B' }, { status: 'pending', title: 'C' }], t),
    'activity.preparingTools:3',
    'batch queued tool calls surface a live preparing count',
  )
  assert.equal(runningStatus({ text: 'reply' }, list, false, null, t), 'status.working')
  list[1].status = 'in_progress'
  assert.equal(runningCommand(list, t), 'activity.running:Edit')
  assert.equal(runningStatus({ thought: 'thinking' }, [], false, null, t), 'thinking.streaming')
  assert.equal(runningStatus({ thought: 'thinking', text: 'reply' }, [], false, null, t), 'status.working')
  assert.equal(formatToolDuration({ startedAt: 10, updatedAt: 52 }), '42 ms')
  assert.equal(formatToolDuration({ elapsedMs: 98 }), '98 ms')
  assert.equal(formatToolDuration({ elapsedMs: 9120 }), '9.1s')
  assert.equal(formatToolDuration({ elapsedMs: 14400 }), '14s')
  assert.equal(formatToolDuration({ elapsedMs: 59600 }), '1m')
  assert.equal(formatToolDuration({ elapsedMs: 72000 }), '1m12s')
  assert.equal(formatToolDuration({ elapsedMs: 3660000 }), '1h1m')
  assert.equal(formatToolDuration({ elapsedMs: 98 }, true), null)
  assert.equal(formatToolDuration({ startedAt: 60, updatedAt: 40 }), null)
})

test('the diff index counts exact paths, retains repeated edits and skips location-only tools', () => {
  const helpers = source.slice(source.indexOf('    function toolDiffTarget('), source.indexOf('    /**\n     * Normalized ratio,'))
  const indexToolDiffs = runInNewContext(`${helpers}\nindexToolDiffs`)
  const inputs = [
    { toolCallId: 'edit:1', diffs: [{ path: 'a.js' }, { path: 'b.js' }] },
    { toolCallId: 'edit:2', status: 'failed', diffs: [{ path: 'a.js' }, { path: '' }] },
    { toolCallId: 'read:1', locations: [{ path: 'c.js' }] },
  ]
  assert.equal(JSON.stringify([...indexToolDiffs(inputs)]), JSON.stringify([
    ['a.js', ['["edit:1",0]', '["edit:2",0]']],
    ['b.js', ['["edit:1",1]']],
  ]))
  assert.match(tools, /node\.open = true\s+node\.firstElementChild\?\.focus/)
  assert.match(tools, /Number\.isInteger\(line\) \? `\$\{path\}:\$\{line\}` : path/)
})

test('standard tool kinds and states are translated while unfamiliar values stay readable', () => {
  const start = source.indexOf('    const TOOL_KIND_MARKS =')
  const end = source.indexOf('    const ACP_STOP_LABELS =', start)
  const keys = runInNewContext(`${source.slice(start, end)}\nJSON.stringify([
    ...[...TOOL_KIND_MARKS.keys()].map(kind => 'tools.kind.' + kind),
    ...[...new Set(TOOL_STATUS_LABELS.values())].map(status => 'tools.status.' + status),
  ])`)
  for (const key of JSON.parse(keys)) assert.equal(source.split(`'${key}':`).length - 1, 2)
  assert.match(tools, /kindMark === undefined \? tool\.kind : t/)
  assert.match(tools, /statusLabel === undefined \? status : t/)
})

test('long tool titles wrap without splitting category, status or duration', () => {
  assert.match(source, /\.dsh-agchat-tool-head \{[^}]*grid-template-columns:auto minmax\(0, 1fr\) auto;[^}]*grid-template-areas:"kind title meta"/)
  for (const name of ['kind', 'status', 'time']) {
    assert.match(source, new RegExp(`\\.dsh-agchat-tool-${name} \\{[^}]*white-space:nowrap;`))
  }
  assert.match(source, /\.dsh-agchat-tool-title \{[^}]*min-width:0;[^}]*overflow-wrap:anywhere;[^}]*white-space:pre-wrap/)
  assert.match(tools, /'data-command': isCommand \? 'true' : undefined/)
  assert.match(tools, /className: 'dsh-agchat-tool-meta'[\s\S]*?className: 'dsh-agchat-tool-status'[\s\S]*?className: 'dsh-agchat-tool-time'/)
  assert.match(tools, /title: statusLabel === undefined \? status : undefined/)
})

test('narrow tool lists put the title on its own row and omit empty metadata rows', () => {
  assert.match(source, /\.dsh-agchat-tools \{[^}]*container:dsh-agchat-tool-list \/ inline-size/)
  const narrow = source.slice(source.indexOf('@container dsh-agchat-tool-list'), source.indexOf('.dsh-agchat-tool[data-tone="running"] .dsh-agchat-tool-status'))
  assert.match(narrow, /\(max-width: 360px\)[\s\S]*?grid-template-areas:"kind meta" "title title"/)
  assert.match(narrow, /:not\(\[data-kind\]\):not\(\[data-meta\]\) \{ grid-template-areas:"title"/)
  assert.match(tools, /const hasMeta = status !== '' \|\| toolDuration !== null/)
  assert.match(tools, /'data-meta': hasMeta \? 'true' : undefined/)
})

test('the transcript labels abnormal ACP stop reasons only after streaming', () => {
  const start = source.indexOf('    const ACP_STOP_LABELS =')
  const end = source.indexOf('    function toolDiffTarget(', start)
  const labels = runInNewContext(`${source.slice(start, end)}\nACP_STOP_LABELS`)
  assert.equal(labels.get('max_tokens'), 'stopReason.maxTokens')
  assert.equal(labels.get('max_turn_requests'), 'stopReason.maxTurnRequests')
  assert.equal(labels.get('refusal'), 'stopReason.refusal')
  assert.equal(labels.get('cancelled'), 'stopReason.cancelled')
  assert.equal(labels.get('end_turn'), undefined)
  assert.equal(labels.get('error'), undefined)
  assert.match(entry, /entry\.streaming !== true \? ACP_STOP_LABELS\.get\(entry\.stopReason\)/)
  for (const label of labels.values()) assert.equal(source.split(`'${label}':`).length - 1, 2)
})

test('only reported failed or cancelled tools count as failures', () => {
  const toneStart = source.indexOf('    function toolStatusTone(')
  const toneEnd = source.indexOf('    const TOOL_KIND_MARKS =', toneStart)
  const failStart = source.indexOf('    function countToolFailures(')
  const failEnd = source.indexOf('    function runningStatus(', failStart)
  assert.ok(toneStart >= 0 && toneEnd > toneStart && failStart >= 0 && failEnd > failStart)
  const { countToolFailures } = runInNewContext(
    `${source.slice(toneStart, toneEnd)}\n${source.slice(failStart, failEnd)}\n({ countToolFailures })`,
  )
  assert.equal(countToolFailures(), 0)
  assert.equal(countToolFailures([]), 0)
  assert.equal(countToolFailures([
    { status: 'failed' }, { status: 'cancelled' }, { status: 'in_progress' },
    { status: 'completed' }, { status: 'pending' }, null, 'x', { status: 7 },
  ]), 2, 'running, pending, completed and malformed tools never count as failures')
})

test('a reported failure keeps the activity group collapsed by default', () => {
  assert.match(entry, /const \[open, setOpen\] = useState\(false\)/)
  assert.doesNotMatch(entry, /toolOpenTouchedRef|setOpen\(toolFailures > 0\)/)
})

test('the compact summary names the running count and leads with failures without turning summary text red', () => {
  assert.match(tools, /t\(streaming \? 'tools\.summaryActive' : 'tools\.summary', \{ count: tools\.length \}\)/)
  assert.match(tools, /const failureChip = unsuccessfulCount === 0\s+\? null\s+: h\('span', \{ className: 'dsh-agchat-activity-failures' \}, t\('tools\.failedCount', \{ count: unsuccessfulCount \}\)\)/)
  assert.match(tools, /const line = h\('span', \{ className: 'dsh-agchat-activity-line' \}, failureChip, label,/)
  for (const key of ['tools.failedCount', 'tools.summaryActive']) {
    assert.equal(source.split(`'${key}':`).length - 1, 2, `${key} must exist in both locales`)
  }
  assert.match(source, /\.dsh-agchat-activity-failures \{ flex:none; font-weight:600; font-variant-numeric:tabular-nums; \}/)
  assert.doesNotMatch(source, /\.dsh-agchat-tools-group\[data-unsuccessful="true"\] \.dsh-agchat-tools-summary/)
})

test('the summary counts only the kinds the agent actually reported', () => {
  const start = source.indexOf('    function toolKindCounts(')
  const end = source.indexOf('    function runningStatus(', start)
  assert.ok(start >= 0 && end > start)
  const { toolKindCounts } = runInNewContext(`${source.slice(start, end)}\n({ toolKindCounts })`)
  const counts = toolKindCounts([
    { kind: 'read', title: 'Read a.js', diffs: [{ path: 'a.js' }] },
    { kind: 'search', title: 'Find b' },
    { kind: 'read', title: 'Read c.js', locations: [{ path: 'c.js' }] },
    { kind: ' edit ' },
    { kind: '' },
    { kind: 7 },
    null,
    'x',
  ])
  assert.equal(JSON.stringify([...counts]), JSON.stringify([['read', 2], ['search', 1], ['edit', 1]]),
    'first-seen kinds only, no file-count inference or unknown fallback')
})

test('the activity disclosure keeps the real-kind breakdown inside the expanded strip and summary tooltip', () => {
  assert.match(tools, /const kindCounts = toolKindCounts\(tools\)/)
  assert.match(tools, /TOOL_KIND_MARKS\.has\(kind\) \? t\(`tools\.kind\.\$\{kind\}`\) : kind/)
  assert.match(tools, /className: 'dsh-agchat-activity-kinds'/)
  assert.match(tools, /className: 'dsh-agchat-activity-breakdown'/)
  assert.match(tools, /title: summaryTooltip/)
  assert.match(source, /\.dsh-agchat-activity-kinds \{[^}]*font-variant-numeric:tabular-nums;[^}]*white-space:nowrap;/)
  assert.equal(source.split("'tools.kindCount':").length - 1, 2, 'the kind summary label exists in both locales')
})

test('expanding a turn shows plans and reasoning first while keeping tools and execution records folded in one activity line', () => {
  const start = source.indexOf('    function shouldFoldExecutionActivity(')
  const end = source.indexOf('\n    /** ', start)
  assert.ok(start >= 0 && end > start, 'client.js must define shouldFoldExecutionActivity')
  const shouldFoldExecutionActivity = runInNewContext(`${source.slice(start, end)}\nshouldFoldExecutionActivity`)
  const plan = { planId: 'p1', items: [{ content: 'Step 1', status: 'done' }] }
  const tool = { toolCallId: 't1', kind: 'execute', title: 'npm test', status: 'completed' }

  assert.equal(shouldFoldExecutionActivity({ plans: [plan], thought: '', tools: [tool], hasReceipts: false }, { thought: false, tools: false }), true)
  assert.equal(shouldFoldExecutionActivity({ plans: [], thought: 'thinking', tools: [tool], hasReceipts: false }, { thought: false, tools: false }), true)
  assert.equal(shouldFoldExecutionActivity({ plans: [plan], thought: 'thinking', tools: [], hasReceipts: true }, { thought: false, tools: false }), true)
  assert.equal(shouldFoldExecutionActivity({ plans: [], thought: 'thinking', tools: [tool], hasReceipts: false }, { thought: true, tools: false }), true)
  assert.equal(shouldFoldExecutionActivity({ plans: [], thought: '', tools: [tool], hasReceipts: false }, { thought: false, tools: false }), false,
    'tool-only turns open directly without a redundant nested fold')
  assert.equal(shouldFoldExecutionActivity({ plans: [plan], thought: 'thinking', tools: [], hasReceipts: false }, { thought: false, tools: false }), false,
    'plan/thought-only turns do not render an empty tools fold')
  assert.equal(shouldFoldExecutionActivity({ plans: [plan], thought: 'thinking', tools: [tool], hasReceipts: false }, { thought: false, tools: true }), false,
    'explicit expand-tools preference unfolds tools directly')

  const disclosure = tools.slice(tools.indexOf("const disclosure = h('details'"), tools.indexOf('return disclosure'))
  const planPos = disclosure.indexOf('h(PlanList,')
  const thoughtPos = disclosure.indexOf('renderedThought')
  const execPos = disclosure.indexOf('renderedExecution')
  assert.ok(planPos >= 0 && thoughtPos > planPos && execPos > thoughtPos,
    'outer disclosure renders plans and thought before the nested execution line')
  assert.match(tools, /const splitToolsFold = shouldFoldExecutionActivity\(\{ plans, thought, tools, hasReceipts \}, activityExpand\)/)
  assert.match(tools, /className: 'dsh-agchat-activity-subfold',\s*ref: toolsSubfoldRef,/)
  assert.match(tools, /className: 'dsh-agchat-activity-subfold-summary',\s*title: toolsSubfoldTooltip/)
  assert.match(tools, /if \(toolsSubfoldRef\.current\) toolsSubfoldRef\.current\.open = true/)
})

test('collapsed streaming turns show the latest reasoning paragraph and separate the single-line command below it', () => {
  const start = source.indexOf('    const TOOL_STATUS_LABELS =')
  const end = source.indexOf('    const TOOL_STATUS_MARKS =', start)
  const helpers = source.split('// #region turn-activity-format')[1].split('// #endregion turn-activity-format')[0]
  const { activeThoughtLine } = runInNewContext(
    `${source.slice(start, end)}\n${helpers}\n({ activeThoughtLine })`,
    { formatDurationMs: ms => String(ms) },
  )
  assert.equal(activeThoughtLine(''), '')
  assert.equal(activeThoughtLine(null), '')
  assert.equal(activeThoughtLine('   \n```\n---'), '')
  assert.equal(
    activeThoughtLine('First step\n\n**Checking CSS**\nInspecting `client.js` for collapsed preview.\n```'),
    'Checking CSS\nInspecting client.js for collapsed preview.',
  )
  assert.equal(
    activeThoughtLine('**分析折叠逻辑**\n可行。'),
    '分析折叠逻辑\n可行。',
    'latest paragraph preserves internal line breaks',
  )
  assert.equal(
    activeThoughtLine('Line 1\nLine 2\nLine 3\nLine 4'),
    'Line 2\nLine 3\nLine 4',
    'long paragraphs keep only the latest three lines',
  )
  assert.equal(activeThoughtLine('a'.repeat(500)).length, 420)
  assert.ok(activeThoughtLine('a'.repeat(500)).startsWith('…'))

  const disclosure = tools.slice(tools.indexOf("const disclosure = h('details'"), tools.indexOf('return disclosure'))
  assert.match(tools, /const thoughtPreview = streaming && !open \? activeThoughtLine\(thought\) : ''/)
  assert.match(disclosure, /thoughtPreview !== '' \? h\('span', \{\s*className: 'dsh-agchat-activity-thought-preview',\s*title: thoughtPreview,/)
  assert.match(source, /\.dsh-agchat-activity-thought-preview \{[^}]*-webkit-line-clamp:4;[^}]*white-space:pre-line; overflow:hidden;/)
  assert.match(source, /\.dsh-agchat-activity-thought-preview \+ \.dsh-agchat-activity-command \{ margin-top:6px; padding-top:6px; border-top:1px solid var\(--dsw-alias-border-l2\); \}/)
})
