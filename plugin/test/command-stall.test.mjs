import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function loadStallHelpers() {
  const labelStart = SOURCE.indexOf('    const TOOL_STATUS_LABELS =')
  const labelEnd = SOURCE.indexOf('    const TOOL_STATUS_MARKS =', labelStart)
  const stallStart = SOURCE.indexOf('// #region command-stall')
  const stallEnd = SOURCE.indexOf('// #endregion command-stall')
  assert.ok(labelStart >= 0 && labelEnd > labelStart, 'missing TOOL_STATUS_LABELS')
  assert.ok(stallStart >= 0 && stallEnd > stallStart, 'missing command-stall region')
  return runInNewContext(
    `${SOURCE.slice(labelStart, labelEnd)}\n${SOURCE.slice(stallStart, stallEnd)}\n({ formatStallDuration, findStalledCommand })`,
  )
}

function loadPreferencesHelpers() {
  const notifyStart = SOURCE.indexOf('// #region browser-notify')
  const notifyEnd = SOURCE.indexOf('// #endregion browser-notify')
  const prefStart = SOURCE.indexOf('// #region client-preferences')
  const prefEnd = SOURCE.indexOf('// #endregion client-preferences')
  assert.ok(notifyStart >= 0 && notifyEnd > notifyStart)
  assert.ok(prefStart >= 0 && prefEnd > prefStart)
  return runInNewContext(
    `${SOURCE.slice(notifyStart, notifyEnd)}\n${SOURCE.slice(prefStart, prefEnd)}\n({
      DEFAULT_COMMAND_STALL_MS,
      MIN_COMMAND_STALL_MS,
      MAX_COMMAND_STALL_MS,
      COMMAND_STALL_PRESETS_MS,
      COMMAND_STALL_STORAGE_KEY,
      normalizeCommandStallMs,
      readCommandStallMs,
      writeCommandStallMs,
      createClientPreferencesStore,
    })`,
    { window: { addEventListener() {} } },
  )
}

function memoryStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
    has: key => map.has(key),
  }
}

test('command stall threshold preference defaults to 5m, accepts presets and bounded custom values, and notifies store subscribers', () => {
  const {
    DEFAULT_COMMAND_STALL_MS,
    MIN_COMMAND_STALL_MS,
    MAX_COMMAND_STALL_MS,
    COMMAND_STALL_PRESETS_MS,
    COMMAND_STALL_STORAGE_KEY,
    normalizeCommandStallMs,
    readCommandStallMs,
    writeCommandStallMs,
    createClientPreferencesStore,
  } = loadPreferencesHelpers()

  assert.equal(DEFAULT_COMMAND_STALL_MS, 300000)
  assert.deepEqual([...COMMAND_STALL_PRESETS_MS], [0, 60000, 300000, 600000])
  assert.equal(MIN_COMMAND_STALL_MS, 10000)
  assert.equal(MAX_COMMAND_STALL_MS, 7200000)

  const storage = memoryStorage()
  assert.equal(readCommandStallMs(storage), 300000)

  // Presets and bounded custom values persist.
  assert.equal(writeCommandStallMs(storage, 60000), 60000)
  assert.equal(storage.getItem(COMMAND_STALL_STORAGE_KEY), '60000')
  assert.equal(readCommandStallMs(storage), 60000)

  assert.equal(writeCommandStallMs(storage, 180000), 180000)
  assert.equal(readCommandStallMs(storage), 180000)

  assert.equal(writeCommandStallMs(storage, 600000), 600000)
  assert.equal(readCommandStallMs(storage), 600000)

  assert.equal(writeCommandStallMs(storage, 0), 0)
  assert.equal(readCommandStallMs(storage), 0)

  // Returning to the default (5m) clears the storage entry cleanly.
  assert.equal(writeCommandStallMs(storage, 300000), 300000)
  assert.equal(storage.has(COMMAND_STALL_STORAGE_KEY), false)

  // Out-of-range or corrupted values fall back to the default (5m).
  storage.setItem(COMMAND_STALL_STORAGE_KEY, '5000')
  assert.equal(readCommandStallMs(storage), 300000)
  assert.equal(normalizeCommandStallMs(-1000), 300000)
  assert.equal(normalizeCommandStallMs(MAX_COMMAND_STALL_MS + 1), 300000)
  assert.equal(normalizeCommandStallMs('bad'), 300000)
  assert.equal(normalizeCommandStallMs(MIN_COMMAND_STALL_MS), MIN_COMMAND_STALL_MS)
  assert.equal(normalizeCommandStallMs(MAX_COMMAND_STALL_MS), MAX_COMMAND_STALL_MS)

  const store = createClientPreferencesStore(() => storage)
  let notifications = 0
  const unsub = store.subscribe(() => { notifications += 1 })
  store.setCommandStallMs(450000)
  assert.equal(store.getSnapshot().commandStallMs, 450000)
  assert.equal(notifications, 1)
  store.setCommandStallMs(450000)
  assert.equal(notifications, 1, 'unchanged threshold does not notify again')
  unsub()
})

