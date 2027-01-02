/**
 * Account-quota parser, service and route tests.
 *
 * The real `agy` is never run here: parsing, caching, gating and cancellation
 * use fake runners, while the child-process tests start a small Node stand-in
 * with `process.execPath` and kill it. No CLI, request or credential is touched.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import {
  DEFAULT_USAGE_MIN_READ_INTERVAL_MS,
  QuotaService,
  USAGE_ARGS,
  USAGE_DATA_UNAVAILABLE_CODE,
  USAGE_FORMAT_UNSUPPORTED_CODE,
  parseUsageResponse,
  parseUsageRow,
  redactUsageMessage,
  runBoundedCliCommand,
} from '../host/quota.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

/** A well-formed CLI envelope with two groups and one malformed row. */
const GOOD_OUTPUT = JSON.stringify({
  command: { name: 'usage' },
  usage: { total_tokens: 0 },
  response: [
    'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-03T07:15:35Z',
    'Gemini Models\tFive Hour Limit Remaining\t42%\t2026-11-26T19:53:21Z',
    'Claude  \t  Weekly Limit Remaining \t 7 % \t 2026-12-01T00:00:00Z ',
    'not a quota row at all',
    'Broken\tWeekly Limit Remaining\t150%\t2026-12-01T00:00:00Z',
  ].join('\n'),
})

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @returns {Promise<unknown>} the truthy value.
 */
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition was not met')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Build an enabled real-mode service with a fake runner.
 * @param {object} [overrides] - service seams.
 * @returns {QuotaService} service under test.
 */
function realService(overrides = {}) {
  return new QuotaService({
    mode: 'real',
    enabled: true,
    executable: '/opt/agy',
    minReadIntervalMs: 0,
    ...overrides,
  })
}

/**
 * Serve the registered chat routes over a real HTTP listener.
 * @param {AntigravityChat} chat - chat state machine.
 * @param {object} config - normalized config.
 * @returns {Promise<{base: string, get: Function, post: Function, close: Function}>} running app.
 */
async function startApp(chat, config) {
  const routes = new Map()
  let disposed = false
  const dispose = registerChatRoutes({
    webServer: {
      register(route) {
        assert.equal(route.kind, 'exact')
        assert.equal(routes.has(route.path), false, `duplicate route ${route.path}`)
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }, chat, config)
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const handler = routes.get(path)
    if (handler === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${ROUTE_BASE}`
  return {
    base,
    async get(path) {
      return (await fetch(`${base}/${path}`)).json()
    },
    async post(path, payload) {
      return (await fetch(`${base}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })).json()
    },
    async close() {
      if (disposed) return
      disposed = true
      dispose()
      assert.equal(routes.size, 0)
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(() => resolve()))
      chat.dispose()
    },
  }
}

test('the official query form is used and there is no legacy fallback', () => {
  assert.deepEqual([...USAGE_ARGS], ['usage', '--output-format', 'json'])
  assert.equal(USAGE_ARGS.includes('-p'), false)
  assert.equal(DEFAULT_USAGE_MIN_READ_INTERVAL_MS, 30000)
})

test('quota rows parse into groups and malformed rows are ignored', () => {
  const groups = parseUsageResponse(GOOD_OUTPUT)
  assert.deepEqual(groups, [
    {
      name: 'Gemini Models',
      weekly: { remainingPercent: 100, resetsAt: '2026-12-03T07:15:35Z' },
      fiveHour: { remainingPercent: 42, resetsAt: '2026-11-26T19:53:21Z' },
    },
    {
      name: 'Claude',
      weekly: { remainingPercent: 7, resetsAt: '2026-12-01T00:00:00Z' },
      fiveHour: null,
    },
  ])
  assert.deepEqual(parseUsageRow('Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-03T07:15:35Z'), {
    name: 'Gemini Models', kind: 'Weekly', remainingPercent: 100, resetsAt: '2026-12-03T07:15:35Z',
  })
  assert.equal(parseUsageRow('Broken\tWeekly Limit Remaining\t150%\t2026-12-01T00:00:00Z'), null)
  assert.equal(parseUsageRow('no tabs at all'), null)
  assert.throws(() => parseUsageResponse('not json'), /not valid JSON/)
  assert.throws(() => parseUsageResponse('{"command":{}}'), /no response text/)
})

