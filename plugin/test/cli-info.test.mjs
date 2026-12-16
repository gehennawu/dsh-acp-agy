import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * The installed-CLI facts never spawn anything in these tests: the stat and
 * runner seams stand in for the filesystem and the `--version` print.
 */
import { CliInfoService, DEFAULT_VERSION_TIMEOUT_MS, parseVersionOutput } from '../host/cli-info.js'

const MTIME = Date.parse('2026-11-29T13:56:13.234Z')

test('version output is the first dotted version on the first line, or nothing', () => {
  assert.equal(parseVersionOutput('1.5.20\n'), '1.5.20')
  assert.equal(parseVersionOutput('agy version 1.5.20'), '1.5.20')
  assert.equal(parseVersionOutput('v1.5.20-beta.1\r\nextra'), '1.5.20-beta.1')
  assert.equal(parseVersionOutput('not a version'), null)
  assert.equal(parseVersionOutput('{"version": "x"}'), null)
  assert.equal(parseVersionOutput(''), null)
  assert.equal(parseVersionOutput(null), null)
  assert.equal(parseVersionOutput(undefined), null)
  assert.equal(parseVersionOutput('banner\n1.5.20'), null, 'later lines are not consulted')
})

test('facts come from the binary; the version arrives on a later read', async () => {
  const calls = []
  const service = new CliInfoService({
    executable: '/opt/agy',
    stat: path => ({ mtimeMs: MTIME }),
    runner: async options => {
      calls.push(options)
      return { stdout: '1.5.20\n' }
    },
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  })
  const first = service.read()
  assert.deepEqual(first, { path: '/opt/agy', installedAt: new Date(MTIME).toISOString(), installedVersion: null })
  await new Promise(resolve => setImmediate(resolve))
  const second = service.read()
  assert.equal(second.installedVersion, '1.5.20')
  assert.equal(second.installedAt, new Date(MTIME).toISOString())
  service.read()
  assert.equal(calls.length, 1, 'one probe per binary modification time')
  assert.equal(calls[0].args.join(' '), '--version')
  assert.equal(calls[0].executable, '/opt/agy')
  assert.equal(calls[0].timeoutMs, DEFAULT_VERSION_TIMEOUT_MS)
  assert.deepEqual(calls[0].env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, 'the probe inherits the launch environment')
})

test('a self-update re-probes once the modification time changes', async () => {
  let mtimeMs = MTIME
  let stdout = '1.5.20\n'
  let probes = 0
  const service = new CliInfoService({
    executable: '/opt/agy',
    stat: () => ({ mtimeMs }),
    runner: async () => {
      probes += 1
      return { stdout }
    },
  })
  service.read()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.read().installedVersion, '1.5.20')
  mtimeMs = MTIME + 1000
  stdout = '1.5.21\n'
  assert.equal(service.read().installedVersion, null, 'the old version is not shown for the new binary')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.read().installedVersion, '1.5.21')
  assert.equal(service.read().installedAt, new Date(MTIME + 1000).toISOString())
  assert.equal(probes, 2)
})

test('a failed probe shows nothing and retries only after the cooldown', async () => {
  let clock = 1000
  let probes = 0
  const service = new CliInfoService({
    executable: '/opt/agy',
    stat: () => ({ mtimeMs: MTIME }),
    runner: async () => {
      probes += 1
      throw new Error('usage command timed out')
    },
    now: () => clock,
  })
  service.read()
  await new Promise(resolve => setImmediate(resolve))
  const after = service.read()
  assert.equal(after.installedVersion, null)
  assert.equal(after.installedAt, new Date(MTIME).toISOString(), 'the install time does not depend on the probe')
  assert.equal(probes, 1, 'no tight retry loop')
  clock += 59 * 1000
  service.read()
  assert.equal(probes, 1)
  clock += 2000
  service.read()
  assert.equal(probes, 2, 'the cooldown has passed')
})

test('offline mode, a relative path and a missing binary invent nothing', () => {
  const offline = new CliInfoService({ executable: null, runner: () => { throw new Error('must not run') } })
  assert.deepEqual(offline.read(), { path: null, installedAt: null, installedVersion: null })
  const relative = new CliInfoService({ executable: 'agy', runner: () => { throw new Error('must not run') } })
  assert.deepEqual(relative.read(), { path: null, installedAt: null, installedVersion: null })
  const missing = new CliInfoService({ executable: '/opt/agy', stat: () => { throw new Error('ENOENT') }, runner: () => { throw new Error('must not run') } })
  assert.deepEqual(missing.read(), { path: '/opt/agy', installedAt: null, installedVersion: null })
})

test('version probes honor process admission and are cancelled on dispose', async () => {
  let now = 0
  let blocked = true
  let started = 0
  let aborted = false
  const service = new CliInfoService({
    executable: '/opt/agy', stat: () => ({ mtimeMs: MTIME }), now: () => now,
    runExclusive: task => {
      if (blocked) throw new Error('an agent is running')
      return task()
    },
    runner: ({ signal }) => new Promise((resolve, reject) => {
      started++
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason) }, { once: true })
    }),
  })
  service.read()
  assert.equal(started, 0)
  blocked = false
  now = 61000
  service.read()
  assert.equal(started, 1)
  service.dispose()
  assert.equal(aborted, true)
  await new Promise(resolve => setImmediate(resolve))
  now += 61000
  service.read()
  assert.equal(started, 1)
})

test('invalidate and ensure re-probe immediately without waiting for cooldown', async () => {
  let version = '1.5.23'
  let probes = 0
  const service = new CliInfoService({
    executable: '/opt/agy',
    stat: () => ({ mtimeMs: MTIME }),
    runner: async () => {
      probes += 1
      return { stdout: `${version}\n` }
    },
  })
  const first = await service.ensure()
  assert.equal(first.installedVersion, '1.5.23')
  assert.equal(probes, 1)

  version = '1.5.24'
  service.invalidate()
  assert.equal(service.read().installedVersion, null)
  const second = await service.ensure()
  assert.equal(second.installedVersion, '1.5.24')
  assert.equal(probes, 2)
})