test('formatStallDuration formats seconds, exact minutes and minute-second spans', () => {
  const { formatStallDuration } = loadStallHelpers()
  const t = (key, vars) => `${key}:${JSON.stringify(vars)}`
  assert.equal(formatStallDuration(45000, t), 'commandStall.sec:{"seconds":45}')
  assert.equal(formatStallDuration(300000, t), 'commandStall.min:{"minutes":5}')
  assert.equal(formatStallDuration(125000, t), 'commandStall.minSec:{"minutes":2,"seconds":5}')
  assert.equal(formatStallDuration(200, t), 'commandStall.sec:{"seconds":1}')
})

test('findStalledCommand detects only quiet in-progress execute tools and respects suppression guards', () => {
  const { findStalledCommand } = loadStallHelpers()
  const baseTool = {
    toolCallId: 'cmd-1',
    kind: 'execute',
    status: 'in_progress',
    title: 'npm test',
    startedAt: 10_000,
    updatedAt: 10_000,
  }
  const transcript = [{ id: 'a1', kind: 'agent', streaming: true, tools: [baseTool] }]

  // Below threshold: no alert yet.
  assert.equal(findStalledCommand({
    transcript, working: true, viewing: false, waiting: false, cancelRequested: false,
    thresholdMs: 300_000, now: 309_999,
  }), null)

  // At threshold: reports stall details.
  const hit = findStalledCommand({
    transcript, working: true, viewing: false, waiting: false, cancelRequested: false,
    thresholdMs: 300_000, now: 310_000,
  })
  assert.deepEqual({ ...hit }, {
    toolCallId: 'cmd-1',
    title: 'npm test',
    startedAt: 10_000,
    updatedAt: 10_000,
    silentMs: 300_000,
    elapsedMs: 300_000,
    stallKey: 'cmd-1:10000',
    dismissed: false,
  })

  // Guard conditions suppress alerts cleanly.
  assert.equal(findStalledCommand({ transcript, working: false, viewing: false, waiting: false, cancelRequested: false, thresholdMs: 300_000, now: 400_000 }), null)
  assert.equal(findStalledCommand({ transcript, working: true, viewing: true, waiting: false, cancelRequested: false, thresholdMs: 300_000, now: 400_000 }), null)
  assert.equal(findStalledCommand({ transcript, working: true, viewing: false, waiting: true, cancelRequested: false, thresholdMs: 300_000, now: 400_000 }), null)
  assert.equal(findStalledCommand({ transcript, working: true, viewing: false, waiting: false, cancelRequested: true, thresholdMs: 300_000, now: 400_000 }), null)
  assert.equal(findStalledCommand({ transcript, working: true, viewing: false, waiting: false, cancelRequested: false, thresholdMs: 0, now: 400_000 }), null)

  // Non-execute or completed tools never trigger command stall alerts.
  const nonExecute = [{
    id: 'a2',
    kind: 'agent',
    streaming: true,
    tools: [
      { toolCallId: 'r1', kind: 'read', status: 'in_progress', title: 'read_file', startedAt: 10_000, updatedAt: 10_000 },
      { toolCallId: 'c2', kind: 'execute', status: 'completed', title: 'npm test', startedAt: 10_000, updatedAt: 10_000 },
    ],
  }]
  assert.equal(findStalledCommand({
    transcript: nonExecute, working: true, viewing: false, waiting: false, cancelRequested: false,
    thresholdMs: 300_000, now: 400_000,
  }), null)

  // Ongoing output updates `updatedAt`, resetting the silence window.
  const activeOutput = [{
    id: 'a3',
    kind: 'agent',
    streaming: true,
    tools: [{ ...baseTool, startedAt: 10_000, updatedAt: 200_000 }],
  }]
  assert.equal(findStalledCommand({
    transcript: activeOutput, working: true, viewing: false, waiting: false, cancelRequested: false,
    thresholdMs: 300_000, now: 450_000,
  }), null)

  // Dismissing one silence window keeps `dismissed: true`, while a later
  // output update followed by another stall creates a new stallKey.
  const dismissed = findStalledCommand({
    transcript, working: true, viewing: false, waiting: false, cancelRequested: false,
    thresholdMs: 300_000, now: 360_000, dismissedKey: hit.stallKey,
  })
  assert.equal(dismissed.dismissed, true)

  const stalledAgain = findStalledCommand({
    transcript: activeOutput, working: true, viewing: false, waiting: false, cancelRequested: false,
    thresholdMs: 300_000, now: 500_000, dismissedKey: hit.stallKey,
  })
  assert.equal(stalledAgain.dismissed, false)
  assert.equal(stalledAgain.stallKey, 'cmd-1:200000')
  assert.equal(stalledAgain.silentMs, 300_000)
  assert.equal(stalledAgain.elapsedMs, 490_000)
})

