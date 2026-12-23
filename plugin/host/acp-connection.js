/**
 * Minimal Agent Client Protocol transport: JSON-RPC 2.0 as newline-delimited
 * JSON over a child process's stdin/stdout.
 *
 * Only the framing and the four JSON-RPC message shapes are implemented here;
 * the ACP method set belongs to `chat.js`, and the stand-in agent in
 * `fixtures/` speaks the same framing. Incoming agent requests are routed to
 * one handler so the chat can decide between answering later (a permission
 * request) or refusing (every capability this client did not advertise).
 */
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Marker a request handler returns to answer the agent later. */
export const DEFERRED = Symbol('deferred')

/** Cap for the retained stderr tail shown in failure notices. */
const STDERR_TAIL_BYTES = 8192

/** Grace after SIGTERM before forcing the owned process group to stop. */
const SIGTERM_GRACE_MS = 2000

/** Poll interval for the worker process group after its leader exits. */
const GROUP_POLL_MS = 25

/** One JSON-RPC or transport failure with a stable code. */
export class AcpError extends Error {
  /**
   * @param {string} code - stable machine code.
   * @param {string} message - human detail.
   * @param {unknown} [cause] - underlying error or JSON-RPC error payload.
   */
  constructor(code, message, cause) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.cause = cause
  }
}

/**
 * A newline-delimited JSON-RPC connection to one ACP agent process.
 */
export class AcpConnection {
  #command
  #args
  #cwd
  #env
  #onNotification
  #onRequest
  #onExit
  #child = null
  #process = null
  #pending = new Map()
  #nextId = 1
  #buffer = ''
  #stderr = ''
  #closed = false
  #exitReason = null
  #processStarted = false
  #exited = false
  #exitWaiters = new Set()

  /**
   * @param {object} spec - launch and callback specification.
   * @param {string} spec.command - executable to start.
   * @param {string[]} spec.args - argv tail.
   * @param {string} spec.cwd - child working directory.
   * @param {Record<string, string>} spec.env - child environment.
   * @param {(method: string, params: unknown) => void} [spec.onNotification] - agent notification sink.
   * @param {(id: number | string, method: string, params: unknown) => unknown} [spec.onRequest] - agent request router.
   * @param {(reason: {code: number | null, signal: string | null, stderr: string}) => void} [spec.onExit] - child exit sink.
   */
  constructor(spec) {
    this.#command = spec.command
    this.#args = [...spec.args]
    this.#cwd = spec.cwd
    this.#env = spec.env
    this.#onNotification = spec.onNotification
    this.#onRequest = spec.onRequest
    this.#onExit = spec.onExit
  }

  /** @returns {boolean} whether the child process is still expected to answer. */
  get live() {
    return !this.#closed && this.#child !== null
  }

  /** @returns {number | null} pid of the spawned child, or null while none is running. */
  get pid() {
    const pid = this.#child?.pid
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null
  }

  /** @returns {string} the retained tail of the child's stderr. */
  get stderrTail() {
    return this.#stderr
  }

  /** @returns {string | null} why the child stopped, once it has. */
  get exitReason() {
    return this.#exitReason
  }

