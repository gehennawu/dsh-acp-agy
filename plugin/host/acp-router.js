/**
 * Session-addressed ACP multiplexer over one shared transport.
 *
 * `AcpRouter` owns at most one real `AcpConnection` and hands each chat a
 * virtual connection with the same transport interface.  The real process is
 * admitted once through the caller's process gate and released only after the
 * operating system reports its exit.  A virtual's lifetime is independent:
 * closing a non-final virtual detaches only its sessions; a final virtual
 * closes the shared process and its `whenExited()` waits for the real exit.
 *
 * ACP traffic is addressed by session id.  A successful new/load/resume/fork
 * claims its ids for exactly one virtual until that session closes or the
 * real process exits.  Ambiguous traffic, failed session closes and detached
 * sessions are never broadcast to another chat: ids stay quarantined until a
 * real exit proves that the agent no longer owns them.
 */
import { AcpConnection, AcpError, DEFERRED } from './acp-connection.js'

/** Methods which create, replace or close a native session. */
const SETUP_METHODS = new Set(['session/new', 'session/load', 'session/resume', 'session/fork', 'session/close'])
/** Read-only session methods which legally take no session id. */
const SESSIONLESS_METHODS = new Set(['session/list', 'session/options'])
/** Session ids are opaque bounded strings; the router never interprets them. */
const MAX_SESSION_ID = 512

/** Return a fresh JSON-like result so one caller cannot mutate another's copy. */
function cloneResult(value) {
  if (value === undefined) return undefined
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value))
  }
}

/** A comparable, copyable error without sharing a mutable cause across chats. */
function cloneError(error, fallbackCode = 'router-failed') {
  if (error instanceof AcpError) return new AcpError(error.code, error.message, error.cause)
  return new AcpError(fallbackCode, error instanceof Error ? error.message : String(error), error)
}

/** Extract a usable session id, or null when it cannot safely be addressed. */
function sessionIdOf(value) {
  return typeof value === 'string' && value !== '' && value.length <= MAX_SESSION_ID && value.trim() !== ''
    && !/[\u0000-\u001f\u007f]/u.test(value)
    ? value
    : null
}

/** Standard refusal for an agent request whose owner is absent or detached. */
function refuseAgentRequest(real, id, method) {
  try {
    if (method === 'session/request_permission') {
      real.respond(id, { outcome: { outcome: 'cancelled' } })
    } else if (method === 'elicitation/create') {
      real.respond(id, { action: 'cancel' })
    } else {
      real.respondError(id, -32601, `method not supported for an unrouted session: ${method}`)
    }
  } catch {
    // The transport may have exited between dispatch and refusal.
  }
}

/** One logical ACP connection sharing the router's real process. */
class VirtualConnection {
  #router
  #options
  #status = 'new'
  #info = null
  #owned = new Set()
  #waiters = new Set()
  #pending = new Set()
  #resolved = false
  #exitReason = null
  #controller = new AbortController()

  constructor(router, options) {
    this.#router = router
    this.#options = options
  }

  /** @returns {boolean} whether this virtual connection is attached and usable. */
  get live() {
    return this.#status === 'started' && this.#info !== null && this.#info.real.live && !this.#info.closing
  }

  /** @returns {number | null} the shared child's pid while this connection is live. */
  get pid() {
    return this.live ? this.#info.real.pid : null
  }

  /** @returns {string} the shared child's retained stderr tail. */
  get stderrTail() {
    return this.#info?.real.stderrTail ?? ''
  }

  /** @returns {string | null} why this virtual or the shared process stopped. */
  get exitReason() {
    return this.#exitReason ?? this.#info?.real.exitReason ?? null
  }

  /**
   * Attach to the shared process.  The first call starts the real child
   * synchronously (AcpConnection.start spawns before its first await).
   * @returns {Promise<void>} resolution once the real process has spawned.
   */
  start() {
    if (this.#status !== 'new') {
      return Promise.reject(new AcpError('already-started', 'the virtual ACP connection has already been started or closed'))
    }
    let startPromise
    try {
      startPromise = this.#router._start(this)
    } catch (error) {
      return Promise.reject(cloneError(error, 'spawn-failed'))
    }
    this.#status = 'started'
    return startPromise
  }

