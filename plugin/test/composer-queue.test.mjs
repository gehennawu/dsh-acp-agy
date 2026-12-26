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
  `${SOURCE.slice(regionStart, regionEnd)}; return { queueAutoDecision, mergeQueuedText, mergeQueuedAttachments, queuePreviewText, normalizeQueueEdit, queueReasonKey, queueFailureReason, newSubmissionKey, sameSubmissionAttempt, submissionFingerprint, isAmbiguousSendFailure, isUncertainQueueReason, agentTurnOrigin, latestAgentTurnOrigin, reorderQueueItem }`,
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

test('steered segments keep a queued follow-up bound to the original turn origin', () => {
  const steered = { kind: 'agent', id: 'agent-2', at: 200, originId: 'agent-1', originAt: 100, streaming: false, stopReason: 'end_turn' }
  assert.deepEqual(decide({ transcript: [finishedTurn, steered] }), { action: 'send' })
  assert.deepEqual(decide({ transcript: [finishedTurn, { ...steered, streaming: true }] }), { action: 'wait' })
  assert.deepEqual(decide({ transcript: [finishedTurn, { ...steered, stopReason: 'cancelled' }] }), { action: 'hold', reason: 'cancelled' })
  const other = { kind: 'agent', id: 'agent-3', at: 300, originId: 'agent-3', originAt: 300, streaming: false, stopReason: 'end_turn' }
  assert.deepEqual(decide({ transcript: [finishedTurn, steered, other] }), { action: 'hold', reason: 'turn-changed' })
})

