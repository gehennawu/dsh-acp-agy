import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Contract checks for the bundle configuration page contributed to
 * `plugins.bundle.config`.
 *
 * The client is one classic browser script, so the settings form cannot be
 * mounted without a DOM. These checks pin the parts that must not regress:
 * the keyed slot declaration, both dictionaries, the three Host routes and
 * their payloads, the platform gate, the explicit save path and the theme
 * tokens. Rendering itself stays with the real page and is verified there.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const STYLE_MARKER = 'const SETTINGS_STYLE = `'
const STYLE_START = SOURCE.indexOf(STYLE_MARKER)
const STYLE_END = SOURCE.indexOf('\n`', STYLE_START)
assert.ok(STYLE_START >= 0 && STYLE_END > STYLE_START, 'client.js must carry one scoped STYLE block')
const CSS = SOURCE.slice(STYLE_START + STYLE_MARKER.length, STYLE_END)

/**
 * Read one source region between two markers.
 * @param {string} start - first marker.
 * @param {string} end - first marker after the region.
 * @returns {string} source text.
 */
function region(start, end) {
  const from = SOURCE.indexOf(start)
  const to = SOURCE.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `missing source region ${start} … ${end}`)
  return SOURCE.slice(from, to)
}

/**
 * Read one CSS rule from the scoped stylesheet.
 * @param {string} selector - exact selector before ` {`.
 * @returns {string} the matched rule.
 */