  /**
   * Send one request through the shared transport with session ownership checks.
   * @param {string} method - ACP method name.
   * @param {unknown} params - JSON-serializable parameters.
   * @param {{timeoutMs?: number}} [options] - optional deadline.
   * @returns {Promise<any>} the JSON-RPC result.
   */
  request(method, params, options = {}) {
    let pending
    try {
      pending = this.#router._request(this, method, params, options)
    } catch (error) {
      return Promise.reject(cloneError(error))
    }
    return new Promise((resolve, reject) => {
      const entry = { reject }
      this.#pending.add(entry)
      pending.then(
        value => {
          if (!this.#pending.delete(entry)) return
          resolve(value)
        },
        error => {
          if (!this.#pending.delete(entry)) return
          reject(error)
        },
      )
    })
  }

  /**
   * Send a notification only when it addresses a session this chat owns.
   * @param {string} method - ACP method name.
   * @param {unknown} params - JSON-serializable parameters.
   * @returns {void}
   */
  notify(method, params) {
    this.#router._notify(this, method, params)
  }

  /**
   * Answer one agent request only if it was routed to this virtual connection.
   * @param {number | string} id - agent request id.
   * @param {unknown} result - JSON-serializable result.
   * @returns {void}
   */
  respond(id, result) {
    if (this.#router._respond(this, id, result, null)) return
  }

  /**
   * Refuse one agent request only if it was routed to this virtual connection.
   * @param {number | string} id - agent request id.
   * @param {number} code - JSON-RPC error code.
   * @param {string} message - short reason.
   * @returns {void}
   */
  respondError(id, code, message) {
    this.#router._respond(this, id, null, { code, message })
  }

  /** Detach this chat from the shared process, releasing only its own sessions. */
  close() {
    if (this.#status === 'closed') return
    const wasStarted = this.#status === 'started'
    this.#status = 'closed'
    const info = this.#info
    if (!wasStarted || info === null) {
      this.#resolved = true
      this.#resolveWaiters()
      return
    }
    for (const entry of this.#pending) entry.reject(new AcpError('connection-closed', 'the virtual ACP connection closed'))
    this.#pending.clear()
    this.#controller.abort()
    this.#router._closed(this, info)
  }

  /**
   * Wait for this virtual's logical close, or for the shared process to end.
   * The final virtual's close intentionally resolves only on the real exit.
   * @returns {Promise<void>} resolution after close/exit.
   */
  whenExited() {
    if (this.#status === 'new' || this.#resolved) return Promise.resolve()
    return new Promise(resolve => { this.#waiters.add(resolve) })
  }

  /** Mark a detached non-final virtual resolved; the final one waits for exit. */
  _resolveOnDetach(waitForRealExit) {
    if (waitForRealExit) return
    this.#resolved = true
    this.#resolveWaiters()
  }

  /** Resolve from the actual child exit, regardless of which virtual was final. */
  _exitFromProcess(reason) {
    this.#status = 'closed'
    this.#resolved = true
    this.#exitReason = reason
    this.#resolveWaiters()
  }

  #resolveWaiters() {
    for (const resolve of this.#waiters) resolve()
    this.#waiters.clear()
  }

  /** @returns {object} callbacks and launch options supplied by the chat. */
  _options() { return this.#options }

  /** @returns {object | null} the shared process information. */
  _info() { return this.#info }

  _attach(info) { this.#info = info }

  _owns(sessionId) { return this.#owned.has(sessionId) }

  _claim(sessionId) { this.#owned.add(sessionId) }

  _release(sessionId) { this.#owned.delete(sessionId) }

  /** @returns {string[]} snapshot of this virtual's currently claimed ids. */
  _ownedIds() { return [...this.#owned] }

  _isClosed() { return this.#status === 'closed' }

  /** @returns {AbortSignal} cancelled when this chat detaches its transport. */
  _signal() { return this.#controller.signal }
}

/** Share one real ACP transport between virtual chat connections. */
export class AcpRouter {
  #disposed = false
  #real = null
  #routes = new Map()
  #children = new Map()
  #elicitationOwners = new Map()
  #agentRequests = new Map()
  #setupTail = Promise.resolve()
  #pendingSetup = null

  /** @returns {boolean} whether a shared child is starting, running or retiring. */
  get active() { return this.#real !== null }

  /** @returns {boolean} whether the shared child is currently stopping. */
  get closing() { return this.#real !== null && this.#real.closing }

  /**
   * Register one virtual connection.  Launch options are read only from the
   * first virtual that starts; later chats share that process and supply just
   * their callbacks.
   * @param {object} options - launch spec, acquire seam and routing callbacks.
   * @returns {VirtualConnection} a connection with the AcpConnection interface.
   */
  create(options) {
    if (this.#disposed) throw new AcpError('disposed', 'the ACP router has been disposed')
    if (typeof options !== 'object' || options === null) {
      throw new AcpError('config-invalid', 'router.create requires a launch and callback specification')
    }
    if (options.acquire !== undefined && typeof options.acquire !== 'function') {
      throw new AcpError('config-invalid', 'acquire must be a function returning a release callback')
    }
    if (options.onNotification !== undefined && typeof options.onNotification !== 'function') {
      throw new AcpError('config-invalid', 'onNotification must be a function')
    }
    if (options.onRequest !== undefined && typeof options.onRequest !== 'function') {
      throw new AcpError('config-invalid', 'onRequest must be a function')
    }
    if (options.onExit !== undefined && typeof options.onExit !== 'function') {
      throw new AcpError('config-invalid', 'onExit must be a function')
    }
    return new VirtualConnection(this, options)
  }

  /**
   * Wait for the actual shared child exit.  Never resolves early because a
   * virtual closed, and resolves immediately when no process was started.
   * @returns {Promise<void>} real process exit promise.
   */
  whenIdle() {
    return this.#real === null ? Promise.resolve() : this.#real.exitPromise
  }

  /**
   * Wait only when the shared child is already stopping after its last virtual
   * closed. Resolves immediately when idle or while another session is live.
   * @returns {Promise<void>} stopping child's exit promise.
   */
  whenStopping() {
    return this.#real !== null && this.#real.closing ? this.#real.exitPromise : Promise.resolve()
  }

  /** Detach every chat, release routes and stop the shared process. */
  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    const info = this.#real
    for (const virtual of [...(info?.virtuals ?? [])]) {
      if (!virtual._isClosed()) this.#detach(virtual, info, { dispose: true })
    }
    if (info !== null) {
      this.#refuseOwnedRequests(info)
      this.#stopReal(info)
    }
  }

  /** Internal: first virtual acquisition / later attachment. */
  _start(virtual) {
    if (this.#disposed) throw new AcpError('disposed', 'the ACP router has been disposed')
    const options = virtual._options()
    let info = this.#real
    if (info === null) {
      if (typeof options.command !== 'string' || !Array.isArray(options.args)
        || typeof options.cwd !== 'string' || typeof options.env !== 'object' || options.env === null) {
        throw new AcpError('config-invalid', 'the first connection must provide command, args, cwd and env')
      }
      let release
      if (typeof options.acquire === 'function') {
        release = options.acquire()
        if (typeof release !== 'function') {
          throw new AcpError('process-check-unavailable', 'acquire did not return a process-gate release function')
        }
      }
      let real
      try {
        real = new AcpConnection({
          command: options.command,
          args: options.args,
          cwd: options.cwd,
          env: options.env,
          onNotification: (method, params) => { if (this.#real === info) this.#onNotification(info, method, params) },
          onRequest: (id, method, params) => this.#onAgentRequest(info, id, method, params),
          onExit: (exit) => { if (this.#real === info) info.unexpectedExit = exit },
        })
      } catch (error) {
        release?.()
        throw error
      }
      info = {
        real,
        release: release ?? null,
        virtuals: new Set([virtual]),
        active: new Set(),
        generation: {},
        quarantine: new Set(),
        closing: false,
        handled: false,
        unexpectedExit: null,
        initialize: null,
        initialized: null,
        authentications: new Map(),
        closeTimeoutMs: Number.isFinite(options.closeTimeoutMs) && options.closeTimeoutMs > 0
          ? options.closeTimeoutMs : 1000,
        exitPromise: null,
        resolveExit: null,
      }
      info.exitPromise = new Promise(resolve => { info.resolveExit = resolve })
      this.#real = info
      let started
      try {
        started = real.start()
      } catch (error) {
        release?.()
        this.#real = null
        info.handled = true
        info.resolveExit()
        throw error
      }
      void real.whenExited().then(() => { this.#handleRealExit(info) })
      info.spawnPromise = started
      info.active.add(virtual)
      virtual._attach(info)
      return started
    }
    if (info.closing) {
      throw new AcpError('busy', 'the shared ACP process is still stopping; wait for it to exit')
    }
    info.virtuals.add(virtual)
    info.active.add(virtual)
    virtual._attach(info)
    return info.spawnPromise
  }

  /** Internal: route requests with session ownership and setup serialization. */
  _request(virtual, method, params, options) {
    const info = virtual._info()
    if (!virtual.live || info !== this.#real) {
      return Promise.reject(new AcpError('connection-closed', 'the ACP connection is not running'))
    }
    if (method === 'initialize') {
      return this.#initialize(info, params, options)
    }
    if (method === 'authenticate') {
      return this.#authenticate(info, virtual, params, options)
    }
    if (SETUP_METHODS.has(method)) {
      return this.#enqueueSetup(info, virtual, method, params, options)
    }
    if (this.#isSessionMethod(method)) {
      const id = sessionIdOf(params?.sessionId)
      if (id === null || !virtual._owns(id)) {
        return Promise.reject(new AcpError('session-not-owned', 'this ACP session is not owned by this chat'))
      }
    } else if (params !== null && typeof params === 'object' && params.sessionId !== undefined) {
      const id = sessionIdOf(params.sessionId)
      if (id === null || !virtual._owns(id)) {
        return Promise.reject(new AcpError('session-not-owned', 'this ACP session is not owned by this chat'))
      }
    }
    return info.real.request(method, params, this.#directOptions(virtual, options))
  }

  #directOptions(virtual, options) {
    const own = virtual._signal()
    if (options === null || typeof options !== 'object') return { signal: own }
    if (options.signal === undefined) return { ...options, signal: own }
    const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any([own, options.signal]) : own
    return { ...options, signal }
  }

  /** Internal: notifications cannot fan out to the wrong session. */
  _notify(virtual, method, params) {
    const info = virtual._info()
    if (!virtual.live || info !== this.#real) return
    if (method === 'session/cancel' || this.#isSessionMethod(method)) {
      const id = sessionIdOf(params?.sessionId)
      if (id === null || !virtual._owns(id)) return
    } else if (params !== null && typeof params === 'object' && params.sessionId !== undefined) {
      const id = sessionIdOf(params.sessionId)
      if (id === null || !virtual._owns(id)) return
    }
    info.real.notify(method, params)
  }

  /** Internal: only the recipient of an agent request may answer it. */
  _respond(virtual, id, result, error) {
    const owner = this.#agentRequests.get(id)
    if (owner === undefined || owner.virtual !== virtual) return false
    const info = owner.info
    this.#agentRequests.delete(id)
    if (info !== this.#real || info.handled) return true
    if (error === null) info.real.respond(id, result)
    else info.real.respondError(id, error.code, error.message)
    return true
  }

  /** Internal: virtual close detaches only that chat; the final one stops the process. */
  _closed(virtual, info) {
    if (info.handled) {
      virtual._exitFromProcess(virtual.exitReason)
      return
    }
    const final = info !== this.#real || (info.active.size === 1 && info.active.has(virtual))
    this.#detach(virtual, info, { dispose: false })
    if (final) {
      virtual._resolveOnDetach(true)
      this.#stopReal(info)
    } else {
      virtual._resolveOnDetach(false)
    }
  }

  #detach(virtual, info, { dispose }) {
    info.active.delete(virtual)
    if (info.active.size > 0) info.virtuals.delete(virtual)
    if (info.active.size > 0 || dispose) {
      for (const id of virtual._ownedIds()) this.#quarantine(info, virtual, id)
    }
    this.#refuseVirtualRequests(virtual, info)
    for (const id of virtual._ownedIds()) virtual._release(id)
    if (dispose && info.active.size > 0) virtual._resolveOnDetach(false)
  }

  #stopReal(info) {
    if (info.handled || info.closing) return
    info.closing = true
    this.#refuseOwnedRequests(info)
    try {
      info.real.close()
    } catch {
      // Only the observed exit releases the lease.
    }
  }

  #handleRealExit(info) {
    if (info.handled) return
    info.handled = true
    if (this.#real === info) this.#real = null
    info.active.clear()
    const fallback = info.unexpectedExit ?? {
      code: null,
      signal: null,
      stderr: info.real.stderrTail,
      reason: info.real.exitReason ?? 'agent process exited',
    }
    const reason = fallback.reason ?? `agent process exited (${fallback.signal ?? `code ${fallback.code}`})`
    if (info.release !== null) {
      try { info.release() } catch {}
      info.release = null
    }
    for (const virtual of [...info.virtuals]) {
      virtual._exitFromProcess(reason)
      try {
        virtual._options().onExit?.({
          code: fallback.code,
          signal: fallback.signal,
          stderr: fallback.stderr ?? info.real.stderrTail,
        })
      } catch {
        // One chat's exit handler cannot prevent notifying the others.
      }
    }
    info.virtuals.clear()
    info.authentications.clear()
    this.#routes.clear()
    this.#children.clear()
    this.#elicitationOwners.clear()
    this.#agentRequests.clear()
    if (this.#pendingSetup?.info === info) this.#pendingSetup = null
    info.resolveExit()
  }

  #initialize(info, params, options) {
    if (info.initialize === null) {
      const request = info.real.request('initialize', params, options)
      info.initialize = request
      void request.then(
        value => { info.initialized = value },
        () => { if (info.initialize === request) info.initialize = null },
      )
    }
    return info.initialize.then(value => cloneResult(value), error => { throw cloneError(error, 'initialize-failed') })
  }

  #authenticate(info, virtual, params, options) {
    const methodId = typeof params?.methodId === 'string' && params.methodId !== '' ? params.methodId : null
    if (methodId === null) {
      return Promise.reject(new AcpError('auth-invalid', 'an authentication method id is required'))
    }
    let request = info.authentications.get(methodId) ?? null
    if (request === null) {
      const sharedOptions = options !== null && typeof options === 'object' && options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : undefined
      request = info.real.request('authenticate', { ...params, methodId }, sharedOptions)
      info.authentications.set(methodId, request)
      void request.then(
        () => {},
        () => { if (info.authentications.get(methodId) === request) info.authentications.delete(methodId) },
      )
    }
    const own = virtual._signal()
    const wait = request.then(value => cloneResult(value), error => { throw cloneError(error, 'authenticate-failed') })
    if (own.aborted) return Promise.reject(new AcpError('connection-closed', 'the ACP connection is not running'))
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new AcpError('connection-closed', 'the ACP connection is not running'))
      own.addEventListener('abort', onAbort, { once: true })
      wait.then(
        value => { own.removeEventListener('abort', onAbort); resolve(value) },
        error => { own.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  #isSessionMethod(method) {
    return method.startsWith('session/') && !SESSIONLESS_METHODS.has(method)
  }

  #enqueueSetup(info, virtual, method, params, options) {
    const run = this.#setupTail.then(async () => {
      if (this.#disposed) throw new AcpError('disposed', 'the ACP router has been disposed')
      if (!virtual.live || virtual._info() !== info || info !== this.#real) {
        throw new AcpError('connection-closed', 'the ACP connection closed before session setup could run')
      }
      return this.#setup(info, virtual, method, params, options)
    })
    this.#setupTail = run.then(() => {}, () => {})
    return run
  }

  async #setup(info, virtual, method, params, options) {
    const source = params !== null && typeof params === 'object' ? params : {}
    const sourceId = sessionIdOf(source.sessionId)
    if (method === 'session/close') {
      if (sourceId === null || !virtual._owns(sourceId)) {
        throw new AcpError('session-not-owned', 'this ACP session is not owned by this chat')
      }
    } else if (method !== 'session/new') {
      if (sourceId === null) throw new AcpError('session-invalid', 'a valid session id is required')
      const owner = this.#routes.get(sourceId)
      if (owner !== undefined) {
        if (owner !== virtual) throw new AcpError('busy', 'this ACP session is already active in another chat')
        if (method !== 'session/fork') throw new AcpError('busy', 'this ACP session is already active in this chat')
      } else if (info.quarantine.has(sourceId)) {
        throw new AcpError('busy', 'this ACP session is still closing or unconfirmed')
      }
    }
    const pending = {
      info, virtual, method, targetId: method === 'session/new' ? null : sourceId,
      notifications: [], requests: [], adopted: false,
    }
    this.#pendingSetup = pending
    try {
      const result = await info.real.request(method, params, options)
      if (info !== this.#real || info.handled) throw new AcpError('connection-closed', 'the ACP process exited during session setup')
      if (virtual._isClosed()) {
        // The chat detached while the request was in flight.  The agent may
        // have made a session anyway, so never hand its id to the next chat.
        if (method === 'session/close') {
          if (sourceId !== null) this.#releaseRoute(info, virtual, sourceId)
        } else {
          if ((method === 'session/resume' || method === 'session/load') && sourceId !== null) {
            info.quarantine.add(sourceId)
          }
          const made = sessionIdOf(result?.sessionId)
          if (made !== null) info.quarantine.add(made)
        }
        throw new AcpError('connection-closed', 'the ACP connection closed during session setup')
      }
      if (method === 'session/close') {
        this.#releaseRoute(info, virtual, sourceId)
        const out = cloneResult(result)
        this.#adoptPending(pending)
        return out
      }
      const reported = result?.sessionId
      const made = reported === undefined || reported === null
        ? method === 'session/resume' || method === 'session/load' ? sourceId : null
        : sessionIdOf(reported)
      if (made === null) throw new AcpError('session-invalid', `${method} returned no valid session id`)
      if (method !== 'session/new' && method !== 'session/fork' && made !== sourceId) {
        throw new AcpError('session-invalid', `${method} changed the session id`)
      }
      if (method === 'session/fork' && made === sourceId) {
        throw new AcpError('session-invalid', 'session/fork returned the source session id')
      }
      if (this.#routes.has(made) || info.quarantine.has(made)) {
        // Never overwrite a live owner with an id reported by another setup.
        if (this.#routes.get(made) !== virtual || !virtual._owns(made)) info.quarantine.add(made)
        throw new AcpError('busy', 'the agent returned a session id which is already owned or still closing')
      }
      this.#claimRoute(info, virtual, made)
      this.#adoptPending(pending)
      if (method === 'session/fork' && sourceId !== null) await this.#retireForkSource(info, virtual, sourceId)
      return cloneResult(result)
    } catch (error) {
      if (method === 'session/close' && error instanceof AcpError && error.code === 'agent-error'
        && error.cause?.code === -32002) {
        // ACP defines an unknown session on close as already closed.
        this.#releaseRoute(info, virtual, sourceId)
        this.#adoptPending(pending)
        return {}
      }
      if (method === 'session/close') {
        if (sourceId !== null) this.#quarantine(info, virtual, sourceId)
      } else if ((method === 'session/resume' || method === 'session/load') && sourceId !== null) {
        // An explicit error, deadline or lost pipe after sending resume/load
        // cannot prove that the agent did not acquire the native session.
        info.quarantine.add(sourceId)
      }
      this.#refusePending(pending)
      throw error
    } finally {
      if (this.#pendingSetup === pending) this.#pendingSetup = null
    }
  }

  #claimRoute(info, virtual, id) {
    this.#routes.set(id, virtual)
    virtual._claim(id)
  }

  /**
   * A successful fork moves the chat to its new id.  If the agent advertised
   * session/close, retire the unused source branch; otherwise ownership stays
   * with this chat so a second client can never resume the still-open source.
   * A failed or ambiguous close quarantines the source without failing the
   * already-created fork or disturbing unrelated sessions.
   */
  async #retireForkSource(info, virtual, sourceId) {
    const close = info.initialized?.agentCapabilities?.sessionCapabilities?.close
    if (close === undefined) return
    try {
      await info.real.request('session/close', { sessionId: sourceId }, { timeoutMs: info.closeTimeoutMs })
      this.#releaseRoute(info, virtual, sourceId)
    } catch (error) {
      if (error instanceof AcpError && error.code === 'agent-error' && error.cause?.code === -32002) {
        this.#releaseRoute(info, virtual, sourceId)
      } else if (info === this.#real) {
        this.#quarantine(info, virtual, sourceId)
      }
    }
  }

  /** Release one root and its agent-announced descendants from routing. */
  #releaseRoute(info, virtual, id) {
    if (this.#routes.get(id) === virtual) this.#routes.delete(id)
    virtual._release(id)
    info.quarantine.delete(id)
    const children = this.#children.get(id)
    this.#children.delete(id)
    if (children !== undefined) {
      for (const child of children) {
        if (this.#routes.get(child) === virtual) {
          this.#routes.delete(child)
          virtual._release(child)
        }
        this.#releaseDescendants(info, virtual, child)
      }
    }
  }

  #releaseDescendants(info, virtual, id) {
    const children = this.#children.get(id)
    this.#children.delete(id)
    if (children === undefined) return
    for (const child of children) {
      if (this.#routes.get(child) === virtual) {
        this.#routes.delete(child)
        virtual._release(child)
      }
      info.quarantine.delete(child)
      // Only called for a confirmed close, which covers descendants too.
      this.#releaseDescendants(info, virtual, child)
    }
  }

  /** Quarantine a detached/unconfirmed session and descendants until real exit. */
  #quarantine(info, virtual, id) {
    if (!this.#routes.has(id) && !virtual._owns(id)) return
    info.quarantine.add(id)
    this.#routes.delete(id)
    virtual._release(id)
    for (const child of this.#children.get(id) ?? []) this.#quarantine(info, virtual, child)
  }

  #adoptPending(pending) {
    pending.adopted = true
    const notifications = pending.notifications.splice(0)
    const requests = pending.requests.splice(0)
    for (const item of notifications) {
      if (item.method === 'session/update') this.#onNotification(pending.info, item.method, item.params)
    }
    for (const item of requests) {
      void this.#dispatchRequest(pending.info, item.id, item.method, item.params)
    }
  }

  #refusePending(pending) {
    pending.adopted = true
    const requests = pending.requests.splice(0)
    pending.notifications.length = 0
    for (const item of requests) {
      if (this.#agentRequests.get(item.id) !== undefined) continue
      refuseAgentRequest(pending.info.real, item.id, item.method)
    }
  }

  #refuseVirtualRequests(virtual, info) {
    for (const [id, owner] of [...this.#agentRequests]) {
      if (owner.virtual !== virtual) continue
      this.#agentRequests.delete(id)
      refuseAgentRequest(info.real, id, owner.method)
    }
    for (const [id, owner] of [...this.#elicitationOwners]) {
      if (owner === virtual) this.#elicitationOwners.delete(id)
    }
  }

  #refuseOwnedRequests(info) {
    for (const [id, owner] of [...this.#agentRequests]) {
      if (owner.info !== info) continue
      this.#agentRequests.delete(id)
      refuseAgentRequest(info.real, id, owner.method)
    }
  }

  #onNotification(info, method, params) {
    if (info !== this.#real || info.handled) return
    if (method === '$/cancel_request') {
      const pending = this.#agentRequests.get(params?.requestId)
      if (pending?.info === info && !pending.virtual._isClosed()) {
        pending.virtual._options().onNotification?.(method, params)
      }
      return
    }
    if (method === 'elicitation/complete') {
      const id = typeof params === 'object' && params !== null ? params.elicitationId : null
      const owner = typeof id === 'string' ? this.#elicitationOwners.get(id) : undefined
      if (owner === undefined || owner._isClosed()) return
      this.#elicitationOwners.delete(id)
      try { owner._options().onNotification?.(method, params) } catch {}
      return
    }
    if (method !== 'session/update') return
    const id = sessionIdOf(params?.sessionId)
    if (id === null) return
    let owner = this.#routes.get(id)
    if (owner === undefined) {
      const pending = this.#pendingSetup
      if (pending !== null && !pending.adopted && pending.info === info && !pending.virtual._isClosed()
        && pending.notifications.length < 512) {
        pending.notifications.push({ method, params })
      }
      return
    }
    if (owner._isClosed()) return
    if (params.update?.sessionUpdate === 'subagent_update') {
      const child = sessionIdOf(params.update.sessionId)
      if (child !== null && child !== id && !this.#routes.has(child) && !info.quarantine.has(child)) {
        // Child routing is inherited from the immediate parent which announced it.
        this.#claimRoute(info, owner, child)
        let set = this.#children.get(id)
        if (set === undefined) { set = new Set(); this.#children.set(id, set) }
        set.add(child)
      }
    }
    try { owner._options().onNotification?.(method, params) } catch {}
  }

  #onAgentRequest(info, id, method, params) {
    if (info !== this.#real || info.handled) {
      if (info !== null) refuseAgentRequest(info.real, id, method)
      return DEFERRED
    }
    if (this.#agentRequests.has(id)) {
      // The id already belongs to an earlier request.  Answering this one,
      // even with a cancellation, would answer the first request as well.
      // Drop the conflicting request rather than corrupting that owner.
      return DEFERRED
    }
    const sessionId = sessionIdOf(params?.sessionId)
    const owner = sessionId === null ? undefined : this.#routes.get(sessionId)
    if (owner === undefined) {
      const pending = this.#pendingSetup
      if (pending !== null && !pending.adopted && pending.info === info && !pending.virtual._isClosed()
        && params?.sessionId !== undefined && pending.requests.some(item => item.id === id)) {
        // A conflicting id queued behind an in-flight setup is dropped for
        // the same reason: one JSON-RPC id can only receive one response.
        return DEFERRED
      }
      if (pending !== null && !pending.adopted && pending.info === info && !pending.virtual._isClosed()
        && params?.sessionId !== undefined && pending.requests.length < 128) {
        pending.requests.push({ id, method, params })
        return DEFERRED
      }
      refuseAgentRequest(info.real, id, method)
      return DEFERRED
    }
    void this.#dispatchRequest(info, id, method, params, owner)
    return DEFERRED
  }

  async #dispatchRequest(info, id, method, params, knownOwner) {
    if (this.#agentRequests.has(id)) {
      // Never overwrite or answer a request id that already has an owner.
      return
    }
    const owner = knownOwner ?? this.#routes.get(sessionIdOf(params?.sessionId))
    if (owner === undefined || owner._isClosed() || info !== this.#real) {
      refuseAgentRequest(info.real, id, method)
      return
    }
    if (method === 'elicitation/create') {
      const eid = typeof params?.elicitationId === 'string' && params.elicitationId !== '' ? params.elicitationId : null
      if (eid !== null) this.#elicitationOwners.set(eid, owner)
    }
    this.#agentRequests.set(id, { virtual: owner, info, method })
    const onRequest = owner._options().onRequest
    if (onRequest === undefined) {
      this.#agentRequests.delete(id)
      refuseAgentRequest(info.real, id, method)
      return
    }
    try {
      const outcome = await onRequest(id, method, params)
      const current = this.#agentRequests.get(id)
      if (current?.virtual !== owner) return
      this.#agentRequests.delete(id)
      const eid = typeof params?.elicitationId === 'string' ? params.elicitationId : null
      if (outcome === DEFERRED) {
        // Re-register as deferred so the virtual's later respond() finds it.
        this.#agentRequests.set(id, { virtual: owner, info, method })
        return
      }
      if (eid !== null) this.#elicitationOwners.delete(eid)
      if (info !== this.#real || info.handled || owner._isClosed()) return
      info.real.respond(id, outcome === undefined ? null : outcome)
    } catch (error) {
      const current = this.#agentRequests.get(id)
      if (current?.virtual !== owner) return
      this.#agentRequests.delete(id)
      const eid = typeof params?.elicitationId === 'string' ? params.elicitationId : null
      if (eid !== null) this.#elicitationOwners.delete(eid)
      if (info !== this.#real || info.handled) return
      info.real.respondError(id, -32603, `client failed to handle ${method}: ${error instanceof Error ? error.message : 'unknown error'}`)
    }
  }
}
