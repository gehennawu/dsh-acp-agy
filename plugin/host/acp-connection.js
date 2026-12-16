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

/** Marker a request handler returns to answer the agent later. */
export const DEFERRED = Symbol('deferred')

/** Cap for the retained stderr tail shown in failure notices. */
const STDERR_TAIL_BYTES = 8192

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
    if (this.#child !== null) throw new AcpError('already-started', 'the ACP process has already been started')
    const child = spawn(this.#command, this.#args, {
      cwd: this.#cwd,
      env: this.#env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.#child = child
    this.#processStarted = true
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { this.#consume(chunk) })
    child.stdout.on('end', () => { this.#flush() })
    child.stderr.on('data', chunk => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_BYTES)
    })
    child.stdin.on('error', () => {})
    child.on('error', error => {
      // A failed spawn has no PID and emits no exit. Other errors (e.g. a
      // failed signal) must not release the process lease before a real exit.
      if (child.pid === undefined) this.#terminate({ code: null, signal: null, message: error.message })
    })
    child.on('exit', (code, signal) => { this.#terminate({ code, signal, message: null }) })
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
   * @param {{timeoutMs?: number}} [options] - optional deadline.
   * @returns {Promise<any>} the JSON-RPC result.
   */
  request(method, params, options = {}) {
    if (this.#closed || this.#child === null) {
      return Promise.reject(new AcpError('connection-closed', 'the ACP process is not running'))
    }
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? setTimeout(() => {
          this.#pending.delete(id)
          reject(new AcpError('timeout', `${method} did not answer within ${options.timeoutMs} ms`))
        }, options.timeoutMs)
        : null
      this.#pending.set(id, { resolve, reject, timer, method })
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
    const child = this.#child
    this.#child = null
    this.#shutdown('connection closed')
    if (child === null) return
    try {
      child.kill('SIGTERM')
    } catch {
      // Signal failure does not prove exit; leave the escalation in place.
    }
    const timer = setTimeout(() => {
      if (this.#exited) return
      try {
        child.kill('SIGKILL')
      } catch {
        // Exited between SIGTERM and SIGKILL.
      }
    }, 2000)
    timer.unref?.()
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
    if (pending.timer !== null) clearTimeout(pending.timer)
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
      if (pending.timer !== null) clearTimeout(pending.timer)
      pending.reject(new AcpError('connection-closed', reason))
    }
  }

  /**
   * Observe the child's exit once, then shut the transport down.
   * @param {{code: number | null, signal: string | null, message: string | null}} exit - exit details.
   * @returns {void}
   */
  #terminate(exit) {
    const wasClosed = this.#closed
    this.#exitReason = exit.message ?? `agent process exited (${exit.signal ?? `code ${exit.code}`})`
    this.#shutdown(this.#exitReason)
    this.#exited = true
    for (const resolve of this.#exitWaiters) resolve()
    this.#exitWaiters.clear()
    if (wasClosed) return
    this.#onExit?.({ code: exit.code, signal: exit.signal, stderr: this.#stderr })
  }
}
