import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const region = (name, end) => {
  const start = SOURCE.indexOf(`// #region ${name}`)
  const finish = SOURCE.indexOf(`// #endregion ${end}`, start)
  assert.ok(start >= 0 && finish > start, `missing ${name} region`)
  return SOURCE.slice(start, finish)
}
const slotApi = new Function(`${region('session-slots', 'session-slots')}; return { sessionSlotsOf, sessionActionBody, backgroundWaitingSessions, sessionRowLabels, sessionFolderLabels, orderedLiveSessions, liveTabLayout, livePhase }`)()
const draftApi = new Function('DRAFT_TEXT_STORAGE_KEY', 'DRAFT_DIRECTORY_STORAGE_KEY', 'QUEUED_STORAGE_KEY', `${region('session-drafts', 'session-drafts')}; return { createScopedDraftStore }`)('dsh-agchat-draft-text', 'dsh-agchat-draft-directory', 'dsh-agchat-queued-message')

function storage() {
  const data = new Map()
  return { data, getItem: key => data.has(key) ? data.get(key) : null, setItem: (key, value) => data.set(key, String(value)), removeItem: key => data.delete(key) }
}
function draftBase(backing = null) {
  let text = typeof backing?.getItem('dsh-agchat-draft-text') === 'string' ? backing.getItem('dsh-agchat-draft-text') : ''
  let directory = null
  let attachments = []
  let queued = null
  let auto = null
  let hold = null
  const listeners = new Set()
  const emit = () => listeners.forEach(listener => listener())
  return {
    getSnapshot: () => ({ text, attachments, queued }),
    getDirectory: () => directory,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    setText: next => { text = next; backing?.setItem('dsh-agchat-draft-text', text); emit() },
    setAttachments: next => { attachments = next; emit() },
    setQueued: next => { queued = next; emit() },
    setDirectory: next => { directory = next },
    setPendingConfig() {}, clearPendingConfigs() {}, clearAllPendingConfigs() {}, nextQueueId: () => 'q', getAutoQueueId: () => auto,
    claimAutoQueue: id => { if (auto !== null) return false; auto = id; return true }, clearAutoQueue: id => { if (id === undefined || auto === id) auto = null },
    holdQueueEdit: (id, token) => { if (hold !== null) return false; hold = { id, token }; return true },
    releaseQueueEdit: token => { if (hold?.token === token) hold = null }, getQueueEditHoldId: () => hold?.id ?? null,
    claimConfigFlush: () => true, releaseConfigFlush() {},
  }
}

test('legacy snapshots retain their shape; modern rows are normalized and bounded to known fields', () => {
  assert.deepEqual(slotApi.sessionSlotsOf({ phase: 'ready', sessionId: 'old' }), { activeSlot: '', liveSessions: [], supported: false })
  const view = { activeSlot: 'a', liveSessions: [
    { slot: 'a', sessionId: 's1', directory: '/w', title: 'A', phase: 'working', pendingPermission: false, pendingElicitation: false, secret: 'drop' },
    { slot: 'b', sessionId: 's2', directory: '/w', title: 'B', phase: 'working', pendingPermission: true, pendingElicitation: false },
    { slot: 'b', sessionId: 'duplicate' }, null,
  ] }
  const normalized = slotApi.sessionSlotsOf(view)
  assert.equal(normalized.supported, true)
  assert.equal(normalized.liveSessions.length, 2)
  assert.equal(normalized.liveSessions[0].secret, undefined)
  assert.deepEqual(slotApi.backgroundWaitingSessions(view).map(row => row.slot), ['b'])
})

test('session mutations carry a slot fence, while legacy requests stay unchanged', () => {
  const old = { body: { directory: '/w' } }
  assert.deepEqual(slotApi.sessionActionBody('/connect', old.body, { activeSlot: '' }), old.body)
  const modern = slotApi.sessionActionBody('/connect', old.body, { activeSlot: 'slot-a' })
  assert.deepEqual(modern, { directory: '/w', expectSlot: 'slot-a' })
  assert.deepEqual(old.body, { directory: '/w' }, 'request payload is not mutated in place')
  assert.deepEqual(slotApi.sessionActionBody('/cli-update/install', {}, { activeSlot: 'slot-a' }), {})
  assert.equal(slotApi.sessionActionBody('/permission', { expectSlot: 'old-render' }, { activeSlot: 'new' }).expectSlot, 'old-render')
})