function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped} \\{[^}]*\\}`).exec(CSS)
  assert.ok(match !== null, `missing CSS rule ${selector}`)
  return match[0]
}

/**
 * Register the browser bundle against a stub loader and mount its client half
 * on a stub Cordis context. The context deliberately offers no plugin manager
 * and no `pluginNavigation`, proving both are optional.
 * @returns {Promise<{plugin: object, dictionaries: Record<string, object>, slots: Array<{slot: object, component: Function}>}>} captured registrations.
 */
async function loadClient() {
  let definition = null
  const previousWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: { load(value) { definition = value } },
    matchMedia: () => ({ matches: false }),
  }
  try {
    await import(new URL('../client.js', import.meta.url).href)
    if (definition === null) throw new Error('client.js did not register a module')
    const plugin = definition.factory(id => {
      if (id === 'react') {
        return {
          createElement(type, props) { return { type, props } },
          useEffect() {},
          useId() { return 'settings-form' },
          useLayoutEffect() {},
          useMemo() {},
          useRef(value) { return { current: value } },
          useState(initial) { return [initial, () => {}] },
        }
      }
      throw new Error(`unexpected client dependency ${id}`)
    })
    const dictionaries = {}
    const slots = []
    const tabTypes = []
    const ctx = {
      get() { return undefined },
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
    return { plugin, dictionaries, slots }
  } finally {
    globalThis.window = previousWindow
  }
}

const loaded = await loadClient()
const en = loaded.dictionaries.antigravityChat.en
const zh = loaded.dictionaries.antigravityChat.zh
const page = region('function SettingsPage(', 'function RightChatTab(')

test('the keyed bundle-config slot is declared for this package only', () => {
  const entry = loaded.slots.find(slot => slot.slot?.name === 'plugins.bundle.config')
  assert.ok(entry, 'plugins.bundle.config must be injected')
  assert.equal(entry.slot.key, 'dsh-acp-agy')
  assert.equal(entry.slot.locale, 'antigravityChat')
  assert.equal(typeof entry.component, 'function')
  // A bundle configuration renders only the page form; the summary view is
  // the owner's one-liner for official items and must stay empty here.
  assert.equal(entry.component({ view: 'summary', t: key => key }), null)
})

test('both dictionaries carry every settings key and the range copy', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'EN and ZH settings keys must stay equal')
  for (const key of [
    'settings.title', 'settings.openFromChat', 'settings.readOnly',
    'settings.modal.close', 'settings.modal.discardTitle', 'settings.modal.discardConfirm',
    'settings.modal.keepEditing', 'settings.modal.savingWait',
    'settings.realUnavailable', 'settings.command', 'settings.discover',
    'settings.candidateNoneSearch', 'settings.candidateNoneAt', 'settings.useCandidate',
    'settings.source.configured', 'settings.source.default', 'settings.source.path',
    'settings.idleTimeout', 'settings.idleTimeoutUnit', 'settings.maxAttachment', 'settings.maxAttachmentUnit', 'settings.maxAttachmentHint',
    'settings.defaultMode', 'settings.defaultModePlaceholder', 'settings.defaultModeCustomPlaceholder',
    'settings.defaultModeHint', 'settings.defaultModeRecent', 'settings.defaultModeClear', 'settings.defaultModeClearDesc',
    'settings.autoCompact', 'settings.autoCompactPresets', 'settings.autoCompactDefault', 'settings.autoCompactPlaceholder', 'settings.autoCompactHint',
    'permission.mode.desc.default', 'permission.mode.desc.accept-edits', 'permission.mode.desc.auto', 'permission.mode.desc.plan',
    'settings.prefs.title', 'settings.prefs.note',
    'settings.prefs.sendKey', 'settings.prefs.sendKeyEnter', 'settings.prefs.sendKeyModEnter',
    'settings.prefs.sendKeyHintEnter', 'settings.prefs.sendKeyHintModEnter',
    'settings.prefs.notifyTitle', 'settings.prefs.notifyEnable',
    'settings.prefs.notifyWaiting', 'settings.prefs.notifyDone',
    'settings.prefs.notifyPermissionGranted', 'settings.prefs.notifyPermissionDefault',
    'settings.prefs.notifyPermissionDenied', 'settings.prefs.notifyPermissionUnsupported',
    'settings.prefs.attachmentsTitle', 'settings.prefs.autoCompressImage', 'settings.prefs.autoCompressImageHint',
    'settings.prefs.activityTitle', 'settings.prefs.expandThought', 'settings.prefs.expandTools', 'settings.prefs.activityHint',
    'settings.section.hostScope', 'settings.section.browserScope',
    'settings.section.updatesTitle', 'settings.section.updatesScope', 'settings.section.updatesNote',
    'cli.update.idle', 'cli.update.autoCheck', 'cli.update.autoCheckHint',
    'cli.update.confirm', 'cli.update.confirmInstall',
    'releaseNotes.open', 'releaseNotes.hide', 'releaseNotes.title.plugin', 'releaseNotes.title.cli',
    'releaseNotes.loading', 'releaseNotes.empty', 'releaseNotes.error', 'releaseNotes.hostReload', 'releaseNotes.retry',
    'releaseNotes.refresh', 'releaseNotes.close', 'releaseNotes.stale', 'releaseNotes.prerelease',
    'releaseNotes.noBody', 'releaseNotes.publishedAt',
    'settings.save', 'settings.unsaved',
    'settings.saved', 'settings.savedRefetchFailed',
    'settings.noChanges', 'settings.saveAndEnable', 'settings.reloadConfirm',
    'settings.reloadDiscard', 'settings.keepEditing',
    'settings.docsLink', 'settings.docsLinkConfirm', 'settings.docsLinkOpen', 'settings.docsLinkCancel',
    'settings.customApi.title', 'settings.customApi.enable', 'settings.customApi.sourceCli',
    'settings.customApi.sourceCustom', 'settings.customApi.protocolScope', 'settings.customApi.add',
    'settings.customApi.edit', 'settings.customApi.delete', 'settings.customApi.use',
    'settings.customApi.active', 'settings.customApi.name', 'settings.customApi.baseUrl',
    'settings.customApi.apiKey', 'settings.customApi.model', 'settings.customApi.apply', 'settings.customApi.cancel',
    'settings.error.busy', 'settings.error.session-active', 'settings.error.not-writable',
    'settings.error.platform-unsupported', 'settings.error.save-failed',
    'settings.error.cli-not-found-blank', 'settings.error.cli-not-found-at',
    'settings.error.idle-timeout-out-of-range', 'settings.error.attachment-size-out-of-range',
    'settings.error.default-mode-invalid',
    'settings.error.auto-compact-invalid',
    'settings.error.custom-api-profile-required', 'settings.error.custom-api-url-invalid',
    'settings.error.custom-api-url-insecure', 'settings.error.custom-api-key-missing',
    'settings.error.custom-api-model-invalid',
  ]) {
    assert.ok(key in en, `EN is missing ${key}`)
    assert.ok(key in zh, `ZH is missing ${key}`)
  }
  for (const catalog of [en, zh]) {
    assert.match(catalog['settings.idleTimeoutHint'], /0/)
    assert.match(catalog['settings.maxAttachmentUnit'], /MB/)
    assert.doesNotMatch(catalog['settings.customApi.namePlaceholder'], /anyrouter/i)
  }
  assert.match(en['settings.idleTimeout'], /stop.*agy CLI/i)
  assert.equal(en['settings.idleTimeoutUnit'], 'min')
  assert.equal(zh['settings.idleTimeout'], '空闲后停止 agy 进程')
  assert.equal(zh['settings.idleTimeoutUnit'], '分钟')
  assert.match(SOURCE, /'settings-session-active': 'settings\.error\.session-active'/)
})

test('the page uses the three Host settings routes and sends string commands', () => {
  assert.match(SOURCE, /fetch\(`\$\{API\}\/settings`/, 'GET settings')
  assert.match(SOURCE, /fetch\(`\$\{API\}\/settings\/discover`/, 'POST settings/discover')
  const saveFunction = region('async function saveSettings', 'function waitForRoute')
  assert.match(saveFunction, /body: JSON\.stringify\(value\)/)
  const discoverFunction = region('async function discoverSettingsCommand', 'async function saveSettings')
  assert.match(discoverFunction, /body: JSON\.stringify\(\{ command \}\)/)
  // A blank path is meaningful: discovery asks the Host to search PATH, and
  // the save route requires a string rather than null.
  assert.doesNotMatch(page, /discover-empty|discoverEmpty/, 'empty discovery is a PATH search, not an error')
  assert.match(page, /const command = draft\.command\.trim\(\)/)
  assert.match(page, /discoverSettingsCommand\(command\)/)
  assert.match(page, /const sent = \{\s*mode,\s*command,\s*\.\.\.\(preserveLegacyAnyRouter \? \{ anyRouter: true \} : \{ customApi \}\),\s*defaultMode,\s*autoCompactOverride,\s*idleTimeoutMs,\s*maxAttachmentBytes,\s*\}/)
  assert.doesNotMatch(page, /command: command === '' \? null/, 'the Host requires a string command')
})

test('saving never starts a session and never installs anything', () => {
  const save = region('const save = async () => {', 'const discover = async () => {')
  assert.doesNotMatch(page, /\/connect/, 'settings must not start a session')
  assert.doesNotMatch(save, /cli-update/, 'saving must not check for or install updates')
  assert.match(SOURCE, /https:\/\/antigravity\.google\/docs\/getting-started\/#download-and-install/)
})

test('CLI updates are click-only and require the saved path and a newer version for installation', () => {
  assert.match(page, /settings\.command\?\.startsWith\('\/'\) === true && !pathChanged/)
  assert.match(page, /h\(CliUpdateSection, \{/)
  assert.match(page, /supportedOverride: canUpdate/)
  assert.match(page, /canInstallOverride: settings\.writable \? undefined : false/)
  assert.match(SOURCE, /const canInstall = supported && \(canInstallOverride !== undefined \? canInstallOverride : canUpgrade\)/)
  assert.match(SOURCE, /if \(kind === 'install' && !canInstall\) return/)
  assert.match(SOURCE, /onClick: \(\) => \{ void runAction\('check'\) \}/)
  assert.match(SOURCE, /runCliUpdateWithPolling\(/)
  assert.match(SOURCE, /h\(CliUpdateDetails, \{/)
  assert.doesNotMatch(page, /readDiagnostics\(|setInterval\(/)
})

test('minutes and decimal MB round-trip the existing Host units', () => {
  assert.match(page, /idleTimeoutMs < 50 \|\| idleTimeoutMs > 86400000/)
  assert.match(page, /maxAttachmentBytes < 1 \|\| maxAttachmentBytes > 20971520/)
  const { settingsDraft, parseSettingsUnit, settingsDraftIsDirty } = runInNewContext(
    `${region('function settingsDraft(', 'function settingsMatchAttempt(')}\n;({ settingsDraft, parseSettingsUnit, settingsDraftIsDirty })`,
  )
  const value = { command: null, idleTimeoutMs: 1800000, maxAttachmentBytes: 262144 }
  const draft = settingsDraft(value)
  assert.equal(draft.idleMinutes, '30')
  assert.equal(draft.attachmentMB, '0.262144')
  assert.equal(settingsDraftIsDirty(value, { ...draft, idleMinutes: '30.0' }), false)
  for (const ms of [0, 50, 51, 59999, 1800000, 86400000]) {
    assert.equal(parseSettingsUnit(settingsDraft({ ...value, idleTimeoutMs: ms }).idleMinutes, 60000), ms)
  }
  for (const bytes of [1, 2, 262144, 1048576, 4194304, 20971520]) {
    assert.equal(parseSettingsUnit(settingsDraft({ ...value, maxAttachmentBytes: bytes }).attachmentMB, 1000000), bytes)
  }
  assert.equal(parseSettingsUnit('1.5', 60000), 90000)
  assert.equal(parseSettingsUnit('0.5', 1000000), 500000)
  for (const invalid of ['', ' ', '-1', 'Infinity', '0x10', '0.0000000001']) {
    assert.equal(parseSettingsUnit(invalid, 60000), null, invalid)
  }
})

test('settings offer no stand-in choice and enable native CLI on Linux, Windows and macOS', () => {
  assert.match(SOURCE, /return platform === 'linux' \|\| platform === 'win32' \|\| platform === 'darwin'/)
  assert.match(SOURCE, /const canAutoCheckCli = snapshot\?\.mode === 'real' && \(snapshot\?\.platform === 'linux' \|\| snapshot\?\.platform === 'darwin'\)/)
  assert.match(page, /const canUpdate = \(settings\?\.platform === 'linux' \|\| settings\?\.platform === 'darwin'\) && settings\.mode === 'real'/)
  assert.match(page, /const supportsReal = supportsNativeCli\(settings\.platform\)/)
  assert.match(page, /const activatesReal = supportsReal && settings\.mode !== 'real'/)
  assert.match(page, /const mode = supportsNativeCli\(settings\.platform\) \? 'real' : settings\.mode/)
  assert.match(page, /activatesReal \? 'settings.saveAndEnable' : 'settings.save'/)
  assert.doesNotMatch(page, /settings\.mode\.|radiogroup|draft\.mode|settings\.description/)
  assert.match(page, /settings\.realUnavailable/)
})

test('a save is followed by a bounded re-read and only ambiguous failures are verified', () => {
  assert.match(page, /readSettingsAfterRestart\(\)/)
  assert.match(page, /settingsMatchAttempt\(checked, sent\) && !settingsMatchAttempt\(before, sent\)/)
  assert.match(page, /const before = settings/)
  assert.match(page, /if \(!isAmbiguousSettingsFailure\(result\.error\)\)/)
  assert.match(SOURCE, /error\.code === 'settings-unreachable'/)
  assert.match(SOURCE, /error\.code === 'settings-failed'/)
  assert.match(SOURCE, /error\.code === 'reloading'/)
  assert.match(SOURCE, /HTTP \(404\|502\|503\)/)
  assert.match(page, /settings\.savedRefetchFailed/)
})

test('fields are disabled while a request runs and stale path discoveries disappear', () => {
  assert.match(page, /const fieldsDisabled = !writable \|\| busy !== null/)
  assert.match(page, /const commandDisabled = busy !== null/)
  assert.match(page, /disabled: fieldsDisabled,/)
  assert.match(page, /disabled: commandDisabled,/)
  assert.match(page, /disabled: busy !== null,\s*'aria-busy': busy === 'discover'/)
  assert.match(page, /if \(patch\.command !== undefined\) \{\s*setDiscovered\(null\)\s*setDiscoverError\(null\)/)
  assert.match(page, /settings\.readOnly/)
  assert.match(page, /disabled: busy !== null \|\| draft\.command === discovered\.path/)
  assert.match(page, /settingsSaveError\(result\.error, command\)/)
  assert.match(SOURCE, /command === ''\s*\? \{ code: 'cli-not-found-blank'/)
})

test('dirty state blocks no-op saves and guards reload with an inline confirm', () => {
  assert.match(page, /const dirty = settingsDraftIsDirty\(settings, draft\)/)
  assert.match(page, /if \(mode === settings\.mode && !settingsDraftIsDirty\(settings, pendingDraft\)\) \{\s*closeProfileEditor\(\)\s*setNotice\(\{ kind: 'no-changes' \}\)/)
  assert.match(page, /disabled: !writable \|\| busy !== null \|\| setupNeedsPath \|\| \(!dirty && !activatesReal\)/)
  assert.match(page, /if \(dirty\) setReloadConfirm\(true\)/)
  assert.match(page, /setReloadConfirm\(false\)/)
  assert.match(page, /settings\.reloadConfirm/)
  assert.match(page, /settings\.reloadDiscard/)
  assert.match(page, /settings\.keepEditing/)
})

test('profile editor saves in one step and compares the validated profile before skipping a write', () => {
  const save = page.slice(page.indexOf('const save = async'), page.indexOf('const result = await saveSettings(sent)'))
  assert.match(save, /commitProfileEditorToCustomApi[\s\S]*effectiveCustomApi = committed.value[\s\S]*customApi: effectiveCustomApi[\s\S]*settingsDraftIsDirty\(settings, pendingDraft\)/)
  assert.match(save, /const preserveLegacyAnyRouter = settings\.anyRouter === true/)
  assert.match(save, /if \(!preserveLegacyAnyRouter && effectiveCustomApi\.enabled/)
  assert.match(save, /preserveLegacyAnyRouter \? \{ anyRouter: true \} : \{ customApi \}/)
  assert.match(page, /h\(SettingsSegmented, \{\s*label: t\('settings\.customApi\.protocol'\),\s*value: editorGateway,/)
  assert.match(SOURCE, /function SettingsSegmented\([\s\S]*?'aria-pressed': value === opt\.value \? 'true' : 'false'/)
  assert.match(page, /onClick: \(\) => void save\(\),\s*\}, t\('settings.customApi.apply'\)/)
  assert.match(page, /onClick: cancelProfileEditor,\s*\}, t\('settings.customApi.cancel'\)/)
  assert.match(page, /t\(editorGateway \? 'settings\.customApi\.gatewayStorageHint' : 'settings\.customApi\.hint'\)/)
  assert.match(page, /profile\.hasApiKey\s*\?\s*t\('settings\.customApi\.keySaved'[\s\S]*:\s*t\('settings\.customApi\.keyMissing'\)/)
  assert.match(page, /const customApiDirty = settingsDraftIsDirty\(settings, \{\s*command: settings\.command \?\? '',/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-settings-check|settings\.customApi\.selectPrompt|settings\.customApi\.keyPending/)
  assert.match(SOURCE, /\(menuLevel === 'option' && activeOption\?\.kind === 'model'\)[\s\S]*snapshot\?\.customApi\?\.gateway === true && effortOption === null\s*\? t\('config.gatewayEffortUnavailable'\)/)
})

test('discovery distinguishes a blank search from a precise miss and offers the official guide', () => {
  assert.match(SOURCE, /if \(snapshot\?\.mode === 'setup'\) \{[\s\S]+?h\(SettingsPage, \{ t, onboarding: true, onSaved: resumeSync \}\)/)
  assert.match(page, /onboarding && value\.mode === 'setup' && supportsNativeCli\(value\.platform\) && value\.command === null/)
  assert.match(page, /await discoverSettingsCommand\(''\)/)
  assert.match(page, /const setupNeedsPath = settings\.mode === 'setup' && \(!supportsReal \|\| draft\.command\.trim\(\) === ''\)/)
  assert.match(page, /settingsCandidate\(command, result\.value\)/)
  assert.match(page, /discovered\.query === ''/)
  assert.match(page, /settings\.candidateNoneSearch/)
  assert.match(page, /settings\.candidateNoneAt', \{ path: discovered\.query \}\)/)
  assert.match(page, /settingsSourceText\(t, discovered\.source\)/)
  assert.match(page, /settings\.docsLink/)
  assert.match(page, /settingsSourceText/)
})

test('the chat More menu opens the viewport-centered settings modal directly without host navigation', () => {
  assert.doesNotMatch(SOURCE, /openBundle\(SETTINGS_KEY\)/)
  assert.doesNotMatch(SOURCE, /canOpenPluginSettings/)
  assert.match(SOURCE, /key: 'plugin-settings'[\s\S]*label: t\('settings\.openFromChat'\)[\s\S]*setSettingsModalOpen\(true\)/)
  assert.match(SOURCE, /createPortal\(node, document\.body\)/)
  assert.match(SOURCE, /settingsModalOpen && visible[\s\S]*renderTopModal\(h\('div', \{[\s\S]*className: 'dsh-agchat-settings-modal'[\s\S]*role: 'dialog'[\s\S]*'aria-modal': 'true'[\s\S]*'aria-labelledby': SETTINGS_MODAL_TITLE_ID/)
  assert.match(SOURCE, /className: 'dsh-agchat-settings-modal-body'[\s\S]*h\(SettingsPage, \{[\s\S]*onSaved: resumeSync,[\s\S]*onStateChange: handleSettingsModalState/)
  assert.match(SOURCE, /if \(settingsModalState\.saving\) \{[\s\S]*setSettingsSavingHint\(true\)/)
  assert.match(SOURCE, /if \(settingsModalState\.dirty\) \{[\s\S]*setSettingsDiscardConfirm\(true\)/)
  assert.match(cssRule('.dsh-agchat-settings-modal'), /position:fixed; inset:0;/)
  assert.match(cssRule('.dsh-agchat-settings-modal-card'), /50vw/)
  assert.match(cssRule('body[data-ds-dark-theme] .dsh-agchat-settings-modal-card'), /--dsw-elevation-stroke-color:var\(--dsw-alias-border-l3\)/)
  assert.match(page, /className: 'dsh-agchat-settings-link'[\s\S]*setDocsLinkConfirm/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-settings-link-tip/)
  assert.match(page, /docsLinkConfirm[\s\S]*className: 'dsh-agchat-settings-confirm'[\s\S]*href: AGY_DOCS_URL[\s\S]*settings\.docsLinkOpen[\s\S]*settings\.docsLinkCancel/)
})

test('settings surfaces use theme tokens and never hardcoded colors', () => {
  for (const selector of [
    '.dsh-agchat-settings',
    '.dsh-agchat-settings-input',
    '.dsh-agchat-settings-unit-input',
    '.dsh-agchat-settings-button',
    '.dsh-agchat-settings-error',
    '.dsh-agchat-settings-note',
    '.dsh-agchat-settings-inset',
    '.dsh-agchat-settings-api-item',
    '.dsh-agchat-settings-api-editor',
    '.dsh-agchat-settings-segmented',
    '.dsh-agchat-settings-segment',
    '.dsh-agchat-settings-chip',
    '.dsh-agchat-settings-sec-meta',
    '.dsh-agchat-settings-modal',
    '.dsh-agchat-settings-modal-card',
    '.dsh-agchat-settings-modal-head',
    '.dsh-agchat-settings-modal-close',
    '.dsh-agchat-settings-modal-banner',
    '.dsh-agchat-settings-link-url',
  ]) {
    const rule = cssRule(selector)
    assert.match(rule, /var\(--dsw-alias-|var\(--ds-font-family-code/, `${selector} must use theme tokens`)
  }
  assert.match(cssRule('.dsh-agchat-settings-chip'), /corner-shape:round/)
  assert.match(SOURCE, /\.dsh-agchat-switch \{[^}]*border-radius:999px; corner-shape:round;[^}]*var\(--dsw-alias-/)
  assert.match(SOURCE, /\.dsh-agchat-switch-thumb \{[^}]*border-radius:50%; corner-shape:round;[^}]*var\(--dsw-alias-/)
  const settingsCss = CSS
  assert.doesNotMatch(settingsCss, /#[0-9a-fA-F]{3,8}\b/, 'no hardcoded hex colors')
  assert.doesNotMatch(settingsCss, /\brgba?\s*\(|\bhsla?\s*\(/, 'no hardcoded rgb/hsl colors')
})

test('the settings slot owns its stylesheet and groups controls without mounting chat', () => {
  const panel = region('function SettingsPanel(', 'function SettingsPage(')
  assert.match(panel, /h\('style', \{ 'data-dsh-plugin': 'antigravity-settings' \}, SETTINGS_STYLE\)/)
  assert.doesNotMatch(page, /className: 'dsh-agchat-button'/)
  assert.match(page, /h\('footer', \{ className: 'dsh-agchat-settings-footer'/)
  assert.match(CSS, /\.dsh-agchat-settings-button:focus-visible/)
  assert.match(cssRule('.dsh-agchat-settings-input'), /flex:\s*none/)
  assert.match(cssRule('.dsh-agchat-settings-row > .dsh-agchat-settings-input'), /flex:\s*1 1 220px/)
  assert.match(page, /className: 'dsh-agchat-settings-stack'/)
  assert.match(page, /className: 'dsh-agchat-settings-section'/)
  assert.match(page, /className: 'dsh-agchat-settings-line'/)
  assert.match(page, /className: 'dsh-agchat-settings-unit-input'/)
  assert.match(page, /h\(SettingsSwitch,/)
  assert.match(page, /h\(SettingsSegmented,/)
  assert.doesNotMatch(page, /dsh-agchat-settings-subgrid|dsh-agchat-settings-subcard/)
})

test('defaultMode draft tracking and match verification stay accurate without hardcoded choices', () => {
  const start = SOURCE.indexOf('    const MAX_CUSTOM_API_PROFILES =')
  const end = SOURCE.indexOf('    function PluginUpdateSection(')
  const helpers = runInNewContext(
    `${SOURCE.slice(start, end)}