test('explicit shared pool notices are non-metered, deduplicated and never echoed', () => {
  const parse = response => parseUsageResponse(JSON.stringify({ response, num_turns: 0 }))
  const pool = { name: '', shared: true, weekly: null, fiveHour: null }
  const notice = 'Google Workspace\tQuota is shared across your organization.'
  assert.deepEqual(parse(`${notice}\nShared pool: private@example.org`), [pool])
  assert.deepEqual(parse('共享额度池'), [pool])
  const row = 'Gemini\tWeekly Limit Remaining\t20%\t2026-12-18T00:00:00Z'
  assert.deepEqual(parse(`${notice}\n${row}`), [...parse(row), pool])
  for (const text of ['Google Workspace', 'Shared pool unavailable', 'Quota is not shared', 'Shared pool\tWeekly Limit Remaining\t999%\tbad']) {
    assert.throws(() => parse(text), error => error.code === USAGE_FORMAT_UNSUPPORTED_CODE)
  }
  assert.throws(() => parse(`${notice}\nquota info unavailable`), /quota info unavailable/)
})

test('an answer with no recognizable quota row is an unsupported format, not an empty snapshot', () => {
  // A heading-only or free-text answer must never be read as "this account has
  // no plans": caching an empty list would erase the last good snapshot.
  for (const response of ['', '\nunknown line\n', 'Usage\nModel\tWindow\tRemaining\tResets']) {
    assert.throws(
      () => parseUsageResponse(JSON.stringify({ response })),
      error => error.code === USAGE_FORMAT_UNSUPPORTED_CODE && /no recognizable quota rows/.test(error.message),
      `response ${JSON.stringify(response)}`,
    )
  }
  // The JSON envelope itself must still be the shape the parser accepts.
  for (const stdout of ['not json', '{"command":{}}', 'null', '[]']) {
    assert.throws(
      () => parseUsageResponse(stdout),
      error => error.code === USAGE_FORMAT_UNSUPPORTED_CODE,
      `stdout ${stdout}`,
    )
  }
  // Recognized rows next to headings, blank lines and wrapper prose still parse:
  // only a fully unreadable answer is refused.
  const mixed = JSON.stringify({
    response: [
      'Usage',
      'Model\tWindow\tRemaining\tResets',
      '',
      'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-03T07:15:35Z',
      'note: values are approximate',
      'Claude\tFive Hour Limit Remaining\t42%\t2026-11-26T19:53:21Z',
    ].join('\n'),
  })
  assert.deepEqual(parseUsageResponse(mixed), [
    {
      name: 'Gemini Models',
      weekly: { remainingPercent: 100, resetsAt: '2026-12-03T07:15:35Z' },
      fiveHour: null,
    },
    {
      name: 'Claude',
      weekly: null,
      fiveHour: { remainingPercent: 42, resetsAt: '2026-11-26T19:53:21Z' },
    },
  ])
})

test('a nonzero turn or token counter refuses the quota snapshot', () => {
  const response = 'Gemini Models\tFive Hour Limit Remaining\t42%\t2026-11-26T19:53:21Z'
  assert.throws(
    () => parseUsageResponse(JSON.stringify({ usage: { total_tokens: 7 }, response })),
    /nonzero usage\.total_tokens/,
  )
  assert.throws(
    () => parseUsageResponse(JSON.stringify({ num_turns: 1, response })),
    /nonzero num_turns/,
  )
  assert.throws(
    () => parseUsageResponse(JSON.stringify({ totalTokens: 3, response })),
    /nonzero totalTokens/,
  )
  // A zero or absent counter is the expected local-slash-command shape.
  assert.deepEqual(parseUsageResponse(JSON.stringify({ usage: { total_tokens: 0 }, response })).length, 1)
  assert.deepEqual(parseUsageResponse(JSON.stringify({ response })).length, 1)
})

