#!/usr/bin/env node
/**
 * Offline Agent Client Protocol stand-in.
 *
 * This is a test double, not an agent: it has no model, no network, no
 * credentials and no tools. It answers the stable ACP core this plugin speaks
 * (`initialize`, `session/new`, `session/list`, `session/resume`,
 * `session/prompt`, `session/cancel`, `session/update`,
 * `session/request_permission`) with scripted text so the sidebar page can be
 * accepted without starting Antigravity or touching a Google account.
 *
 * Session history is persisted in a small JSON file so a listing or a resume in
 * a later child process can see sessions created by an earlier one. The default
 * location is under the OS temporary directory, keyed by the working directory;
 * tests isolate it with `--state=<file>`. Only session ids, titles, timestamps
 * and the cwd are stored: no prompt text, attachments, credentials or agent
 * content.
 *
 * Optional flags, used only by the offline tests:
 *   --state=<file>       session-history file (default: temp dir, keyed by cwd)
 *   --trace=<file>       append one JSON line per received message
 *   --page-size=<n>      session/list page size, 1..50 (default 50)
 *   --seed=<n>           create n deterministic seeded sessions for this cwd
 *   --exit-delay=<ms>    delay process exit after SIGTERM, to test teardown
 *   --list-delay=<ms>    delay the session/list response, to test an in-flight abort
 *   --close-delay=<ms>   delay the session/close response, to test its short deadline
 *   --no-list            do not advertise sessionCapabilities.list
 *   --no-resume          do not advertise sessionCapabilities.resume
 *   --close              advertise sessionCapabilities.close (opt-in: it makes
 *                        teardown wait for one best-effort round trip)
 *   --fork               advertise and handle ACP session/fork
 *   --fork-message-id    attach step messageId values and honor _meta.jetbrains.air.fork
 *   --fork-delay=<ms>    delay the session/fork response, to test concurrency
 *   --fork-title=<text>  send session_info_update for the forked session
 *   --reject-fork        reject session/fork with -32602
 *   --fork-same-id       return the source sessionId from session/fork
 *   --hide-list-additional-directories  omit additionalDirectories from session/list
 *   --unknown-session-32002  return -32002 (not -32602) for missing runtime sessions
 *   --audio                  advertise promptCapabilities.audio
 *   --reject-media-32602     reject prompts containing attachments with -32602
 *   --subagent-on-resume announce a child session before the resume response
 *   --auto-review        advertise agentCapabilities._meta.antigravity.autoReview
 *   --acp-usage          advertise ACP /usage command and answer without a model call
 *   --model-family-effort give Fixture B a non-medium server default effort (High)
 *   --steering           advertise the official agent version and accept a second
 *                        session/prompt while a turn is running (ACP steering)
 *   --session-title      advertise sessionCapabilities.title and handle session/set_title
 *   --reject-title       return -32602 for session/set_title even when advertised
 *
 * Transport: JSON-RPC 2.0 as newline-delimited JSON on stdin/stdout. Diagnostics
 * go to stderr only, so stdout stays a clean protocol stream.
 */
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

/** Small delay so streamed chunks are observable in the UI. */
const CHUNK_DELAY_MS = 60

/** Safety valve for a permission request the client never answers. */
const PERMISSION_TIMEOUT_MS = 60000

/** Keep the fixture's temporary history bounded. */
const MAX_STORED_SESSIONS = 200

/** @type {Set<string>} */
const argv = new Set(process.argv.slice(2))
let keyAuthenticated = false

/** Commands the scripted session advertises when it is created or resumed. */
const SESSION_COMMANDS = [
  { name: 'fixture-plan', description: 'Draft a scripted plan', input: { hint: 'goal to plan' } },
  { name: 'fixture-review', description: 'Review the current scripted change' },
  ...(argv.has('--acp-usage') ? [{ name: 'usage', description: 'Show session context usage and account quota' }] : []),
]

/** Replacement command list advertised once a prompt turn starts. */
const TURN_COMMANDS = [
  { name: 'fixture-status', description: 'Show the scripted session status', input: { hint: 'area to inspect' } },
  { name: 'fixture-clear', description: 'Clear the scripted command menu' },
  ...(argv.has('--acp-usage') ? [{ name: 'usage', description: 'Show session context usage and account quota' }] : []),
]

/**
 * Read one `--name=value` argument.
 * @param {string} name - argument name.
 * @param {string | null} fallback - value when absent.
 * @returns {string | null} argument value.
 */
function option(name, fallback = null) {
  const prefix = `--${name}=`
  for (const argument of argv) {
    if (argument.startsWith(prefix)) return argument.slice(prefix.length)
  }
  return fallback
}

/**
 * Read one non-negative integer option, clamped.
 * @param {string} name - argument name.
 * @param {number} fallback - value when absent or malformed.
 * @param {number} minimum - lower bound.
 * @param {number} maximum - upper bound.
 * @returns {number} clamped integer.
 */
function integerOption(name, fallback, minimum, maximum) {
  const value = Number(option(name))
  if (!Number.isFinite(value)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)))
}

const PAGE_SIZE = integerOption('page-size', 50, 1, 50)
const SEED_COUNT = integerOption('seed', 0, 0, MAX_STORED_SESSIONS)
const EXIT_DELAY_MS = integerOption('exit-delay', 0, 0, 5000)
const LIST_DELAY_MS = integerOption('list-delay', 0, 0, 5000)
const CLOSE_DELAY_MS = integerOption('close-delay', 0, 0, 5000)
const FORK_DELAY_MS = integerOption('fork-delay', 0, 0, 5000)
const TITLE_ON_NEW = option('title-on-new')
const FORK_TITLE = option('fork-title')
const TRACE_PATH = option('trace')
const STATE_PATH = option('state') ?? join(
  tmpdir(),
  'dsh-antigravity-chat-fixture',
  `${createHash('sha1').update(process.env.DSH_OFFLINE_ROUTER_ROOT || process.cwd()).digest('hex')}.json`,
)

/** @type {{sessions: Record<string, {sessionId: string, cwd: string, title: string, updatedAt: string, model?: string, level?: string, mode?: string}>}} */
const store = { sessions: {} }

/**
 * Load the persisted session history, ignoring anything unusable.
 * @returns {void}
 */
function loadStore() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.sessions !== 'object' || parsed.sessions === null) return
    for (const [id, value] of Object.entries(parsed.sessions)) {
      if (typeof value !== 'object' || value === null) continue
      if (value.sessionId !== id || typeof value.cwd !== 'string' || typeof value.title !== 'string' || typeof value.updatedAt !== 'string') continue
      store.sessions[id] = {
        sessionId: id,
        cwd: value.cwd,
        title: value.title,
        updatedAt: value.updatedAt,
        ...(Array.isArray(value.additionalDirectories) ? { additionalDirectories: value.additionalDirectories } : {}),
        model: typeof value.model === 'string' ? value.model : 'Fixture A',
        level: typeof value.level === 'string' ? value.level : 'Low',
        mode: typeof value.mode === 'string' ? value.mode : 'default',
      }
    }
  } catch {
    // A missing or corrupt history file starts empty; it is only a fixture.
  }
}

/**
 * Persist the session history, keeping the file bounded and written atomically.
 * @returns {void}
 */
