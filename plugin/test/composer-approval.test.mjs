import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// Run the actual client handoff against offline route replies, without a DOM.
async function sendFirst(continuableSession, overrides = {}, remembered = null) {
  const calls = []
  const noop = () => {}
  const view = { phase: 'ready', sessionId: 's1', directory: '/a', sendFence: 'new', ...overrides }
  const dispatch = source.slice(source.indexOf('const dispatchPrompt = async'), source.indexOf('const visibleSendError ='))
  const start = source.slice(source.indexOf('const acceptContinuedSession ='), source.indexOf('const resumeTarget = idleResumable'))
  const result = await runInNewContext(`${start}\n${dispatch}\ndispatchPrompt('hello', [], promptAttemptRef)`, {
    promptAttemptRef: { current: remembered }, sameSubmissionAttempt: attempt => !!attempt,
    submissionFingerprint: () => [], newSubmissionKey: () => 'key', t: key => key,
    connected: false, idleSession: null, canStartFromDraft: true, launchDirectory: '/a', chosenAdditional: ['/b'],
    continuableSession, viewing: false, pending: false, resumeBusy: false, historyViewBusy: false,
    revokedRef: {}, resumeInFlightRef: {}, localHistoryTokenRef: { current: 0 }, historyReturnScrollRef: {},
    continuingRecentRef: {}, stickRef: {}, focusComposerRef: {}, isChatView: value => !!value.phase,
    advanceStateEpoch: noop, setSnapshot: noop, setRecentHistory: noop, setRecentHistoryLoading: noop,
    setPollError: noop, setResumed: noop, setLocalHistory: noop, setResumeBusy: noop, setFailure: noop,
    wakeSync: noop, setAdditionalChoices: noop,
    postAction: async (path, body) => { calls.push([path, body]); return { ok: true, value: view } },
    postPrompt: async body => { calls.push(['/prompt', body]); return { ok: true } },
  })
  return { result, calls: JSON.parse(JSON.stringify(calls)) }
}

test('before first send, each picker starts only an empty session and uses its advertised option', async () => {
  const part = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)))
  const code = [part('function normalizeConfigOptions(', '\n    /**'), part('const showConfigPicker =', 'const openConfigPicker ='),
    part('const startDraftSession =', 'const resumeTarget ='), part('const freshConfig =', 'const renderConfigPicker ='), 'prepareConfig'].join('\n')
  const noop = () => {}
  const choices = [{ name: 'First', value: 'one' }, { name: 'Second', value: 'two' }]
  const options = ['model', 'thought_level'].map(kind => ({ id: `agent-${kind}`, kind, currentValue: 'two', choices }))
  for (const [origin, kind] of [['model', 'model'], ['effort', 'thought_level'], ['effort', null]]) {
    const calls = []
    let menu, failure
    const prepare = runInNewContext(code, {
      canStartFromDraft: true, continuableSession: null, showingRecentHistory: false, pending: false,
      resumeBusy: false, historyViewBusy: false, pollError: null, localOpenInFlightRef: {}, revokedRef: {},
      allowDraftTransfer: () => true, launchDirectory: '/a', chosenAdditional: ['/b'], draftDirectory: '/a',
      setPending: noop, setFailure: e => { failure = e }, closeSessionMenu: noop, setMenu: m => { menu = m },
      wakeSync: noop, advanceStateEpoch: noop, setSnapshot: noop, setPollError: noop, setAdditionalChoices: noop,
      setResumed: noop, isChatView: () => true, t: k => k, configValue: o => o.currentValue, returnCaretRef: {},
      postAction: async (path, body) => {
        calls.push([path, body])
        return { ok: true, value: { phase: 'ready', directory: '/a', options: kind ? options : [] } }
      },
    })
    assert.equal(calls.length, 0)
    await prepare(origin)
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['/connect', { directory: '/a', additionalDirectories: ['/b'] }]])
    if (kind) {
      assert.equal(menu.optionId, `agent-${kind}`)
      assert.equal(menu.active, 1)
      assert.equal(menu.origin, origin)
    } else {
      assert.equal(menu, null)
      assert.equal(failure.code, 'config-option-unknown')
    }
  }
})