test('stalled command banner, tool cards, timeline, settings presets/custom input and i18n keys are wired', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-banner dsh-agchat-stall-banner'/)
  assert.match(SOURCE, /setDismissedStallKey\(stalledCommand\.stallKey\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-button dsh-agchat-stall-stop'[\s\S]*?stopTurn\(\)/)
  assert.match(SOURCE, /'data-stalled': isStalled \? 'true' : undefined/)
  assert.match(SOURCE, /'data-state': isStalled \? 'stuck' : undefined/)
  assert.match(SOURCE, /value: 0, label: t\('settings\.prefs\.commandStallOff'\)/)
  assert.match(SOURCE, /value: 60000, label: t\('settings\.prefs\.commandStall1m'\)/)
  assert.match(SOURCE, /value: 300000, label: t\('settings\.prefs\.commandStall5m'\)/)
  assert.match(SOURCE, /value: 600000, label: t\('settings\.prefs\.commandStall10m'\)/)
  assert.match(SOURCE, /t\('settings\.prefs\.commandStallCustom'\)/)
  assert.match(SOURCE, /id: `\$\{prefsId\}-command-stall-custom`/)

  const keys = [
    'tools.status.stalled',
    'commandStall.noOutput',
    'commandStall.silent',
    'commandStall.keepWaiting',
    'commandStall.stopTurn',
    'commandStall.notifyTitle',
    'commandStall.notifyBody',
    'commandStall.sec',
    'commandStall.min',
    'commandStall.minSec',
    'settings.prefs.commandStall',
    'settings.prefs.commandStallHint',
    'settings.prefs.commandStallOff',
    'settings.prefs.commandStall1m',
    'settings.prefs.commandStall5m',
    'settings.prefs.commandStall10m',
    'settings.prefs.commandStallCustom',
    'settings.prefs.commandStallCustomUnit',
    'settings.prefs.commandStallCustomHint',
  ]
  for (const key of keys) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `expected EN and ZH entries for ${key}`)
  }
})