function saveStore() {
  try {
    const entries = Object.values(store.sessions)
    if (entries.length > MAX_STORED_SESSIONS) {
      entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      const keep = new Set(entries.slice(0, MAX_STORED_SESSIONS).map(entry => entry.sessionId))
      for (const id of Object.keys(store.sessions)) {
        if (!keep.has(id)) delete store.sessions[id]
      }
    }
    mkdirSync(dirname(STATE_PATH), { recursive: true })
    const temporary = `${STATE_PATH}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(store))
    renameSync(temporary, STATE_PATH)
  } catch (error) {
    process.stderr.write(`[offline-acp-stand-in] could not save fixture history: ${error instanceof Error ? error.message : 'unknown'}\n`)
  }
}

/**
 * Record one received message when `--trace` was supplied.
 * @param {string} method - JSON-RPC method.
 * @param {unknown} params - parameters.
 * @param {'request' | 'notification'} type - message direction.
 * @returns {void}
 */
function record(method, params, type) {
  if (TRACE_PATH === null) return
  try {
    mkdirSync(dirname(TRACE_PATH), { recursive: true })
    // Prompt bodies are user content; the offline trace only needs the session
    // id to prove which native session a launch addressed.
    const safeParams = method === 'session/prompt' && typeof params === 'object' && params !== null
      ? { sessionId: params.sessionId }
      : params
    appendFileSync(TRACE_PATH, `${JSON.stringify({ pid: process.pid, type, method, params: safeParams })}\n`)
  } catch {
    // Tracing is an offline-test convenience; never break the protocol.
  }
}

/**
 * Record one process lifecycle event when `--trace` was supplied.
 * @param {'start' | 'exit'} event - lifecycle event.
 * @returns {void}
 */
function recordProcess(event) {
  if (TRACE_PATH === null) return
  try {
    mkdirSync(dirname(TRACE_PATH), { recursive: true })
    appendFileSync(TRACE_PATH, `${JSON.stringify({ pid: process.pid, type: 'process', event, at: Date.now() })}\n`)
  } catch {
    // Tracing is an offline-test convenience; never break the protocol.
  }
}

/**
 * Create deterministic history rows so pagination can be exercised.
 * @returns {void}
 */
function seedSessions() {
  if (SEED_COUNT === 0) return
  const base = Date.now()
  for (let index = 1; index <= SEED_COUNT; index += 1) {
    const sessionId = `seed-${String(index).padStart(3, '0')}`
    if (store.sessions[sessionId] !== undefined) continue
    store.sessions[sessionId] = {
      sessionId,
      cwd: process.cwd(),
      title: `Seeded session ${index}`,
      updatedAt: new Date(base - index * 1000).toISOString(),
      model: 'Fixture A',
      level: 'Low',
      mode: 'default',
    }
  }
  saveStore()
}

/** @type {Map<string, {id: string | null, cancelled: boolean, model: string, level: string, mode: string}>} */
const runtimeSessions = new Map()
/** @type {Map<number | string, (message: any) => void>} */
const waitingForClient = new Map()
/** Whether the client advertised ACP v1 `plan` operations. */
let clientPlanCapability = false
/** Whether the client advertised ACP v1 form elicitation. */
let clientElicitationCapability = false
/** Whether the client advertised ACP v1 URL elicitation. */
let clientUrlElicitationCapability = false
/** Whether the client advertised ACP v1 live `notice` updates. */
let clientNoticesCapability = false
/** Whether the client advertised ACP v1 ID-addressed compaction updates. */
let clientCompactionCapability = false
/** Whether the client advertised ACP v1 subagent sessions. */
let clientSubagentCapability = false
/** Child sessions announced by this stand-in, keyed by child session id. */
const childSessions = new Map()
let nextSession = 1
let nextRequestId = 1000
let nextMessageSeq = 0
let buffer = ''

/**
 * @param {number} ms - delay in milliseconds.
 * @returns {Promise<void>} resolution after the delay.
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Write one JSON-RPC message.
 * @param {object} message - message to send.
 * @returns {void}
 */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

/**
 * Answer a client request.
 * @param {number | string} id - request id.
 * @param {unknown} result - result payload.
 * @returns {void}
 */
function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

/**
 * Refuse a client request.
 * @param {number | string} id - request id.
 * @param {number} code - JSON-RPC error code.
 * @param {string} message - reason.
 * @returns {void}
 */
function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

/**
 * Send one `session/update` notification.
 * @param {string} sessionId - session that produced the update.
 * @param {object} update - ACP session update.
 * @returns {void}
 */
function sessionUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

/**
 * Send one live `notice`, but only when the client advertised it.
 * @param {string} sessionId - session that produced the notice.
 * @param {string} severity - presentation hint.
 * @param {string} title - non-empty plain-text title.
 * @param {string | null} [description] - optional plain-text detail.
 * @returns {boolean} whether the capability allowed the send.
 */
function sendNotice(sessionId, severity, title, description = null) {
  if (!clientNoticesCapability) return false
  sessionUpdate(sessionId, {
    sessionUpdate: 'notice',
    severity,
    title,
    ...(description === null ? {} : { description }),
  })
  return true
}

/**
 * Send one ID-addressed compaction upsert, but only when the client advertised it.
 * @param {string} sessionId - session that produced the update.
 * @param {object} update - `compaction_update` fields.
 * @returns {boolean} whether the capability allowed the send.
 */
function compactionUpdate(sessionId, update) {
  if (!clientCompactionCapability) return false
  sessionUpdate(sessionId, { sessionUpdate: 'compaction_update', ...update })
  return true
}

/**
 * Send one compaction summary chunk, but only when the client advertised it.
 * @param {string} sessionId - session that produced the chunk.
 * @param {string} compactionId - target compaction.
 * @param {object} content - one ACP content block.
 * @returns {boolean} whether the capability allowed the send.
 */
function compactionChunk(sessionId, compactionId, content) {
  if (!clientCompactionCapability) return false
  sessionUpdate(sessionId, { sessionUpdate: 'compaction_summary_chunk', compactionId, content })
  return true
}

/**
 * Send one child-session announcement or patch, but only when the client
 * advertised ACP v1 subagents.
 * @param {string} parentId - immediate parent session.
 * @param {object} update - `subagent_update` fields, including the child id.
 * @returns {boolean} whether the capability allowed the send.
 */
function sendSubagentUpdate(parentId, update) {
  if (!clientSubagentCapability) return false
  sessionUpdate(parentId, { sessionUpdate: 'subagent_update', ...update })
  return true
}

/**
 * Send one session-directed message upsert, but only when the client
 * advertised ACP v1 subagents.
 * @param {string} sessionId - transcript that owns the message view.
 * @param {object} update - `session_message` fields.
 * @returns {boolean} whether the capability allowed the send.
 */
function sendSessionMessage(sessionId, update) {
  if (!clientSubagentCapability) return false
  sessionUpdate(sessionId, { sessionUpdate: 'session_message', ...update })
  return true
}

/**
 * Send one session-directed message chunk, but only when the client
 * advertised ACP v1 subagents.
 * @param {string} sessionId - transcript that owns the message view.
 * @param {string} messageId - target message.
 * @param {object} content - one ACP content block.
 * @returns {boolean} whether the capability allowed the send.
 */
function sendSessionMessageChunk(sessionId, messageId, content) {
  if (!clientSubagentCapability) return false
  sessionUpdate(sessionId, { sessionUpdate: 'session_message_chunk', messageId, content })
  return true
}

/**
 * Advertise a complete command list for one session.
 * @param {string} sessionId - session that owns the commands.
 * @param {object[]} availableCommands - ACP `AvailableCommand` entries.
 * @returns {void}
 */
function announceCommands(sessionId, availableCommands) {
  sessionUpdate(sessionId, { sessionUpdate: 'available_commands_update', availableCommands })
}

/**
 * Ask the client something and await its answer.
 * @param {object} params - `session/request_permission` parameters.
 * @returns {Promise<any>} the client's response message.
 */
function requestPermission(params, method = 'session/request_permission') {
  const id = nextRequestId++
  const pending = new Promise(resolve => {
    const timer = setTimeout(() => {
      waitingForClient.delete(id)
      resolve({ error: { code: -32000, message: 'client did not answer the permission request' } })
    }, PERMISSION_TIMEOUT_MS)
    timer.unref?.()
    waitingForClient.set(id, message => {
      clearTimeout(timer)
      waitingForClient.delete(id)
      resolve(message)
    })
    send({ jsonrpc: '2.0', id, method, params })
  })
  pending.requestId = id
  return pending
}

/**
 * Send one `elicitation/create` request and await the client's response.
 * @param {object} params - `elicitation/create` parameters.
 * @returns {Promise<any>} the client's response message.
 */
function requestElicitation(params) {
  return requestPermission(params, 'elicitation/create')
}

/**
 * Summarize one permission response for scripted transcript assertions.
 * @param {any} answer - response to `session/request_permission`.
 * @returns {string} stable selected/cancelled/error description.
 */
function permissionOutcome(answer) {
  const outcome = answer?.result?.outcome
  if (outcome?.outcome === 'selected') return `selected:${String(outcome.optionId)}`
  if (typeof outcome?.outcome === 'string') return outcome.outcome
  return `error:${String(answer?.error?.code ?? 'none')}`
}

/**
 * Summarize one elicitation response for scripted transcript assertions.
 * @param {any} answer - response to `elicitation/create`.
 * @returns {string} stable accepted/cancelled/error description.
 */
function elicitationOutcome(answer) {
  const result = answer?.result
  if (result?.action === 'accept') return `accept:${JSON.stringify(result.content ?? null)}`
  if (typeof result?.action === 'string') return result.action
  return `error:${String(answer?.error?.code ?? 'none')}`
}

/**
 * Announce one live child session for scripted interaction tests.
 * @param {string} parentId - immediate parent session id.
 * @param {string} childId - child session id.
 * @param {string} title - child title used by cards and the runtime panel.
 * @returns {boolean} whether the client advertised ACP v1 subagents.
 */
function announceChild(parentId, childId, title) {
  return sendSubagentUpdate(parentId, {
    sessionId: childId,
    title,
    description: `Scripted child ${title}.`,
    capabilities: { cancel: {} },
    state: { state: 'running' },
  })
}

/**
 * Ask one declared child for permission to run a scripted tool.
 * @param {string} childId - child session id.
 * @param {string} title - tool title shown on the card.
 * @returns {Promise<any>} permission response with its JSON-RPC request id.
 */
function childPermission(childId, title) {
  return requestPermission({
    sessionId: childId,
    toolCall: { toolCallId: `offline-child-tool-${nextRequestId}`, title, kind: 'other', status: 'pending' },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  })
}

/**
 * Ask one declared child a simple required-text form question.
 * @param {string} childId - child session id.
 * @param {string} message - question text shown on the card.
 * @returns {Promise<any>} elicitation response with its JSON-RPC request id.
 */
function childQuestion(childId, message) {
  return requestElicitation({
    sessionId: childId,
    mode: 'form',
    message,
    requestedSchema: {
      type: 'object',
      title: 'Child answer',
      required: ['answer'],
      properties: { answer: { type: 'string', title: 'Answer' } },
    },
  })
}

/**
 * Finish one scripted prompt, optionally streaming a final assistant summary.
 * @param {string} sessionId - target session id.
 * @param {number | string} id - prompt request id.
 * @param {{cancelled: () => boolean}} work - cancellation probe.
 * @param {string[]} [lines] - optional final text chunks.
 * @returns {Promise<void>} resolution after the prompt response.
 */
async function finishScriptedTurn(sessionId, id, work, lines = []) {
  if (lines.length > 0) await streamText(sessionId, lines, work)
  const session = runtimeSessions.get(sessionId)
  if (session !== undefined) session.id = null
  respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
}

/**
 * End a prompt that cannot run because the client omitted child capabilities.
 * @param {string} sessionId - target session id.
 * @param {number | string} id - prompt request id.
 * @param {{cancelled: () => boolean}} work - cancellation probe.
 * @param {boolean} needsElicitation - whether form questions were also required.
 * @returns {Promise<void>} resolution after the prompt response.
 */
async function skipUnsupportedChildTurn(sessionId, id, work, needsElicitation = false) {
  await finishScriptedTurn(sessionId, id, work, [
    needsElicitation ? 'Client did not advertise subagent elicitation.' : 'Client did not advertise subagent sessions.',
  ])
}

/**
 * Stream one scripted assistant message.
 * @param {string} sessionId - target session.
 * @param {string[]} lines - text chunks in order.
 * @param {{cancelled: () => boolean}} work - cancellation probe.
 * @returns {Promise<boolean>} whether streaming ran to completion.
 */
async function streamText(sessionId, lines, work) {
  const session = runtimeSessions.get(sessionId)
  const messageId = argv.has('--fork-message-id') && session !== undefined
    ? `msg-step-${++nextMessageSeq}`
    : null
  if (messageId !== null) {
    if (!Array.isArray(session.messageIds)) session.messageIds = []
    session.messageIds.push(messageId)
  }
  for (const line of lines) {
    if (typeof line !== 'string' || line === '') continue
    if (work.cancelled()) return false
    await sleep(CHUNK_DELAY_MS)
    if (work.cancelled()) return false
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      ...(messageId !== null ? { messageId } : {}),
      content: { type: 'text', text: line },
    })
  }
  return true
}

/**
 * Refresh one session's last-activity time without storing prompt content.
 * @param {string} sessionId - session that received the prompt.
 * @returns {void}
 */
function touchSession(sessionId) {
  const record = store.sessions[sessionId]
  if (record === undefined) return
  record.updatedAt = new Date().toISOString()
  saveStore()
}

/**
 * Answer one `session/prompt` with the scripted turn.
 * @param {number | string} id - prompt request id.
 * @param {object} params - prompt parameters.
 * @returns {Promise<void>} resolution after the prompt response.
 */
async function handlePrompt(id, params) {
  const sessionId = params.sessionId
  const session = runtimeSessions.get(sessionId)
  if (session === undefined) {
    respondError(id, argv.has('--unknown-session-32002') ? -32002 : -32602, `unknown session ${String(sessionId)}`)
    return
  }
  const blocks = Array.isArray(params.prompt) ? params.prompt : []
  const texts = blocks.filter(block => block?.type === 'text').length
  const images = blocks.filter(block => block?.type === 'image')
  const audios = blocks.filter(block => block?.type === 'audio')
  const resources = blocks.filter(block => block?.type === 'resource')
  const promptText = blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
  if (argv.has('--reject-media-32602') && (images.length > 0 || audios.length > 0 || resources.length > 0)) {
    respondError(id, -32602, 'media attachment rejected: invalid format or oversized payload')
    return
  }
  if (session.id !== null) {
    if (!argv.has('--steering') || session.cancelled) {
      respondError(id, -32000, 'a prompt turn is already running on this session')
      return
    }
    if (promptText === '/fixture-steer-reject') {
      respondError(id, -32603, "Can't add this prompt to session while waiting for a permission or question answer")
      return
    }
    session.steerCount = (session.steerCount ?? 0) + 1
    const steered = { cancelled: () => session.cancelled }
    if (promptText.startsWith('/fixture-steer-slow ')) {
      const marker = promptText.slice('/fixture-steer-slow '.length).trim().slice(0, 24) || 'steer'
      const lines = Array.from({ length: 12 }, (_, index) => `${marker}-${String(index + 1).padStart(2, '0')} `)
      const completed = await streamText(sessionId, lines, steered)
      respond(id, { stopReason: completed && !steered.cancelled() ? 'end_turn' : 'cancelled' })
    } else {
      await streamText(sessionId, [`steered: ${promptText}`], steered)
      respond(id, { stopReason: steered.cancelled() ? 'cancelled' : 'end_turn' })
    }
    session.steerCompleted = true
    return
  }
  const work = { cancelled: () => session.cancelled }
  session.id = String(id)
  session.cancelled = false
  touchSession(sessionId)
  const clearing = promptText === '/fixture-clear'  // A prompt-time update replaces the previous list; the special test prompt
  // sends the protocol's legitimate empty list, which clears the menu without
  // ending the session.
  announceCommands(sessionId, clearing ? [] : TURN_COMMANDS)
  // Simulate a stuck worker: neither a prompt response nor a cancellation
  // acknowledgement arrives, but the router can still serve other sessions.
  if (promptText === '/fixture-stalled-turn') return
  if (promptText === '/fixture-unsupported-client-request') {
    const answer = await requestPermission({ sessionId }, 'fixture/notImplemented')
    await streamText(sessionId, [answer?.error?.code === -32601 ? 'Unsupported method rejected.' : 'Unexpected client reply.'], work)
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (clearing) {
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (argv.has('--acp-usage') && promptText === '/usage') {
    sessionUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 1500,
      size: 8192,
    })
    await streamText(sessionId, [
      'Session context: 1,500 / 8,192 (18%)\n',
      'Cumulative tokens: 0\n',
      'Quota: Gemini Models 100% remaining',
    ], work)
    session.id = null
    respond(id, {
      stopReason: work.cancelled() ? 'cancelled' : 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    })
    return
  }
  if (promptText === '/fixture-drop-session') {
    session.id = null
    runtimeSessions.delete(sessionId)
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText.startsWith('/fixture-paced-stream ')) {
    // Multi-session tests need a turn that remains observably streaming while
    // another connection waits for permission or is cancelled.
    const marker = promptText.slice('/fixture-paced-stream '.length).trim().slice(0, 24) || 'fixture'
    const lines = Array.from(
      { length: 36 },
      (_, index) => `${marker}-chunk-${String(index + 1).padStart(2, '0')} `,
    )
    const completed = await streamText(sessionId, lines, work)
    session.id = null
    respond(id, { stopReason: completed && !work.cancelled() ? 'end_turn' : 'cancelled' })
    return
  }
  if (promptText === '/fixture-fork-context') {
    const anchor = session.forkedFromMessageId ? ` at ${session.forkedFromMessageId}` : ''
    await streamText(sessionId, [`Inherited from ${session.forkedFrom ?? 'none'}${anchor}`], work)
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-steer-first') {
    // Wait briefly for a second prompt. The first response resolves before
    // the slower steered prompt, with one trailing chunk sent afterwards, so
    // clients must keep the newest segment active without losing earlier output.
    session.steerCount = 0
    const before = await streamText(sessionId, ['before-steer '], work)
    if (before) {
      const deadline = Date.now() + 10000
      while (session.steerCount === 0 && !work.cancelled() && Date.now() < deadline) await sleep(20)
    }
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    if (!work.cancelled() && session.steerCount > 0) {
      await streamText(sessionId, ['trailing-after-end '], work)
    }
    return
  }
  if (promptText === '/fixture-steer-first-cancels') {
    // The steered prompt finishes successfully first, then this earlier
    // segment ends cancelled. Queue gating must still follow the whole group.
    session.steerCompleted = false
    await streamText(sessionId, ['before-cancel '], work)
    const deadline = Date.now() + 10000
    while (!session.steerCompleted && !work.cancelled() && Date.now() < deadline) await sleep(20)
    session.id = null
    respond(id, { stopReason: 'cancelled' })
    return
  }
  if (promptText === '/fixture-concurrent') {
    // Two permission requests reach the client before either is answered.
    // They stay queued and are presented FIFO without cancelling the first.
    const firstId = `offline-tool-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: firstId,
      title: 'Concurrent check one',
      kind: 'other',
      status: 'pending',
      content: [{ type: 'content', content: { type: 'text', text: 'First scripted check; no tool runs.' } }],
    })
    const first = requestPermission({
      sessionId,
      toolCall: { toolCallId: firstId, title: 'Concurrent check one', kind: 'other', status: 'pending' },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const secondId = `offline-tool-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: secondId,
      title: 'Concurrent check two',
      kind: 'other',
      status: 'pending',
      content: [{ type: 'content', content: { type: 'text', text: 'Second scripted check; no tool runs.' } }],
    })
    const second = requestPermission({
      sessionId,
      toolCall: { toolCallId: secondId, title: 'Concurrent check two', kind: 'other', status: 'pending' },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    await Promise.all([first, second])
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-usage-bad') {
    // Malformed on purpose: the client must ignore it rather than guess.
    sessionUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 'many',
      size: -1,
      cost: { amount: 'free', currency: 7 },
    })
    session.id = null
    respond(id, {
      stopReason: 'end_turn',
      usage: { inputTokens: 'many', outputTokens: -1, totalTokens: null },
    })
    return
  }
  if (promptText.startsWith('/fixture-mode ')) {
    const mode = promptText.slice('/fixture-mode '.length).trim()
    if (!['default', 'accept-edits', 'auto', 'plan'].includes(mode)) {
      session.id = null
      respondError(id, -32602, `unsupported mode ${mode}`)
      return
    }
    session.mode = mode
    const record = store.sessions[sessionId]
    if (record !== undefined) {
      record.mode = mode
      record.updatedAt = new Date().toISOString()
      saveStore()
    }
    sessionUpdate(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: mode })
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }

  if (promptText === '/fixture-huge-image') {
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', mimeType: 'image/png', data: 'h'.repeat(900000) },
    })
    session.id = null
    respond(id, {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 1200,
        outputTokens: 84,
        thoughtTokens: 16,
        cachedReadTokens: 960,
        cachedWriteTokens: 0,
        totalTokens: 1300,
      },
    })
    return
  }

  if (promptText === '/fixture-fidelity') {
    // One turn that exercises every display fact the client now keeps:
    // metadata title, thinking, resources, plan, tool diff and tool text.
    sessionUpdate(sessionId, { sessionUpdate: 'session_info_update', title: 'Scripted fidelity title' })
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Scripted reasoning about the fidelity turn.' },
    })
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Fidelity turn streamed this reply.' },
    })
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'resource_link',
        uri: 'https://example.test/report.txt',
        name: 'report.txt',
        title: 'Scripted report',
        mimeType: 'text/plain',
        size: 42,
        description: 'A scripted report the agent linked but never read.',
        annotations: { lastModified: '2026-01-02T03:04:05.000Z', priority: 0.75 },
      },
    })
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'resource',
        annotations: { lastModified: '2026-01-03T04:05:06.000Z', priority: 0 },
        resource: { uri: 'file:///offline/notes.md', mimeType: 'text/markdown', text: '# Offline notes\nEmbedded resource body.' },
      },
    })
    if (clientPlanCapability) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'plan-main',
          entries: [
            { content: 'Read the scripted request', priority: 'high', status: 'completed' },
            { content: 'Render the scripted diff', priority: 'medium', status: 'in_progress' },
          ],
        },
      })
    } else {
      sessionUpdate(sessionId, {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Read the scripted request', priority: 'high', status: 'completed' },
          { content: 'Render the scripted diff', priority: 'medium', status: 'in_progress' },
        ],
      })
    }
    const toolId = `offline-fidelity-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: toolId,
      title: 'Scripted edit',
      kind: 'edit',
      status: 'in_progress',
      content: [
        { type: 'content', content: { type: 'text', text: 'Editing the scripted file.' } },
        {
          type: 'diff',
          path: '/offline/example.txt',
          oldText: 'before line\n',
          newText: 'after line\n',
        },
      ],
    })
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolId,
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'Editing the scripted file.' } },
        {
          type: 'diff',
          path: '/offline/example.txt',
          oldText: 'before line\n',
          newText: 'after line\nsecond line\n',
        },
      ],
    })
    sessionUpdate(sessionId, { sessionUpdate: 'usage_update', used: 20, size: 4096 })
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-subagent') {
    // ACP has no subagent lifecycle notification. The only in-band evidence is
    // the launch tool call and its bounded rawInput, so this pins the Host's
    // extraction and the live timestamps that drive the panel's stall hint.
    const toolId = `offline-subagent-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: toolId,
      title: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'research', Prompt: 'Find the tests that cover subagents.' },
    })
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolId,
      status: 'completed',
    })
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-subagents') {
    // ACP v1 stable subagents: an announced child, its own transcript traffic,
    // a nested child that permits nothing, and the two linked views of one
    // session-directed message. Everything here is capability-gated.
    if (!clientSubagentCapability) {
      await streamText(sessionId, ['Subagents were not advertised by this client.'], work)
      session.id = null
      respond(id, { stopReason: 'end_turn' })
      return
    }
    const childId = `${sessionId}:child-1`
    const nestedId = `${childId}:nested`
    const existing = childSessions.get(childId)
    if (existing === undefined) {
      childSessions.set(childId, { parentId: sessionId, cancelled: false })
      sendSubagentUpdate(sessionId, {
        sessionId: childId,
        title: 'Test investigator',
        description: 'Investigates the scripted integration failures.',
        capabilities: { cancel: {} },
        state: { state: 'running' },
        cwd: process.cwd(),
      })
      sendSessionMessage(childId, {
        messageId: 'child-msg-1',
        senderSessionId: sessionId,
        recipientSessionId: childId,
        senderMessageId: 'parent-msg-1',
        content: [{ type: 'text', text: 'Find the failing integration tests.' }],
      })
      sendSessionMessageChunk(childId, 'child-msg-1', { type: 'text', text: ' Start with Windows.' })
      sessionUpdate(childId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'child-call-1',
        title: 'Run integration tests',
        kind: 'execute',
        status: 'in_progress',
      })
      // A child may own a child of its own; the outer id is the immediate
      // parent, and this one advertises no capabilities at all.
      sendSubagentUpdate(childId, {
        sessionId: nestedId,
        title: 'Nested worker',
        description: 'Nested under the investigator.',
      })
      sendSessionMessage(sessionId, {
        messageId: 'parent-msg-1',
        senderSessionId: sessionId,
        recipientSessionId: childId,
        recipientMessageId: 'child-msg-1',
        content: [{ type: 'text', text: 'Find the failing integration tests.' }],
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: `offline-spawn-${nextRequestId}`,
        title: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { Role: 'research', Prompt: 'Find the failing integration tests.' },
        content: [{ type: 'session', sessionId: childId }],
      })
    } else {
      // Reuse: the same child can be given more work after it went idle.
      existing.cancelled = false
      sendSubagentUpdate(sessionId, {
        sessionId: childId,
        capabilities: { cancel: {} },
        state: { state: 'running' },
      })
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-child-outlives-turn') {
    const childId = `${sessionId}:background`
    announceChild(sessionId, childId, 'Background child')
    const approval = childPermission(childId, 'Background approval')
    const question = childQuestion(childId, 'Background question')
    await finishScriptedTurn(sessionId, id, work)
    await approval
    sendSubagentUpdate(sessionId, { sessionId: childId, state: { state: 'idle', stopReason: 'cancelled' } })
    await question
    return
  }
  if (promptText === '/fixture-child-permission-question') {
    // A declared child asks for approval, then a form question once answered.
    if (!clientSubagentCapability || !clientElicitationCapability) {
      await skipUnsupportedChildTurn(sessionId, id, work, true)
      return
    }
    const childId = `${sessionId}:child-permission-question`
    announceChild(sessionId, childId, 'Approval then question')
    const permissionAnswer = await childPermission(childId, 'Child approval before question')
    if (work.cancelled()) { await finishScriptedTurn(sessionId, id, work); return }
    const questionAnswer = await childQuestion(childId, 'Which follow-up should the child take?')
    await finishScriptedTurn(sessionId, id, work, [
      `Child permission-question: permission=${permissionOutcome(permissionAnswer)}; question=${elicitationOutcome(questionAnswer)}`,
    ])
    return
  }
  if (promptText === '/fixture-child-permission-fifo') {
    // Two permissions from different announced children arrive before either is answered.
    if (!clientSubagentCapability) { await skipUnsupportedChildTurn(sessionId, id, work); return }
    const firstId = `${sessionId}:child-fifo-a`
    const secondId = `${sessionId}:child-fifo-b`
    announceChild(sessionId, firstId, 'FIFO child one')
    announceChild(sessionId, secondId, 'FIFO child two')
    const first = childPermission(firstId, 'First child approval')
    const second = childPermission(secondId, 'Second child approval')
    const [firstAnswer, secondAnswer] = await Promise.all([first, second])
    await finishScriptedTurn(sessionId, id, work, [
      `Child permission FIFO: first=${permissionOutcome(firstAnswer)}; second=${permissionOutcome(secondAnswer)}`,
    ])
    return
  }
  if (promptText === '/fixture-child-question-fifo') {
    // The same FIFO contract for two child questions.
    if (!clientSubagentCapability || !clientElicitationCapability) {
      await skipUnsupportedChildTurn(sessionId, id, work, true)
      return
    }
    const firstId = `${sessionId}:child-question-fifo-a`
    const secondId = `${sessionId}:child-question-fifo-b`
    announceChild(sessionId, firstId, 'Question child one')
    announceChild(sessionId, secondId, 'Question child two')
    const first = childQuestion(firstId, 'First child question')
    const second = childQuestion(secondId, 'Second child question')
    const [firstAnswer, secondAnswer] = await Promise.all([first, second])
    await finishScriptedTurn(sessionId, id, work, [
      `Child question FIFO: first=${elicitationOutcome(firstAnswer)}; second=${elicitationOutcome(secondAnswer)}`,
    ])
    return
  }
  if (promptText === '/fixture-child-withdraw') {
    // Withdraw the first child request by JSON-RPC id; its queued sibling stays.
    if (!clientSubagentCapability) { await skipUnsupportedChildTurn(sessionId, id, work); return }
    const withdrawnId = `${sessionId}:child-withdraw-a`
    const siblingId = `${sessionId}:child-withdraw-b`
    announceChild(sessionId, withdrawnId, 'Withdrawn child')
    announceChild(sessionId, siblingId, 'Sibling child')
    const withdrawn = childPermission(withdrawnId, 'Withdraw child approval')
    const sibling = childPermission(siblingId, 'Sibling child approval')
    send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: withdrawn.requestId } })
    const withdrawnAnswer = await withdrawn
    const siblingAnswer = await sibling
    await finishScriptedTurn(sessionId, id, work, [
      `Child withdraw: withdrawn=${permissionOutcome(withdrawnAnswer)}; sibling=${permissionOutcome(siblingAnswer)}`,
    ])
    return
  }
  if (promptText === '/fixture-child-stranger') {
    // An unannounced session id is refused without a card; its declared sibling still asks.
    if (!clientSubagentCapability || !clientElicitationCapability) {
      await skipUnsupportedChildTurn(sessionId, id, work, true)
      return
    }
    const knownId = `${sessionId}:child-known`
    const strangerId = `${sessionId}:child-stranger`
    announceChild(sessionId, knownId, 'Known child')
    const [strangerPermission, strangerQuestion] = await Promise.all([
      childPermission(strangerId, 'Stranger approval'),
      childQuestion(strangerId, 'Stranger question'),
    ])
    const knownPermission = await childPermission(knownId, 'Known child approval')
    await finishScriptedTurn(sessionId, id, work, [
      `Child stranger: permission=${permissionOutcome(strangerPermission)}; question=${elicitationOutcome(strangerQuestion)}; known=${permissionOutcome(knownPermission)}`,
    ])
    return
  }
  if (promptText === '/fixture-child-cancel-queue') {
    // Cancelling one child clears only its queued cards; the sibling stays answerable.
    if (!clientSubagentCapability || !clientElicitationCapability) {
      await skipUnsupportedChildTurn(sessionId, id, work, true)
      return
    }
    const cancelledId = `${sessionId}:child-cancel-a`
    const keptId = `${sessionId}:child-cancel-b`
    announceChild(sessionId, cancelledId, 'Canceled child')
    announceChild(sessionId, keptId, 'Kept child')
    const [cancelledPermission, keptPermission, cancelledQuestion, keptQuestion] = await Promise.all([
      childPermission(cancelledId, 'Canceled child approval'),
      childPermission(keptId, 'Kept child approval'),
      childQuestion(cancelledId, 'Canceled child question'),
      childQuestion(keptId, 'Kept child question'),
    ])
    await finishScriptedTurn(sessionId, id, work, [
      `Child cancel queue: cancelledPermission=${permissionOutcome(cancelledPermission)}; keptPermission=${permissionOutcome(keptPermission)}; cancelledQuestion=${elicitationOutcome(cancelledQuestion)}; keptQuestion=${elicitationOutcome(keptQuestion)}`,
    ])
    return
  }
  if (promptText === '/fixture-child-permission-decline') {
    // Declining a child's permission with a null option cancels only that request.
    if (!clientSubagentCapability) { await skipUnsupportedChildTurn(sessionId, id, work); return }
    const childId = `${sessionId}:child-decline`
    announceChild(sessionId, childId, 'Declining child')
    const first = await childPermission(childId, 'Decline child approval')
    if (work.cancelled()) { await finishScriptedTurn(sessionId, id, work); return }
    const second = await childPermission(childId, 'Child approval after decline')
    await finishScriptedTurn(sessionId, id, work, [
      `Child permission decline: first=${permissionOutcome(first)}; second=${permissionOutcome(second)}; rootCancelled=${work.cancelled()}`,
    ])
    return
  }
  if (promptText === '/fixture-parallel-tools') {
    // Sixteen parallel-safe tool calls with interleaved updates in non-arrival order.
    const toolIds = Array.from({ length: 16 }, (_, index) => `offline-parallel-tool-${index}`)
    for (let index = 0; index < toolIds.length; index += 1) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: toolIds[index],
        title: `Parallel task ${index}`,
        kind: index % 2 === 0 ? 'read' : 'other',
        status: 'pending',
        content: [{ type: 'content', content: { type: 'text', text: `Queued task ${index}.` } }],
      })
    }
    const startedOrder = [7, 0, 15, 8, 3, 12, 5, 10, 1, 14, 6, 9, 2, 13, 4, 11]
    for (const index of startedOrder) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolIds[index],
        title: `Working task ${index}`,
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: `Progress task ${index}.` } }],
      })
    }
    const completedOrder = [3, 15, 7, 11, 0, 8, 12, 4, 1, 9, 13, 5, 2, 10, 14, 6]
    for (const index of completedOrder) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolIds[index],
        title: `Finished task ${index}`,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `Finished task ${index}.` } }],
      })
    }
    await finishScriptedTurn(sessionId, id, work)
    return
  }
  if (promptText === '/fixture-subagent-flood') {
    // Bounded-display checks: more children than the Host keeps, over-long
    // labels, and more/longer messages than the panel budget allows.
    if (!clientSubagentCapability) {
      await streamText(sessionId, ['Subagents were not advertised by this client.'], work)
      session.id = null
      respond(id, { stopReason: 'end_turn' })
      return
    }
    for (let index = 0; index < 40; index += 1) {
      sendSubagentUpdate(sessionId, {
        sessionId: `${sessionId}:flood-child-${index}`,
        title: 'T'.repeat(300),
        description: 'D'.repeat(600),
        capabilities: { cancel: {} },
        state: { state: 'running' },
      })
    }
    for (let index = 0; index < 70; index += 1) {
      sendSessionMessage(sessionId, {
        messageId: `flood-msg-${index}`,
        senderSessionId: sessionId,
        recipientSessionId: `${sessionId}:flood-child-0`,
        content: [{ type: 'text', text: 'm'.repeat(3000) }],
      })
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-subagent-patches') {
    // Patch semantics: omitted keeps, null clears, and unrecognized state
    // strings are preserved rather than guessed.
    if (!clientSubagentCapability) {
      await streamText(sessionId, ['Subagents were not advertised by this client.'], work)
      session.id = null
      respond(id, { stopReason: 'end_turn' })
      return
    }
    const childId = `${sessionId}:patch-child`
    sendSubagentUpdate(sessionId, {
      sessionId: childId,
      title: 'Patch subject',
      capabilities: { cancel: {} },
      state: { state: 'requires_action' },
      additionalDirectories: [process.cwd()],
    })
    sendSubagentUpdate(sessionId, {
      sessionId: childId,
      description: 'Patched description',
      capabilities: null,
      state: null,
    })
    sendSubagentUpdate(sessionId, {
      sessionId: `${sessionId}:unknown-child`,
      title: 'Unknown state',
      state: { state: 'custom_state', stopReason: 'custom_reason' },
      cwd: 'relative/path',
    })
    const sanitizedId = `${sessionId}:sanitized-child`
    sendSubagentUpdate(sessionId, {
      sessionId: sanitizedId,
      title: 'research:\u202e Code\u0085base\u2066 Reviewer\u2069',
      description: 'Checks\u0007\u009b\u200fdiffs',
      state: { state: 'running' },
    })
    sessionUpdate(sanitizedId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'sanitized-call-1',
      title: 'Read\u0085\u202efile\u2069',
      kind: 'read',
      status: 'in_progress',
    })
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-tool-output') {
    // Antigravity 1.5.19 started reporting the output of successful MCP tool
    // calls and file reads on the completed `tool_call_update`. The initial
    // tool call carries no content, so the detail can only come from the
    // update; this pins that path without a real agent.
    const toolId = `offline-output-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: toolId,
      title: 'MCP Tool fixture-lookup',
      kind: 'other',
      status: 'in_progress',
    })
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolId,
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'result line one\nresult line two' } },
      ],
    })
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-plan-ops') {
    if (!clientPlanCapability) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'plan',
        entries: [{ content: 'Legacy checklist only', priority: 'low', status: 'pending' }],
      })
    } else {
      sessionUpdate(sessionId, {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'plan-a',
          entries: [
            { content: 'First plan step', priority: 'high', status: 'pending' },
            { content: 'Second plan step', priority: 'medium', status: 'completed' },
          ],
        },
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'markdown',
          planId: 'plan-file',
          content: '## Implementation plan\n- [ ] First\n- [x] Second',
          path: '/offline/PLAN.md',
        },
      })
      sessionUpdate(sessionId, {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'plan-a',
          entries: [{ content: 'First plan step (updated)', priority: 'high', status: 'in_progress' }],
        },
      })
      sessionUpdate(sessionId, { sessionUpdate: 'plan_removed', planId: 'plan-file' })
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-bounds') {
    sessionUpdate(sessionId, {
      sessionUpdate: 'plan_update',
      plan: {
        type: 'markdown',
        planId: 'plan-huge',
        content: `# Huge plan\n${'p'.repeat(19000)}`,
      },
    })
    for (let index = 0; index < 110; index += 1) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: `offline-bulk-${index}`,
        title: `Bulk tool ${index}`,
        kind: 'execute',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: `Bulk detail ${index} ${'d'.repeat(300)}` } },
          {
            type: 'diff',
            path: `/offline/bulk-${index}.txt`,
            oldText: `old-${index}-${'x'.repeat(5000)}`,
            newText: `new-${index}-${'y'.repeat(5000)}`,
          },
        ],
      })
    }
    for (let index = 0; index < 20; index += 1) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'resource_link',
          uri: `https://example.test/bulk-${index}.txt`,
          name: `bulk-${index}.txt`,
        },
      })
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-message-order') {
    const text = (messageId, content) => sessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: content } })
    text('one', 'Before ')
    text('one', 'tool. ')
    sessionUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'ordered-tool', title: 'Reading', kind: 'read', status: 'in_progress' })
    text('one', 'After tool. ')
    sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'ordered-tool', status: 'completed' })
    text('one', 'Still here. ')
    sessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'two', content: { type: 'resource_link', name: 'Read-only reference', uri: 'https://example.com/reference' } })
    text('two', 'Last message.')
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-mixed-permission') {
    const toolId = `offline-mixed-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: toolId,
      title: 'Mixed edit check',
      kind: 'edit',
      status: 'in_progress',
      content: [
        {
          type: 'diff',
          path: '/offline/mixed.txt',
          oldText: `old-${'x'.repeat(6000)}`,
          newText: 'NEW-MARKER after the long original',
        },
      ],
    })
    const answer = await requestPermission({
      sessionId,
      // Permission carries only the id; title/content must come from the turn.
      toolCall: { toolCallId: toolId },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = answer?.result?.outcome
    const allowed = outcome?.outcome === 'selected' && outcome.optionId === 'allow-once'
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolId,
      status: allowed ? 'completed' : 'failed',
    })
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-title') {
    sessionUpdate(sessionId, { sessionUpdate: 'session_info_update', title: 'Renamed by the agent' })
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-notices') {
    if (!clientNoticesCapability) {
      await streamText(sessionId, ['Client did not advertise notice support.'], work)
    } else {
      sendNotice(sessionId, 'info', 'Scripted live notice', 'A notice is shown once and never stored.')
      sendNotice(sessionId, 'warning', 'Scripted quota warning')
      // Overlong fields on purpose: the client must bound both before display.
      sendNotice(sessionId, 'error', `Long notice ${'n'.repeat(400)}`, `Long description ${'d'.repeat(3000)}`)
      // An agent-defined severity is legal and must render neutrally.
      sendNotice(sessionId, 'debug', 'Scripted custom severity')
      await streamText(sessionId, ['Notices were delivered by the stand-in.'], work)
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-notices-bad') {
    // Malformed on purpose: each payload is missing a required field or names
    // the wrong type, so the client must drop it instead of inventing content.
    sessionUpdate(sessionId, { sessionUpdate: 'notice', severity: 'info' })
    sessionUpdate(sessionId, { sessionUpdate: 'notice', title: 'Missing severity' })
    sessionUpdate(sessionId, { sessionUpdate: 'notice', severity: 7, title: 'Numeric severity' })
    sessionUpdate(sessionId, { sessionUpdate: 'notice', severity: 'info', title: '   ' })
    sessionUpdate(sessionId, { sessionUpdate: 'notice', severity: 'info', title: 'Bad description', description: 9 })
    await streamText(sessionId, ['Malformed notices were ignored.'], work)
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-notices-flood') {
    if (!clientNoticesCapability) {
      await streamText(sessionId, ['Client did not advertise notice support.'], work)
    } else {
      // More notices than the client retains: the oldest must fall off first.
      for (let index = 0; index < 25; index += 1) sendNotice(sessionId, 'info', `Flood notice ${index}`)
      await streamText(sessionId, ['Notice flood delivered.'], work)
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-prompt-error-link') {
    await streamText(sessionId, ['Starting work before HTTP 403 error.'], work)
    session.id = null
    const padding = 'Account action required before continuing this session. '.repeat(8)
    respondError(
      id,
      -32603,
      `HTTP 403 Forbidden: ${padding}Bearer secret-token-value Review details at https://support.google.com/accounts/contact/suspended?p=antigravity_appeal&hl=en.`,
    )
    return
  }
  if (promptText.startsWith('/fixture-usage ')) {
    const [, rawUsed, rawSize] = promptText.trim().split(/\s+/)
    const used = Number(rawUsed)
    const size = rawSize !== undefined ? Number(rawSize) : 1048576
    sessionUpdate(sessionId, { sessionUpdate: 'usage_update', used, size })
    await streamText(sessionId, [`Usage updated to ${used}.`], work)
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/compact') {
    // Mirror `agy acp`'s current silent `/compact`: no `compaction_update`,
    // no text output, and no post-compaction `usage_update` until the next turn.
    await sleep(35)
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-compaction-protocol-drop') {
    if (clientCompactionCapability) {
      compactionUpdate(sessionId, { compactionId: 'compact-proto-drop', status: 'in_progress' })
      compactionUpdate(sessionId, {
        compactionId: 'compact-proto-drop',
        status: 'completed',
        summary: [{ type: 'text', text: 'Protocol compaction finished.' }],
      })
    }
    sessionUpdate(sessionId, { sessionUpdate: 'usage_update', used: 36000, size: 1048576 })
    await streamText(sessionId, ['Continued after protocol compaction.'], work)
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-compaction') {
    if (!clientCompactionCapability) {
      await streamText(sessionId, ['Client did not advertise compaction support.'], work)
    } else {
      // An update fixes the first position, a chunk appends in order, and a
      // later update replaces the whole summary.
      compactionUpdate(sessionId, {
        compactionId: 'compact-first',
        status: 'in_progress',
        summary: [{ type: 'text', text: 'Initial summary.' }],
      })
      compactionChunk(sessionId, 'compact-first', { type: 'text', text: ' Appended chunk.' })
      compactionUpdate(sessionId, { compactionId: 'compact-first', status: 'completed' })
      compactionChunk(sessionId, 'compact-main', { type: 'text', text: 'First summary chunk. ' })
      compactionChunk(sessionId, 'compact-main', { type: 'text', text: 'Second summary chunk.' })
      compactionUpdate(sessionId, {
        compactionId: 'compact-main',
        status: 'in_progress',
        summary: [{ type: 'text', text: 'Replacement summary from compaction_update.' }],
        _meta: { stage: 'replaced' },
      })
      compactionUpdate(sessionId, { compactionId: 'compact-main', status: 'completed' })
      compactionUpdate(sessionId, {
        compactionId: 'compact-second',
        status: 'failed',
        error: 'Scripted compaction failure',
        summary: [],
      })
      await streamText(sessionId, ['Compaction lifecycle completed.'], work)
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-compaction-patch') {
    if (!clientCompactionCapability) {
      await streamText(sessionId, ['Client did not advertise compaction support.'], work)
    } else {
      // Omitted fields stay, `null` clears, concrete values replace, and a
      // chunk after a clear starts a fresh summary in receive order.
      compactionUpdate(sessionId, {
        compactionId: 'compact-patch',
        status: 'in_progress',
        summary: [{ type: 'text', text: 'Original summary.' }],
        _meta: { stage: 'first' },
      })
      // Omitted summary and _meta keep both stored values.
      compactionUpdate(sessionId, { compactionId: 'compact-keep', status: 'in_progress', summary: [{ type: 'text', text: 'Kept summary.' }], _meta: { stage: 'kept' } })
      compactionUpdate(sessionId, { compactionId: 'compact-keep', status: 'completed' })
      compactionUpdate(sessionId, { compactionId: 'compact-patch', status: 'in_progress' })
      compactionUpdate(sessionId, { compactionId: 'compact-patch', status: 'in_progress', summary: null })
      compactionChunk(sessionId, 'compact-patch', { type: 'text', text: 'Chunk after clear.' })
      compactionUpdate(sessionId, {
        compactionId: 'compact-patch',
        status: 'failed',
        summary: [],
        error: 'Scripted failure',
        _meta: null,
      })
      compactionUpdate(sessionId, { compactionId: 'compact-patch', status: 'completed', error: null })
      await streamText(sessionId, ['Compaction patches applied.'], work)
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-compaction-bounds') {
    if (!clientCompactionCapability) {
      await streamText(sessionId, ['Client did not advertise compaction support.'], work)
    } else {
      compactionUpdate(sessionId, {
        compactionId: 'compact-bounds',
        status: 'in_progress',
        _meta: { blob: 'm'.repeat(5000) },
        summary: [
          { type: 'text', text: 'b'.repeat(40000) },
          { type: 'image', mimeType: 'image/png', data: 'o'.repeat(100000) },
          ...Array.from({ length: 4 }, (_, index) => ({ type: 'image', mimeType: 'image/png', data: `i${index}` })),
          { type: 'audio', mimeType: 'audio/wav', data: 'audio-bytes' },
          ...Array.from({ length: 40 }, (_, index) => ({ type: 'text', text: `block-${index}` })),
          { type: 'text', text: 'tail' },
        ],
      })
      compactionUpdate(sessionId, { compactionId: 'compact-bounds', status: 'completed' })
      await streamText(sessionId, ['Compaction bounds applied.'], work)
    }
    session.id = null
    respond(id, { stopReason: 'end_turn' })
    return
  }
  if (promptText === '/fixture-compaction-stall') {
    if (clientCompactionCapability) {
      compactionUpdate(sessionId, { compactionId: 'compact-stall', status: 'in_progress' })
      compactionChunk(sessionId, 'compact-stall', { type: 'text', text: 'Still running…' })
    }
    // Wait for the client to cancel. The disconnect test kills this child, so
    // the loop only bounds a stand-in that nobody disconnects.
    for (let waited = 0; waited < 300 && !work.cancelled(); waited += 1) await sleep(20)
    session.id = null
    respond(id, { stopReason: 'cancelled' })
    return
  }
  if (promptText === '/fixture-compaction-crash') {
    if (clientCompactionCapability) {
      compactionUpdate(sessionId, { compactionId: 'compact-crash', status: 'in_progress' })
    }
    // Die without a prompt response: only the observed process exit can
    // settle the open compaction, which is the terminal path under test.
    setTimeout(() => process.exit(1), 20)
    return
  }
  if (promptText === '/fixture-permission-diff') {
    const toolId = `offline-approval-diff-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: toolId,
      title: 'Scripted approval diff',
      kind: 'edit',
      status: 'pending',
      content: [
        { type: 'content', content: { type: 'text', text: 'Reviewed the scripted file.' } },
        {
          type: 'diff',
          path: '/offline/request.txt',
          oldText: 'recorded-old',
          newText: 'recorded-new',
        },
        {
          type: 'diff',
          path: '/offline/record-only.txt',
          oldText: 'recorded-only-old',
          newText: 'recorded-only-new',
        },
      ],
    })
    // The request reports one path again with newer text and adds a new file;
    // the record still has a path the request never mentions.
    await requestPermission({
      sessionId,
      toolCall: {
        toolCallId: toolId,
        content: [
          {
            type: 'diff',
            path: '/offline/request.txt',
            oldText: 'request-old',
            newText: 'request-new',
          },
          {
            type: 'diff',
            path: '/offline/new-file.txt',
            oldText: null,
            newText: 'brand-new',
          },
        ],
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-auto-review') {
    const approvedId = `offline-autoreview-approved-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: approvedId,
      title: 'Read workspace file',
      kind: 'read',
      status: 'in_progress',
      _meta: {
        antigravity: {
          autoReview: {
            decision: 'approved',
            mode: 'auto',
          },
        },
      },
    })
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: approvedId,
      status: 'completed',
    })
    const escalatedId = `offline-autoreview-escalated-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: escalatedId,
      title: 'Write outside workspace',
      kind: 'edit',
      status: 'pending',
      locations: [{ path: '/outside/workspace/config.json', line: 1 }],
      _meta: {
        antigravity: {
          autoReview: {
            decision: 'escalated',
            mode: 'auto',
            trigger: {
              type: 'cross_project_isolation',
              detail: '/outside/workspace/config.json',
            },
          },
        },
      },
    })
    await requestPermission({
      sessionId,
      toolCall: {
        toolCallId: escalatedId,
        _meta: {
          antigravity: {
            autoReview: {
              decision: 'escalated',
              mode: 'auto',
              trigger: {
                type: 'cross_project_isolation',
                detail: '/outside/workspace/config.json',
              },
            },
          },
        },
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-diff-budget') {
    const toolId = `offline-diff-budget-${nextRequestId}`
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: toolId,
      title: 'Scripted diff budget',
      kind: 'edit',
      status: 'pending',
      content: [
        { type: 'content', content: { type: 'text', text: 'Five scripted diffs.' } },
        ...Array.from({ length: 5 }, (_, index) => ({
          type: 'diff',
          path: `/offline/d${index}.txt`,
          oldText: `old-${index}`,
          newText: `new-${index}`,
        })),
      ],
    })
    await requestPermission({
      sessionId,
      // Only the id: the card must notice the recorded list was count-capped.
      toolCall: { toolCallId: toolId },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-elicitation-fail') {
    if (!clientElicitationCapability) {
      await streamText(sessionId, ['Client did not advertise elicitation support.'], work)
      session.id = null
      respond(id, { stopReason: 'end_turn' })
      return
    }
    const pendingPrompt = requestElicitation({
      sessionId,
      mode: 'form',
      message: 'Confirm action before auth rebind interrupts the turn?',
      requestedSchema: {
        type: 'object',
        title: 'Interrupted question',
        properties: {
          confirm: { type: 'boolean', title: 'Continue?' },
        },
      },
    })
    await sleep(60)
    session.id = null
    respondError(id, -32000, 'turn interrupted by authentication rebind')
    await pendingPrompt
    return
  }
  if (promptText === '/fixture-elicitation' || promptText === '/fixture-elicitation-multi') {
    if (!clientElicitationCapability) {
      await streamText(sessionId, ['Client did not advertise elicitation support.'], work)
      session.id = null
      respond(id, { stopReason: 'end_turn' })
      return
    }
    const multi = promptText === '/fixture-elicitation-multi'
    const answer = await requestElicitation({
      sessionId,
      mode: 'form',
      message: multi ? 'Choose modules to update and add a short note:' : 'Which implementation style would you prefer?',
      requestedSchema: multi
        ? {
          type: 'object',
          title: 'Project choices',
          required: ['modules'],
          properties: {
            modules: {
              type: 'array',
              title: 'Modules',
              minItems: 1,
              items: {
                anyOf: [
                  { const: 'host', title: 'Host state', description: 'Add ACP handling in host/chat.js' },
                  { const: 'client', title: 'Client cards', description: 'Render DSH-style clickable cards' },
                ],
              },
            },
            note: {
              type: 'string',
              title: 'Extra note',
              description: 'Optional details',
            },
          },
        }
        : {
          type: 'object',
          title: 'Implementation option',
          required: ['choice'],
          properties: {
            choice: {
              type: 'string',
              title: 'Option',
              oneOf: [
                { const: 'card', title: 'Clickable card (Recommended)', description: 'Render structured options as DSH cards' },
                { const: 'text', title: 'Plain text reply', description: 'Keep plain text answers' },
              ],
            },
          },
        },
    })
    if (work.cancelled()) {
      session.id = null
      respond(id, { stopReason: 'cancelled' })
      return
    }
    const result = answer?.result
    await streamText(sessionId, [
      result?.action === 'accept'
        ? `Elicitation accepted: ${JSON.stringify(result.content ?? {})}`
        : `Elicitation ended with action: ${String(result?.action ?? 'unknown')}`,
    ], work)
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-elicitation-url'
    || promptText === '/fixture-elicitation-url-decline'
    || promptText === '/fixture-elicitation-url-early') {
    if (!clientUrlElicitationCapability) {
      await streamText(sessionId, ['Client did not advertise URL elicitation support.'], work)
      session.id = null
      respond(id, { stopReason: 'end_turn' })
      return
    }
    const declineOnly = promptText === '/fixture-elicitation-url-decline'
    const earlyComplete = promptText === '/fixture-elicitation-url-early'
    const elicitationId = declineOnly ? 'url-oauth-decline-001' : earlyComplete ? 'url-oauth-early-001' : 'url-oauth-001'
    const request = requestElicitation({
      sessionId,
      mode: 'url',
      elicitationId,
      url: `https://agent.example.test/connect?elicitationId=${elicitationId}`,
      message: 'Please authorize access to your repositories.',
    })
    if (earlyComplete) {
      // A matching completion may arrive while the card still waits; the client
      // must record it without answering the request on the user's behalf.
      await sleep(300)
      send({ jsonrpc: '2.0', method: 'elicitation/complete', params: { elicitationId } })
    }
    const answer = await request
    if (work.cancelled()) {
      session.id = null
      respond(id, { stopReason: 'cancelled' })
      return
    }
    const result = answer?.result
    if (!declineOnly && result?.action === 'accept') {
      // An unknown id must be ignored; the matching one may arrive only after
      // the explicit consent response, proving completion is a separate event.
      send({ jsonrpc: '2.0', method: 'elicitation/complete', params: { elicitationId: 'url-oauth-unknown' } })
      await sleep(800)
      send({ jsonrpc: '2.0', method: 'elicitation/complete', params: { elicitationId } })
    }
    if (declineOnly && result?.action === 'decline') {
      // Even a matching completion cannot turn an explicit decline into a
      // completed interaction.
      send({ jsonrpc: '2.0', method: 'elicitation/complete', params: { elicitationId } })
    }
    await streamText(sessionId, [
      `URL elicitation result: ${JSON.stringify(result ?? answer?.error ?? null)}`,
    ], work)
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }
  if (promptText === '/fixture-elicitation-url-insecure') {
    // The client advertised URL mode, but this address downgrades the scheme.
    // The request must be refused instead of being rendered as a card.
    const answer = await requestElicitation({
      sessionId,
      mode: 'url',
      elicitationId: 'url-insecure-001',
      url: 'http://agent.example.test/connect',
      message: 'Insecure link used only by the offline tests.',
    })
    await streamText(sessionId, [
      `Insecure URL result: ${JSON.stringify(answer?.error ?? answer?.result ?? null)}`,
    ], work)
    session.id = null
    respond(id, { stopReason: work.cancelled() ? 'cancelled' : 'end_turn' })
    return
  }

  let completed = await streamText(sessionId, [
    'Offline ACP stand-in: the message reached this scripted session.',
    `\n\nBlocks received — text: ${texts}, image: ${images.length}${audios.length > 0 ? `, audio: ${audios.length}` : ''}, resource: ${resources.length}.`,
    images.map(block => `\nImage: ${String(block.mimeType)} (${String(block.data).length} base64 chars).`).join(''),
    audios.map(block => `\nAudio: ${String(block.mimeType)} (${String(block.data).length} base64 chars).`).join(''),
    resources.map(block => `\nResource: ${String(block.resource?.uri)} (${block.resource?.text !== undefined ? 'text' : 'binary'}).`).join(''),
    `\n\nSession: ${sessionId}.`,
    '\n\nNext I ask the client for permission, which is the interactive step this stand-in exercises.',
  ], work)

  if (!completed) {
    session.id = null
    respond(id, { stopReason: 'cancelled' })
    return
  }

  const toolCallId = `offline-tool-${nextRequestId}`
  sessionUpdate(sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'Offline stand-in permission check',
    kind: 'other',
    status: 'pending',
    content: [{ type: 'content', content: { type: 'text', text: 'Scripted check; no tool runs.' } }],
  })
  const answer = await requestPermission({
    sessionId,
    toolCall: {
      toolCallId,
      title: 'Offline stand-in permission check',
      kind: 'other',
      status: 'pending',
      locations: [{ path: 'offline-stand-in.txt', line: 1 }],
    },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  })

  if (work.cancelled()) {
    session.id = null
    respond(id, { stopReason: 'cancelled' })
    return
  }

  const outcome = answer?.result?.outcome
  const allowed = outcome?.outcome === 'selected'
    && (outcome.optionId === 'allow-once' || outcome.optionId === 'allow-always')
  sessionUpdate(sessionId, {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: allowed ? 'completed' : 'failed',
    content: [{
      type: 'content',
      content: {
        type: 'text',
        text: allowed ? 'Scripted check accepted by the user.' : 'Scripted check declined by the user.',
      },
    }],
  })
  completed = await streamText(sessionId, [
    allowed
      ? '\n\nPermission was granted, so the scripted turn completes here. History and tools belong to the agent, not to this page.'
      : '\n\nThe permission was declined; a real agent would stop this step. The offline stand-in ends the turn.',
  ], work)

  if (completed) {
    // T3's Antigravity flavour ends a reply with a usage update; the client
    // keeps only the machine-readable numbers it was given.
    sessionUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 1234,
      size: 8192,
      cost: { amount: 0.0123, currency: 'USD' },
    })
  }
  session.id = null
  respond(id, {
    stopReason: completed ? 'end_turn' : 'cancelled',
    ...(completed ? {
      usage: {
        inputTokens: 1200,
        outputTokens: 84,
        thoughtTokens: 16,
        cachedReadTokens: 960,
        cachedWriteTokens: 0,
        totalTokens: 1300,
      },
    } : {}),
  })
}

