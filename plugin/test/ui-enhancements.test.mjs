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
const imageHelpers = runInNewContext(
  `${extractRegion('image-compress')}\n({ IMAGE_COMPRESS_MAX_EDGE, COMPRESSIBLE_IMAGE_MIMES, computeScaledDimensions, replaceImageExtension, compressImageToBudget })`,
)
const continueHelpers = runInNewContext(
  `${extractRegion('continue-session')}\n({ parseLatestHistoryEnvelope, resolveContinuableSession })`,
)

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
          cb({ size: simulatedBytes, arrayBuffer: async () => buf.buffer })
        },
      }),
    },
  )
  assert.equal(closed, true)
  assert.ok(compressed !== null)
  assert.equal(compressed.mimeType, 'image/jpeg')
  assert.equal(compressed.name, 'screen.jpg')
  assert.ok(compressed.size <= 200_000)
  assert.ok(attempts[0].w === 2000 && attempts[0].h === 1500)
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
    'action.continueUnavailable',
    'notice.disconnectedUnavailable',
    'notice.recentHistory',
  ]) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} must be translated in both EN and ZH`)
  }
  assert.match(SOURCE, /className: 'dsh-agchat-needs-you'/)
  assert.match(SOURCE, /className: 'dsh-agchat-quota-card'/)
  assert.match(SOURCE, /className: 'dsh-agchat-history-group-count'/)
  assert.match(SOURCE, /className: 'dsh-agchat-start-actions'/)
  assert.match(SOURCE, /className: 'dsh-agchat-button dsh-agchat-start-button dsh-agchat-continue-button'/)
  assert.match(SOURCE, /className: 'dsh-agchat-idle-session-actions'/)
  assert.match(SOURCE, /onClick: \(\) => \{ void createNewSession\(idleSession\?\.directory \|\| selectedDirectory\) \}/)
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
