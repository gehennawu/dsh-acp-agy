import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { getEventListeners } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AcpConnection } from '../host/acp-connection.js'

/**
 * Wait for a condition to become true.
 * @param {() => unknown} predicate - condition.
 * @param {number} timeoutMs - maximum wait.
 * @returns {Promise<unknown>} truthy value.
 */
async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition not met before timeout')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** @param {number} pid - process id. @returns {boolean} whether it still exists. */
function alive(pid) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    return error.code === 'EPERM'
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)
      if (state === 'Z' || state === 'X' || state === 'x') return false
    } catch {
      // The process exited between kill(0) and the procfs check.
      return false
    }
  }
  return true
}

/** @param {number} ms - delay. @returns {Promise<void>} timer. */
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/** @param {string} path - pid file. @returns {number} recorded pid. */
function readPid(path) {
  return Number(readFileSync(path, 'utf8'))
}

/**
 * Build a worker tree whose leaf ignores SIGTERM and records its PID only
 * after installing its handler. File presence is therefore a readiness gate,
 * not a race against Node startup.
 * @param {string} pidFile - leaf PID output.
 * @returns {string} worker source.
 */
function stubbornWorker(pidFile) {
  const leaf = `
    process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
    setInterval(() => {}, 10000)
  `
  return `
    const { spawn } = require('node:child_process')
    process.on('SIGTERM', () => {})
    spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], { stdio: 'ignore' })
    setInterval(() => {}, 10000)
  `
}

/**
 * Build a front router that starts one stubborn session worker. When exitCode
 * is set the router leaves immediately, stranding the worker in its group.
 */
function routerScript(pidFile, exitCode) {
  return `
    const { spawn } = require('node:child_process')
    spawn(process.execPath, ['-e', ${JSON.stringify(stubbornWorker(pidFile))}], { stdio: 'ignore' })
    ${exitCode === undefined ? '' : `setTimeout(() => process.exit(${exitCode}), 150)`}
    setInterval(() => {}, 10000)
  `
}

/**
 * Create a connection to a Node script.
 * @param {string} script - inline Node source.
 * @param {(reason: object) => void} [onExit] - exit observer.
 * @returns {AcpConnection} unstarted connection.
 */
function connection(script, onExit) {
  return new AcpConnection({
    command: process.execPath,
    args: ['-e', script],
    cwd: process.cwd(),
    env: { ...process.env },
    onExit,
  })
}

/**
 * An agent that answers fast requests and intentionally never answers slow
 * ones, so a caller can exercise local abort and timeout cleanup.
 * @param {(reason: object) => void} [onExit] - exit observer.
 * @returns {AcpConnection} unstarted connection.
 */
function cancellableConnection(onExit) {
  const script = `
    const readline = require('node:readline')
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line)
      if (message.method !== 'fast') return
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } }) + '\\n')
    })
    setInterval(() => {}, 10000)
  `
  return connection(script, onExit)
}

/** @param {number} pid - process id to clean up. */
function cleanupPid(pid) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

test('close escalates a SIGTERM-ignoring ACP root to SIGKILL', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-acp-ready-'))
  const ready = join(root, 'ready')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const conn = connection(`
    process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready')
    setInterval(() => {}, 10000)
  `)
  t.after(() => conn.close())
  await conn.start()
  await waitFor(() => {
    try { return readFileSync(ready, 'utf8') === 'ready' } catch { return false }
  })
  const pid = conn.pid
  t.after(() => cleanupPid(pid))
  assert.ok(pid > 0)
  conn.close()
  assert.equal(await Promise.race([
    conn.whenExited().then(() => 'exited'),
    delay(600).then(() => 'still-running'),
  ]), 'still-running')
  await conn.whenExited()
  assert.equal(alive(pid), false)
})

test('router exit with a stubborn worker keeps whenExited blocked until the group is gone', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-acp-group-'))
  const pidFile = join(root, 'worker.pid')
  let workerPid = 0
  t.after(() => {
    if (workerPid > 0) cleanupPid(workerPid)
    try {
      const recorded = readPid(pidFile)
      cleanupPid(recorded)
    } catch {
      // Router may not have reached its spawn callback.
    }
    rmSync(root, { recursive: true, force: true })
  })
  const exits = []
  const conn = connection(routerScript(pidFile, undefined), reason => exits.push(reason))
  t.after(() => conn.close())
  await conn.start()
  const rootPid = conn.pid
  workerPid = Number(await waitFor(() => {
    try { return readFileSync(pidFile, 'utf8') } catch { return '' }
  }))
  assert.ok(workerPid > 0)
  conn.close()
  // The router exits promptly, but its worker inherits the private group and
  // deliberately ignores SIGTERM. Root exit alone must not release the gate.
  await waitFor(() => !alive(rootPid))
  assert.equal(alive(workerPid), true)
  assert.equal(await Promise.race([
    conn.whenExited().then(() => 'exited'),
    delay(600).then(() => 'still-running'),
  ]), 'still-running')
  await conn.whenExited()
  assert.equal(alive(workerPid), false)
  assert.deepEqual(exits, [])
})

