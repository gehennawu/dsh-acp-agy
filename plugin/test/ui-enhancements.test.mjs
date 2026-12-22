import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Offline unit & wiring tests for Web UI reference enhancements:
 * - Quota-reached model-switch card (`isQuotaReachedEntry`)
 * - Deduplicated opt-in browser notifications (`nextNotificationEvent`)
 * - Client-side oversized image compression (`compressImageToBudget`)
 * - Statusbar "Needs you" badge, history group counts, and Markdown CSS.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function extractRegion(name) {
  const start = SOURCE.indexOf(`// #region ${name}`)
  const end = SOURCE.indexOf(`// #endregion ${name}`)
  assert.ok(start >= 0 && end > start, `client.js must expose the ${name} region`)
  return SOURCE.slice(start, end)
}

const linksHelpers = runInNewContext(
  `const h = () => null\n${extractRegion('inline-links')}\n({ isQuotaReachedEntry })`,
)
const notifyHelpers = runInNewContext(
  `${extractRegion('browser-notify')}\n({ NOTIFY_STORAGE_KEY, readNotifyPreference, writeNotifyPreference, nextNotificationEvent })`,
)
const imageHelpers = runInNewContext(readFileSync(new URL('../client.images.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load({ id, chunk, factory }) {
    assert.equal(id, 'dsh-acp-agy')
    assert.equal(chunk, 'client.images.js')
    return factory()
  } } },
})
const { createWorkspaceSource, resolveNewSessionDirectory } = runInNewContext(
  `${extractRegion('new-workspace')}\n({ createWorkspaceSource, resolveNewSessionDirectory })`, { PANEL_ID: 'agy' },
)

test('launch preference remains separate from automatic history and validates each candidate', () => {
  const paths = new Set(['/default', '/active', '/manual', '/last'])
  const choose = (explicit, active, remembered) => resolveNewSessionDirectory({ explicit, active, remembered }, '/default', paths)
  assert.equal(choose('/manual', '/active', '/last'), '/manual')
  assert.equal(choose(null, '/active', '/last'), '/active')
  assert.equal(choose('/gone', '/gone', '/last'), '/last')
  assert.equal(choose(null, null, '/gone'), '/default')
  assert.equal(resolveNewSessionDirectory({}, '', new Set()), '')
  assert.match(SOURCE, /directory: launchDirectory/)
  assert.match(SOURCE, /chosenAdditional = additionalFor\(launchDirectory\)/)
  assert.doesNotMatch(SOURCE.slice(SOURCE.indexOf('const request = resolveRecentHistoryRequest'), SOURCE.indexOf('const selectSessionProject =')), /workspaceSource\.remember\(/)
})

test('both panels follow the main workspace without retaining sessions or overwriting explicit memory', () => {
  const callbacks = new Set()
  const store = value => ({ getSnapshot: () => value, subscribe(fn) { callbacks.add(fn); return () => callbacks.delete(fn) } })
  const refresh = () => callbacks.forEach(fn => fn())
  const rows = { a: { id: 'a', cwd: '/a', retainedBy: { mainView: 1 } }, b: { id: 'b', cwd: '/b' } }
  const panel = { activePanelId: null }
  const data = new Map()
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) }
  const source = createWorkspaceSource(storage)
  const stop = source.observe(store({ byId: rows }), store({ items: [{ sessionIds: ['a'], path: '/registered' }] }), store(panel))
  assert.equal(source.getSnapshot().active, '/registered')
  assert.equal(data.size, 0)
  source.remember('/last')
  assert.equal(source.getSnapshot().explicit, '/last')
  source.clearChoice()
  assert.equal(source.getSnapshot().explicit, null)
  assert.equal(source.getSnapshot().remembered, '/last')
  panel.activePanelId = 'agy'
  rows.a.retainedBy.mainView = 0
  refresh()
  assert.equal(source.getSnapshot().active, '/registered')
  panel.activePanelId = null
  refresh()
  assert.equal(source.getSnapshot().active, null)
  rows.b.retainedBy = { mainView: 1 }
  refresh()
  assert.equal(source.getSnapshot().active, '/b')
  assert.equal(createWorkspaceSource(storage).getSnapshot().remembered, '/last')
  stop()
  assert.equal(callbacks.size, 0)
  assert.equal(source.getSnapshot().active, null)
  const blocked = createWorkspaceSource({ getItem() { throw Error() }, setItem() { throw Error() } })
  blocked.remember('/manual')
  assert.equal(blocked.getSnapshot().remembered, '/manual')
})

