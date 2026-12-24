import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Unit and contract checks for the module-scope composer draft/queue store
 * and sessionStorage reload persistence in `client.js`.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const regionStart = SOURCE.indexOf('// #region draft-store')
const regionEnd = SOURCE.indexOf('// #endregion draft-store')
assert.ok(regionStart >= 0 && regionEnd > regionStart, 'client.js must expose the draft-store region')
const storeApi = new Function(
  `${SOURCE.slice(regionStart, regionEnd)}; return { DRAFT_TEXT_STORAGE_KEY, DRAFT_DIRECTORY_STORAGE_KEY, QUEUED_STORAGE_KEY, MAX_PERSISTED_QUEUE_CHARS, pendingConfigsFor, pickNextPendingConfig, createDraftStore }`,
)()

/**
 * Build an in-memory Web Storage stand-in with optional quota limit or throw mode.
 * @param {{maxValueLength?: number, throwOnWrite?: boolean}} [options] - storage limits.
 * @returns {Storage} storage stand-in.
 */
function createMemoryStorage(options = {}) {
  const data = new Map()
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null
    },
    setItem(key, value) {
      if (options.throwOnWrite === true) throw new Error('QuotaExceededError')
      const text = String(value)
      if (typeof options.maxValueLength === 'number' && text.length > options.maxValueLength) {
        throw new Error('QuotaExceededError')
      }
      data.set(key, text)
    },
    removeItem(key) {
      data.delete(key)
    },
  }
}

test('module-scope store retains text, attachments and queued across simulated panel unmounts', () => {
  const store = storeApi.createDraftStore(null)
  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications += 1 })

  store.setText('draft line')
  const attachment = { key: 'k1', name: 'shot.png', mimeType: 'image/png', size: 12, data: 'AQID' }
  store.setAttachments([attachment])
  const queued = {
    id: store.nextQueueId(),
    text: 'follow up',
    attachments: [attachment],
    sessionId: 'sess-1',
    directory: '/work/proj',
    turnId: 'agent-1',
    turnAt: 1000,
    status: 'queued',
    reason: null,
  }
  store.setQueued(queued)
  assert.equal(notifications, 3)

  // Simulates switching away from the left panel (unmount) and coming back.
  unsubscribe()
  const snap = store.getSnapshot()
  assert.equal(snap.text, 'draft line')
  assert.deepEqual(snap.attachments, [attachment])
  assert.deepEqual(snap.queued, queued)

  // A subsequent listener still observes updates and claim deduplication.
  let secondHits = 0
  const unsub2 = store.subscribe(() => { secondHits += 1 })
  assert.equal(store.claimAutoQueue('queue-1'), true)
  assert.equal(store.claimAutoQueue('queue-1'), false)
  store.clearAutoQueue('queue-1')
  assert.equal(store.claimAutoQueue('queue-1'), true)
  store.setText(current => `${current}!`)
  assert.equal(secondHits, 1)
  assert.equal(store.getSnapshot().text, 'draft line!')
  unsub2()
})

test('the shared queue editor hold is exclusive and panel-scoped', () => {
  const storage = createMemoryStorage()
  const store = storeApi.createDraftStore(storage)
  const queued = {
    id: 'queue-1', text: 'x', attachments: [], sessionId: 's', directory: '/w',
    turnId: 'a', turnAt: 1, status: 'queued', reason: null,
  }
  store.setQueued(queued)
  const changes = []
  store.subscribe(() => changes.push(store.getQueueEditHoldId()))
  assert.equal(store.holdQueueEdit('queue-1', 'panel-a'), true)
  assert.equal(storeApi.createDraftStore(storage).getSnapshot().queued.status, 'held', 'refresh cannot bypass the editor pause')
  assert.equal(store.getSnapshot().queued.status, 'queued', 'the live slot can still be saved')
  assert.equal(store.holdQueueEdit('queue-1', 'panel-b'), false, 'the one slot has exactly one editor')
  assert.equal(store.holdQueueEdit('queue-1', 'panel-a'), true, 'the same panel may re-claim its hold')
  assert.equal(store.getQueueEditHoldId(), 'queue-1')
  store.releaseQueueEdit('panel-b')
  assert.equal(store.getQueueEditHoldId(), 'queue-1', 'a foreign panel cannot release the hold')
  store.releaseQueueEdit('panel-a')
  assert.deepEqual(changes, ['queue-1', null], 'other panes are notified immediately')
  assert.equal(storeApi.createDraftStore(storage).getSnapshot().queued.status, 'queued')
  assert.equal(store.getQueueEditHoldId(), null)
  assert.equal(store.holdQueueEdit('queue-1', 'panel-b'), true, 'another panel may edit after release')
  assert.equal(store.holdQueueEdit('queue-2', 'panel-a'), false, 'the one slot keeps one hold at a time')
})

