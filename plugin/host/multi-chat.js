import { randomUUID } from 'node:crypto'
import { AcpError } from './acp-connection.js'
import { AntigravityChat } from './chat.js'
import { AcpRouter } from './acp-router.js'
import { CliInfoService } from './cli-info.js'
import { CliUpdateService } from './cli-update.js'
import { multiSessionMinVersion, supportsMultiSession } from './config.js'
import { hasCustomApiEnabled, hasGatewayCustomApiEnabled } from './custom-api.js'
import { AgentProcessGate, hostAgentProcessGate } from './process-gate.js'
import { QuotaService } from './quota.js'

const STOPPING_BUSY_MESSAGE = 'The previous agent process has not exited yet; try again once it is gone.'
const busy = (message = 'Another session operation is in progress.') => ({ ok: false, error: { code: 'busy', message } })
export const SESSION_CHANGED_ERROR = Object.freeze({
  ok: false,
  error: Object.freeze({ code: 'session-changed', message: 'The selected conversation changed. Refresh and try again.' }),
})
const changed = () => ({ ok: false, error: { ...SESSION_CHANGED_ERROR.error } })

/** One owner-visible selection. Each slot retains its own turn, approvals, transcript,
 * send ledger and idle timer. No background action ever replays or sends a prompt. */
export class MultiChat {
  #config
  #pid
  #router = new AcpRouter()
  #routerMultiSession = null
  #slots = new Map()
  #active = randomUUID()
  #recent = new Map()
  #summaryCache = new Map()
  #landingDirectory = null
  #rev = 0
  #listeners = new Set()
  #disposed = false
  #lifecycleBusy = false
  #hasMultipleSlots = false
  #create
  #timeout
  #quota
  #cli
  #cliUpdate

