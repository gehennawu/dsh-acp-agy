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

test('a streaming turn has only one visible reasoning or tool status row', () => {
  const transcriptEntry = entry.slice(0, entry.indexOf('\n    }\n') + '\n    }\n'.length)
  assert.match(transcriptEntry, /hasActivity = entry\.streaming === true/)
  assert.match(transcriptEntry, /hasActivity \? h\(ToolCallList,/)
  assert.equal([...transcriptEntry.matchAll(/runningStatus\(/g)].length, 1)
  assert.match(transcriptEntry, /streaming: entry\.streaming, status, waiting,\s*elapsed: entry\.streaming \? elapsed : entry\.durationMs/)
  assert.match(tools, /streaming \? h\('span', \{ role: 'status' \}, status\) : base/)
  assert.doesNotMatch(transcriptEntry, /className: 'dsh-agchat-running'|formatDurationMs\(elapsed\)/,
    'the status and timer must not be drawn again below the same active turn')
})

test('inline tools and completed-turn file chips open the same activity disclosure before jumping', () => {
  assert.match(entry, /onClick: \(\) => jumpToActivity\('tool', item\.id\)/)
  assert.match(entry, /setOpen\(true\)\s*setActivityJump\(\{ kind, target \}\)/)
  assert.match(tools, /if \(!streaming && fileDiffs\.size > 0\)/)
  assert.match(tools, /onClick: \(\) => onActivityJump\('diff', target\)/)
  assert.match(tools, /useLayoutEffect\(\(\) => \{\s*if \(!open \|\| activityJump/)
})

test('running status prioritizes approvals, active tools and thought-only output', () => {
  const start = source.indexOf('    const TOOL_STATUS_LABELS =')
  const end = source.indexOf('    const TOOL_STATUS_MARKS =', start)
  const helpers = source.split('// #region turn-activity-format')[1].split('// #endregion turn-activity-format')[0]
  const { runningStatus, formatToolDuration } = runInNewContext(
    `${source.slice(start, end)}\n${helpers}\n({ runningStatus, formatToolDuration })`,
    { formatDurationMs: ms => String(ms) },
  )
  const t = (key, data) => data ? `${key}:${data.title}` : key
  const list = [{ status: 'in_progress', title: 'Read' }, { status: 'pending', title: 'Edit' }]
  assert.equal(runningStatus({}, list, true, { title: 'Edit' }, t), 'activity.waiting:Edit')
  assert.equal(runningStatus({}, list, true, null, t), 'activity.waitingResponse')
  assert.equal(runningStatus({}, list, false, null, t), 'activity.running:Read')
  assert.equal(runningStatus({ thought: 'thinking' }, [], false, null, t), 'thinking.streaming')
  assert.equal(runningStatus({ thought: 'thinking', text: 'reply' }, [], false, null, t), 'status.working')
  assert.equal(formatToolDuration({ startedAt: 10, updatedAt: 52 }), '42 ms')
  assert.equal(formatToolDuration({ elapsedMs: 98 }), '98 ms')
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
  assert.match(tools, /'data-command': tool\.kind === 'execute' \? 'true' : undefined/)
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
