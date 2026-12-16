import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { AgentProcessGate, hostAgentProcessGate, nativeAgyOccupancy, parseDarwinPs, parseTasklistCsv } from '../host/process-gate.js'
import { QuotaService } from '../host/quota.js'

/**
 * A minimal answer the quota parser recognizes.
 *
 * The lease test below only cares about who owns the process slot, but the
 * service refuses an empty/unreadable answer as `usage-format-unsupported`, so
 * the fixture must still look like real quota output for the read to succeed.
 */
const QUOTA_SAMPLE = JSON.stringify({
  response: 'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-03T07:15:35Z',
})

async function eventually(run, predicate) {
  for (let i = 0; i < 150; i++) {
    const value = await run()
    if (predicate(value)) return value
    await delay(20)
  }
  assert.fail('process slot did not become available')
}

test('launch scans live Linux processes, ignores zombies and fails closed on unreadable results', () => {
  const scan = (...stats) => nativeAgyOccupancy({
    platform: 'linux', list: () => ['cpuinfo', ...stats.keys()].map(String),
    read: pid => {
      const stat = stats[Number(pid)]
      if (stat instanceof Error) throw stat
      return stat
    },
  })
  const vanished = Object.assign(new Error('process exited'), { code: 'ENOENT' })
  const denied = Object.assign(new Error('no access'), { code: 'EACCES' })
  assert.equal(scan('6 (other ) name) S', '7 (agy) Z', vanished), 'clear')
  assert.equal(scan('6 (other ) name) S', '7 (agy) S'), 'busy')
  assert.equal(scan('8 (antigravity) S'), 'busy', 'the official release filename is also detected')
  assert.equal(scan(denied), 'unavailable')
  assert.equal(scan(denied, '7 (agy) R'), 'busy')
  assert.equal(nativeAgyOccupancy({ platform: 'freebsd' }), 'unavailable')
})

test('macOS admission scans bounded /bin/ps output, ignores zombies and fails closed on errors', () => {
  const clearPs = 'Ss   /sbin/launchd\nS    /Applications/Visual Studio Code.app/Contents/MacOS/Electron\nZ+   (agy)\n'
  assert.equal(parseDarwinPs(clearPs), 'clear')
  assert.equal(parseDarwinPs(`${clearPs}S    /Users/dev/.local/bin/agy\n`), 'busy')
  assert.equal(parseDarwinPs('R+   antigravity\n'), 'busy')
  assert.equal(parseDarwinPs('S    /usr/local/bin/agy-helper\n'), 'clear')
  assert.equal(parseDarwinPs(''), 'unavailable')
  assert.equal(parseDarwinPs('malformedline'), 'unavailable')

  const calls = []
  const darwinScan = (result = { status: 0, stdout: clearPs, stderr: '', signal: null }, options = {}) =>
    nativeAgyOccupancy({
      platform: 'darwin',
      spawn: (command, args, spawnOptions) => {
        calls.push({ command, args, options: spawnOptions })
        return result
      },
      ...options,
    })

  assert.equal(darwinScan(undefined, { timeoutMs: 1234, maxBytes: 2048 }), 'clear')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, '/bin/ps')
  assert.deepEqual(calls[0].args, ['-axo', 'state=,comm='])
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.timeout, 1234)
  assert.equal(calls[0].options.maxBuffer, 2048)

  assert.equal(darwinScan({ status: 0, stdout: `${clearPs}S /opt/agy\n`, stderr: '', signal: null }), 'busy')
  assert.equal(darwinScan({ status: 1, stdout: clearPs, stderr: '', signal: null }), 'unavailable')
  assert.equal(darwinScan({ status: 0, stdout: clearPs, stderr: 'ps failed', signal: null }), 'unavailable')
  assert.equal(darwinScan({ status: 0, stdout: clearPs, stderr: '', signal: 'SIGTERM' }), 'unavailable')
  assert.equal(darwinScan({ status: 0, stdout: clearPs, stderr: '', signal: null, error: new Error('ENOENT') }), 'unavailable')
  assert.equal(darwinScan({ status: 0, stdout: clearPs, stderr: '', signal: null }, { maxBytes: 8 }), 'unavailable')
  assert.equal(darwinScan({ status: 0, stdout: clearPs, stderr: '', signal: null }, { psPath: 'ps' }), 'unavailable')
})

/** One valid `tasklist /FO CSV /NH` row. */
const tasklistRow = (name, pid) => `"${name}","${pid}","Console","1","12,000 K"`

