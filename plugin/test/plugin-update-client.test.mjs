import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Offline contract tests for the ACP plugin's own update UI. The shared store
 * region is evaluated without a DOM, while the source checks pin both entry
 * points, the closed-popup red dot, consent flow and shared stylesheet.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const REGION_START = SOURCE.indexOf('// #region plugin-update')
const REGION_END = SOURCE.indexOf('// #endregion plugin-update')
assert.ok(REGION_START >= 0 && REGION_END > REGION_START, 'client.js must expose the plugin-update region')
const REGION = SOURCE.slice(REGION_START, REGION_END)

const fetchCalls = []
let fetchBody = null
const api = runInNewContext(
  `${REGION}\n;({
    normalizePluginUpdate,
    initialPluginUpdateView,
    pluginUpdateHasAvailable,
    pluginUpdateCanInstall,
    pluginUpdateStatusKey,
    pluginUpdateStatusTone,
    pluginUpdateHintKey,
    createPluginUpdateStore,
    readPluginUpdateView,
    readPluginUpdateAutoCheck,
    writePluginUpdateAutoCheck,
    PLUGIN_UPDATE_AUTO_CHECK_KEY,
    PLUGIN_UPDATE_RELEASES_URL,
    pluginUpdateStore,
  })`,
  {
    API: '/dsh-antigravity-chat',
    fetch: async (url, init) => {
      fetchCalls.push({ url, init })
      return { ok: true, status: 200, json: async () => fetchBody }
    },
    postActionRoot: async () => ({ ok: false, error: { code: 'unused', message: '' } }),
  },
)

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem(key) { return data.has(key) ? data.get(key) : null },
    setItem(key, value) { data.set(key, String(value)) },
    removeItem(key) { data.delete(key) },
  }
}

const value = (patch = {}) => ({
  currentVersion: '0.3.0',
  latestVersion: '0.3.0',
  status: 'current',
  checkedAt: 1700000000000,
  ...patch,
})

test('normalization accepts every Host status and drops malformed values', () => {
  for (const status of [
    'idle', 'current', 'available', 'manual', 'incompatible', 'applied',
    'restart-required', 'failed', 'restored', 'busy', 'unavailable',
    'checking-failed', 'stale',
  ]) {
    assert.equal(api.normalizePluginUpdate(value({ status })).status, status)
  }
  assert.equal(api.normalizePluginUpdate({ status: 'checking' }), null)
  assert.equal(api.normalizePluginUpdate(null), null)
  assert.equal(api.normalizePluginUpdate([]), null)
  assert.equal(JSON.stringify(api.initialPluginUpdateView()), JSON.stringify({
    currentVersion: null, latestVersion: null, status: 'idle', checkedAt: null,
  }))
  assert.equal(JSON.stringify(api.normalizePluginUpdate({
    currentVersion: ' 0.3.0 ', latestVersion: '', status: 'current', checkedAt: -1,
  })), JSON.stringify({
    currentVersion: '0.3.0', latestVersion: null, status: 'current', checkedAt: null,
  }))
})

test('GET /plugin-update returns the initial value and shared store notifies subscribers', async () => {
  fetchBody = {
    ok: true,
    value: value({ currentVersion: '0.3.0', latestVersion: '0.4.0', status: 'available', checkedAt: 42 }),
  }
  const read = await api.readPluginUpdateView()
  assert.equal(read.ok, true)
  assert.equal(read.value.status, 'available')
  assert.equal(fetchCalls.at(-1).url, '/dsh-antigravity-chat/plugin-update')
  assert.equal(fetchCalls.at(-1).init.method, 'GET')

  let reads = 0
  const store = api.createPluginUpdateStore({
    storage: memoryStorage(),
    read: async () => {
      reads += 1
      return { ok: true, value: value() }
    },
    postAction: async () => ({ ok: false, error: { code: 'unused', message: '' } }),
  })
  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications += 1 })
  assert.equal(store.getSnapshot().status, 'idle')
  const loaded = await store.ensureLoaded()
  assert.equal(reads, 1)
  assert.equal(loaded.status, 'current')
  assert.equal(notifications, 1)
  assert.equal(await store.ensureLoaded(), loaded)
  assert.equal(reads, 1)
  unsubscribe()
})