/**
 * Build the scripted session option list.
 * @param {{model: string, level: string, mode?: string}} session - runtime session.
 * @returns {object[]} ACP session config options.
 */
function fixtureOptions(session) {
  const select = (id, name, currentValue, values) => ({
    id, name, category: id, type: 'select', currentValue,
    options: values.map(value => ({ value, name: value })),
  })
  return [
    {
      ...select('model', 'Fixture model', session.model, []),
      description: 'The scripted model used by the offline stand-in.',
      options: [{
        group: 'scripted',
        name: 'Scripted models',
        options: [
          { value: 'Fixture A', name: 'Fixture A', description: 'The default scripted model.' },
          ...(argv.has('--require-gateway') ? [{ value: 'fixture-main', name: 'Gateway main' }] : []),
          ...(session.resumed && argv.has('--hide-resumed-model-b') ? [] : [
            { value: 'Fixture B', name: 'Fixture B', description: 'The alternate scripted model.' },
          ]),
        ],
      }],
    },
    {
      ...select('thought_level', 'Fixture thinking level', session.level, []),
      description: 'The scripted reasoning effort for the current model.',
      options: [{
        group: 'scripted',
        name: 'Scripted levels',
        options: (session.model === 'Fixture A'
          ? ['Low', 'High']
          : argv.has('--model-family-effort') ? ['Low', 'Medium', 'High'] : ['Medium'])
          .map(value => ({ value, name: value })),
      }],
    },
    { ...select('mode', 'Fixture mode', session.mode ?? 'default', ['default', 'accept-edits', 'auto', 'plan']), description: 'The scripted permission mode.' },
  ]
}

