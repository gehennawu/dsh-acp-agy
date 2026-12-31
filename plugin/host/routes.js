/**
 * The small HTTP surface the sidebar page uses.
 *
 * Routes are exact paths under `/dsh-antigravity-chat/` and keep the Web
 * server's default admission (a live owner Peer), so only this browser session
 * reaches them. The settings routes check eligible CLI files and edit this
 * plugin's own Loader row; they do not expose a general filesystem or shell API.
 */

import { randomUUID } from 'node:crypto'
import { MAX_TOTAL_ATTACHMENT_BYTES } from './config.js'
import { SESSION_CHANGED_ERROR } from './multi-chat.js'
import { redact } from './redact.js'
import { createSettings } from './settings.js'
import { createPluginUpdate } from './plugin-update.js'
import { createReleaseNotes } from './release-notes.js'

/** Base path shared with the browser half. */
export const ROUTE_BASE = '/dsh-antigravity-chat'

/** Fraction of a byte that base64 encoding adds. */
const BASE64_INFLATION = 4 / 3

/** A request rejection with an HTTP status. */
class HttpError extends Error {
  /**
   * @param {number} status - HTTP status to answer.
   * @param {string} code - stable machine code for the browser.
   * @param {string} message - English detail.
   */
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - response sink.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable body.
 * @returns {void}
 */
function respondJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

/**
 * Read a JSON request body within a byte budget.
 * @param {import('node:http').IncomingMessage} req - request stream.
 * @param {number} limit - maximum accepted bytes.
 * @returns {Promise<Record<string, unknown>>} parsed body; an empty body is `{}`.
 * @throws {HttpError} for an oversized or malformed body.
 */
async function readJsonBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      throw new HttpError(413, 'request-too-large', `the request body exceeds ${limit} bytes`)
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid-request', 'the request body is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid-request', 'the request body must be a JSON object')
  }
  return parsed
}

/**
 * Register every chat route for one plugin instance.
 * @param {{webServer: {register: (route: object) => () => void}}} ctx - owning Host context.
 * @param {import('./chat.js').AntigravityChat} chat - chat state machine.
 * @param {ReturnType<typeof import('./config.js').normalizeConfig>} config - normalized config.
 * @param {ReturnType<typeof createSettings>} [settings] - optional editable settings facade.
 * @returns {() => void} disposer removing every registered route.
 */