test('quota is gated to enabled real mode with an absolute executable', async () => {
  for (const options of [
    { mode: 'offline', enabled: true, executable: '/opt/agy' },
    { mode: 'real', enabled: false, executable: '/opt/agy' },
    { mode: 'real', enabled: true, executable: 'agy' },
    { mode: 'real', enabled: true, executable: null },
  ]) {
    let calls = 0
    const service = new QuotaService({
      ...options,
      minReadIntervalMs: 0,
      runner: async () => { calls += 1; return { stdout: GOOD_OUTPUT } },
    })
    const result = await service.get()
    assert.equal(result.ok, false, JSON.stringify(options))
    assert.equal(result.error.code, 'usage-unavailable')
    assert.equal(calls, 0, 'a gated service never starts a child')
    assert.equal(typeof result.error.message, 'string')
  }
})

test('the service passes the official args, merged env, cwd and an abort signal', async () => {
  let seen = null
  const config = normalizeConfig({
    mode: 'real',
    real: { enabled: true, command: '/opt/agy', env: { DSH_QUOTA_PROBE: '1' }, workingDirectory: '/tmp/quota-work' },
    sessionWorkingDirectory: '/tmp/session',
  })
  const service = new QuotaService({
    mode: config.mode,
    enabled: config.real.enabled,
    executable: config.real.command,
    env: { ...process.env, ...config.real.env },
    cwd: config.real.workingDirectory,
    minReadIntervalMs: 0,
    runner: async options => {
      seen = options
      return { stdout: GOOD_OUTPUT }
    },
  })
  const result = await service.get()
  assert.equal(result.ok, true)
  assert.equal(seen.executable, '/opt/agy')
  assert.deepEqual(seen.args, ['usage', '--output-format', 'json'])
  assert.equal(seen.cwd, '/tmp/quota-work')
  assert.equal(seen.env.DSH_QUOTA_PROBE, '1')
  assert.equal(seen.signal instanceof AbortSignal, true)
  assert.equal(seen.timeoutMs > 0, true)
})

test('the service caches for five minutes, coalesces one child and refreshes past the cache', async () => {
  let clock = 1000
  let calls = 0
  let release = null
  const service = realService({
    runner: () => {
      calls += 1
      return new Promise(resolve => { release = resolve })
    },
    now: () => clock,
    cacheMs: 5000,
  })

  const first = service.get()
  const second = service.get()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls, 1, 'two concurrent callers share one query')
  release({ stdout: GOOD_OUTPUT })
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.ok, true)
  assert.equal(a.value.stale, false)
  assert.deepEqual(a.value.groups, b.value.groups)
  assert.equal(typeof a.value.fetchedAt, 'string')

  clock = 2000
  await service.get()
  assert.equal(calls, 1, 'a cached read does not run the CLI')

  const refreshed = service.get({ refresh: true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls, 2, 'refresh bypasses the success cache')
  release({ stdout: GOOD_OUTPUT })
  assert.equal((await refreshed).ok, true)
})

test('a forced refresh cannot bypass the minimum interval after a success', async () => {
  let clock = 1000
  let calls = 0
  const service = realService({
    runner: async () => { calls += 1; return { stdout: GOOD_OUTPUT } },
    now: () => clock,
    cacheMs: 5000,
    minReadIntervalMs: 30000,
  })
  const first = await service.get()
  assert.equal(calls, 1)
  assert.equal(first.ok, true)

  clock = 2000
  const forced = await service.get({ refresh: true })
  assert.equal(calls, 1, 'the forced refresh is held by the success interval')
  assert.equal(forced.ok, true)
  assert.equal(forced.value.stale, false, 'a fresh cached forced result stays fresh')
  assert.equal(forced.value.fetchedAt, first.value.fetchedAt)
  assert.equal(forced.error, undefined)

  clock = 31001
  const later = await service.get({ refresh: true })
  assert.equal(calls, 2, 'the interval has passed')
  assert.equal(later.ok, true)
})