test('check and install use postAction routes and serialize one request at a time', async () => {
  const calls = []
  let resolveCheck
  let resolveInstall
  const store = api.createPluginUpdateStore({
    storage: memoryStorage(),
    read: async () => ({ ok: true, value: value() }),
    postAction: async () => ({ ok: false, error: { code: 'unused', message: '' } }),
  })
  const checking = store.run('check', (path, body) => {
    calls.push({ path, body })
    return new Promise(resolve => { resolveCheck = resolve })
  })
  assert.equal(store.getSnapshot().pending, 'check')
  const duplicate = await store.run('check', () => { throw new Error('must not send') })
  assert.equal(duplicate.result.ok, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/plugin-update/check')
  assert.equal(JSON.stringify(calls[0].body), '{}')
  resolveCheck({ ok: true, value: value({ latestVersion: '0.4.0', status: 'available' }) })
  const checked = await checking
  assert.equal(checked.pending, null)
  assert.equal(checked.status, 'available')
  assert.equal(api.pluginUpdateCanInstall(checked), true)

  const missingVersion = await store.run('install', async () => { throw new Error('must not send') }, '')
  assert.equal(missingVersion.result.ok, false)

  const installing = store.run('install', (path, body) => {
    calls.push({ path, body })
    return new Promise(resolve => { resolveInstall = resolve })
  }, '0.4.0')
  assert.equal(store.getSnapshot().pending, 'install')
  assert.equal(calls.at(-1).path, '/plugin-update/install')
  assert.equal(JSON.stringify(calls.at(-1).body), JSON.stringify({ version: '0.4.0' }))
  resolveInstall({ ok: true, value: value({ currentVersion: '0.4.0', latestVersion: '0.4.0', status: 'applied' }) })
  const installed = await installing
  assert.equal(installed.status, 'applied')
  assert.equal(installed.pending, null)
  assert.equal(installed.currentVersion, '0.4.0')
})

test('an interrupted install asks for verification instead of reporting failure', async () => {
  const makeStore = read => api.createPluginUpdateStore({
    storage: memoryStorage(),
    read,
    postAction: async () => ({ ok: false, error: { code: 'unused', message: '' } }),
  })

  const rejected = makeStore(async () => ({ ok: true, value: value() }))
  const first = await rejected.run('install', async () => { throw new Error('connection lost during reload') }, '0.4.0')
  assert.equal(first.pending, null)
  assert.equal(first.status, 'stale')
  assert.equal(api.pluginUpdateHintKey(first), 'plugin.update.reloadHint')

  const dropped = makeStore(async () => ({ ok: true, value: value() }))
  const second = await dropped.run('install', async () => ({
    ok: false, error: { code: 'unreachable', message: 'HTTP 502' },
  }), '0.4.0')
  assert.equal(second.status, 'stale')
  assert.equal(second.status === 'failed', false)

  const explicitFailure = makeStore(async () => ({ ok: true, value: value() }))
  const failed = await explicitFailure.run('install', async () => ({
    ok: true, value: value({ status: 'failed' }),
  }), '0.4.0')
  assert.equal(failed.status, 'failed')
  assert.equal(api.pluginUpdateHintKey(failed), 'plugin.update.failedHint')

  const restored = makeStore(async () => ({ ok: true, value: value() }))
  const restoredView = await restored.run('install', async () => ({
    ok: true, value: value({ status: 'restored' }),
  }), '0.4.0')
  assert.equal(api.pluginUpdateStatusTone(restoredView), 'warn')
  assert.equal(api.pluginUpdateHintKey(restoredView), 'plugin.update.restoredHint')

  const incompatible = api.normalizePluginUpdate(value({ latestVersion: '0.5.0', status: 'incompatible' }))
  assert.equal(api.pluginUpdateHasAvailable(incompatible), true)
  assert.equal(api.pluginUpdateCanInstall({ ...incompatible, pending: null }), false)
  assert.equal(api.pluginUpdateStatusTone(incompatible), 'warn')

  const manual = { ...api.normalizePluginUpdate(value({ latestVersion: '0.5.0', status: 'manual' })), pending: null }
  assert.equal(api.pluginUpdateCanInstall(manual), false)
  assert.equal(api.pluginUpdateStatusKey(manual), 'plugin.update.manual')
})

test('automatic checks are opt-in, persisted, and run without opening the popup', async () => {
  const reads = []
  const posts = []
  const storage = memoryStorage()
  const store = api.createPluginUpdateStore({
    storage,
    read: async () => {
      reads.push('read')
      return { ok: true, value: value({ status: 'idle', checkedAt: null }) }
    },
    postAction: async (path, body) => {
      posts.push({ path, body })
      return { ok: true, value: value({ status: 'current' }) }
    },
  })
  assert.equal(store.getSnapshot().autoCheck, false)
  assert.equal(await store.maybeAutoCheck(async () => { throw new Error('disabled') }), false)
  assert.equal(reads.length, 0)
  assert.equal(posts.length, 0)

  store.setAutoCheck(true)
  assert.equal(storage.getItem(api.PLUGIN_UPDATE_AUTO_CHECK_KEY), '1')
  assert.equal(await store.maybeAutoCheck(async (path, body) => {
    posts.push({ path, body })
    return { ok: true, value: value({ status: 'current' }) }
  }), true)
  assert.equal(reads.length, 1)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].path, '/plugin-update/check')
  assert.equal(JSON.stringify(posts[0].body), '{}')
  assert.equal(await store.maybeAutoCheck(async () => { throw new Error('throttled') }), false)
  assert.equal(posts.length, 1)

  store.setAutoCheck(false)
  assert.equal(storage.getItem(api.PLUGIN_UPDATE_AUTO_CHECK_KEY), '0')
  assert.equal(api.PLUGIN_UPDATE_RELEASES_URL, 'https://github.com/gehennawu/dsh-acp-agy/releases')
})