/** A minimal complete tasklist print with no Antigravity process. */
const TASKLIST_CLEAR = `${tasklistRow('System Idle Process', '0')}\r\n${tasklistRow('explorer.exe', '4242')}\r\n`

/**
 * Run the Windows scan with an injected spawn result.
 * @param {object} [result] - fake spawnSync result.
 * @param {object} [options] - scan overrides.
 * @returns {{occupancy: string, calls: Array<object>}} result and captured calls.
 */
function windowsScan(result = { status: 0, stdout: TASKLIST_CLEAR, stderr: '', signal: null }, options = {}) {
  const calls = []
  const occupancy = nativeAgyOccupancy({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    spawn: (command, args, spawnOptions) => {
      calls.push({ command, args, options: spawnOptions })
      return result
    },
    ...options,
  })
  return { occupancy, calls }
}

test('Windows admission detects native agy.exe and antigravity.exe names case-insensitively', () => {
  assert.equal(parseTasklistCsv(TASKLIST_CLEAR), 'clear')
  assert.equal(parseTasklistCsv(`\uFEFF${TASKLIST_CLEAR}`), 'clear', 'one leading UTF-8 BOM is ignored')
  assert.equal(parseTasklistCsv(`${TASKLIST_CLEAR}"agy.exe","91","Console","1","1 K"\r\n`), 'busy')
  assert.equal(parseTasklistCsv(`"Antigravity.EXE","92","Console","1","1 K"\r\n`), 'busy')
  assert.equal(parseTasklistCsv(`"agy-helper.exe","93","Console","1","1 K"\r\n`), 'clear')
  assert.equal(parseTasklistCsv('"agy.exe","123","Sitzung","1","1.234 K"'), 'busy', 'localized trailing columns are not interpreted')
  assert.equal(parseTasklistCsv('"explorer.exe","123","Sitzung","1","1.234 K"'), 'clear')
  assert.equal(parseTasklistCsv('"agy.exe","123"'), 'unavailable', 'a truncated two-column row fails closed')
  assert.equal(parseTasklistCsv('"agy.exe","123","Console","1"'), 'unavailable', 'a truncated four-column row fails closed')
  assert.equal(windowsScan({ status: 0, stdout: `${TASKLIST_CLEAR}"agy.exe","91","Console","1","1 K"`, stderr: '', signal: null }).occupancy, 'busy')
})

test('Windows admission runs trusted System32 tasklist.exe without a shell and with bounds', () => {
  const { occupancy, calls } = windowsScan(undefined, {
    env: { systemroot: 'C:/Windows' },
    timeoutMs: 1234,
    maxBytes: 2048,
  })
  assert.equal(occupancy, 'clear')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'C:\\Windows\\System32\\tasklist.exe')
  assert.deepEqual(calls[0].args, ['/FO', 'CSV', '/NH'])
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.windowsHide, true)
  assert.equal(calls[0].options.timeout, 1234)
  assert.equal(calls[0].options.maxBuffer, 2048)
})

test('Windows admission fails closed on untrusted roots, failed scans, oversize or malformed output', () => {
  for (const env of [{}, { SystemRoot: '' }, { SystemRoot: 'Windows' }, { SystemRoot: '\\Windows' },
    { SystemRoot: 'C:Windows' }, { SystemRoot: '\\\\server\\share' }, { SystemRoot: '\\\\?\\C:\\Windows' }]) {
    assert.equal(nativeAgyOccupancy({ platform: 'win32', env, spawn: () => ({ status: 0, stdout: TASKLIST_CLEAR }) }), 'unavailable')
  }
  const cases = [
    { status: 1, stdout: TASKLIST_CLEAR, stderr: '', signal: null },
    { status: 0, stdout: TASKLIST_CLEAR, stderr: '', signal: 'SIGTERM' },
    { status: 0, stdout: TASKLIST_CLEAR, stderr: 'access denied', signal: null },
    { status: 0, stdout: TASKLIST_CLEAR, stderr: '', signal: null, error: new Error('ETIMEDOUT') },
    { status: 0, stdout: Buffer.from(TASKLIST_CLEAR), stderr: '', signal: null },
    { status: 0, stdout: 'not csv', stderr: '', signal: null },
    { status: 0, stdout: '', stderr: '', signal: null },
    { status: 0, stdout: 'agy.exe","91","Console","1","1 K"', stderr: '', signal: null },
    { status: 0, stdout: '"agy.exe","not-a-pid","Console","1","1 K"', stderr: '', signal: null },
  ]
  for (const result of cases) assert.equal(windowsScan(result).occupancy, 'unavailable', JSON.stringify(result))
  assert.equal(windowsScan({ status: 0, stdout: TASKLIST_CLEAR, stderr: '', signal: null }, { maxBytes: 8 }).occupancy, 'unavailable')
  assert.equal(windowsScan(undefined, { timeoutMs: 30001 }).occupancy, 'unavailable', 'the scan deadline stays bounded')
  assert.equal(windowsScan(undefined, { timeoutMs: Number.POSITIVE_INFINITY }).occupancy, 'unavailable')
  assert.equal(nativeAgyOccupancy({
    platform: 'win32', env: { SystemRoot: 'C:\\Windows' },
    spawn: () => { throw new Error('spawn failed') },
  }), 'unavailable')
  assert.equal(parseTasklistCsv(null), 'unavailable')
  assert.equal(parseTasklistCsv('"" ,"1"'), 'unavailable')
})