test('plain-text draft and queued item survive full page refresh via sessionStorage', () => {
  const storage = createMemoryStorage()
  const beforeReload = storeApi.createDraftStore(storage)
  const attachment = { key: 'a1', name: 'note.txt', mimeType: 'text/plain', size: 5, data: 'aGVsbG8=' }

  beforeReload.setText('unsent typing')
  beforeReload.setAttachments([{ key: 'u1', name: 'local.png', mimeType: 'image/png', size: 4, data: 'AAAA' }])
  beforeReload.setQueued({
    id: beforeReload.nextQueueId(),
    text: 'queued prompt',
    attachments: [attachment],
    sessionId: 'sess-2',
    directory: '/work/app',
    turnId: 'agent-4',
    turnAt: 4200,
    status: 'queued',
    reason: null,
  })

  // Simulated browser refresh creates a fresh store instance reading the same sessionStorage.
  const afterReload = storeApi.createDraftStore(storage)
  const restored = afterReload.getSnapshot()
  assert.equal(restored.text, 'unsent typing')
  assert.deepEqual(restored.attachments, [], 'unqueued attachments stay in memory only')
  assert.deepEqual(restored.queued, {
    id: 'queue-1',
    text: 'queued prompt',
    attachments: [attachment],
    sessionId: 'sess-2',
    directory: '/work/app',
    turnId: 'agent-4',
    turnAt: 4200,
    status: 'queued',
    reason: null,
  })
  assert.equal(afterReload.nextQueueId(), 'queue-2', 'seed advances past restored id')

  // Clearing text and queued removes their storage keys.
  afterReload.setText('')
  afterReload.setQueued(null)
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), null)
  assert.equal(storage.getItem(storeApi.QUEUED_STORAGE_KEY), null)
})

test('in-flight queued send restored after refresh downgrades to held possibly-sent', () => {
  const storage = createMemoryStorage()
  const beforeReload = storeApi.createDraftStore(storage)
  beforeReload.setQueued({
    id: 'queue-5',
    text: 'mid-flight',
    attachments: [],
    sessionId: 'sess-5',
    directory: '/work/app',
    turnId: 'agent-9',
    turnAt: 9000,
    status: 'sending',
    reason: null,
  })

  const afterReload = storeApi.createDraftStore(storage)
  assert.deepEqual(afterReload.getSnapshot().queued, {
    id: 'queue-5',
    text: 'mid-flight',
    attachments: [],
    sessionId: 'sess-5',
    directory: '/work/app',
    turnId: 'agent-9',
    turnAt: 9000,
    status: 'held',
    reason: 'possibly-sent',
  })
  assert.equal(afterReload.nextQueueId(), 'queue-6')
})

test('a queued submission keeps its request key and connection fence across reload', () => {
  const storage = createMemoryStorage()
  const beforeReload = storeApi.createDraftStore(storage)
  beforeReload.setQueued({
    id: 'queue-7',
    text: 'retry me safely',
    attachments: [],
    sessionId: 'sess-7',
    directory: '/work/app',
    turnId: 'agent-7',
    turnAt: 7000,
    requestKey: 'sub-7-key',
    sendFence: 'fence-7',
    status: 'held',
    reason: 'possibly-sent',
  })
  const restored = storeApi.createDraftStore(storage).getSnapshot().queued
  assert.equal(restored.requestKey, 'sub-7-key')
  assert.equal(restored.sendFence, 'fence-7')
  assert.equal(restored.reason, 'possibly-sent')
})

