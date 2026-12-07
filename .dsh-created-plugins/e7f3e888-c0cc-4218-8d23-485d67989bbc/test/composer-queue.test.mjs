import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Offline behaviour checks for the composer's second-message queue, drag/drop
 * attachments and the answer-image lightbox.
 *
 * The page is one classic browser script with no importable component, so the
 * queue decision and draft-merge math are delimited in client.js and executed
 * here directly; the rest pins the markup, CSS and Host request contracts that
 * make the behaviour observable. Nothing starts agy or touches a real session.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const regionStart = SOURCE.indexOf('// #region composer-queue')
const regionEnd = SOURCE.indexOf('// #endregion composer-queue')
assert.ok(regionStart >= 0 && regionEnd > regionStart, 'client.js must expose the composer-queue region')
const queue = new Function(
  `${SOURCE.slice(regionStart, regionEnd)}; return { queueAutoDecision, mergeQueuedText, mergeQueuedAttachments, queuePreviewText, normalizeQueueEdit, queueReasonKey, queueFailureReason, newSubmissionKey, sameSubmissionAttempt, submissionFingerprint, isAmbiguousSendFailure, isUncertainQueueReason }`,
)()

const styleMarker = 'const STYLE = `'
const styleStart = SOURCE.indexOf(styleMarker)
const styleEnd = SOURCE.indexOf('\n`', styleStart)
assert.ok(styleStart >= 0 && styleEnd > styleStart, 'client.js must carry one scoped STYLE block')
const CSS = SOURCE.slice(styleStart + styleMarker.length, styleEnd)

/**
 * Extract one rule from the scoped sheet.
 * @param {string} selector - exact selector before ` {`.
 * @returns {string} the rule, or an empty string when absent.
 */