test('unified composer session bar shows status, project and title above input card and expands upward on multi-session', () => {
  const folders = slotApi.sessionFolderLabels(['/work/dsh-service', '/work/dsh-service', '/a/lib/api', '/b/lib/api', 'C:\\dev\\web', '/'])
  assert.equal(folders.get('/work/dsh-service'), 'dsh-service')
  assert.equal(folders.get('/a/lib/api'), 'a/lib/api')
  assert.equal(folders.get('/b/lib/api'), 'b/lib/api')
  assert.equal(folders.get('C:\\dev\\web'), 'web')
  assert.equal(folders.get('/'), '/')

  const rows = [
    { slot: 'recent-a', directory: '/work/a' },
    { slot: 'recent-b', directory: '/work/b' },
    { slot: 'older-b', directory: '/work/b' },
  ]
  assert.deepEqual(slotApi.orderedLiveSessions(rows, '').map(r => r.slot), ['recent-a', 'recent-b', 'older-b'])
  assert.deepEqual(slotApi.orderedLiveSessions(rows, '/work/b').map(r => r.slot), ['recent-b', 'older-b', 'recent-a'])

  assert.match(SOURCE, /renderLiveSessionBar\(\),\s*resumeTarget !== null \? renderResumeRow\(\) : null,\s*!connected \? null : h\('div', \{\s*className: 'dsh-agchat-card'/)
  assert.match(SOURCE, /if \(variant === 'secondary' && hasSessionSlots\) return null/)
  assert.match(SOURCE, /className: 'dsh-agchat-live-switcher-wrap', ref: slotSwitcherRef \},\s*!collapsed && barFolder !== ''\s*\? h\('span', \{ className: 'dsh-agchat-live-bar-project', title: barDirectory \}[\s\S]*?tabs\.length > 0 \? h\('div', \{ className: 'dsh-agchat-live-tabs' \}, tabs\.map\(renderTab\)\) : null/)
  assert.match(SOURCE, /!inRightSidebar \? renderQuickNew\(\) : null/)
  assert.match(SOURCE, /\.dsh-agchat-live-bar-project \{[^}]*max-width:min\(220px, 38%\);[^}]*height:32px;[^}]*line-height:1\.4;/)
  assert.match(SOURCE, /\.dsh-agchat-live-bar-project::after \{[^}]*width:1px;/)
  assert.match(SOURCE, /const project = strip\.querySelector\('\.dsh-agchat-live-bar-project'\)/)
  assert.match(SOURCE, /\.dsh-agchat-live-session-name \{[^}]*min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;/)
  assert.match(SOURCE, /className: 'dsh-agchat-resume-actions'/)
  assert.match(SOURCE, /hideSuspendedNotice: hasSessionSlots && idleResumable && entryIndex === lastEntryIndex/)
  assert.match(SOURCE, /const canExpandSessionBar = hasSessionSlots && \(orderedSessions\.some\(row => row\.slot !== activeSlot\)\s*\|\| \(preferredSlotDirectory !== '' && orderedSessions\.some\(row => row\.directory !== preferredSlotDirectory\)\)\)/)
  assert.match(SOURCE, /t\('slots\.otherSessions', \{ count: hidden \}\)/)
  assert.match(SOURCE, /`\+\$\{hidden\}`/)
  assert.match(SOURCE, /className: 'dsh-agchat-live-bar-project'/)
  assert.match(SOURCE, /className: 'dsh-agchat-live-switcher-trigger'/)
  assert.match(SOURCE, /className: 'dsh-agchat-live-switcher-menu'/)
  assert.match(SOURCE, /\.dsh-agchat-live-switcher-menu \{[^}]*bottom:calc\(100% \+ 6px\); top:auto;/)
  assert.match(SOURCE, /: hasSessionSlots\s*\? \{ text: t\('session\.menu\.label'\), title: t\('session\.menu\.open'\) \}/)
  assert.match(SOURCE, /void selectLiveSession\(orderedSessions\[0\]\.slot\)/)
  assert.doesNotMatch(SOURCE, /--dsw-alias-state-warning-/, 'live-session styles must use the real Host warn tokens')
  assert.match(SOURCE, /\.dsh-agchat-live-session-phase \{[^}]*margin-inline-start:auto; white-space:nowrap;/)
  assert.match(SOURCE, /\.dsh-agchat-live-session-dot \{[^}]*width:6px; height:6px; border-radius:50%;/)
  assert.doesNotMatch(SOURCE, /\.dsh-agchat-live-session-dot[^{}]*\{[^}]*animation:/)
  assert.match(SOURCE, /className: 'dsh-agchat-live-session-phase' \}, dot\(row\), phaseLabel\(row\)/)
  assert.match(SOURCE, /'aria-label': description/)
})