const continueHelpers = runInNewContext(
  `${extractRegion('continue-session')}\n({ resolvePreviewScope, needsDraftTransfer, parseLatestHistoryEnvelope, resolveContinuableSession, normalizeSessionIdentity, sameSessionIdentity, resolveIdlePreview, resolveRecentHistoryRequest })`,
)

test('cross-project starts and history resumes require consent before carrying the shared draft', () => {
  const { needsDraftTransfer } = continueHelpers
  const draft = { text: 'A only', attachments: [] }
  assert.equal(needsDraftTransfer('/a', '/b', draft), true)
  assert.equal(needsDraftTransfer('/a', '/a', draft), false)
  assert.equal(needsDraftTransfer('/a', '/b', { text: '', attachments: [{}] }), true)
  assert.equal(needsDraftTransfer('/a', '/b', { text: '', attachments: [] }), false)
  for (const target of ['targetDirectory || defaultDirectory', 'launchDirectory', 'continuableSession.directory', 'viewingHistory.project']) {
    assert.ok(SOURCE.includes(`if (!allowDraftTransfer(${target})) return`))
  }
})

test('global and project previews isolate suspended send targets and reject stale View identities', () => {
  const { resolvePreviewScope, resolveIdlePreview, resolveContinuableSession, resolveRecentHistoryRequest } = continueHelpers
  const paused = { directory: '/a', sessionId: 'original' }
  const paths = new Set(['/a', '/b', '/empty'])
  const scope = (right, active, inspected = null) => resolvePreviewScope(right, active, paths, paused, inspected)
  assert.equal(scope(false, '/b').idleSession, paused)
  assert.equal(scope(false, '/b').project, null)
  assert.equal(scope(true, '/a').idleSession, paused)
  const other = scope(true, '/b')
  assert.equal(other.foreign, true)
  assert.equal(other.idleSession, null)
  assert.equal(scope(true, '/b', paused).idleSession, paused)
  assert.equal(scope(true, '/b', { ...paused, sessionId: 'different' }).idleSession, null)
  assert.equal(scope(true, '/b', { ...paused, directory: '/other' }).idleSession, null)
  const recentHistory = { id: 'store-b', project: '/b', nativeSessionId: 'native-b', transcript: [{ text: 'B' }] }
  const input = {
    projectOnly: true, isDisconnectedIdle: true, snapshot: { lastSession: null },
    snapshotTranscript: [{ kind: 'user', text: 'A' }, { kind: 'notice', text: 'disconnected' }],
    hostOwnsLastSession: true, selectedDirectory: other.project, recentHistory,
  }
  assert.equal(resolveRecentHistoryRequest(input).queryProject, '/b')
  assert.equal(resolveRecentHistoryRequest(input).canAutoSelect, false)
  assert.equal(resolveIdlePreview(input).transcript, recentHistory.transcript)
  assert.equal(resolveContinuableSession(input).sessionId, 'native-b')
  for (const active of ['/empty', '/removed', null]) {
    const next = { ...input, selectedDirectory: scope(true, active).project }
    assert.equal(resolveIdlePreview(next).transcript.length, 0)
    assert.equal(resolveIdlePreview(next).needsRecentHistory, active === '/empty')
    assert.equal(resolveContinuableSession(next), null)
  }
  assert.equal(resolveIdlePreview({ ...input, isDisconnectedIdle: false }).transcript, input.snapshotTranscript)
})

test('isQuotaReachedEntry identifies quota exhaustion without false positives on prose or streaming', () => {
  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'agent', streaming: false, text: 'Model quota reached for Gemini.' }), true)
  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'agent', streaming: false, text: '', error: 'HTTP 429 RESOURCE_EXHAUSTED: 5-hour usage limit reached' }), true)
  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'agent', streaming: false, text: 'Third-party quota reached' }), true)
  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'acp-notice', title: 'Usage limit reached', description: 'Please wait for reset.' }), true)

  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'agent', streaming: true, text: 'Model quota reached' }), false)
  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'agent', streaming: false, text: `Normal guide explaining quota reached behavior: ${'x'.repeat(420)}` }), false)
  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'agent', streaming: false, text: 'Build succeeded with 0 errors.' }), false)
  assert.equal(linksHelpers.isQuotaReachedEntry({ kind: 'user', text: 'quota reached' }), false)
})