test('reorderQueueItem moves non-sending queued items up and down without touching sending items', () => {
  const items = [
    { id: 'q1', status: 'sending' },
    { id: 'q2', status: 'queued' },
    { id: 'q3', status: 'queued' },
  ]
  assert.deepEqual(queue.reorderQueueItem(items, 'q3', -1).map(i => i.id), ['q1', 'q3', 'q2'])
  assert.deepEqual(queue.reorderQueueItem(items, 'q2', 1).map(i => i.id), ['q1', 'q3', 'q2'])
  assert.deepEqual(queue.reorderQueueItem(items, 'q2', -1).map(i => i.id), ['q1', 'q2', 'q3'], 'never swaps over a sending item')
  assert.deepEqual(queue.reorderQueueItem(items, 'q1', 1).map(i => i.id), ['q1', 'q2', 'q3'], 'never moves a sending item')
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
  assert.match(edit, /target === null \|\| target === undefined \|\| target\.status === 'sending'/, 'a sending item cannot be edited')
  assert.match(edit, /draftStore\.holdQueueEdit\(target\.id, viewId\)/, 'the editor pauses auto-send in the shared store')
  assert.match(edit, /setQueueEdit\(\{ id: target\.id, text:/)
  assert.match(edit, /normalizeQueueEdit\(queueEdit\.text, target\)/)
  assert.match(edit, /setQueue\(current => current\.map\(item => \(item\.id === target\.id/)
  assert.doesNotMatch(edit, /postAction\(/, 'editing is local-only and sends nothing by itself')

  const field = SOURCE.slice(SOURCE.indexOf('ref: queueEditRef'), SOURCE.indexOf('onKeyDown: onQueueEditKeyDown'))
  assert.match(field, /className: 'dsh-agchat-queued-input'/)
  assert.match(field, /value: queueEdit\.text/)
  assert.match(field, /onChange: \(event\) => setQueueEdit/)

  const keys = SOURCE.slice(SOURCE.indexOf('const onQueueEditKeyDown'), SOURCE.indexOf('/** Whether the composer may read dropped files'))
  assert.match(keys, /isComposingKey\(event\)/, 'a composing IME owns Escape and Enter')
  assert.ok(keys.indexOf('isComposingKey(event)') < keys.indexOf("event.key === 'Escape'"), 'the IME guard runs before Escape can cancel the edit')
  assert.match(keys, /event\.key === 'Escape'/)
  assert.match(keys, /event\.key !== 'Enter' \|\| event\.shiftKey \|\| event\.altKey/)
  assert.match(keys, /isComposing/)
  assert.match(keys, /saveQueueEdit\(\)/)

  // A turn finishing mid-edit cannot dispatch the text being replaced.
  const auto = SOURCE.slice(SOURCE.indexOf("if (!visible || queued === null || queued.status !== 'queued') return"), SOURCE.indexOf('const hasDraft = '))
  assert.match(auto, /if \(queueEdit !== null\) return/)
  assert.match(auto, /submitQueued\(queued, true\)/)

  assert.match(SOURCE, /onClick: \(\) => beginQueueEdit\(item\)/)
  assert.match(SOURCE, /t\(\'queue\.save\'\)/)
  assert.match(SOURCE, /t\(\'queue\.cancelEdit\'\)/)
  assert.match(SOURCE, /item\.status === 'held' \? 'queue\.editingHeld' : 'queue\.editing'/, 'the chip states that auto-send is paused while editing')
  assert.match(SOURCE, /queue\.editingPaused/)
  assert.match(SOURCE, /const itemEditing = queueEdit !== null && queueEdit\.id === item\.id/)
  assert.match(SOURCE, /const itemEditReady = itemEditValue !== null && itemEditValue\.ok === true/)
  assert.match(SOURCE, /disabled: !itemEditReady/)

  // The editor retires with its item, and focus lands once per opened id.
  assert.match(SOURCE, /if \(editingItem !== undefined && editingItem\.status !== 'sending'\) return/)
  assert.match(SOURCE, /\}, \[queueEditId\]\)/)
})

test('escaping or cancelling an edit keeps the text but stops auto-send', () => {
  const cancel = SOURCE.slice(SOURCE.indexOf('const cancelQueueEdit = '), SOURCE.indexOf('const removeQueued = '))
  const apply = new Function('list', 'reason', `
    const viewId = 'panel', queueHoldRef = {current:{id:'one', reason}}
    const setQueue = update => { list = update(list) }
    const draftStore = {releaseQueueEdit() {}}, setQueueRemoveArmedId = () => {}, setQueueEdit = () => {}
    ${cancel}; cancelQueueEdit(); return list`)
  const slot = { id: 'one', status: 'queued', text: 'draft', attachments: [{ name: 'a' }] }
  for (const reason of ['edit', 'remove']) {
    assert.deepEqual(apply([slot], reason), [{ ...slot, status: 'held', reason: 'edit-cancelled' }])
    const replaced = { ...slot, id: 'another' }
    assert.deepEqual(apply([replaced], reason), [replaced])
    const uncertain = { ...slot, status: 'held', reason: 'possibly-sent' }
    assert.deepEqual(apply([uncertain], reason), [uncertain])
  }
  assert.match(cancel, /item\.status === 'queued'/)
  assert.match(cancel, /status: 'held', reason: 'edit-cancelled'/, 'the original text waits for an explicit decision')
  assert.match(cancel, /setQueueEdit\(null\)/)
  assert.match(cancel, /draftStore\.releaseQueueEdit\(viewId\)/)
  assert.doesNotMatch(cancel, /submitQueued|postAction/, 'closing the editor sends nothing')
  assert.match(SOURCE, /queue\.reason\.edit-cancelled/)
})

test('a normal finished turn turns Save into Save and send through the same safety check', () => {
  assert.match(SOURCE, /const itemSaveSends = isHead && itemEditing/)
  assert.match(SOURCE, /queueDecisionFor\(item\)\.action === 'send'/)
  assert.match(SOURCE, /const queueDecisionFor = \(slot\) => snapshot === null \? \{ action: 'none' \} : queueAutoDecision\(\{/)
  // The effect and the label read the same decision, so the label cannot
  // promise a send that the auto-send path would refuse.
  assert.match(SOURCE, /const decision = queueDecisionFor\(queued\)/)
  assert.match(SOURCE, /itemSaveSends \? t\('queue\.saveAndSend'\) : t\('queue\.save'\)/)
  assert.match(SOURCE, /t\('queue\.editTurnDone'\)/)
  assert.match(SOURCE, /t\('queue\.editingPaused'\)/)
})

test('the queued chip can be removed without merging it into the draft', () => {
  const remove = SOURCE.slice(SOURCE.indexOf('const removeQueued = '), SOURCE.indexOf('const saveQueueEdit = '))
  assert.match(remove, /item === null \|\| item === undefined \|\| item\.status === 'sending'/)
  assert.match(remove, /if \(queueRemoveArmedId !== item\.id\) \{[\s\S]*?draftStore\.holdQueueEdit\(item\.id, viewId\)[\s\S]*?setQueueRemoveArmedId\(item\.id\)[\s\S]*?return/, 'the first click pauses auto-send and only arms the destructive removal')
  assert.match(remove, /code: 'queue-edit-busy'/, 'another panel editing the item blocks arming the removal')
  assert.match(remove, /queueHoldRef\.current = \{ id: item\.id, reason: 'remove' \}/)
  assert.match(remove, /if \(!draftStore\.holdQueueEdit\(item\.id, viewId\)\)/, 'arming pauses auto-send through the shared store')
  assert.match(remove, /if \(queueAutoRef\.current === item\.id\) queueAutoRef\.current = null/)
  assert.match(remove, /draftStore\.clearAutoQueue\(item\.id\)/)
  assert.match(remove, /draftStore\.releaseQueueEdit\(viewId\)/)
  assert.match(remove, /setQueue\(current => current\.filter\(entry => entry\.id !== item\.id\)\)/)
  assert.match(remove, /setQueueRemoveArmedId\(null\)/)
  assert.doesNotMatch(remove, /mergeQueuedText|mergeQueuedAttachments/, 'removing discards instead of merging')
  assert.match(SOURCE, /className: 'dsh-agchat-button dsh-agchat-queued-remove'/)
  assert.match(SOURCE, /'data-armed': itemRemoveArmed \? 'true' : undefined/)
  assert.match(SOURCE, /t\('queue\.removeTitle'\)/)
  assert.match(SOURCE, /t\('queue\.removeConfirmTitle'\)/)
  assert.match(SOURCE, /t\('queue\.removeConfirm'\)/)
  assert.match(SOURCE, /itemRemoveArmed\s*\n\s*\? t\('queue\.removeArmed'\)/, 'the chip states that auto-send is paused while removal awaits confirmation')
  assert.match(SOURCE, /itemHoldElsewhere\s*\n\s*\? t\('queue\.pausedElsewhere'\)/, 'a sibling panel reads the shared pause instead of claiming auto-send')
  assert.match(SOURCE, /onClick: \(event\) => removeQueued\(item, event\)/)
  // The confirmation never carries over to another item or into an edit.
  assert.match(SOURCE, /const \[queueRemoveArmedId, setQueueRemoveArmedId\] = useState\(null\)/)
  assert.match(SOURCE, /setQueueRemoveArmedId\(null\)\s*\n\s*\}\s*\n\s*\}, \[queueIdsKey, queueEditId\]\)/)
})

test('unmounting a panel mid-edit settles the slot instead of unpausing it', () => {
  const cleanup = SOURCE.slice(SOURCE.indexOf('// A panel that unmounts mid-edit'), SOURCE.indexOf('// Focus the queue editor'))
  assert.match(cleanup, /const hold = queueHoldRef\.current/)
  assert.match(cleanup, /item\.status === 'queued'/)
  assert.match(cleanup, /status: 'held', reason: 'edit-cancelled'/, 'no other panel may send the held text')
  assert.match(cleanup, /draftStore\.releaseQueueEdit\(viewId\)/)
  assert.ok(
    cleanup.indexOf('setQueue(') < cleanup.indexOf('draftStore.releaseQueueEdit(viewId)'),
    'settle first, release second, so no panel sees an unheld queued item',
  )
})

test('an explicit send releases this panel hold and refuses a sibling panel edit', () => {
  const submit = SOURCE.slice(SOURCE.indexOf('const submitQueued = async'), SOURCE.indexOf('const storedKey'))
  assert.match(submit, /draftStore\.releaseQueueEdit\(viewId\)/)
  assert.match(submit, /if \(draftStore\.getQueueEditHoldId\(\) === item\.id\)/)
  assert.match(submit, /code: 'queue-edit-busy'/)
  assert.ok(
    submit.indexOf('draftStore.releaseQueueEdit(viewId)') < submit.indexOf('getQueueEditHoldId()'),
    'releasing this panel hold cannot leave its own armed removal blocking Send',
  )
})

test('typing while the queue is full shows the reason beside the composer', () => {
  assert.match(SOURCE, /const queueHint = readingFiles > 0/)
  assert.match(SOURCE, /working && hasDraft && queueFull/)
  assert.match(SOURCE, /t\('queue\.fullLimit', \{ max: MAX_QUEUED_MESSAGES \}\)/)
  assert.match(SOURCE, /queueHint === ''\s*\n\s*\? null\s*\n\s*: h\('div', \{\s*\n\s*id: draftWaitingId,\s*\n\s*className: 'dsh-agchat-draft-waiting',\s*\n\s*role: 'status'/)
})

test('the queue editor keeps the chip tokens and mobile touch sizing', () => {
  assert.match(cssRule('.dsh-agchat-queued-input'), /background: var\(--dsw-alias-bg-base\)/)
  assert.match(cssRule('.dsh-agchat-queued-input'), /border:1px solid var\(--dsw-alias-border-l2\)/)
  assert.match(cssRule('.dsh-agchat-queued-input:focus-visible'), /focus-ring-color/)
  assert.match(cssRule('.dsh-agchat-queued[data-editing="true"]'), /align-items:flex-start/)
  assert.match(cssRule('.dsh-agchat-queued-main.dsh-agchat-queued-edit'), /flex:1 1 240px/, 'only the editor, not its trigger, expands')
})

test('held reasons map to complete dictionary keys', () => {
  assert.equal(queue.queueReasonKey('cancelled'), 'queue.reason.cancelled')
  assert.equal(queue.queueReasonKey('error'), 'queue.reason.error')
  assert.equal(queue.queueReasonKey('disconnected'), 'queue.reason.disconnected')
  assert.equal(queue.queueReasonKey('session-changed'), 'queue.reason.session')
  assert.equal(queue.queueReasonKey('turn-changed'), 'queue.reason.turn')
  assert.equal(queue.queueReasonKey('history'), 'queue.reason.history')
  assert.equal(queue.queueReasonKey('edit-cancelled'), 'queue.reason.edit-cancelled')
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

  // Replacing an image with the same name and byte count is still a new attempt.
  const payload = [{ name: 'note.txt', mimeType: 'text/plain', data: 'aGVsbG8=' }]
  const fromPayload = { key: first, text: 'same words', attachmentKeys: queue.submissionFingerprint(payload), fence: 'fence-1' }
  assert.equal(queue.sameSubmissionAttempt(fromPayload, 'same words', payload), true)
  assert.equal(queue.sameSubmissionAttempt(fromPayload, 'same words', [{ ...attachment, data: 'd29ybGQ=' }]), false)

  assert.equal(queue.isAmbiguousSendFailure('unreachable'), true)
  assert.equal(queue.isAmbiguousSendFailure('timeout'), true)
  assert.equal(queue.isAmbiguousSendFailure('send-fence-stale'), false)
  assert.equal(queue.isAmbiguousSendFailure('not-connected'), false)

  for (const reason of ['possibly-sent', 'request-conflict', 'generic', null, undefined]) {
    assert.equal(queue.isUncertainQueueReason(reason), true, `${String(reason)} keeps its key`)
  }
  for (const reason of ['turn-changed', 'session-changed', 'send-fence-stale', 'disconnected', 'history', 'edit-cancelled', 'cancelled', 'error', 'busy', 'send-limit', 'not-connected']) {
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
  assert.match(dispatch, /if \(!connected\) \{\s*if \(remembered !== null\) return fenceChanged/)
  assert.match(dispatch, /viewingHistory !== null/)
  assert.match(dispatch, /recovered\.sessionId !== target\.sessionId \|\| recovered\.directory !== target\.directory/)
  assert.match(dispatch, /remember\(resumedTarget\.sendFence\)/)
  assert.match(dispatch, /firstTry\.error\?\.code !== 'not-connected'/)

  const edit = SOURCE.slice(SOURCE.indexOf('const saveQueueEdit = ()'), SOURCE.indexOf('const onQueueEditKeyDown'))
  assert.match(edit, /const uncertain = target\.status === 'held' && isUncertainQueueReason\(target\.reason\)/)
  assert.match(edit, /\.\.\.\(uncertain \? \{\} : \{ requestKey: newSubmissionKey\(\) \}\)/, 'an edited definitive refusal gets a new key')
})

test('the queue is an ordered FIFO list bound to the session, workspace and current turn', () => {
  const draft = SOURCE.slice(SOURCE.indexOf('const queueDraft = () =>'), SOURCE.indexOf('const submitQueued = async'))
  assert.match(draft, /if \(queue\.length >= MAX_QUEUED_MESSAGES\) \{/, 'the queue enforces a bounded FIFO cap')
  assert.match(draft, /queue-full/)
  assert.match(draft, /queue\.fullLimit/)
  assert.match(draft, /sessionId: snapshot\.sessionId/)
  assert.match(draft, /directory: connectedDirectory/)
  assert.match(draft, /const turnOrigin = turn === undefined \? null : agentTurnOrigin\(turn\)/)
  assert.match(draft, /turnId: turnOrigin\.id/)
  assert.match(draft, /turnAt: turnOrigin\.at/)
  assert.match(draft, /status: 'queued'/)
  assert.match(draft, /setQueue\(current => \[\.\.\.current, item\]\)/)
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
  assert.match(effect, /queueDecisionFor\(queued\)/, 'the effect uses the shared decision, not a parallel check')
  assert.match(effect, /draftStore\.getQueueEditHoldId\(\) === queued\.id/, 'a sibling panel editing the slot also pauses dispatch')
  assert.match(effect, /if \(queueAutoRef\.current === queued\.id\) return/)
  assert.match(effect, /queueAutoRef\.current = queued\.id/)
  assert.match(effect, /submitQueued\(queued, true\)/)
  assert.match(effect, /status: 'held', reason: decision\.reason/)
})

test('undo restores both text and attachments; a held message can be sent explicitly', () => {
  const undo = SOURCE.slice(SOURCE.indexOf('const undoQueued = ('), SOURCE.indexOf('const canAcceptFiles'))
  assert.match(undo, /mergeQueuedText\(item\.text, text\)/)
  assert.match(undo, /mergeQueuedAttachments\(item\.attachments, attachments\)/)
  assert.match(undo, /setQueue\(current => current\.filter\(entry => entry\.id !== item\.id\)\)/)
  assert.match(undo, /attachment-restored-overflow/)
  assert.match(undo, /nextAttachments\.length > limits\.maxAttachments/)
  assert.match(SOURCE, /onClick: \(\) => void submitQueued\(item, false\)/, 'the held Send action does not require the original turn to have completed normally')
  assert.match(SOURCE, /className: 'dsh-agchat-queued'/)
  assert.match(SOURCE, /t\('queue\.undo'\)/)
  assert.match(SOURCE, /const withinAttachmentLimit = attachments\.length <= limits\.maxAttachments/)
  assert.match(SOURCE, /const queuedSessionMatches = queued === null/)
  assert.match(SOURCE, /snapshot\.sessionId === queued\.sessionId/)
  assert.match(SOURCE, /connectedDirectory === queued\.directory/)
})

test('queueDraft and undoQueued confirm cross-project draft transfers before mutating state', () => {
  const queueDraftSrc = SOURCE.slice(SOURCE.indexOf('const queueDraft = () =>'), SOURCE.indexOf('const submitQueued = async'))
  const undoSrc = SOURCE.slice(SOURCE.indexOf('const undoQueued = ('), SOURCE.indexOf('const beginQueueEdit = ('))
  const transferHelper = SOURCE.slice(SOURCE.indexOf('function needsDraftTransfer('), SOURCE.indexOf('\n    }', SOURCE.indexOf('function needsDraftTransfer(')) + 6)

  // 1. Declining cross-project confirmation in queueDraft leaves both draft and queue untouched.
  let queueItems = []
  let cleared = false
  let confirmArgs = null
  const runQueue = new Function('deps', `
    const { queue, MAX_QUEUED_MESSAGES, connected, viewing, historyViewBusy, phase, pending, readingFiles, pollError, snapshot, text, attachments, limits, transcript, connectedDirectory, allowDraftTransfer, draftStore, queueAutoRef, setQueue, setText, setAttachments, setMenu, setFailure, t, newSubmissionKey, agentTurnOrigin } = deps
    ${queueDraftSrc}
    queueDraft()
  `)
  runQueue({
    queue: queueItems, MAX_QUEUED_MESSAGES: 10, connected: true, viewing: false, historyViewBusy: false, phase: 'working',
    pending: false, readingFiles: 0, pollError: null, snapshot: { sessionId: 's-b', sendFence: 'f-1' },
    text: 'from A', attachments: [], limits: { maxAttachments: 8 },
    transcript: [{ kind: 'agent', streaming: true, id: 'turn-1', at: 100 }],
    connectedDirectory: '/proj/b',
    allowDraftTransfer: (to, sending) => { confirmArgs = { to, sending }; return false },
    draftStore: { nextQueueId: () => 'q1', clearAutoQueue() {} },
    queueAutoRef: { current: null },
    setQueue: updater => { queueItems = updater(queueItems) },
    setText: () => { cleared = true },
    setAttachments: () => { cleared = true },
    setMenu: () => {},
    setFailure: () => {},
    t: k => k,
    newSubmissionKey: () => 'key-1',
    agentTurnOrigin: queue.agentTurnOrigin,
  })
  assert.deepEqual(confirmArgs, { to: '/proj/b', sending: true })
  assert.deepEqual(queueItems, [])
  assert.equal(cleared, false)

  // 2. Undoing A's queued message into B's non-empty draft confirms and respects cancel/accept.
  const makeUndoRunner = (confirmResult, existingDir) => {
    const state = {
      queued: { id: 'q-a', text: 'A queued', attachments: [], directory: '/proj/a', status: 'held' },
      text: 'B draft',
      attachments: [],
      dir: existingDir,
      confirmed: [],
      clearedQueued: false,
    }
    const run = new Function('deps', `
      const { queued, queueEditing, queueRemoveArmedId, draftStore, connected, connectedDirectory, idleSession, continuableSession, snapshot, text, attachments, queueAutoRef, viewId, queueHoldRef, setQueueRemoveArmedId, setQueue, setAttachments, limits, setFailure, setText, caretRef, lastCaretRef, window, t, mergeQueuedText, mergeQueuedAttachments } = deps
      ${transferHelper}
      ${undoSrc}
      undoQueued()
    `)
    run({
      queued: state.queued, queueEditing: false, queueRemoveArmedId: null,
      draftStore: {
        getSnapshot: () => ({ text: state.text, attachments: state.attachments }),
        getDirectory: () => state.dir,
        setDirectory: d => { state.dir = d },
        getQueueEditHoldId: () => null,
        clearAutoQueue() {}, releaseQueueEdit() {},
      },
      connected: true, connectedDirectory: '/proj/b',
      idleSession: null, continuableSession: null, snapshot: { lastSession: null },
      text: state.text, attachments: state.attachments,
      queueAutoRef: { current: null }, viewId: 'v1', queueHoldRef: { current: null },
      setQueueRemoveArmedId() {},
      setQueue: updater => { if (updater([state.queued]).length === 0) state.clearedQueued = true },
      setAttachments: v => { state.attachments = v },
      limits: { maxAttachments: 8 }, setFailure() {},
      setText: v => { state.text = v },
      caretRef: { current: 0 }, lastCaretRef: { current: 0 },
      window: { confirm: msg => { state.confirmed.push(msg); return confirmResult } },
      t: (key, params) => `${key}:${params?.from}->${params?.to}`,
      mergeQueuedText: queue.mergeQueuedText,
      mergeQueuedAttachments: queue.mergeQueuedAttachments,
    })
    return state
  }

  const cancelled = makeUndoRunner(false, '/proj/b')
  assert.deepEqual(cancelled.confirmed, ['idle.moveDraft:/proj/a->/proj/b'])
  assert.equal(cancelled.clearedQueued, false)
  assert.equal(cancelled.text, 'B draft')

  const accepted = makeUndoRunner(true, '/proj/b')
  assert.deepEqual(accepted.confirmed, ['idle.moveDraft:/proj/a->/proj/b'])
  assert.equal(accepted.clearedQueued, true)
  assert.equal(accepted.text, 'A queued\nB draft')
  assert.equal(accepted.dir, '/proj/b')

  const legacyDraft = makeUndoRunner(true, null)
  assert.deepEqual(legacyDraft.confirmed, ['idle.moveDraft:/proj/a->/proj/b'])
  assert.equal(legacyDraft.dir, '/proj/b')
})

test('files dropped on the card reuse the picker validation and show a target', () => {
  const drop = SOURCE.slice(SOURCE.indexOf('const onComposerDragEnter'), SOURCE.indexOf('const onComposerKeyDown'))
  assert.match(drop, /hasDraggedFiles/)
  assert.match(drop, /event\.preventDefault\(\)/)
  assert.match(drop, /dragDepthRef\.current/)
  assert.match(drop, /void queueFiles\(files\)/)
  assert.match(SOURCE, /attachReason \?\? \(canAcceptFiles\(\) \? t\('drop\.area'\)/, 'disabled targets explain why dropping is unavailable')
  // Files always cancel navigation; a text drop is left to the browser.
  const dropBody = drop.slice(drop.indexOf('const onComposerDrop'))
  assert.ok(dropBody.indexOf('files.length === 0 && !hasDraggedFiles(event)') < dropBody.indexOf('event.preventDefault()'))
  assert.match(dropBody, /acceptDroppedFiles\(files\)/, 'the card drop shares the picker refusal order')
  const accept = drop.slice(drop.indexOf('const acceptDroppedFiles'), drop.indexOf('const onComposerDrop'))
  assert.match(accept, /if \(!canAcceptFiles\(\)\) \{/)
  assert.match(accept, /void queueFiles\(files\)/)
  assert.match(SOURCE, /onDragEnter: onComposerDragEnter/)
  assert.match(SOURCE, /onDragOver: onComposerDragOver/)
  assert.match(SOURCE, /onDragLeave: onComposerDragLeave/)
  assert.match(SOURCE, /onDrop: onComposerDrop/)
  assert.match(SOURCE, /'data-dragging': dragging \? 'true' : undefined/)
  assert.match(SOURCE, /className: 'dsh-agchat-drop-hint'/)
  assert.match(SOURCE, /t\('drop\.hint'\)/)
  // The whole chat panel is a drop target with its own visible hint.
  assert.match(SOURCE, /const onPageDragEnter = \(event\) =>/)
  assert.match(SOURCE, /const onPageDragOver = \(event\) =>/)
  assert.match(SOURCE, /const onPageDragLeave = \(\) =>/)
  assert.match(SOURCE, /const onPageDrop = \(event\) =>/)
  assert.match(SOURCE, /onDragEnter: onPageDragEnter/)
  assert.match(SOURCE, /onDragOver: onPageDragOver/)
  assert.match(SOURCE, /onDragLeave: onPageDragLeave/)
  assert.match(SOURCE, /onDrop: onPageDrop/)
  assert.match(SOURCE, /'data-dragging': pageDragging \? 'true' : undefined/)
  assert.match(SOURCE, /className: 'dsh-agchat-page-drop'/)
  assert.match(SOURCE, /t\('drop\.area'\)/)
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

test('unsupported files are rejected by kind before reading while idle drafts defer validation', () => {
  const code = SOURCE.slice(SOURCE.indexOf('const attachmentRejection ='), SOURCE.indexOf('const queueFiles = async'))
  const check = new Function('connected', 'snapshot', 'limits', `${code}; return attachmentRejection`)
  const limits = { maxAttachmentBytes: 100 }
  const reject = check(true, { capabilities: { image: true, audio: false, embeddedContext: false } }, limits)
  assert.equal(reject({ size: 100 }, 'image/png'), null)
  assert.equal(reject({ size: 101 }, 'image/png'), 'attachment-too-large')
  assert.equal(reject({ size: 9 }, 'audio/wav'), 'attachment-audio-unsupported')
  assert.equal(reject({ size: 1 }, 'text/plain'), 'attachment-embed-unsupported')
  assert.equal(check(false, null, limits)({ size: 5 }, 'audio/wav'), null)
  assert.equal(check(true, { capabilities: { image: false } }, limits)({ size: 500 }, 'image/png'), 'attachment-image-unsupported')
})

test('compressed drafts describe the actual conversion and keep the notice when restored', async () => {
  const image = SOURCE.slice(SOURCE.indexOf('// #region image-compress'), SOURCE.indexOf('// #endregion image-compress'))
  const restore = SOURCE.slice(SOURCE.indexOf('function sanitizePersistedAttachment('), SOURCE.indexOf('function sanitizePersistedQueued('))
  const loader = {}
  const { compressImageToBudget, compressionNotice, sanitizePersistedAttachment } = new Function('require',
    `${image}\n${restore}\nreturn { compressImageToBudget, compressionNotice, sanitizePersistedAttachment }`,
  )(loader)
  const convert = () => compressImageToBudget({ size: 4096 }, 'image/png', 'sample.png', 2048)
  assert.equal(await convert(), null)
  loader.async = async () => { throw new Error('chunk unavailable') }
  assert.equal(await convert(), null)
  loader.async = async path => {
    assert.equal(path, './client.images.js')
    return { compressImageToBudget: async file => ({ originalSize: file.size, originalFormat: 'PNG', size: 1024, name: 'sample.jpg', mimeType: 'image/jpeg' }) }
  }
  const result = await convert()
  const restored = sanitizePersistedAttachment({ ...result, key: 'one', data: 'AA==' })
  const t = (key, vars) => ({ key, ...vars })
  assert.deepEqual(compressionNotice(restored, t), { key: 'attach.compressed', format: 'PNG', before: '4.0 KiB', after: '1.0 KiB' })
  assert.equal(compressionNotice({ size: 123 }, t), null)
  assert.equal(compressionNotice(sanitizePersistedAttachment({ ...restored, originalFormat: 'unknown' }), t), null)
  assert.match(SOURCE, /const notice = compressionNotice\(attachment, t\)/)
  assert.equal(SOURCE.split("'attach.compressed':").length - 1, 2)
})

test('rejected files are named one by one with their own reason', () => {
  const read = SOURCE.slice(SOURCE.indexOf('const attachmentName ='), SOURCE.indexOf('const addFiles = async'))
  assert.match(read, /const rejected = \[\]/)
  assert.match(read, /rejected\.push\(\{ name, code: rejection \}\)/)
  assert.match(read, /rejected\.push\(\{ name, code: 'attachment-invalid' \}\)/)
  assert.match(read, /files: rejected/)
  assert.match(read, /code: 'attachment-files'/)
  // The pre-read capability split mirrors the Host, so a refusal can name the
  // media kind instead of failing the whole message on Send.
  assert.match(read, /capabilities\.image !== true\) return 'attachment-image-unsupported'/)
  assert.match(read, /capabilities\.audio !== true\) return 'attachment-audio-unsupported'/)
  assert.match(read, /capabilities\.embeddedContext !== true\) return 'attachment-embed-unsupported'/)
  assert.match(SOURCE, /t\('attach\.fileReason'/)
  assert.match(SOURCE, /errorText\(t, \{ code: file\.code, message: file\.name \}\)/)
  assert.match(SOURCE, /'data-files': Array\.isArray\(failure\.files\)/)
  assert.match(cssRule('.dsh-agchat-banner-files'), /padding-inline-start/)
  assert.match(cssRule('.dsh-agchat-banner\[data-files="true"\]'), /flex-wrap:wrap/)
})

test('the composer exposes queue actions while a turn runs', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-send dsh-agchat-queue'/)
  assert.match(SOURCE, /'data-queue': 'true'/, 'the queue control is marked apart from the send control')
  assert.match(SOURCE, /h\(QueueIcon, \{ size: 15 \}\)/, 'queueing uses a clock glyph, not the send arrow')
  assert.match(SOURCE, /title: queueButtonTitle/)
  assert.match(SOURCE, /const queueButtonTitle = canQueue/)
  assert.match(SOURCE, /t\('queue\.action'\)/)
  assert.match(SOURCE, /queueFull\s*\n\s*\? t\('queue\.fullLimit', \{ max: MAX_QUEUED_MESSAGES \}\)/)
  assert.match(SOURCE, /t\('queue\.wait\.sending'\)/)
  assert.match(SOURCE, /t\('queue\.wait\.stale'\)/)
  assert.match(SOURCE, /t\('queue\.wait\.cancelling'\)/)
  assert.match(SOURCE, /t\('queue\.wait\.approval'\)/, 'a pending approval says the queued message sends after it')
  assert.match(SOURCE, /t\('queue\.wait\.limit', \{ max: limits\.maxAttachments \}\)/)
  assert.match(SOURCE, /if \(working\) \{\s*if \([\s\S]*?midTurnBehavior === 'steer'[\s\S]*?\) void steerDraft\(\)\s*else queueDraft\(\)/)
  assert.match(SOURCE, /enterKeyHint: working \? 'enter' : 'send'/)
  assert.match(SOURCE, /t\('draft\.waiting'\)/)
  assert.match(SOURCE, /const queueHint = readingFiles > 0/)
  assert.match(SOURCE, /queueHint === ''\s*\n\s*\? null\s*\n\s*: h\('div', \{\s*\n\s*id: draftWaitingId/)
  assert.match(SOURCE, /queueHint === '' \? undefined : draftWaitingId/)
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
  assert.match(cssRule('.dsh-agchat-page-drop'), /position:absolute/)
  assert.match(cssRule('.dsh-agchat-page-drop'), /state-business-primary/)
  assert.match(cssRule('.dsh-agchat-draft-clear'), /border-radius:999px/)
  assert.match(cssRule('.dsh-agchat-draft-room'), /label-tertiary/)
  // Zoom grows the scroll box right/down only, so every corner is reachable.
  assert.match(cssRule('.dsh-agchat-lightbox-card'), /max-width:100%; max-height:100%;/)
  assert.doesNotMatch(cssRule('.dsh-agchat-lightbox-card'), /width:min\(|height:min\(/)
  assert.match(cssRule('.dsh-agchat-lightbox-frame'), /position:relative/)
  assert.match(cssRule('.dsh-agchat-lightbox-stage'), /overflow:auto/)
  assert.match(cssRule('.dsh-agchat-lightbox-img'), /width:auto; height:auto; max-width:100%;/)
  assert.match(cssRule('.dsh-agchat-lightbox-img'), /transform-origin:top left/)
  assert.match(cssRule(".dsh-agchat[data-surface='right'] .dsh-agchat-lightbox-card"), /max-width:100%; max-height:100%;/)
  assert.match(SOURCE, /lightbox\.addEventListener\('wheel', onWheel, \{ passive: false \}\)/)
  assert.ok(
    SOURCE.indexOf('renderComposerDock())))') < SOURCE.indexOf("className: 'dsh-agchat-lightbox'"),
    'the lightbox mounts on the page root so right-sidebar overlays span the whole pane instead of the composer bar',
  )
  assert.match(cssRule('.dsh-agchat-lightbox-nav'), /position:absolute/)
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
  assert.match(transcript, /onClick: \(\) => onPreviewImage\(image, index, entry\.images\)/)
  assert.match(transcript, /h\('span', \{ key, className: 'dsh-agchat-image' \}, img\)/, 'no-handler snapshots render a plain image')
  assert.match(SOURCE, /previewImage: \(image, index, images\) => \{/)
  assert.match(SOURCE, /openPreviewImage\(\{ \.\.\.previews\[activeIndex\], images: previews, index: activeIndex \}\)/)
  assert.match(SOURCE, /name: t\('attach\.answerImage', \{ index: candidateIndex \+ 1 \}\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-lightbox'/)
  assert.match(SOURCE, /className: 'dsh-agchat-lightbox-frame'/)
  assert.match(SOURCE, /className: 'dsh-agchat-lightbox-nav'/)
  assert.match(SOURCE, /ref: previewStageRef/)
  assert.match(SOURCE, /'data-direction': 'prev'/)
  assert.match(SOURCE, /const stepPreviewImage = \(delta\) => \{/)
  assert.match(SOURCE, /const stepPreviewZoom = \(delta\) => setPreviewZoom/)
  assert.match(SOURCE, /const openPreviewImage = \(next, trigger\) => \{/)
  assert.match(SOURCE, /const closePreviewImage = \(\) => \{\s*setPreviewZoom\(1\)\s*setPreviewImage\(null\)/)
  assert.match(SOURCE, /previewTriggerRef\.current = active/)
  assert.match(SOURCE, /ref: previewCloseRef/)
  assert.match(SOURCE, /onKeyDown: onPreviewKeyDown/)
  assert.match(SOURCE, /const onPreviewKeyDown = \(event\) => \{/)
  assert.match(SOURCE, /event\.shiftKey && document\.activeElement === first/)
  assert.match(SOURCE, /document\.contains\(trigger\)/)
  // Tab only recaptures focus after it escapes the card; inside the card the
  // dialog trap cycles every zoom and navigation button.
  assert.match(SOURCE, /!card\.contains\(document\.activeElement\)/)
  assert.match(SOURCE, /const items = Array\.from\(card\.querySelectorAll\('button:not\(:disabled\)/)
  assert.match(SOURCE, /if \(event\.key === 'ArrowLeft'\)/)
  assert.match(SOURCE, /if \(event\.key === 'ArrowRight'\)/)
})

test('draft images appear inside the card and have separate preview and remove buttons', () => {
  const beforeCard = SOURCE.search(/className: 'dsh-agchat-card',\s*ref: cardRef/)
  const afterCard = SOURCE.indexOf('viewing ? null : renderComposerDock()', beforeCard)
  assert.ok(beforeCard >= 0 && afterCard > beforeCard)
  const card = SOURCE.slice(beforeCard, afterCard)
  assert.match(card, /className: 'dsh-agchat-draft-attachments'[\s\S]*?className: 'dsh-agchat-input'/)
  assert.match(card, /const images = draftImages\.map/)
  assert.match(card, /openPreviewImage\(\{ name: attachment\.name, src, images, index: index < 0 \? 0 : index \}, event\.currentTarget\)/)
  assert.match(card, /className: 'dsh-agchat-draft-clear'/)
  assert.match(card, /t\('attach\.clearAll', \{ count: attachments\.length \}\)/)
  assert.match(card, /t\('attach\.remaining', \{ count: attachmentRoom \}\)/)
  assert.match(card, /t\('attach\.full'\)/)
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
  const paste = SOURCE.slice(SOURCE.indexOf('const onComposerPaste ='), SOURCE.indexOf('const postPrompt ='))
  assert.match(paste, /!connected && !idleResumable/)
  assert.match(paste, /if \(files\.length === 0\) return\s*event\.preventDefault\(\)/, 'text paste stays native')
  assert.match(paste, /void queueFiles\(files\)/)
  assert.doesNotMatch(paste, /dispatchPrompt|postPrompt|postAction|\bsend\(/)
  const send = SOURCE.slice(SOURCE.indexOf('const send = async'), SOURCE.indexOf('const queueDraft ='))
  assert.match(send, /if \(!canSend \|\| readingRef\.current > 0\) return/)
  assert.match(send, /const payload = attachments\.map\(attachment => \(\{\s*name: attachment\.name,\s*mimeType: attachment\.mimeType,\s*data: attachment\.data,/)
  assert.match(send, /await dispatchPrompt\(text, payload, promptAttemptRef, resumeOptionsAck\)/)
  assert.match(send, /result\.ok === true[\s\S]*?setAttachments\(current => current\.filter\(attachment => !submittedKeys\.has\(attachment\.key\)\)\)/)
  assert.match(SOURCE, /event\.key !== 'Enter' \|\| event\.shiftKey[\s\S]*?if \(canSend\) void send\(\)/)
  assert.match(SOURCE, /disabled: !canSend \|\| resumeOptionsWarning !== null,\s*onClick: \(\) => void send\(\)/)
})

test('held wording, reading guards and page drop effects stay explicit', () => {
  assert.match(SOURCE, /t\('queue\.fullLimit', \{ max: MAX_QUEUED_MESSAGES \}\)/)
  assert.match(SOURCE, /t\('queue\.count', \{ count: queue\.length \}\)/)
  assert.match(SOURCE, /t\('queue\.waitingBehind', \{ index: index \+ 1 \}\)/)
  assert.match(cssRule('.dsh-agchat-queue-list'), /overflow-y:auto/)
  assert.match(SOURCE, /const canAcceptFiles = \(\) => connected && !viewing && !historyViewBusy/)
  assert.match(SOURCE, /&& pending === false && readingFiles === 0/)
  assert.match(SOURCE, /if \(readingRef\.current > 0\) \{/)
  assert.match(SOURCE, /readingRef\.current \+= 1/)
  assert.match(SOURCE, /readingRef\.current = Math\.max\(0, readingRef\.current - 1\)/)
  assert.match(SOURCE, /pending \|\| readingFiles > 0 \? 'attachment-busy' : 'attachment-unavailable'/)
  assert.ok(SOURCE.indexOf('event.stopPropagation()', SOURCE.indexOf('const onComposerDragOver')) < SOURCE.indexOf("event.dataTransfer.dropEffect = canAcceptFiles()", SOURCE.indexOf('const onComposerDragOver')))
  assert.match(SOURCE, /event\.dataTransfer\.dropEffect = canAcceptFiles\(\) \? 'copy' : 'none'/)
  assert.match(SOURCE, /if \(event\.key === 'Tab'\) \{/)
  assert.match(SOURCE, /Only pull focus back when it escaped the dialog/)
  // One refusal pattern for every dropped file, whichever target caught it.
  assert.match(SOURCE, /const acceptDroppedFiles = \(files\) => \{/)
  assert.match(SOURCE, /const attachmentRejection = \(file, mimeType\) => \{/)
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
    'queue.saveAndSend',
    'queue.cancelEdit',
    'queue.remove',
    'queue.removeTitle',
    'queue.removeConfirm',
    'queue.removeConfirmTitle',
    'queue.removeArmed',
    'queue.pausedElsewhere',
    'queue.editing',
    'queue.editingPaused',
    'queue.editingHeld',
    'queue.editHeld',
    'queue.editTurnDone',
    'queue.editBusy',
    'queue.full',
    'queue.heldFull',
    'queue.wait',
    'queue.wait.sending',
    'queue.wait.stale',
    'queue.wait.cancelling',
    'queue.wait.approval',
    'queue.wait.limit',
    'queue.attachmentsOnly',
    'queue.reason.cancelled',
    'queue.reason.error',
    'queue.reason.disconnected',
    'queue.reason.session',
    'queue.reason.turn',
    'queue.reason.history',
    'queue.reason.edit-cancelled',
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
    'attach.clear',
    'attach.clearAll',
    'attach.fileReason',
    'attach.position',
    'attach.prevImage',
    'attach.nextImage',
    'attach.zoomIn',
    'attach.zoomOut',
    'attach.zoomReset',
    'attach.remaining',
    'attach.full',
    'drop.area',
    'error.attachment-files',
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

const sentCacheStart = SOURCE.indexOf('// #region sent-image-cache')
const sentCacheEnd = SOURCE.indexOf('// #endregion sent-image-cache')
assert.ok(sentCacheStart >= 0 && sentCacheEnd > sentCacheStart, 'client.js must expose the sent-image-cache region')
const sentImageFactory = new Function(
  `${SOURCE.slice(sentCacheStart, sentCacheEnd)}; return { createSentImageCache }`,
)

test('sentImageCache binds direct and mixed attachments, handles duplicate sends, and enforces bounds', () => {
  const { createSentImageCache } = sentImageFactory()
  const cache = createSentImageCache({ maxEntries: 2, maxChars: 500 })
  let notifications = 0
  const unsubscribe = cache.subscribe(() => { notifications += 1 })

  const mixedPayload = [
    { name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8=' },
    { name: 'shot.png', mimeType: 'image/png', data: 'AQID' },
    { name: 'shot.png', mimeType: 'image/png', data: 'BAUG' },
  ]
  const entry1 = {
    attachmentSubmission: { sendFence: 'f', requestKey: 'one' },
    id: 'user-1',
    kind: 'user',
    at: 1000,
    text: '',
    attachments: [
      { name: 'notes.txt', mimeType: 'text/plain', type: 'file' },
      { name: 'shot.png', mimeType: 'image/png', type: 'image' },
      { name: 'shot.png', mimeType: 'image/png', type: 'image' },
    ],
  }
  const first = { ...entry1.attachmentSubmission, attachments: mixedPayload }
  assert.equal(cache.remember(first), true)
  assert.equal(cache.remember(first), false)
  assert.equal(notifications, 1)
  assert.deepEqual(cache.getForEntry(entry1), [
    { name: 'notes.txt', mimeType: 'text/plain', src: null },
    { name: 'shot.png', mimeType: 'image/png', src: 'data:image/png;base64,AQID' },
    { name: 'shot.png', mimeType: 'image/png', src: 'data:image/png;base64,BAUG' },
  ])

  // Sending an identical image payload again binds the new entry without disturbing entry1.
  const entry2 = { ...entry1, id: 'user-3', at: 2000, attachmentSubmission: { sendFence: 'f', requestKey: 'two' } }
  const secondPayload = [
    { name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8=' },
    { name: 'shot.png', mimeType: 'image/png', data: 'BwgJ' },
    { name: 'shot.png', mimeType: 'image/png', data: 'CgsM' },
  ]
  assert.equal(
    cache.remember({ ...entry2.attachmentSubmission, attachments: secondPayload }),
    true,
  )
  assert.equal(cache.getForEntry(entry1)[1].src, 'data:image/png;base64,AQID')
  assert.equal(cache.getForEntry(entry2)[1].src, 'data:image/png;base64,BwgJ')

  // A third cached entry evicts the oldest entry when maxEntries is reached.
  const entry3 = {
    attachmentSubmission: { sendFence: 'f', requestKey: 'three' },
    id: 'user-5',
    kind: 'user',
    at: 3000,
    text: 'check this',
    attachments: [{ name: 'third.jpg', mimeType: 'image/jpeg', type: 'image' }],
  }
  assert.equal(
    cache.remember({ ...entry3.attachmentSubmission, attachments: [{ name: 'third.jpg', mimeType: 'image/jpeg', data: 'AA==' }] }),
    true,
  )
  assert.equal(cache.getForEntry(entry1), null)
  assert.notEqual(cache.getForEntry(entry2), null)
  assert.equal(cache.getForEntry(entry3)[0].src, 'data:image/jpeg;base64,AA==')

  // Byte/character budget evicts older entries and rejects payloads larger than the total cap.
  const bounded = createSentImageCache({ maxEntries: 10, maxChars: 60 })
  const smallA = { id: 'user-10', kind: 'user', at: 10, text: '', attachments: [{ name: 'a.png', mimeType: 'image/png', type: 'image' }] }
  const smallB = { id: 'user-12', kind: 'user', at: 12, text: '', attachments: [{ name: 'b.png', mimeType: 'image/png', type: 'image' }] }
  const huge = { id: 'user-14', kind: 'user', at: 14, text: '', attachments: [{ name: 'huge.png', mimeType: 'image/png', type: 'image' }] }
  const remember = (entry, data = 'QUJDREVGR0hJSktMTU5PUFFSUw==') => {
    entry.attachmentSubmission = { sendFence: 'f', requestKey: entry.id }
    return bounded.remember({ ...entry.attachmentSubmission, attachments: [{ ...entry.attachments[0], data }] })
  }
  assert.equal(remember(smallA), true)
  assert.equal(remember(smallB), true)
  assert.equal(bounded.getForEntry(smallA), null)
  assert.notEqual(bounded.getForEntry(smallB), null)
  assert.equal(remember(huge, 'A'.repeat(80)), false)
  assert.notEqual(bounded.getForEntry(smallB), null)

  // Non-image-only payloads never pollute the cache.
  assert.equal(cache.remember({ sendFence: 'f', requestKey: 'txt', attachments: [{ name: 'a.txt', mimeType: 'text/plain', data: 'YQ==' }] }), false)
  unsubscribe()
})

test('ambiguous sends bind only to matching live submission, never a previous identical filename', async () => {
  const { createSentImageCache } = sentImageFactory()
  const cache = createSentImageCache()

  const payload = [{ name: 'bug.png', mimeType: 'image/png', data: 'AQID' }]
  const entry = {
    id: 'user-7',
    kind: 'user',
    at: 7000,
    text: 'look',
    attachments: [{ name: 'bug.png', mimeType: 'image/png', type: 'image' }],
  }

  const start = SOURCE.indexOf('const postPrompt = async')
  const post = new Function('sentImageCache', 'postAction', 'isAmbiguousSendFailure',
    `${SOURCE.slice(start, SOURCE.indexOf('/**', start))}; return postPrompt`)
  const token = { sendFence: 'f', requestKey: 'new' }
  const body = { ...token, text: entry.text, attachments: payload }
  const submit = code => post(cache, async () => ({ ok: false, error: { code } }), queue.isAmbiguousSendFailure)(body)
  await submit('busy')
  assert.equal(cache.getForEntry({ ...entry, attachmentSubmission: token }), null)
  await submit('timeout')
  assert.equal(cache.getForEntry(entry), null)
  assert.equal(cache.getForEntry({ ...entry, attachmentSubmission: { ...token, requestKey: 'older' } }), null)
  assert.equal(cache.getForEntry({ ...entry, attachmentSubmission: { ...token, sendFence: 'other' } }), null)
  entry.attachmentSubmission = token
  assert.equal(cache.getForEntry(entry)[0].src, 'data:image/png;base64,AQID')
})

test('sent user image attachments wire into AttachmentChip, lightbox preview, and themed styles', () => {
  const transcript = SOURCE.slice(SOURCE.indexOf('function TranscriptEntry('), SOURCE.indexOf('function ChatPage('))
  assert.match(transcript, /previewIndexBySlot/)
  assert.match(transcript, /previewSrc: cached\.src,\s*previewLabel: t\('attach\.preview', \{ name: attachment\.name \}\),\s*onPreview:/)
  assert.match(transcript, /onPreviewAttachment\(/)

  const sendBody = SOURCE.slice(SOURCE.indexOf('const send = async ('), SOURCE.indexOf('const queueDraft = () =>'))
  assert.match(sendBody, /await dispatchPrompt\(text, payload/)
  assert.match(SOURCE, /const firstTry = await postPrompt\(bodyFor\(target\)\)/)

  const submitBody = SOURCE.slice(SOURCE.indexOf('const submitQueued = async'), SOURCE.indexOf('const undoQueued ='))
  assert.match(submitBody, /await postPrompt\(body\)/)

  assert.match(SOURCE, /sentImages: !viewing && entry\.kind === 'user'/)
  assert.match(SOURCE, /previewAttachment: \(image, index, images, trigger\) =>/)
  assert.match(cssRule('.dsh-agchat-attachments'), /--dsh-agchat-draft-tile:68px;/)
  assert.match(cssRule('.dsh-agchat-attachments'), /align-items:center;/)
  assert.match(cssRule('.dsh-agchat-attachment-preview:focus-visible'), /focus-ring-color/)
  const coarse = CSS.slice(CSS.indexOf('@media (pointer: coarse) {'), CSS.indexOf('@media (max-width: 600px) {'))
  assert.match(coarse, /\.dsh-agchat-attachments \{ --dsh-agchat-draft-tile:88px; \}/)
})

test('multi-item FIFO queue restores legacy/array storage and advances turn fences after send', () => {
  const start = SOURCE.indexOf('const QUEUED_STORAGE_KEY = ')
  const end = SOURCE.indexOf('const CONFIG_KIND_ORDER = ')
  const helperStart = SOURCE.indexOf('function agentTurnOrigin(')
  const helperEnd = SOURCE.indexOf('// #endregion composer-queue')
  const fifo = new Function(`
    ${SOURCE.slice(helperStart, helperEnd)}
    ${SOURCE.slice(start, end)}
    return { MAX_QUEUED_MESSAGES, sanitizePersistedQueue, advanceQueueAfterSend, queueSeedFloor, writePersistedQueue }
  `)()

  // Legacy single object still restores as a 1-element array.
  const one = { id: 'queue-2', text: 'hello', attachments: [], sessionId: 's1', directory: '/w', turnId: 't1', turnAt: 10, status: 'queued' }
  assert.deepEqual(fifo.sanitizePersistedQueue(one).map(i => i.id), ['queue-2'])

  // Arrays preserve order, downgrade sending -> held/possibly-sent, and cap at MAX_QUEUED_MESSAGES.
  const many = Array.from({ length: fifo.MAX_QUEUED_MESSAGES + 3 }, (_, idx) => ({
    ...one,
    id: `queue-${idx + 1}`,
    text: `msg ${idx + 1}`,
    status: idx === 0 ? 'sending' : 'queued',
  }))
  const restored = fifo.sanitizePersistedQueue(many)
  assert.equal(restored.length, fifo.MAX_QUEUED_MESSAGES)
  assert.equal(restored[0].status, 'held')
  assert.equal(restored[0].reason, 'possibly-sent')
  assert.equal(restored[1].id, 'queue-2')
  assert.equal(fifo.queueSeedFloor(restored), fifo.MAX_QUEUED_MESSAGES)

  // Sending the head advances remaining queued items for the same session onto the new agent turn.
  const q1 = { id: 'queue-1', text: 'first', sessionId: 's1', directory: '/w', turnId: 't1', turnAt: 10, status: 'sending', sendFence: 'f1' }
  const q2 = { id: 'queue-2', text: 'second', sessionId: 's1', directory: '/w', turnId: 't1', turnAt: 10, status: 'queued', sendFence: 'f1' }
  const q3Held = { id: 'queue-3', text: 'third', sessionId: 's1', directory: '/w', turnId: 't1', turnAt: 10, status: 'held', sendFence: 'f1' }
  const q4Other = { id: 'queue-4', text: 'other', sessionId: 's2', directory: '/other', turnId: 't9', turnAt: 99, status: 'queued', sendFence: 'f9' }
  const advanced = fifo.advanceQueueAfterSend([q1, q2, q3Held, q4Other], q1, {
    sendFence: 'f1',
    transcript: [{ kind: 'agent', id: 't1', at: 10, streaming: false }, { kind: 'agent', id: 't2', at: 20, streaming: true }],
  })
  assert.equal(advanced.length, 3)
  assert.equal(advanced[0].id, 'queue-2')
  assert.equal(advanced[0].turnId, 't2')
  assert.equal(advanced[0].turnAt, 20)
  assert.equal(advanced[1].turnId, 't1', 'held item keeps its original turn fence')
  assert.equal(advanced[2].turnId, 't9', 'different session item is untouched')

  // A duplicate reply may already contain a steered segment of the sent turn.
  // Its segment id is not a new logical turn, so remaining items keep t1.
  const sameOrigin = fifo.advanceQueueAfterSend([q1, q2], q1, {
    sendFence: 'f1',
    transcript: [
      { kind: 'agent', id: 't1', at: 10, streaming: false },
      { kind: 'agent', id: 't1-steer', at: 15, originId: 't1', originAt: 10, streaming: true },
    ],
  })
  assert.equal(sameOrigin[0].turnId, 't1')
  assert.equal(sameOrigin[0].turnAt, 10)

  // A newer logical turn behind a steered segment still rebinds the rest of
  // the FIFO to the newest turn's origin rather than to the segment id.
  const rebased = fifo.advanceQueueAfterSend([q1, q2], q1, {
    sendFence: 'f2',
    transcript: [
      { kind: 'agent', id: 't2-steer', at: 20, originId: 't2', originAt: 20, streaming: false, stopReason: 'end_turn' },
    ],
  })
  assert.equal(rebased[0].turnId, 't2')
  assert.equal(rebased[0].turnAt, 20)
  assert.equal(rebased[0].sendFence, 'f2')

  // Without a newer turn in the response, remaining items keep their previous fence so they hold safely.
  const noNewTurn = fifo.advanceQueueAfterSend([q1, q2], q1, {
    transcript: [{ kind: 'agent', id: 't1', at: 10, streaming: false }],
  })
  assert.equal(noNewTurn.length, 1)
  assert.equal(noNewTurn[0].turnId, 't1')

  // Both dictionaries carry the new multi-queue strings.
  for (const key of ['queue.fullLimit', 'queue.count', 'queue.waitingBehind']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} must exist in EN and ZH`)
  }
})
