import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Contract checks for the runtime diagnostics panel and its pure formatters.
 *
 * The formatter region is self-contained, so it can be evaluated without a DOM
 * or a running Host; the lifecycle checks pin the single poll owned by the
 * open-state effect (no background requests while the panel is closed).
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const start = SOURCE.indexOf('// #region diagnostics-format')
const end = SOURCE.indexOf('// #endregion diagnostics-format')
assert.ok(start >= 0 && end > start, 'client.js must expose the diagnostics-format region')
const format = new Function(
  `${SOURCE.slice(start, end)}; return { DIAG_POLL_MS, formatMegabytes, formatDurationMs, formatCpuPercent, formatTokens, formatExactTokens, formatCompactDuration, formatCacheHitPercent, normalizeSessionTokenUsage, deriveTranscriptStats, formatContextUsage, formatUsageCost, formatEntryTime, toolStatusTone, contextMetrics, formatUsagePercent, usageTone, normalizeUsage, shortSessionId, dashValue, epochMs, normalizeCliUpdate, normalizeDiagnostics, compareSemverStrings }`,
)()

const usageStart = SOURCE.indexOf('// #region usage-cache')
const usageEnd = SOURCE.indexOf('// #endregion usage-cache')
assert.ok(usageStart >= 0 && usageEnd > usageStart, 'client.js must expose the usage-cache region')
const usageCache = new Function(
  'epochMs',
  `${SOURCE.slice(usageStart, usageEnd)}; return { normalizeUsage, sanitizePersistedUsage, readPersistedUsage, writePersistedUsage, quotaWindowDisplay }`,
)(format.epochMs)

test('context estimates use the same denominator in the ring and diagnostics', () => {
  const usage = { used: 80000, size: 200000, compactEstimate: 160000 }
  assert.equal(format.contextMetrics(usage).ratio, 0.5)
  assert.equal(format.formatContextUsage(usage), '80k / 160k (50%)')
  assert.equal(format.contextMetrics(usage).tooltip, '80k / 160k (50%) · ACP 200k')
  assert.equal(format.contextMetrics({ ...usage, compactEstimate: -1 }).percent, 40)
})

test('shared pool notices survive tab restore without a meter or raw text', () => {
  const data = { groups: [{ shared: true, name: 'private' }] }
  const restored = usageCache.readPersistedUsage({ getItem: () => JSON.stringify({ data, savedAt: 123 }) })
  assert.equal(restored.stale, true)
  assert.deepEqual(restored.data.groups, [{ name: '', shared: true, weekly: null, fiveHour: null }])
})

test('quota only shows the new window as unknown once its own reset time is reached', () => {
  const reset = '2026-12-07T04:30:00Z'
  const now = Date.parse(reset)
  for (const remainingPercent of [0, 100]) {
    const window = { remainingPercent, resetsAt: reset }
    assert.deepEqual(usageCache.quotaWindowDisplay(window, now - 1), { percent: remainingPercent, expired: false })
    assert.deepEqual(usageCache.quotaWindowDisplay(window, now), { percent: null, expired: true })
    assert.deepEqual(usageCache.quotaWindowDisplay(window, now + 1), { percent: null, expired: true })
  }
  assert.deepEqual(usageCache.quotaWindowDisplay({ remainingPercent: 75, resetsAt: '2026-12-08T00:00:00Z' }, now), { percent: 75, expired: false })
  assert.deepEqual(usageCache.quotaWindowDisplay({ remainingPercent: 42, resetsAt: 'unknown' }, now), { percent: 42, expired: false })
  assert.deepEqual(usageCache.quotaWindowDisplay(null, now), { percent: null, expired: false })

  const normalized = usageCache.normalizeUsage({
    groups: [{
      name: 'Gemini Models',
      weekly: { remainingPercent: null, remainingCount: 5, resetsAt: '2026-12-18T00:00:00Z' },
      fiveHour: { remainingPercent: null, unavailable: true, resetsAt: null },
    }],
    fetchedAt: '2026-12-12T00:00:00.000Z',
    stale: false,
  })
  assert.deepEqual(normalized.groups, [{
    name: 'Gemini Models',
    weekly: { remainingPercent: null, remainingCount: 5, resetsAt: '2026-12-18T00:00:00Z' },
    fiveHour: { remainingPercent: null, unavailable: true, resetsAt: null },
  }])
})

test('byte formatting is one-decimal MB and never invents a value', () => {
  assert.equal(format.formatMegabytes(0), '0.0 MB')
  assert.equal(format.formatMegabytes(1024 * 1024), '1.0 MB')
  assert.equal(format.formatMegabytes(1572864), '1.5 MB')
  assert.equal(format.formatMegabytes(10485760), '10.0 MB')
  assert.equal(format.formatMegabytes(null), '—')
  assert.equal(format.formatMegabytes(undefined), '—')
  assert.equal(format.formatMegabytes(Number.NaN), '—')
  assert.equal(format.formatMegabytes(-1), '—')
  assert.equal(format.formatMegabytes('12'), '—')
})