  /**
   * Spawn the child and start reading its stdout.
   * @returns {Promise<void>} resolution after the process reports `spawn`.
   */
  async start() {
    if (this.#process !== null || this.#exited) throw new AcpError('already-started', 'the ACP process has already been started')
    if (this.#closed) throw new AcpError('connection-closed', 'the ACP connection has already been closed')
    // A private process group is the ownership boundary for the child and any
    // session workers it starts. Never signal the host's group: it contains
    // the DSH process and unrelated applications.
    const ownedGroup = process.platform !== 'win32'
    const child = spawn(this.#command, this.#args, {
      cwd: this.#cwd,
      env: this.#env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: ownedGroup,
    })
    this.#child = child
    this.#processStarted = true
    const owned = {
      child,
      groupPid: ownedGroup && typeof child.pid === 'number' && child.pid > 0 ? child.pid : null,
      rootExited: false,
      termSent: false,
      forceSent: false,
      escalationTimer: null,
      groupTimer: null,
      treeKillStarted: false,
      treeKillDone: true,
    }
    this.#process = owned
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { this.#consume(chunk) })
    // A severed pipe makes all sessions unusable even when the router stays
    // alive. Give normal exits a chance to deliver the actual exit status.
    const brokenPipe = () => {
      if (owned.rootExited || this.#closed || owned.pipeTimer) return
      owned.pipeTimer = setTimeout(() => {
        if (!owned.rootExited && !this.#closed) this.#stopOwnedTree(owned)
      }, 250)
      owned.pipeTimer.unref?.()
    }
    child.stdout.on('end', () => { this.#flush(); brokenPipe() })
    child.stdout.on('error', brokenPipe)
    child.stderr.on('error', () => {})
    child.stderr.on('data', chunk => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_BYTES)
    })
    child.stdin.on('error', brokenPipe)
    child.on('error', error => {
      // A failed spawn has no PID and emits no exit. Other errors (e.g. a
      // failed signal) must not release the process lease before a real exit.
      if (child.pid === undefined) this.#terminate(owned, { code: null, signal: null, message: error.message })
    })
    child.on('exit', (code, signal) => { this.#terminate(owned, { code, signal, message: null }) })
    await new Promise((resolve, reject) => {
      const onSpawn = () => {
        child.off('error', onError)
        resolve()
      }
      const onError = (error) => {
        child.off('spawn', onSpawn)
        reject(new AcpError('spawn-failed', `could not start "${this.#command}": ${error.message}`, error))
      }
      child.once('spawn', onSpawn)
      child.once('error', onError)
    })
  }

  /**
   * Send one request and await its result.
   * @param {string} method - ACP method name.
   * @param {unknown} params - JSON-serializable parameters.
   * @param {{timeoutMs?: number, signal?: AbortSignal}} [options] - optional deadline and local cancellation.
   * @returns {Promise<any>} the JSON-RPC result.
   */
  request(method, params, options = {}) {
    if (this.#closed || this.#child === null) {
      return Promise.reject(new AcpError('connection-closed', 'the ACP process is not running'))
    }
    const signal = options?.signal
    if (signal?.aborted) {
      return Promise.reject(new AcpError('aborted', `${method} was aborted`))
    }
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, timer: null, method, cleanup: () => {} }
      const cleanup = () => {
        if (pending.timer !== null) clearTimeout(pending.timer)
        pending.timer = null
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (this.#pending.get(id) !== pending) return
        this.#pending.delete(id)
        cleanup()
        reject(new AcpError('aborted', `${method} was aborted`))
      }
      const timer = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? setTimeout(() => {
          this.#pending.delete(id)
          cleanup()
          reject(new AcpError('timeout', `${method} did not answer within ${options.timeoutMs} ms`))
        }, options.timeoutMs)
        : null
      pending.timer = timer
      pending.cleanup = cleanup
      this.#pending.set(id, pending)
      if (signal !== undefined && signal !== null) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.#write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /**
   * Send one notification; no response is expected.
   * @param {string} method - ACP method name.
   * @param {unknown} params - JSON-serializable parameters.
   * @returns {void}
   */
  notify(method, params) {
    if (this.#closed) return
    this.#write({ jsonrpc: '2.0', method, params })
  }

  /**
   * Answer a deferred agent request.
   * @param {number | string} id - the request id the agent sent.
   * @param {unknown} result - JSON-serializable result.
   * @returns {void}
   */
  respond(id, result) {
    if (this.#closed) return
    this.#write({ jsonrpc: '2.0', id, result })
  }

  /**
   * Refuse a deferred agent request.
   * @param {number | string} id - the request id the agent sent.
   * @param {number} code - JSON-RPC error code.
   * @param {string} message - short reason.
   * @returns {void}
   */
  respondError(id, code, message) {
    if (this.#closed) return
    this.#write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  /**
   * Stop the child and reject everything still pending.
   * @returns {void}
   */
  close() {
    const owned = this.#process
    this.#child = null
    this.#shutdown('connection closed')
    if (owned === null || this.#exited) return
    // Keep stdin open until the child exits: closing it would deliver EOF and
    // could bypass the child's own graceful SIGTERM shutdown. Pipes are
    // released on the root's exit, including when a worker inherited them.
    this.#stopOwnedTree(owned)
  }

  /**
   * Wait for the operating system to report the child's exit.
   *
   * A process that was never started resolves immediately. The promise never
   * rejects and has no timeout: callers that must not start another child use
   * it as the source of truth for "the old process is gone".
   * @returns {Promise<void>} resolution after the observed `exit` event.
   */
  whenExited() {
    if (this.#exited || !this.#processStarted) return Promise.resolve()
    return new Promise(resolve => {
      this.#exitWaiters.add(resolve)
    })
  }

  /**
   * Write one JSON-RPC message, rejecting pending work when the pipe is gone.
   * @param {unknown} message - message to serialize.
   * @returns {void}
   */
  #write(message) {
    const child = this.#child
    if (child === null || child.stdin.destroyed) {
      this.#shutdown('the ACP process input stream is closed')
      return
    }
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      this.#shutdown(`could not write to the ACP process: ${error.message}`)
    }
  }

  /**
   * Split incoming stdout into lines and dispatch complete messages.
   * @param {string} chunk - decoded stdout text.
   * @returns {void}
   */
  #consume(chunk) {
    this.#buffer += chunk
    for (;;) {
      const index = this.#buffer.indexOf('\n')
      if (index < 0) break
      const line = this.#buffer.slice(0, index)
      this.#buffer = this.#buffer.slice(index + 1)
      this.#parseAndDispatch(line)
    }
  }

  /**
   * Flush any trailing message left without a newline when stdout reaches EOF.
   * @returns {void}
   */
  #flush() {
    if (this.#buffer === '') return
    const tail = this.#buffer
    this.#buffer = ''
    this.#parseAndDispatch(tail)
  }

  /**
   * Parse one candidate JSON-RPC line and route its decoded message(s).
   * @param {string} raw - candidate JSON line.
   * @returns {void}
   */
  #parseAndDispatch(raw) {
    const trimmed = raw.trim()
    if (trimmed === '') return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      // A malformed line is a protocol fault on the agent side; ignore it
      // rather than answering, because no request id is recoverable.
      return
    }
    if (Array.isArray(message)) {
      for (const item of message) this.#dispatch(item)
    } else {
      this.#dispatch(message)
    }
  }

  /**
   * Route one decoded JSON-RPC message.
   * @param {unknown} message - decoded message.
   * @returns {void}
   */
  #dispatch(message) {
    if (typeof message !== 'object' || message === null) return
    const hasId = message.id !== undefined && message.id !== null
    if (typeof message.method === 'string') {
      if (hasId) {
        void this.#handleAgentRequest(message.id, message.method, message.params)
      } else {
        try {
          this.#onNotification?.(message.method, message.params)
        } catch {
          // A notification handler fault must not break the transport loop.
        }
      }
      return
    }
    if (hasId) this.#settle(message.id, message.result, message.error)
  }

  /**
   * Answer an agent-initiated request, deferring when the chat asks for that.
   * @param {number | string} id - request id.
   * @param {string} method - requested method.
   * @param {unknown} params - request parameters.
   * @returns {Promise<void>} resolution after dispatch.
   */
  async #handleAgentRequest(id, method, params) {
    if (this.#onRequest === undefined) {
      this.respondError(id, -32601, `method not supported by this client: ${method}`)
      return
    }
    try {
      const outcome = await this.#onRequest(id, method, params)
      if (outcome === DEFERRED) return
      this.respond(id, outcome === undefined ? null : outcome)
    } catch (error) {
      this.respondError(id, -32603, `client failed to handle ${method}: ${error instanceof Error ? error.message : 'unknown error'}`)
    }
  }

  /**
   * Resolve or reject one pending request.
   * @param {number | string} id - answered request id.
   * @param {unknown} result - result payload.
   * @param {{code?: number, message?: string, data?: unknown}} [error] - error payload.
   * @returns {void}
   */
  #settle(id, result, error) {
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    this.#pending.delete(id)
    pending.cleanup()
    if (error !== undefined && error !== null) {
      pending.reject(new AcpError(
        'agent-error',
        typeof error.message === 'string' ? error.message : `${pending.method} failed`,
        error,
      ))
      return
    }
    pending.resolve(result)
  }

  /**
   * Reject every pending request and mark the transport unusable.
   * @param {string} reason - human reason for the rejection.
   * @returns {void}
   */
  #shutdown(reason) {
    if (this.#closed) return
    this.#closed = true
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id)
      pending.cleanup()
      pending.reject(new AcpError('connection-closed', reason))
    }
  }

  /**
   * Discard our pipe ends. A session worker may inherit them after the router
   * exits; retaining the read ends would keep the host alive and is not an
   * exit signal for the worker itself.
   * @param {import('node:child_process').ChildProcess} child - owned child.
   * @returns {void}
   */
  #destroyStdio(child) {
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      try {
        stream?.destroy()
      } catch {
        // Streams can already be closed after a failed spawn or abrupt exit.
      }
    }
  }

  /**
   * Ask the whole owned group to stop, then escalate on a fixed deadline.
   * Only the group created for this child is signalled; the host's group and
   * unrelated processes in it are never candidates.
   * @param {object} owned - lifecycle record for the spawned child.
   * @returns {void}
   */
  #stopOwnedTree(owned) {
    if (this.#exited) return
    if (owned.groupPid !== null) {
      if (!this.#groupAlive(owned.groupPid)) {
        if (owned.rootExited) this.#finish(owned)
        return
      }
      if (!owned.termSent) {
        owned.termSent = true
        this.#signalGroup(owned.groupPid, 'SIGTERM')
      }
      if (!owned.forceSent && owned.escalationTimer === null) {
        owned.escalationTimer = setTimeout(() => {
          owned.escalationTimer = null
          if (this.#exited || owned.forceSent) return
          // An empty group cannot be signalled again: its id may be reused.
          if (!this.#groupAlive(owned.groupPid)) {
            if (owned.rootExited) this.#finish(owned)
            return
          }
          owned.forceSent = true
          this.#signalGroup(owned.groupPid, 'SIGKILL')
        }, SIGTERM_GRACE_MS)
      }
      // A root may exit while signal-ignoring session workers remain. The
      // root's exit event is not the barrier; the group becoming empty is.
      if (owned.rootExited) this.#watchGroup(owned)
      return
    }
    if (owned.rootExited) {
      if (owned.treeKillDone) this.#finish(owned)
      return
    }
    // Windows has no process-group signal or catchable graceful termination
    // from Node. taskkill /T targets the live root's descendants by PID; never
    // use an image-name kill, which would also hit unrelated agy processes.
    if (!owned.treeKillStarted) {
      owned.treeKillStarted = true
      owned.termSent = true
      owned.treeKillDone = false
      this.#killWindowsTree(owned)
    }
  }

  /**
   * Stop the Windows process tree rooted at our still-live child, then release
   * the retirement barrier after both the helper and the root have finished.
   * @param {object} owned - lifecycle record for the spawned child.
   * @returns {void}
   */
  #killWindowsTree(owned) {
    const fallback = () => {
      try {
        owned.child.kill('SIGKILL')
      } catch {
        // The exit event still decides whether the root is gone.
      }
    }
    const done = () => {
      owned.treeKillDone = true
      if (owned.rootExited) this.#finish(owned)
    }
    let helper
    try {
      const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
      helper = spawn(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(owned.child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch {
      fallback()
      done()
      return
    }
    let settled = false
    const settle = code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!owned.rootExited && code !== 0) fallback()
      done()
    }
    const timer = setTimeout(() => {
      try {
        helper.kill('SIGKILL')
      } catch {
        // The helper may already have exited.
      }
      settle(-1)
    }, SIGTERM_GRACE_MS)
    helper.once('error', () => { settle(-1) })
    helper.once('exit', code => { settle(code ?? -1) })
  }

  /**
   * Poll for the owned group to disappear. The leader may already be reaped
   * while its workers are still alive, and only an empty group is a real
   * retirement barrier.
   * @param {object} owned - lifecycle record for the spawned child.
   * @returns {void}
   */
  #watchGroup(owned) {
    if (owned.groupTimer !== null || this.#exited || owned.groupPid === null) return
    if (!this.#groupAlive(owned.groupPid)) {
      this.#finish(owned)
      return
    }
    owned.groupTimer = setTimeout(() => {
      owned.groupTimer = null
      if (this.#exited) return
      if (owned.rootExited && !this.#groupAlive(owned.groupPid)) {
        this.#finish(owned)
        return
      }
      this.#watchGroup(owned)
    }, GROUP_POLL_MS)
  }

  /**
   * Check for any process in the private process group.
   * @param {number} groupPid - process-group id created for the child.
   * @returns {boolean} whether the group still exists.
   */
  #groupAlive(groupPid) {
    try {
      process.kill(-groupPid, 0)
    } catch (error) {
      // EPERM still means the group exists. Keep the barrier rather than
      // pretending a process we cannot inspect has exited.
      if (error?.code !== 'EPERM') return false
    }
    if (process.platform !== 'linux') return true
    // kill(2) also succeeds for a group containing only zombies. In a PID 1
    // container that does not reap orphans, that would make whenExited wait
    // forever after every process has already terminated. On Linux, inspect
    // the actual group members and treat only non-zombie entries as alive.
    return this.#linuxGroupHasLiveMember(groupPid)
  }

  /**
   * Check `/proc` for a running member of the private group. If procfs cannot
   * be inspected, retain the conservative kill(2) answer rather than releasing
   * a barrier on unknown process state.
   * @param {number} groupPid - process-group id created for the child.
   * @returns {boolean} whether at least one live member remains.
   */
  #linuxGroupHasLiveMember(groupPid) {
    let entries
    try {
      entries = readdirSync('/proc')
    } catch {
      return true
    }
    let inspected = 0
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue
      let stat
      try {
        stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
      } catch {
        // Processes can exit during the scan. Without any readable process
        // table, fail closed and leave the normal group check in charge.
        continue
      }
      inspected += 1
      const close = stat.lastIndexOf(')')
      if (close < 0) continue
      // After the parenthesized comm: state, ppid, then process group id.
      const fields = stat.slice(close + 2).split(' ')
      if (Number(fields[2]) !== groupPid) continue
      if (fields[0] !== 'Z' && fields[0] !== 'X' && fields[0] !== 'x') return true
    }
    return inspected === 0
  }