/**
 * Decode one opaque page cursor. The fixture uses base64 offsets internally;
 * clients must treat the value as opaque.
 * @param {unknown} value - cursor from the request.
 * @returns {number | null} offset, or null when invalid.
 */
function cursorOffset(value) {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'string') return null
  const decoded = Buffer.from(value, 'base64').toString('utf8')
  if (!/^\d+$/.test(decoded)) return null
  const offset = Number(decoded)
  return Number.isSafeInteger(offset) ? offset : null
}

/**
 * List the persisted sessions for this working directory.
 * @param {number | string} id - request id.
 * @param {any} params - list parameters.
 * @returns {Promise<void>} resolution after the answer.
 */
async function handleSessionList(id, params) {
  if (LIST_DELAY_MS > 0) await sleep(LIST_DELAY_MS)
  if (params?.cwd !== undefined && (typeof params.cwd !== 'string' || !isAbsolute(params.cwd))) {
    respondError(id, -32602, 'cwd mismatch')
    return
  }
  const offset = cursorOffset(params.cursor)
  if (offset === null) {
    respondError(id, -32602, 'invalid cursor')
    return
  }
  const rows = Object.values(store.sessions)
    .filter(record => record.cwd === (params.cwd ?? process.cwd()))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.sessionId.localeCompare(right.sessionId))
  const page = rows.slice(offset, offset + PAGE_SIZE)
  const result = {
    sessions: page.map(record => ({
      sessionId: record.sessionId,
      // Antigravity 1.5.17 reports percent-encoded cwds for paths with spaces
      // or non-ASCII characters; the stand-in reproduces that bug on purpose.
      cwd: encodeURI(record.cwd),
      ...(argv.has('--additional-directories') && !argv.has('--hide-list-additional-directories')
        ? { additionalDirectories: record.additionalDirectories ?? [] }
        : {}),
      title: record.title,
      updatedAt: record.updatedAt,
    })),
  }
  if (offset + page.length < rows.length) {
    result.nextCursor = Buffer.from(String(offset + page.length), 'utf8').toString('base64')
  }
  respond(id, result)
}