function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped} \\{`).exec(CSS)
  if (match === null) return ''
  const from = match.index + match[0].indexOf(selector)
  const to = CSS.indexOf('}', from)
  return to < 0 ? '' : CSS.slice(from, to + 1)
}

const finishedTurn = { kind: 'agent', id: 'agent-1', at: 100, streaming: false, stopReason: 'end_turn' }
const base = {
  queued: {
    id: 'queue-1',
    status: 'queued',
    sessionId: 'session-a',
    directory: '/work/a',
    turnId: 'agent-1',
    turnAt: 100,
  },
  phase: 'ready',
  sessionId: 'session-a',
  directory: '/work/a',
  transcript: [finishedTurn],
  pending: false,
  permission: false,
  pollError: false,
  viewing: false,
  historyViewBusy: false,
}

/**
 * Run the pure decision against one variation of the base snapshot.
 * @param {object} overrides - fields to replace.
 * @returns {{action: string, reason?: string}} decision.
 */
function decide(overrides) {
  return queue.queueAutoDecision({ ...base, ...overrides })
}

test('only the exact newest end_turn auto-sends', () => {
  assert.deepEqual(decide({}), { action: 'send' })
  assert.deepEqual(decide({ transcript: [{ ...finishedTurn, streaming: true }] }), { action: 'wait' })
  assert.deepEqual(decide({ transcript: [{ ...finishedTurn, stopReason: 'cancelled' }] }), { action: 'hold', reason: 'cancelled' })
  assert.deepEqual(decide({ transcript: [{ ...finishedTurn, stopReason: 'error' }] }), { action: 'hold', reason: 'error' })
  assert.deepEqual(decide({ transcript: [{ ...finishedTurn, stopReason: 'max_tokens' }] }), { action: 'hold', reason: 'turn-changed' })
  assert.deepEqual(decide({ transcript: [{ ...finishedTurn, stopReason: null }] }), { action: 'hold', reason: 'turn-changed' })
})

test('a newer turn or a replayed transcript never auto-sends an old draft', () => {
  const newer = { kind: 'agent', id: 'agent-2', at: 200, streaming: false, stopReason: 'end_turn' }
  assert.deepEqual(decide({ transcript: [finishedTurn, newer] }), { action: 'hold', reason: 'turn-changed' })
  assert.deepEqual(decide({ transcript: [newer] }), { action: 'hold', reason: 'turn-changed' })
  assert.deepEqual(decide({ transcript: [] }), { action: 'hold', reason: 'turn-changed' })
  assert.deepEqual(decide({ queued: { ...base.queued, turnAt: null } }), { action: 'hold', reason: 'turn-changed' })
  assert.deepEqual(decide({ transcript: [{ ...finishedTurn, at: 101 }] }), { action: 'hold', reason: 'turn-changed' })
})

test('a session, workspace or page change holds instead of sending', () => {
  assert.deepEqual(decide({ sessionId: 'session-b' }), { action: 'hold', reason: 'session-changed' })
  assert.deepEqual(decide({ directory: '/work/b' }), { action: 'hold', reason: 'session-changed' })
  assert.deepEqual(decide({ phase: 'idle', sessionId: '', directory: '' }), { action: 'hold', reason: 'disconnected' })
  assert.deepEqual(decide({ phase: 'error' }), { action: 'hold', reason: 'disconnected' })
  assert.deepEqual(decide({ phase: 'connecting' }), { action: 'hold', reason: 'disconnected' })
})

test('busy, permission and stale states wait, never send', () => {
  for (const override of [
    { pending: true },
    { permission: true },
    { pollError: true },
    { historyViewBusy: true },
    { phase: 'working' },
  ]) {
    assert.deepEqual(decide(override), { action: 'wait' }, JSON.stringify(override))
  }
})

test('an opened history view holds the message before it can fire later', () => {
  assert.deepEqual(decide({ viewing: true }), { action: 'hold', reason: 'history' })
})

test('a held or sending slot is never re-evaluated', () => {
  assert.deepEqual(decide({ queued: { ...base.queued, status: 'held' } }), { action: 'none' })
  assert.deepEqual(decide({ queued: { ...base.queued, status: 'sending' } }), { action: 'none' })
  assert.deepEqual(decide({ queued: null }), { action: 'none' })
})

test('undo merges the queued draft above newer typing without losing either', () => {
  assert.equal(queue.mergeQueuedText('first', ''), 'first')
  assert.equal(queue.mergeQueuedText('', 'second'), 'second')
  assert.equal(queue.mergeQueuedText('first', 'second'), 'first\nsecond')
  assert.equal(queue.mergeQueuedText('first\n', 'second'), 'first\nsecond')
  assert.equal(queue.mergeQueuedText(null, 'second'), 'second')
  assert.equal(queue.mergeQueuedText('first', null), 'first')
})

test('undo merges attachments once, keeping the queued ones first', () => {
  const first = [{ key: 'a', name: 'a.png' }, { key: 'b', name: 'b.png' }]
  const second = [{ key: 'b', name: 'b.png' }, { key: 'c', name: 'c.png' }]
  assert.deepEqual(queue.mergeQueuedAttachments(first, second).map(item => item.key), ['a', 'b', 'c'])
  assert.deepEqual(queue.mergeQueuedAttachments(null, second), second)
  assert.deepEqual(queue.mergeQueuedAttachments(first, null), first)
})

test('the queued chip shows a bounded one-line preview', () => {
  assert.equal(queue.queuePreviewText({ text: '  one\n two  ' }, 'fallback'), 'one two')
  assert.equal(queue.queuePreviewText({ text: '', attachments: [{ name: 'a.png' }] }, 'fallback'), 'a.png')
  assert.equal(queue.queuePreviewText({ text: '', attachments: [] }, 'fallback'), 'fallback')
  assert.equal(queue.queuePreviewText(null, 'fallback'), 'fallback')
  const long = queue.queuePreviewText({ text: 'x'.repeat(200) }, 'fallback')
  assert.equal(long.length, 158)
  assert.ok(long.endsWith('…'))
})

test('the queue editor accepts text and never empties a text-only message', () => {
  const slot = { id: 'queue-1', text: 'first', attachments: [], status: 'queued' }
  assert.deepEqual(queue.normalizeQueueEdit('second', slot), { ok: true, text: 'second' })
  assert.deepEqual(queue.normalizeQueueEdit('  multi\nline  ', slot), { ok: true, text: '  multi\nline  ' })
  assert.deepEqual(queue.normalizeQueueEdit('', slot), { ok: false })
  assert.deepEqual(queue.normalizeQueueEdit('   ', slot), { ok: false })
  assert.deepEqual(queue.normalizeQueueEdit('', { ...slot, attachments: [{ key: 'a' }] }), { ok: true, text: '' })
  assert.deepEqual(queue.normalizeQueueEdit(null, slot), { ok: false })
  assert.deepEqual(queue.normalizeQueueEdit(undefined, slot), { ok: false })
})

test('the queued chip edits in place and holds auto-send while the editor is open', () => {
  const edit = SOURCE.slice(SOURCE.indexOf('const beginQueueEdit = '), SOURCE.indexOf('const onQueueEditKeyDown'))
  assert.match(edit, /queued === null \|\| queued\.status === 'sending'/, 'a sending slot cannot be edited')
  assert.match(edit, /setQueueEdit\(\{ id: queued\.id, text:/)
  assert.match(edit, /normalizeQueueEdit\(queueEdit\.text, queued\)/)
  assert.match(edit, /setQueued\(current => current !== null && current\.id === queued\.id/)
  assert.doesNotMatch(edit, /postAction\(/, 'editing is local-only and sends nothing by itself')

  const field = SOURCE.slice(SOURCE.indexOf('ref: queueEditRef'), SOURCE.indexOf('onKeyDown: onQueueEditKeyDown'))
  assert.match(field, /className: 'dsh-agchat-queued-input'/)
  assert.match(field, /value: queueEdit\.text/)
  assert.match(field, /onChange: \(event\) => setQueueEdit/)

  const keys = SOURCE.slice(SOURCE.indexOf('const onQueueEditKeyDown'), SOURCE.indexOf('/** Whether the composer may read dropped files'))
  assert.match(keys, /event\.key === 'Escape'/)
  assert.match(keys, /event\.key !== 'Enter' \|\| event\.shiftKey \|\| event\.altKey/)
  assert.match(keys, /isComposing/)
  assert.match(keys, /saveQueueEdit\(\)/)

  // A turn finishing mid-edit cannot dispatch the text being replaced.
  const auto = SOURCE.slice(SOURCE.indexOf("if (!visible || queued === null || queued.status !== 'queued') return"), SOURCE.indexOf('const hasDraft = '))
  assert.match(auto, /if \(queueEdit !== null\) return/)
  assert.match(auto, /submitQueued\(queued, true\)/)

  assert.match(SOURCE, /onClick: beginQueueEdit/)
  assert.match(SOURCE, /t\(\'queue\.save\'\)/)
  assert.match(SOURCE, /t\(\'queue\.cancelEdit\'\)/)
  assert.match(SOURCE, /const queueEditing = queued !== null && queueEdit !== null && queueEdit\.id === queued\.id/)
  assert.match(SOURCE, /const queueEditReady = queueEditValue !== null && queueEditValue\.ok === true/)
  assert.match(SOURCE, /disabled: !queueEditReady/)

  // The editor retires with its slot, and focus lands once per opened id.
  assert.match(SOURCE, /if \(queued !== null && queued\.id === queueEdit\.id && queued\.status !== 'sending'\) return/)
  assert.match(SOURCE, /\}, \[queueEditId\]\)/)
})

test('the queue editor keeps the chip tokens and mobile touch sizing', () => {
  assert.match(cssRule('.dsh-agchat-queued-input'), /background: var\(--dsw-alias-bg-base\)/)
  assert.match(cssRule('.dsh-agchat-queued-input'), /border:1px solid var\(--dsw-alias-border-l2\)/)
  assert.match(cssRule('.dsh-agchat-queued-input:focus-visible'), /focus-ring-color/)
  assert.match(cssRule('.dsh-agchat-queued[data-editing="true"]'), /align-items:flex-start/)
  assert.match(cssRule('.dsh-agchat-queued-edit'), /flex:1 1 240px/)
})

test('held reasons map to complete dictionary keys', () => {
  assert.equal(queue.queueReasonKey('cancelled'), 'queue.reason.cancelled')
  assert.equal(queue.queueReasonKey('error'), 'queue.reason.error')
  assert.equal(queue.queueReasonKey('disconnected'), 'queue.reason.disconnected')
  assert.equal(queue.queueReasonKey('session-changed'), 'queue.reason.session')
  assert.equal(queue.queueReasonKey('turn-changed'), 'queue.reason.turn')
  assert.equal(queue.queueReasonKey('history'), 'queue.reason.history')
  assert.equal(queue.queueReasonKey('possibly-sent'), 'queue.reason.possibly-sent')
  assert.equal(queue.queueReasonKey('busy'), 'queue.reason.busy')
  assert.equal(queue.queueReasonKey('not-connected'), 'queue.reason.disconnected')
  assert.equal(queue.queueReasonKey('anything-else'), 'queue.reason.generic')
})

test('a lost transport response is held as possibly sent, never retried', () => {
  assert.equal(queue.queueFailureReason('unreachable'), 'possibly-sent')
  assert.equal(queue.queueFailureReason('request'), 'possibly-sent')
  assert.equal(queue.queueFailureReason('internal'), 'possibly-sent')
  assert.equal(queue.queueFailureReason('timeout'), 'possibly-sent')
  assert.equal(queue.queueFailureReason('turn-changed'), 'turn-changed')
  assert.equal(queue.queueFailureReason('session-changed'), 'session-changed')
  assert.equal(queue.queueFailureReason(undefined), 'send-failed')
})

test('one submission key covers an exact draft retry but never a new or edited draft', () => {
  const first = queue.newSubmissionKey()
  const second = queue.newSubmissionKey()
  assert.equal(typeof first, 'string')
  assert.notEqual(first, second)
  assert.match(first, /^[A-Za-z0-9._:-]{1,128}$/)

  const attachment = { name: 'note.txt', mimeType: 'text/plain', data: 'aGVsbG8=' }
  const attempt = {
    key: first,
    text: 'same words',
    attachmentKeys: queue.submissionFingerprint([attachment]),
    fence: 'fence-1',
  }
  assert.equal(queue.sameSubmissionAttempt(attempt, 'same words', [attachment]), true)
  assert.equal(queue.sameSubmissionAttempt(attempt, 'same words', []), false)
  assert.equal(queue.sameSubmissionAttempt(attempt, 'different words', [attachment]), false)
  assert.equal(queue.sameSubmissionAttempt(attempt, 'same words', [{ ...attachment, name: 'other.txt' }]), false)
  assert.equal(queue.sameSubmissionAttempt(null, 'same words', [attachment]), false)

  // The dispatch payload has no draft key; equal name/type/length still matches.
  const payload = [{ name: 'note.txt', mimeType: 'text/plain', data: 'aGVsbG8=' }]
  const fromPayload = { key: first, text: 'same words', attachmentKeys: queue.submissionFingerprint(payload), fence: 'fence-1' }
  assert.equal(queue.sameSubmissionAttempt(fromPayload, 'same words', payload), true)

  assert.equal(queue.isAmbiguousSendFailure('unreachable'), true)
  assert.equal(queue.isAmbiguousSendFailure('timeout'), true)
  assert.equal(queue.isAmbiguousSendFailure('send-fence-stale'), false)
  assert.equal(queue.isAmbiguousSendFailure('not-connected'), false)

  for (const reason of ['possibly-sent', 'request-conflict', 'generic', null, undefined]) {
    assert.equal(queue.isUncertainQueueReason(reason), true, `${String(reason)} keeps its key`)
  }
  for (const reason of ['turn-changed', 'session-changed', 'send-fence-stale', 'disconnected', 'history', 'cancelled', 'error', 'busy', 'send-limit', 'not-connected']) {
    assert.equal(queue.isUncertainQueueReason(reason), false, `${reason} proves the prompt was not accepted`)
  }
})

test('fenced sends are bound to their session, workspace and connection fence', () => {
  const draft = SOURCE.slice(SOURCE.indexOf('const queueDraft = () =>'), SOURCE.indexOf('const submitQueued = async'))
  assert.match(draft, /requestKey: newSubmissionKey\(\)/)
  assert.match(draft, /sendFence: typeof snapshot\.sendFence === 'string' \? snapshot\.sendFence : ''/)
  const submit = SOURCE.slice(SOURCE.indexOf('const submitQueued = async'), SOURCE.indexOf('const undoQueued ='))
  assert.match(submit, /let sendFence = storedFence \?\?/)
  assert.match(submit, /const body = \{ requestKey, sendFence, text: item\.text, attachments: payload \}/)
  assert.match(submit, /body\.expectSessionId = item\.sessionId/)
  assert.match(submit, /body\.expectDirectory = item\.directory/)
  assert.match(submit, /if \(expected !== true && item\.status === 'held' && storedKey !== null\)/)
  assert.match(submit, /if \(wasUncertain\) \{/)
  assert.match(submit, /code: 'send-uncertain'/)
  assert.match(submit, /const wasUncertain = item\.status === 'held' && isUncertainQueueReason\(item\.reason\)/)
  assert.match(submit, /expected !== true && storedKey === null && wasUncertain/, 'a legacy uncertain slot needs explicit Undo')
  assert.match(submit, /reason: wasUncertain \? 'possibly-sent' : queueFailureReason/, 'a later refusal never overwrites uncertainty')
  assert.match(submit, /requestKey = newSubmissionKey\(\)\s+sendFence = currentFence/, 'a proven-unsent manual retry may start a new attempt')

  const dispatch = SOURCE.slice(SOURCE.indexOf('const dispatchPrompt = async'), SOURCE.indexOf('const sendQuestionReply'))
  assert.match(dispatch, /sendFence: target\.sendFence/)
  assert.match(dispatch, /expectSessionId: target\.sessionId/)
  assert.match(dispatch, /expectDirectory: target\.directory/)
  assert.match(dispatch, /remembered\.fence !== target\.sendFence/)
  assert.match(dispatch, /code: 'possibly-sent'/)
  assert.match(dispatch, /const idleTry = await postAction\('\/send'/)
  assert.match(dispatch, /viewingHistory !== null/)
  assert.match(dispatch, /recovered\.sessionId !== target\.sessionId \|\| recovered\.directory !== target\.directory/)
  assert.match(dispatch, /remember\(resumedTarget\.sendFence\)/)
  assert.match(dispatch, /firstTry\.error\?\.code !== 'not-connected'/)

  const edit = SOURCE.slice(SOURCE.indexOf('const saveQueueEdit = ()'), SOURCE.indexOf('const onQueueEditKeyDown'))
  assert.match(edit, /const uncertain = queued\.status === 'held' && isUncertainQueueReason\(queued\.reason\)/)
  assert.match(edit, /\.\.\.\(uncertain \? \{\} : \{ requestKey: newSubmissionKey\(\) \}\)/, 'an edited definitive refusal gets a new key')
})

test('the queue is one slot bound to the session, workspace and current turn', () => {
  const draft = SOURCE.slice(SOURCE.indexOf('const queueDraft = () =>'), SOURCE.indexOf('const submitQueued = async'))
  assert.match(draft, /if \(queued !== null\) \{/, 'a second message cannot silently replace the slot')
  assert.match(draft, /queue-full/)
  assert.match(draft, /queued\.status === 'held'\s*\n\s*\? \{ code: 'queue-held'/)
  assert.match(draft, /sessionId: snapshot\.sessionId/)
  assert.match(draft, /directory: connectedDirectory/)
  assert.match(draft, /turnId: turn\.id/)
  assert.match(draft, /turnAt: turn\.at/)
  assert.match(draft, /status: 'queued'/)
  assert.match(draft, /setQueued\(item\)/)
  assert.match(draft, /setText\(''\)/)
  assert.match(draft, /setAttachments\(\[\]\)/)
  assert.match(draft, /if \(readingFiles > 0\)/)
  assert.match(draft, /attach-reading/)
  assert.match(SOURCE, /const \[readingFiles, setReadingFiles\] = useState\(0\)/)
  assert.match(SOURCE, /setReadingFiles\(count => count \+ 1\)/)
  assert.match(SOURCE, /readingFiles === 0 && phase === 'ready'/)
  assert.match(SOURCE, /readingFiles > 0\s*\n\s*\? h\('div', \{\s*id: readingId/)
})

test('a stale poll or an already-requested cancel cannot queue a draft', () => {
  const draft = SOURCE.slice(SOURCE.indexOf('const queueDraft = () =>'), SOURCE.indexOf('const submitQueued = async'))
  assert.match(draft, /if \(pollError !== null\) \{/)
  assert.match(draft, /queue-stale/)
  assert.match(draft, /if \(snapshot\.cancelRequested === true\) \{/)
  assert.match(draft, /queue-cancelling/)
  assert.match(SOURCE, /const cancelRequested = snapshot !== null && snapshot\.cancelRequested === true/)
  assert.match(SOURCE, /cancelRequested === false/)
})

test('auto-send carries the atomic session/turn/time expectation and never retries', () => {
  const submit = SOURCE.slice(SOURCE.indexOf('const submitQueued = async'), SOURCE.indexOf('const undoQueued ='))
  assert.match(submit, /body\.expectSessionId = item\.sessionId\s+body\.expectDirectory = item\.directory\s+if \(expected === true\)/, 'both automatic and manual dispatch are fenced to the original conversation')
  assert.match(submit, /body\.expectTurnId = item\.turnId/)
  assert.match(submit, /body\.expectTurnAt = item\.turnAt/)
  assert.match(submit, /if \(result\.ok === true\)/)
  assert.match(submit, /status: 'held'/, 'a refusal becomes explicit Send/Undo')
  assert.match(submit, /advanceStateEpoch\(\)/)
  assert.doesNotMatch(submit, /setTimeout|setInterval/, 'there is no background retry')
  const effect = SOURCE.slice(SOURCE.indexOf("if (!visible || queued === null || queued.status !== 'queued') return"), SOURCE.indexOf('const hasDraft ='))
  assert.match(effect, /queueAutoDecision\(\{/)
  assert.match(effect, /if \(queueAutoRef\.current === queued\.id\) return/)
  assert.match(effect, /queueAutoRef\.current = queued\.id/)
  assert.match(effect, /submitQueued\(queued, true\)/)
  assert.match(effect, /status: 'held', reason: decision\.reason/)
})

test('undo restores both text and attachments; a held message can be sent explicitly', () => {
  const undo = SOURCE.slice(SOURCE.indexOf('const undoQueued = () =>'), SOURCE.indexOf('const canAcceptFiles'))
  assert.match(undo, /mergeQueuedText\(item\.text, text\)/)
  assert.match(undo, /mergeQueuedAttachments\(item\.attachments, attachments\)/)
  assert.match(undo, /setQueued\(null\)/)
  assert.match(undo, /attachment-restored-overflow/)
  assert.match(undo, /nextAttachments\.length > limits\.maxAttachments/)
  assert.match(SOURCE, /onClick: \(\) => void submitQueued\(queued, false\)/, 'the held Send action does not require the original turn to have completed normally')
  assert.match(SOURCE, /className: 'dsh-agchat-queued'/)
  assert.match(SOURCE, /t\('queue\.undo'\)/)
  assert.match(SOURCE, /const withinAttachmentLimit = attachments\.length <= limits\.maxAttachments/)
  assert.match(SOURCE, /const queuedSessionMatches = queued === null/)
  assert.match(SOURCE, /snapshot\.sessionId === queued\.sessionId/)
  assert.match(SOURCE, /connectedDirectory === queued\.directory/)
})

test('files dropped on the card reuse the picker validation and show a target', () => {
  const drop = SOURCE.slice(SOURCE.indexOf('const onComposerDragEnter'), SOURCE.indexOf('const onComposerKeyDown'))
  assert.match(drop, /hasDraggedFiles/)
  assert.match(drop, /event\.preventDefault\(\)/)
  assert.match(drop, /dragDepthRef\.current/)
  assert.match(drop, /void queueFiles\(files\)/)
  assert.match(drop, /attachReason !== null/)
  // Files always cancel navigation; a text drop is left to the browser.
  const dropBody = drop.slice(drop.indexOf('const onComposerDrop'))
  assert.ok(dropBody.indexOf('files.length === 0 && !hasDraggedFiles(event)') < dropBody.indexOf('event.preventDefault()'))
  assert.ok(dropBody.indexOf('event.preventDefault()') < dropBody.indexOf('if (!canAcceptFiles()'))
  assert.match(SOURCE, /onDragEnter: onComposerDragEnter/)
  assert.match(SOURCE, /onDragOver: onComposerDragOver/)
  assert.match(SOURCE, /onDragLeave: onComposerDragLeave/)
  assert.match(SOURCE, /onDrop: onComposerDrop/)
  assert.match(SOURCE, /'data-dragging': dragging \? 'true' : undefined/)
  assert.match(SOURCE, /className: 'dsh-agchat-drop-hint'/)
  assert.match(SOURCE, /t\('drop\.hint'\)/)
  assert.match(SOURCE, /const onPageDragOver = \(event\) =>/)
  assert.match(SOURCE, /const onPageDrop = \(event\) =>/)
  assert.match(SOURCE, /onDragOver: onPageDragOver/)
  assert.match(SOURCE, /onDrop: onPageDrop/)
  assert.match(SOURCE, /event\.stopPropagation\(\)/)
  assert.match(SOURCE, /window\.addEventListener\('dragend', reset\)/)
  assert.match(SOURCE, /window\.addEventListener\('drop', reset, true\)/)
  assert.match(SOURCE, /window\.addEventListener\('blur', reset\)/)
  assert.match(SOURCE, /document\.addEventListener\('visibilitychange', onVisibility\)/)
})

test('dropped files are bounded and cannot land in another workspace', () => {
  const read = SOURCE.slice(SOURCE.indexOf('const queueFiles = async'), SOURCE.indexOf('const addFiles = async'))
  assert.match(read, /const room = Math\.max\(0, limits\.maxAttachments - attachments\.length\)/)
  assert.match(read, /const candidates = files\.slice\(0, room\)/)
  assert.match(read, /files\.length > candidates\.length/)
  assert.match(read, /attachment-truncated/)
  assert.match(read, /const identity = stateIdentityRef\.current/)
  assert.match(read, /current\.sessionId !== identity\.sessionId \|\| current\.directory !== identity\.directory/)
  assert.match(read, /attachment-session-changed/)
  assert.match(read, /finally \{/)
})

test('the composer exposes queue actions while a turn runs', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-send dsh-agchat-queue'/)
  assert.match(SOURCE, /title: queueButtonTitle/)
  assert.match(SOURCE, /const queueButtonTitle = canQueue/)
  assert.match(SOURCE, /\? t\('queue\.action'\)\s*: queued !== null\s*\? t\(queued\.status === 'held' \? 'queue\.heldFull' : 'queue\.full'\)/)
  assert.match(SOURCE, /t\('queue\.wait\.sending'\)/)
  assert.match(SOURCE, /t\('queue\.wait\.stale'\)/)
  assert.match(SOURCE, /t\('queue\.wait\.cancelling'\)/)
  assert.match(SOURCE, /t\('queue\.wait\.limit', \{ max: limits\.maxAttachments \}\)/)
  assert.match(SOURCE, /if \(working\) \{\s*queueDraft\(\)/)
  assert.match(SOURCE, /enterKeyHint: working \? 'enter' : 'send'/)
  assert.match(SOURCE, /t\('draft\.waiting'\)/)
  assert.match(SOURCE, /canQueue\s*\n\s*\? h\('div', \{ id: draftWaitingId/)
  assert.match(SOURCE, /aria-describedby': readingFiles > 0/)
  assert.match(SOURCE, /aria-label': queueButtonTitle/)
})

test('the queue chip, drop target and image lightbox have themed styles', () => {
  assert.match(cssRule('.dsh-agchat-queued'), /display:flex/)
  assert.match(cssRule('.dsh-agchat-queued'), /var\(--dsw-alias-border-l1\)/)
  assert.match(cssRule('.dsh-agchat-queued[data-status="held"]'), /state-warn-primary/)
  assert.match(cssRule('.dsh-agchat-queued-text'), /text-overflow:ellipsis/)
  assert.match(cssRule('.dsh-agchat-send-group'), /display:flex/)
  assert.match(cssRule('.dsh-agchat-drop-hint'), /position:absolute/)
  assert.match(cssRule('.dsh-agchat-drop-hint'), /state-business-primary/)
  assert.match(cssRule('.dsh-agchat-image'), /cursor:zoom-in/)
  assert.match(cssRule('.dsh-agchat-image:focus-visible'), /focus-ring-color/)
  const coarse = CSS.slice(CSS.indexOf('@media (pointer: coarse) {'), CSS.indexOf('@media (max-width: 600px) {'))
  assert.match(coarse, /\.dsh-agchat-queued button \{ min-height:44px; \}/)
})

test('answer images open the existing lightbox and stay safe without a handler', () => {
  const transcript = SOURCE.slice(SOURCE.indexOf('function TranscriptEntry('), SOURCE.indexOf('function ChatPage('))
  assert.match(transcript, /onPreviewImage/)
  assert.match(transcript, /typeof onPreviewImage === 'function'/)
  assert.match(transcript, /className: 'dsh-agchat-image'/)
  assert.match(transcript, /onClick: \(\) => onPreviewImage\(image, index\)/)
  assert.match(transcript, /h\('span', \{ key, className: 'dsh-agchat-image' \}, img\)/, 'no-handler snapshots render a plain image')
  assert.match(SOURCE, /onPreviewImage: \(image, index\) => \{/)
  assert.match(SOURCE, /openPreviewImage\(\{\s*name: t\('attach\.answerImage'/)
  assert.match(SOURCE, /className: 'dsh-agchat-lightbox'/)
  assert.match(SOURCE, /const openPreviewImage = \(next, trigger\) => \{/)
  assert.match(SOURCE, /const closePreviewImage = \(\) => setPreviewImage\(null\)/)
  assert.match(SOURCE, /previewTriggerRef\.current = active/)
  assert.match(SOURCE, /ref: previewCloseRef/)
  assert.match(SOURCE, /onKeyDown: onPreviewKeyDown/)
  assert.match(SOURCE, /const onPreviewKeyDown = \(event\) => \{/)
  assert.match(SOURCE, /event\.shiftKey && document\.activeElement === first/)
  assert.match(SOURCE, /document\.contains\(trigger\)/)
})

test('draft images appear inside the card and have separate preview and remove buttons', () => {
  const beforeCard = SOURCE.search(/className: 'dsh-agchat-card',\s*ref: cardRef/)
  const afterCard = SOURCE.indexOf('viewing ? null : renderComposerDock()', beforeCard)
  assert.ok(beforeCard >= 0 && afterCard > beforeCard)
  const card = SOURCE.slice(beforeCard, afterCard)
  assert.match(card, /className: 'dsh-agchat-draft-attachments'[\s\S]*?className: 'dsh-agchat-input'/)
  assert.match(card, /openPreviewImage\(\{ name: attachment\.name, src \}, event\.currentTarget\)/)
  assert.match(card, /onRemove: \(event\) => \{\s*setAttachments\(current => current\.filter\(candidate => candidate\.key !== attachment\.key\)\)/)
  assert.match(card, /if \(event\.detail === 0 \|\| !hasCoarsePointer\(\)\) textareaRef\.current\?\.focus/)
  assert.match(card, /disabled: pending \|\| resumeBusy \|\| historyViewBusy/)
  const chip = SOURCE.slice(SOURCE.indexOf('function AttachmentChip('), SOURCE.indexOf('let markdownRenderer'))
  assert.match(chip, /type: 'button',\s*className: 'dsh-agchat-attachment-preview'[\s\S]*?onClick: props\.onPreview/)
  assert.match(chip, /type: 'button',\s*className: 'dsh-agchat-draft-image-remove'[\s\S]*?onClick: props\.onRemove/)
  assert.match(cssRule('.dsh-agchat-draft-image-remove'), /position:absolute; top:3px; right:3px;/)
  assert.match(cssRule('.dsh-agchat-draft-attachments'), /max-height:clamp\(calc\(var\(--dsh-agchat-draft-tile\) \+ 6px\),[^;]+; overflow-y:auto/)
  assert.match(SOURCE, /attachments\.some\(item => !previous\.some\(old => old\.key === item\.key\)\)[\s\S]*?tray\.scrollTop = tray\.scrollHeight/)
  assert.equal(SOURCE.match(/className: 'dsh-agchat-draft-attachments'/g)?.length, 1)
})

test('paste only updates the draft and Enter and Send submit its text and attachments together', () => {
  const paste = SOURCE.slice(SOURCE.indexOf('const onComposerPaste ='), SOURCE.indexOf('const dispatchPrompt ='))
  assert.match(paste, /!connected && !idleResumable/)
  assert.match(paste, /if \(files\.length === 0\) return\s*event\.preventDefault\(\)/, 'text paste stays native')
  assert.match(paste, /void queueFiles\(files\)/)
  assert.doesNotMatch(paste, /dispatchPrompt|postAction|\bsend\(/)
  const send = SOURCE.slice(SOURCE.indexOf('const send = async'), SOURCE.indexOf('const queueDraft ='))
  assert.match(send, /if \(!canSend \|\| readingRef\.current > 0\) return/)
  assert.match(send, /const payload = attachments\.map\(attachment => \(\{\s*name: attachment\.name,\s*mimeType: attachment\.mimeType,\s*data: attachment\.data,/)
  assert.match(send, /await dispatchPrompt\(text, payload, promptAttemptRef, resumeOptionsAck\)/)
  assert.match(send, /result\.ok === true[\s\S]*?setAttachments\(current => current\.filter\(attachment => !submittedKeys\.has\(attachment\.key\)\)\)/)
  assert.match(SOURCE, /event\.key !== 'Enter' \|\| event\.shiftKey[\s\S]*?if \(canSend\) void send\(\)/)
  assert.match(SOURCE, /disabled: !canSend \|\| resumeOptionsWarning !== null,\s*onClick: \(\) => void send\(\)/)
})

test('held wording, reading guards and page drop effects stay explicit', () => {
  assert.match(SOURCE, /t\(queued\.status === 'held' \? 'queue\.heldFull' : 'queue\.full'\)/)
  assert.match(SOURCE, /code: 'queue-held'/)
  assert.match(SOURCE, /const canAcceptFiles = \(\) => connected && !viewing && !historyViewBusy/)
  assert.match(SOURCE, /&& pending === false && readingFiles === 0/)
  assert.match(SOURCE, /if \(readingRef\.current > 0\) \{/)
  assert.match(SOURCE, /readingRef\.current \+= 1/)
  assert.match(SOURCE, /readingRef\.current = Math\.max\(0, readingRef\.current - 1\)/)
  assert.match(SOURCE, /code: pending \|\| readingFiles > 0 \? 'attachment-busy' : 'attachment-unavailable'/)
  assert.ok(SOURCE.indexOf('event.stopPropagation()', SOURCE.indexOf('const onComposerDragOver')) < SOURCE.indexOf("event.dataTransfer.dropEffect = canAcceptFiles()", SOURCE.indexOf('const onComposerDragOver')))
  assert.match(SOURCE, /event\.dataTransfer\.dropEffect = 'none'/)
  assert.match(SOURCE, /if \(event\.key === 'Tab'\) \{/)
  assert.match(SOURCE, /Clicking the title or image can move focus to the body/)
})

test('both dictionaries carry every new queue, drop, image and error string', () => {
  for (const key of [
    'queue.queued',
    'queue.sending',
    'queue.held',
    'queue.action',
    'queue.send',
    'queue.undo',
    'queue.edit',
    'queue.editAction',
    'queue.save',
    'queue.cancelEdit',
    'queue.editing',
    'queue.full',
    'queue.heldFull',
    'queue.wait',
    'queue.wait.sending',
    'queue.wait.stale',
    'queue.wait.cancelling',
    'queue.wait.limit',
    'queue.attachmentsOnly',
    'queue.reason.cancelled',
    'queue.reason.error',
    'queue.reason.disconnected',
    'queue.reason.session',
    'queue.reason.turn',
    'queue.reason.history',
    'queue.reason.possibly-sent',
    'queue.reason.busy',
    'queue.reason.send-limit',
    'queue.reason.generic',
    'queue.undoOverflow',
    'drop.hint',
    'drop.outside',
    'attach.reading',
    'attach.truncated',
    'attach.answerImage',
    'error.queue-full',
    'error.queue-held',
    'error.queue-turn',
    'error.queue-busy',
    'error.queue-stale',
    'error.queue-cancelling',
    'error.attach-reading',
    'error.attachment-unavailable',
    'error.attachment-busy',
    'error.attachment-truncated',
    'error.attachment-session-changed',
    'error.drop-outside',
    'error.attachment-restored-overflow',
    'error.session-changed',
    'error.send-fence-stale',
    'error.send-limit',
    'error.request-conflict',
    'error.possibly-sent',
    'error.send-uncertain',
  ]) {
    const hits = [...SOURCE.matchAll(new RegExp(`'${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}':`, 'g'))]
    assert.equal(hits.length, 2, `${key} must exist in en and zh`)
  }
})
