import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Contract checks for the browser half of the command menu and the session
 * history panel.
 *
 * The client is one classic browser script, so it exposes no importable
 * helpers; these checks pin the contracts a menu or history change must not
 * break: both dictionaries stay complete, the page keeps using only the nine
 * Host routes that exist, and the bundle still registers the launcher and the
 * panel.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// The scoped sheet is one template literal; helpers below read single rules
// out of it so the copied Host primitives stay pinned to their exact metrics.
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

/**
 * Register the browser bundle against a stub loader and mount its client half
 * on a stub Cordis context, capturing the dictionaries and slots it declares.
 * @returns {{plugin: object, dictionaries: Record<string, object>, slots: Array<{slot: object, component: Function}>}} captured registrations.
 */
async function loadClient() {
  let definition = null
  const previousWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: { load(value) { definition = value } },
    matchMedia: () => ({ matches: false }),
  }
  try {
    // A dynamic import so the registration runs with the stub window in place.
    await import(new URL('../client.js', import.meta.url).href)
    if (definition === null) throw new Error('client.js did not register a module')
    const plugin = definition.factory(id => {
      if (id === 'react') return { createElement(type, props) { return { type, props } }, useCallback(fn) { return fn }, useEffect() {}, useLayoutEffect() {}, useRef() {}, useState() {} }
      throw new Error(`unexpected client dependency ${id}`)
    })
    const dictionaries = {}
    const slots = []
    const tabTypes = []
    const ctx = {
      inject(keys, apply) {
        if (keys[0] === 'sessions') return // Optional service absent.
        assert.deepEqual(keys, ['sidebarRightTabs'])
        return apply(this)
      },
      sidebarRightTabs: { register(type) { tabTypes.push(type); return () => {} } },
      locale: {
        bind: () => (key, params) => {
          if (params === undefined) return key
          return key.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
        },
        register(namespace, value) {
          dictionaries[namespace] = value
          return () => {}
        },
      },
      slots: {
        inject(name, factory) { return factory() },
        register(slot, component) {
          slots.push({ slot, component })
          return () => {}
        },
      },
      layout: { selectPanel() {}, panelInfo: { getSnapshot: () => ({ activePanelId: null }) } },
      effect(run) { return run() },
    }
    plugin.apply(ctx)
    return { plugin, dictionaries, slots, tabTypes }
  } finally {
    globalThis.window = previousWindow
  }
}

const loaded = await loadClient()
const en = loaded.dictionaries.antigravityChat.en
const zh = loaded.dictionaries.antigravityChat.zh

test('the client registers the sidebar launcher and the panel', () => {
  assert.deepEqual(loaded.plugin.inject, ['slots', 'locale', 'layout'])
  assert.ok(loaded.slots.some(entry => entry.slot?.name === 'sidebar.panellist' && entry.slot.id === 'antigravity-chat'))
  assert.ok(loaded.slots.some(entry => entry.slot?.name === 'main' && entry.slot.key === 'antigravity-chat'))
  assert.ok(loaded.slots.some(entry => entry.slot?.name === 'main' && typeof entry.component === 'function'))
})

test('the right-sidebar guide resolves the workspace before mounting the shared chat view', () => {
  assert.equal(loaded.tabTypes.length, 1)
  const [type] = loaded.tabTypes
  assert.equal(type.kind, 'antigravity-chat')
  assert.equal(type.title(), 'panel')
  assert.equal(type.guide[0].title(), 'panel')
  assert.equal(typeof type.guide[0].icon, 'function')
  const tab = loaded.slots.find(entry => entry.slot.name === 'sidebar.right.pane.tab')
  const main = loaded.slots.find(entry => entry.slot.name === 'main')
  assert.equal(tab.slot.key, type.id)
  for (const visible of [true, false]) {
    const body = tab.component({ useTabInfo: () => ({ tab: { visible } }) })
    assert.equal(body.type.name, 'WorkspaceEntry')
    assert.equal(body.props.tab.visible, visible)
    assert.equal(main.component.name, 'ChatPage')
    assert.match(String(body.type), /return h\(ChatPage, \{ t, inRightSidebar: true, visible: tab.visible/)
  }
})

test('the first render initializes panel state before reading the timer and composer effect dependencies', () => {
  const start = SOURCE.indexOf('function ChatPage(props) {')
  const end = SOURCE.indexOf("inject: ['slots', 'locale', 'layout']", start)
  assert.ok(start >= 0 && end > start)
  const body = SOURCE.slice(start, end)
  // Hook dependencies are evaluated during render, not inside the callback.
  for (const [dependencies, names] of [
    ['activeTurnAt', ['activeTurnAt']],
    ['text, connected, viewing, idleResumable', ['connected', 'viewing', 'idleResumable']],
  ]) {
    const dependencyRead = body.indexOf(`}, [${dependencies}])`)
    assert.ok(dependencyRead >= 0, `missing effect with dependencies [${dependencies}]`)
    for (const name of names) {
      const initializer = body.indexOf(`const ${name} = `)
      assert.ok(initializer >= 0 && initializer < dependencyRead,
        `${name} must be initialized before [${dependencies}] is evaluated`)
    }
  }
})

test('a connected render initializes history state before gating session configuration', () => {
  const start = SOURCE.indexOf('function ChatPage(props) {')
  const gate = SOURCE.indexOf('const canSelectConfig = connected && !viewing && !historyViewBusy', start)
  const viewing = SOURCE.indexOf('const viewing = viewingHistory !== null', start)
  assert.ok(start >= 0 && gate > start && viewing > start)
  assert.ok(viewing < gate, 'on connect the configuration gate must not read viewing before initialization')
})

test('both dictionaries stay complete, including the command menu and session history', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'EN and ZH must carry the same keys')
  const used = new Set(
    [...SOURCE.matchAll(/(?<![\w.])t\('([a-z][\w.-]*)'/g)].map(match => match[1]),
  )
  for (const key of used) {
    assert.ok(key in en, `EN is missing the used key ${key}`)
    assert.ok(key in zh, `ZH is missing the used key ${key}`)
  }
  for (const phase of ['idle', 'connecting', 'ready', 'working', 'error']) {
    assert.ok(`status.${phase}` in en, `EN is missing status.${phase}`)
    assert.ok(`status.${phase}` in zh, `ZH is missing status.${phase}`)
  }
  for (const kind of ['model', 'thought_level']) {
    assert.ok(`config.${kind}` in en, `EN is missing config.${kind}`)
    assert.ok(`config.${kind}` in zh, `ZH is missing config.${kind}`)
  }
  for (const key of [
    'menu.open', 'menu.title', 'menu.search', 'menu.searchChoices', 'menu.searchAria',
    'menu.groupCommands', 'menu.groupOptions', 'menu.empty', 'menu.none',
    'menu.needsSession', 'menu.connecting', 'menu.back', 'menu.close',
    'menu.current', 'menu.choose', 'menu.busy', 'menu.busyNote',
  ]) {
    assert.ok(key in en, `EN is missing ${key}`)
    assert.ok(key in zh, `ZH is missing ${key}`)
  }
  for (const key of [
    'history.project', 'history.otherClient', 'history.resuming',
    'history.close', 'history.retry', 'history.untitled', 'history.updated',
    'resumed.note', 'resumed.title',
    'history.local.open', 'history.local.title', 'history.local.note',
    'history.local.loading', 'history.local.empty', 'history.local.unavailable',
    'history.local.busy', 'history.local.truncated',
    'history.local.messageCount', 'history.local.openNamed',
    'history.local.delete', 'history.local.deleteConfirm',
    'history.local.deleteNamed', 'history.local.deleteConfirmNamed',
    'history.local.copyCliDelete', 'history.local.copyCliDeleteNamed',
    'history.viewing', 'history.closeView', 'history.continueView', 'history.viewingEmpty',
     'history.continueUnavailable', 'history.continueLive',
     'history.continueReplaces', 'history.confirmContinue',
     'permission.diffCount', 'permission.diffPosition', 'permission.diffIncomplete', 'permission.diffWholeOperation',
     'permission.mode', 'permission.mode.title', 'permission.mode.aria',
    'permission.mode.default', 'permission.mode.accept-edits',
    'permission.mode.auto', 'permission.mode.plan',
    'diag.open', 'diag.title', 'diag.close',
    'diag.session', 'diag.turn', 'diag.child', 'diag.agy',
    'diag.turn.running', 'diag.turn.idle', 'diag.child.alive', 'diag.child.dead',
    'diag.pid', 'diag.rss', 'diag.uptime', 'diag.cpu', 'diag.count',
    'diag.totalRss', 'diag.foreign', 'diag.loading', 'diag.unsupported',
    'diag.error', 'diag.retry', 'diag.context',
    'diag.cli.checkUpdate', 'diag.cli.checking', 'diag.cli.installUpdate', 'diag.cli.updating',
    'diag.cli.updateIdle', 'diag.cli.upToDate', 'diag.cli.updateAvailable', 'diag.cli.latestKnown',
    'diag.cli.updated', 'diag.cli.checkedAt', 'diag.cli.stopBeforeUpdate', 'diag.cli.updateUnavailable',
    'diag.cli.updateBusy', 'diag.cli.updateProcessCheckUnavailable', 'diag.cli.updatePlatformUnsupported',
    'diag.cli.updatePermissionDenied', 'diag.cli.updateChecksumMismatch', 'diag.cli.updateArchiveInvalid',
    'diag.cli.updateNetworkError', 'diag.cli.updateInProgress', 'diag.cli.updateError', 'diag.cli.updateDisposed',
    'diag.cli.updateAborted', 'diag.cli.updateTargetMissing', 'diag.cli.updateManifestInvalid',
    'diag.cli.stage.pending',
    'handoff.action', 'handoff.confirm', 'handoff.confirmButton', 'handoff.cancel',
    'handoff.title', 'handoff.guidance', 'handoff.close', 'handoff.copy', 'handoff.unavailable',
    'handoff.verifyHint', 'handoff.verifyHintNoTerminal',
    'fork.action', 'fork.fromHere', 'fork.confirm', 'fork.confirmMessage', 'fork.confirmButton', 'fork.cancel',
    'fork.unavailable', 'fork.multiRootUnavailable', 'error.fork-message-invalid',
    'notice.forked', 'notice.session-unavailable',
     'usage.title', 'usage.fiveHour', 'usage.weekly', 'usage.reset', 'usage.previousWindow', 'usage.refresh',
     'usage.loading', 'usage.idle', 'usage.syncedAt', 'usage.empty', 'usage.stale', 'usage.error', 'usage.retry',
     'usage.formatUnsupported',
    'placeholder.viewing', 'copy.message', 'copy.copied', 'copy.failed',
    'status.loading', 'status.stale', 'placeholder.loading', 'placeholder.unavailable', 'empty.loading',
    'empty.connecting', 'empty.greeting',
  ]) {
    assert.ok(key in en, `EN is missing ${key}`)
    assert.ok(key in zh, `ZH is missing ${key}`)
  }
  for (const key of [
    'error.sessions-unsupported', 'error.resume-invalid',
    'error.resume-unsupported', 'error.session-unknown', 'error.session-not-found',
    'error.session-unavailable',
    'error.session-invalid', 'error.history-invalid', 'error.history-unavailable',
    'error.history-failed', 'error.history-not-found',
    'error.fork-unsupported', 'error.fork-multi-root-unsupported',
    'error.fork-invalid', 'error.fork-failed',
  ]) {
    assert.ok(key in en, `EN is missing ${key}`)
    assert.ok(key in zh, `ZH is missing ${key}`)
  }
  assert.match(en['history.local.note'], /saved in DSH/)
  assert.match(zh['resumed.note'], /已续接原会话/)
  assert.equal(zh['notice.forked'], '已继承上下文，旧消息不在分支中重放')
  assert.equal(zh['notice.session-unavailable'], '该会话已不可用，请重新连接')
  assert.equal(zh['error.session-unavailable'], '该会话已不可用，请重新连接')
})

test('the client uses only the routes the Host mounts', () => {
  const used = new Set([
    ...[...SOURCE.matchAll(/\bpost(?:Action(?:Root)?)?\('([^']+)'/g)].map(match => match[1]),
    ...[...SOURCE.matchAll(/'(\/(?:cli-update|plugin-update)\/(?:check|install))'/g)].map(match => match[1]),
    ...[...SOURCE.matchAll(/\$\{API\}(\/[a-z/-]+)/g)].map(match => match[1]),
  ])
  assert.deepEqual([...used].sort(), [
    '/cancel',
    '/cli-update',
    '/cli-update/check',
    '/cli-update/install',
    '/config-option',
    '/connect',
    '/diagnostics',
    '/disconnect',
    '/elicitation',
    '/fork',
    '/handoff',
    '/history',
    '/history/close',
    '/history/delete',
    '/history/open',
    '/permission',
    '/plugin-update',
    '/plugin-update/check',
    '/plugin-update/install',
    '/release-notes',
    '/rename',
    '/resume',
    '/select-slot',
    '/select-workspace',
    '/send',
    '/settings',
    '/settings/discover',
    '/state',
    '/usage',
  ], 'the client may only call the routes the Host mounts')
  // The model and thinking-level panes reuse the native option setter.
  assert.match(SOURCE, /postAction\('\/config-option', \{ configId: option\.id, value \}\)/)
  // Continuing trusts the Host's currently viewed record, not a client-provided native id.
  assert.match(SOURCE, /historyId: viewingHistory\.id, replace: true/)
  assert.match(SOURCE, /historyId: viewingHistory\.id\s*\}/)
  assert.match(SOURCE, /postAction\('\/resume', payload\)/)
  assert.match(SOURCE, /const payload = directory === '' \? \{\} : \{ directory, project: directory \}/)
  assert.match(SOURCE, /postAction\('\/history', payload\)/)
  assert.match(SOURCE, /postAction\('\/history\/open', \{ id: conversation\.id \}\)/)
  assert.match(SOURCE, /postAction\('\/history\/close', \{\}\)/)
  assert.match(SOURCE, /postAction\('\/history\/delete', \{ id: conversation\.id \}\)/)
  assert.match(SOURCE, /const forkSupported = snapshot\?\.sessionCapabilities\?\.fork === true/)
  assert.match(SOURCE, /const forkMultiRoot = Array\.isArray\(snapshot\?\.additionalDirectories\) && snapshot\.additionalDirectories\.length > 0/)
  assert.match(SOURCE, /postAction\('\/fork', \{\s*sendFence,\s*expectSessionId: currentSessionId,\s*expectDirectory: currentDirectory,\s*\.\.\.\(targetMessageId !== null \? \{ messageId: targetMessageId \} : \{\}\),\s*\}\)/)
  assert.match(SOURCE, /'error\.auth-required': '[^']*agy login --no-browser/)
  assert.match(SOURCE, /suppressError: \(entry\.error === 'session-unavailable' \|\| entry\.error === 'media-rejected' \|\| entry\.error === 'model-catalog-stale'\)/)
})