test('a failed refresh serves the last good snapshot as stale; a first failure is usage-failed', async () => {
  let clock = 1000
  let fail = false
  let calls = 0
  const secret = 'A'.repeat(64)
  const service = realService({
    runner: async () => {
      calls += 1
      if (fail) throw new Error(`wrapper failed with token ${secret}`)
      return { stdout: GOOD_OUTPUT }
    },
    now: () => clock,
    cacheMs: 5000,
    minReadIntervalMs: 30000,
  })
  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(first.value.stale, false)

  clock = 31001
  fail = true
  const stale = await service.get({ refresh: true })
  assert.equal(stale.ok, true)
  assert.equal(stale.value.stale, true)
  assert.deepEqual(stale.value.groups, first.value.groups)
  assert.equal(stale.value.fetchedAt, first.value.fetchedAt)
  assert.equal(calls, 2)

  const empty = realService({
    runner: async () => { throw new Error(`nope ${secret}`) },
    now: () => 1000,
  })
  const failed = await empty.get()
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'usage-failed')
  assert.equal(failed.error.message.includes(secret), false)
  assert.match(failed.error.message, /<redacted>/)
})

test('a failure cooldown blocks a forced refresh and keeps stale facts', async () => {
  let clock = 1000
  let calls = 0
  let fail = false
  const service = realService({
    runner: async () => {
      calls += 1
      if (fail) throw new Error('CLI failed')
      return { stdout: GOOD_OUTPUT }
    },
    now: () => clock,
    cacheMs: 5000,
    minReadIntervalMs: 30000,
  })
  const first = await service.get()
  clock = 31001
  fail = true
  const failed = await service.get({ refresh: true })
  assert.equal(failed.ok, true)
  assert.equal(failed.value.stale, true)
  assert.equal(calls, 2)

  clock = 32000
  const cooling = await service.get({ refresh: true })
  assert.equal(calls, 2, 'a forced refresh does not bypass the failure cooldown')
  assert.equal(cooling.ok, true)
  assert.equal(cooling.value.stale, true)
  assert.equal(cooling.value.fetchedAt, first.value.fetchedAt)

  const empty = realService({
    runner: async () => { calls += 1; throw new Error('no snapshot') },
    now: () => 1000,
    minReadIntervalMs: 30000,
  })
  const denied = await empty.get()
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'usage-failed')
  const cooled = await empty.get({ refresh: true })
  assert.equal(cooled.ok, false)
  assert.equal(cooled.error.code, 'usage-cooldown')
})

test('an unrecognized answer after a good snapshot is a typed failure that keeps the old numbers', async () => {
  let clock = 1000
  let calls = 0
  let stdout = GOOD_OUTPUT
  const service = realService({
    runner: async () => { calls += 1; return { stdout } },
    now: () => clock,
    cacheMs: 5000,
    minReadIntervalMs: 30000,
  })
  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(first.value.stale, false)

  // The CLI now answers with a well-formed envelope whose response holds only a
  // heading: the previously reported bug replaced the cache with a fresh [].
  clock = 31001
  stdout = JSON.stringify({ command: { name: 'usage' }, usage: { total_tokens: 0 }, response: 'Usage\nModel\tWindow\tRemaining\tResets' })
  const changed = await service.get({ refresh: true })
  assert.equal(calls, 2)
  assert.equal(changed.ok, false, 'a changed answer shape is not a quiet stale success')
  assert.equal(changed.error.code, USAGE_FORMAT_UNSUPPORTED_CODE)
  assert.match(changed.error.message, /no recognizable quota rows/)
  assert.equal(changed.value.stale, true)
  assert.deepEqual(changed.value.groups, first.value.groups)
  assert.equal(changed.value.fetchedAt, first.value.fetchedAt)

  // The empty result never reached the cache: a plain read inside the cooldown
  // still reports the same reason and the same stale facts, with no new child.
  clock = 32000
  const cooling = await service.get()
  assert.equal(calls, 2, 'the cooldown still bounds real reads')
  assert.equal(cooling.ok, false)
  assert.equal(cooling.error.code, USAGE_FORMAT_UNSUPPORTED_CODE, 'the real reason survives the cooldown')
  assert.deepEqual(cooling.value.groups, first.value.groups)
  assert.equal(cooling.value.fetchedAt, first.value.fetchedAt)

  // A recovered CLI restores fresh numbers; the cooldown is not a dead end.
  clock = 62002
  stdout = GOOD_OUTPUT
  const recovered = await service.get({ refresh: true })
  assert.equal(calls, 3)
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value.stale, false)
  assert.deepEqual(recovered.value.groups, first.value.groups)
  assert.equal(recovered.value.fetchedAt !== first.value.fetchedAt, true)
})