test('duration formatting is mm:ss', () => {
  assert.equal(format.formatDurationMs(0), '00:00')
  assert.equal(format.formatDurationMs(999), '00:00')
  assert.equal(format.formatDurationMs(1000), '00:01')
  assert.equal(format.formatDurationMs(65000), '01:05')
  assert.equal(format.formatDurationMs(3661000), '61:01')
  assert.equal(format.formatDurationMs(null), '—')
  assert.equal(format.formatDurationMs(-5), '—')
  assert.equal(format.formatDurationMs(Number.POSITIVE_INFINITY), '—')
})

test('CPU percent needs two monotonic samples and a positive interval', () => {
  assert.equal(format.formatCpuPercent(1.5, null, 2000), '—', 'no first sample')
  assert.equal(format.formatCpuPercent(null, 1, 2000), '—')
  assert.equal(format.formatCpuPercent(1, 0.5, 2000), '25.0%')
  assert.equal(format.formatCpuPercent(1, 1, 2000), '0.0%')
  assert.equal(format.formatCpuPercent(1, 1, 0), '—', 'zero wall interval')
  assert.equal(format.formatCpuPercent(0.5, 1, 2000), '—', 'restarted process')
  assert.equal(format.formatCpuPercent(1, 0.5, Number.NaN), '—')
})

test('context usage uses compact tokens and a rounded percent', () => {
  assert.equal(format.formatContextUsage({ used: 12300, size: 200000 }), '12.3k / 200k (6%)')
  assert.equal(format.formatContextUsage({ used: 0, size: 200000 }), '0 / 200k (0%)')
  assert.equal(format.formatContextUsage({ used: 1500, size: 1000 }), '1.5k / 1k (150%)')
  assert.equal(format.formatContextUsage({ used: 1, size: 3 }), '1 / 3 (33%)')
  assert.equal(format.formatContextUsage(null), '—')
  assert.equal(format.formatContextUsage({ used: null, size: 1000 }), '—')
  assert.equal(format.formatContextUsage({ used: 1, size: 0 }), '—')
  assert.equal(format.formatContextUsage({ used: 1, size: Number.NaN }), '—')
  assert.equal(format.formatTokens(999), '999')
  assert.equal(format.formatTokens(1000), '1k')
  assert.equal(format.formatTokens(12300), '12.3k')
  assert.equal(format.formatTokens(200000), '200k')
  assert.equal(format.formatTokens(1200000), '1.2M')
  assert.equal(format.formatTokens(null), '—')

  assert.deepEqual(format.contextMetrics({ used: 12300, size: 200000 }), {
    ratio: 12300 / 200000,
    percent: 6,
    tone: 'normal',
    label: '12.3k / 200k (6%)',
    cost: null,
  })
  assert.deepEqual(format.contextMetrics({ used: 12300, size: 200000, cost: { amount: 0.0123, currency: 'USD' } }), {
    ratio: 12300 / 200000,
    percent: 6,
    tone: 'normal',
    label: '12.3k / 200k (6%)',
    cost: '$0.0123',
  })
  assert.equal(format.formatUsageCost({ amount: 1.5, currency: 'CNY' }), '1.5 CNY')
  assert.equal(format.formatUsageCost({ amount: -1, currency: 'USD' }), null)
  assert.equal(format.formatUsageCost(null), null)
  assert.equal(format.toolStatusTone('in_progress'), 'running')
  assert.equal(format.toolStatusTone('completed'), 'done')
  assert.equal(format.toolStatusTone('failed'), 'error')
  assert.equal(format.toolStatusTone(null), 'neutral')
  assert.equal(format.formatEntryTime(0), null)
  const formattedTime = format.formatEntryTime(1700000000000)
  assert.equal(typeof formattedTime.text, 'string')
  assert.match(formattedTime.text, /\d{2}:\d{2}/)
  assert.ok(formattedTime.text.length > 5, 'entry timestamp includes date alongside HH:mm')
  assert.equal(format.contextMetrics({ used: 75, size: 100 }).tone, 'warn')
  assert.equal(format.contextMetrics({ used: 90, size: 100 }).tone, 'danger')
  assert.equal(format.contextMetrics({ used: 200, size: 100 }).ratio, 1)
  assert.equal(format.contextMetrics(null), null)
  assert.equal(format.contextMetrics({ used: 1, size: 0 }), null)
})