;({ normalizeSettingsView, settingsDraft, settingsDraftIsDirty, settingsMatchAttempt })`,
  )
  const base = helpers.normalizeSettingsView({
    mode: 'real', command: '/opt/agy', defaultMode: 'accept-edits',
    idleTimeoutMs: 1800000, maxAttachmentBytes: 262144, platform: 'linux', writable: true,
  })
  assert.equal(base.defaultMode, 'accept-edits')
  const draft = helpers.settingsDraft(base)
  assert.equal(draft.defaultMode, 'accept-edits')
  assert.equal(helpers.settingsDraftIsDirty(base, draft), false)
  assert.equal(helpers.settingsDraftIsDirty(base, { ...draft, defaultMode: '  accept-edits  ' }), false)
  assert.equal(helpers.settingsDraftIsDirty(base, { ...draft, defaultMode: 'plan' }), true)
  assert.equal(helpers.settingsDraftIsDirty(base, { ...draft, defaultMode: '' }), true)

  const sent = { mode: 'real', command: '/opt/agy', defaultMode: 'plan', idleTimeoutMs: 1800000, maxAttachmentBytes: 262144 }
  assert.equal(helpers.settingsMatchAttempt({ ...base, defaultMode: 'plan' }, sent), true)
  assert.equal(helpers.settingsMatchAttempt(base, sent), false)
  assert.equal(helpers.settingsMatchAttempt({ ...base, defaultMode: null }, { ...sent, defaultMode: null }), true)
  // Default permission suggestions come only from observed browser sessions, never hardcoded mode enums in SettingsPage.
  assert.match(page, /const recentModes = clientPrefs\.recentModes/)
  assert.doesNotMatch(page, /'accept-edits'|'bypassPermissions'/)
})

test('autoCompactOverride validation, draft tracking and match verification stay accurate', () => {
  const start = SOURCE.indexOf('    const MAX_CUSTOM_API_PROFILES =')
  const end = SOURCE.indexOf('    function PluginUpdateSection(')
  const helpers = runInNewContext(
    `${SOURCE.slice(start, end)}