/**
 * Resume one persisted session for this working directory.
 * @param {number | string} id - request id.
 * @param {any} params - resume parameters.
 * @returns {void}
 */
function handleSessionResume(id, params) {
  if (typeof params?.cwd !== 'string' || !isAbsolute(params.cwd)) {
    respondError(id, -32602, 'cwd mismatch')
    return
  }
  const record = typeof params.sessionId === 'string' ? store.sessions[params.sessionId] : undefined
  if (record === undefined || record.cwd !== params.cwd) {
    respondError(id, -32002, 'unknown session')
    return
  }
  const sessionId = record.sessionId
  if (argv.has('--additional-directories')) record.additionalDirectories = params.additionalDirectories ?? []
  const session = {
    id: null,
    cancelled: false,
    model: record.model ?? 'Fixture A',
    level: record.level ?? 'Low',
    mode: record.mode ?? 'default',
    resumed: true,
  }
  runtimeSessions.set(sessionId, session)
  record.updatedAt = new Date().toISOString()
  saveStore()
  // Announce before the resume response, like `session/new`: the client must
  // hold the menu until the response names the session it adopted.
  announceCommands(sessionId, SESSION_COMMANDS)
  if (argv.has('--subagent-on-resume') && clientSubagentCapability) {
    // A resume replays nothing, so a child announced before the response is
    // current and must be adopted, not treated as history.
    sendSubagentUpdate(sessionId, {
      sessionId: `${sessionId}:resumed-child`,
      title: 'Resumed investigator',
      description: 'Announced before the resume response.',
      capabilities: { cancel: {} },
      state: { state: 'running' },
    })
  }
  respond(id, { configOptions: fixtureOptions(session) })
}