test('quota percent and tone use the documented thresholds', () => {
  assert.equal(format.formatUsagePercent(100), '100%')
  assert.equal(format.formatUsagePercent(29.6), '30%')
  assert.equal(format.formatUsagePercent(null), '—')
  assert.equal(format.usageTone(30), 'normal')
  assert.equal(format.usageTone(29.9), 'warn')
  assert.equal(format.usageTone(10), 'warn')
  assert.equal(format.usageTone(9.9), 'danger')
  assert.equal(format.usageTone(0), 'danger')
  assert.equal(format.usageTone(null), 'unknown')

  const usage = format.normalizeUsage({
    groups: [
      { name: 'pro', weekly: { remainingPercent: 42.5, resetsAt: '2026-12-03T07:15:00.000Z' }, fiveHour: { remainingPercent: 8, resetsAt: null } },
      { name: 'free', weekly: null, fiveHour: null },
      { name: '', weekly: { remainingPercent: null, resetsAt: '2026-12-03T07:15:00.000Z' }, fiveHour: null },
    ],
    fetchedAt: '2026-11-26T00:00:00.000Z',
    stale: true,
  })
  assert.equal(usage.groups.length, 3)
  assert.equal(usage.groups[0].fiveHour.remainingPercent, 8)
  assert.equal(usage.groups[0].weekly.resetsAt, '2026-12-03T07:15:00.000Z')
  assert.equal(usage.groups[1].weekly, null)
  assert.equal(usage.groups[2].weekly.remainingPercent, null)
  assert.equal(usage.groups[2].weekly.resetsAt, '2026-12-03T07:15:00.000Z')
  assert.equal(usage.stale, true)
  assert.equal(format.normalizeUsage(null), null)
  assert.equal(format.normalizeUsage({}), null)
})

test('short ids and missing scalars use the dash', () => {
  assert.equal(format.shortSessionId('abcdefghijkl'), 'abcdefgh…')
  assert.equal(format.shortSessionId('abcdefgh'), 'abcdefgh')
  assert.equal(format.shortSessionId('abc'), 'abc')
  assert.equal(format.shortSessionId(null), '—')
  assert.equal(format.dashValue(null), '—')
  assert.equal(format.dashValue(''), '—')
  assert.equal(format.dashValue(0), '0')
  assert.equal(format.dashValue(Number.NaN), '—')
  assert.equal(format.dashValue(false), 'false')
  assert.equal(format.epochMs(1700000000000), 1700000000000)
  assert.equal(format.epochMs('2026-01-01T00:00:00.000Z'), Date.parse('2026-01-01T00:00:00.000Z'))
  assert.equal(format.epochMs('not a date'), null)
  assert.equal(format.DIAG_POLL_MS, 2000)
})

test('the diagnostics reply is normalized without inventing fields', () => {
  const view = format.normalizeDiagnostics({
    supported: true,
    session: { phase: 'ready', sessionId: 'abcdefghijkl', directory: '/work/project', turn: { active: true, startedAt: 1000 }, updatedAt: 2000 },
    child: { alive: true, pid: 42, uptimeMs: 65000, rssBytes: 1572864, cpuSeconds: 1.5 },
    agy: { processCount: 2, totalRssBytes: 2097152, foreignCount: 1 },
    cli: { path: '/opt/agy', installedAt: '2026-11-29T13:56:13.234Z', installedVersion: '1.5.20', runningVersion: '1.5.19' },
    cliUpdate: {
      supported: true,
      checking: false,
      installing: false,
      checkedAt: '2026-12-05T00:00:00.000Z',
      installedVersion: '1.5.20',
      latestVersion: '1.5.21',
      updateAvailable: true,
      updatedAt: null,
      updatedToVersion: null,
      error: null,
      stage: 'downloading',
      downloadedBytes: 524288,
      totalBytes: 1048576,
      logs: [
        { at: '2026-12-05T00:00:01.000Z', stage: 'downloading', level: 'info', code: 'download-start', message: 'Downloading…', params: { totalBytes: 1048576 } },
        'bad-entry',
      ],
    },
  })
  assert.equal(view.supported, true)
  assert.equal(view.session.phase, 'ready')
  assert.equal(view.session.sessionId, 'abcdefghijkl')
  assert.equal(view.session.directory, '/work/project')
  assert.equal(view.session.turn.active, true)
  assert.equal(view.session.turn.startedAt, 1000)
  assert.equal(view.child.pid, 42)
  assert.equal(view.child.cpuSeconds, 1.5)
  assert.equal(view.agy.foreignCount, 1)
  assert.equal(view.cli.path, '/opt/agy')
  assert.equal(view.cli.installedAt, Date.parse('2026-11-29T13:56:13.234Z'))
  assert.equal(view.cli.installedVersion, '1.5.20')
  assert.equal(view.cli.runningVersion, '1.5.19')
  assert.equal(view.cliUpdate.supported, true)
  assert.equal(view.cliUpdate.latestVersion, '1.5.21')
  assert.equal(view.cliUpdate.updateAvailable, true)
  assert.equal(view.cliUpdate.checkedAt, Date.parse('2026-12-05T00:00:00.000Z'))
  assert.equal(view.cliUpdate.stage, 'downloading')
  assert.equal(view.cliUpdate.downloadedBytes, 524288)
  assert.equal(view.cliUpdate.totalBytes, 1048576)
  assert.equal(view.cliUpdate.logs.length, 1)
  assert.equal(view.cliUpdate.logs[0].code, 'download-start')
  assert.equal(view.cliUpdate.logs[0].params.totalBytes, 1048576)

  const sparse = format.normalizeDiagnostics({ supported: false })
  assert.equal(sparse.supported, false)
  assert.equal(sparse.session.phase, null)
  assert.equal(sparse.session.sessionId, null)
  assert.equal(sparse.session.directory, null)
  assert.equal(sparse.session.turn.active, false)
  assert.equal(sparse.session.turn.startedAt, null)
  assert.equal(sparse.child.pid, null)
  assert.equal(sparse.child.cpuSeconds, null)
  assert.equal(sparse.agy.processCount, null)
  assert.equal(sparse.cli.path, null)
  assert.equal(sparse.cli.installedAt, null)
  assert.equal(sparse.cli.installedVersion, null)
  assert.equal(sparse.cli.runningVersion, null)
  assert.equal(sparse.cliUpdate.supported, false)
  assert.equal(sparse.cliUpdate.updateAvailable, null)
  assert.equal(sparse.cliUpdate.latestVersion, null)
  assert.equal(sparse.cliUpdate.stage, null)
  assert.equal(sparse.cliUpdate.detailsSupported, false)
  assert.equal(sparse.cliUpdate.downloadedBytes, null)
  assert.equal(sparse.cliUpdate.totalBytes, null)
  assert.deepEqual(sparse.cliUpdate.logs, [])
  assert.equal(view.cliUpdate.detailsSupported, true)
  assert.equal(format.normalizeDiagnostics(null), null)
})