  constructor(config, listWorkspaces = () => [], history = null, processGate = null, options = {}) {
    this.#config = config
    this.#pid = Number.isInteger(options?.pid) && options.pid > 0 ? options.pid : process.pid
    const gate = processGate ?? (config.mode === 'real' ? hostAgentProcessGate() : new AgentProcessGate())
    this.#timeout = config.teardownTimeoutMs
    // Account quota and CLI version/update state belong to the Host binary, not a single tab.
    this.#quota = options?.quota ?? new QuotaService({
      mode: config.mode, enabled: config.real.enabled, executable: config.real.command,
      env: { ...process.env, ...config.real.env },
      cwd: config.real.workingDirectory ?? config.sessionWorkingDirectory ?? process.cwd(),
      logger: options?.logger ?? null,
    })
    this.#cli = options?.cliInfo ?? new CliInfoService({
      executable: config.mode === 'real' && config.real.enabled ? config.real.command : null,
      env: { ...process.env, ...config.real.env },
      runExclusive: task => {
        if (this.#disposed) throw new AcpError('disposed', 'This plugin instance has been disposed.')
        if (this.#router.active) throw new AcpError('busy', 'End the active Antigravity session before running a separate CLI command.')
        return this.#current.runReadOnlyExclusive(task)
      },
    })
    this.#cliUpdate = new CliUpdateService({
      mode: config.mode,
      enabled: config.real.enabled,
      executable: config.real.command,
      cliInfo: this.#cli,
      getRunningVersion: () => this.#runningVersion(),
      runExclusive: async task => {
        if (this.#disposed) throw new AcpError('disposed', 'This plugin instance has been disposed.')
        if (!this.#onlyForeground()) throw new AcpError('busy', 'End other sessions before updating.')
        if (!(await this.#awaitRouterStopping())) throw new AcpError('busy', STOPPING_BUSY_MESSAGE)
        return await this.#current.runUpdateExclusive(task)
      },
    })
    this.#create = (visible = true) => {
      let chat
      chat = new AntigravityChat(config, listWorkspaces, history, null, null, null, gate, null, process.platform, {
        router: this.#router, quota: this.#quota, cli: this.#cli, cliUpdate: this.#cliUpdate,
        multiSession: () => this.#multiSessionForRouter(),
        changed: () => { if (visible) this.#onSlotChanged(chat) },
      }, ...(options?.launchSpec ? [options.launchSpec] : []))
      return chat
    }
    this.#slots.set(this.#active, this.#create())
  }

  #multiSessionForRouter() {
    if (this.#router.active && this.#routerMultiSession !== null) return this.#routerMultiSession
    return supportsMultiSession(this.#config, this.#runningVersion() ?? this.#cli.read().installedVersion, this.#pid)
  }

  async #prepareMultiSession() {
    if (!this.#router.active) {
      this.#routerMultiSession = null
      if (this.#config.mode === 'real' && this.#config.real.enabled) {
        await this.#cli.ensure()
      }
      const allowed = supportsMultiSession(this.#config, this.#cli.read().installedVersion, this.#pid)
      this.#routerMultiSession = allowed
      return allowed
    }
    if (this.#routerMultiSession === null) {
      this.#routerMultiSession = supportsMultiSession(
        this.#config,
        this.#runningVersion() ?? this.#cli.read().installedVersion,
        this.#pid,
      )
    }
    return this.#routerMultiSession
  }

  #hasActiveSlot() {
    return [...this.#slots.values()].some(chat => chat.getProcessActive())
  }

  #hasRetiringSlot() {
    return [...this.#slots.values()].some(chat => chat.isRetiring())
  }

  #hasLiveSession() {
    return this.#router.active || this.#hasActiveSlot()
  }

  #singleSessionBusy() {
    if (hasCustomApiEnabled(this.#config) && !hasGatewayCustomApiEnabled(this.#config)) {
      return busy('Custom API mode uses one authenticated process. End the active conversation first.')
    }
    return busy(`Multi-session chat requires Antigravity CLI ${multiSessionMinVersion(this.#pid)} or newer. End the active conversation first.`)
  }

  #runningVersion() {
    if (this.#current?.runningAgentVersion) return this.#current.runningAgentVersion
    for (const chat of this.#slots.values()) {
      if (chat.runningAgentVersion) return chat.runningAgentVersion
    }
    return null
  }

  get #current() { return this.#slots.get(this.#active) }

  #syncSummaryCache() {
    this.#summaryCache.clear()
    for (const [slot, chat] of this.#slots) {
      const summary = chat.sessionSummary(slot)
      this.#summaryCache.set(slot, summary ? JSON.stringify(summary) : null)
    }
  }

  #onSlotChanged(chat) {
    if (chat === this.#current) {
      this.#bump()
      return
    }
    let ownerSlot = null
    for (const [slot, candidate] of this.#slots) {
      if (candidate === chat) { ownerSlot = slot; break }
    }
    if (ownerSlot === null) return
    const summary = chat.sessionSummary(ownerSlot)
    const nextKey = summary ? JSON.stringify(summary) : null
    if (this.#summaryCache.get(ownerSlot) === nextKey) return
    this.#summaryCache.set(ownerSlot, nextKey)
    this.#bump()
  }

  #bump() {
    this.#syncSummaryCache()
    this.#rev++
    const listeners = [...this.#listeners]
    this.#listeners.clear()
    for (const wake of listeners) wake()
  }

  watchState(rev, wake) {
    if (this.#disposed || rev !== this.#rev) wake()
    else this.#listeners.add(wake)
    return () => this.#listeners.delete(wake)
  }

  getSnapshot() {
    const liveSessions = []
    const seen = new Set()
    // Order live sessions by most recently foregrounded first so global entry
    // and upward switcher lists surface recent work at the top.
    for (const slot of [...this.#recent.keys()].reverse()) {
      const chat = this.#slots.get(slot)
      if (!chat) continue
      const summary = chat.sessionSummary(slot)
      if (!summary) continue
      seen.add(slot)
      liveSessions.push(summary)
    }
    for (const [slot, chat] of this.#slots) {
      if (seen.has(slot)) continue
      const summary = chat.sessionSummary(slot)
      if (summary) liveSessions.push(summary)
    }
    return { ...this.#current.getSnapshot(), rev: this.#rev, activeSlot: this.#active, liveSessions, workspaceSelection: true }
  }

  // Older clients can still finish their first single session. Once a second
  // slot exists, a missing selection fence must never silently target a sibling.
  acceptsSlot(slot) { return slot === this.#active || (slot === undefined && !this.#hasMultipleSlots) }
  getProcessActive() { return this.#router.active || this.#lifecycleBusy }
  getDiagnostics() {
    const running = [...this.#slots.values()].find(chat => chat.getProcessActive())
    return this.#current.getDiagnostics(running?.routerPid)
  }
  getUsage(refresh) { return this.#current.getUsage(refresh) }
  clearUsage() { return this.#current.clearUsage() }
  renameSession(title) { return this.#current.renameSession(title) }
  getCliUpdate() { return this.#current.getCliUpdate() }
  checkCliUpdate() { return this.#current.checkCliUpdate() }
  listHistory(...args) { return this.#current.listHistory(...args) }
  getLatestHistory(...args) { return this.#current.getLatestHistory(...args) }
  deleteHistory(...args) { return this.#current.deleteHistory(...args) }
  openHistory(id) { return this.#current.openHistory(id) }
  closeHistory() { return this.#current.closeHistory() }
  setOption(...args) { return this.#current.setOption(...args) }
  send(input) { return this.#current.send(input) }
  sendToSlot(slot, input) {
    if (this.#disposed) return { ok: false, error: { code: 'disposed', message: 'Chat has been disposed.' } }
    const target = this.#slots.get(slot)
    if (!target) return changed()
    const outcome = target.send(input)
    return outcome.ok === true
      ? { ok: true, targetSnapshot: target.getSnapshot(), duplicate: outcome.duplicate === true }
      : outcome
  }
  cancel() { return this.#current.cancel() }
  cancelSubagent(id) { return this.#current.cancelSubagent(id) }
  choosePermission(...args) { return this.#current.choosePermission(...args) }
  answerElicitation(input) { return this.#current.answerElicitation(input) }

  // Serialize lifecycle changes only. Existing turns and permission replies
  // remain independent while another session initializes or closes.
  async #exclusive(action) {
    if (this.#disposed) return { ok: false, error: { code: 'disposed', message: 'Chat has been disposed.' } }
    if (this.#lifecycleBusy) return busy()
    this.#lifecycleBusy = true
    try { return await action() } finally { this.#lifecycleBusy = false }
  }

  withSettingsEdit(edit) {
    if (this.#router.active) return { ok: false, error: { code: 'settings-session-active', message: 'End active sessions before saving settings.' } }
    return this.#exclusive(() => this.#current.withSettingsEdit(edit))
  }

  async #awaitRouterStopping() {
    const needsWait = () => this.#router.closing || (!this.#hasActiveSlot() && this.#hasRetiringSlot())
    if (!needsWait()) return true
    const budget = Number.isFinite(this.#timeout) && this.#timeout > 0 ? this.#timeout : 5000
    const deadline = Date.now() + budget
    while (needsWait()) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      if (!this.#hasActiveSlot() && this.#hasRetiringSlot()) {
        const retiring = [...this.#slots.values()].filter(chat => chat.isRetiring())
        const settled = await Promise.all(retiring.map(chat => chat.awaitRetirement(remaining)))
        if (settled.some(ok => ok !== true)) return false
      }
      if (this.#router.closing) {
        const left = deadline - Date.now()
        if (left <= 0) return false
        let timer = null
        try {
          const stopped = await Promise.race([
            this.#router.whenStopping().then(() => true),
            new Promise(resolve => { timer = setTimeout(() => resolve(false), left) }),
          ])
          if (!stopped) return false
        } finally {
          if (timer !== null) clearTimeout(timer)
        }
      }
    }
    return true
  }

  #onlyForeground() {
    return [...this.#slots.values()].every(chat => chat === this.#current || !chat.getProcessActive())
  }

  withPluginUpdate(update) {
    return this.#exclusive(async () => {
      if (!(await this.#awaitRouterStopping()) || this.#disposed || this.#hasLiveSession()) return busy()
      return this.#current.withSettingsEdit(update)
    })
  }

  installCliUpdate() {
    return this.#exclusive(async () => {
      if (!this.#onlyForeground()) return busy('End other sessions before updating.')
      if (!(await this.#awaitRouterStopping())) return busy(STOPPING_BUSY_MESSAGE)
      return this.#current.installCliUpdate()
    })
  }

  handoff(input = {}) {
    return this.#exclusive(async () => {
      const offline = input?.source === 'suspended' || input?.source === 'history' || input?.historyId !== undefined
      if (!offline && !this.#onlyForeground()) return busy('End other sessions before terminal handoff.')
      if (!(await this.#awaitRouterStopping())) return busy(STOPPING_BUSY_MESSAGE)
      if (offline && this.#hasLiveSession()) return busy('End active sessions before terminal handoff.')
      return this.#current.handoff(input)
    })
  }

  forkSession(input) { return this.#exclusive(() => this.#current.forkSession(input)) }

  listSessions(directory) {
    return this.#exclusive(async () => {
      if (!(await this.#awaitRouterStopping())) return busy(STOPPING_BUSY_MESSAGE)
      const allowMulti = await this.#prepareMultiSession()
      if (!allowMulti && this.#hasLiveSession()) {
        return this.#singleSessionBusy()
      }
      if (!this.#current.getProcessActive()) return this.#current.listSessions(directory)
      const reader = this.#create(false)
      try { return await reader.listSessions(directory) } finally { reader.dispose() }
    })
  }

  #select(slot) {
    const next = this.#slots.get(slot)
    if (!next || this.#disposed) return changed()
    const previous = this.#current
    previous.closeHistory()
    if (previous !== next && !previous.sessionSummary(this.#active)) {
      this.#recent.delete(this.#active)
      this.#summaryCache.delete(this.#active)
      this.#slots.delete(this.#active)
      previous.dispose()
    }
    this.#active = slot
    this.#rememberCurrent()
    this.#bump()
    return { ok: true }
  }

  selectSlot(slot) {
    if (this.#lifecycleBusy) return busy()
    return this.#select(slot)
  }

  #rememberCurrent() {
    const current = this.#current.sessionSummary(this.#active)
    if (!current) return
    this.#landingDirectory = null
    this.#recent.delete(this.#active)
    this.#recent.set(this.#active, current.directory)
  }

  // Navigation only: select the last foreground slot, never the last worker
  // to stream a token. A landing view has no ACP connection or native ID.
  selectWorkspace(directory) {
    if (this.#lifecycleBusy || this.#disposed) return busy()
    const view = this.#current.getSnapshot()
    if (!view.projects.some(project => project.path === directory)) return changed()
    this.#current.closeHistory()
    this.#rememberCurrent()
    for (const [slot, project] of [...this.#recent].reverse()) {
      if (project === directory && this.#slots.get(slot)?.sessionSummary(slot)?.directory === directory) {
        return this.#select(slot)
      }
    }
    if (!this.#current.sessionSummary(this.#active) && (this.#landingDirectory === directory || view.lastSession?.directory === directory
      || (this.#landingDirectory === null && !view.lastSession && view.phase === 'idle'))) {
      this.#landingDirectory = directory
      return { ok: true }
    }
    const slot = randomUUID()
    this.#slots.set(slot, this.#create())
    this.#hasMultipleSlots = true
    this.#landingDirectory = directory
    return this.#select(slot)
  }

  async #open(action) {
    // Publish the new slot only once setup succeeds. A failed handshake must
    // not steal selection, close an existing worker, or drop its draft.
    const candidate = this.#create()
    const slot = randomUUID()
    this.#candidate = candidate
    try {
      const result = await action(candidate)
      if (!result.ok || this.#disposed) return result.ok ? changed() : result
      this.#slots.set(slot, candidate)
      this.#hasMultipleSlots = true
      return this.#select(slot)
    } finally {
      this.#candidate = null
      if (!this.#slots.has(slot)) candidate.dispose()
    }
  }
  #candidate = null

  connect(directory, options = {}) {
    return this.#exclusive(async () => {
      if (!(await this.#awaitRouterStopping())) return busy(STOPPING_BUSY_MESSAGE)
      const allowMulti = await this.#prepareMultiSession()
      if (!allowMulti && this.#hasLiveSession()) {
        if (options.newSession || options.replace || !this.#current.getProcessActive()) {
          return this.#singleSessionBusy()
        }
      }
      if (allowMulti && (options.newSession || options.replace) && this.#current.sessionSummary(this.#active)) {
        return this.#open(chat => chat.connect(directory, { additionalDirectories: options.additionalDirectories }))
      }
      const result = await this.#current.connect(directory, options)
      if (result.ok) this.#rememberCurrent()
      return result
    })
  }

  resumeSession(directory, sessionId, historyId, options = {}) {
    return this.#exclusive(async () => {
      if (!(await this.#awaitRouterStopping())) return busy(STOPPING_BUSY_MESSAGE)
      const current = this.#current
      if (historyId !== undefined) {
        const viewed = current.getSnapshot().viewingHistory
        if (!viewed || viewed.id !== historyId) return changed()
        sessionId = viewed.nativeSessionId
        directory = viewed.project
      }
      for (const [slot, chat] of this.#slots) {
        const summary = chat.sessionSummary(slot)
        if (!summary || summary.sessionId !== sessionId) continue
        if (directory && summary.directory !== directory) return changed()
        if (summary.phase === 'idle' || summary.phase === 'error') {
          const allowMulti = await this.#prepareMultiSession()
          if (!allowMulti && this.#hasLiveSession()) return this.#singleSessionBusy()
          const result = await chat.resumeSession(directory, sessionId, chat === current ? historyId : undefined, options)
          if (!result.ok) return result
        }
        return this.#select(slot)
      }
      const allowMulti = await this.#prepareMultiSession()
      if (!allowMulti && this.#hasLiveSession()) return this.#singleSessionBusy()
      if (!current.sessionSummary(this.#active)) {
        const result = await current.resumeSession(directory, sessionId, historyId, options)
        if (result.ok) this.#rememberCurrent()
        return result
      }
      return this.#open(async chat => {
        if (historyId !== undefined) {
          const opened = await chat.openHistory(historyId)
          if (!opened.ok) return opened
          if (chat.getSnapshot().viewingHistory?.nativeSessionId !== sessionId) return changed()
        }
        return chat.resumeSession(directory, sessionId, historyId, options)
      })
    })
  }

  disconnect() {
    if (this.#lifecycleBusy) return busy()
    const directory = this.#current.sessionSummary(this.#active)?.directory
    const outcome = this.#current.disconnect()
    if (outcome.ok) this.#recent.delete(this.#active)
    if (outcome.ok && this.#slots.size > 1) {
      const next = [...this.#recent].reverse().find(([, project]) => project === directory)?.[0]
        ?? [...this.#slots.keys()].reverse().find(id => id !== this.#active)
      this.#select(next)
    } else if (outcome.ok) {
      // Keep the local last-session preview and the exit barrier, but never
      // reuse its composer or allow a delayed close to hit the next session.
      const previous = this.#current
      this.#slots.delete(this.#active)
      this.#active = randomUUID()
      this.#slots.set(this.#active, previous)
      this.#bump()
    }
    return outcome
  }

  async dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.#candidate?.dispose()
    this.#cli.dispose()
    const cliUpdateStopped = Promise.resolve(this.#cliUpdate.dispose()).catch(() => {})
    const quotaStopped = Promise.resolve(this.#quota.dispose()).catch(() => {})
    for (const chat of this.#slots.values()) chat.dispose()
    this.#bump()
    let timer
    try {
      await Promise.race([Promise.all([this.#router.whenIdle(), quotaStopped, cliUpdateStopped]), new Promise(resolve => { timer = setTimeout(resolve, this.#timeout) })])
    } finally {
      clearTimeout(timer)
      this.#router.dispose()
    }
  }
}