/**
 * Fork one live session into a new active session without replaying history.
 * @param {number | string} id - request id.
 * @param {any} params - fork parameters.
 * @returns {void}
 */
function handleSessionFork(id, params) {
  if (!params?.cwd || params.cwd !== store.sessions[params.sessionId]?.cwd) {
    respondError(id, -32602, 'cwd mismatch')
    return
  }
  const sourceId = typeof params?.sessionId === 'string' ? params.sessionId : ''
  const source = runtimeSessions.get(sourceId)
  if (source === undefined) {
    respondError(id, argv.has('--unknown-session-32002') ? -32002 : -32602, 'unknown session')
    return
  }
  const forkMeta = params?._meta?.jetbrains?.air?.fork
  let forkMessageId = null
  if (forkMeta !== undefined) {
    const candidate = typeof forkMeta === 'object' && forkMeta !== null ? forkMeta.messageId : null
    const known = Array.isArray(source.messageIds) && source.messageIds.includes(candidate)
    if (typeof candidate !== 'string' || candidate === '' || !known) {
      respondError(id, -32602, 'unknown or malformed fork messageId')
      return
    }
    forkMessageId = candidate
  }
  const complete = () => {
    if (argv.has('--reject-fork')) {
      respondError(id, -32602, 'fixture rejected fork')
      return
    }
    if (argv.has('--fork-same-id')) {
      respond(id, { sessionId: sourceId, configOptions: fixtureOptions(source) })
      return
    }
    const index = nextSession++
    const forkedId = `offline-${process.pid}-${Date.now()}-${index}`
    const forkedSession = {
      id: null,
      cancelled: false,
      model: source.model,
      level: source.level,
      mode: source.mode,
      forkedFrom: sourceId,
      ...(forkMessageId !== null ? { forkedFromMessageId: forkMessageId } : {}),
    }
    runtimeSessions.set(forkedId, forkedSession)
    store.sessions[forkedId] = {
      sessionId: forkedId,
      cwd: params.cwd,
      title: `Offline ACP fork ${index}`,
      updatedAt: new Date().toISOString(),
      model: forkedSession.model,
      level: forkedSession.level,
      mode: forkedSession.mode,
    }
    saveStore()
    announceCommands(forkedId, SESSION_COMMANDS)
    if (FORK_TITLE !== null) {
      sessionUpdate(forkedId, { sessionUpdate: 'session_info_update', title: FORK_TITLE })
    }
    respond(id, { sessionId: forkedId, configOptions: fixtureOptions(forkedSession) })
  }
  if (FORK_DELAY_MS > 0) {
    setTimeout(complete, FORK_DELAY_MS)
    return
  }
  complete()
}