test('first send connects once, includes additional roots and uses the returned send fence', async () => {
  const { result, calls } = await sendFirst(null)
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [
    ['/connect', { directory: '/a', additionalDirectories: ['/b'] }],
    ['/prompt', { requestKey: 'key', sendFence: 'new', text: 'hello', attachments: [], expectSessionId: 's1', expectDirectory: '/a' }],
  ])
})

test('first send resumes the displayed conversation; mismatches, warnings and uncertain retries never send', async () => {
  const recent = { source: 'recent', historyId: 'h1', sessionId: 's1', directory: '/a' }
  const last = { ...recent, source: 'last', additionalDirectories: [] }
  assert.deepEqual((await sendFirst(recent)).calls.map(([path]) => path), ['/history/open', '/resume', '/prompt'])
  assert.deepEqual((await sendFirst(last)).calls.map(([path]) => path), ['/resume', '/prompt'])
  for (const [target, reply] of [[recent, { sessionId: 's2' }], [last, { resumeOptionsWarning: {} }],
    [null, { directory: '/b' }], [null, { phase: 'working' }], [null, { sendFence: '' }]]) {
    const { result, calls } = await sendFirst(target, reply)
    assert.equal(result.ok, false)
    assert.ok(!calls.some(([path]) => path === '/prompt'))
  }
  assert.deepEqual((await sendFirst(null, {}, { key: 'old', fence: 'old' })).calls, [])
})

test('approvals sit in the composer and submit the displayed request ID', () => {
  const composer = source.indexOf("className: 'dsh-agchat-composer', ref: composerRef")
  const approval = source.indexOf('h(PermissionCard,')
  const input = source.indexOf("className: 'dsh-agchat-card'")
  assert.ok(composer >= 0 && composer < approval && approval < input)
  assert.match(source.slice(approval, input), /disabled: pending \|\| stale/)
  assert.match(source.slice(approval, input), /requestId: permission\.id/)
  const transcript = source.slice(source.indexOf('function TranscriptEntry('), source.indexOf('function ChatPage('))
  assert.match(transcript, /entry\.approvals\.map\(receipt =>/)
})

test('working turns allow drafting, and Enter queues instead of sending', () => {
  const keydown = source.slice(source.indexOf('const onComposerKeyDown'), source.indexOf('const composerHint'))
  assert.match(keydown, /if \(event\.key !== 'Enter' \|\| event\.shiftKey\) return/)
  assert.match(keydown, /if \(working\) \{\s*queueDraft\(\)/)
  assert.match(keydown, /if \(canSend\) void send\(\)/)
  assert.match(keydown, /canSend = [\s\S]*?phase === 'ready'[\s\S]*?hasDraft/)
  assert.match(source, /disabled: \(!connected && !idleResumable && !canStartFromDraft\) \|\| viewing \|\| historyViewBusy,\s*placeholder:/)
  assert.match(source, /setText\(current => current === text \? '' : current\)/)
  assert.match(source, /const queueHint = readingFiles > 0/)
  assert.match(source, /queueHint === ''\s*\n\s*\? null\s*\n\s*: h\('div', \{\s*\n\s*id: draftWaitingId/)
})

test('permission cards number shown changes and warn before approving an incomplete batch', () => {
  const card = source.slice(source.indexOf('function PermissionCard('), source.indexOf("className: 'dsh-agchat-permission-actions'"))
  assert.match(card, /Array\.isArray\(tool\.diffs\)/)
  assert.match(card, /tool\.diffsTruncated === true \|\| diffs\.some\(diff => diff\.truncated === true\)/)
  assert.match(card, /t\('permission\.diffCount', \{ count: diffs\.length \}\)/)
  assert.match(card, /h\(ToolDiff, \{[\s\S]*?position: diffs\.length > 1 \? t\('permission\.diffPosition',[\s\S]*?initiallyOpen: index === 0/)
  assert.match(card, /incompletePreview[\s\S]*?t\('permission\.diffIncomplete'\)/)
  assert.match(card, /t\('permission\.diffWholeOperation'\)/)
  assert.match(card, /tool\.detail \? h\('pre', null, tool\.detail\)/)
  const actions = source.slice(source.indexOf("className: 'dsh-agchat-permission-actions'"), source.indexOf('function initialElicitationValues('))
  assert.match(actions, /'aria-describedby': hasPreviewNote \? previewNoteId : undefined/)
})