test('a first read with an unrecognized answer is usage-format-unsupported and cools down', async () => {
  let clock = 1000
  let calls = 0
  const service = realService({
    runner: async () => { calls += 1; return { stdout: JSON.stringify({ response: 'no table here' }) } },
    now: () => clock,
    minReadIntervalMs: 30000,
  })
  const first = await service.get()
  assert.equal(first.ok, false)
  assert.equal(first.error.code, USAGE_FORMAT_UNSUPPORTED_CODE)
  assert.equal(first.value, undefined, 'there is no last good snapshot to attach')
  assert.equal(calls, 1)

  clock = 2000
  const cooling = await service.get({ refresh: true })
  assert.equal(calls, 1, 'the cooldown still blocks a second child')
  assert.equal(cooling.ok, false)
  assert.equal(cooling.error.code, USAGE_FORMAT_UNSUPPORTED_CODE, 'the real reason survives the cooldown')
})

test('invalid JSON is usage-format-unsupported while a consumed model turn stays usage-failed', async () => {
  const broken = realService({
    runner: async () => ({ stdout: 'not json' }),
    now: () => 1000,
  })
  const unreadable = await broken.get()
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.error.code, USAGE_FORMAT_UNSUPPORTED_CODE)
  assert.match(unreadable.error.message, /not valid JSON/)

  // A understood envelope that consumed a turn is a different refusal: the
  // existing usage-failed policy path is unchanged.
  const consumed = realService({
    runner: async () => ({
      stdout: JSON.stringify({
        num_turns: 1,
        response: 'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-03T07:15:35Z',
      }),
    }),
    now: () => 1000,
  })
  const refused = await consumed.get()
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'usage-failed')
  assert.match(refused.error.message, /nonzero num_turns/)
})

test('a guard refusal before the child starts keeps busy and does not arm a cooldown', async () => {
  let calls = 0
  const busy = Object.assign(new Error('End the active Antigravity session first.'), { code: 'busy' })
  const service = realService({
    runExclusive: async () => { throw busy },
    runner: async () => { calls += 1; return { stdout: GOOD_OUTPUT } },
    now: () => 1000,
  })
  const denied = await service.get({ refresh: true })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'busy', 'the guard code is preserved')
  assert.match(denied.error.message, /active Antigravity session/)
  assert.equal(calls, 0, 'no child was started')

  // No query was spent, so the next call must reach the guard again at once.
  const retried = await service.get({ refresh: true, runExclusive: task => task() })
  assert.equal(retried.ok, true)
  assert.equal(calls, 1)
})

test('a guard refusal with a last-good snapshot returns the code plus stale facts', async () => {
  let calls = 0
  const service = realService({
    runExclusive: async () => {
      throw Object.assign(new Error('another ACP child is active'), { code: 'busy' })
    },
    runner: async () => { calls += 1; return { stdout: GOOD_OUTPUT } },
    now: () => 1000,
  })
  const seeded = await service.get({ runExclusive: task => task() })
  assert.equal(seeded.ok, true)
  const denied = await service.get({ refresh: true })
  assert.equal(calls, 1, 'the busy guard prevented a second query')
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'busy')
  assert.equal(denied.value.stale, true)
  assert.deepEqual(denied.value.groups, seeded.value.groups)
})

test('a process-check-unavailable guard error is surfaced, not flattened', async () => {
  const service = realService({
    runExclusive: async () => {
      throw Object.assign(new Error('cannot list Antigravity processes'), { code: 'process-check-unavailable' })
    },
    runner: async () => { throw new Error('must not run') },
  })
  const result = await service.get()
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'process-check-unavailable')
})

test('dispose is idempotent and reports disposed afterwards', async () => {
  const service = realService({
    runner: async () => ({ stdout: GOOD_OUTPUT }),
    now: () => 1000,
  })
  await service.dispose()
  assert.equal(await service.dispose(), undefined)
  const result = await service.get()
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'disposed')
})