/**
 * Close one session, the way ACP requires: cancel in-progress work, release
 * the runtime session and answer with an empty result. Closing an unknown or
 * already-closed session is idempotent and also answers with an empty result.
 * The process itself keeps running; the client owns its lifetime.
 * @param {number | string} id - request id.
 * @param {any} params - close parameters.
 * @returns {void}
 */
function handleSessionClose(id, params) {
  const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : null
  if (sessionId !== null) {
    const session = runtimeSessions.get(sessionId)
    if (session !== undefined) {
      session.cancelled = true
      runtimeSessions.delete(sessionId)
    }
  }
  if (CLOSE_DELAY_MS > 0) {
    setTimeout(() => respond(id, {}), CLOSE_DELAY_MS)
    return
  }
  respond(id, {})
}

/**
 * Answer one client request.
 * @param {number | string} id - request id.
 * @param {string} method - requested method.
 * @param {any} params - request parameters.
 * @returns {Promise<void>} resolution after the answer.
 */
async function handleRequest(id, method, params) {
  if ((argv.has('--require-key') || argv.has('--require-gateway')) && method.startsWith('session/') && !keyAuthenticated) {
    respondError(id, -32000, 'expected explicit key authentication before session access')
    return
  }
  switch (method) {
    case 'authenticate': {
      const expected = argv.has('--require-gateway') ? 'gateway' : argv.has('--require-key') ? 'gemini-api-key' : null
      if (!expected || params?.methodId !== expected || Object.keys(params).length !== 1 || argv.has('--reject-key')) {
        respondError(id, -32000, 'fixture-private-message')
        return
      }
      keyAuthenticated = true
      respond(id, argv.has('--bad-key-result') ? { authenticated: false } : {})
      return
    }
    case 'initialize': {
      // Reproduce the CLI's capability negotiation: enabling the process
      // alone does not mean this client can authenticate through a gateway.
      const gatewayOffered = argv.has('--require-gateway')
        && params?.clientCapabilities?.auth?._meta?.gateway === true
      const sessionCapabilities = {}
      if (!argv.has('--no-list')) sessionCapabilities.list = {}
      if (!argv.has('--no-resume')) sessionCapabilities.resume = {}
      // Opt-in: announcing `close` changes teardown timing, so the default
      // stand-in keeps the older, immediate-kill behaviour for every test that
      // does not ask for the graceful path.
      if (argv.has('--close')) sessionCapabilities.close = {}
      if (argv.has('--fork')) sessionCapabilities.fork = {}
      if (argv.has('--session-title')) sessionCapabilities.title = {}
      if (argv.has('--additional-directories')) sessionCapabilities.additionalDirectories = {}
      // Purely observational: the stand-in uses this to choose the plan form
      // the client asked to receive, exactly as a real agent would.
      clientPlanCapability = typeof params?.clientCapabilities?.plan === 'object'
        && params.clientCapabilities.plan !== null
      clientElicitationCapability = typeof params?.clientCapabilities?.elicitation?.form === 'object'
        && params.clientCapabilities.elicitation.form !== null
      clientUrlElicitationCapability = typeof params?.clientCapabilities?.elicitation?.url === 'object'
        && params.clientCapabilities.elicitation.url !== null
      // Session extensions are opt-in exactly as the RFD requires: an agent
      // must not send a notice or compaction update when the client omitted
      // the matching marker.
      clientNoticesCapability = typeof params?.clientCapabilities?.session?.notices === 'object'
        && params.clientCapabilities.session.notices !== null
      clientCompactionCapability = typeof params?.clientCapabilities?.session?.compaction === 'object'
        && params.clientCapabilities.session.compaction !== null
      clientSubagentCapability = typeof params?.clientCapabilities?.subagents === 'object'
        && params.clientCapabilities.subagents !== null
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          // The real server advertises load, but this client must never use it:
          // resume restores context without replaying history.
          loadSession: true,
          promptCapabilities: { image: true, audio: argv.has('--audio'), embeddedContext: true },
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities,
          ...(argv.has('--auto-review') ? { _meta: { antigravity: { autoReview: true } } } : {}),
        },
         authMethods: gatewayOffered ? [{ id: 'gateway', name: 'Gateway' }, { id: 'gemini-api-key', name: 'Gemini API key' }]
           : argv.has('--require-key') ? [{ id: 'gemini-api-key', name: 'Gemini API key' }] : argv.has('--auth-methods') ? [
           { id: 'fixture-auth-id', name: 'Fixture\nSign-in', description: 'fixture-description', env: { SECRET: 'fixture-environment' } },
           { id: 'fixture-auth-duplicate', name: 'Fixture Sign-in' },
           { id: 'fixture-auth-empty', name: '' },
         ] : [],
        agentInfo: argv.has('--fork-message-id') || argv.has('--steering') ? {
          name: 'Antigravity ACP Server',
          version: argv.has('--legacy-fork') ? '1.5.27' : argv.has('--steering') ? '1.6.0' : '1.5.28',
        } : {
          name: 'offline-acp-stand-in',
          title: 'Offline ACP stand-in (no model)',
          version: '1.0.0',
        },
      })
      return
    }
    case 'session/new': {
      if (argv.has('--auth-required')) {
        process.stderr.write('fixture-private-stderr\n')
        respondError(id, -32000, 'fixture-private-message')
        return
      }
      if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd)) { respondError(id, -32602, 'cwd mismatch'); return }
      const index = nextSession++
      const sessionId = `offline-${process.pid}-${Date.now()}-${index}`
      const session = { id: null, cancelled: false, steerCount: 0, model: 'Fixture A', level: 'Low', mode: 'default' }
      runtimeSessions.set(sessionId, session)
      store.sessions[sessionId] = {
        sessionId,
        cwd: params.cwd,
        ...(argv.has('--additional-directories') ? { additionalDirectories: params.additionalDirectories ?? [] } : {}),
        title: `Offline ACP session ${index}`,
        updatedAt: new Date().toISOString(),
        model: session.model,
        level: session.level,
        mode: session.mode,
      }
      saveStore()
      // The session exists on this side before its response is flushed.
      // Announcing first forces the client to hold the list until the response
      // names the session — the same path needed when both lines arrive in one
      // stdout chunk.
      announceCommands(sessionId, SESSION_COMMANDS)
      if (TITLE_ON_NEW !== null) {
        sessionUpdate(sessionId, { sessionUpdate: 'session_info_update', title: TITLE_ON_NEW })
      }
      respond(id, { sessionId, configOptions: fixtureOptions(session) })
      return
    }
    case 'session/list':
      if (argv.has('--auth-required')) { respondError(id, -32000, 'fixture-private-message'); return }
      await handleSessionList(id, params)
      return
    case 'session/resume':
      handleSessionResume(id, params)
      return
    case 'session/fork':
      if (!argv.has('--fork')) {
        respondError(id, -32601, `method not found: ${method}`)
        return
      }
      handleSessionFork(id, params)
      return
    case 'session/close':
      handleSessionClose(id, params)
      return
    case 'session/set_title': {
      if (!argv.has('--session-title')) {
        respondError(id, -32601, `method not found: ${method}`)
        return
      }
      if (argv.has('--reject-title')) {
        respondError(id, -32602, 'fixture rejected session rename')
        return
      }
      const sessionId = params?.sessionId
      const session = runtimeSessions.get(sessionId)
      if (session === undefined) {
        respondError(id, argv.has('--unknown-session-32002') ? -32002 : -32602, 'unknown session')
        return
      }
      const nextTitle = typeof params?.title === 'string' ? params.title.trim() : ''
      if (nextTitle === '') {
        respondError(id, -32602, 'title must be a non-empty string')
        return
      }
      if (store.sessions[sessionId]) {
        store.sessions[sessionId].title = nextTitle
        store.sessions[sessionId].updatedAt = new Date().toISOString()
        saveStore()
      }
      sessionUpdate(sessionId, { sessionUpdate: 'session_info_update', title: nextTitle })
      respond(id, { title: nextTitle })
      return
    }
    case 'session/set_config_option': {
      const { sessionId, configId, value } = params
      const session = runtimeSessions.get(sessionId)
      if (session === undefined) {
        respondError(id, argv.has('--unknown-session-32002') ? -32002 : -32602, 'unknown session')
        return
      }
      if (session?.resumed && configId === 'mode' && argv.has('--reject-resumed-mode')) {
        respondError(id, -32602, 'fixture rejected the resumed mode switch')
        return
      }
      const option = session && fixtureOptions(session).find(option => option.id === configId)
      const offered = option?.options.some(item => item.value === value
        || (Array.isArray(item.options) && item.options.some(child => child.value === value)))
      if (!offered) { respondError(id, -32602, 'unsupported option'); return }
      if (configId === 'model') {
        session.model = value
        session.level = value === 'Fixture A'
          ? 'Low'
          : argv.has('--model-family-effort') ? 'High' : 'Medium'
      } else if (configId === 'mode') {
        session.mode = value
      } else session.level = value
      const record = store.sessions[sessionId]
      if (record !== undefined) {
        record.model = session.model
        record.level = session.level
        record.mode = session.mode
        record.updatedAt = new Date().toISOString()
        saveStore()
      }
      const configOptions = fixtureOptions(session)
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions } } })
      respond(id, { configOptions })
      return
    }
    case 'session/prompt':
      await handlePrompt(id, params ?? {})
      return
    default:
      respondError(id, -32601, `method not found: ${method}`)
  }
}