test('opening the slash menu from the composer does not transfer focus to the popup', () => {
  const end = SOURCE.indexOf('}, [menu === null, connected, menuOrigin, composerMenu])')
  const start = SOURCE.lastIndexOf('useLayoutEffect(() => {', end)
  assert.ok(start >= 0 && end > start, 'the menu still manages focus for non-composer panes')
  const focusEffect = SOURCE.slice(start, end)
  const firstFocus = focusEffect.indexOf('.focus(')
  assert.ok(firstFocus >= 0)
  assert.match(focusEffect.slice(0, firstFocus), /if \(menu === null \|\| composerMenu\) return/,
    'the slash path must bypass every popup focus target')
  assert.match(SOURCE, /const composerMenu = menuOrigin === 'composer' && menuLevel === 'root'/)
  assert.match(SOURCE, /composerMenu \|\| menuLevel === 'mode'[^\n]*\n\s*\? null\n\s*: h\('div', \{ key: 'filter'/,
    'the slash list must not render a second input')
  assert.match(SOURCE, /onChange: onComposerChange,\s*onKeyDown: onComposerKeyDown/)
  assert.match(SOURCE, /setMenu\(\{ \.\.\.menu, query: token\.slice\(1\), tokenEnd: end, active: 0 \}\)/)
  assert.match(SOURCE, /if \(composerMenu\) onMenuKeyDown\(event\)/)
})

test('slash completion filters native textarea edits and keeps surrounding draft text', () => {
  const body = /const onComposerChange = \(event\) => \{\n([\s\S]*?)\n      \}/.exec(SOURCE)?.[1]
  assert.ok(body)
  const run = new Function('event', 'text', 'menu', 'composerMenu', 'setText', 'setMenu',
    'closeMenu', 'openMenu', 'returnCaretRef', 'lastCaretRef', 'connected', 'viewing', 'historyViewBusy', body)
  let text = 'before\n\nafter'
  let menu = null
  const change = (value, caret) => run({ currentTarget: { value, selectionStart: caret, selectionEnd: caret } },
    text, menu, menu !== null, next => { text = next }, next => { menu = next },
    () => { menu = null }, (origin, anchor, tokenEnd) => { menu = { origin, anchor, tokenEnd } },
    {}, {}, true, false, false)

  change('before\n/\nafter', 8)
  assert.deepEqual(menu, { origin: 'composer', anchor: 7, tokenEnd: 8 })
  change('before\n/he\nafter', 10)
  assert.equal(menu.query, 'he')
  assert.equal(menu.tokenEnd, 10)
  change('before\n/h\nafter', 9)
  assert.equal(menu.query, 'h')
  change('before\n/h \nafter', 10)
  assert.equal(menu, null)
  assert.equal(text, 'before\n/h \nafter')
  change('before\n/h\nafter', 9)
  change('before\n\nafter', 7)
  change('before\n/\nafter', 8)
  change('before\n\nafter', 7)
  assert.equal(menu, null, 'deleting the slash closes completion')
  assert.equal(text, 'before\n\nafter')
})

test('menu shortcuts leave native Tab and button activation alone', () => {
  const menuKeys = SOURCE.slice(SOURCE.indexOf('const onMenuKeyDown'), SOURCE.indexOf('const onMenuBlur'))
  assert.doesNotMatch(menuKeys, /event\.key === 'Tab'/, 'Tab must keep the browser focus navigation in the menu')
  assert.match(
    SOURCE,
    /target !== searchRef\.current && target !== menuRef\.current/,
    'only the filter or the dialog itself may drive the virtual highlight',
  )
})

test('IME composition keyCode 229 is guarded on every shortcut', () => {
  assert.match(SOURCE, /native\.keyCode === 229/, 'Safari reports IME keydowns as keyCode 229')
  assert.ok(
    SOURCE.match(/isComposingKey\(event\)/g)?.length >= 2,
    'both the composer trigger and the menu shortcuts need the IME guard',
  )
})

test('one unified session menu reads offline history; only the preview button can resume', () => {
  assert.doesNotMatch(SOURCE, /toggleLocalHistory|renderLocalHistory/, 'no second duplicate history entry in More')
  assert.doesNotMatch(SOURCE, /postAction\('\/sessions'|session\.native\./, 'the popup has no second, native list')
  assert.doesNotMatch(SOURCE, /['"]session\/load['"]/, 'the client never asks ACP to reload history')
  assert.equal((SOURCE.match(/void openLocalConversation\(/g) ?? []).length, 1)
  assert.match(SOURCE, /onClick: \(\) => openSessionHistory\(entry\)/)
  assert.equal((SOURCE.match(/void resumeViewedHistory\(/g) ?? []).length, 2)
  assert.match(SOURCE, /if \(isLive && !hasSessionSlots\) setResumeConfirm\(true\)\s*\n\s*else void resumeViewedHistory\(false\)/)
  assert.match(SOURCE, /if \(!continueDisabled\) void resumeViewedHistory\(true\)/)
  assert.match(SOURCE, /const continueDisabled = !viewingHistory\.canResume \|\| historyViewBusy \|\| pending \|\| resumeBusy/)
  assert.match(SOURCE, /t\('history\.continueReplaces', \{\s*current: liveCurrentLabel,\s*target: viewingHistory\.title \|\| t\('history\.untitled'\)/)
  assert.match(SOURCE, /t\('history\.confirmContinue'\)/)
  assert.match(en['history.otherClient'], /starts agy/i)
  assert.match(zh['history.otherClient'], /启动 agy/)
  assert.match(SOURCE, /}, t\('action\.connect'\)\)/, 'the new-session button must remain')
})

test('stale polls cannot overwrite an explicit action', () => {
  assert.match(SOURCE, /const epoch = stateEpochRef\.current/)
  assert.match(SOURCE, /if \(epoch === stateEpochRef\.current\)/)
  assert.match(SOURCE, /stateEpochRef\.current \+= 1/)
  assert.match(SOURCE, /const result = await readState\(cursor, currentRequest\.signal\)/)
  assert.match(SOURCE, /cursor = result\.cursor \?\? null/)
  assert.match(SOURCE, /request\?\.abort\(\)/, 'unmount cancels the held HTTP request')
  assert.match(SOURCE, /stickRef\.current = true/, 'an externally activated session follows new output')
})

test('history keeps keyboard navigation, focus and scroll restoration', () => {
  assert.match(SOURCE, /'aria-expanded': sessionMenuOpen && sessionMenuAnchor === 'header'/)
  assert.match(SOURCE, /id: SESSION_MENU_ID/)
  assert.match(SOURCE, /role: 'dialog'/)
  assert.match(SOURCE, /'aria-labelledby': SESSION_MENU_TITLE_ID/)
  assert.match(SOURCE, /onKeyDown: onSessionMenuKeyDown/)
  assert.match(SOURCE, /if \(event\.key !== 'Escape' \|\| isComposingKey\(event\)\) return/)
  assert.match(SOURCE, /onClick: closeSessionProject/)
  assert.match(SOURCE, /if \(body !== null\) body\.scrollTop = restore/)
  assert.match(SOURCE, /'aria-busy': sessionMenu\.searching/)
})

test('the history popover uses theme tokens and cannot squash the composer', () => {
  assert.match(SOURCE, /\.dsh-agchat-scroll \{[^}]*overscroll-behavior:contain/)
  const popover = cssRule('.dsh-agchat-session-popover')
  assert.match(popover, /var\(--dsw-/, 'all colors come from DSH theme variables')
  assert.match(popover, /position:absolute/)
  assert.match(popover, /border-radius:10px/)
  assert.match(SOURCE, /@media \(max-width: 600px\)/)
})

test('initial loading, connecting, error and connected-empty copy stay truthful', () => {
  assert.match(SOURCE, /const initialLoading = snapshot === null && pollError === null/)
  assert.match(SOURCE, /const startupFailed = snapshot === null && pollError !== null/)
  assert.match(SOURCE, /initialLoading\s*\n\s*\? t\('status\.loading'\)/)
  assert.match(SOURCE, /welcomeLaunchMounted \? renderStartCard\('welcome'\) : null/, 'show the centered launch card when idle')
  assert.match(SOURCE, /!connected \? null : h\('div', \{\s+className: 'dsh-agchat-card'/, 'no message input until agy is connected')
  assert.match(SOURCE, /t\('empty\.loading'\)/)
  assert.match(SOURCE, /t\('empty\.connecting'\)/)
  assert.match(SOURCE, /t\('empty\.greeting'\)/)
  assert.match(SOURCE, /const showOnboarding = snapshot !== null && phase === 'idle'/, 'mode copy is idle-only')
  assert.match(SOURCE, /const stale = snapshot !== null && pollError !== null/)
  assert.match(SOURCE, /t\('status\.stale'\)/)
  assert.match(SOURCE, /const agentError = snapshot !== null && phase === 'error'/)
  assert.match(SOURCE, /snapshot !== null && phase === 'error' && snapshot\.error/)
  assert.match(SOURCE, /phase === 'ready' && !permissionWaiting && pollError === null/, 'Send is disabled while the view is stale')
  assert.match(SOURCE, /if \(working\) \{\s*if \([\s\S]*?midTurnBehavior === 'steer'[\s\S]*?\) void steerDraft\(\)\s*else queueDraft\(\)/, 'Enter queues a message while a turn is running')
  assert.match(SOURCE, /if \(canSend\) void send\(\)/, 'Enter cannot send while the view is stale')
  assert.match(SOURCE, /resumed === null\s*\n\s*\? h\('div', \{ className: 'dsh-agchat-empty' \}/, 'resumed sessions do not repeat the connected empty copy')
})

test('the idle welcome shows the full-color logo and labels only offline mode', () => {
  const welcome = /!showOnboarding\s*\? null([\s\S]+?)visible && showScrollBottom/.exec(SOURCE)?.[1] ?? ''
  assert.match(welcome, /dsh-agchat-welcome-logo', 'aria-hidden': 'true' \}, h\(ColorPanelIcon, /)
  assert.match(welcome, /snapshot\.mode === 'offline'\s*\? h\('span', \{ className: 'dsh-agchat-empty-mode' \}, t\('mode\.offline'\)\)\s*:\s*null/)
  assert.doesNotMatch(welcome, /mode\.real/)
})

test('the snapshot error is visible, detailed and sticky', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-alerts'/, 'errors share one sticky stack')
  assert.match(SOURCE, /\.dsh-agchat-alerts \{[^}]*position:sticky[^}]*top:0/)
  assert.match(SOURCE, /className: 'dsh-agchat-error-detail'[^]*?agentError\.message/, 'the host detail is visible')
  assert.match(SOURCE, /errorText\(t, agentError\)/)
  assert.match(SOURCE, /phase === 'error'\s*\n\s*\? t\('status\.error'\)/, 'Error wins over Reconnecting in the chip')
})

test('authentication guidance survives both error paths without duplicate banners', () => {
  assert.match(SOURCE, /error\?\.code === 'auth-required' \? \{ authMethods: error\.authMethods \}/)
  assert.match(SOURCE, /snapshot\.error\?\.code === 'auth-required' \? \{ authMethods: snapshot\.error\.authMethods \}/)
  assert.match(SOURCE, /return t\('error\.auth-methods', \{ hint: localized, methods \}\)/)
  assert.match(SOURCE, /failure\.code === 'auth-required' && agentError\?\.code === 'auth-required'/)
})

test('long errors wrap and the resumed title, phase media order and focus are visible', () => {
  assert.match(SOURCE, /\.dsh-agchat-banner > span \{[^}]*min-width:0[^}]*overflow-wrap:anywhere/)
  assert.match(SOURCE, /\.dsh-agchat-notice \{[^}]*overflow-wrap:anywhere/)
  assert.match(SOURCE, /\.dsh-agchat-session-delete-text \{[^}]*overflow-wrap:anywhere/)
  assert.match(SOURCE, /t\('resumed\.title'/, 'the chosen title is in the page header')
  assert.match(SOURCE, /className: 'dsh-agchat-chip dsh-agchat-chip-title'/)
  assert.match(SOURCE, /\[connected, resumed[^\]]*\]/, 'focus runs after an adopted resume')
  const composerAt = SOURCE.indexOf('.dsh-agchat-composer {')
  assert.ok(
    composerAt >= 0 && composerAt < SOURCE.indexOf('@media (max-width: 600px)', composerAt),
    'the narrow media block must follow the composer shorthand',
  )
  assert.match(SOURCE, /@media \(max-height: 560px\)/)
})

test('the composer carries one round "+" trigger instead of separate slash and attach controls', () => {
  const add = cssRule('.dsh-agchat-add')
  assert.match(add, /width:32px/, 'Host InputBar .add is a 32px square')
  assert.match(add, /height:32px/)
  assert.match(add, /border:none/)
  assert.match(add, /border-radius:999px/)
  assert.match(add, /background: var\(--dsw-specific-selector\)/)
  assert.match(add, /color: var\(--dsw-alias-label-primary\)/)
  assert.match(
    CSS,
    /@media \(hover:hover\) \{\n  \.dsh-agchat-add:hover:not\(:disabled\) \{ background: var\(--dsw-alias-interactive-bg-hover-solid\); \}/,
  )
  assert.match(cssRule('.dsh-agchat-add:disabled'), /opacity:\.5/)
  assert.match(SOURCE, /h\(PlusIcon, \{ size: 14 \}\)/, 'the plus glyph is the 14px outline icon')
  assert.doesNotMatch(SOURCE, /dsh-agchat-slash/, 'the old "/ Commands" control is gone')
  assert.equal(
    (SOURCE.match(/t\('action\.attach'\)/g) ?? []).length,
    2,
    'the attachment action lives only in the popover row now',
  )
  assert.doesNotMatch(SOURCE, /title: t\('action\.attach'\)/, 'no separate attachment button remains')
  assert.match(SOURCE, /className: 'dsh-agchat-add'/, 'one round trigger replaces both controls')
  assert.match(SOURCE, /'aria-haspopup': 'listbox'/)
  assert.match(SOURCE, /'aria-expanded': menuOrigin === 'button'/)
  assert.match(SOURCE, /'aria-controls': menuOrigin === 'button' \? MENU_ID : undefined/)
})

test('the popover opens with the attachment row first and reuses the hidden file input', () => {
  const start = SOURCE.indexOf('const attachRow = {')
  const end = SOURCE.indexOf('const shownCommands =')
  assert.ok(start >= 0 && end > start, 'the attachment row must stay one reviewable block')
  const attachRow = SOURCE.slice(start, end)
  assert.match(attachRow, /name: t\('action\.attach'\)/)
  assert.match(attachRow, /searchDetail: 'attach attachment file 附件 添加'/, 'typeahead keywords cover both dictionaries')
  assert.doesNotMatch(attachRow, /kind: 'command'/, 'the row is not an agent command')
  assert.match(SOURCE, /\[\.\.\.shownAttach, \.\.\.shownCommands, \.\.\.shownSnippets, \.\.\.shownOptions\]/, 'the row heads the list')
  assert.match(SOURCE, /const attachItems = shownAttach\.map/)
  assert.ok(SOURCE.indexOf('const attachItems') < SOURCE.indexOf('const commandItems'), 'the row renders first')
  assert.match(SOURCE, /h\(AttachIcon, \{ size: 14 \}\)/, 'the row is icon + label')
  assert.match(SOURCE, /if \(fileRef\.current !== null\) fileRef\.current\.click\(\)/, 'the existing hidden input keeps the flow')
  assert.match(SOURCE, /snapshot\.capabilities\.image === true \|\| snapshot\.capabilities\.audio === true \|\| snapshot\.capabilities\.embeddedContext === true/, 'support comes from the negotiated ACP capability')
  for (const key of ['attach.reason.offline', 'attach.reason.unsupported', 'attach.reason.busy', 'attach.reason.limit']) {
    assert.match(SOURCE, new RegExp(`'${key.replaceAll('.', '\\.')}'`), `${key} must be wired`)
  }
  assert.match(SOURCE, /row\.reason !== null/, 'the disabled row shows its reason')
})

test('the popover surface mirrors the Host MenuView primitives', () => {
  const menu = cssRule('.dsh-agchat-menu')
  assert.match(menu, /padding:4px/)
  assert.match(menu, /border:0/)
  assert.match(menu, /--dsw-elevation-stroke-color: var\(--dsw-alias-border-l1\)/)
  assert.match(menu, /box-shadow: var\(--dsw-elevation-prominent\)/)
  assert.match(menu, /background: var\(--dsw-specific-menu\)/)
  const row = cssRule('.dsh-agchat-menu-row')
  assert.match(row, /min-height:34px/)
  assert.match(row, /padding:5px 7px/)
  assert.match(row, /border-radius: var\(--dsw-radius-md\)/)
  assert.match(row, /font-size:13px/)
  assert.match(row, /line-height:18px/)
  assert.match(cssRule('.dsh-agchat-menu-row--active'), /background: var\(--dsw-alias-interactive-bg-hover\)/)
  const group = cssRule('.dsh-agchat-menu-group-label')
  assert.match(group, /font-size:11px/)
  assert.match(group, /color: var\(--dsw-alias-label-tertiary\)/)
  assert.match(cssRule('.dsh-agchat-menu-check'), /flex:0 0 14px/)
  assert.match(cssRule('.dsh-agchat-menu-check'), /color: var\(--dsw-alias-label-primary\)/)
})

test('each toolbar picker opens only its own advertised option', () => {
  assert.match(SOURCE, /renderConfigPicker\('model', modelOption, modelName, modelPending, modelRef/)
  assert.match(SOURCE, /renderConfigPicker\('effort', effortOption, effortName, effortPending, effortRef/)
  assert.match(SOURCE, /const pickerOption = menuOrigin === 'model' \? modelOption : menuOrigin === 'effort' \? effortOption : null/)
  assert.match(SOURCE, /pickerOption\.choices\.map\(choice => sessionRow\(pickerOption, choice\)\)/)
  assert.match(SOURCE, /groups\.push\(\.\.\.pickerRows\.map\(renderRow\)\)/)
  assert.match(SOURCE, /t\(menuOrigin === 'effort' \? 'config\.thought_level' : 'config\.model'\)/)
  assert.match(SOURCE, /if \(row\.value !== configValue\(option, effectiveEdits\)\) void changeConfig\(option, row\.value\)/)
  assert.equal((SOURCE.match(/postAction\('\/config-option'/g) ?? []).length, 1, 'the toolbar and + menu share the native setter')
})

test('the independent pickers retain focus return and keyboard support', () => {
  assert.match(SOURCE, /\(origin === 'model' \? modelRef : effortRef\)\.current\?\.focus/)
  assert.match(SOURCE, /modelRef\.current\?\.contains\(target\) \|\| effortRef\.current\?\.contains\(target\)/)
  assert.match(SOURCE, /if \(!connected \|\| hasCoarsePointer\(\)\)/)
  assert.match(SOURCE, /isComposingKey\(event\)/)
})

test('user bubbles copy the Host DSH metrics and every message keeps a one-click copy', () => {
  const stack = cssRule('.dsh-agchat-user-stack')
  assert.match(stack, /display:flex/)
  assert.match(stack, /flex-direction:column/)
  assert.match(stack, /align-items:flex-end/)
  assert.match(
    stack,
    /max-width:min\(calc\(var\(--dsh-chat-content-width, 748px\) \* 0\.702\), 82%\)/,
    'the user column copies the Host content-width ratio',
  )
  const bubble = cssRule('.dsh-agchat-bubble')
  assert.match(bubble, /background: var\(--dsw-specific-bubble\)/)
  assert.match(bubble, /border-radius: var\(--dsw-radius-xl\)/)
  assert.match(bubble, /padding:10px 16px/)
  assert.match(bubble, /font-size: var\(--dsh-content-font-size, 14px\)/)
  assert.match(bubble, /line-height: calc\(22px \+ var\(--dsh-content-font-delta, 0px\)\)/)
  assert.match(bubble, /color: var\(--dsw-alias-label-primary\)/)
  assert.match(bubble, /white-space:pre-wrap/)
  assert.match(bubble, /word-break:break-word/)
  assert.match(bubble, /max-width:100%/)
  const body = cssRule('.dsh-agchat-body')
  assert.match(body, /font-size: var\(--dsh-content-font-size, 14px\)/, 'assistant text shares the content font token')
  assert.match(body, /line-height: calc\(22px \+ var\(--dsh-content-font-delta, 0px\)\)/)

  const row = cssRule('.dsh-agchat-copy-row')
  assert.match(cssRule('.dsh-agchat-copy-row .dsh-agchat-copy-wrap'), /opacity:0/)
  assert.match(row, /min-height:16px/)
  assert.match(
    CSS,
    /\.dsh-agchat-row:hover \.dsh-agchat-copy-wrap, \.dsh-agchat-row:focus-within \.dsh-agchat-copy-wrap \{ opacity:1; \}/,
    'the actions row appears on hover or focus',
  )
  assert.match(
    CSS,
    /@media \(hover:hover\) and \(pointer:fine\) \{ \.dsh-agchat-row:not\(\[data-latest="true"\]\):not\(:hover\):not\(:focus-within\) \.dsh-agchat-copy-row:not\(:has\(\[data-copied="true"\], \[data-confirm\]\)\) \{ opacity:0; pointer-events:none; \} \}/,
    'desktop hides earlier turn footer rows until hover or focus while keeping the latest turn visible',
  )
  assert.match(
    CSS,
    /\.dsh-agchat-row\[data-latest="true"\] \.dsh-agchat-copy-wrap \{ opacity:1; \}/,
    'the latest turn keeps its copy button visible by default',
  )
  assert.match(SOURCE, /function lastTurnStartIndex\(transcript\)/)
  const copy = cssRule('.dsh-agchat-copy')
  assert.match(copy, /box-sizing:border-box/)
  assert.match(copy, /border-radius: var\(--dsw-radius-xs\)/)
  assert.match(copy, /width:20px/)
  assert.match(copy, /height:16px/)
  assert.match(copy, /color: var\(--dsw-alias-label-secondary\)/)
  assert.match(copy, /background:transparent/)
  assert.match(copy, /border:0/)
  assert.match(copy, /display:inline-flex/)
  assert.match(copy, /align-items:center/)
  assert.match(copy, /justify-content:center/)
  assert.match(copy, /padding:0/)
  assert.match(copy, /margin:0/)
  assert.match(cssRule('.dsh-agchat-copy:hover'), /color: var\(--dsw-alias-label-primary\)/)
  assert.match(
    cssRule('.dsh-agchat-copy:focus-visible'),
    /outline:1px solid var\(--dsw-focus-ring-color, var\(--dsw-alias-state-business-primary\)\)/,
  )
  assert.match(cssRule('.dsh-agchat-copy:focus-visible'), /outline-offset:-1px/)
  assert.match(cssRule('.dsh-agchat-copy[data-state="failed"]'), /color: var\(--dsw-alias-state-error-primary\)/)
  assert.match(CSS, /@media \(pointer: coarse\) \{[\s\S]*?\.dsh-agchat-copy-row \.dsh-agchat-copy-wrap \{ opacity:1; \}/, 'touch keeps the row visible')

  // Markup: both message kinds copy their raw text through one component.
  assert.match(SOURCE, /className: 'dsh-agchat-user-stack'/)
  assert.equal((SOURCE.match(/h\(CopyButton, \{ text: entry\.text, t \}\)/g) ?? []).length, 2, 'user and assistant messages both copy')
  assert.match(SOURCE, /h\(CopyIcon, \{ size: 16 \}\)/)
  const copyIcon = SOURCE.slice(SOURCE.indexOf('function CopyIcon('), SOURCE.indexOf('function AttachmentChip('))
  assert.match(copyIcon, /width: 10\.3932, height: 10\.3932, rx: 2/, 'rounded front sheet')
  assert.match(copyIcon, /stroke: 'currentColor', strokeWidth: 1/, 'regular stroke matches the Host')
  assert.match(copyIcon, /d: 'M11\.9792 1\.53296/, 'rear sheet is the offset outline')
  const forkIcon = SOURCE.slice(SOURCE.indexOf('function ForkIcon('), SOURCE.indexOf('function PowerIcon('))
  assert.match(forkIcon, /vectorEffect: 'non-scaling-stroke'/, 'fork glyph keeps crisp 1px stroke')
  assert.match(SOURCE, /h\(ForkIcon, \{ size: 16, strokeWidth: 1 \}\)/, 'footer fork icon matches CopyIcon size and 1px stroke')
  assert.match(SOURCE, /h\(DatabaseIcon, \{ size: 13 \}\)/, 'footer usage icon balances with the 11px label')
  assert.match(copyIcon, /function DatabaseIcon[\s\S]*strokeWidth: 1, vectorEffect: 'non-scaling-stroke'/, 'database glyph keeps crisp 1px stroke')
  assert.doesNotMatch(cssRule('.dsh-agchat-turn-usage > svg'), /opacity/, 'usage icon uses the label color without muddy opacity')
  assert.match(SOURCE, /navigator\.clipboard\.writeText\(text\)/)
  assert.match(SOURCE, /'data-state': state === 'failed' \? 'failed' : undefined/)
  assert.match(SOURCE, /'aria-live': 'polite'/)
  assert.match(SOURCE, /t\('copy\.copied'\)/)
  assert.match(SOURCE, /t\('copy\.failed'\)/)
  assert.match(SOURCE, /role: 'status', 'aria-live': 'polite'/)
})

test('saved history uses a read-only store and never starts an agent', () => {
  assert.match(SOURCE, /const SESSION_MENU_ID = `\$\{viewId\}-session-menu`/)
  assert.match(SOURCE, /postAction\('\/history', payload\)/)
  assert.match(SOURCE, /postAction\('\/history\/open', \{ id: conversation\.id \}\)/)
  assert.match(SOURCE, /postAction\('\/history\/close', \{\}\)/)
  assert.match(SOURCE, /postAction\('\/history\/delete', \{ id: conversation\.id \}\)/)

  // The whole saved-history open/close block may not touch the native session flow.
  const start = SOURCE.indexOf('const openLocalConversation')
  const end = SOURCE.indexOf('const resumeViewedHistory')
  assert.ok(start >= 0 && end > start, 'local history handlers must stay one block')
  const handlers = SOURCE.slice(start, end)
  assert.doesNotMatch(handlers, /postAction\('\/connect'/, 'opening history never starts an agent')
  assert.doesNotMatch(handlers, /postAction\('\/resume'/, 'opening history never resumes a native session')
  assert.doesNotMatch(handlers, /setText\(|setAttachments\(/, 'history never rewrites the draft')

  // The list, open, close and delete states are all explicit.
  assert.match(SOURCE, /sessionMenu\.status === 'loading'/)
  assert.match(SOURCE, /sessionMenu\.status === 'unavailable'/)
  assert.match(SOURCE, /status: isMissingRouteError\(result\.error\) \? 'unavailable' : 'error'/, 'a 404 route shows unavailable')
  assert.match(SOURCE, /t\('history\.local\.unavailable'\)/)
  assert.match(SOURCE, /status: 'ready'/)
  assert.match(SOURCE, /sessionMenu\.confirmId === entry\.id/, 'delete has a confirm step')
  assert.match(SOURCE, /onClick: \(\) => toggleSessionMenu\('header'\)/, 'one entry controls the offline list')
  assert.match(SOURCE, /sessionMenuTokenRef\.current/, 'late list replies are dropped')
  assert.match(SOURCE, /normalizeLocalHistory\(result\.value\)/)
  assert.match(SOURCE, /function normalizeLocalHistory\(value\)/)
  assert.match(SOURCE, /isChatView\(result\.value\)/, 'a raw record reply falls back to /state')
  assert.match(SOURCE, /function isChatView\(value\)/)

  // The stored view is read-only and exits only through /history/close.
  assert.match(SOURCE, /snapshot\.viewingHistory/, 'the page reads the Host viewing state')
  assert.match(SOURCE, /className: 'dsh-agchat-viewing'/)
  assert.match(SOURCE, /t\('history\.viewing'\)/)
  assert.match(SOURCE, /'history\.closeView'/)
  assert.match(SOURCE, /hidden: viewing[\s\S]*?historyBody\)\)\),\s*viewing \? renderHistoryPreview\(\) : null/,
    'the same dialog swaps the visible list for the preview, preserving the list underneath')
  const preview = SOURCE.slice(SOURCE.indexOf('const renderHistoryPreview'), SOURCE.indexOf('const statusTextVisible ='))
  assert.match(preview, /transcript\.map\(\(entry, entryIndex\) => h\(TranscriptEntry, \{[^}]*onRevealActivity: revealTranscriptNode/,
    'saved tool and diff links must be able to reveal the target')
  assert.match(SOURCE, /const revealTranscriptNode = \(target\) => \{\s*const region = viewing \? historyPreviewScrollRef\.current : scrollRef\.current/)
  assert.match(preview, /dsh-agchat-session-preview-footer[\s\S]*?renderFailure\(\),[\s\S]*?renderHistoryActions\(\)/,
    'errors, hit navigation and both actions are visible in the fixed preview footer')
  assert.doesNotMatch(preview, /textarea|postAction\(/, 'the preview has no composer and sends no requests')
  assert.match(SOURCE, /void closeViewedHistory\(true\)/, 'the footer returns to the history list')
  assert.match(SOURCE, /canSend = viewing === false/)
  assert.match(SOURCE, /const viewing = viewingHistory !== null/)
  assert.match(SOURCE, /if \(historyViewQueryRef\.current !== ''\) \{[\s\S]*?refreshHistoryHits\('first'\)[\s\S]*?\} else \{[\s\S]*?preview\.scrollTop = preview\.scrollHeight[\s\S]*?\}\s*viewingCloseRef\.current\?\.focus\(\{ preventScroll: true \}\)/,
    'opening a stored transcript lands on its first search hit or the end, and never scrolls the background chat')
  assert.match(SOURCE, /if \(sessionMenuOpen && sessionMenu !== null\) return/, 'Back keeps the existing project list')
  assert.match(SOURCE, /row\.dataset\.historyId === sessionHistoryRowRef\.current/, 'Back restores focus to the selected row')

  // Native continuation is explicit and still does not replay messages.
  assert.match(SOURCE, /void resumeViewedHistory\((?:true|false)\)/)
  assert.match(SOURCE, /t\('resumed\.note'\)/)
})

test('saved-history transitions own a busy window and drop stale replies', () => {
  // The two Host round trips flip one state that every other mutation control
  // observes, so Start / the pill / "+" / the history trigger cannot race it.
  assert.equal(
    (SOURCE.match(/setHistoryViewBusy\(true\)/g) ?? []).length,
    2,
    '/history/open and /history/close both take the busy window',
  )
  assert.match(SOURCE, /if \(localOpenInFlightRef\.current \|\| historyViewBusy\) return/)
  assert.match(SOURCE, /const token = localHistoryTokenRef\.current/)
  assert.match(SOURCE, /const phaseAtStart = phaseRef\.current/)
  assert.match(SOURCE, /const stale = \(\) => revokedRef\.current\s*\n\s*\|\| localHistoryTokenRef\.current !== token\s*\n\s*\|\| phaseChanged\(\)/)
  assert.ok(
    (SOURCE.match(/if \(stale\(\)\) return/g) ?? []).length >= 3,
    'open (before and after /state) and close all check staleness',
  )
  assert.match(SOURCE, /if \(phase === 'idle' \|\| phase === 'error'\) return\s*\n\s*if \(\(previous === 'ready' \|\| previous === 'working'\) && \(phase === 'ready' \|\| phase === 'working'\)\) return\s*\n\s*localHistoryTokenRef\.current \+= 1/, 'leaving the disconnected window invalidates a pending open without dropping live turn transitions')
  assert.match(SOURCE, /localHistoryTokenRef\.current \+= 1\s*\n\s*historyOpenedFromProjectRef\.current = fromProject\s*\n\s*setFailure\(null\)\s*\n\s*advanceStateEpoch\(\)/, 'a successful open advances the mutation epoch')
  assert.match(SOURCE, /current\.openingId !== conversation\.id\s*\n\s*\? current/, 'a dropped reply clears the row busy state')
  assert.match(SOURCE, /setHistoryViewBusy\(false\)/, 'the busy window always closes')

  // Every control the old race exposed is disabled while the transition runs.
  assert.match(SOURCE, /className: 'dsh-agchat-start-project',\s*\n\s*disabled: viewing \|\| pending \|\| resumeBusy \|\| historyViewBusy,/)
  assert.match(SOURCE, /'data-variant': 'primary',\s*\n\s*disabled: viewing \|\| pending \|\| resumeBusy \|\| historyViewBusy,/, 'Resume or continue session')
  assert.match(SOURCE, /disabled: viewing \|\| historyViewBusy,\s*\n\s*onClick: \(\) => toggleSessionMenu\('header'\)/, 'saved-history trigger')
  assert.match(SOURCE, /disabled: !connected \|\| viewing \|\| historyViewBusy,/, 'the "+" trigger')
  assert.match(SOURCE, /disabled: !connected \|\| viewing \|\| historyViewBusy,/, 'the model pill')
  assert.match(SOURCE, /const historyBusy = actionBusy \|\| connecting \|\| sessionMenu\?\.searching === true/, 'the list rows stay clickable during an active turn')
  assert.match(SOURCE, /const openSessionHistory = \(entry\) => \{\s*\n\s*if \(connecting \|\| pending \|\| resumeBusy \|\| historyViewBusy\) return/, 'history clicks are allowed while a live turn runs or waits')
  assert.match(SOURCE, /'aria-busy': sessionMenu\.searching/)
  assert.match(SOURCE, /historyViewBusy \? t\('history\.local\.busy'\) : !connected \? \(attachReason \?\? t\('menu\.open'\)\) : t\('menu\.open'\)/, 'the disabled trigger explains itself')
  assert.match(SOURCE, /canSend = viewing === false && historyViewBusy === false/, 'Send is disabled while the transition runs')
  assert.match(SOURCE, /disabled: !connected \|\| viewing \|\| historyViewBusy/, 'the textarea cannot accept "/" or Enter')
  assert.match(SOURCE, /if \(viewing \|\| historyViewBusy\) return/, 'the composer shortcut guard covers the window')
})

test('saved history searches titles and body text through the Host', () => {
  // The page asks the Host after a short debounce so stored message text is searched too.
  assert.match(SOURCE, /const groups = groupHistoryConversations\(entries, pinnedIds, historyNow\)/)
  assert.match(SOURCE, /const renderHistoryEntry = \(entry, index\) => \{/)
  assert.match(SOURCE, /sessionMenuSearchTimerRef\.current = setTimeout\(/)
  assert.match(SOURCE, /requestSessionHistory\(directory, value, true\)/)
  assert.match(SOURCE, /if \(needle !== ''\) payload\.q = needle/)
  assert.match(SOURCE, /t\(historyQuery !== '' \? 'history\.local\.noResults' : 'session\.menu\.empty'\)/)
  assert.match(SOURCE, /else if \(event\.target === sessionSearchRef\.current && sessionMenuQuery !== ''\) updateSessionQuery\(''\)/)
  assert.match(SOURCE, /sessionDeleteCancelRef\.current\?\.focus\(\)/)
  assert.match(SOURCE, /sessionRowMoreRef\.current\?\.focus\(/)
  assert.match(SOURCE, /if \(sessionMenu\?\.confirmId !== conversation\.id \|\| sessionMenu\.deletingId !== null\) return/)
  assert.match(SOURCE, /conversations: current\.conversations\.filter\(entry => entry\.id !== conversation\.id\)/)
  assert.match(en['history.local.deleteNote'], /\{title\}.*will not be deleted/)
  assert.match(zh['history.local.deleteNote'], /\{title\}.*不会删除/)
})

test('the saved-history list keeps the Host truncated flag and explains it', () => {
  assert.match(SOURCE, /truncated: value\.truncated === true/, 'normalization keeps the flag')
  assert.match(SOURCE, /truncated: listing\.truncated === true/, 'the ready state stores it')
  assert.match(SOURCE, /sessionMenu\.truncated/, 'the panel reads it')
  assert.match(SOURCE, /t\('history\.local\.truncated'\)/)
  assert.match(SOURCE, /searchTruncated: value\.searchTruncated === true/, 'bounded search coverage is kept')
  assert.match(SOURCE, /t\('history\.local\.searchTruncated'\)/)
  const note = cssRule('.dsh-agchat-session-note')
  assert.match(note, /font-size:11px/)
  assert.match(note, /color: var\(--dsw-alias-label-tertiary\)/)
  assert.equal(en['history.local.truncated'], 'Showing the most recent conversations')
  assert.equal(zh['history.local.truncated'], '仅显示最近的对话')
  assert.match(en['history.local.busy'], /Opening/)
  assert.match(zh['history.local.busy'], /正在打开/)
})

test('the composer is one rounded card with a single toolbar row', () => {
  const card = cssRule('.dsh-agchat-card')
  assert.match(card, /display:flex/)
  assert.match(card, /flex-direction:column/)
  // Host composer card metrics (InputBar.module.css): 8px top pad, 12px row
  // gap, panel radius, and the elevation shadow carrying the hairline.
  assert.match(card, /padding:8px 8px 0/)
  assert.match(card, /gap:12px/)
  assert.match(card, /border:0/)
  assert.match(card, /border-radius: var\(--dsw-radius-panel\)/)
  assert.match(card, /background: var\(--dsw-specific-input-major\)/)
  assert.match(card, /box-shadow: var\(--dsw-elevation-soft\)/)
  assert.match(card, /position:relative/)

  const input = cssRule('.dsh-agchat-input')
  assert.match(input, /border:0/)
  assert.match(input, /background:transparent/)
  assert.match(input, /resize:none/)
  assert.match(input, /min-height:36px/)
  assert.match(input, /max-height:336px/)
  assert.match(input, /font-size: var\(--dsh-content-font-size, 14px\)/)
  assert.match(input, /line-height: calc\(24px \+ var\(--dsh-content-font-delta, 0px\)\)/)
  const toolbar = cssRule('.dsh-agchat-toolbar')
  assert.match(toolbar, /display:flex/)
  assert.match(toolbar, /flex-wrap:nowrap/)
  assert.match(toolbar, /gap:12px/)
  assert.match(toolbar, /padding:4px 0 8px/)
  const send = cssRule('.dsh-agchat-send')
  assert.match(send, /width:32px; height:32px/, 'the send circle matches the Host 32px control')
  // Host rhythm: composerStack gap 6px (timeline dock ↔ card), stats dock 4px
  // under the card (InputBar .dock padding-top, pulled back through the gap).
  assert.match(cssRule('.dsh-agchat-composer'), /gap:6px/)
  assert.match(cssRule('.dsh-agchat-card + .dsh-agchat-composer-dock'), /margin-top:-2px/)
  assert.match(cssRule('.dsh-agchat-config-pickers'), /gap:3px/)
  assert.match(cssRule('.dsh-agchat-composer-dock'), /justify-content:center/)
  assert.match(cssRule('.dsh-agchat-composer-dock'), /gap:12px/)
  assert.match(cssRule('.dsh-agchat-composer-hint'), /color: var\(--dsw-alias-label-tertiary\)/)

  // The old separate box and outer bar are gone; the card owns both.
  assert.doesNotMatch(SOURCE, /dsh-agchat-input-wrap/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-composer-bar/)
  assert.match(SOURCE, /className: 'dsh-agchat-card',\s*ref: cardRef/)
  assert.match(SOURCE, /className: 'dsh-agchat-toolbar'/)
  assert.match(SOURCE, /h\(SendIcon, \{ size: 16 \}\)/)
  assert.match(SOURCE, /h\(StopIcon, \{ size: 16 \}\)/)

  // The card is the popover anchor too.
  assert.match(SOURCE, /left:0; right:0; bottom:calc\(100% \+ 6px\)/)
  const cardAt = SOURCE.indexOf("className: 'dsh-agchat-card'")
  const menuAt = SOURCE.indexOf('renderMenu(),')
  const toolbarAt = SOURCE.indexOf("className: 'dsh-agchat-toolbar'")
  assert.ok(cardAt >= 0 && menuAt > cardAt && toolbarAt > menuAt, 'menu, textarea and toolbar live inside the card')

  // Toolbar order: plus, optional hint, spacer, pill, send.
  const plusAt = SOURCE.indexOf("className: 'dsh-agchat-add'")
  const hintAt = SOURCE.indexOf('className: \'dsh-agchat-composer-hint\'')
  const spacerAt = SOURCE.indexOf("className: 'dsh-agchat-spacer'", toolbarAt)
  const pillAt = SOURCE.indexOf("className: 'dsh-agchat-config-pickers'", toolbarAt)
  const sendAt = SOURCE.indexOf("className: 'dsh-agchat-send'", toolbarAt)
  assert.ok(plusAt < hintAt && hintAt < spacerAt && spacerAt < pillAt && pillAt < sendAt)
})

test('the composer prompt, effort chip and reasoning pane stay compact', () => {
  assert.match(SOURCE, /'placeholder\.ready': '描述你想要构建的内容，\/调用指令'/)
  assert.match(SOURCE, /'placeholder\.ready': 'Describe what you want to build; \/ for commands'/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-effort-caption/, 'the effort chip shows only the level name')
  assert.doesNotMatch(SOURCE, /config\.thought_level\.short/)
  assert.match(
    SOURCE,
    /menuLevel === 'mode' \|\| \(menuLevel === 'session' && menuOrigin === 'effort'\)/,
    'the reasoning-level pane has no filter field',
  )
})

test('send and stop share the round Host-style control', () => {
  const send = cssRule('.dsh-agchat-send')
  assert.match(send, /width:32px/, 'the send circle matches the Host 32px control')
  assert.match(send, /height:32px/)
  assert.match(cssRule('.dsh-agchat-send svg'), /width:16px; height:16px/)
  assert.match(send, /border:none/)
  assert.match(send, /border-radius:999px/)
  assert.match(send, /background: var\(--dsw-alias-button-info-fill\)/)
  assert.match(send, /color: var\(--dsw-alias-label-on-color\)/)
  assert.match(cssRule('.dsh-agchat-send:hover:not(:disabled)'), /background: var\(--dsw-alias-button-info-hover\)/)
  assert.match(cssRule('.dsh-agchat-send:disabled'), /opacity:\.5/)
  assert.doesNotMatch(SOURCE, /\.dsh-agchat-stop(?=[:\s{])[^\n{]*\{[^\n}]*background:/, 'Stop uses the same blue fill and hover as Send')

  assert.match(SOURCE, /className: 'dsh-agchat-send'/)
  assert.match(SOURCE, /'aria-label': t\('action\.send'\)/)
  assert.match(SOURCE, /'aria-label': t\(stopBusy \? 'action\.stopping' : 'action\.cancel'\)/)
  assert.match(SOURCE, /'aria-busy': stopBusy/)
  assert.match(SOURCE, /const stopBusy = stopping \|\| cancelRequested/)
  assert.match(SOURCE, /className: 'dsh-agchat-send dsh-agchat-stop'/)
  assert.match(SOURCE, /disabled: pending \|\| snapshot\.cancelRequested === true/)
  assert.match(SOURCE, /disabled: !canSend/)
  assert.match(SOURCE, /d: 'M8 12\.5V3\.5M8 3\.5L4\.5 7M8 3\.5L11\.5 7'/)
  assert.match(SOURCE, /h\('rect', \{ x: 3, y: 3, width: 10, height: 10, rx: 3 \}\)/)
  assert.doesNotMatch(SOURCE, /\}, t\('action\.cancel'\)\)/, 'the header text button is gone')
  const cancelCalls = SOURCE.match(/postAction\('\/cancel'/g) ?? []
  assert.equal(cancelCalls.length, 2, 'only the stop circle and the per-subagent button cancel')
  assert.equal((SOURCE.match(/postAction\('\/cancel', \{\}\)/g) ?? []).length, 1, 'the stop circle is the one root-turn cancel path')
})

test('the composer mode chip reads and updates the native agy mode', () => {
  // Compact icon chip with the same toolbar chrome as the model pill, placed immediately left of it.
  const chip = cssRule('.dsh-agchat-mode')
  assert.match(chip, /display:flex/)
  assert.match(chip, /gap:3px/)
  assert.match(chip, /flex:none/)
  assert.match(chip, /height:28px/)
  assert.match(chip, /padding:0 7px 0 8px/, 'the chip keeps the Host select-chip insets')
  assert.match(chip, /border:none/)
  assert.match(chip, /border-radius: var\(--dsw-radius-sm\)/)
  assert.match(chip, /background:transparent/)
  assert.match(chip, /color: var\(--dsw-alias-label-secondary\)/)
  assert.match(chip, /font-size:13px/)
  assert.match(chip, /line-height:20px/)
  assert.match(cssRule('.dsh-agchat-mode-icon'), /display:inline-flex/)
  assert.match(cssRule('.dsh-agchat-mode-chevron[data-open="true"]'), /rotate\(180deg\)/)
  assert.match(cssRule('.dsh-agchat-mode[data-warn="true"]'), /color: var\(--dsw-alias-label-secondary\)/)
  assert.doesNotMatch(cssRule('.dsh-agchat-mode[data-warn="true"]'), /state-warn-primary/)

  // The chip reads the native option and only posts through the existing
  // /config-option setter. No plugin-side permission policy exists.
  assert.match(SOURCE, /entry.kind !== 'model' && entry.kind !== 'thought_level' && entry.kind !== 'mode'/)
  assert.match(SOURCE, /const modeOption = configOptions\.find\(option => option\.kind === 'mode'\) \?\? null/)
  assert.match(SOURCE, /const modeValue = modeOption === null \? 'default' : configValue\(modeOption, effectiveEdits\)/)
  assert.match(SOURCE, /function modeLabel\(t, id, agentName\)/)
  assert.match(SOURCE, /function PermissionModeIcon\(props\)/)
  for (const modeId of ['default', 'accept-edits', 'auto', 'plan']) {
    assert.match(SOURCE, new RegExp(`mode === '${modeId}'`), `dedicated SVG glyph for ${modeId}`)
  }
  assert.match(SOURCE, /const key = `permission\.mode\.\$\{id\}`/)
  assert.match(SOURCE, /className: 'dsh-agchat-mode'/)
  assert.match(SOURCE, /'data-mode': modeValue/)
  assert.match(SOURCE, /'data-warn': modeValue === 'default' \? undefined : 'true'/)
  assert.match(SOURCE, /disabled: !connected \|\| modeOption === null \|\| viewing \|\| historyViewBusy/)
  assert.match(SOURCE, /'aria-haspopup': 'menu'/)
  assert.match(SOURCE, /'aria-expanded': menuOrigin === 'mode'/)
  assert.match(SOURCE, /'aria-controls': menuOrigin === 'mode' \? MENU_ID : undefined/)
  assert.match(SOURCE, /aria-label': modeChipAria/)
  assert.match(SOURCE, /title: modeChipAria/)
  assert.match(SOURCE, /className: 'dsh-agchat-mode-icon'/)
  assert.match(SOURCE, /h\(PermissionModeIcon, \{ mode: modeValue, size: 15 \}\)/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-mode-label/, 'composer mode label text is replaced by the SVG icon')
  assert.doesNotMatch(SOURCE, /dsh-agchat-mode-value/, 'composer mode value text is replaced by the SVG icon')
  assert.match(SOURCE, /row\.kind === 'mode'[\s\S]{0,120}h\(PermissionModeIcon, \{ mode: row\.value, size: 14 \}\)/, 'each menu row shows its matching mode icon')
  assert.match(SOURCE, /h\(ChevronDownIcon, \{ size: 12 \}\)/)

  // Chip order: plus, [hint], spacer, mode, pill, send.
  const toolbarAt = SOURCE.indexOf("className: 'dsh-agchat-toolbar'")
  const modeAt = SOURCE.indexOf("className: 'dsh-agchat-mode'", toolbarAt)
  const pillAt = SOURCE.indexOf("className: 'dsh-agchat-config-pickers'", toolbarAt)
  const sendAt = SOURCE.indexOf("className: 'dsh-agchat-send'", toolbarAt)
  assert.ok(modeAt > toolbarAt && modeAt < pillAt && pillAt < sendAt, 'the mode chip sits left of the pill')

  // Known ids get a localized label; the agent's own name is the fallback and
  // stays visible beside it in the pane.
  assert.equal(en['permission.mode.default'], 'Default')
  assert.equal(en['permission.mode.accept-edits'], 'Accept edits')
  assert.equal(en['permission.mode.auto'], 'Auto')
  assert.equal(en['permission.mode.plan'], 'Plan')
  assert.equal(zh['permission.mode.default'], '默认')
  assert.equal(zh['permission.mode.accept-edits'], '自动接受编辑')
  assert.equal(zh['permission.mode.auto'], '自动')
  assert.equal(zh['permission.mode.plan'], '计划')
  assert.match(SOURCE, /return name !== '' \? name : id/)
  assert.match(SOURCE, /const modeRows = modeOption === null \? \[\] : modeOption\.choices\.map\(choice => \(\{/)
  assert.match(SOURCE, /agentName: choice\.name/)
  assert.match(SOURCE, /description: choice\.description/)
  assert.match(SOURCE, /row\.agentName\.toLowerCase\(\) !== row\.name\.toLowerCase\(\)/, 'the agent name is only echoed when it differs')
  assert.match(SOURCE, /row\.kind === 'mode' && row\.description !== ''/)
  assert.match(SOURCE, /const showModeChip = modeOption !== null && connected/)

  // Dedicated compact pane on the shared popover; out of the "/" typeahead.
  assert.match(SOURCE, /const openModeMenu = \(\) => \{/)
  assert.match(SOURCE, /level: 'mode'/)
  assert.match(SOURCE, /const menuRows = menuLevel === 'mode'\s*\n\s*\? modeRows/)
  assert.match(SOURCE, /const shownAttach = menuLevel === 'root' \? filterMenuRows/)
  assert.match(SOURCE, /const shownCommands = menuLevel === 'root' \? filterMenuRows/)
  assert.match(SOURCE, /const optionRows = configOptions\.filter\(option => option\.kind !== 'mode'\)\.map/)
  assert.match(SOURCE, /'data-pane': menuLevel === 'mode' \? 'mode' : menuLevel === 'session' \? 'session' : undefined/)
  assert.match(cssRule('.dsh-agchat-menu[data-pane="mode"]'), /width:min\(280px, 100%\)/)
  assert.match(SOURCE, /t\('permission\.mode\.title'\)/)
  assert.match(SOURCE, /row\.kind === 'choice' \|\| row\.kind === 'mode' \|\| row\.kind === 'config'\) && row\.current/, 'the current mode gets the trailing check')
  assert.match(SOURCE, /menuLevel === 'mode' \|\| \(menuLevel === 'session' && menuOrigin === 'effort'\)\s*\n\s*\? null\s*\n\s*: h\('div', \{ key: 'filter'/, 'the small panes have no filter')

  // Selecting reuses the one native config setter with configId 'mode'; when the
  // session is busy, choices queue in draftStore and auto-flush once ready.
  assert.match(SOURCE, /if \(row\.kind === 'mode'\) \{/)
  assert.match(SOURCE, /void changeConfig\(option, row\.value\)\.then\(\(\) => \{/)
  assert.match(SOURCE, /const changeConfig = async \(option, value\) => \{/)
  assert.match(SOURCE, /if \(!canSelectConfig\) return false/)
  assert.match(SOURCE, /postAction\('\/config-option', \{ configId: option\.id, value \}\)/)
  assert.equal((SOURCE.match(/postAction\('\/config-option'/g) ?? []).length, 1, 'single native setter')
  assert.doesNotMatch(SOURCE, /permission-policy/, 'no plugin-side permission route')
  assert.doesNotMatch(SOURCE, /permission\.policy/, 'no plugin-side policy state')
  assert.match(SOURCE, /origin === 'mode'\) \{\s*\n\s*if \(modeRef\.current !== null\) modeRef\.current\.focus\(\)/)
  assert.match(SOURCE, /if \(menuOrigin === 'mode' \|\| menuOrigin === 'effort'\) \{[\s\S]{0,220}const list = menuBodyRef\.current/, 'both searchless panes focus their listbox')
})

test('handoff offers an inline confirmation and copies the exact command', () => {
  const confirm = cssRule('.dsh-agchat-handoff-confirm')
  assert.match(confirm, /display:flex/)
  assert.match(confirm, /flex-wrap:wrap/)
  const panel = cssRule('.dsh-agchat-handoff')
  assert.match(panel, /border:1px solid var\(--dsw-alias-state-business-primary\)/)
  assert.match(panel, /border-radius:10px/)
  const code = cssRule('.dsh-agchat-handoff-code')
  assert.match(code, /font-family: var\(--ds-font-family-code, monospace\)/)
  assert.match(code, /white-space:pre-wrap/)
  assert.match(code, /user-select:all/)

  // Live idle and suspended sessions expose handoff in the top-right More menu on supported platforms.
  assert.match(SOURCE, /const handoffPlatformSupported = snapshot\?\.platform === 'linux' \|\| snapshot\?\.platform === 'win32' \|\| snapshot\?\.platform === 'darwin'/)
  assert.match(SOURCE, /const handoffAvailable = connected/)
  assert.match(SOURCE, /&& phase === 'ready'/)
  assert.match(SOURCE, /&& permissionWaiting === false/)
  assert.match(SOURCE, /&& viewing === false/)
  assert.match(SOURCE, /disabled: \(connected \? !handoffAvailable : false\) \|\| pending \|\| resumeBusy \|\| historyViewBusy \|\| otherLiveSessions\.length > 0/)
  assert.match(SOURCE, /if \(connected\) setHandoffConfirm\(true\)\s*\n\s*else void requestHandoff\(\{ source: 'suspended' \}\)/, 'live sessions confirm inline; suspended sessions generate the command directly')

  // Inline confirm then the one POST; no terminal typing path.
  assert.match(SOURCE, /const renderHandoffConfirm = \(\) => \{/)
  assert.match(SOURCE, /t\('handoff\.confirm'\)/)
  assert.match(SOURCE, /t\('handoff\.confirmButton'\)/)
  assert.match(SOURCE, /t\('handoff\.cancel'\)/)
  assert.match(SOURCE, /const requestHandoff = async \(options = \{\}\) => \{/)
  assert.match(SOURCE, /postAction\('\/handoff', payload\)/)
  assert.equal((SOURCE.match(/postAction\('\/handoff'/g) ?? []).length, 1)
  assert.doesNotMatch(SOURCE, /postAction\('\/handoff\/[a-z-]+'/, 'no handoff sub-route')
  assert.match(SOURCE, /const info = normalizeHandoff\(result\.value\)/)
  assert.match(SOURCE, /setHandoffInfo\(info\)/)
  assert.match(SOURCE, /const state = await readState\(\)/, 'the disconnected state is adopted immediately')
  assert.match(SOURCE, /if \(state\.ok === true\) setSnapshot\(state\.value\)/)

  // Exact command, copy control, optional terminal opener, resume-here action, guidance and a closable panel.
  assert.match(SOURCE, /const renderHandoffPanel = \(\) => \{/)
  assert.match(SOURCE, /h\('code', \{ className: 'dsh-agchat-handoff-code' \}, handoffInfo\.command\)/)
  assert.match(SOURCE, /h\(CopyButton, \{ text: handoffInfo\.command, t, label: t\('handoff\.copy'\) \}\)/)
  assert.match(SOURCE, /t\(handoffInfo\.shell === 'powershell' \? 'handoff\.guidanceWindows' : 'handoff\.guidance'\)/)
  assert.match(SOURCE, /t\('handoff\.copyAndOpen'\)/)
  assert.match(SOURCE, /t\('handoff\.resumeHere'\)/)
  assert.match(SOURCE, /t\('handoff\.close'\)/)
  assert.match(SOURCE, /const closeHandoff = \(\) => \{\s*\n\s*setHandoffInfo\(null\)\s*\n\s*setHandoffTerminalStatus\(null\)\s*\n\s*\}/)
  assert.match(SOURCE, /onKeyDown: onHandoffKeyDown/)
  assert.match(SOURCE, /const onHandoffKeyDown = \(event\) => \{\s*\n\s*if \(event\.key !== 'Escape' \|\| isComposingKey\(event\)\) return/)
  assert.match(SOURCE, /handoffPanelRef\.current/)
  assert.match(SOURCE, /handoffConfirmRef\.current/)
  assert.match(SOURCE, /handoffActionRef\.current/)
  assert.match(SOURCE, /if \(!connected\) return\s*\n\s*setHandoffInfo\(null\)/, 'a new session retires old handoff instructions')

  // The panel sits in the composer, above the card, not in a modal.
  const composerAt = SOURCE.indexOf("className: 'dsh-agchat-composer'")
  const confirmAt = SOURCE.indexOf('renderHandoffConfirm(),', composerAt)
  const panelAt = SOURCE.indexOf('renderHandoffPanel(),', composerAt)
  const cardAt = SOURCE.indexOf("className: 'dsh-agchat-card'", composerAt)
  assert.ok(composerAt >= 0 && confirmAt > composerAt && panelAt > confirmAt && panelAt < cardAt, 'inline handoff UI lives in the composer')
  assert.match(SOURCE, /'aria-haspopup': 'dialog'/, 'existing diagnostics popover semantics stay')
  assert.match(SOURCE, /className: 'dsh-agchat-handoff',\s*\n\s*role: 'region'/, 'handoff is an inline region, not a modal')
})

test('the client no longer offers or requests agent prewarming', () => {
  assert.doesNotMatch(SOURCE, /prewarm/i)
})

test('idle sync pause stops /state on inactivity or hidden tab and offers manual refresh and idle /resume', () => {
  const regionStart = SOURCE.indexOf('// #region sync-idle-math')
  const regionEnd = SOURCE.indexOf('// #endregion sync-idle-math')
  assert.ok(regionStart >= 0 && regionEnd > regionStart, 'client.js must expose the sync-idle-math region')
  const syncApi = new Function(
    'SYNC_IDLE_MS',
    `${SOURCE.slice(regionStart, regionEnd)}; return { canPauseSync, syncPauseDelayMs, normalizeIdleSession }`,
  )(60000)

  // Never pause while initial loading, working, connecting, permission waiting or pending.
  assert.equal(syncApi.canPauseSync({ visible: true, snapshotReady: false, working: false, connecting: false, permissionWaiting: false, pending: false, resumeBusy: false }), false)
  assert.equal(syncApi.canPauseSync({ visible: true, snapshotReady: true, working: true, connecting: false, permissionWaiting: false, pending: false, resumeBusy: false }), false)
  assert.equal(syncApi.canPauseSync({ visible: true, snapshotReady: true, working: false, connecting: true, permissionWaiting: false, pending: false, resumeBusy: false }), false)
  assert.equal(syncApi.canPauseSync({ visible: true, snapshotReady: true, working: false, connecting: false, permissionWaiting: true, pending: false, resumeBusy: false }), false)
  assert.equal(syncApi.syncPauseDelayMs({ visible: true, snapshotReady: true, working: true, connecting: false, permissionWaiting: false, pending: false, resumeBusy: false, hidden: true, now: 1000, lastActivityAt: 0, idleMs: 60000 }), null)

  // Pause immediately when hidden or after idle threshold in ready/idle; wait remaining ms otherwise.
  assert.equal(syncApi.syncPauseDelayMs({ visible: true, snapshotReady: true, working: false, connecting: false, permissionWaiting: false, pending: false, resumeBusy: false, hidden: true, now: 1000, lastActivityAt: 999, idleMs: 60000 }), 0)
  assert.equal(syncApi.syncPauseDelayMs({ visible: true, snapshotReady: true, working: false, connecting: false, permissionWaiting: false, pending: false, resumeBusy: false, hidden: false, now: 100000, lastActivityAt: 30000, idleMs: 60000 }), 0)
  assert.equal(syncApi.syncPauseDelayMs({ visible: true, snapshotReady: true, working: false, connecting: false, permissionWaiting: false, pending: false, resumeBusy: false, hidden: false, now: 50000, lastActivityAt: 30000, idleMs: 60000 }), 40000)

  assert.equal(syncApi.normalizeIdleSession({ sessionId: '', directory: '/work/a' }), null)
  assert.deepEqual(syncApi.normalizeIdleSession({ sessionId: 'sess-1', directory: '/work/a', title: ' Task ' }), {
    sessionId: 'sess-1',
    directory: '/work/a',
    title: 'Task',
  })

  // Statusbar chip & translations & polling/resume contracts.
  assert.equal(zh['sync.paused'], '已暂停同步 · 点击刷新')
  assert.match(SOURCE, /if \(!visible \|\| syncPaused\) return undefined/)
  assert.match(SOURCE, /className: 'dsh-agchat-iconbtn dsh-agchat-sync-paused'/)
  assert.match(SOURCE, /onClick: resumeSync/)
  assert.match(SOURCE, /resumeTarget !== null \? renderResumeRow\(\) : null/)
  assert.match(SOURCE, /const resumeLabel = t\(idleResumable \? 'action\.resume' : 'action\.continue'\)/)
  assert.match(SOURCE, /idleResumable \? resumeIdleSession : continueRecentSession/)
  assert.match(SOURCE, /postAction\('\/resume', \{\s*directory: target\.directory,\s*sessionId: target\.sessionId,/)
  assert.match(SOURCE, /wakeSync\(\)/)
  assert.ok(cssRule('.dsh-agchat-iconbtn').includes('cursor:pointer'))
  assert.ok(cssRule('.dsh-agchat-start > .dsh-agchat-button').includes('border-radius:8px'))
  assert.ok(cssRule('.dsh-agchat-card > .dsh-agchat-start').includes('border-bottom:1px solid'))
})

test('suspended sessions can end without resuming and the launch picker only chooses a new project', () => {
  const end = SOURCE.slice(SOURCE.indexOf('const moreItems ='), SOURCE.indexOf('const renderConfigPicker ='))
  assert.match(end, /if \(connected \|\| connecting \|\| idleResumable\) \{\s+moreItems.push\(\{\s+key: 'disconnect'/)
  assert.match(end.slice(end.indexOf("key: 'disconnect'")), /disabled: pending \|\| resumeBusy \|\| historyViewBusy,[\s\S]*postAction\('\/disconnect', \{\}\)/)
  assert.doesNotMatch(end, /key: 'new-session'|key: 'history'/, 'More omits duplicate new-session and history entries')
  const picker = SOURCE.slice(SOURCE.indexOf('const selectSessionProject ='), SOURCE.indexOf('const requestSessionHistory ='))
  assert.match(picker, /if \(sessionMenuAnchor === 'composer'\) \{\s+if \(directoryPaths\.has\(path\)\) props\.workspaceSource\.choose\(path\)\s+closeSessionMenu\(true\)\s+return\s+\}/)
  assert.doesNotMatch(picker, /workspaceSource\.remember|setDirectoryChoice|recentHistoryRequestRef|setRecentHistory/)
  assert.match(SOURCE, /const renderResumeRow = \(\) =>[\s\S]*?title: resumeTarget\.directory[\s\S]*?void continueSession\(\)/)
})

test('config pickers show the option description and group names, and resources stay display-only', () => {
  // The option-wide note is rendered above the choice list; group names ride
  // each row so filtering and keyboard order stay unchanged.
  assert.match(SOURCE, /const menuDescription = menuLevel === 'session'[\s\S]{0,240}pickerOption\.description/)
  assert.match(SOURCE, /className: 'dsh-agchat-menu-option-desc'/)
  assert.match(SOURCE, /row\.group !== undefined && row\.group !== ''/)
  assert.match(SOURCE, /className: 'dsh-agchat-menu-group-tag'/)
  assert.match(SOURCE, /group: choice\.group/)
  assert.match(cssRule('.dsh-agchat-menu-option-desc'), /font-size:11px/)
  assert.match(cssRule('.dsh-agchat-menu-group-tag'), /font-size:10px/)

  // A resource card shows the bounded description and the localized modified
  // time, and still never fetches the untrusted URI.
  assert.match(SOURCE, /formatSessionTime\(resource\.lastModified\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-resource-description'/)
  assert.match(cssRule('.dsh-agchat-resource-description'), /font-size:11px/)
  assert.doesNotMatch(SOURCE, /fetch\(resource\.uri/)
  assert.doesNotMatch(SOURCE, /readFile\(resource\.uri/)
})

test('copy buttons show transient visual confirmation, header session popover aligns right, and menu supports Home/End', () => {
  assert.match(SOURCE, /'data-copied': state === 'copied' \? 'true' : undefined/)
  assert.match(SOURCE, /state === 'copied' \? h\(CheckIcon, \{ size: 14 \}\) : h\(CopyIcon, \{ size: 16 \}\)/)
  assert.match(cssRule('.dsh-agchat-copy[data-copied="true"]'), /color: var\(--dsw-alias-state-success-primary\)/)
  assert.match(cssRule('.dsh-agchat-md-copy[data-copied="true"]'), /color: var\(--dsw-alias-state-success-primary\)/)

  assert.match(cssRule('.dsh-agchat-session-popover'), /left:auto; right:0;/)
  assert.match(cssRule(".dsh-agchat-session-popover:not([data-anchor='composer'])"), /transform-origin: top right;/)
  assert.match(cssRule(".dsh-agchat[data-surface='right'] .dsh-agchat-session-popover"), /inset:calc\(100% \+ 6px\) 0 auto auto;/)

  assert.match(SOURCE, /event\.key === 'Home' \|\| event\.key === 'End'/)
  assert.match(SOURCE, /initialLoading\s*\n\s*\? h\('div', \{ className: 'dsh-agchat-empty' \}/)
})

test('suspended sessions show clear statusbar, header, transcript, diagnostics and composer cues', () => {
  for (const key of ['status.suspended', 'action.resume', 'idle.sendDraft', 'session.startFresh', 'session.suspendedTitle', 'session.suspendedNamed', 'notice.idleSuspended']) {
    assert.ok(typeof en[key] === 'string' && en[key].trim() !== '', `missing EN key ${key}`)
    assert.ok(typeof zh[key] === 'string' && zh[key].trim() !== '', `missing ZH key ${key}`)
  }

  // Guard against TDZ crashes during suspended renders.
  const chatStart = SOURCE.indexOf('function ChatPage(props) {')
  const chatBody = SOURCE.slice(chatStart)
  const idleInit = chatBody.indexOf('const idleResumable = ')
  assert.ok(idleInit > 0)
  for (const marker of [
    'const liveAdditionalCount = ',
    'const titleChip = ',
    'const statusLabel = ',
    'const statusState = ',
    'const composerHint = ',
    'const lockedPath = ',
    'const statusTextVisible = ',
  ]) {
    const pos = chatBody.indexOf(marker)
    assert.ok(pos > idleInit, `${marker} must follow idleResumable initialization`)
  }

  assert.match(SOURCE, /statusTextVisible = .*statusState === 'suspended'/)
  assert.match(cssRule('.dsh-agchat-status[data-state="suspended"]'), /--dsw-alias-state-warn-primary/)
  assert.match(cssRule('.dsh-agchat-card[data-suspended="true"]'), /--dsw-alias-state-warn-primary/)
  assert.match(cssRule('.dsh-agchat-card > .dsh-agchat-start'), /border-bottom:1px solid var\(--dsw-alias-border-l2\)/)
  assert.match(cssRule('.dsh-agchat-start > .dsh-agchat-button'), /border-radius:8px/)
  assert.match(cssRule('.dsh-agchat-resume-card[data-suspended="true"] .dsh-agchat-resume-project svg'), /--dsw-alias-state-warn-primary/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-resume-mark|'Ⅱ'/)
  assert.match(SOURCE, /'data-suspended': idleResumable \? 'true' : undefined/)
  assert.match(SOURCE, /suspendedNotice === true && entry\.text === 'disconnected' \? 'idleSuspended' : entry\.text/)
  assert.match(SOURCE, /suspendedNotice: idleResumable && entryIndex === lastEntryIndex/)
  assert.match(SOURCE, /const suspendedDiag = view\.session\.phase === 'idle' && idleSession !== null \? idleSession : null/)
})

test('More menu offers a read-only Antigravity CLI commands reference dialog ordered from launch with tabs, filtering and copy', () => {
  for (const key of [
    'cliRef.action', 'cliRef.title', 'cliRef.note', 'cliRef.searchPlaceholder',
    'cliRef.searchLabel', 'cliRef.filterAll', 'cliRef.empty', 'cliRef.copy', 'cliRef.openTerminal', 'cliRef.close',
    'cliRef.group.launch', 'cliRef.group.resume', 'cliRef.group.conversations',
    'cliRef.group.headless', 'cliRef.group.auth', 'cliRef.group.extensions', 'cliRef.group.maintenance',
    'cliRef.cmd.start', 'cliRef.cmd.promptInteractive', 'cliRef.cmd.addDir', 'cliRef.cmd.mode',
    'cliRef.cmd.sandbox', 'cliRef.cmd.noServer', 'cliRef.cmd.settings',
    'cliRef.cmd.continue', 'cliRef.cmd.resumeId', 'cliRef.cmd.agentview', 'cliRef.cmd.hub',
    'cliRef.cmd.convList', 'cliRef.cmd.convListOld', 'cliRef.cmd.convCleanDry',
    'cliRef.cmd.convCleanKeep', 'cliRef.cmd.convCleanSize', 'cliRef.cmd.convCleanHidden', 'cliRef.cmd.convCompact',
    'cliRef.cmd.print', 'cliRef.cmd.printJson', 'cliRef.cmd.printStream',
    'cliRef.cmd.login', 'cliRef.cmd.loginNoBrowser', 'cliRef.cmd.loginStatus',
    'cliRef.cmd.usage', 'cliRef.cmd.usageJson',
    'cliRef.cmd.mcpList', 'cliRef.cmd.mcpAdd', 'cliRef.cmd.pluginList',
    'cliRef.cmd.pluginValidate', 'cliRef.cmd.serverStatus', 'cliRef.cmd.acpWorkers',
    'cliRef.cmd.version', 'cliRef.cmd.changelog', 'cliRef.cmd.update', 'cliRef.cmd.install', 'cliRef.cmd.help',
  ]) {
    assert.ok(typeof en[key] === 'string' && en[key].trim() !== '', `missing EN key ${key}`)
    assert.ok(typeof zh[key] === 'string' && zh[key].trim() !== '', `missing ZH key ${key}`)
  }

  const moreBlock = SOURCE.slice(SOURCE.indexOf('const moreItems ='), SOURCE.indexOf('const renderConfigPicker ='))
  assert.match(moreBlock, /key: 'cli-ref'[\s\S]*icon: BookIcon[\s\S]*label: t\('cliRef\.action'\)[\s\S]*setCliRefOpen\(true\)/)

  const groupsStart = SOURCE.indexOf('const CLI_COMMAND_GROUPS =')
  const groupsEnd = SOURCE.indexOf('\n    ])', groupsStart)
  assert.ok(groupsStart >= 0 && groupsEnd > groupsStart, 'CLI_COMMAND_GROUPS definition must be present')
  const groupsBlock = SOURCE.slice(groupsStart, groupsEnd)
  const groupOrder = [...groupsBlock.matchAll(/key: '([a-z]+)',\s*\n\s*titleKey: 'cliRef\.group\.\1'/g)].map(match => match[1])
  assert.deepEqual(groupOrder, ['launch', 'resume', 'conversations', 'headless', 'auth', 'extensions', 'maintenance'])

  for (const command of [
    'agy',
    'agy -i "<prompt>"',
    'agy --add-dir <path>',
    'agy --mode accept-edits',
    'agy --sandbox',
    'agy -c',
    'agy -r <id>',
    'agy agentview',
    'agy conversations list',
    'agy conversations clean --dry-run --older-than 30d',
    'agy conversations clean --hidden --dry-run',
    'agy conversations compact',
    'agy -p "<prompt>" --output-format json',
    'agy login --no-browser',
    'agy usage',
    'agy mcp list',
    'agy plugin list',
    'agy server status',
    'agy acp --process-per-session',
    'agy changelog',
    'agy --help',
  ]) {
    assert.ok(SOURCE.includes(`command: '${command}'`), `CLI reference must include ${command}`)
  }

  assert.match(SOURCE, /className: 'dsh-agchat-cli-ref'[\s\S]*role: 'dialog'[\s\S]*'aria-labelledby': CLI_REF_TITLE_ID/)
  assert.match(SOURCE, /className: 'dsh-agchat-cli-ref-search'/)
  assert.match(SOURCE, /className: 'dsh-agchat-cli-ref-tabs'/)
  assert.match(SOURCE, /h\(CopyButton, \{ text: item\.command, t, label: t\('cliRef\.copy'\) \}\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-cli-ref-terminal'[\s\S]*openTerminal\(\)/)
  assert.match(cssRule('.dsh-agchat-cli-ref'), /background: var\(--dsw-alias-bg-mask-3\)/)
  assert.match(cssRule('.dsh-agchat-cli-ref-card'), /background: var\(--dsw-specific-menu\)/)
  assert.match(cssRule('.dsh-agchat-cli-ref-tab'), /border-radius:999px; corner-shape:round;/)
  assert.match(cssRule('.dsh-agchat-cli-ref-group-count'), /border-radius:999px; corner-shape:round;/)
  assert.match(cssRule('body[data-ds-dark-theme] .dsh-agchat-cli-ref-card'), /--dsw-elevation-stroke-color: var\(--dsw-alias-border-l3\)/)
  assert.match(cssRule(".dsh-agchat[data-surface='right'] .dsh-agchat-cli-ref"), /position:absolute; padding:8px;/)
})