test('oversized queued attachments degrade safely in sessionStorage without silently auto-sending stripped', () => {
  const storage = createMemoryStorage({ maxValueLength: 2048 })
  const store = storeApi.createDraftStore(storage)
  const hugeAttachment = {
    key: 'big',
    name: 'huge.bin',
    mimeType: 'application/octet-stream',
    size: 4000,
    data: 'A'.repeat(4000),
  }

  // Text + oversized attachment: memory keeps full attachment, storage holds text-only safely.
  store.setQueued({
    id: 'queue-1',
    text: 'with big file',
    attachments: [hugeAttachment],
    sessionId: 'sess-1',
    directory: '/work/a',
    turnId: 'agent-1',
    turnAt: 100,
    status: 'queued',
    reason: null,
  })
  assert.equal(store.getSnapshot().queued.attachments.length, 1)
  const reloadedTextQueued = storeApi.createDraftStore(storage).getSnapshot().queued
  assert.equal(reloadedTextQueued.status, 'held')
  assert.equal(reloadedTextQueued.reason, 'generic')
  assert.equal(reloadedTextQueued.text, 'with big file')
  assert.deepEqual(reloadedTextQueued.attachments, [])

  // Attachment-only oversized queued item: never persists an empty auto-send.
  store.setQueued({
    id: 'queue-2',
    text: '',
    attachments: [hugeAttachment],
    sessionId: 'sess-1',
    directory: '/work/a',
    turnId: 'agent-1',
    turnAt: 100,
    status: 'queued',
    reason: null,
  })
  assert.equal(storeApi.createDraftStore(storage).getSnapshot().queued, null)
})

test('corrupt or inaccessible sessionStorage fails soft without breaking startup', () => {
  const corrupt = createMemoryStorage()
  corrupt.setItem(storeApi.QUEUED_STORAGE_KEY, '{not-json')
  const recovered = storeApi.createDraftStore(corrupt)
  assert.deepEqual(recovered.getSnapshot(), { text: '', attachments: [], queue: [], queued: null, pendingConfigs: null })

  const throwing = createMemoryStorage({ throwOnWrite: true })
  const inMemoryOnly = storeApi.createDraftStore(throwing)
  inMemoryOnly.setText('still works')
  assert.equal(inMemoryOnly.getSnapshot().text, 'still works')
})