test('nextNotificationEvent deduplicates permissions, questions, and background completions cleanly', () => {
  const t = key => key
  const initial = { working: false, permissionKey: null, elicitationKey: null, finishedEntryId: null }

  // 1. Permission triggers once, then does not re-trigger on unchanged poll.
  const perm1 = { id: 'p1', toolCall: { toolCallId: 't1', title: 'Edit a.js' } }
  const r1 = notifyHelpers.nextNotificationEvent(initial, {
    connected: true, viewing: false, working: true, permission: perm1, elicitation: null, lastEntry: null, hidden: false,
  }, t)
  assert.equal(r1.event?.title, 'notify.permissionTitle')
  assert.equal(r1.event?.body, 'Edit a.js')

  const r1Dup = notifyHelpers.nextNotificationEvent(r1.state, {
    connected: true, viewing: false, working: true, permission: perm1, elicitation: null, lastEntry: null, hidden: false,
  }, t)
  assert.equal(r1Dup.event, null)

  // Consecutive approval on a different resource/id still notifies.
  const perm2 = { id: 'p2', toolCall: { toolCallId: 't2', title: 'Run npm test' } }
  const r2 = notifyHelpers.nextNotificationEvent(r1Dup.state, {
    connected: true, viewing: false, working: true, permission: perm2, elicitation: null, lastEntry: null, hidden: false,
  }, t)
  assert.equal(r2.event?.title, 'notify.permissionTitle')
  assert.equal(r2.event?.body, 'Run npm test')

  // 2. Elicitation triggers once.
  const r3 = notifyHelpers.nextNotificationEvent(r2.state, {
    connected: true, viewing: false, working: true, permission: null, elicitation: { id: 'e1', message: 'Pick target' }, lastEntry: null, hidden: false,
  }, t)
  assert.equal(r3.event?.title, 'notify.questionTitle')
  assert.equal(r3.event?.body, 'Pick target')

  // 3. Foreground completion does not spam.
  const doneEntry = { id: 'a-done', kind: 'agent', streaming: false, stopReason: 'end_turn', error: null }
  const rFg = notifyHelpers.nextNotificationEvent(
    { working: true, permissionKey: null, elicitationKey: null, finishedEntryId: null },
    { connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: doneEntry, hidden: false },
    t,
  )
  assert.equal(rFg.event, null)

  // 4. Hidden background completion fires once; error or cancelled turns never fire.
  const rBg = notifyHelpers.nextNotificationEvent(
    { working: true, permissionKey: null, elicitationKey: null, finishedEntryId: null },
    { connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: doneEntry, hidden: true },
    t,
  )
  assert.equal(rBg.event?.title, 'notify.doneTitle')

  const rErr = notifyHelpers.nextNotificationEvent(
    { working: true, permissionKey: null, elicitationKey: null, finishedEntryId: null },
    { connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: { ...doneEntry, id: 'a-err', error: 'failed' }, hidden: true },
    t,
  )
  assert.equal(rErr.event, null)

  const rCancel = notifyHelpers.nextNotificationEvent(
    { working: true, permissionKey: null, elicitationKey: null, finishedEntryId: null },
    { connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: { ...doneEntry, id: 'a-cancel', stopReason: 'cancelled' }, hidden: true },
    t,
  )
  assert.equal(rCancel.event, null)

  // Preference storage helpers fail soft and round-trip cleanly.
  const map = new Map()
  const storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }
  assert.equal(notifyHelpers.readNotifyPreference(storage), false)
  notifyHelpers.writeNotifyPreference(storage, true)
  assert.equal(notifyHelpers.readNotifyPreference(storage), true)
  notifyHelpers.writeNotifyPreference(storage, false)
  assert.equal(notifyHelpers.readNotifyPreference(storage), false)
})