test('background activity keeps polling awake and notifies for background approvals and completions', () => {
  const syncApi = new Function('SYNC_IDLE_MS', `${region('sync-idle-math', 'sync-idle-math')}; return { canPauseSync }`)(60000)
  assert.equal(syncApi.canPauseSync({
    visible: true, snapshotReady: true, working: false, connecting: false,
    permissionWaiting: false, elicitationWaiting: false, backgroundActive: true, pending: false, resumeBusy: false,
  }), false)
  assert.equal(syncApi.canPauseSync({
    visible: true, snapshotReady: true, working: false, connecting: false,
    permissionWaiting: false, elicitationWaiting: false, backgroundActive: false, pending: false, resumeBusy: false,
  }), true)

  const notifyApi = new Function(`${region('browser-notify', 'browser-notify')}; return { nextNotificationEvent }`)()
  const t = key => key
  const initial = { working: false, permissionKey: null, elicitationKey: null, finishedEntryId: null, bgSlots: {} }
  const workingBg = notifyApi.nextNotificationEvent(initial, {
    connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: null, hidden: false,
    activeSlot: 'slot-a',
    liveSessions: [
      { slot: 'slot-a', sessionId: 's1', directory: '/w/a', title: 'A', phase: 'ready', pendingPermission: false, pendingElicitation: false },
      { slot: 'slot-b', sessionId: 's2', directory: '/w/b', title: 'Background Task', phase: 'working', pendingPermission: false, pendingElicitation: false },
    ],
  }, t)
  assert.equal(workingBg.event, null)

  const waitBg = notifyApi.nextNotificationEvent(workingBg.state, {
    connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: null, hidden: false,
    activeSlot: 'slot-a',
    liveSessions: [
      { slot: 'slot-a', sessionId: 's1', directory: '/w/a', title: 'A', phase: 'ready', pendingPermission: false, pendingElicitation: false },
      { slot: 'slot-b', sessionId: 's2', directory: '/w/b', title: 'Background Task', phase: 'working', pendingPermission: true, pendingElicitation: false },
    ],
  }, t)
  assert.equal(waitBg.event?.title, 'notify.permissionTitle')
  assert.equal(waitBg.event?.body, 'Background Task')

  const waitDup = notifyApi.nextNotificationEvent(waitBg.state, {
    connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: null, hidden: false,
    activeSlot: 'slot-a',
    liveSessions: [
      { slot: 'slot-a', sessionId: 's1', directory: '/w/a', title: 'A', phase: 'ready', pendingPermission: false, pendingElicitation: false },
      { slot: 'slot-b', sessionId: 's2', directory: '/w/b', title: 'Background Task', phase: 'working', pendingPermission: true, pendingElicitation: false },
    ],
  }, t)
  assert.equal(waitDup.event, null)

  const doneBg = notifyApi.nextNotificationEvent(waitDup.state, {
    connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: null, hidden: false,
    activeSlot: 'slot-a',
    liveSessions: [
      { slot: 'slot-a', sessionId: 's1', directory: '/w/a', title: 'A', phase: 'ready', pendingPermission: false, pendingElicitation: false },
      { slot: 'slot-b', sessionId: 's2', directory: '/w/b', title: 'Background Task', phase: 'ready', pendingPermission: false, pendingElicitation: false },
    ],
  }, t)
  assert.equal(doneBg.event?.title, 'notify.doneTitle')
  assert.equal(doneBg.event?.body, 'Background Task')
})