test('both entry points share unified update components, stores, and closed-popup indicator', () => {
  const settingsStart = SOURCE.indexOf('function SettingsPage(')
  const settingsEnd = SOURCE.indexOf('function RightChatTab(')
  const settings = SOURCE.slice(settingsStart, settingsEnd)
  assert.match(settings, /h\(CliUpdateSection, \{[\s\S]*variant: 'settings'/)
  assert.match(settings, /h\(PluginUpdateSection, \{[\s\S]*variant: 'settings'/)
  assert.doesNotMatch(settings, /onboarding \? null : h\('section', \{ className: 'dsh-agchat-settings-block', 'aria-label': t\('plugin\.update\.title'\)/)
  const popup = SOURCE.slice(SOURCE.indexOf('const renderUpdates ='), SOURCE.indexOf('const renderDiagnostics ='))
  assert.match(popup, /h\(CliUpdateSection, \{[\s\S]*variant: 'popup'/)
  assert.match(popup, /h\(PluginUpdateSection, \{ t, variant: 'popup', postAction \}\)/)
  assert.match(SOURCE, /renderUsage\(\), processes, renderUpdates\(view\)\)/)

  assert.match(SOURCE, /const pluginUpdateView = usePluginUpdate\(\(path, body\) => postAction\(path, body\)\)/)
  assert.match(SOURCE, /const pluginUpdateAvailable = pluginUpdateHasAvailable\(pluginUpdateView\)/)
  assert.match(SOURCE, /const cliUpdateAvailable = snapshot\?\.platform !== 'win32'[\s\S]*cliUpdateHasAvailable\(cliUpdateView\.value, diagView\?\.data\?\.cli\)/)
  assert.match(SOURCE, /const anyUpdateAvailable = pluginUpdateAvailable \|\| cliUpdateAvailable/)
  assert.match(SOURCE, /anyUpdateAvailable \? h\('span', \{ className: 'dsh-agchat-status-dot'/)
  assert.match(SOURCE, /anyUpdateAvailable\s+\? `\$\{statusLabel\} · \$\{t\('diag\.open'\)\} · \$\{t\('plugin\.update\.badge'\)\}`/)
  const hook = SOURCE.slice(SOURCE.indexOf('function usePluginUpdate('), SOURCE.indexOf('async function readDiagnostics('))
  assert.match(hook, /pluginUpdateStore\.ensureLoaded\(\)/)
  assert.match(hook, /pluginUpdateStore\.maybeAutoCheck/)
  assert.match(hook, /if \(!view\.autoCheck\) return undefined/)
})

test('confirmation is explicit, accessible, focus-safe, and shared CSS has no duplicate block', () => {
  const component = SOURCE.slice(SOURCE.indexOf('function PluginUpdateSection('), SOURCE.indexOf('function SettingsPanel('))
  assert.match(component, /return h\('section', \{/)
  assert.match(component, /'aria-expanded': confirmVisible/)
  assert.match(component, /'aria-controls': confirmId/)
  assert.match(component, /ref: installTriggerRef/)
  assert.match(component, /ref: cancelRef/)
  assert.match(component, /if \(!confirmVisible\) return[\s\S]{0,160}cancel\.focus\(\)/)
  assert.match(component, /event\.key !== 'Escape'[\s\S]{0,180}cancelConfirm\(\)/)
  assert.match(component, /onClick: cancelConfirm/)
  assert.match(component, /'data-tone': badge\.tone/)
  assert.match(component, /badge\.text/)
  assert.match(component, /'aria-label': t\('plugin\.update\.confirmInstall'\)/)
  assert.match(component, /role: 'progressbar'/)

  assert.equal((SOURCE.match(/^\.dsh-agchat-plugin-update \{/gm) ?? []).length, 1)
  assert.equal((SOURCE.match(/\$\{PLUGIN_UPDATE_STYLE\}/g) ?? []).length, 2)
  assert.match(SOURCE, /\.dsh-agchat-plugin-update\[data-variant="settings"\] \.dsh-agchat-plugin-update-btn \{ min-height:36px;/)
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.dsh-agchat-plugin-update-progress > span \{ animation:none;/)
  assert.match(SOURCE, /\.dsh-agchat-plugin-update-text\[data-tone="warn"\]/)
  assert.match(SOURCE, /\.dsh-agchat-plugin-update-badge\[data-tone="warn"\]/)

  assert.match(SOURCE, /'plugin\.update\.current': 'Up to date'/)
  assert.match(SOURCE, /'plugin\.update\.current': '已是最新版本'/)
  assert.match(SOURCE, /'plugin\.update\.manual': '发现新版本 \{version\}：当前安装方式无法由 DSH 自动升级'/)
  assert.match(SOURCE, /'plugin\.update\.busy': '请结束所有 ACP 会话，等待其他操作完成后重新检查更新'/)
  assert.match(SOURCE, /'plugin\.update\.confirm': '确认将 ACP 插件升级到 \{version\}？升级过程中 DSH 可能重载整个 profile/)
  assert.match(SOURCE, /'plugin\.update\.incompatibleBadge': '不兼容新版本'/)
  assert.match(SOURCE, /'plugin\.update\.restoredBadge': '已恢复'/)
  assert.match(SOURCE, /'plugin\.update\.stale': '无法确认插件版本，请刷新页面或到 DSH 插件管理核对'/)
})