test('the CLI child is killed when it exceeds the timeout', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-quota-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const marker = join(root, 'killed.txt')
  const script = `import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(marker)}, 'killed'); process.exit(0) })
setInterval(() => {}, 1000)
`
  await assert.rejects(
    runBoundedCliCommand({ executable: process.execPath, args: ['--input-type=module', '-e', script], timeoutMs: 600, maxStdoutBytes: 1024 }),
    /timed out after 600 ms/,
  )
  await waitFor(() => existsSync(marker))
})

test('dispose cancels an in-flight child and waits for its exit', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-quota-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const started = join(root, 'started.txt')
  const killed = join(root, 'killed.txt')
  const script = `const { writeFileSync } = require('node:fs')
writeFileSync(${JSON.stringify(started)}, 'started')
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(killed)}, 'killed'); process.exit(0) })
setInterval(() => {}, 1000)
`
  const service = realService({
    executable: process.execPath,
    runner: options => runBoundedCliCommand({ ...options, args: ['-e', script], timeoutMs: 60000 }),
    minReadIntervalMs: 0,
    timeoutMs: 60000,
  })
  const pending = service.get({ refresh: true })
  await waitFor(() => existsSync(started))
  const disposal = service.dispose()
  const outcome = await pending
  await disposal
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'disposed')
  assert.equal(existsSync(killed), true, 'the child observed the abort and exited before dispose resolved')
})

test('the runner settles on process exit even when an inherited stdio pipe stays open', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-quota-')))
  const pidFile = join(root, 'grandchild.pid')
  let grandchildPid = null
  t.after(() => {
    if (grandchildPid === null && existsSync(pidFile)) {
      try { grandchildPid = Number(readFileSync(pidFile, 'utf8')) } catch { grandchildPid = null }
    }
    if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
      try { process.kill(grandchildPid, 'SIGKILL') } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true })
  })
  const script = `const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] })
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
process.stdout.write('held-open')
process.exit(0)
`
  const startedAt = Date.now()
  const result = await runBoundedCliCommand({
    executable: process.execPath,
    args: ['-e', script],
    timeoutMs: 5000,
    maxStdoutBytes: 4096,
  })
  const elapsed = Date.now() - startedAt
  assert.equal(result.stdout, 'held-open')
  assert.equal(elapsed < 3000, true, 'the exit barrier is not held by an inherited pipe')
  await waitFor(() => existsSync(pidFile))
  grandchildPid = Number(readFileSync(pidFile, 'utf8'))
})

test('long token-like runs are redacted from diagnostics', () => {
  const message = redactUsageMessage(`failed ${'B'.repeat(40)} Bearer abc.def-ghi_jkl`)
  assert.equal(message.includes('B'.repeat(40)), false)
  assert.equal(message.includes('abc.def-ghi_jkl'), false)
  assert.equal(message.includes('<redacted>'), true)
})

test('GET /usage returns the documented shape and ?refresh=1 reaches the service', async t => {
  const config = normalizeConfig({ mode: 'offline' })
  const calls = []
  const quota = {
    async get({ refresh, runExclusive }) {
      calls.push({ refresh, guarded: typeof runExclusive === 'function' })
      return {
        ok: true,
        value: {
          groups: [{
            name: 'Gemini Models',
            weekly: { remainingPercent: 100, resetsAt: '2026-12-03T07:15:35Z' },
            fiveHour: { remainingPercent: 42, resetsAt: '2026-11-26T19:53:21Z' },
          }],
          fetchedAt: '2026-11-26T15:00:00.000Z',
          stale: false,
        },
      }
    },
  }
  const chat = new AntigravityChat(config, () => [], null, null, quota)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const body = await app.get('usage')
  assert.equal(body.ok, true)
  assert.deepEqual(body.value, {
    groups: [{
      name: 'Gemini Models',
      weekly: { remainingPercent: 100, resetsAt: '2026-12-03T07:15:35Z' },
      fiveHour: { remainingPercent: 42, resetsAt: '2026-11-26T19:53:21Z' },
    }],
    fetchedAt: '2026-11-26T15:00:00.000Z',
    stale: false,
  })
  await app.get('usage?refresh=1')
  assert.deepEqual(calls, [
    { refresh: false, guarded: false },
    { refresh: true, guarded: false },
  ])

  const wrong = await fetch(`${app.base}/usage`, { method: 'PUT', body: '{}' })
  assert.equal(wrong.status, 405)
  assert.equal(wrong.headers.get('allow'), 'GET, HEAD, POST')
})