test('compressImageToBudget skips within-budget images and scales oversized screenshots into budget', async () => {
  assert.deepEqual({ ...imageHelpers.computeScaledDimensions(4000, 2000, 2000) }, { width: 2000, height: 1000 })
  assert.deepEqual({ ...imageHelpers.computeScaledDimensions(1200, 800, 2000) }, { width: 1200, height: 800 })
  assert.equal(imageHelpers.computeScaledDimensions(0, 100, 2000), null)

  assert.equal(imageHelpers.replaceImageExtension('shot.png', 'image/jpeg'), 'shot.jpg')
  assert.equal(imageHelpers.replaceImageExtension('photo.jpeg', 'image/jpeg'), 'photo.jpeg')
  assert.equal(imageHelpers.replaceImageExtension('clip', 'image/jpeg'), 'clip.jpg')

  // Already within budget: never decodes or re-encodes.
  let decodedCalls = 0
  const smallResult = await imageHelpers.compressImageToBudget(
    { size: 50_000 }, 'image/png', 'small.png', 262_144,
    { decodeImage: async () => { decodedCalls += 1; return null } },
  )
  assert.equal(smallResult, null)
  assert.equal(decodedCalls, 0)

  // Non-compressible MIME (animated GIF): never touches.
  const gifResult = await imageHelpers.compressImageToBudget(
    { size: 900_000 }, 'image/gif', 'anim.gif', 262_144,
    { decodeImage: async () => { decodedCalls += 1; return null } },
  )
  assert.equal(gifResult, null)
  assert.equal(decodedCalls, 0)

  // Oversized 4000x3000 PNG scales to <= 2000px and picks first quality within budget.
  const attempts = []
  let closed = false
  const compressed = await imageHelpers.compressImageToBudget(
    { size: 900_000 },
    'image/png',
    'screen.png',
    200_000,
    {
      decodeImage: async () => ({ source: {}, width: 4000, height: 3000, close: () => { closed = true } }),
      createCanvas: (w, h) => ({
        getContext: () => ({ drawImage() {} }),
        toBlob(cb, mime, quality) {
          attempts.push({ w, h, mime, quality })
          const simulatedBytes = Math.round(w * h * quality * 0.08)
          const buf = new Uint8Array(Math.min(simulatedBytes, 300_000))
          cb({ type: mime, size: simulatedBytes, arrayBuffer: async () => buf.buffer })
        },
      }),
    },
  )
  assert.equal(closed, true)
  assert.ok(compressed !== null)
  assert.equal(compressed.mimeType, 'image/jpeg')
  assert.equal(compressed.originalSize, 900_000)
  assert.equal(compressed.originalFormat, 'PNG')
  assert.equal(compressed.name, 'screen.jpg')
  assert.ok(compressed.size <= 200_000)
  assert.ok(attempts[0].w === 2000 && attempts[0].h === 1500)
  const wrongFormat = await imageHelpers.compressImageToBudget({ size: 900_000 }, 'image/png', 'screen.png', 200_000, {
    decodeImage: async () => ({ source: {}, width: 4000, height: 3000 }),
    createCanvas: () => ({ getContext: () => ({ drawImage() {} }), toBlob: cb => cb(new Blob(['png'], { type: 'image/png' })) }),
  })
  assert.equal(wrongFormat, null, 'never label a fallback PNG as JPEG')
})