test('duplicate untitled sessions in one workspace receive distinct labels', () => {
  const rows = [
    { slot: 'a', directory: '/w', title: '' },
    { slot: 'b', directory: '/w', title: '' },
    { slot: 'c', directory: '/w', title: 'Named' },
  ]
  assert.deepEqual(slotApi.sessionRowLabels(rows, () => 'Workspace'), ['Workspace · 1', 'Workspace · 2', 'Named'])
  rows[1].title = 'Named'
  assert.deepEqual(slotApi.sessionRowLabels(rows, () => 'Workspace'), ['Workspace', 'Named · 1', 'Named · 2'])
})

test('drafts, images, queued messages and edit holds belong to one slot', () => {
  const facade = draftApi.createScopedDraftStore(draftBase, storage())
  facade.selectSlot('a')
  facade.setText('draft A')
  facade.setAttachments([{ name: 'a.png' }])
  facade.setQueued({ id: 'qa', text: 'A', status: 'queued' })
  assert.equal(facade.holdQueueEdit('qa', 'view-1'), true)
  const a = facade.forSlot('a')
  let updates = 0
  const stop = a.subscribe(() => { updates += 1 })
  a.setText('draft A2')
  assert.ok(updates > 0, 'a slot-bound store supports its own subscriptions')
  stop()
  a.setText('draft A')
  facade.selectSlot('b')
  assert.equal(facade.getSnapshot().text, '')
  assert.deepEqual(facade.getSnapshot().attachments, [])
  assert.equal(facade.getSnapshot().queued, null)
  assert.equal(facade.getQueueEditHoldId(), null)
  assert.equal(facade.claimAutoQueue('qb'), true)
  assert.equal(facade.forSlot('a').getSnapshot().text, 'draft A')
  assert.equal(facade.forSlot('a').getQueueEditHoldId(), 'qa')
  assert.equal(a.getSnapshot().attachments[0].name, 'a.png')
  facade.selectSlot('a')
  assert.equal(facade.getSnapshot().queued.id, 'qa')
  assert.equal(facade.getSnapshot().queued.status, 'queued', 'switching between session tabs keeps the queued item ready for its own session')
  facade.selectSlot('b')
  assert.equal(facade.getSnapshot().text, '')
  assert.equal(facade.getAutoQueueId(), 'qb')
})

test('pre-connect text migrates once, clears singleton keys, and later slots never inherit it', () => {
  const backing = storage()
  const facade = draftApi.createScopedDraftStore(draftBase, backing)
  facade.setText('typed before connect')
  facade.selectSlot('new-b')
  assert.equal(facade.getSnapshot().text, 'typed before connect')
  assert.equal(backing.data.get('dsh-agchat-draft-text'), undefined, 'a refresh cannot revive the migrated draft')
  facade.setText('')
  assert.equal(backing.data.get('dsh-acp-agy:draft:new-b:dsh-agchat-draft-text'), '')
  facade.selectSlot('new-c')
  assert.equal(facade.getSnapshot().text, '')
  assert.equal(facade.forSlot('new-b').getSnapshot().text, '')
})

test('bounded bucket retention drops randomized old slots and their persisted draft', () => {
  const backing = storage()
  const facade = draftApi.createScopedDraftStore(draftBase, backing)
  facade.selectSlot('random-a')
  facade.setText('old')
  facade.selectSlot('random-b')
  facade.setText('current')
  facade.retainSlots(['random-b'])
  assert.equal(backing.data.has('dsh-acp-agy:draft:random-a:dsh-agchat-draft-text'), false)
  assert.equal(facade.forSlot('random-a').getSnapshot().text, '')
  facade.selectSlot('random-b')
  assert.equal(facade.getSnapshot().text, 'current')
})

