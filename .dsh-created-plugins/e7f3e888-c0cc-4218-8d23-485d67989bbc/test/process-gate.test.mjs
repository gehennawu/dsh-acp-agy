import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { AgentProcessGate, hostAgentProcessGate, nativeAgyOccupancy } from '../host/process-gate.js'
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
  assert.equal(nativeAgyOccupancy({ platform: 'win32' }), 'unavailable')
})

test('a fresh module evaluation reuses the same Host lease', async () => {
  const reloaded = await import('../host/process-gate.js?reload-test')
  assert.equal(reloaded.hostAgentProcessGate(), hostAgentProcessGate())
})

test('a reloaded chat cannot start before the old ACP fixture exits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-reload-'))
  const gate = new AgentProcessGate()
  const chat = name => new AntigravityChat(normalizeConfig({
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
  const chat = new AntigravityChat(normalizeConfig({}), undefined, null, null, null, null, gate)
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
  const owner = new AntigravityChat(normalizeConfig({}), undefined, null, null, quota, null, gate)
  const other = new AntigravityChat(normalizeConfig({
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