test('ChatPage subscribes to draftStore and waits for initial snapshot before evaluating queued', () => {
  assert.match(SOURCE, /const \[, setDraftState\] = useState\(\(\) => draftStore\.getSnapshot\(\)\)/)
  assert.match(SOURCE, /const draftState = draftStore\.getSnapshot\(\)/)
  assert.match(SOURCE, /return draftStore\.subscribe\(\(\) => \{/)
  assert.match(SOURCE, /if \(!visible \|\| queued === null \|\| queued\.status !== 'queued'\) return\s*\n\s*if \(snapshot === null\) return/)
  assert.match(SOURCE, /if \(!draftStore\.claimAutoQueue\(queued\.id\)\) return/)
  // Draft clearing happens even if the originating pane unmounted before POST /send returned.
  const sendBody = SOURCE.slice(SOURCE.indexOf('const send = async ('), SOURCE.indexOf('const queueDraft = () =>'))
  assert.match(sendBody, /if \(result\.ok === true\) \{[\s\S]*?setText\(current => current === text \? '' : current\)[\s\S]*?if \(revokedRef\.current\) return/,
    'send clears the shared draft even if this pane unmounted mid-flight')
})

test('draftStore tracks session-scoped pendingConfigs and claimConfigFlush mutex without persisting them', () => {
  const storage = createMemoryStorage()
  const store = storeApi.createDraftStore(storage)
  let hits = 0
  const unsub = store.subscribe(() => { hits += 1 })

  store.setPendingConfig('sess-1', '/work/a', 'model', 'claude-opus')
  store.setPendingConfig('sess-1', '/work/a', 'mode', 'auto')
  // Identical write is a no-op.
  store.setPendingConfig('sess-1', '/work/a', 'mode', 'auto')
  assert.equal(hits, 2)
  assert.deepEqual(store.getSnapshot().pendingConfigs, {
    sessionId: 'sess-1',
    directory: '/work/a',
    edits: { model: 'claude-opus', mode: 'auto' },
  })
  // Never written into sessionStorage.
  assert.equal(storeApi.createDraftStore(storage).getSnapshot().pendingConfigs, null)

  // Switching session replaces stale pending edits cleanly.
  store.setPendingConfig('sess-2', '/work/a', 'mode', 'plan')
  assert.deepEqual(store.getSnapshot().pendingConfigs, {
    sessionId: 'sess-2',
    directory: '/work/a',
    edits: { mode: 'plan' },
  })

  store.clearPendingConfigs(['mode'])
  assert.equal(store.getSnapshot().pendingConfigs, null)

  store.setPendingConfig('sess-2', '/work/a', 'model', 'gemini-pro')
  store.clearAllPendingConfigs()
  assert.equal(store.getSnapshot().pendingConfigs, null)

  // Config flush mutex serializes one configId at a time across panels.
  assert.equal(store.claimConfigFlush('model'), true)
  assert.equal(store.claimConfigFlush('thought_level'), false)
  store.releaseConfigFlush('thought_level')
  assert.equal(store.claimConfigFlush('thought_level'), false)
  store.releaseConfigFlush('model')
  assert.equal(store.claimConfigFlush('thought_level'), true)
  store.releaseConfigFlush('thought_level')
  unsub()
})

test('pendingConfigsFor and pickNextPendingConfig order model -> thought_level -> mode and prune stale entries', () => {
  const pending = {
    sessionId: 'sess-1',
    directory: '/work/proj',
    edits: {
      mode: 'auto',
      thought_level: 'high',
      model: 'opus',
      already: 'same',
      removed: 'x',
      invalid_choice: 'nope',
    },
  }
  assert.deepEqual(storeApi.pendingConfigsFor(pending, 'sess-1', '/work/other'), {})
  assert.deepEqual(storeApi.pendingConfigsFor(pending, '', '/work/proj'), {})
  const scoped = storeApi.pendingConfigsFor(pending, 'sess-1', '/work/proj')

  const options = [
    { id: 'mode', kind: 'mode', currentValue: 'default', choices: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] },
    { id: 'thought_level', kind: 'thought_level', currentValue: 'medium', choices: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
    { id: 'model', kind: 'model', currentValue: 'sonnet', choices: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }] },
    { id: 'already', kind: 'model', currentValue: 'same', choices: [{ value: 'same', name: 'Same' }] },
    { id: 'invalid_choice', kind: 'thought_level', currentValue: 'low', choices: [{ value: 'low', name: 'Low' }] },
  ]

  const first = storeApi.pickNextPendingConfig(scoped, options)
  assert.deepEqual(first.staleIds.sort(), ['already', 'invalid_choice', 'removed'])
  assert.equal(first.target?.option.id, 'model')
  assert.equal(first.target?.value, 'opus')

  // After model applies, thought_level comes before mode because model changes may re-advertise levels.
  const remaining = { mode: 'auto', thought_level: 'high' }
  const second = storeApi.pickNextPendingConfig(remaining, options)
  assert.deepEqual(second.staleIds, [])
  assert.equal(second.target?.option.id, 'thought_level')
  assert.equal(second.target?.value, 'high')

  const third = storeApi.pickNextPendingConfig({ mode: 'auto' }, options)
  assert.equal(third.target?.option.id, 'mode')
  assert.equal(third.target?.value, 'auto')
})

test('deferred config flush waits until configurable and runs before auto-sending queued prompts', () => {
  assert.match(SOURCE, /const canSelectConfig = connected && !viewing && !historyViewBusy/)
  assert.match(SOURCE, /if \(!visible \|\| !canConfigure \|\| viewing \|\| historyViewBusy \|\| pollError !== null\) return/)
  assert.match(SOURCE, /pickNextPendingConfig\(sessionPendingConfigs, configOptions\)/)
  assert.match(SOURCE, /draftStore\.claimConfigFlush\(option\.id\)/)
  const autoSendBlock = SOURCE.slice(
    SOURCE.indexOf("if (!visible || queued === null || queued.status !== 'queued') return"),
    SOURCE.indexOf('const hasDraft ='),
  )
  assert.match(autoSendBlock, /if \(hasPendingConfigs\) return/)
  assert.ok(
    autoSendBlock.indexOf('if (hasPendingConfigs) return') < autoSendBlock.indexOf('queueDecisionFor(queued)'),
    'queued follow-up waits for pending config switches before evaluating auto-send',
  )
})

test('draftStore binds origin workspace on attachment-first and text-first drafts, clears on empty, and re-homes on transfer', () => {
  const store = storeApi.createDraftStore(null)
  assert.equal(store.getDirectory(), null)
  store.setDirectory('/ignored-when-empty')
  assert.equal(store.getDirectory(), null)

  // Attachment added before any text binds the draft origin immediately.
  const img = { key: 'a1', name: 'shot.png', mimeType: 'image/png', size: 8, data: 'AAAA' }
  store.setAttachments([img], '/proj/a')
  assert.equal(store.getDirectory(), '/proj/a')

  // Later typing in another workspace must not overwrite the original draft owner.
  store.setText('follow-up note', '/proj/b')
  assert.equal(store.getDirectory(), '/proj/a')

  // Explicit cross-project adoption re-homes the non-empty draft so send does not prompt twice.
  store.setDirectory('/proj/b')
  assert.equal(store.getDirectory(), '/proj/b')

  // Clearing text while attachment remains keeps ownership; clearing both resets it.
  store.setText('', '/proj/c')
  assert.equal(store.getDirectory(), '/proj/b')
  store.setAttachments([], '/proj/c')
  assert.equal(store.getDirectory(), null)

  // Text-first entry on an empty draft also binds origin cleanly.
  store.setText('fresh draft', '/proj/c')
  assert.equal(store.getDirectory(), '/proj/c')
})

test('draft origin workspace persists across reload alongside plain-text draft and clears on empty', () => {
  const storage = createMemoryStorage()
  const before = storeApi.createDraftStore(storage)
  before.setText('A draft', '/proj/a')
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), 'A draft')
  assert.equal(storage.getItem(storeApi.DRAFT_DIRECTORY_STORAGE_KEY), '/proj/a')

  // Reload keeps both the text and its owning workspace.
  const after = storeApi.createDraftStore(storage)
  assert.equal(after.getSnapshot().text, 'A draft')
  assert.equal(after.getDirectory(), '/proj/a')

  // Re-homing updates the persisted origin too.
  after.setDirectory('/proj/b')
  assert.equal(storage.getItem(storeApi.DRAFT_DIRECTORY_STORAGE_KEY), '/proj/b')
  assert.equal(storeApi.createDraftStore(storage).getDirectory(), '/proj/b')

  // Clearing the draft removes both keys.
  after.setText('')
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), null)
  assert.equal(storage.getItem(storeApi.DRAFT_DIRECTORY_STORAGE_KEY), null)

  // Stale origin without any persisted text is dropped on startup.
  storage.setItem(storeApi.DRAFT_DIRECTORY_STORAGE_KEY, '/stale')
  const clean = storeApi.createDraftStore(storage)
  assert.equal(clean.getDirectory(), null)
  assert.equal(storage.getItem(storeApi.DRAFT_DIRECTORY_STORAGE_KEY), null)
})

test('debounced draft store batches keystroke persistence and flushes on demand or clear', async () => {
  const storage = createMemoryStorage()
  const store = storeApi.createDraftStore(storage, 40)
  store.setText('h', '/proj/a')
  store.setText('he', '/proj/a')
  store.setText('hello', '/proj/a')
  assert.equal(store.getSnapshot().text, 'hello')
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), null, 'debounced write does not hit storage synchronously per keystroke')

  store.flushDraftText()
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), 'hello')

  store.setText('hello world', '/proj/a')
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), 'hello')
  await new Promise(resolve => setTimeout(resolve, 65))
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), 'hello world')

  // Clearing flushes immediately without waiting for the debounce timer.
  store.setText('')
  assert.equal(storage.getItem(storeApi.DRAFT_TEXT_STORAGE_KEY), null)
})