test('scoped persistence uses per-slot keys and a fresh browser restores each bucket', () => {
  const backing = storage()
  const first = draftApi.createScopedDraftStore(draftBase, backing)
  first.selectSlot('a')
  first.setText('private A')
  first.selectSlot('b')
  first.setText('private B')
  assert.equal(backing.data.get('dsh-acp-agy:draft:a:dsh-agchat-draft-text'), 'private A')
  assert.equal(backing.data.get('dsh-acp-agy:draft:b:dsh-agchat-draft-text'), 'private B')
  const reloaded = draftApi.createScopedDraftStore(draftBase, backing)
  reloaded.selectSlot('a')
  assert.equal(reloaded.getSnapshot().text, 'private A')
  reloaded.selectSlot('b')
  assert.equal(reloaded.getSnapshot().text, 'private B')
})

test('mount and slot changes reset queue state only in the dedicated queue effect', () => {
  const resets = [...SOURCE.matchAll(/^      useEffect\(\(\) => \{\n((?:        .*\n|\n)*)      \}, \[draftSlot\]\)/gm)]
    .map(([, body]) => body).filter(body => /setQueue/.test(body))
  assert.equal(resets.length, 1)
  assert.match(resets[0], /queueAutoRef\.current = null/)
})

test('UI snapshots bind draft reads and mutations, and postAction binds the rendered slot', () => {
  assert.match(SOURCE, /draftStoreRoot\.forSlot\(draftSlot\)/)
  assert.match(SOURCE, /const postAction = \(path, body\) => postActionRoot\(path, body, snapshot\)/)
  assert.match(SOURCE, /sessionActionBody\(path, body, snapshot\)/)
  assert.match(SOURCE, /postActionRoot\(path, body, snapshot\)/)
  assert.match(SOURCE, /current\.slot !== identity\.slot/)
  assert.match(SOURCE, /if \(!isCurrentCardRequest\(currentPermissionCardRef\.current, permission\)\) return/)
  assert.match(SOURCE, /postAction\('\/permission', \{ optionId, requestId: permission\.id \}\)/)
  assert.match(SOURCE, /if \(!isCurrentCardRequest\(currentElicitationCardRef\.current, elicitation\)\) return/)
  assert.match(SOURCE, /postAction\('\/elicitation', \{ \.\.\.payload, requestId: elicitation\.id \}\)/)
  const paths = ['/connect', '/disconnect', '/resume', '/permission', '/elicitation', '/config-option', '/cancel', '/history', '/history/delete']
  for (const path of paths) assert.match(SOURCE, new RegExp(`postAction\\('${path.replaceAll('/', '\\/')}'`))
})

test('compact tabs pin the selected slot and count only hidden conversations; groups include every project', () => {
  const rows = ['a','b','c','d'].map((slot, i) => ({ slot, directory: i % 2 ? '/b' : '/a' }))
  const layout = (width, sidebar = true, slot = 'd', workspaceDirectory = '') => slotApi.liveTabLayout(rows, slot, sidebar, width, workspaceDirectory)
  assert.deepEqual(layout(250).tabs, [rows[3]])
  assert.equal(layout(250).hidden, 3)
  assert.deepEqual(layout(340).tabs, [rows[3], rows[0]])
  assert.deepEqual(layout(340, true, '').tabs, rows.slice(0, 2))
  assert.deepEqual(layout(300, false).tabs, rows)
  assert.equal(layout(800).hidden, 0)
  assert.deepEqual([...layout(250).groups], [['/a', [rows[0], rows[2]]], ['/b', [rows[1], rows[3]]]])
  // In the right sidebar, sessions outside the active workspace collapse out of the tab strip.
  const otherWorkspace = layout(800, true, '', '/c')
  assert.deepEqual(otherWorkspace.tabs, [])
  assert.equal(otherWorkspace.hidden, 4)
  assert.deepEqual([...otherWorkspace.groups], [['/a', [rows[0], rows[2]]], ['/b', [rows[1], rows[3]]]])
  const sameWorkspace = layout(800, true, 'c', '/a')
  assert.deepEqual(sameWorkspace.tabs, [rows[2], rows[0]])
  assert.equal(sameWorkspace.hidden, 2)
  // Main panel also collapses sessions outside the active workspace, while keeping same-workspace tabs unbadged.
  const mainSameWorkspace = layout(300, false, 'd', '/a/')
  assert.deepEqual(mainSameWorkspace.tabs, [rows[0], rows[2]])
  assert.equal(mainSameWorkspace.hidden, 2)
  assert.deepEqual([...mainSameWorkspace.groups], [['/a', [rows[0], rows[2]]], ['/b', [rows[1], rows[3]]]])
  assert.deepEqual(layout(300, false, 'd', '').tabs, rows)
})