test('an offline chat reports quota unavailable without starting a child', async () => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  try {
    const result = await chat.getUsage(true)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'usage-unavailable')
  } finally {
    chat.dispose()
  }
})

test('chat.getUsage passes refresh without blocking on the ACP gate and chat.dispose calls quota disposal', async () => {
  let seen = null
  let disposed = 0
  const quota = {
    async get(options) {
      seen = options
      return { ok: true, value: { groups: [], fetchedAt: '2026-01-01T00:00:00.000Z', stale: false } }
    },
    async dispose() { disposed += 1 },
  }
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }), () => [], null, null, quota)
  const result = await chat.getUsage(true)
  assert.equal(result.ok, true)
  assert.equal(seen.refresh, true)
  assert.equal(seen.runExclusive, undefined)
  chat.dispose()
  assert.equal((await chat.getUsage(true)).error.code, 'disposed')
  assert.equal(disposed, 1)
  await new Promise(resolve => setImmediate(resolve))
})

test('the client maps quota-specific error codes to explanatory text', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /const usageErrorMessage = \(code\) => \{/)
  assert.match(source, /code === 'busy'\) return t\('usage\.busy'\)/)
  assert.match(source, /code === 'usage-unavailable'\) return t\('usage\.unavailable'\)/)
  assert.match(source, /code === 'usage-data-unavailable'\) return t\('usage\.dataUnavailable'\)/)
  assert.match(source, /code === 'usage-cooldown'\) return t\('usage\.cooldown'\)/)
  assert.match(source, /code === 'process-check-unavailable'\) return t\('usage\.processCheckUnavailable'\)/)
  assert.match(source, /h\('span', \{ title: view\.error\.code === 'usage-failed' \? view\.error\.message : undefined \}, usageErrorMessage\(view\.error\.code\)\)/)
  assert.match(source, /'usage\.busy': 'Close the active Antigravity session or exit the other Antigravity client \(including any background agy server or --hub\), then refresh\.'/)
  assert.match(source, /'usage\.busy': '请先结束当前 Antigravity 会话，或退出其他 Antigravity 客户端（含后台 agy server 或 --hub），再刷新。'/)
})

test('counted and unavailable quota rows parse cleanly without triggering format-unsupported', async () => {
  const counted = JSON.stringify({
    response: [
      'Gemini Models\tWeekly Limit Remaining\t12 remaining\t2026-12-18T00:00:00Z',
      'Gemini Models\tFive Hour Limit Remaining\tquota info unavailable',
      'Claude\tWeekly Limit Remaining\t0 remaining',
    ].join('\n'),
  })
  assert.deepEqual(parseUsageResponse(counted), [
    {
      name: 'Gemini Models',
      weekly: { remainingPercent: null, remainingCount: 12, resetsAt: '2026-12-18T00:00:00Z' },
      fiveHour: { remainingPercent: null, unavailable: true, resetsAt: null },
    },
    {
      name: 'Claude',
      weekly: { remainingPercent: null, remainingCount: 0, resetsAt: null },
      fiveHour: null,
    },
  ])

  assert.throws(
    () => parseUsageResponse(JSON.stringify({ response: 'quota info unavailable' })),
    error => error.code === USAGE_DATA_UNAVAILABLE_CODE,
  )

  let clock = 1000
  let calls = 0
  const service = realService({
    now: () => clock,
    minReadIntervalMs: 30000,
    runner: async () => {
      calls += 1
      if (calls === 1) return { stdout: GOOD_OUTPUT }
      return { stdout: JSON.stringify({ response: 'Quota info unavailable\n' }) }
    },
  })
  const first = await service.get()
  assert.equal(first.ok, true)
  clock += 31000
  const second = await service.get({ refresh: true })
  assert.equal(second.ok, false)
  assert.equal(second.error.code, USAGE_DATA_UNAVAILABLE_CODE)
  assert.equal(second.value.stale, true)
  assert.equal(second.value.groups.length, 2)

  clock += 5000
  const cooldown = await service.get({ refresh: true })
  assert.equal(calls, 2, 'cooldown holds the typed data-unavailable failure')
  assert.equal(cooldown.ok, false)
  assert.equal(cooldown.error.code, USAGE_DATA_UNAVAILABLE_CODE)
  assert.equal(cooldown.value.stale, true)
})