test('a Windows scan drives the same single-slot lease, and an unknown scan stays closed', () => {
  const clear = new AgentProcessGate(() => windowsScan().occupancy)
  const slot = clear.tryAcquire()
  assert.equal(typeof slot.release, 'function')
  assert.equal(clear.held, true)
  assert.equal(clear.tryAcquire().code, 'busy', 'the resident lease still wins over a fresh scan')
  slot.release()
  assert.equal(clear.held, false)

  const unknown = new AgentProcessGate(() => nativeAgyOccupancy({ platform: 'win32', env: {} }))
  assert.equal(unknown.tryAcquire().code, 'process-check-unavailable')
  assert.equal(unknown.held, false)
})

test('a fresh module evaluation reuses the same Host lease', async () => {
  const reloaded = await import('../host/process-gate.js?reload-test')
  assert.equal(reloaded.hostAgentProcessGate(), hostAgentProcessGate())
})

test('a reloaded chat cannot start before the old ACP fixture exits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-reload-'))
  const gate = new AgentProcessGate()
  const chat = name => new AntigravityChat(normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${join(dir, name)}`, '--exit-delay=350'] },
  }), undefined, null, null, null, null, gate)
  const old = chat('old.json')
  const fresh = chat('fresh.json')
  try {
    assert.equal((await old.connect()).ok, true)
    old.dispose()
    assert.equal((await fresh.connect()).error.code, 'busy')
    const adopted = await eventually(() => fresh.connect(), value => value.ok === true)
    assert.equal(adopted.ok, true)
  } finally {
    old.dispose()
    fresh.dispose()
    const acquired = await eventually(() => gate.tryAcquire(), value => value.release !== undefined)
    acquired.release()
    await rm(dir, { recursive: true, force: true })
  }
})

test('launch admission rejects known foreign agy and an unknown process scan before spawning', async () => {
  let occupancy = 'busy'
  const gate = new AgentProcessGate(() => occupancy)
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }), undefined, null, null, null, null, gate)
  try {
    assert.equal((await chat.connect()).error.code, 'busy')
    assert.equal((await chat.listSessions()).error.code, 'busy')
    assert.equal((await chat.resumeSession(undefined, 'same-native-id')).error.code, 'busy')
    assert.equal(chat.getProcessActive(), false)
    occupancy = 'unavailable'
    assert.equal((await chat.connect()).error.code, 'process-check-unavailable')
    assert.equal(chat.getProcessActive(), false)
  } finally {
    chat.dispose()
  }
})

test('read-only quota reads run alongside an active ACP session without blocking the exit lease', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-quota-lock-'))
  const gate = new AgentProcessGate()
  let finishQuota
  let started = 0
  const quota = new QuotaService({
    mode: 'real', enabled: true, executable: '/not-a-real-agent',
    runner: async () => {
      started++
      await new Promise(resolve => { finishQuota = resolve })
      return QUOTA_SAMPLE
    },
  })
  const owner = new AntigravityChat(normalizeConfig({ mode: 'offline' }), undefined, null, null, quota, null, gate)
  const other = new AntigravityChat(normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${join(dir, 'other.json')}`, '--exit-delay=250'] },
  }), undefined, null, null, null, null, gate)
  try {
    assert.equal((await other.connect()).ok, true)
    const concurrentRefresh = owner.getUsage(true)
    await eventually(() => started, count => count === 1)
    finishQuota()
    assert.equal((await concurrentRefresh).ok, true)
    other.disconnect()
    const slot = await eventually(() => gate.tryAcquire(), value => value.release !== undefined)
    slot.release()
  } finally {
    finishQuota?.()
    owner.dispose()
    other.dispose()
    const slot = await eventually(() => gate.tryAcquire(), value => value.release !== undefined)
    slot.release()
    await rm(dir, { recursive: true, force: true })
  }
})