;({ normalizeAutoCompactInput, normalizeSettingsView, settingsDraft, settingsDraftIsDirty, settingsMatchAttempt })`,
  )
  assert.equal(helpers.normalizeAutoCompactInput('512k'), '512K')
  assert.equal(helpers.normalizeAutoCompactInput('0.5m'), '0.5M')
  assert.equal(helpers.normalizeAutoCompactInput('75%'), '75%')
  assert.equal(helpers.normalizeAutoCompactInput('512000'), '512000')
  for (const invalid of ['', 'auto', '0', '0%', '101%', '5.3', '512Kx']) {
    assert.equal(helpers.normalizeAutoCompactInput(invalid), null, invalid)
  }
  const base = helpers.normalizeSettingsView({
    mode: 'real', command: '/opt/agy', autoCompactOverride: '512K',
    idleTimeoutMs: 1800000, maxAttachmentBytes: 262144, platform: 'linux', writable: true,
  })
  assert.equal(base.autoCompactOverride, '512K')
  const draft = helpers.settingsDraft(base)
  assert.equal(draft.autoCompactOverride, '512K')
  assert.equal(helpers.settingsDraftIsDirty(base, draft), false)
  assert.equal(helpers.settingsDraftIsDirty(base, { ...draft, autoCompactOverride: ' 512k ' }), false)
  assert.equal(helpers.settingsDraftIsDirty(base, { ...draft, autoCompactOverride: '700K' }), true)
  assert.equal(helpers.settingsDraftIsDirty(base, { ...draft, autoCompactOverride: '' }), true)

  const sent = { mode: 'real', command: '/opt/agy', autoCompactOverride: '700K', idleTimeoutMs: 1800000, maxAttachmentBytes: 262144 }
  assert.equal(helpers.settingsMatchAttempt({ ...base, autoCompactOverride: '700K' }, sent), true)
  assert.equal(helpers.settingsMatchAttempt(base, sent), false)
  assert.equal(helpers.settingsMatchAttempt({ ...base, autoCompactOverride: null }, { ...sent, autoCompactOverride: null }), true)
})

test('browser chat preferences round-trip, filter notifications, gate send shortcuts, compression and activity expansion', () => {
  const notifyCode = region('// #region browser-notify', '// #endregion browser-notify')
  const prefsCode = region('// #region client-preferences', '// #endregion client-preferences')
  const ctx = runInNewContext(
    `${notifyCode}\n${prefsCode}\n;({
      readNotifyPreference, writeNotifyPreference, readNotifyChannels, writeNotifyChannels,
      shouldEmitNotificationEvent, nextNotificationEvent,
      readSendKeyPreference, writeSendKeyPreference, shouldSendOnKeyDown,
      readAutoCompressImagePreference, writeAutoCompressImagePreference,
      readActivityExpandPreference, writeActivityExpandPreference, shouldAutoExpandActivity,
      readRecentModes, recordRecentModes, createClientPreferencesStore,
    })`,
  )
  const map = new Map()
  const storage = {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  }

  // Notification channels default to both enabled and selectively filter events by kind.
  assert.deepEqual({ ...ctx.readNotifyChannels(storage) }, { waiting: true, done: true })
  ctx.writeNotifyChannels(storage, { waiting: true, done: false })
  assert.deepEqual({ ...ctx.readNotifyChannels(storage) }, { waiting: true, done: false })
  assert.equal(ctx.shouldEmitNotificationEvent(true, { waiting: true, done: false }, { kind: 'waiting' }), true)
  assert.equal(ctx.shouldEmitNotificationEvent(true, { waiting: true, done: false }, { kind: 'done' }), false)
  assert.equal(ctx.shouldEmitNotificationEvent(false, { waiting: true, done: true }, { kind: 'waiting' }), false)

  const t = key => key
  const permStep = ctx.nextNotificationEvent(
    { working: false, permissionKey: null, elicitationKey: null, finishedEntryId: null },
    { connected: true, viewing: false, working: true, permission: { id: 'p1', toolCall: { toolCallId: 't1', title: 'Run' } }, elicitation: null, lastEntry: null, hidden: false },
    t,
  )
  assert.equal(permStep.event?.kind, 'waiting')
  const doneStep = ctx.nextNotificationEvent(
    { working: true, permissionKey: null, elicitationKey: null, finishedEntryId: null },
    { connected: true, viewing: false, working: false, permission: null, elicitation: null, lastEntry: { id: 'a1', kind: 'agent', streaming: false, stopReason: 'end_turn' }, hidden: true },
    t,
  )
  assert.equal(doneStep.event?.kind, 'done')

  // Send shortcut defaults to Enter and switches cleanly to Ctrl/Meta+Enter.
  assert.equal(ctx.readSendKeyPreference(storage), 'enter')
  assert.equal(ctx.shouldSendOnKeyDown({ key: 'Enter' }, 'enter'), true)
  assert.equal(ctx.shouldSendOnKeyDown({ key: 'Enter', shiftKey: true }, 'enter'), false)
  assert.equal(ctx.shouldSendOnKeyDown({ key: 'Enter' }, 'mod-enter'), false)
  assert.equal(ctx.shouldSendOnKeyDown({ key: 'Enter', ctrlKey: true }, 'mod-enter'), true)
  assert.equal(ctx.shouldSendOnKeyDown({ key: 'Enter', metaKey: true }, 'mod-enter'), true)
  assert.equal(ctx.shouldSendOnKeyDown({ key: 'Enter', ctrlKey: true, altKey: true }, 'mod-enter'), false)
  ctx.writeSendKeyPreference(storage, 'mod-enter')
  assert.equal(ctx.readSendKeyPreference(storage), 'mod-enter')

  // Oversized image JPEG compression defaults to true and persists off cleanly.
  assert.equal(ctx.readAutoCompressImagePreference(storage), true)
  ctx.writeAutoCompressImagePreference(storage, false)
  assert.equal(ctx.readAutoCompressImagePreference(storage), false)

  // Activity expansion defaults to both collapsed and independently controls reasoning and tools.
  assert.deepEqual({ ...ctx.readActivityExpandPreference(storage) }, { thought: false, tools: false })
  assert.equal(ctx.shouldAutoExpandActivity({ thought: 'hmm', tools: [] }, { thought: true, tools: false }), true)
  assert.equal(ctx.shouldAutoExpandActivity({ thought: '', tools: [{ toolCallId: '1' }] }, { thought: true, tools: false }), false)
  assert.equal(ctx.shouldAutoExpandActivity({ thought: '', tools: [{ toolCallId: '1' }] }, { thought: false, tools: true }), true)
  ctx.writeActivityExpandPreference(storage, { thought: true, tools: false })
  assert.deepEqual({ ...ctx.readActivityExpandPreference(storage) }, { thought: true, tools: false })

  // Recent modes sanitize invalid entries and deduplicate observed choices.
  ctx.recordRecentModes(storage, [
    { value: 'accept-edits', name: 'Accept Edits' },
    { value: 'bad\nmode', name: 'Bad' },
    { value: 'accept-edits', name: 'Duplicate' },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.readRecentModes(storage))), [{ value: 'accept-edits', name: 'Accept Edits' }])

  // Store publishes updates synchronously across subscribers.
  const store = ctx.createClientPreferencesStore(() => storage)
  let notified = 0
  const unsub = store.subscribe(() => { notified += 1 })
  store.setSendKey('enter')
  store.setAutoCompressImage(true)
  store.setActivityExpand({ tools: true })
  store.setNotifyEnabled(true)
  store.setNotifyChannels({ waiting: false })
  assert.deepEqual({ ...store.getSnapshot().notifyChannels }, { waiting: false, done: false })
  store.setNotifyChannels({ done: true })
  unsub()
  assert.equal(notified, 6)
  assert.equal(store.getSnapshot().sendKey, 'enter')
  assert.equal(store.getSnapshot().autoCompressImage, true)
  assert.deepEqual({ ...store.getSnapshot().activityExpand }, { thought: true, tools: true })
  assert.equal(store.getSnapshot().notifyEnabled, true)
  assert.deepEqual({ ...store.getSnapshot().notifyChannels }, { waiting: false, done: true })

  // Verify composer key handler honors mod-enter preference and compression gate is wired.
  const handler = SOURCE.slice(SOURCE.indexOf('const onComposerKeyDown'), SOURCE.indexOf('const onComposerChange'))
  const ime = SOURCE.slice(SOURCE.indexOf('function isComposingKey'), SOURCE.indexOf('\n    }', SOURCE.indexOf('function isComposingKey')) + 6)
  const sentCalls = []
  const runComposerKey = new Function(
    'viewing', 'historyViewBusy', 'menu', 'pending', 'text', 'attachments', 'readingFiles', 'transcript',
    'sessionMenuOpen', 'resumeBusy', 'localOpenInFlightRef', 'snapshot', 'connectedDirectory', 'selectedDirectory',
    'focusNewChatRef', 'working', 'canSend', 'sendKeyPreference', 'insertIntoComposer', 'openProjectSearch',
    'toggleSessionMenu', 'requestSessionHistory', 'send', 'queueDraft',
    `${ime}\n${handler}; return onComposerKeyDown`,
  )(
    false, false, null, false, 'hello', [], 0, [],
    false, false, {}, {}, 'here', 'here',
    {}, false, true, 'mod-enter', () => {}, () => {}, () => {}, () => {},
    () => sentCalls.push('send'), () => sentCalls.push('queue'),
  )
  runComposerKey({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(sentCalls, [])
  runComposerKey({ key: 'Enter', ctrlKey: true, preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(sentCalls, ['send'])
  assert.match(SOURCE, /rejection === 'attachment-too-large'[\s\S]*?&& autoCompressImage\)/)
})

test('CLI auto-check store and inline release notes reader work without external navigation', async () => {
  const cliStoreCode = region('// #region cli-update-store', '// #endregion cli-update-store')
  const normalizeCode = region('function normalizeCliUpdate(', 'function normalizeDiagnostics(')
  const fetchCalls = []
  let fetchPayload = null
  const ctx = runInNewContext(
    `${normalizeCode}\n${cliStoreCode}\n;({
      CLI_UPDATE_AUTO_CHECK_KEY,
      readCliUpdateAutoCheck,
      writeCliUpdateAutoCheck,
      readCliUpdateView,
      normalizeReleaseNotes,
      readReleaseNotes,
      createCliUpdateStore,
    })`,
    {
      API: '/dsh-antigravity-chat',
      PLUGIN_UPDATE_AUTO_CHECK_INTERVAL_MS: 6 * 60 * 60 * 1000,
      resolvePluginUpdateStorage: () => null,
      epochMs: value => (typeof value === 'number' && Number.isFinite(value) ? value : (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null)),
      fetch: async (url, init) => {
        fetchCalls.push({ url, init })
        return { ok: true, status: 200, json: async () => fetchPayload }
      },
    },
  )

  const map = new Map()
  const storage = {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  }

  assert.equal(ctx.readCliUpdateAutoCheck(storage), false)
  let checkRuns = 0
  const store = ctx.createCliUpdateStore({
    storage,
    read: async () => ({
      ok: true,
      value: { supported: true, installedVersion: '1.6.1', latestVersion: null, updateAvailable: null, logs: [], stage: null },
    }),
  })
  assert.equal(await store.maybeAutoCheck(async () => { checkRuns += 1 }, true), false)
  store.setAutoCheck(true)
  assert.equal(storage.getItem(ctx.CLI_UPDATE_AUTO_CHECK_KEY), '1')
  assert.equal(await store.maybeAutoCheck(async () => { checkRuns += 1 }, false), false)
  assert.equal(await store.maybeAutoCheck(async () => { checkRuns += 1 }, true), true)
  assert.equal(checkRuns, 1)
  assert.equal(await store.maybeAutoCheck(async () => { checkRuns += 1 }, true), false)

  fetchPayload = {
    ok: true,
    value: {
      target: 'cli',
      fetchedAt: 1700000000000,
      stale: false,
      entries: [{ tag: 'v1.6.4', name: '1.6.4', publishedAt: '2026-12-20T00:00:00Z', prerelease: false, body: '## Notes\n- Fix' }],
    },
  }
  const notes = await ctx.readReleaseNotes('cli', { refresh: true })
  assert.equal(notes.ok, true)
  assert.equal(notes.value.entries[0].tag, 'v1.6.4')
  assert.equal(fetchCalls.at(-1).url, '/dsh-antigravity-chat/release-notes?target=cli&refresh=1')

  const invalid = await ctx.readReleaseNotes('other')
  assert.equal(invalid.ok, false)

  // Both PluginUpdateSection and CliUpdateSection render inline ReleaseNotesPanel instead of external release links.
  const pluginSection = region('function PluginUpdateSection(', 'function SettingsPanel(')
  const cliSection = region('function CliUpdateSection(', 'function SettingsPage(')
  assert.match(pluginSection, /h\(ReleaseNotesPanel, \{\s*target: 'plugin'/)
  assert.doesNotMatch(pluginSection, /target: '_blank'/)
  assert.match(cliSection, /h\(ReleaseNotesPanel, \{\s*target: 'cli'/)
  assert.doesNotMatch(cliSection, /target: '_blank'/)
  assert.match(cliSection, /cliUpdateStore\.setAutoCheck/)
  assert.match(page, /h\(CliUpdateSection, \{[\s\S]*variant: 'settings'/)
  assert.match(page, /h\(PluginUpdateSection, \{[\s\S]*variant: 'settings'/)
})