export function registerChatRoutes(ctx, chat, config, settings = createSettings({ config, chat })) {
  const maxPromptAttachmentBytes = Math.min(8 * config.maxAttachmentBytes, MAX_TOTAL_ATTACHMENT_BYTES)
  const limit = Math.round(maxPromptAttachmentBytes * BASE64_INFLATION) + 65536
  const disposers = []
  const stateInstance = randomUUID()
  const stateWaiters = new Set()

  /**
   * Register one exact route under the shared base.
   * @param {string} suffix - path suffix such as `/state`.
   * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, peer?: {signal: AbortSignal}) => void} handler - request handler.
   * @returns {void}
   */
  const route = (suffix, handler) => {
    disposers.push(ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}${suffix}`, auth: 'required', handler }))
  }

  /**
   * Wrap one mutating action with method checking, body parsing and error folding.
   * @param {(body: Record<string, unknown>) => unknown} action - action implementation.
   * @param {{bodyLimit?: number, requireJson?: boolean, sessionAction?: boolean, allowTargetSlot?: boolean}} [options] - route guards.
   * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler.
   */
  const post = (action, { bodyLimit = limit, requireJson = false, sessionAction = true, allowTargetSlot = false } = {}) => (req, res) => {
    if (req.method !== 'POST') {
      if (res.writableEnded) return
      res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (requireJson && !/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type'] ?? '')) {
      respondJson(res, 415, { ok: false, error: { code: 'invalid-request', message: 'Expected application/json.' } })
      return
    }
    void (async () => {
      try {
        const body = await readJsonBody(req, bodyLimit)
        const targeted = allowTargetSlot && typeof body.targetSlot === 'string' && body.targetSlot !== ''
        if (sessionAction && !targeted && chat.acceptsSlot && !chat.acceptsSlot(body.expectSlot)) {
          respondJson(res, 200, SESSION_CHANGED_ERROR)
          return
        }
        const result = await action(body)
        respondJson(res, 200, result)
      } catch (error) {
        if (error instanceof HttpError) {
          respondJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
          return
        }
        respondJson(res, 500, {
          ok: false,
          error: { code: 'internal', message: redact(error instanceof Error ? error.message : 'internal error') },
        })
      }
    })()
  }

  const readRoute = (suffix, read, write) => route(suffix, (req, res, peer) => {
    if (req.method === 'GET' || req.method === 'HEAD') return read(req, res, peer)
    if (write && req.method === 'POST') return write(req, res)
    if (res.writableEnded) return
    res.writeHead(405, { Allow: write ? 'GET, HEAD, POST' : 'GET, HEAD', 'Cache-Control': 'no-store' })
    res.end()
  })

  // Wait on the existing owner-only route. A deadline also refreshes workspace
  // registry data, which can change independently of the chat revision.
  readRoute('/state', (req, res, peer) => {
    const url = new URL(req.url ?? `${ROUTE_BASE}/state`, 'http://localhost')
    const answer = () => {
      if (res.destroyed || res.writableEnded) return
      if (peer?.signal?.aborted) { res.destroy(); return }
      const value = chat.getSnapshot()
      respondJson(res, 200, { ok: true, value, cursor: `${stateInstance}:${value.rev}` })
    }
    if (url.searchParams.get('view') === 'process') {
      if (res.destroyed || res.writableEnded) return
      if (peer?.signal?.aborted) { res.destroy(); return }
      respondJson(res, 200, { ok: true, value: { active: chat.getProcessActive() } })
      return
    }
    const cursor = url.searchParams.get('since') ?? ''
    const prefix = `${stateInstance}:`
    const rev = cursor.startsWith(prefix) ? Number(cursor.slice(prefix.length)) : -1
    if (req.method !== 'GET' || !Number.isSafeInteger(rev) || rev < 0 || cursor !== `${prefix}${rev}`
      || stateWaiters.size >= 32 || typeof chat.watchState !== 'function') {
      answer()
      return
    }
    if (res.destroyed) return
    if (peer?.signal?.aborted) { res.destroy(); return }
    let timer
    let stopWatching = () => {}
    const cleanup = () => {
      if (!stateWaiters.delete(unload)) return false
      stopWatching()
      clearTimeout(timer)
      res.off('close', cleanup)
      peer?.signal?.removeEventListener('abort', abort)
      return true
    }
    const finish = () => { if (cleanup()) answer() }
    const unload = () => {
      if (cleanup()) respondJson(res, 503, { ok: false, error: { code: 'reloading', message: 'the chat service is reloading' } })
    }
    const abort = () => { if (cleanup()) res.destroy() }
    stateWaiters.add(unload)
    res.once('close', cleanup)
    peer?.signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(finish, 15000)
    // Run after the chat has finished the current synchronous update; this also
    // keeps HTTP response work out of the ACP state machine's notification path.
    stopWatching = chat.watchState(rev, () => queueMicrotask(finish))
  })

  readRoute('/diagnostics', (req, res) => {
    respondJson(res, 200, { ok: true, value: chat.getDiagnostics() })
  })

  const updates = createPluginUpdate(() => ctx.get?.('pluginManager'), chat)
  const releaseNotes = createReleaseNotes()
  const updateGuard = { bodyLimit: 1024, requireJson: true, sessionAction: false }
  readRoute('/plugin-update', (req, res) => respondJson(res, 200, updates.read()))
  route('/plugin-update/check', post(() => updates.check(), updateGuard))
  route('/plugin-update/install', post(body => updates.install(body.version), updateGuard))

  readRoute('/cli-update', (req, res) => {
    const value = typeof chat.getCliUpdate === 'function'
      ? chat.getCliUpdate()
      : { ok: true, value: chat.getDiagnostics?.()?.cliUpdate ?? null }
    respondJson(res, 200, value)
  })
  route('/cli-update/check', post(async () => chat.checkCliUpdate(), { sessionAction: false }))

  route('/cli-update/install', post(async () => chat.installCliUpdate(), { sessionAction: false }))

  readRoute('/release-notes', (req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? `${ROUTE_BASE}/release-notes`, 'http://localhost')
        const target = url.searchParams.get('target') ?? ''
        const refresh = url.searchParams.get('refresh') === '1'
        respondJson(res, 200, await releaseNotes.read(target, { refresh }))
      } catch (error) {
        respondJson(res, 500, {
          ok: false,
          error: { code: 'release-notes-unavailable', message: redact(error instanceof Error ? error.message : 'release notes failed') },
        })
      }
    })()
  })

  const saveSettings = post(body => settings.save(body), { bodyLimit: 163840, requireJson: true, sessionAction: false })
  readRoute('/settings', (req, res) => respondJson(res, 200, settings.read()), saveSettings)
  route('/settings/discover', post(body => settings.discover(body), { bodyLimit: 32768, requireJson: true, sessionAction: false }))

  const clearUsage = post(async body => {
    if (body.action !== 'clear') {
      throw new HttpError(400, 'invalid-request', 'usage action must be "clear"')
    }
    return typeof chat.clearUsage === 'function' ? chat.clearUsage() : { ok: true }
  }, { bodyLimit: 1024, requireJson: true, sessionAction: false })

  readRoute('/usage', (req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? `${ROUTE_BASE}/usage`, 'http://localhost')
        const refresh = url.searchParams.get('refresh') === '1'
        respondJson(res, 200, await chat.getUsage(refresh))
      } catch (error) {
        respondJson(res, 500, {
          ok: false,
          error: { code: 'usage-failed', message: redact(error instanceof Error ? error.message : 'usage read failed') },
        })
      }
    })()
  }, clearUsage)

  route('/connect', post(async body => {
    const outcome = await chat.connect(body.directory, {
      replace: body.replace === true,
      additionalDirectories: body.additionalDirectories,
      ...(body.newSession === true ? { newSession: true } : {}),
    })
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/select-slot', post(async body => {
    if (typeof chat.selectSlot !== 'function') return SESSION_CHANGED_ERROR
    const outcome = chat.selectSlot(body.slot)
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/select-workspace', post(async body => {
    if (typeof chat.selectWorkspace !== 'function') return SESSION_CHANGED_ERROR
    const outcome = chat.selectWorkspace(body.directory)
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/config-option', post(async body => {
    const outcome = await chat.setOption(body.configId, body.value)
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/disconnect', post(async () => {
    const outcome = chat.disconnect()
    if (outcome?.ok === false) return outcome
    return { ok: true, value: chat.getSnapshot() }
  }))

  route('/rename', post(async body => {
    if (typeof body.title !== 'string' || body.title.trim() === '') {
      throw new HttpError(400, 'invalid-request', 'a rename request needs a non-empty title')
    }
    if (typeof chat.renameSession !== 'function') {
      return { ok: false, error: { code: 'rename-unsupported', message: 'This Host does not support renaming.' } }
    }
    const outcome = await chat.renameSession(body.title)
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }, { bodyLimit: 4096, requireJson: true }))

  route('/sessions', post(async body => chat.listSessions(body.directory)))

  const listHistory = post(async body => chat.listHistory(
    body.directory ?? body.project,
    body.q,
    { allProjects: body.allProjects === true },
  ))

  readRoute('/history', (req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? `${ROUTE_BASE}/history`, 'http://localhost')
        const project = url.searchParams.get('directory') ?? url.searchParams.get('project') ?? undefined
        if (url.searchParams.get('view') === 'latest') {
          respondJson(res, 200, await chat.getLatestHistory(project))
          return
        }
        const query = url.searchParams.get('q') ?? undefined
        const allProjects = url.searchParams.get('all') === '1'
        respondJson(res, 200, await chat.listHistory(project, query, { allProjects }))
      } catch (error) {
        respondJson(res, 500, {
          ok: false,
          error: { code: 'internal', message: redact(error instanceof Error ? error.message : 'internal error') },
        })
      }
    })()
  }, listHistory)

  route('/history/open', post(async body => {
    const outcome = await chat.openHistory(body.id)
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/history/close', post(async () => {
    chat.closeHistory()
    return { ok: true, value: chat.getSnapshot() }
  }))

  route('/history/delete', post(async body => chat.deleteHistory(body.id)))

  route('/resume', post(async body => {
    const outcome = await chat.resumeSession(body.directory, body.sessionId, body.historyId, {
      replace: body.replace === true, additionalDirectories: body.additionalDirectories,
    })
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/handoff', post(async body => {
    const source = body.source
    if (source !== undefined && source !== 'live' && source !== 'suspended' && source !== 'history') {
      throw new HttpError(400, 'invalid-request', 'handoff source must be live, suspended, or history')
    }
    if (body.historyId !== undefined && (typeof body.historyId !== 'string' || body.historyId.trim() === '')) {
      throw new HttpError(400, 'invalid-request', 'handoff historyId must be a non-empty string')
    }
    const input = {}
    if (source !== undefined) input.source = source
    if (body.historyId !== undefined) input.historyId = body.historyId
    const outcome = await chat.handoff(input)
    return outcome.ok === true ? { ok: true, value: outcome.value } : outcome
  }))

  route('/fork', post(async body => {
    if (typeof body.sendFence !== 'string' || body.sendFence === '') {
      throw new HttpError(400, 'invalid-request', 'a fork request needs its connection fence')
    }
    if (typeof body.expectSessionId !== 'string' || body.expectSessionId === ''
      || typeof body.expectDirectory !== 'string' || body.expectDirectory === '') {
      throw new HttpError(400, 'invalid-request', 'a fork request needs its bound session and workspace')
    }
    if (body.messageId !== undefined && body.messageId !== null && (typeof body.messageId !== 'string' || body.messageId.trim() === '')) {
      throw new HttpError(400, 'invalid-request', 'a fork messageId must be a non-empty string')
    }
    const outcome = await chat.forkSession({
      sendFence: body.sendFence,
      expectSessionId: body.expectSessionId,
      expectDirectory: body.expectDirectory,
      ...(body.messageId !== undefined && body.messageId !== null ? { messageId: body.messageId } : {}),
    })
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/send', post(async body => {
    // The browser always binds a submission to the conversation and workspace
    // it was composed for, and gives it a stable key. Refuse a request that
    // omits either instead of silently treating it as a trusted internal call.
    if (typeof body.requestKey !== 'string' || body.requestKey === '') {
      throw new HttpError(400, 'invalid-request', 'a send request needs a request key')
    }
    if (typeof body.sendFence !== 'string' || body.sendFence === '') {
      throw new HttpError(400, 'invalid-request', 'a send request needs its connection fence')
    }
    if (typeof body.expectSessionId !== 'string' || body.expectSessionId === ''
      || typeof body.expectDirectory !== 'string' || body.expectDirectory === '') {
      throw new HttpError(400, 'invalid-request', 'a send request needs its bound session and workspace')
    }
    if (body.steer !== undefined && typeof body.steer !== 'boolean') {
      throw new HttpError(400, 'invalid-request', 'a steer flag must be a boolean')
    }
    const input = {
      text: body.text, attachments: body.attachments, requestKey: body.requestKey, sendFence: body.sendFence,
      expectSessionId: body.expectSessionId, expectDirectory: body.expectDirectory,
      expectTurnId: body.expectTurnId, expectTurnAt: body.expectTurnAt,
      resumeOptionsAck: body.resumeOptionsAck,
      ...(body.steer === true ? { steer: true } : {}),
    }
    if (typeof body.targetSlot === 'string' && body.targetSlot !== '') {
      if (typeof chat.sendToSlot !== 'function') return SESSION_CHANGED_ERROR
      const outcome = chat.sendToSlot(body.targetSlot, input)
      return outcome.ok === true
        ? { ok: true, value: chat.getSnapshot(), targetSnapshot: outcome.targetSnapshot, duplicate: outcome.duplicate === true }
        : outcome
    }
    const outcome = chat.send(input)
    return outcome.ok === true
      ? { ok: true, value: chat.getSnapshot(), duplicate: outcome.duplicate === true }
      : outcome
  }, { allowTargetSlot: true }))

  route('/cancel', post(async body => {
    // An optional child id cancels one announced subagent's work; a bodyless
    // request keeps cancelling the root turn exactly as before.
    const outcome = body.sessionId !== undefined ? chat.cancelSubagent(body.sessionId) : chat.cancel()
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/permission', post(async body => {
    // A card is rendered from one snapshot, and a replaced host instance
    // restarts its local counters while an old page can outlive it, so an
    // answer must name the card it came from. A missing or malformed id is
    // refused here rather than treated as the trusted in-process "answer
    // whichever card waits" form.
    if (typeof body.requestId !== 'string' || body.requestId === '') {
      throw new HttpError(400, 'invalid-request', 'a permission answer needs the request id it answers')
    }
    // `null` is the page's explicit "Decline and cancel turn" action. Any
    // other value must be the nonempty option id the card offered; a missing
    // optionId must never be read as that cancel.
    if (body.optionId !== null && (typeof body.optionId !== 'string' || body.optionId === '')) {
      throw new HttpError(400, 'invalid-request', 'a permission answer needs an option id or an explicit cancel')
    }
    const outcome = chat.choosePermission(body.optionId, body.requestId)
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  route('/elicitation', post(async body => {
    // An answer must name the question card it came from; a missing or
    // malformed id is refused rather than answered against whichever card is
    // waiting now in this or a replacement host instance.
    if (typeof body.requestId !== 'string' || body.requestId === '') {
      throw new HttpError(400, 'invalid-request', 'an elicitation answer needs the request id it answers')
    }
    const outcome = chat.answerElicitation({
      requestId: body.requestId,
      action: body.action,
      content: body.content,
    })
    return outcome.ok === true ? { ok: true, value: chat.getSnapshot() } : outcome
  }))

  return () => {
    updates.dispose()
    releaseNotes.dispose()
    for (const unload of stateWaiters) unload()
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // A route already removed with its Web server needs no further cleanup.
      }
    }
  }
}
