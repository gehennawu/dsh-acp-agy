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
  assert.match(SOURCE, /createNewSession\(launchDirectory, idleResumable\)/)
  assert.match(SOURCE, /chosenAdditional = additionalFor\(launchDirectory\)/)
  const loadStart = SOURCE.indexOf('const requestVersion = recentHistoryRequestRef.current + 1')
  const loadEnd = SOURCE.indexOf('const recentHistoryId =', loadStart)
  assert.ok(loadStart >= 0 && loadEnd > loadStart)
  assert.doesNotMatch(SOURCE.slice(loadStart, loadEnd), /workspaceSource\.(remember|choose)\(/)
})

test('both panels follow the main workspace while choose and remember stay distinct', () => {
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
  source.choose('/manual')
  assert.equal(source.getSnapshot().explicit, '/manual')
  assert.equal(source.getSnapshot().remembered, null)
  assert.equal(source.getSnapshot().active, '/registered')
  assert.equal(data.size, 0, 'choosing a launch project has not used it yet')
  source.remember('/manual')
  assert.equal(source.getSnapshot().remembered, '/manual')
  assert.equal(source.getSnapshot().explicit, null)
  assert.equal([...data.values()][0], '/manual')
  source.choose('/other')
  assert.equal(source.getSnapshot().explicit, '/other')
  assert.equal(source.getSnapshot().remembered, '/manual')
  source.remember('/manual', false)
  assert.equal(source.getSnapshot().explicit, '/other', 'a passive remember keeps an explicit new-session choice')
  assert.equal(source.getSnapshot().remembered, '/manual')
  source.clearChoice()
  assert.equal(source.getSnapshot().explicit, null)
  assert.equal(source.getSnapshot().remembered, '/manual')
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
  assert.equal(createWorkspaceSource(storage).getSnapshot().remembered, '/manual')
  stop()
  assert.equal(callbacks.size, 0)
  assert.equal(source.getSnapshot().active, null)
  const blocked = createWorkspaceSource({ getItem() { throw Error() }, setItem() { throw Error() } })
  blocked.choose('/manual')
  assert.equal(blocked.getSnapshot().explicit, '/manual')
  assert.equal(blocked.getSnapshot().remembered, null)
  blocked.remember('/manual')
  assert.equal(blocked.getSnapshot().remembered, '/manual')
  assert.equal(blocked.getSnapshot().explicit, null)
})

const continueHelpers = runInNewContext(
  `${extractRegion('continue-session')}\n({ resolvePreviewDirectory, needsDraftTransfer, parseLatestHistoryEnvelope, resolveContinuableSession, normalizeSessionIdentity, sameSessionIdentity, resolveIdlePreview })`,
)