test('ANSI escapes, control chars and format characters are stripped without breaking tab-delimited rows or appeal URLs', () => {
  const dirtyResponse = [
    '\u001b[32mGemini Models\u001b[0m\tWeekly Limit Remaining\t\u202e88%\u202c\t2026-12-20T00:00:00Z',
    'Claude\u200B\tFive Hour Limit Remaining\t64%\t2026-12-15T06:00:00Z\u0007',
  ].join('\n')
  assert.deepEqual(parseUsageResponse(JSON.stringify({ response: dirtyResponse, num_turns: 0 })), [
    {
      name: 'Gemini Models',
      weekly: { remainingPercent: 88, resetsAt: '2026-12-20T00:00:00Z' },
      fiveHour: null,
    },
    {
      name: 'Claude',
      weekly: null,
      fiveHour: { remainingPercent: 64, resetsAt: '2026-12-15T06:00:00Z' },
    },
  ])

  const redacted = redactUsageMessage(
    '\u001b[31mEligibility required:\u001b[0m \u202everify\u202c at https://support.google.com/accounts/contact/suspended?p=antigravity_appeal\u0007',
  )
  assert.equal(redacted, 'Eligibility required: verify at https://support.google.com/accounts/contact/suspended?p=antigravity_appeal')
})

test('QuotaService.clear drops cached snapshot and failure while preserving read cooldown', async () => {
  let clock = 1000
  let calls = 0
  const service = realService({
    now: () => clock,
    minReadIntervalMs: 30000,
    runner: async () => {
      calls += 1
      return { stdout: GOOD_OUTPUT }
    },
  })
  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(calls, 1)

  service.clear()
  // Within the 30s cooldown, clear() must not bypass rate limiting.
  clock += 5000
  const cooled = await service.get()
  assert.equal(cooled.ok, false)
  assert.equal(cooled.error.code, 'usage-cooldown')
  assert.equal(cooled.value, undefined, 'cleared cache is no longer returned as stale')
  assert.equal(calls, 1)

  // After cooldown passes, the next read fetches a fresh snapshot.
  clock += 26000
  const fresh = await service.get()
  assert.equal(fresh.ok, true)
  assert.equal(calls, 2)
})

test('invalid or stringified nonzero counters are refused and missing counters warn once', async () => {
  const response = 'Gemini Models\tFive Hour Limit Remaining\t42%\t2026-11-26T19:53:21Z'
  assert.throws(
    () => parseUsageResponse(JSON.stringify({ num_turns: '1', response })),
    /nonzero num_turns/,
  )
  assert.throws(
    () => parseUsageResponse(JSON.stringify({ usage: { total_tokens: '5' }, response })),
    /nonzero usage\.total_tokens/,
  )
  assert.throws(
    () => parseUsageResponse(JSON.stringify({ num_turns: 'unknown', response })),
    /invalid num_turns/,
  )
  assert.throws(
    () => parseUsageResponse(JSON.stringify({ num_turns: -1, response })),
    /invalid num_turns/,
  )

  let missingCount = 0
  assert.equal(
    parseUsageResponse(JSON.stringify({ num_turns: 0, response }), { onMissingCounters: () => { missingCount += 1 } }).length,
    1,
  )
  assert.equal(missingCount, 0)

  assert.equal(
    parseUsageResponse(JSON.stringify({ response }), { onMissingCounters: () => { missingCount += 1 } }).length,
    1,
  )
  assert.equal(missingCount, 1)

  const warnings = []
  let clock = 1000
  const service = realService({
    now: () => clock,
    minReadIntervalMs: 0,
    logger: { warn: message => warnings.push(message) },
    runner: async () => ({ stdout: JSON.stringify({ response }) }),
  })
  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /omitted zero-turn\/token counters/)

  clock += 1000
  const second = await service.get({ refresh: true })
  assert.equal(second.ok, true)
  assert.equal(warnings.length, 1, 'missing-counter warning is deduplicated per service instance')
})