test('the panel polls only while it is open and owns one interval', () => {
  assert.equal((SOURCE.match(/setInterval\(/g) ?? []).length, 1, 'one poll timer in the bundle')
  assert.equal((SOURCE.match(/clearInterval\(/g) ?? []).length, 1)
  assert.match(SOURCE, /useEffect\(\(\) => \{\s*\n\s*if \(!diagOpen\) return undefined/)
  assert.match(SOURCE, /const timer = setInterval\(\(\) => \{ void tick\(\) \}, DIAG_POLL_MS\)/)
  assert.match(SOURCE, /clearInterval\(timer\)/)
  assert.match(SOURCE, /\}, \[diagOpen, diagNonce\]\)/)
  assert.match(SOURCE, /fetch\(`\$\{API\}\/diagnostics`/, 'GET-only diagnostics route')
  assert.match(SOURCE, /method: 'GET'/)
  assert.doesNotMatch(SOURCE, /postAction\('\/diagnostics'/, 'diagnostics never mutates')
  assert.match(SOURCE, /readDiagnostics\(\)/)
  assert.match(SOURCE, /diagSampleRef\.current/, 'CPU percent is computed between two polls')
})

test('the runtime panel exposes the required states and read-only affordance', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-status dsh-agchat-diag-trigger',\s*'data-state': statusState/, 'the diagnostic button keeps the connection state colors')
  assert.match(SOURCE, /'aria-label': diagTriggerTitle/)
  assert.match(SOURCE, /`\$\{statusLabel\} · \$\{t\('diag\.open'\)\} · \$\{t\('plugin\.update\.badge'\)\}`/)
  assert.match(SOURCE, /onClick: toggleDiagnostics,\s*\},\s*h\(PanelIcon, \{ size: 15 \}\),\s*anyUpdateAvailable \? [^\n]+ : null,\s*statusTextVisible \?/)
  assert.match(SOURCE, /className: 'dsh-agchat-title', title: agentTitle \}, t\('panel'\)\)/, 'the title does not repeat the icon')
  assert.match(SOURCE, /\.dsh-agchat-status\[data-state="ready"\] > svg \{ color: var\(--dsw-alias-state-success-primary\)/)
  assert.doesNotMatch(SOURCE, /diag\.trigger|dsh-agchat-diag-(dot|anchor)/, 'the standalone agy chip is gone')
  assert.match(SOURCE, /'aria-haspopup': 'dialog'/)
  assert.match(SOURCE, /'aria-expanded': diagOpen/)
  assert.match(SOURCE, /'aria-controls': diagOpen \? DIAG_ID : undefined/)
  assert.match(SOURCE, /className: 'dsh-agchat-diag'/)
  assert.match(SOURCE, /role: 'dialog'/)
  assert.match(SOURCE, /t\('diag\.title'\)/)
  assert.match(SOURCE, /t\('diag\.session'\)/)
  assert.match(SOURCE, /t\('diag\.turn'\)/)
  assert.match(SOURCE, /t\('diag\.context'\)/)
  assert.match(SOURCE, /t\('diag\.cli\.title'\)/)
  assert.match(SOURCE, /t\('diag\.cli\.installedAt'\)/)
  assert.match(SOURCE, /t\('diag\.cli\.checkUpdate'\)/)
  assert.match(SOURCE, /t\('diag\.cli\.installUpdate', \{ version: update\.latestVersion \}\)/)
  assert.match(SOURCE, /'\/cli-update\/install' : '\/cli-update\/check'/)
  assert.match(SOURCE, /h\(CliUpdateDetails, \{ t, update, busyAction \}\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-cli-update-logs'/)
  assert.match(SOURCE, /role: 'progressbar'/)
  assert.match(SOURCE, /formatContextUsage\(contextUsage\)/, 'context comes from the snapshot, not the diagnostics poll')
  assert.match(SOURCE, /snapshot\.usage/)
  assert.match(SOURCE, /t\('usage\.title'\)/)
  assert.match(SOURCE, /t\('usage\.fiveHour'\)/)
  assert.match(SOURCE, /t\('usage\.weekly'\)/)
  assert.match(SOURCE, /t\('usage\.reset'/)
  assert.match(SOURCE, /usageTone\(percent\)/)
  assert.match(SOURCE, /formatUsagePercent\(percent\)/)
  assert.match(SOURCE, /normalizeUsage\(result\.value\)/)
  assert.match(SOURCE, /t\('usage\.stale'\)/)
  assert.match(SOURCE, /t\('usage\.error'\)/)
  assert.match(SOURCE, /t\('usage\.retry'\)/)
  assert.match(SOURCE, /t\('usage\.refresh'\)/)
  assert.match(SOURCE, /\/usage\?refresh=1/)
  assert.equal((SOURCE.match(/readUsage\(/g) ?? []).length, 2, 'one helper definition and one call')
  assert.equal((SOURCE.match(/\/usage/g) ?? []).length >= 1, true)
  assert.doesNotMatch(SOURCE, /setInterval\([^)]*usage/, 'quota is not polled')
  assert.match(SOURCE, /\[diagOpen, usageNonce\]/, 'an explicit refresh re-runs the read effect')
  assert.match(SOURCE, /\.dsh-agchat-usage-meter\[data-tone="warn"\] \.dsh-agchat-usage-meter-value/, 'warn tone uses the theme token')
  assert.match(SOURCE, /\.dsh-agchat-usage-meter\[data-tone="danger"\] \.dsh-agchat-usage-meter-value/, 'danger tone uses the theme token')
  assert.match(SOURCE, /t\('diag\.child'\)/)
  assert.match(SOURCE, /t\('diag\.agy'\)/)
  assert.match(SOURCE, /t\('diag\.agy\.breakdown', \{ workers: ownWorkers \}\)/)
  assert.match(SOURCE, /t\('diag\.agy\.note'\)/)
  assert.match(SOURCE, /diagView\.status === 'unsupported'/)
  assert.match(SOURCE, /t\('diag\.unsupported'\)/)
  assert.match(SOURCE, /diagView\.status === 'error'/)
  assert.match(SOURCE, /t\('diag\.error'\)/)
  assert.match(SOURCE, /t\('diag\.retry'\)/)
  assert.match(SOURCE, /formatMegabytes\(child\.rssBytes\)/)
  assert.match(SOURCE, /formatDurationMs\(child\.uptimeMs\)/)
  assert.match(SOURCE, /diagView\.cpu/)
  assert.match(SOURCE, /diagRow\(t\('diag\.foreign'\), dashValue\(agy\.foreignCount\)\)/)
  assert.match(SOURCE, /shortSessionId\(view\.session\.sessionId\)/)
  assert.match(SOURCE, /const diagDirectory = suspendedDiag !== null \? suspendedDiag\.directory : view\.session\.directory/)
  assert.match(SOURCE, /directory \? baseName\(directory\) \|\| directory : t\('diag\.overview'\)/)
  assert.match(SOURCE, /view\.session\.turn\.active/)
  assert.match(SOURCE, /view\.session\.turn\.startedAt === null/)

  // A popover, not a menu: Escape closes, focus returns, no arrow handling.
  assert.match(SOURCE, /const onDiagnosticsKeyDown = \(event\) => \{\s*\n\s*if \(event\.key !== 'Escape' \|\| isComposingKey\(event\)\) return/)
  assert.doesNotMatch(SOURCE, /onDiagnosticsKeyDown[\s\S]{0,400}Arrow/)
  assert.match(SOURCE, /closeDiagnostics\(true\)/)
  assert.match(SOURCE, /const trigger = diagTriggerRef\.current\s*\n\s*if \(trigger !== null && typeof trigger\.focus === 'function'\) trigger\.focus\(\)/)
  assert.match(SOURCE, /if \(!diagOpen\) return\s*\n\s*const panel = diagRef\.current/)
  assert.match(SOURCE, /diagRef\.current !== null && diagRef\.current\.contains\(target\)/)
  assert.match(SOURCE, /diagTriggerRef\.current !== null && diagTriggerRef\.current\.contains\(target\)/)

  // Same surface tokens as the command menu and a narrow fixed sheet.
  assert.match(SOURCE, /\.dsh-agchat-diag \{ position:absolute; top:calc\(100% \+ 6px\); left:0; z-index:30;[^}]*--dsw-elevation-stroke-color: var\(--dsw-alias-border-l1\);[^}]*background: var\(--dsw-specific-menu\);[^}]*box-shadow: var\(--dsw-elevation-prominent\);/)
  assert.match(SOURCE, /\.dsh-agchat-diag \{ position:fixed; top:calc\(var\(--dsh-agchat-top-chrome\) \+ 8px\); left:8px; right:8px; width:auto;/)

  assert.match(SOURCE, /role: 'status', 'aria-live': 'polite' \}, statusLabel/)
  assert.match(SOURCE, /className: 'dsh-agchat-composer-dock'/)
  assert.match(SOURCE, /className: 'dsh-agchat-stat-pill dsh-agchat-composer-context'/)
  assert.match(SOURCE, /className: 'dsh-agchat-context-ring'/)
  assert.match(SOURCE, /t\('composer\.context', \{ value: contextTitle \}\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-composer-context-text' \}, `\$\{contextInfo\.percent\}%`/)
  assert.match(SOURCE, /className: 'dsh-agchat-diag-meter', title: contextTitle \|\| undefined/)
  assert.match(SOURCE, /contextInfo\.tooltip \?\? contextInfo\.label/)
  const dockRenderAt = SOURCE.indexOf('const renderComposerDock = () =>')
  const cardAt = SOURCE.indexOf("className: 'dsh-agchat-card'")
  const sendAt = SOURCE.indexOf("className: 'dsh-agchat-send'")
  assert.ok(dockRenderAt >= 0 && dockRenderAt < cardAt && cardAt < sendAt, 'composer dock is defined in ChatPage before the card')
  // Close the send icon, button, toolbar, connected fragment and card before adding the secondary strip and dock.
  assert.match(SOURCE.slice(sendAt), /h\(SendIcon, \{ size: 16 \}\)\)\)\)\),\s*resumeTarget !== null \? renderStartCard\('secondary'\) : null,\s*(?:\/\/[^\n]*\n\s*)?viewing \? null : renderComposerDock\(\)\)\),/,
    'secondary new-session strip and session stats are siblings below the bordered input card')

  // Frontend UX enhancements: auto-grow, paste + lightbox, scroll-bottom, streaming thought, grouped tools, timestamps/stopReason, working timer, header moved into diagnostics.
  assert.match(SOURCE, /onPaste: onComposerPaste/)
  assert.match(SOURCE, /className: 'dsh-agchat-attachment-thumb'/)
  assert.match(SOURCE, /className: 'dsh-agchat-lightbox'/)
  assert.match(SOURCE, /className: 'dsh-agchat-scroll-bottom'/)
  assert.match(SOURCE, /function ToolCallList\(props\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-entry-time'/)
  assert.match(SOURCE, /className: 'dsh-agchat-stop-reason'/)
  assert.match(SOURCE, /diagRow\(t\('diag\.auth'\), authValue, authTitle\)/)
  assert.doesNotMatch(SOURCE, /diagRow\(t\('diag\.connection'\)/)
  for (const key of ['diag.auth', 'diag.auth.account', 'diag.auth.api', 'diag.auth.apiGateway']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `both EN and ZH define ${key}`)
  }
  assert.doesNotMatch(SOURCE, /className: 'dsh-agchat-chip dsh-agchat-chip-mode'/)
  assert.doesNotMatch(SOURCE, /className: 'dsh-agchat-chip dsh-agchat-chip-protocol'/)
})

test('runtime sections prioritize overview and quota below a fixed dialog header', () => {
  const render = SOURCE.slice(SOURCE.indexOf('const renderDiagnostics ='), SOURCE.indexOf('const closeHandoff ='))
  assert.match(render, /dsh-agchat-diag-head[\s\S]*t\('diag\.close'\)[\s\S]*dsh-agchat-diag-body', tabIndex: 0/)
  assert.match(render, /t\('diag\.overview'\)[\s\S]*renderUsage\(\), processes, renderUpdates\(view\)/)
  assert.match(SOURCE, /\.dsh-agchat-diag-head \{ flex:none;/)
  assert.match(SOURCE, /\.dsh-agchat-diag-body \{[^}]*min-height:0; overflow-y:auto;/)
  assert.match(SOURCE, /\.dsh-agchat-diag-grid \{[^}]*repeat\(auto-fit, minmax\(min\(100%, 108px\), 1fr\)\)/)
  for (const metric of ['pid', 'rss', 'cpu', 'uptime']) {
    assert.ok(render.includes(`diagRow(t('diag.${metric}'),`), `${metric} has its own labeled value`)
  }
})

test('plan quota reads only when Refresh is pressed, never on open', () => {
  const effect = SOURCE.slice(
    SOURCE.indexOf('// Quota is a CLI read, not a stream'),
    SOURCE.indexOf('Forget one optimistic selector value'),
  )
  assert.match(effect, /if \(!diagOpen \|\| usageRefreshRef\.current !== true\) return undefined/, 'opening the panel alone never starts a read')
  assert.match(effect, /const result = await readUsage\(\)/)
  assert.doesNotMatch(effect, /setUsageView\(\{ status: 'loading'/, 'a refresh keeps the last numbers instead of clearing them')
  assert.doesNotMatch(effect, /setInterval|setTimeout/, 'quota is never polled')

  const open = SOURCE.slice(
    SOURCE.indexOf('const toggleDiagnostics = () => {'),
    SOURCE.indexOf('Restart the diagnostics poll'),
  )
  assert.doesNotMatch(open, /setUsageView\(/, 'opening keeps the last synced section')
  assert.doesNotMatch(open, /readUsage\(/, 'opening never reads the quota source')

  const usage = SOURCE.slice(SOURCE.indexOf('const renderUsage = () => {'), SOURCE.indexOf('Render the runtime diagnostics panel'))
  assert.match(usage, /usageBusy \? t\('usage\.loading'\) : t\('usage\.idle'\)/, 'an unsynced section explains how to read it')
  assert.match(usage, /className: 'dsh-agchat-usage-refresh',\s*disabled: usageBusy,/, 'Refresh stays usable even before the first read')
  assert.doesNotMatch(usage, /disabled: usageBusy \|\| loading/)

  // Manual refresh still uses one endpoint; the Host owns its minimum interval.
  assert.match(SOURCE, /`\$\{API\}\/usage\?refresh=1`/)
})

test('the last synced quota snapshot survives a page reload', () => {
  const data = {
    groups: [{ name: 'Gemini', weekly: { remainingPercent: 100, resetsAt: '2026-12-03T07:15:35Z' }, fiveHour: null }],
    fetchedAt: '2026-11-28T10:00:00Z',
    stale: false,
  }
  const store = new Map()
  const storage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
  }
  usageCache.writePersistedUsage(storage, data)
  const view = usageCache.readPersistedUsage(storage)
  assert.equal(view.status, 'ready')
  assert.equal(view.restored, true)
  assert.equal(view.data.stale, true, 'a restored snapshot is not a new read')
  assert.equal(view.data.groups.length, 1)
  assert.equal(view.data.groups[0].weekly.remainingPercent, 100)
  assert.ok(view.savedAt > 0)

  // A corrupt cache never reaches the first render.
  storage.setItem('dsh-agchat-usage-cache', '{not json')
  assert.equal(usageCache.readPersistedUsage(storage), null)
  assert.equal(usageCache.sanitizePersistedUsage({ data: {}, savedAt: 1 }), null)
  assert.equal(usageCache.sanitizePersistedUsage({ data: { groups: 'nope' } }), null)
  assert.equal(usageCache.sanitizePersistedUsage({ data: { groups: [] } }), null, 'discard empty snapshots saved by older clients')
  assert.equal(usageCache.sanitizePersistedUsage(null), null)
  assert.equal(usageCache.readPersistedUsage(null), null)
  usageCache.writePersistedUsage(null, data)

  // The panel seeds from the cache once and keeps it until Refresh.
  assert.match(SOURCE, /useState\(\(\) => readPersistedUsage\(sessionStore\)\)/)
  assert.match(SOURCE, /if \(!normalized\.stale\) writePersistedUsage\(sessionStore, normalized\)/)
  assert.match(SOURCE, /code === 'usage-format-unsupported'\) return t\('usage\.formatUnsupported'\)/)
  assert.match(SOURCE, /const synced = formatSessionTime\(data\.fetchedAt\) \?\? formatSessionTime\(view\.savedAt\)/)
  assert.match(SOURCE, /t\('usage\.syncedAt', \{ time: synced\.text \}\)/)
  assert.match(SOURCE, /if \(data\.stale\)[\s\S]{0,150}t\('usage\.stale'\)/)
})

test('CLI update polling deduplicates, avoids duplicating header text, and recovers from HTTP timeouts', async () => {
  assert.equal((SOURCE.match(/async function runCliUpdateWithPolling\(/g) ?? []).length, 1)
  assert.match(SOURCE, /cliUpdateStore\.run\(kind, postAction\)/)

  const epochFn = SOURCE.slice(SOURCE.indexOf('function epochMs('), SOURCE.indexOf('function normalizeCliUpdate('))
  const normCliFn = SOURCE.slice(SOURCE.indexOf('function normalizeCliUpdate('), SOURCE.indexOf('function normalizeDiagnostics('))
  const helpers = SOURCE.slice(SOURCE.indexOf('function settingsCliUpdateText('), SOURCE.indexOf('function CliUpdateDetails('))
  const pollFn = SOURCE.slice(SOURCE.indexOf('async function runCliUpdateWithPolling('), SOURCE.indexOf('async function readDiagnostics('))

  const diagReplies = [
    { ok: true, value: { cliUpdate: { supported: true, installing: true, stage: 'downloading', downloadedBytes: 100, totalBytes: 200, logs: [] } } },
    { ok: true, value: { cliUpdate: { supported: true, installing: false, stage: 'done', updatedToVersion: '1.5.31', downloadedBytes: 200, totalBytes: 200, logs: [] } } },
  ]
  let idx = 0
  const progressSeen = []
  const ctx = runInNewContext(`
    ${epochFn}
    ${normCliFn}
    ${helpers}
    async function readDiagnostics() { return diagReplies[Math.min(idx++, diagReplies.length - 1)] }
    async function waitForRoute() {}
    ${pollFn}
    ;({ runCliUpdateWithPolling, settingsCliUpdateText, cliUpdateStageText })
  `, {
    diagReplies,
    get idx() { return idx },
    set idx(v) { idx = v },
    Date,
    setTimeout,
    clearTimeout,
  })

  const recovered = await ctx.runCliUpdateWithPolling(
    async () => ({ ok: false, error: { code: 'internal', message: 'HTTP 504' } }),
    snap => progressSeen.push(snap),
    () => false,
  )
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value.installing, false)
  assert.equal(recovered.value.updatedToVersion, '1.5.31')
  assert.equal(progressSeen.length, 2)

  const t = key => key
  assert.equal(ctx.cliUpdateStageText(t, null, 'install'), 'diag.cli.stage.pending')
  assert.equal(ctx.settingsCliUpdateText(t, null, null, { code: 'update-aborted' }), 'diag.cli.updateAborted')
  assert.equal(ctx.settingsCliUpdateText(t, null, null, { code: 'update-target-missing' }), 'diag.cli.updateTargetMissing')
  assert.match(SOURCE, /const terminalStage = update\?\.stage === 'done' \|\| update\?\.stage === 'error'/)
  assert.match(SOURCE, /busyAction !== null \|\| \(!terminalStage && \(update\?\.checking === true \|\| update\?\.installing === true\)\)/)
})

test('runtime popover unifies CLI and plugin updates while keeping active-process warnings', () => {
  const updates = SOURCE.slice(SOURCE.indexOf('const renderUpdates ='), SOURCE.indexOf('const renderDiagnostics ='))
  const render = SOURCE.slice(SOURCE.indexOf('const renderDiagnostics ='), SOURCE.indexOf('const closeHandoff ='))
  const cliSection = SOURCE.slice(SOURCE.indexOf('function CliUpdateSection('), SOURCE.indexOf('function SettingsPage('))
  const availHelper = SOURCE.slice(SOURCE.indexOf('function cliUpdateResolveAvailability('), SOURCE.indexOf('function useCliUpdateStore('))
  assert.match(render, /className: 'dsh-agchat-diag-head-pill'/)
  assert.match(render, /renderUsage\(\), processes, renderUpdates\(view\)\)/)
  assert.match(updates, /t\('settings\.section\.updatesTitle'\)/)
  assert.match(updates, /h\(CliUpdateSection, \{[\s\S]*variant: 'popup'/)
  assert.match(updates, /h\(PluginUpdateSection, \{ t, variant: 'popup', postAction \}\)/)
  assert.match(updates, /const cliHasActiveProcess = view !== null && \(/)
  assert.match(cliSection, /t\('diag\.cli\.title'\)/)
  assert.match(cliSection, /className: 'dsh-agchat-cli-update-callout'/)
  assert.match(cliSection, /t\('diag\.cli\.waitNoProcess'\)/)
  assert.match(cliSection, /t\('diag\.cli\.stopBeforeUpdate'\)/)
  assert.match(cliSection, /h\(ReleaseNotesPanel, \{\s*target: 'cli'/)
  assert.match(cliSection, /cliUpdateStore\.setAutoCheck/)
  assert.match(cliSection, /'aria-label': t\('cli\.update\.confirmInstall'\)/)
  assert.match(availHelper, /const canUpgrade = update\.supported === true/)
  assert.match(availHelper, /const updateAvailable = update\.updateAvailable !== null/)
  assert.match(availHelper, /compareSemverStrings\(effectiveVersion, update\.latestVersion\)/)
  assert.match(availHelper, /updateAvailable === true/)
  assert.match(availHelper, /updateAvailable === null/)
  assert.equal(format.compareSemverStrings('1.6.4', '1.6.4'), 0)
  assert.equal(format.compareSemverStrings('1.6.3', '1.6.4'), -1)
  assert.equal(format.compareSemverStrings('1.6.5', '1.6.4'), 1)
  assert.equal(format.compareSemverStrings('bad', '1.6.4'), null)
  assert.doesNotMatch(render, /\$\{dashValue\(cli\.installedVersion\)\} · \$\{t\('diag\.cli\.running'/, 'running-only CLI version omits leading dash')
  for (const key of ['diag.cli.title', 'diag.cli.waitNoProcess', 'usage.idleTip']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1 >= 2, true, `both EN and ZH define ${key}`)
  }
  const usageRender = SOURCE.slice(SOURCE.indexOf('const renderUsage = () => {'), SOURCE.indexOf('const renderUpdates = (view) => {'))
  assert.match(usageRender, /t\('usage\.idleTip'\)/, 'unsynced quota card recommends /usage in chat')
})