  /**
   * Signal only the private child process group.
   * @param {number} groupPid - process-group id owned by this connection.
   * @param {NodeJS.Signals} signal - signal to send.
   * @returns {void}
   */
  #signalGroup(groupPid, signal) {
    try {
      process.kill(-groupPid, signal)
    } catch {
      // ESRCH means the group exited between checks; signal failure does not
      // resolve the barrier. A later group check decides that.
    }
  }

  /**
   * Mark the owned tree gone and release waiters and timers.
   * @param {object} owned - lifecycle record for the spawned child.
   * @returns {void}
   */
  #finish(owned) {
    if (owned.escalationTimer !== null) {
      clearTimeout(owned.escalationTimer)
      owned.escalationTimer = null
    }
    if (owned.groupTimer !== null) {
      clearTimeout(owned.groupTimer)
      owned.groupTimer = null
    }
    if (this.#exited) return
    this.#exited = true
    for (const resolve of this.#exitWaiters) resolve()
    this.#exitWaiters.clear()
  }

  /**
   * Observe the root's exit once, then shut the transport down. If its owned
   * group still has members, stop them and defer `whenExited` until they are
   * actually gone.
   * @param {object} owned - lifecycle record for the spawned child.
   * @param {{code: number | null, signal: string | null, message: string | null}} exit - exit details.
   * @returns {void}
   */
  #terminate(owned, exit) {
    if (owned.rootExited) return
    owned.rootExited = true
    clearTimeout(owned.pipeTimer)
    const wasClosed = this.#closed
    this.#exitReason = exit.message ?? `agent process exited (${exit.signal ?? `code ${exit.code}`})`
    if (this.#child === owned.child) this.#child = null
    this.#shutdown(this.#exitReason)
    this.#destroyStdio(owned.child)
    try {
      if (!wasClosed) this.#onExit?.({ code: exit.code, signal: exit.signal, stderr: this.#stderr })
    } finally {
      if (owned.groupPid !== null && !this.#groupAlive(owned.groupPid)) {
        this.#finish(owned)
      } else if (owned.groupPid !== null || owned.treeKillDone) {
        this.#stopOwnedTree(owned)
      }
    }
  }
}