test('all new UI enhancement locale keys exist in both EN and ZH dictionaries and styles stay scoped', () => {
  for (const key of [
    'quotaCard.title',
    'quotaCard.hint',
    'quotaCard.switchModel',
    'needsYou.badge',
    'needsYou.title',
    'notify.enable',
    'notify.disable',
    'notify.denied',
    'notify.permissionTitle',
    'notify.permissionBody',
    'notify.questionTitle',
    'notify.questionBody',
    'notify.doneTitle',
    'notify.doneBody',
    'action.continue',
    'notice.disconnectedUnavailable',
    'notice.recentHistory',
  ]) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} must be translated in both EN and ZH`)
  }
  assert.match(SOURCE, /className: 'dsh-agchat-needs-you'/)
  assert.match(SOURCE, /className: 'dsh-agchat-quota-card'/)
  assert.match(SOURCE, /className: 'dsh-agchat-history-group-count'/)
  const sessionButtons = SOURCE.match(/\.dsh-agchat-start > \.dsh-agchat-button \{([^}]+)\}/)?.[1] ?? ''
  assert.match(sessionButtons, /border-radius:8px; corner-shape:round;/)
  assert.match(sessionButtons, /height:32px; padding:0 14px;/)
  assert.match(sessionButtons, /font-weight:550;/)
  assert.equal(SOURCE.match(/void createNewSession\(launchDirectory\)/g)?.length, 2)
  assert.match(SOURCE, /readLatestHistory\(/)
  assert.match(SOURCE, /\.dsh-agchat-md-checkbox\[data-state="in-progress"\]/)
  assert.match(SOURCE, /\.dsh-agchat-md a\[data-external="true"\]::after/)
})

test('parseLatestHistoryEnvelope and resolveContinuableSession recover continuable sessions across host states', () => {
  // New host envelope with explicit conversation (or null).
  const latest = continueHelpers.parseLatestHistoryEnvelope({
    ok: true,
    value: {
      conversation: {
        id: 'h1',
        title: 'Recent chat',
        project: '/proj/a',
        nativeSessionId: 'native-1',
        transcript: [{ id: 'm1', kind: 'user', text: 'hi' }],
      },
    },
  })
  assert.equal(latest.ok, true)
  assert.equal(latest.conversation.id, 'h1')
  assert.equal(latest.conversation.nativeSessionId, 'native-1')

  const emptyLatest = continueHelpers.parseLatestHistoryEnvelope({ ok: true, value: { conversation: null } })
  assert.equal(emptyLatest.ok, true)
  assert.equal(emptyLatest.conversation, null)

  // Pre-reload host envelope falls back to the first resumable row in conversations.
  const legacy = continueHelpers.parseLatestHistoryEnvelope({
    ok: true,
    value: {
      project: '/proj/a',
      conversations: [
        { id: 'h-no-native', title: 'No native', nativeSessionId: null },
        { id: 'h2', title: 'Resumable chat', nativeSessionId: 'native-2', updatedAt: '2026-12-18T04:00:00Z' },
      ],
    },
  }, '/proj/fallback')
  assert.equal(legacy.ok, true)
  assert.equal(legacy.conversation.id, 'h2')
  assert.equal(legacy.conversation.project, '/proj/a')
  assert.equal(legacy.conversation.nativeSessionId, 'native-2')
  assert.equal(legacy.conversation.transcript.length, 0)

  // 1. Authoritative snapshot.lastSession wins.
  const fromLast = continueHelpers.resolveContinuableSession({
    snapshot: { phase: 'idle', lastSession: { directory: '/proj/a', sessionId: 's-last', title: 'Last' } },
    connected: false, connecting: false, viewing: false, idleResumable: false,
    recentHistory: legacy.conversation,
    observedSession: { directory: '/proj/a', sessionId: 's-obs', title: 'Obs' },
    selectedDirectory: '/proj/a',
  })
  assert.equal(fromLast.source, 'last')
  assert.equal(fromLast.sessionId, 's-last')

  // 2. When host predates lastSession (no property), tab-observed session is used.
  const fromObserved = continueHelpers.resolveContinuableSession({
    snapshot: { phase: 'idle', transcript: [{ id: 'n1', kind: 'notice', text: 'disconnected' }] },
    connected: false, connecting: false, viewing: false, idleResumable: false,
    recentHistory: legacy.conversation,
    observedSession: { directory: '/proj/a', sessionId: 's-obs', title: 'Obs', additionalDirectories: ['/proj/b'] },
    selectedDirectory: '/proj/a',
  })
  assert.equal(fromObserved.source, 'last')
  assert.equal(fromObserved.sessionId, 's-obs')
  assert.deepEqual([...fromObserved.additionalDirectories], ['/proj/b'])

  // 3. When host explicitly sets lastSession: null (or no observedSession), fall back to recentHistory even with empty transcript.
  const fromRecent = continueHelpers.resolveContinuableSession({
    snapshot: { phase: 'idle', lastSession: null, transcript: [{ id: 'n1', kind: 'notice', text: 'disconnected' }] },
    connected: false, connecting: false, viewing: false, idleResumable: false,
    recentHistory: legacy.conversation,
    observedSession: { directory: '/proj/a', sessionId: 's-stale', title: 'Stale' },
    selectedDirectory: '/proj/a',
  })
  assert.equal(fromRecent.source, 'recent')
  assert.equal(fromRecent.historyId, 'h2')
  assert.equal(fromRecent.sessionId, 'native-2')

  // 4. Connected or no sessions yields null.
  assert.equal(continueHelpers.resolveContinuableSession({
    snapshot: { phase: 'ready', lastSession: null },
    connected: true, connecting: false, viewing: false, idleResumable: false,
    recentHistory: legacy.conversation, observedSession: null, selectedDirectory: '/proj/a',
  }), null)
  assert.equal(continueHelpers.resolveContinuableSession({
    snapshot: { phase: 'idle', lastSession: null },
    connected: false, connecting: false, viewing: false, idleResumable: false,
    recentHistory: null, observedSession: null, selectedDirectory: '/proj/a',
  }), null)
})

test('resolveContinuableSession scopes every source to the selected workspace and waits for loading', () => {
  const base = {
    snapshot: {
      phase: 'idle',
      lastSession: { directory: '/proj/a', sessionId: 's-last', title: 'Last', additionalDirectories: ['/root/extra'] },
    },
    connected: false, connecting: false, viewing: false, idleResumable: false,
    recentHistory: { id: 'h-b', project: '/proj/b', nativeSessionId: 's-recent-b', title: 'Recent B' },
    observedSession: { directory: '/proj/a', sessionId: 's-obs', title: 'Observed' },
    selectedDirectory: '/proj/b',
  }
  const fallbackB = continueHelpers.resolveContinuableSession(base)
  assert.equal(fallbackB.source, 'recent', 'snapshot.lastSession from project A must not resume from project B')
  assert.equal(fallbackB.sessionId, 's-recent-b')
  assert.equal(continueHelpers.resolveContinuableSession({
    ...base, recentHistory: { id: 'unscoped', nativeSessionId: 'unknown' },
  }), null, 'a record without a confirmed project cannot be used to resume by history ID')
  assert.equal(continueHelpers.resolveContinuableSession({
    ...base,
    recentHistory: { id: 'h-c', project: '/proj/c', nativeSessionId: 's-recent-c', title: 'Recent C' },
  }), null, 'selected project B has neither in-memory nor preview session')
  assert.equal(continueHelpers.resolveContinuableSession({
    ...base,
    snapshot: { phase: 'idle' },
    selectedDirectory: '/proj/c',
  }), null, 'observed session from project A must not resume from project C')
  assert.equal(continueHelpers.resolveContinuableSession({
    ...base,
    snapshot: { phase: 'idle', lastSession: null },
    selectedDirectory: '/proj/c',
  }), null, 'recent preview from project B must not resume from project C')

  const recentB = continueHelpers.resolveContinuableSession({
    ...base,
    snapshot: { phase: 'idle', lastSession: null },
  })
  assert.equal(recentB.source, 'recent')
  assert.equal(recentB.historyId, 'h-b')
  assert.equal(recentB.sessionId, 's-recent-b')
  assert.equal(recentB.directory, '/proj/b')

  assert.equal(continueHelpers.resolveContinuableSession({ ...base, recentHistoryLoading: true }), null,
    'a preview being refreshed cannot be continued')

  const identity = continueHelpers.normalizeSessionIdentity({
    directory: '/proj/a', sessionId: 's-last', title: null, additionalDirectories: ['/root/extra', 7, ''],
  })
  assert.deepEqual({ ...identity }, {
    directory: '/proj/a', sessionId: 's-last', title: '', additionalDirectories: ['/root/extra'],
  })
  assert.equal(continueHelpers.sameSessionIdentity(identity, {
    directory: '/proj/a', sessionId: 's-last', title: '', additionalDirectories: ['/root/extra'],
  }), true)
  assert.equal(continueHelpers.sameSessionIdentity(identity, {
    directory: '/proj/a', sessionId: 's-last', title: '', additionalDirectories: [],
  }), false)
})

test('recent preview and request planning never show or reselect another workspace', () => {
  const stale = { id: 'h-a', project: '/proj/a', transcript: [{ id: 'm1', kind: 'user', text: 'A' }] }
  const hidden = continueHelpers.resolveIdlePreview({
    isDisconnectedIdle: true,
    snapshotTranscript: [{ id: 'snap-a', kind: 'user', text: 'A' }],
    lastSession: { directory: '/proj/a', sessionId: 's-a' },
    hostOwnsLastSession: true,
    observedSession: null,
    selectedDirectory: '/proj/b',
    recentHistory: stale,
    recentHistoryLoading: false,
  })
  assert.equal(hidden.transcript.length, 0)
  assert.equal(hidden.needsRecentHistory, true)
  assert.equal(hidden.showingRecentHistory, false)

  const loading = continueHelpers.resolveIdlePreview({
    isDisconnectedIdle: true,
    snapshotTranscript: [],
    lastSession: null,
    hostOwnsLastSession: true,
    observedSession: null,
    selectedDirectory: '/proj/b',
    recentHistory: { ...stale, project: '/proj/b' },
    recentHistoryLoading: true,
  })
  assert.equal(loading.transcript.length, 0)
  assert.equal(loading.showingRecentHistory, false)

  const matching = continueHelpers.resolveIdlePreview({
    isDisconnectedIdle: true,
    snapshotTranscript: [],
    lastSession: null,
    hostOwnsLastSession: true,
    observedSession: null,
    selectedDirectory: '/proj/b',
    recentHistory: { id: 'h-b', project: '/proj/b', transcript: [{ id: 'm2', kind: 'user', text: 'B' }] },
    recentHistoryLoading: false,
  })
  assert.equal(matching.showingRecentHistory, true)
  assert.equal(matching.transcript[0].id, 'm2')
  assert.equal(matching.needsRecentHistory, true)

  const unscoped = continueHelpers.resolveIdlePreview({
    isDisconnectedIdle: true,
    snapshotTranscript: [
      { id: 'old-user', kind: 'user', text: 'Earlier project message' },
      { id: 'exit-notice', kind: 'notice', level: 'error', text: 'agent-exited' },
      { id: 'acp-error', kind: 'acp-notice', title: 'ACP error' },
    ],
    lastSession: null,
    hostOwnsLastSession: true,
    observedSession: null,
    selectedDirectory: '/proj/b',
    recentHistory: null,
    recentHistoryLoading: true,
  })
  assert.deepEqual([...unscoped.transcript.map(entry => entry.id)], ['exit-notice', 'acp-error'],
    'unscoped notices stay visible while no project-owned transcript exists')
  assert.equal(unscoped.needsRecentHistory, true)
  const unscopedWithPreview = continueHelpers.resolveIdlePreview({
    isDisconnectedIdle: true,
    snapshotTranscript: [
      { id: 'old-user', kind: 'user', text: 'Earlier project message' },
      { id: 'exit-notice', kind: 'notice', level: 'error', text: 'agent-exited' },
      { id: 'acp-error', kind: 'acp-notice', title: 'ACP error' },
    ],
    lastSession: null,
    hostOwnsLastSession: true,
    observedSession: null,
    selectedDirectory: '/proj/b',
    recentHistory: { id: 'h-b', project: '/proj/b', transcript: [{ id: 'm2', kind: 'user', text: 'B' }] },
    recentHistoryLoading: false,
  })
  assert.deepEqual([...unscopedWithPreview.transcript.map(entry => entry.id)], ['m2', 'exit-notice', 'acp-error'])

  assert.deepEqual({ ...continueHelpers.resolveRecentHistoryRequest({
    directoryChoice: null, autoSelectedDirectory: null, selectedDirectory: '/proj/default',
  }) }, { manualProject: null, queryProject: null, canAutoSelect: true })
  assert.deepEqual({ ...continueHelpers.resolveRecentHistoryRequest({
    directoryChoice: '/proj/b', autoSelectedDirectory: '/proj/b', selectedDirectory: '/proj/b',
  }) }, { manualProject: null, queryProject: '/proj/b', canAutoSelect: false })
  assert.deepEqual({ ...continueHelpers.resolveRecentHistoryRequest({
    directoryChoice: '/proj/c', autoSelectedDirectory: null, selectedDirectory: '/proj/c',
  }) }, { manualProject: '/proj/c', queryProject: '/proj/c', canAutoSelect: false })
  assert.deepEqual({ ...continueHelpers.resolveRecentHistoryRequest({
    directoryChoice: '/proj/c', autoSelectedDirectory: '/proj/b', selectedDirectory: '/proj/c',
  }) }, { manualProject: '/proj/c', queryProject: '/proj/c', canAutoSelect: false })
})

test('choosing a launch project never reads history or changes the resume target', () => {
  const select = SOURCE.slice(SOURCE.indexOf('const selectSessionProject ='), SOURCE.indexOf('requestSessionHistory(path)') + 'requestSessionHistory(path)'.length)
  for (const idleResumable of [true, false]) {
    const calls = []
    const workspaceSource = createWorkspaceSource(null)
    const choose = runInNewContext(`${select}\n}\nselectSessionProject`, {
      pending: false, resumeBusy: false, historyViewBusy: false, localOpenInFlightRef: { current: false },
      idleResumable, sessionMenuAnchor: 'composer', directoryPaths: new Set(['/other']),
      props: { workspaceSource }, closeSessionMenu: focus => calls.push(focus),
      requestSessionHistory: () => assert.fail('launch selection must not request history'),
    })
    choose('/other')
    assert.equal(workspaceSource.getSnapshot().explicit, '/other')
    assert.deepEqual(calls, [true])
    choose('/unregistered')
    assert.equal(workspaceSource.getSnapshot().explicit, '/other')
  }
})

test('suspended and disconnected cards share independent continue and launch rows', () => {
  const card = SOURCE.slice(SOURCE.indexOf('const renderStartCard ='), SOURCE.indexOf('const renderQueueActions ='))
  assert.match(SOURCE, /const resumeTarget = idleResumable \? idleSession : continuableSession/)
  assert.match(card, /resumeTarget === null \? null : h\(React.Fragment,[\s\S]*title: resumeTarget.directory[\s\S]*t\('action.continue'\)/)
  assert.match(card, /toggleSessionMenu\('composer'\)[\s\S]*createNewSession\(launchDirectory\)/)
  assert.equal(SOURCE.match(/renderStartCard\(\)/g)?.length, 2)
  assert.match(card, /sessionMenuAnchor === 'composer' \? renderSessionMenu\(\)/)
})

test('history continuation wiring clears stale previews, gates loading, and shares success handling', () => {
  assert.match(SOURCE, /recentHistoryLoading,\s+observedSession,\s+selectedDirectory,/)

  const selectStart = SOURCE.indexOf('const selectSessionProject =')
  const selectEnd = SOURCE.indexOf('requestSessionHistory(path)', selectStart)
  assert.ok(selectStart >= 0 && selectEnd > selectStart)
  const selectBlock = SOURCE.slice(selectStart, selectEnd)
  assert.match(selectBlock, /recentHistoryRequestRef\.current \+= 1/)
  assert.match(selectBlock, /autoSelectedDirRef\.current = null/)
  assert.match(selectBlock, /setRecentHistory\(null\)/)
  assert.match(selectBlock, /setRecentHistoryLoading\(true\)/)
  assert.match(selectBlock, /setRecentHistoryRevision\(n => n \+ 1\)/)

  const loadStart = SOURCE.indexOf('const request = resolveRecentHistoryRequest')
  const loadEnd = SOURCE.indexOf('const recentHistoryId =', loadStart)
  assert.ok(loadStart >= 0 && loadEnd > loadStart)
  const loadBlock = SOURCE.slice(loadStart, loadEnd)
  assert.match(loadBlock, /setRecentHistory\(null\)/)
  assert.match(loadBlock, /setRecentHistoryLoading\(true\)/)
  assert.match(loadBlock, /setRecentHistoryLoading\(false\)/)
  assert.match(loadBlock, /autoSelectedDirRef\.current = conversation\.project/)
  assert.match(loadBlock, /recentHistoryRequestRef\.current !== requestVersion/)
  assert.match(loadBlock, /isAutoChoice && recentHistoryLoading !== true/)
  assert.match(SOURCE, /const initialSessionDirectory = isDisconnectedIdle\s+\? normalizeSessionIdentity\(snapshot\.lastSession\)\?\.directory \?\? null/)
  assert.match(SOURCE, /const selectedDirectory = activeDirectoryChoice !== null && directoryPaths\.has\(activeDirectoryChoice\)/)

  const continueStart = SOURCE.indexOf('const continueRecentSession = async')
  const continueEnd = SOURCE.indexOf('const renderStartCard =', continueStart)
  assert.ok(continueStart >= 0 && continueEnd > continueStart)
  const continueBlock = SOURCE.slice(continueStart, continueEnd)
  assert.match(SOURCE, /const acceptContinuedSession =/)
  assert.equal(continueBlock.split('acceptContinuedSession(result.value, continuableSession.title)').length - 1, 2)
})