test('waiting overrides running only for the affected slot; idle is paused rather than ready', () => {
  for (const phase of ['ready','working','idle','error','connecting']) assert.equal(slotApi.livePhase({ phase }), phase)
  for (const flag of ['pendingPermission','pendingElicitation']) assert.equal(slotApi.livePhase({ phase: 'working', [flag]: true }), 'waiting')
  for (const [phase, label] of Object.entries({ ready: '空闲', working: '执行', idle: '暂停' })) {
    assert.ok(SOURCE.includes(`'slots.phase.${phase}': '${label}'`))
  }
})

test('the session strip switches without replacing, marks current row and exposes background waiting', () => {
  assert.match(SOURCE, /renderLiveSessionBar\(\),/)
  assert.match(SOURCE, /Array.from\(groups, renderGroup\)/)
  assert.match(SOURCE, /const showClose = current && rows.length > 1 && disconnect && !working && !connecting/)
  assert.match(SOURCE, /backgroundWaitingSessions\(snapshot\)/)
  assert.match(SOURCE, /postAction\('\/select-slot', \{ slot \}\)/)
  assert.match(SOURCE, /postAction\('\/disconnect', \{\}\), \(\) => \{\s*setResumed\(null\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-live-session-open-waiting'/)
  assert.match(SOURCE, /additionalBySlot\.get\(draftSlot\)/)
  assert.match(SOURCE, /snapshot\.additionalDirectories\.filter/)
  assert.match(SOURCE, /const postAction = postActionRoot/)
  assert.match(SOURCE, /payload\.newSession = true/)
  assert.match(SOURCE, /delete payload\.replace/)
  assert.match(SOURCE, /if \(hasSessionSlots\) \{\s*void createNewSession\(connectedDirectory \?\? '', false\)/)
  assert.match(SOURCE, /'slots\.backgroundWaiting': '后台有 \{count\} 个对话需要你处理：\{titles\}'/)
})

test('right-sidebar switcher jumps to target workspace, hands off composer focus and marks current workspace rows', () => {
  const workspaceApi = new Function('PANEL_ID', `${region('new-workspace', 'new-workspace')}; return { normalizeWorkspacePath, resolveWorkspaceNavigationTarget, createWorkspaceSource }`)('antigravity-chat')
  const workspacesSnapshot = {
    archivedSessionIds: ['sess-archived'],
    items: [
      { id: 'ws-a', path: '/work/a', sessionIds: ['sess-a1'] },
      { id: 'ws-b', path: '/work/b', sessionIds: ['sess-archived', 'sess-sub', 'sess-b1', 'sess-b2'] },
      { id: 'ws-empty', path: '/work/empty', sessionIds: [] },
      { id: 'ws-win', path: 'C:\\work\\win\\', sessionIds: [] },
    ],
  }
  const sessionsSnapshot = {
    byId: {
      'sess-a1': { id: 'sess-a1', updatedAt: 100 },
      'sess-archived': { id: 'sess-archived', updatedAt: 999 },
      'sess-sub': { id: 'sess-sub', origin: 'subagent', updatedAt: 888 },
      'sess-b1': { id: 'sess-b1', updatedAt: 200 },
      'sess-b2': { id: 'sess-b2', updatedAt: 500 },
    },
  }
  assert.deepEqual(
    workspaceApi.resolveWorkspaceNavigationTarget('/work/b', workspacesSnapshot, sessionsSnapshot),
    { kind: 'session', sessionId: 'sess-b2', workspaceId: 'ws-b' },
  )
  assert.deepEqual(
    workspaceApi.resolveWorkspaceNavigationTarget('/work/b/', workspacesSnapshot, sessionsSnapshot),
    { kind: 'session', sessionId: 'sess-b2', workspaceId: 'ws-b' },
  )
  assert.deepEqual(
    workspaceApi.resolveWorkspaceNavigationTarget('C:/work/win', workspacesSnapshot, sessionsSnapshot),
    { kind: 'workspace', workspaceId: 'ws-win' },
  )
  assert.deepEqual(
    workspaceApi.resolveWorkspaceNavigationTarget('/work/empty', workspacesSnapshot, sessionsSnapshot),
    { kind: 'workspace', workspaceId: 'ws-empty' },
  )
  assert.equal(workspaceApi.resolveWorkspaceNavigationTarget('/work/missing', workspacesSnapshot, sessionsSnapshot), null)
  assert.equal(workspaceApi.resolveWorkspaceNavigationTarget('', workspacesSnapshot, sessionsSnapshot), null)

  // Focus handoff survives right-sidebar remount and matches slot + normalized directory.
  const source = workspaceApi.createWorkspaceSource(null)
  source.requestFocus('slot-b', '/work/b/')
  assert.equal(source.consumeFocus('slot-a', '/work/a'), false)
  assert.equal(source.consumeFocus('slot-b', '/work/b'), true)
  assert.equal(source.consumeFocus('slot-b', '/work/b'), false)
  source.requestFocus('slot-b', '/work/b')
  source.clearFocus()
  assert.equal(source.consumeFocus('slot-b', '/work/b'), false)

  assert.match(SOURCE, /className: 'dsh-agchat-live-switcher-item-current' \}, t\('slots\.currentWorkspace'\)/)
  assert.match(SOURCE, /\.dsh-agchat-live-switcher-item-current \{[^}]*border-radius:999px; corner-shape:round;/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-live-tab-project/)
  assert.doesNotMatch(SOURCE, /data-other-workspace/)
  assert.match(SOURCE, /const tabWorkspaceDirectory = inRightSidebar\s*\?\s*preferredSlotDirectory\s*:\s*\(activeRow\?\.directory \|\| connectedDirectory \|\| \(\(connected \|\| connecting\) \? lockedPath : ''\) \|\| ''\)/)
  assert.match(SOURCE, /const uiWorkspace = ctx\.get\('uiWorkspace'\)/)
  assert.doesNotMatch(SOURCE, /ctx\.uiWorkspace\b/, 'must access optional uiWorkspace through ctx.get')
  assert.match(SOURCE, /props\.workspaceSource\?\.requestFocus\?\.\(slot, targetRow\.directory\)/)
  assert.match(SOURCE, /props\.workspaceSource\?\.consumeFocus\?\.\(activeSlot, snapshot\?\.directory \?\? ''\)/)
  assert.match(SOURCE, /openSession rejected, falling back to openWorkspace/)
  assert.match(SOURCE, /openSession threw, falling back to openWorkspace/)
  assert.match(SOURCE, /\[connected, resumed, activeSlot, pending, resumeBusy, viewing, snapshot !== null, inRightSidebar\]/)
  assert.match(SOURCE, /void selectLiveSession\(row\.slot, true\)/)
})

test('scoped draft store allocates unique queue ids across slots and resets queue UI state on slot switch', () => {
  const backing = storage()
  backing.setItem('dsh-acp-agy:draft:slot-b:dsh-agchat-queued-message', JSON.stringify({
    id: 'queue-5', text: 'restored B', status: 'queued',
  }))
  const baseWithSeed = backingStore => {
    let seed = 0
    const base = draftBase(backingStore)
    const raw = backingStore?.getItem('dsh-agchat-queued-message')
    if (typeof raw === 'string') base.setQueued(JSON.parse(raw))
    return { ...base, nextQueueId: () => `queue-${++seed}` }
  }
  const facade = draftApi.createScopedDraftStore(baseWithSeed, backing)
  const idA1 = facade.forSlot('slot-a').nextQueueId()
  const idB1 = facade.forSlot('slot-b').nextQueueId()
  const idA2 = facade.forSlot('slot-a').nextQueueId()
  assert.equal(idA1, 'queue-1')
  assert.equal(idB1, 'queue-6', 'must advance past restored queue-5 in slot-b')
  assert.equal(idA2, 'queue-7')
  assert.notEqual(idA1, idB1)

  assert.match(SOURCE, /if \(queueAutoRef\.current === item\.id\) queueAutoRef\.current = null\s*draftStore\.clearAutoQueue\(item\.id\)/)
  assert.match(SOURCE, /useEffect\(\(\) => \{\s*queueAutoRef\.current = null\s*setQueueEdit\(null\)\s*setQueueRemoveArmedId\(null\)\s*\}, \[draftSlot\]\)/)
})

test('live tab close button uses an anchored in-app popover above X instead of window.confirm', () => {
  const bar = SOURCE.slice(SOURCE.indexOf('const renderLiveSessionBar = () => {'), SOURCE.indexOf('const renderAdditionalWorkspaces ='))
  assert.doesNotMatch(bar, /window\.confirm/, 'tab close must never trigger a browser confirm dialog')
  assert.match(bar, /className: 'dsh-agchat-live-close-confirm'/)
  assert.match(bar, /'aria-haspopup': 'dialog'/)
  assert.match(bar, /'aria-expanded': slotCloseConfirm\?\.slot === row\.slot/)
  assert.match(bar, /'--dsh-close-caret':/)
  assert.match(bar, /t\('slots\.confirmCloseCancel'\)/)
  assert.match(bar, /t\('slots\.confirmCloseAction'\)/)
  assert.match(SOURCE, /\.dsh-agchat-live-close-confirm \{ position:absolute; bottom:calc\(100% \+ 8px\);/)
  for (const key of ['slots.confirmCloseCancel', 'slots.confirmCloseAction']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1 >= 2, true, `both EN and ZH define ${key}`)
  }
})

test('background slot queues auto-dispatch via targetSlot without stealing foreground focus', () => {
  const backing = storage()
  const facade = draftApi.createScopedDraftStore(draftBase, backing)
  assert.equal(facade.peekSlot('never-created'), null, 'peekSlot does not allocate empty buckets')
  facade.selectSlot('slot-a')
  facade.setQueued({ id: 'qa', text: 'follow up', status: 'queued' })
  facade.selectSlot('slot-b')
  const peekedA = facade.peekSlot('slot-a')
  assert.ok(peekedA !== null)
  assert.equal(peekedA.getSnapshot().queued.id, 'qa')

  // sessionSlotsOf preserves lastAgentTurn for background queue decisions.
  const slots = slotApi.sessionSlotsOf({
    activeSlot: 'slot-b',
    liveSessions: [{
      slot: 'slot-a', sessionId: 's1', directory: '/w', title: 'A', phase: 'ready',
      pendingPermission: false, pendingElicitation: false,
      lastAgentTurn: { id: 't1', at: 100, streaming: false, stopReason: 'end_turn' },
    }],
  })
  assert.deepEqual(slots.liveSessions[0].lastAgentTurn, { id: 't1', at: 100, streaming: false, stopReason: 'end_turn' })

  assert.match(SOURCE, /const submitBackgroundQueued = async \(slot, slotStore, item\) => \{/)
  assert.match(SOURCE, /targetSlot: slot,/)
  assert.match(SOURCE, /slotStore\.setQueue\(current => advanceQueueAfterSend\(current, item, targetSnapshot\)\)/)
  assert.match(SOURCE, /const slotStore = draftStoreRoot\.peekSlot\?\.\(row\.slot\) \?\? null/)
  assert.match(SOURCE, /void submitBackgroundQueued\(row\.slot, slotStore, head\)/)
})