/**
 * Handle one client notification.
 * @param {string} method - notification method.
 * @param {any} params - notification parameters.
 * @returns {void}
 */
function handleNotification(method, params) {
  if (method !== 'session/cancel') return
  const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : null
  if (sessionId === null) return
  const child = childSessions.get(sessionId)
  if (child !== undefined) {
    if (child.cancelled) return
    child.cancelled = true
    // A child has no prompt response to wait for; the agent confirms the stop
    // with the only report ACP defines: an idle snapshot on the parent.
    sendSubagentUpdate(child.parentId, {
      sessionId,
      state: { state: 'idle', stopReason: 'cancelled' },
    })
    return
  }
  const session = runtimeSessions.get(sessionId)
  if (session !== undefined) session.cancelled = true
}

/**
 * Route one decoded message.
 * @param {any} message - decoded JSON-RPC message.
 * @returns {void}
 */
function dispatch(message) {
  if (typeof message !== 'object' || message === null) return
  if (typeof message.method === 'string') {
    if (message.id !== undefined && message.id !== null) {
      record(message.method, message.params, 'request')
      void handleRequest(message.id, message.method, message.params).catch(error => {
        respondError(message.id, -32603, `stand-in failure: ${error instanceof Error ? error.message : 'unknown'}`)
      })
    } else {
      record(message.method, message.params, 'notification')
      handleNotification(message.method, message.params)
    }
    return
  }
  if (message.id !== undefined && message.id !== null) {
    const settle = waitingForClient.get(message.id)
    if (settle !== undefined) settle(message)
  }
}

process.on('exit', () => {
  recordProcess('exit')
})
process.on('SIGTERM', () => {
  if (EXIT_DELAY_MS > 0) {
    // Tests use this to prove the Host waits for an observed exit before it
    // starts the next child process.
    setTimeout(() => process.exit(0), EXIT_DELAY_MS)
    return
  }
  process.exit(0)
})

loadStore()
seedSessions()
recordProcess('start')

process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  for (;;) {
    const index = buffer.indexOf('\n')
    if (index < 0) break
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === '') continue
    try {
      dispatch(JSON.parse(line))
    } catch {
      process.stderr.write('[offline-acp-stand-in] ignoring a malformed line\n')
    }
  }
})
process.stdin.on('end', () => {
  process.exit(0)
})
process.stderr.write('[offline-acp-stand-in] ready on stdio; no model, no network, no credentials\n')