test('abnormal router exit stops an orphaned worker and reports the root failure', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-acp-crash-'))
  const pidFile = join(root, 'worker.pid')
  let workerPid = 0
  t.after(() => {
    if (workerPid > 0) cleanupPid(workerPid)
    rmSync(root, { recursive: true, force: true })
  })
  const exits = []
  const conn = connection(routerScript(pidFile, 7), reason => exits.push(reason))
  t.after(() => conn.close())
  await conn.start()
  workerPid = Number(await waitFor(() => {
    try { return readFileSync(pidFile, 'utf8') } catch { return '' }
  }))
  assert.ok(workerPid > 0)
  await waitFor(() => exits.length === 1)
  assert.equal(exits[0].code, 7)
  assert.equal(alive(workerPid), true)
  assert.equal(await Promise.race([
    conn.whenExited().then(() => 'exited'),
    delay(600).then(() => 'still-running'),
  ]), 'still-running')
  await conn.whenExited()
  assert.equal(alive(workerPid), false)
})

test('closing one ACP group leaves an unrelated process in the host group alive', async t => {
  const external = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' })
  t.after(() => cleanupPid(external.pid))
  await new Promise(resolve => external.once('spawn', resolve))
  const conn = connection('setInterval(() => {}, 10000)')
  t.after(() => conn.close())
  await conn.start()
  conn.close()
  await conn.whenExited()
  assert.equal(alive(external.pid), true)
})

test('a failed spawn is already exited and can be closed repeatedly', async t => {
  const conn = new AcpConnection({
    command: join(tmpdir(), 'dsh-acp-command-that-does-not-exist'),
    args: [],
    cwd: process.cwd(),
  })
  t.after(() => conn.close())
  await assert.rejects(conn.start(), error => error.code === 'spawn-failed')
  await conn.whenExited()
  conn.close()
  conn.close()
  assert.equal(conn.live, false)
})

test('close is idempotent after a natural exit and flushes a final message', async t => {
  const script = `
    process.stdin.setEncoding('utf8')
    process.stdin.once('data', line => {
      const request = JSON.parse(line)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }))
      process.exit(0)
    })
  `
  const conn = connection(script)
  t.after(() => conn.close())
  await conn.start()
  const result = await conn.request('initialize', {}, { timeoutMs: 3000 })
  assert.deepEqual(result, { ok: true })
  await conn.whenExited()
  assert.equal(conn.pid, null)
  conn.close()
  conn.close()
})

test('a router which closes stdout but stays alive is retired, not left hanging', { timeout: 8000 }, async t => {
  const conn = connection(`require('node:fs').closeSync(1); setInterval(() => {}, 10000)`)
  t.after(() => conn.close())
  await conn.start()
  const pending = assert.rejects(conn.request('slow', {}), error => error.code === 'connection-closed')
  await conn.whenExited()
  await pending
  assert.equal(conn.live, false)
})

test('AbortSignal rejects only its pending request and removes its listener', async t => {
  const conn = cancellableConnection()
  t.after(() => conn.close())
  await conn.start()
  const controller = new AbortController()
  const pending = conn.request('slow', {}, { signal: controller.signal })
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)
  controller.abort()
  await assert.rejects(pending, error => error.code === 'aborted')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  // Aborting a settled/aborted request is a no-op, and the transport stays
  // usable for unrelated calls.
  controller.abort()
  assert.deepEqual(await conn.request('fast', {}, { timeoutMs: 3000 }), { ok: true })
})

test('a settled request and a timeout both remove their AbortSignal listener', async t => {
  const conn = cancellableConnection()
  t.after(() => conn.close())
  await conn.start()
  const completed = new AbortController()
  assert.deepEqual(await conn.request('fast', {}, { signal: completed.signal, timeoutMs: 3000 }), { ok: true })
  assert.equal(getEventListeners(completed.signal, 'abort').length, 0)
  completed.abort()

  const timedOut = new AbortController()
  const never = conn.request('slow', {}, { signal: timedOut.signal, timeoutMs: 80 })
  assert.equal(getEventListeners(timedOut.signal, 'abort').length, 1)
  await assert.rejects(never, error => error.code === 'timeout')
  assert.equal(getEventListeners(timedOut.signal, 'abort').length, 0)
})

test('connection close rejects a signal-owned request and removes its listener', async t => {
  const conn = cancellableConnection()
  t.after(() => conn.close())
  await conn.start()
  const controller = new AbortController()
  const pending = conn.request('slow', {}, { signal: controller.signal })
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)
  conn.close()
  await assert.rejects(pending, error => error.code === 'connection-closed')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('an already-aborted signal rejects without registering a listener', async t => {
  const conn = cancellableConnection()
  t.after(() => conn.close())
  await conn.start()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(conn.request('fast', {}, { signal: controller.signal }), error => error.code === 'aborted')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.deepEqual(await conn.request('fast', {}, { timeoutMs: 3000 }), { ok: true })
})