test('cross-project starts and history resumes require consent before carrying the shared draft', () => {
  const { needsDraftTransfer } = continueHelpers
  const draft = { text: 'A only', attachments: [] }
  assert.equal(needsDraftTransfer('/a', '/b', draft), true)
  assert.equal(needsDraftTransfer('/a', '/a', draft), false)
  assert.equal(needsDraftTransfer('/a', '/b', { text: '', attachments: [{}] }), true)
  assert.equal(needsDraftTransfer('/a', '/b', { text: '', attachments: [] }), false)
  assert.match(SOURCE, /if \(!hasSessionSlots && !allowDraftTransfer\(viewingHistory\.project\)\) return/)
  assert.match(SOURCE, /if \(!hasSessionSlots && !allowDraftTransfer\(targetDirectory \|\| defaultDirectory\)\) return/)
  assert.match(SOURCE, /if \(!allowDraftTransfer\(destination, true\)\) return/)
  assert.match(SOURCE, /if \(!allowDraftTransfer\(connectedDirectory, true\)\) return/)
  assert.match(SOURCE, /if \(!hasSessionSlots && !sending && !allowDraftTransfer\(continuableSession\.directory\)\) return/)
  assert.match(SOURCE, /t\(sending \? 'idle\.sendDraft' : 'idle\.moveDraft'/)
  assert.match(SOURCE, /const from = draftStore\.getDirectory\(\)/)
  assert.match(SOURCE, /const setText = \(nextOrUpdater, origin\) => draftStore\.setText\(nextOrUpdater, origin \?\? draftOriginRef\.current\)/)
  assert.match(SOURCE, /const setAttachments = \(nextOrUpdater, origin\) => draftStore\.setAttachments\(nextOrUpdater, origin \?\? draftOriginRef\.current\)/)
  assert.match(SOURCE, /setAttachments\(nextAttachments, item\.directory\)/)
  assert.match(SOURCE, /setText\(nextText, item\.directory\)/)
  assert.match(SOURCE, /if \(hasExistingDraft && needsDraftTransfer\(item\.directory, targetDirectory, \{ text: item\.text, attachments: item\.attachments \}\)\) \{\s+if \(!window\.confirm\(t\('idle\.moveDraft', \{ from: item\.directory, to: targetDirectory \}\)\)\) return\s+\}/)
  assert.match(SOURCE, /const rememberSessionWorkspace = \(directory\) => \{\s+if \(typeof directory !== 'string' \|\| directory === ''\) return\s+props\.workspaceSource\.remember\(directory, true\)\s+\}/)
  assert.match(SOURCE, /const adoptSessionWorkspace = \(directory\) => \{\s+if \(typeof directory !== 'string' \|\| directory === ''\) return[\s\S]*?if \(!hasSessionSlots\) draftStore\.setDirectory\(directory\)\s+rememberSessionWorkspace\(directory\)\s+\}/)
  assert.equal((SOURCE.match(/props\.workspaceSource\.remember\(/g) ?? []).length, 1, 'all workspace remembers flow through one helper')
  assert.match(SOURCE, /adoptSessionWorkspace\(result\.value\.directory \|\| viewingHistory\.project\)/)
  assert.match(SOURCE, /adoptSessionWorkspace\(resumedView\.directory \|\| idleSession\.directory\)/)
  assert.match(SOURCE, /adoptSessionWorkspace\(view\.directory \|\| continuableSession\?\.directory \|\| ''\)/)
})

test('preview directory scopes only the right pane and idle reads never leave it', () => {
  const { resolvePreviewDirectory, resolveIdlePreview, resolveContinuableSession } = continueHelpers
  const paths = new Set(['/a', '/b', '/empty'])
  assert.equal(resolvePreviewDirectory(false, '/b', paths), '', 'the main panel never auto-opens a workspace preview')
  assert.equal(resolvePreviewDirectory(true, '/b', paths), '/b')
  assert.equal(resolvePreviewDirectory(true, '/a', paths), '/a')
  assert.equal(resolvePreviewDirectory(true, '/removed', paths), '', 'an unregistered workspace never falls back to global history')
  assert.equal(resolvePreviewDirectory(true, null, paths), '')
  const recentHistory = { id: 'store-b', project: '/b', nativeSessionId: 'native-b', transcript: [{ text: 'B' }] }
  const input = {
    projectOnly: true, isDisconnectedIdle: true, snapshot: { lastSession: null },
    snapshotTranscript: [{ kind: 'user', text: 'A' }, { kind: 'notice', text: 'disconnected' }],
    hostOwnsLastSession: true, selectedDirectory: resolvePreviewDirectory(true, '/b', paths), recentHistory,
  }
  const preview = resolveIdlePreview(input)
  assert.equal(preview.transcript, recentHistory.transcript)
  assert.equal(preview.needsRecentHistory, true)
  assert.equal(preview.showingRecentHistory, true)
  assert.equal(resolveContinuableSession(input).sessionId, 'native-b')

  const empty = { ...input, selectedDirectory: resolvePreviewDirectory(true, '/empty', paths), recentHistory: null }
  const emptyPreview = resolveIdlePreview(empty)
  assert.equal(emptyPreview.transcript.length, 0)
  assert.equal(emptyPreview.showingRecentHistory, false)
  assert.equal(emptyPreview.needsRecentHistory, true, 'a registered empty workspace still asks for its latest history')
  assert.equal(resolveContinuableSession(empty), null)

  for (const active of ['/removed', null]) {
    const selectedDirectory = resolvePreviewDirectory(true, active, paths)
    assert.equal(selectedDirectory, '')
    const unscoped = { ...input, selectedDirectory, recentHistory: null }
    assert.equal(resolveIdlePreview(unscoped).transcript.length, 0)
    assert.equal(resolveIdlePreview(unscoped).needsRecentHistory, false,
      'no valid workspace means no history read')
    assert.equal(resolveContinuableSession(unscoped), null)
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

test('child notifications identify the source and update once on queue growth', () => {
  const t = (key, values) => values?.title ?? values?.count ?? key
  for (const kind of ['permission', 'elicitation']) {
    const step = (prev, queuedCount) => notifyHelpers.nextNotificationEvent(prev, {
      connected: true, working: true, hidden: true, permission: null, elicitation: null,
      [kind]: { id: 'opaque', sourceSessionId: 'child', sourceTitle: 'Research', queuedCount },
    }, t)
    const first = step({}, 0)
    assert.match(first.event.body, /^Research · /)
    const more = step(first.state, 2)
    assert.equal(more.event.tag, first.event.tag)
    assert.match(more.event.body, / · 2$/)
    assert.equal(step(more.state, 2).event, null)
    assert.equal(step(more.state, 1).event, null)
  }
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

  for (const stopReason of ['refusal', 'max_tokens', 'unknown', undefined]) {
    const rAbnormal = notifyHelpers.nextNotificationEvent(
      { working: true, permissionKey: null, elicitationKey: null, finishedEntryId: null },
      { connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: { ...doneEntry, id: `a-${String(stopReason)}`, stopReason }, hidden: true },
      t,
    )
    assert.equal(rAbnormal.event, null, `stopReason=${String(stopReason)} must not fire a normal completion notification`)
  }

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
    'action.resume',
    'idle.sendDraft',
    'session.startFresh',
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
  assert.equal(SOURCE.match(/void createNewSession\(launchDirectory\b/g)?.length, 1)
  assert.match(SOURCE, /readLatestHistory\(/)
  assert.match(SOURCE, /\.dsh-agchat-md-checkbox\[data-state="in-progress"\]/)
  assert.match(SOURCE, /\.dsh-agchat-md a\[data-external="true"\]::after/)
  const bellBlock = SOURCE.match(/function BellIcon[\s\S]*?\n    \}/)?.[0] ?? ''
  assert.match(bellBlock, /OutlineIcon\(size,\s*\[\s*h\('path',/, 'BellIcon must pass SVG path elements rather than raw strings')
  const bellOffBlock = SOURCE.match(/function BellOffIcon[\s\S]*?\n    \}/)?.[0] ?? ''
  assert.match(bellOffBlock, /OutlineIcon\(size,\s*\[\s*h\('path',/, 'BellOffIcon must pass SVG path elements rather than raw strings')
  assert.match(SOURCE, /icon:\s*notifyEnabled \? BellOffIcon : BellIcon/)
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

test('recent preview stays inside the requested workspace and never fetches without one', () => {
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

  // Empty lastSession B must never display an older history A while Continue targets B.
  const mismatchedEmpty = {
    isDisconnectedIdle: true,
    projectOnly: true,
    snapshot: { phase: 'idle', lastSession: { directory: '/proj/a', sessionId: 'B' } },
    snapshotTranscript: [],
    lastSession: { directory: '/proj/a', sessionId: 'B' },
    hostOwnsLastSession: true,
    observedSession: null,
    selectedDirectory: '/proj/a',
    recentHistory: {
      id: 'h-a',
      project: '/proj/a',
      nativeSessionId: 'A',
      transcript: [{ id: 'm-a', kind: 'user', text: 'from A' }],
    },
    recentHistoryLoading: false,
    connected: false,
    connecting: false,
    viewing: false,
    idleResumable: false,
  }
  const mismatchedPreview = continueHelpers.resolveIdlePreview(mismatchedEmpty)
  assert.equal(mismatchedPreview.showingRecentHistory, false)
  assert.equal(mismatchedPreview.transcript.length, 0)
  assert.equal(mismatchedPreview.needsRecentHistory, false)
  assert.equal(continueHelpers.resolveContinuableSession(mismatchedEmpty)?.sessionId, 'B')

  // When recentHistory belongs to the same native session B, preview and continue stay aligned.
  const sameNativePreview = continueHelpers.resolveIdlePreview({
    ...mismatchedEmpty,
    recentHistory: { ...mismatchedEmpty.recentHistory, nativeSessionId: 'B' },
  })
  assert.equal(sameNativePreview.showingRecentHistory, true)
  assert.equal(sameNativePreview.transcript[0].id, 'm-a')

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

  for (const selectedDirectory of ['', null, undefined]) {
    const unscoped = continueHelpers.resolveIdlePreview({
      isDisconnectedIdle: true,
      snapshotTranscript: [],
      lastSession: { directory: '/proj/a', sessionId: 's-a' },
      hostOwnsLastSession: true,
      observedSession: null,
      selectedDirectory,
      recentHistory: stale,
      recentHistoryLoading: false,
    })
    assert.equal(unscoped.transcript.length, 0, 'no workspace preview falls back to another project')
    assert.equal(unscoped.showingRecentHistory, false)
    assert.equal(unscoped.needsRecentHistory, false, 'an empty preview directory never issues a history request')
  }
})

test('choosing a launch project records only the composer choice and never reads history', () => {
  const select = SOURCE.slice(SOURCE.indexOf('const selectSessionProject ='), SOURCE.indexOf('requestSessionHistory(path)') + 'requestSessionHistory(path)'.length)
  for (const idleResumable of [true, false]) {
    const calls = []
    const workspaceSource = createWorkspaceSource(null)
    const choose = runInNewContext(`${select}\n}\nselectSessionProject`, {
      pending: false, resumeBusy: false, historyViewBusy: false, localOpenInFlightRef: { current: false },
      idleResumable, sessionMenuAnchor: 'composer', sessionMenu: { directory: '/previous' }, directoryPaths: new Set(['/other']),
      props: { workspaceSource }, closeSessionMenu: focus => calls.push(['close', focus]),
      clearSessionSearch: () => calls.push(['clear']), sessionMenuQueryRef: { current: '' },
      setSessionMenuQuery: value => calls.push(['query', value]), sessionFolderPathRef: { current: '' },
      sessionHistoryRowRef: { current: null }, focusProjectSearchRef: { current: false },
      requestSessionHistory: () => assert.fail('launch selection must not request history'),
    })
    choose('/other')
    assert.equal(workspaceSource.getSnapshot().explicit, '/other')
    assert.equal(workspaceSource.getSnapshot().remembered, null, 'choosing a new-session project does not mark it used')
    assert.deepEqual(calls, [['close', true]])
    calls.length = 0
    choose('/unregistered')
    assert.equal(workspaceSource.getSnapshot().explicit, '/other')
    assert.deepEqual(calls, [['close', true]])
  }
  const calls = []
  const workspaceSource = createWorkspaceSource(null)
  const browse = runInNewContext(`${select}\n}\nselectSessionProject`, {
    pending: false, resumeBusy: false, historyViewBusy: false, localOpenInFlightRef: { current: false },
    idleResumable: false, sessionMenuAnchor: 'header', sessionMenu: { directory: '/previous' }, directoryPaths: new Set(['/other']),
    props: { workspaceSource }, closeSessionMenu: () => assert.fail('browsing history must not close the menu'),
    clearSessionSearch: () => calls.push(['clear']), sessionMenuQueryRef: { current: '' },
    setSessionMenuQuery: value => calls.push(['query', value]), sessionFolderPathRef: { current: '' },
    sessionHistoryRowRef: { current: null }, focusProjectSearchRef: { current: false },
    requestSessionHistory: path => calls.push(['history', path]),
  })
  browse('/other')
  assert.equal(workspaceSource.getSnapshot().explicit, null)
  assert.equal(workspaceSource.getSnapshot().remembered, null)
  assert.deepEqual(calls, [['clear'], ['query', ''], ['history', '/other']])
})

test('empty states center the primary launch card, while previews and suspended chats show a compact resume card with no composer until connected', () => {
  const controls = SOURCE.slice(SOURCE.indexOf('const renderResumeRow ='), SOURCE.indexOf('const renderQueueActions ='))
  assert.match(SOURCE, /const resumeTarget = idleResumable \? idleSession : continuableSession/)
  assert.match(SOURCE, /const resumeLabel = t\(idleResumable \? 'action\.resume' : 'action\.continue'\)/)
  assert.match(controls, /const renderResumeRow = \(\) => h\('div', \{\s*className: 'dsh-agchat-resume-card',[\s\S]*?className: 'dsh-agchat-resume-main'[\s\S]*?className: 'dsh-agchat-resume-project'[\s\S]*?h\(HistoryIcon, \{ size: 14 \}\)[\s\S]*?className: 'dsh-agchat-resume-actions'[\s\S]*?'data-variant': 'primary'[\s\S]*?'aria-label': `\$\{resumeLabel\}: \$\{resumeTarget\.directory\}`[\s\S]*?onClick: \(\) => \{ void continueSession\(\) \}[\s\S]*?t\('idle\.draftPreserved'\)/)
  assert.match(controls, /const renderProjectPicker = \(\) => h\(React\.Fragment, null,[\s\S]*?sessionMenuAnchor === 'composer' \? renderSessionMenu\(\) : null,[\s\S]*?onClick: \(\) => toggleSessionMenu\('composer'\)/)
  const start = controls.slice(controls.indexOf('const renderStartCard ='))
  assert.match(start, /const renderStartCard = \(variant = 'welcome'\) => \{[\s\S]*?className: isWelcome \? 'dsh-agchat-start' : 'dsh-agchat-start dsh-agchat-start-strip'[\s\S]*?renderProjectPicker\(\),[\s\S]*?'data-variant': isWelcome \? 'primary' : undefined,[\s\S]*?'aria-label': `\$\{t\('action\.connect'\)\}: \$\{launchDirectory \|\| selectedProjectName\}`[\s\S]*?onClick: \(\) => \{ void createNewSession\(launchDirectory, idleResumable\) \}[\s\S]*?className: 'dsh-agchat-launch-card'/)
  assert.doesNotMatch(start, /resume-project|action\.continue|action\.resume|continueSession/)
  const createBlock = SOURCE.slice(SOURCE.indexOf('const createNewSession = async'), SOURCE.indexOf('const openSessionHistory ='))
  assert.match(createBlock, /const createNewSession = async \(targetDirectory, replace = connected \|\| idleResumable\)/)
  assert.match(createBlock, /const payload = targetDirectory === '' \? \{ replace \} : \{ directory: targetDirectory, replace \}/,
    'history previews must not replace another page\'s live session')
  const welcome = SOURCE.slice(SOURCE.indexOf('dsh-agchat-welcome-logo'), SOURCE.indexOf("className: 'dsh-agchat-composer'"))
  assert.match(welcome, /welcomeLaunchMounted \? renderStartCard\('welcome'\) : null/)
  const outer = SOURCE.slice(SOURCE.indexOf('renderPlanDock()'), SOURCE.indexOf("className: 'dsh-agchat-card'"))
  assert.match(outer, /isDisconnectedIdle && resumeTarget === null && !welcomeLaunchMounted && !previewPending \? renderStartCard\('welcome'\) : null/)
  assert.match(outer, /resumeTarget !== null \? renderResumeRow\(\) : null/)
  assert.match(outer, /!connected \? null : h\('div', \{/)
  const belowCard = SOURCE.slice(SOURCE.indexOf("h(SendIcon, { size: 16 })"), SOURCE.indexOf('renderComposerDock()'))
  assert.match(belowCard, /resumeTarget !== null \? renderStartCard\('secondary'\) : null/)
  const toolbar = SOURCE.slice(SOURCE.indexOf("className: 'dsh-agchat-toolbar'"), SOURCE.indexOf('ref: fileRef'))
  assert.doesNotMatch(toolbar, /renderProjectPicker/)
  assert.equal(SOURCE.match(/renderStartCard\(/g)?.length, 3)
  assert.equal(SOURCE.match(/renderResumeRow\(\)/g)?.length, 1)
  assert.equal(SOURCE.match(/renderProjectPicker\(\)/g)?.length, 1)
  assert.doesNotMatch(SOURCE, /showStartCard/)
  // Connected header "+" uses inline confirmation instead of browser window.confirm.
  assert.match(SOURCE, /const renderFreshConfirm = \(\) =>/)
  assert.match(SOURCE, /renderFreshConfirm\(\),/)
  assert.doesNotMatch(SOURCE, /window\.confirm\(t\('session\.startFresh'\)\)/)
})

test('history continuation wiring clears stale previews, gates loading, and shares success handling', () => {
  assert.match(SOURCE, /const previewDirectory = resolvePreviewDirectory\(inRightSidebar && !freshChat, workspace\.active, directoryPaths\)/)
  assert.match(SOURCE, /const selectedDirectory = previewDirectory \|\| launchDirectory/)
  assert.match(SOURCE, /if \(connected \|\| idleSession\) setFreshChat\(false\)/)
  assert.doesNotMatch(SOURCE, /const usedDirectory =|props\.workspaceSource\.remember\(usedDirectory/,
    'passive snapshot polls must not overwrite this browser\'s remembered launch workspace')
  const idlePreviewStart = SOURCE.indexOf('const idlePreview = useMemo(')
  const idlePreviewEnd = SOURCE.indexOf('const needsRecentHistory =', idlePreviewStart)
  assert.ok(idlePreviewStart >= 0 && idlePreviewEnd > idlePreviewStart)
  const idlePreviewBlock = SOURCE.slice(idlePreviewStart, idlePreviewEnd)
  assert.match(idlePreviewBlock, /observedSession,/)
  assert.match(idlePreviewBlock, /selectedDirectory: previewDirectory,/)
  assert.match(idlePreviewBlock, /recentHistoryLoading,/)

  const selectStart = SOURCE.indexOf('const selectSessionProject =')
  const selectEnd = SOURCE.indexOf('requestSessionHistory(path)', selectStart)
  assert.ok(selectStart >= 0 && selectEnd > selectStart)
  const selectBlock = SOURCE.slice(selectStart, selectEnd)
  const composerBranch = selectBlock.slice(0, selectBlock.indexOf("if (sessionMenu?.directory === path) return"))
  assert.match(composerBranch, /if \(sessionMenuAnchor === 'composer'\) \{\s+if \(directoryPaths\.has\(path\)\) props\.workspaceSource\.choose\(path\)\s+closeSessionMenu\(true\)\s+return\s+\}/)
  assert.doesNotMatch(composerBranch, /setRecentHistory|setRecentHistoryLoading|recentHistoryRequestRef|workspaceSource\.(remember|clearChoice)/,
    'a new-session project choice must not touch the automatic preview')

  assert.match(SOURCE, /if \(!needsRecentHistory \|\| !visible \|\| !previewDirectory\) \{\s+setRecentResult\(null\)\s+setRecentHistoryLoading\(false\)/)
  const loadStart = SOURCE.indexOf('const requestVersion = recentHistoryRequestRef.current + 1')
  const loadEnd = SOURCE.indexOf('const recentHistoryId =', loadStart)
  assert.ok(loadStart >= 0 && loadEnd > loadStart)
  const loadBlock = SOURCE.slice(loadStart, loadEnd)
  assert.match(loadBlock, /setRecentHistory\(null\)/)
  assert.match(loadBlock, /setRecentHistoryLoading\(true\)/)
  assert.match(loadBlock, /setRecentHistoryLoading\(false\)/)
  assert.match(loadBlock, /const result = await readLatestHistory\(previewDirectory, controller\.signal\)/)
  assert.match(loadBlock, /cancelled \|\| revokedRef\.current \|\| recentHistoryRequestRef\.current !== requestVersion/)
  assert.match(loadBlock, /conversation\.project !== previewDirectory/)
  assert.doesNotMatch(loadBlock, /autoSelect|setDirectoryChoice|workspaceSource\.(choose|remember)/)
  assert.match(SOURCE, /const acceptContinuedSession =/)

  const continueStart = SOURCE.indexOf('const continueRecentSession = async')
  const continueEnd = SOURCE.indexOf('const resumeTarget =', continueStart)
  assert.ok(continueStart >= 0 && continueEnd > continueStart)
  const continueBlock = SOURCE.slice(continueStart, continueEnd)
  assert.equal(continueBlock.split('acceptContinuedSession(result.value, continuableSession.title)').length - 1, 2)
  assert.match(continueBlock, /if \(!hasSessionSlots && !sending && !allowDraftTransfer\(continuableSession\.directory\)\) return/)
  assert.doesNotMatch(continueBlock, /\/connect/)
  assert.doesNotMatch(SOURCE, /resolvePreviewScope|resolveRecentHistoryRequest|directoryChoice|autoSelectedDirRef|showStartCard/)
})
