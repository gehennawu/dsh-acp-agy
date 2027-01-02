/**
 * One Antigravity ACP conversation, from the browser's point of view.
 *
 * Scope, deliberately narrow:
 * - The only content ever sent to the agent is the text the user typed and the
 *   files the user attached to that message. No host system prompt, no replayed
 *   history, no cross-model context, no generated title or summary.
 * - The agent owns its session state, tools and history. This object keeps the
 *   live view of the streamed updates in memory, and optionally hands finalized
 *   transcript rows to a bounded DSH-side store; it drops the live view on
 *   dispose.
 * - No ACP capability beyond text, images and embedded resources is claimed, so
 *   the agent never delegates tool execution, filesystem or terminal access to
 *   this client.
 */
import { AcpConnection, AcpError, DEFERRED } from './acp-connection.js'
import { CliInfoService } from './cli-info.js'
import { CliUpdateService, compareSemver } from './cli-update.js'
import { normalizeCommands } from './commands.js'
import { describeLaunch, displayMode, MAX_TOTAL_ATTACHMENT_BYTES, PLUGIN_VERSION } from './config.js'
import { getActiveCustomApiDefaultModel, getCustomApiSnapshotMeta } from './custom-api.js'
import { RuntimeDiagnostics } from './diagnostics.js'
import { buildHandoffCommand, handoffShellFor, isHandoffSessionId, isSafeHandoffPath } from './handoff.js'
import { AgentProcessGate, hostAgentProcessGate } from './process-gate.js'
import { QuotaService, redactUsageMessage } from './quota.js'
import { redact } from './redact.js'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { MAX_ADDITIONAL_DIRECTORIES, MAX_LISTED_SESSIONS, MAX_LIST_PAGES, readSessionListPage } from './session-history.js'
import { sessionOptions } from './session-options.js'

/** ACP protocol version implemented by this client. */
const PROTOCOL_VERSION = 1

/** How this client identifies itself to the agent; never another client's name. */
const CLIENT_INFO = Object.freeze({
  name: 'dsh-antigravity-chat',
  title: 'Antigravity chat (DSH plugin)',
  version: PLUGIN_VERSION,
})

/** Deadline for the two setup requests, which must answer before a chat exists. */
const SETUP_TIMEOUT_MS = 30000

/**
 * Slightly wider deadline for `session/new` and `session/resume`, where
 * upstream `agy acp` may synchronously block 10s per disabled unreachable MCP
 * server before answering.
 */
const SESSION_SETUP_TIMEOUT_MS = 45000

/** Quiet period before settling an autonomous post-`end_turn` daemon follow-up. */
const DEFAULT_BACKGROUND_TURN_SETTLE_MS = 4000

/**
 * Image MIME types known to be accepted by Antigravity/Gemini model turns.
 * Unsupported formats like `image/x-icon` or `image/svg+xml` trigger HTTP 400
 * and can permanently brick the native conversation history.
 */
export const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
])

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_IEND = Buffer.from('IEND')
const JPEG_EOI = Buffer.from([0xff, 0xd9])

/**
 * Deadline for the best-effort ACP `session/close` sent while a live child is
 * being retired.
 *
 * This is not the teardown budget: the barrier keeps waiting for the real
 * process `exit` for as long as the caller's `teardownTimeoutMs` allows. The
 * short deadline only bounds how long a slow or silent agent may hold the
 * transport open before it is stopped the hard way, so a disconnect still
 * becomes an observed exit promptly.
 */
export const SESSION_CLOSE_TIMEOUT_MS = 1000

/** How many transcript entries the live view keeps. */
const MAX_TRANSCRIPT_ENTRIES = 200

/** Cap for one streamed text or thought buffer, in characters. */
const MAX_ENTRY_TEXT = 200000

/** Total characters the live view retains before dropping the oldest entries. */
const MAX_TRANSCRIPT_CHARS = 800000

/** Prior transcript entries kept in the resumed view before dropping oldest. */
const MAX_RESUMED_HISTORY_ENTRIES = 500

/** Total characters the resumed-history prefix retains before dropping oldest. */
const MAX_RESUMED_HISTORY_CHARS = 800000

/** Agent output images the view keeps for one turn. */
const MAX_TURN_IMAGES = 8

/** Most tool rows the live view keeps for one turn. */
const MAX_TURN_TOOLS = 100

/** Total tool-detail characters the live view keeps for one turn. */
const MAX_TURN_TOOL_DETAIL_CHARS = 65536

/** Total structured-diff characters the live view keeps for one turn. */
const MAX_TURN_DIFF_CHARS = 131072

/** Total plan characters (checklists and Markdown documents) per turn. */
const MAX_TURN_PLAN_CHARS = 32768

/** Most attachments accepted for one message. */
const MAX_ATTACHMENTS = 8

/**
 * Most accepted prompt request keys one connection may retain.
 *
 * The ledger fails closed: a full ledger refuses new keys instead of evicting
 * an accepted one, and a new connection starts a fresh fence and ledger.
 */
const MAX_SUBMISSION_KEYS = 256

/** Longest stable prompt request key accepted from the page. */
const MAX_REQUEST_KEY_LENGTH = 128

/** Character set of a stable prompt request key. */
const REQUEST_KEY_PATTERN = /^[A-Za-z0-9._:-]+$/

/** Character cap for the operation title on a permission card. */
const MAX_PERMISSION_TITLE = 200

/** Character cap for an agent-reported tool kind or status. */
const MAX_PERMISSION_KIND = 32

/** Character cap for the bounded detail extracted from tool content. */
const MAX_PERMISSION_DETAIL = 2000

/** Independent per-side cap for one structured diff text on a permission card. */
const MAX_PERMISSION_DIFF_SIDE = 2000

/** Most structured diffs one permission card may show. */
const MAX_PERMISSION_DIFFS = 4

/** Total before/after characters one permission card's structured diffs may carry. */
const MAX_PERMISSION_DIFF_CHARS = 6000

/** Most diff entries one permission request may scan before the rest are omitted. */
const MAX_PERMISSION_DIFF_SCAN = 64

/** How many reported locations one permission card may show. */
const MAX_PERMISSION_LOCATIONS = 8

/** Character cap for one reported location path. */
const MAX_PERMISSION_LOCATION_PATH = 1024

/** Bounds for Antigravity's optional `autoReview` metadata on tool calls and permissions. */
const MAX_AUTO_REVIEW_DECISION = 32
const MAX_AUTO_REVIEW_MODE = 32
const MAX_AUTO_REVIEW_TRIGGER_TYPE = 64
const MAX_AUTO_REVIEW_TRIGGER_DETAIL = 200

/** Most permission receipts one turn keeps; older ones fall off with the live view. */
const MAX_TURN_APPROVALS = 32
// Bound retained previews and form schemas, including the visible card.
const MAX_PENDING_PER_KIND = 32

/** Bounds for one ACP `elicitation/create` form card. */
const MAX_ELICITATION_TITLE = 200
const MAX_ELICITATION_MESSAGE = 2000
const MAX_ELICITATION_DESCRIPTION = 500
const MAX_ELICITATION_FIELDS = 16
const MAX_ELICITATION_OPTIONS = 32
const MAX_ELICITATION_KEY = 128
const MAX_ELICITATION_VALUE = 1000
const MAX_TURN_ELICITATIONS = 32
/** Character cap for one URL-mode elicitation address. */
const MAX_ELICITATION_URL = 2048
/** Character cap for one opaque URL elicitation id. */
const MAX_ELICITATION_ID = 512

/** Character cap for a live session title reported by `session_info_update`. */
export const MAX_SESSION_TITLE = 200

/** Most live ACP notices the view keeps, so one flooding agent stays bounded. */
const MAX_LIVE_NOTICES = 20

/** Character caps for one ACP `notice` title and description. */
const MAX_NOTICE_TITLE = 200
const MAX_NOTICE_DESCRIPTION = 2000
/** Character cap for one failed turn's redacted error detail. */
const MAX_TURN_ERROR = 2000

/** Bounds for the ID-addressed context compactions one session may report. */
const MAX_COMPACTIONS = 32
const MAX_COMPACTION_ID = 256
const MAX_COMPACTION_STATUS = 32
const MAX_COMPACTION_ERROR = 2000
const MAX_COMPACTION_BLOCKS = 32
const MAX_COMPACTION_TEXT = 8192
const MAX_COMPACTION_CHARS = 32768
const MAX_COMPACTION_IMAGES = 2
const MAX_COMPACTION_IMAGE_CHARS = 65536
const MAX_COMPACTION_META = 2048

/** Thresholds for inferring silent ACP context compaction from usage drops. */
export const INFERRED_COMPACTION_MIN_DROP_RATIO = 0.3
export const INFERRED_COMPACTION_MIN_DROP_TOKENS = 20000
export const PENDING_COMPACTION_MIN_DROP_RATIO = 0.1
export const PENDING_COMPACTION_MIN_DROP_TOKENS = 1000

/** Most plan documents the live view keeps for one turn. */
const MAX_TURN_PLANS = 8

/** Most checklist entries one plan may carry. */
const MAX_PLAN_ENTRIES = 50

/** Character cap for one plan checklist entry. */
const MAX_PLAN_ENTRY_CHARS = 500

/** Character cap for one Markdown plan document. */
const MAX_PLAN_CONTENT_CHARS = 20000

/** Character cap for the optional plan file path. */
const MAX_PLAN_PATH = 1024

/** Most resource blocks the view keeps for one turn. */
const MAX_TURN_RESOURCES = 16

/** Character caps for one resource block shown in a message. */
const MAX_RESOURCE_NAME = 200
const MAX_RESOURCE_TITLE = 300
const MAX_RESOURCE_URI = 2048
const MAX_RESOURCE_MIME = 128
const MAX_RESOURCE_DESCRIPTION = 300
const MAX_RESOURCE_TIME = 64
const MAX_RESOURCE_PREVIEW = 400

/** Character cap for one tool's bounded detail and for one diff side. */
const MAX_TOOL_DETAIL = 8192
const MAX_TOOL_DIFFS = 4
const MAX_TOOL_DIFF_PATH = 1024
const MAX_TOOL_DIFF_TEXT = 8192

/** Character cap for one subagent role label. */
const MAX_SUBAGENT_ROLE = 120

/** Character cap for the prompt preview of one subagent launch. */
const MAX_SUBAGENT_PROMPT = 320

/** Most subagent launches one tool call may describe. */
const MAX_SUBAGENT_BATCH = 64

/** Bounds for the ACP v1 child sessions one connection may announce. */
const MAX_SUBAGENT_SESSIONS = 32
const MAX_SUBAGENT_TITLE = 200
const MAX_SUBAGENT_DESCRIPTION = 500
const MAX_SUBAGENT_STATE = 64
const MAX_SUBAGENT_STOP_REASON = 64
const MAX_SUBAGENT_ERROR = 400
const MAX_SUBAGENT_ACTIVITY = 200
const MAX_SUBAGENT_ID = 512
const MAX_SUBAGENT_PATH = 4096

/** Bounds for the session-directed messages shown in the runtime panel. */
const MAX_SESSION_MESSAGES = 64
const MAX_SESSION_MESSAGE_CHARS = 32768
const MAX_SESSION_MESSAGE_TEXT = 2000
const MAX_SESSION_MESSAGE_ID = 512

/**
 * Clip one side of a diff to its own independent budget.
 *
 * Capping the combined text would let a long `oldText` crowd the replacement
 * out entirely; each side is therefore clipped separately and marked.
 * @param {string} text - one diff side.
 * @returns {string} at most {@link MAX_PERMISSION_DIFF_SIDE} characters plus an ellipsis.
 */
function clipDiffSide(text) {
  if (text.length <= MAX_PERMISSION_DIFF_SIDE) return text
  return `${text.slice(0, MAX_PERMISSION_DIFF_SIDE)}…`
}

/**
 * Text extraction for tool results handed to the view.
 *
 * A diff is reduced to its path by default because the live tool card renders
 * the structured diff separately. A permission card asks for `omit`: it shows
 * its own structured diff list, so neither the before/after text nor the path
 * placeholder may be duplicated as plain text.
 * @param {unknown} content - `ToolCallContent[]`.
 * @param {'path' | 'omit'} [diffMode] - how one `diff` item becomes text.
 * @returns {string} plain text within the caller's own cap.
 */
/**
 * Strip model-facing timestamp headers (`Created At:` / `Completed At:`) and
 * NUL bytes (from Windows PowerShell UTF-16LE output mis-decoded as UTF-8) from
 * displayed tool text without touching protocol requests or raw diffs.
 * @param {string} text - agent-reported tool text block.
 * @returns {string} cleaned text for display.
 */
export function sanitizeToolText(text, { preserveNulls = false } = {}) {
  if (typeof text !== 'string' || text === '') return ''
  let cleaned = !preserveNulls && text.includes('\u0000') ? text.replace(/\u0000+/gu, '') : text
  cleaned = cleaned.replace(/^Created At: [^\r\n]+\r?\nCompleted At: [^\r\n]+\r?\n/u, '')
  return cleaned
}

function toolContentText(content, diffMode = 'path', { preserveNulls = false } = {}) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const item of content) {
    if (typeof item !== 'object' || item === null) continue
    if (item.type === 'content') {
      const block = item.content
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(sanitizeToolText(block.text, { preserveNulls }))
      else if (block?.type === 'image') parts.push('[image]')
      else if (block?.type === 'audio') parts.push('[audio]')
      else if (block?.type === 'resource_link' && typeof block.name === 'string') parts.push(block.name)
      else if (block?.type === 'resource' && typeof block.resource?.uri === 'string') parts.push(block.resource.uri)
    } else if (item.type === 'diff' && typeof item.path === 'string') {
      if (diffMode !== 'omit') parts.push(`diff ${item.path}`)
    } else if (item.type === 'terminal' && typeof item.terminalId === 'string') {
      parts.push(`terminal ${item.terminalId}`)
    }
  }
  return parts.join('\n')
}

/**
 * Bound one agent-reported string.
 * @param {unknown} value - candidate value.
 * @param {number} max - character cap.
 * @returns {string | null} trimmed text within the cap, or null when unusable.
 */
function boundedString(value, max) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Keep one URI exactly as reported, or refuse it.
 *
 * A truncated URI can turn into a different, still-clickable address (for
 * example a shortened `https://…` link), so an over-long or control-laden URI
 * is dropped instead of being cut to fit. The page then has no resource card,
 * which is safer than linking to a destination the agent never named.
 * @param {unknown} value - reported URI.
 * @param {number} max - character cap.
 * @returns {string | null} the unchanged URI, or null when unusable.
 */
function exactUri(value, max) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.length > max || /[\u0000-\u001f\u007f]/u.test(text)) return null
  return text
}

/**
 * Keep one bounded, single-line agent-authored label.
 *
 * ACP resource links may carry an optional `description`; it is display-only
 * text, so control characters are flattened and the result is capped. An empty
 * or non-string value yields no field at all.
 * @param {unknown} value - reported description.
 * @param {number} max - character cap.
 * @returns {string | null} normalized description, or null.
 */
function boundedLine(value, max) {
  if (typeof value !== 'string') return null
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim()
  if (text === '') return null
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Normalize one resource annotation timestamp for display.
 *
 * ACP `annotations.lastModified` is an optional timestamp string. The card only
 * shows a value that really parses as a date, and rewrites it to the one
 * canonical, bounded ISO form; an arbitrary or malformed string yields nothing
 * instead of reaching the page.
 * @param {unknown} value - reported `annotations.lastModified`.
 * @returns {string | null} canonical ISO timestamp, or null.
 */
function validTimestamp(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.length > MAX_RESOURCE_TIME || /[\u0000-\u001f\u007f]/u.test(text)) return null
  // Require a date-shaped value; `Date.parse` alone also accepts bare numbers
  // and other non-date strings.
  if (!/^\d{4}-\d{2}-\d{2}/u.test(text)) return null
  const time = Date.parse(text)
  if (!Number.isFinite(time)) return null
  const date = new Date(time)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

/**
 * Bound one agent-reported detail string for display.
 * @param {unknown} value - candidate text.
 * @param {number} max - character cap.
 * @returns {string} trimmed text within the cap; an over-long value ends in an ellipsis.
 */
function boundedDetail(value, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/**
 * Project reported diffs onto a permission card's bounded structured list.
 *
 * The request's own `content` diffs win path by path; the current turn's
 * recorded diffs fill in the paths a sparse request (one naming only the
 * tool-call id) left out. Count, each side and the total text are bounded
 * separately, so one runaway edit cannot push the card out of shape. A clipped
 * side sets that entry's `truncated`; an entry that did not fit at all sets
 * `diffsTruncated`. Only the documented `path`/`oldText`/`newText` fields are
 * read, so `rawInput` or any other field never reaches the page.
 * @param {unknown} content - `request_permission.toolCall.content`.
 * @param {{diffs?: unknown, diffsTruncated?: unknown}} record - the same turn's recorded tool.
 * @returns {{diffs: Array<{path: string, oldText: string | null, newText: string, truncated: boolean}>, diffsTruncated: boolean}} bounded projection.
 */
function permissionDiffs(content, record) {
  const requestPaths = new Set()
  const candidates = []
  let omitted = false
  if (Array.isArray(content)) {
    let scanned = 0
    for (const item of content) {
      if (typeof item !== 'object' || item === null || item.type !== 'diff') continue
      const path = typeof item.path === 'string' && item.path.replace(/^ +| +$/gu, '') !== ''
        ? item.path.replace(/^ +| +$/gu, '')
        : null
      if (path === null || typeof item.newText !== 'string') continue
      if (scanned >= MAX_PERMISSION_DIFF_SCAN) {
        omitted = true
        break
      }
      scanned += 1
      requestPaths.add(path)
      candidates.push({
        path,
        oldText: typeof item.oldText === 'string' ? item.oldText : null,
        newText: item.newText,
        truncated: false,
      })
    }
  }
  const recorded = Array.isArray(record.diffs) ? record.diffs : []
  for (const item of recorded) {
    if (typeof item !== 'object' || item === null) continue
    const path = typeof item.path === 'string' && item.path.replace(/^ +| +$/gu, '') !== ''
      ? item.path.replace(/^ +| +$/gu, '')
      : null
    if (path === null || typeof item.newText !== 'string') continue
    // The request wins its paths; a path it reported is never duplicated from
    // the record. Genuine repeated edits of one path inside either source are
    // kept, because they describe different spans of the same approval.
    if (requestPaths.has(path)) continue
    candidates.push({
      path,
      oldText: typeof item.oldText === 'string' ? item.oldText : null,
      newText: item.newText,
      truncated: item.truncated === true,
    })
  }
  const diffs = []
  let total = 0
  for (const candidate of candidates) {
    if (diffs.length >= MAX_PERMISSION_DIFFS) {
      omitted = true
      continue
    }
    const oldText = candidate.oldText === null ? null : clipDiffSide(candidate.oldText)
    const newText = clipDiffSide(candidate.newText)
    const cost = (oldText === null ? 0 : oldText.length) + newText.length
    if (total + cost > MAX_PERMISSION_DIFF_CHARS) {
      omitted = true
      continue
    }
    total += cost
    diffs.push({
      path: candidate.path,
      oldText,
      newText,
      truncated: candidate.truncated
        || (candidate.oldText !== null && candidate.oldText.length > MAX_PERMISSION_DIFF_SIDE)
        || candidate.newText.length > MAX_PERMISSION_DIFF_SIDE,
    })
  }
  return {
    diffs,
    // A sparse request (no valid diff of its own) inherits the record's
    // incompleteness even when the turn budget already emptied that list; a
    // request that brings its own diffs does not inherit a stale omission.
    diffsTruncated: omitted
      || (requestPaths.size === 0 && record.diffsTruncated === true),
  }
}

/**
 * Drop the `diff <path>` placeholder lines that structured diffs already show.
 *
 * A recorded tool's detail is built with one placeholder per diff; the card now
 * renders those diffs structurally, so only the placeholder of a path that is
 * actually shown is removed. Non-diff detail text survives, and a diff dropped
 * for its budget keeps its plain line instead of vanishing from the card.
 * @param {string} detail - recorded tool detail.
 * @param {Array<{path: string}>} diffs - structured diffs shown on the card.
 * @returns {string} detail without duplicated diff placeholders.
 */
function stripStructuredDiffLines(detail, diffs) {
  if (detail === '' || diffs.length === 0) return detail
  const shown = new Set(diffs.map(diff => `diff ${diff.path}`))
  return detail.split('\n').filter(line => !shown.has(line)).join('\n')
}

/**
 * Normalize the ACP `ToolCallLocation` entries a card may show.
 *
 * Only `path` and `line` are retained, at most {@link MAX_PERMISSION_LOCATIONS}
 * of them, and a path longer than {@link MAX_PERMISSION_LOCATION_PATH} is
 * dropped rather than truncated into a misleading location.
 * @param {unknown} value - `locations` from a tool call or permission request.
 * @returns {Array<{path: string, line: number | null}>} bounded locations.
 */
export function normalizeToolLocations(value, { escapeDisplay = false } = {}) {
  if (!Array.isArray(value)) return []
  const locations = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const path = escapeDisplay
      ? (typeof item.path === 'string' && item.path.replace(/^ +| +$/gu, '') !== ''
        ? escapePermissionDisplayText(item.path, { preserveNewlines: false, maxLength: MAX_PERMISSION_LOCATION_PATH })
        : null)
      : boundedString(item.path, MAX_PERMISSION_LOCATION_PATH)
    if (path === null || path === '') continue
    const line = Number.isInteger(item.line) && item.line >= 0 && item.line <= Number.MAX_SAFE_INTEGER
      ? item.line
      : null
    locations.push({ path, line })
    if (locations.length >= MAX_PERMISSION_LOCATIONS) break
  }
  return locations
}

/**
 * Collapse one agent-reported tool title into a comparison token.
 * @param {unknown} title - `title` from a tool call.
 * @returns {string} lower-case text with separators normalized, or an empty string.
 */
function toolTitleToken(title) {
  return typeof title === 'string'
    ? title.trim().toLowerCase().replace(/[\s-]+/gu, '_')
    : ''
}

/**
 * Strip C0/C1 control characters and Unicode bidirectional controls from one
 * single-line subagent display string, then bound its length.
 * @param {unknown} value - agent-reported label, description or activity.
 * @param {number} max - character cap.
 * @returns {string} cleaned bounded text, or an empty string.
 */
export function sanitizeSubagentText(value, max) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ')
    .trim()
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max)
}

/**
 * Read one bounded string field from a subagent launch input.
 * @param {object} value - candidate launch object.
 * @param {string[]} names - accepted field names, in preference order.
 * @param {number} max - character cap.
 * @returns {string} bounded text, or an empty string when absent.
 */
function pickSubagentField(value, names, max) {
  for (const name of names) {
    const text = sanitizeSubagentText(value[name], max)
    if (text !== '') return text
  }
  return ''
}

/**
 * Combine optional agent type and role into one bounded display label
 * (`type: role`), avoiding duplication when either is absent or identical.
 * @param {string} type - optional subagent type name.
 * @param {string} role - optional subagent role label.
 * @param {number} max - character cap.
 * @returns {string} bounded display label.
 */
function formatSubagentLabel(type, role, max) {
  if (type === '') return role.slice(0, max)
  if (role === '' || type.toLowerCase() === role.toLowerCase()) return type.slice(0, max)
  return `${type}: ${role}`.slice(0, max)
}

/**
 * Read the launch facts a subagent tool call carries in `rawInput`.
 *
 * This is the degraded view for an agent that does not expose ACP v1 child
 * sessions; the only in-band evidence is then the naming and raw input of a
 * tool call: `invoke_subagent`/`start_subagent` with
 * `{TypeName, Role, Prompt}`, an older `{Subagents: [...]}` batch, or a `swarm`
 * call with `action: 'add'` and `{name, role, brief, n, tasks}`. The raw input
 * is never kept; only the bounded role, prompt preview and launch count survive.
 * A `define_subagent` call defines an agent without launching one, so it is not
 * counted here.
 * @param {unknown} title - agent-reported tool title.
 * @param {unknown} rawInput - `rawInput` from the same tool call or update.
 * @returns {{source: 'invoke' | 'swarm', count: number, role: string, prompt: string} | null} bounded launch facts, or null when the call is not a launch.
 */
export function normalizeSubagentLaunch(title, rawInput) {
  const token = toolTitleToken(title)
  if (token === '' || token.includes('define_subagent')) return null
  // Coordination calls share the swarm title but never launch a worker.
  if (token.includes('swarm_wait') || token.includes('swarm_board')
    || token.includes('post_message') || token.includes('read_board')) return null
  const invoke = token.includes('invoke_subagent') || token.includes('start_subagent')
  const swarm = token.includes('swarm')
  if (!invoke && !swarm) return null
  const input = typeof rawInput === 'object' && rawInput !== null ? rawInput : null
  if (input !== null) {
    if (Array.isArray(input.Subagents) && input.Subagents.length > 0) {
      const first = typeof input.Subagents[0] === 'object' && input.Subagents[0] !== null
        ? input.Subagents[0]
        : {}
      const type = pickSubagentField(first, ['TypeName', 'typeName', 'type'], MAX_SUBAGENT_ROLE)
      const role = pickSubagentField(first, ['Role', 'role'], MAX_SUBAGENT_ROLE)
      return {
        source: invoke ? 'invoke' : 'swarm',
        count: Math.min(input.Subagents.length, MAX_SUBAGENT_BATCH),
        role: formatSubagentLabel(type, role, MAX_SUBAGENT_ROLE),
        prompt: pickSubagentField(first, ['Prompt', 'prompt'], MAX_SUBAGENT_PROMPT),
      }
    }
    if (swarm) {
      const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
      if (action === 'add') {
        const tasks = Array.isArray(input.tasks)
          ? input.tasks.filter(task => typeof task === 'string' && task.trim() !== '')
          : []
        const requested = Number.isFinite(input.n) ? Math.trunc(input.n) : 0
        const count = Math.min(Math.max(tasks.length, requested, 1), MAX_SUBAGENT_BATCH)
        const name = pickSubagentField(input, ['name'], MAX_SUBAGENT_ROLE)
        const role = pickSubagentField(input, ['role'], MAX_SUBAGENT_ROLE)
        const brief = pickSubagentField(input, ['brief'], MAX_SUBAGENT_PROMPT)
        const task = pickSubagentField({ task: tasks[0] }, ['task'], MAX_SUBAGENT_PROMPT)
        const suffix = role !== '' && role.toLowerCase() !== 'worker' ? ` (${role})` : ''
        return {
          source: 'swarm',
          count,
          role: (name !== '' ? `@${name}${suffix}` : role).slice(0, MAX_SUBAGENT_ROLE),
          prompt: brief !== '' ? brief : task,
        }
      }
      return null
    }
    const type = pickSubagentField(input, ['TypeName', 'typeName', 'type'], MAX_SUBAGENT_ROLE)
    const role = pickSubagentField(input, ['Role', 'role'], MAX_SUBAGENT_ROLE)
    const label = formatSubagentLabel(type, role, MAX_SUBAGENT_ROLE)
    const prompt = pickSubagentField(input, ['Prompt', 'prompt'], MAX_SUBAGENT_PROMPT)
    if (label !== '' || prompt !== '') {
      return { source: invoke ? 'invoke' : 'swarm', count: 1, role: label, prompt }
    }
  }
  // An invoke call without a parseable input still proves one launch; a bare
  // `swarm` title could be any swarm tool call, so it is not guessed.
  return invoke ? { source: 'invoke', count: 1, role: '', prompt: '' } : null
}

/**
 * Accept one opaque ACP session, message or tool id.
 *
 * Ids address entities on the live connection, so a control-laden or
 * over-long value is refused rather than trimmed into a different id.
 * @param {unknown} value - candidate id.
 * @param {number} max - character cap.
 * @returns {string | null} the id, or null when unusable.
 */
function sessionIdValue(value, max) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '' || id.length > max || /[\u0000-\u001f\u007f]/u.test(id)) return null
  return id
}

/**
 * Read one announced child's work-state snapshot.
 *
 * Unrecognized state and stop-reason strings are kept verbatim (bounded), as
 * the protocol requires; the client must not invent a meaning for them.
 * @param {unknown} value - `state` from a `subagent_update`.
 * @returns {{state: string, stopReason: string | null, error: {code: number | null, message: string | null} | null} | null} bounded snapshot.
 */
function normalizeChildState(value) {
  if (typeof value !== 'object' || value === null) return null
  const state = boundedString(value.state, MAX_SUBAGENT_STATE)
  if (state === null) return null
  const error = typeof value.error === 'object' && value.error !== null
    ? {
      code: Number.isInteger(value.error.code) ? value.error.code : null,
      message: boundedString(value.error.message, MAX_SUBAGENT_ERROR),
    }
    : null
  return {
    state,
    stopReason: boundedString(value.stopReason, MAX_SUBAGENT_STOP_REASON),
    error,
  }
}

/**
 * Collect the display text of one session-directed message payload.
 * @param {unknown} content - one content block or a block list.
 * @returns {{text: string, truncated: boolean}} bounded text.
 */
function sessionMessageText(content) {
  const blocks = Array.isArray(content) ? content : [content]
  let text = ''
  let truncated = false
  const push = (value) => {
    if (typeof value !== 'string' || value === '') return
    const remaining = MAX_SESSION_MESSAGE_TEXT - text.length
    if (remaining <= 0) {
      truncated = true
      return
    }
    if (value.length > remaining) {
      text += value.slice(0, remaining)
      truncated = true
      return
    }
    text += value
  }
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue
    if (block.type === 'text') push(block.text)
    else if (block.type === 'image') push('[image]')
    else if (block.type === 'resource_link') push(typeof block.name === 'string' ? block.name : '[resource]')
    else if (block.type === 'resource') push('[resource]')
  }
  return { text, truncated }
}

/**
 * Append one chunk to an already bounded message text.
 * @param {string} text - current display text.
 * @param {string} addition - chunk text.
 * @returns {{text: string, truncated: boolean}} appended text and whether it was clipped.
 */
function appendSessionMessageText(text, addition) {
  const remaining = MAX_SESSION_MESSAGE_TEXT - text.length
  if (remaining <= 0) return { text, truncated: true }
  if (addition.length <= remaining) return { text: text + addition, truncated: false }
  return { text: text + addition.slice(0, remaining), truncated: true }
}

/**
 * Read the structured diffs a tool call reports.
 *
 * Only the documented `path`/`oldText`/`newText` fields are kept and each text
 * side is capped so a runaway edit cannot bloat the live view or the stored
 * transcript. A diff without a usable path or `newText` is dropped instead of
 * guessed. The boolean reports an entry left out by the count cap, which the
 * permission card must be able to say instead of silently showing a partial
 * list.
 * @param {unknown} content - `ToolCallContent[]` from a tool call or update.
 * @returns {{diffs: Array<{path: string, oldText: string | null, newText: string, truncated: boolean}>, truncated: boolean}} bounded diffs and whether one was omitted.
 */
function collectToolDiffs(content) {
  if (!Array.isArray(content)) return { diffs: [], truncated: false }
  const diffs = []
  let truncated = false
  for (const item of content) {
    if (typeof item !== 'object' || item === null || item.type !== 'diff') continue
    const path = boundedString(item.path, MAX_TOOL_DIFF_PATH)
    if (path === null || typeof item.newText !== 'string') continue
    if (diffs.length >= MAX_TOOL_DIFFS) {
      truncated = true
      continue
    }
    const oldText = typeof item.oldText === 'string' ? item.oldText : null
    const cappedNew = item.newText.length > MAX_TOOL_DIFF_TEXT
    const cappedOld = oldText !== null && oldText.length > MAX_TOOL_DIFF_TEXT
    diffs.push({
      path,
      oldText: oldText === null ? null : oldText.slice(0, MAX_TOOL_DIFF_TEXT),
      newText: item.newText.slice(0, MAX_TOOL_DIFF_TEXT),
      truncated: cappedNew || cappedOld,
    })
  }
  return { diffs, truncated }
}

/**
 * Read the display-only `session` references a tool call reports.
 *
 * A reference links the call to an already announced child session; it does
 * not establish ownership or grant any control. Only ids already valid for
 * this connection are kept, bounded in count.
 * @param {unknown} content - `ToolCallContent[]` from a tool call or update.
 * @returns {string[]} referenced session ids, in report order.
 */
function collectToolSessionRefs(content) {
  if (!Array.isArray(content)) return []
  const refs = []
  for (const item of content) {
    if (typeof item !== 'object' || item === null || item.type !== 'session') continue
    const id = sessionIdValue(item.sessionId, MAX_SUBAGENT_ID)
    if (id !== null && !refs.includes(id)) refs.push(id)
    if (refs.length >= 8) break
  }
  return refs
}

/**
 * Normalize the structured diffs a tool call reports.
 * @param {unknown} content - `ToolCallContent[]` from a tool call or update.
 * @returns {Array<{path: string, oldText: string | null, newText: string, truncated: boolean}>} bounded diffs.
 */
export function normalizeToolDiffs(content) {
  return collectToolDiffs(content).diffs
}

/**
 * Normalize one plan entry list.
 *
 * Every plan update is a complete replacement, so a malformed entry is dropped
 * rather than merged. `content` is flattened to one bounded line; unknown
 * priorities fall back to `medium`, and unknown statuses become `pending` so a
 * checklist can never claim progress it was not told about.
 * @param {unknown} value - `entries` from a plan update.
 * @returns {Array<{content: string, priority: 'high' | 'medium' | 'low', status: 'pending' | 'in_progress' | 'completed'}> | null} entries, or null when the payload is not a list.
 */
/**
 * Normalize one plan step status, keeping `skipped` and `failed` distinct from
 * `pending` so abandoned or failed checklist steps do not appear unstarted.
 * @param {unknown} raw - agent-reported status.
 * @returns {'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed'} normalized status.
 */
function normalizePlanStatus(raw) {
  const token = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (token === 'done' || token === 'completed') return 'completed'
  if (token === 'in_progress' || token === 'running') return 'in_progress'
  if (token === 'skipped' || token === 'cancelled' || token === 'canceled') return 'skipped'
  if (token === 'failed' || token === 'error') return 'failed'
  return 'pending'
}

function isTerminalPlanStatus(status) {
  return status === 'completed' || status === 'skipped' || status === 'failed'
}

export function normalizePlanEntries(value) {
  if (!Array.isArray(value)) return null
  const entries = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const content = boundedString(
      typeof item.content === 'string' ? item.content.replace(/[\u0000-\u001f\u007f]+/gu, ' ') : null,
      MAX_PLAN_ENTRY_CHARS,
    )
    if (content === null) continue
    const priority = item.priority === 'high' || item.priority === 'low' ? item.priority : 'medium'
    const status = normalizePlanStatus(item.status)
    entries.push({ content, priority, status })
    if (entries.length >= MAX_PLAN_ENTRIES) break
  }
  return entries
}

/**
 * Normalize one `plan` or `plan_update` session update.
 *
 * The legacy `plan` update carries one unnamed checklist and replaces it
 * wholesale. The capability-gated `plan_update` names each plan with a
 * `planId` and supports item lists and Markdown documents. Both are folded
 * into the same bounded shape so the page and stored history need one renderer.
 * @param {object} update - session update payload.
 * @returns {{planId: string, type: 'items', entries: Array<object>} | {planId: string, type: 'markdown', content: string, path: string | null} | null} normalized plan, or null when unusable.
 */
export function normalizePlanUpdate(update) {
  if (update.sessionUpdate === 'plan') {
    const entries = normalizePlanEntries(update.entries)
    return entries === null ? null : { planId: 'plan', type: 'items', entries }
  }
  if (update.sessionUpdate !== 'plan_update') return null
  const plan = typeof update.plan === 'object' && update.plan !== null ? update.plan : null
  if (plan === null) return null
  const planId = boundedString(plan.planId, 128)
  if (planId === null) return null
  if (plan.type === 'markdown') {
    if (typeof plan.content !== 'string') return null
    const content = plan.content.length <= MAX_PLAN_CONTENT_CHARS
      ? plan.content
      : `${plan.content.slice(0, MAX_PLAN_CONTENT_CHARS)}…`
    const path = boundedString(plan.path, MAX_PLAN_PATH)
    return { planId, type: 'markdown', content, path }
  }
  if (plan.type !== 'items') return null
  const entries = normalizePlanEntries(plan.entries)
  return entries === null ? null : { planId, type: 'items', entries }
}

/**
 * Parse a step checklist carried in an `update_steps` tool call's `rawInput`.
 *
 * Some agents (including Antigravity CLI) publish their live checklist via an
 * `update_steps` tool call rather than ACP `plan`/`plan_update` notifications.
 * Only bounded step titles and normalized statuses survive; raw input is never
 * retained, and any authoritative ACP `plan`/`plan_update` in the same turn
 * replaces and supersedes this derived plan.
 * @param {unknown} title - agent-reported tool title.
 * @param {unknown} rawInput - `rawInput` from the same tool call or update.
 * @returns {{planId: 'update_steps', type: 'items', entries: Array<{content: string, priority: 'high' | 'medium' | 'low', status: 'pending' | 'in_progress' | 'completed'}>} | null} normalized plan, or null when unusable.
 */
export function normalizeToolCallPlan(title, rawInput) {
  const token = toolTitleToken(title)
  if (token === '' || !token.includes('update_steps')) return null
  let input = rawInput
  if (typeof input === 'string') {
    if (input.length === 0 || input.length > MAX_PLAN_CONTENT_CHARS) return null
    try { input = JSON.parse(input) } catch { return null }
  }
  if (typeof input !== 'object' || input === null) return null
  const rawSteps = Array.isArray(input.steps)
    ? input.steps
    : Array.isArray(input.Steps) ? input.Steps : null
  if (rawSteps === null) return null
  const entries = []
  for (const item of rawSteps) {
    if (typeof item !== 'object' || item === null) continue
    const rawText = typeof item.title === 'string'
      ? item.title
      : typeof item.content === 'string'
        ? item.content
        : typeof item.label === 'string' ? item.label : null
    const content = boundedString(
      typeof rawText === 'string' ? rawText.replace(/[\u0000-\u001f\u007f]+/gu, ' ') : null,
      MAX_PLAN_ENTRY_CHARS,
    )
    if (content === null) continue
    const status = normalizePlanStatus(item.status)
    const priority = item.priority === 'high' || item.priority === 'low' ? item.priority : 'medium'
    entries.push({ content, priority, status })
    if (entries.length >= MAX_PLAN_ENTRIES) break
  }
  if (entries.length === 0) return null
  return { planId: 'update_steps', type: 'items', entries }
}

/**
 * Fold one normalized plan into a turn's plan list and record local transition
 * timing.
 *
 * A plan update replaces the whole plan with the same `planId`, even when its
 * type changes. An empty list still replaces (and may later be hidden by the
 * page); `plan_removed` deletes by id and an unknown id is ignored. ACP plan
 * entries carry no ids or clocks, so matching prior entries by content preserves
 * observed `in_progress` → `completed` durations without fabricating a start
 * time for brand-new or jumped steps.
 * @param {Array<object>} plans - plan list to mutate in place.
 * @param {object} plan - normalized plan.
 * @param {number} [now] - observation instant in epoch milliseconds.
 * @returns {void}
 */
export function applyPlanUpdate(plans, plan, now = Date.now()) {
  const at = Number.isSafeInteger(now) && now >= 0 ? now : Date.now()
  const index = plans.findIndex(candidate => candidate.planId === plan.planId)
  const previous = index >= 0 ? plans[index] : null
  const startedAt = Number.isSafeInteger(previous?.startedAt) ? previous.startedAt : at
  let timed
  if (plan.type === 'items') {
    const previousByContent = new Map()
    if (previous?.type === 'items' && Array.isArray(previous.entries)) {
      for (const entry of previous.entries) {
        if (typeof entry?.content !== 'string') continue
        const bucket = previousByContent.get(entry.content)
        if (bucket === undefined) previousByContent.set(entry.content, [entry])
        else bucket.push(entry)
      }
    }
    const entries = plan.entries.map(entry => {
      const bucket = previousByContent.get(entry.content)
      const prior = bucket !== undefined && bucket.length > 0 ? bucket.shift() : null
      const next = {
        content: entry.content,
        priority: entry.priority,
        status: entry.status,
      }
      if (entry.status === 'in_progress') {
        next.startedAt = Number.isSafeInteger(prior?.startedAt) ? prior.startedAt : at
        next.updatedAt = at
      } else if (isTerminalPlanStatus(entry.status)) {
        if (prior?.status === entry.status && Number.isSafeInteger(prior.completedAt)) {
          if (Number.isSafeInteger(prior.startedAt)) next.startedAt = prior.startedAt
          next.completedAt = prior.completedAt
          if (Number.isSafeInteger(prior.elapsedMs) && prior.elapsedMs >= 0) next.elapsedMs = prior.elapsedMs
        } else {
          if (Number.isSafeInteger(prior?.startedAt)) {
            next.startedAt = prior.startedAt
            const elapsedMs = at - prior.startedAt
            if (Number.isSafeInteger(elapsedMs) && elapsedMs >= 0) next.elapsedMs = elapsedMs
          }
          next.completedAt = at
        }
      }
      return next
    })
    const allCompleted = entries.length > 0 && entries.every(entry => isTerminalPlanStatus(entry.status))
    timed = {
      planId: plan.planId,
      type: 'items',
      entries,
      startedAt,
      updatedAt: at,
    }
    if (allCompleted) {
      const prevAllCompleted = previous?.type === 'items'
        && Array.isArray(previous.entries)
        && previous.entries.length > 0
        && previous.entries.every(entry => isTerminalPlanStatus(entry.status))
      timed.completedAt = prevAllCompleted && Number.isSafeInteger(previous?.completedAt)
        ? previous.completedAt
        : at
    }
  } else {
    timed = {
      planId: plan.planId,
      type: 'markdown',
      content: plan.content,
      path: plan.path,
      startedAt,
      updatedAt: at,
    }
  }
  if (index >= 0) plans[index] = timed
  else if (plans.length < MAX_TURN_PLANS) plans.push(timed)
  else plans[MAX_TURN_PLANS - 1] = timed
}

/**
 * Remove one plan by id, ignoring an unknown id.
 * @param {Array<object>} plans - plan list to mutate in place.
 * @param {unknown} planId - reported plan id.
 * @returns {void}
 */
export function removePlan(plans, planId) {
  if (typeof planId !== 'string') return
  const index = plans.findIndex(plan => plan.planId === planId)
  if (index >= 0) plans.splice(index, 1)
}

/**
 * Normalize one message content block into a resource card.
 *
 * `resource_link` references a resource the agent can reach; `resource` embeds
 * its contents. Only display metadata is retained, plus a bounded description
 * and optional annotations when the agent reports them, and a short preview of an
 * embedded text resource so the page can show what arrived without rendering
 * arbitrary content or storing an unbounded file. The URI is kept as a label
 * only and is never fetched; blob bytes are never copied.
 * @param {unknown} block - ACP content block.
 * @returns {{kind: 'link' | 'embedded', name: string, title: string | null, uri: string, mimeType: string | null, size: number | null, description: string | null, lastModified: string | null, priority?: number, preview: string, truncated: boolean} | null} bounded resource, or null when unusable.
 */
export function normalizeMessageResource(block) {
  if (typeof block !== 'object' || block === null) return null
  const priority = block.annotations?.priority
  const priorityMetadata = Number.isFinite(priority) && priority >= 0 && priority <= 1 ? { priority } : {}
  if (block.type === 'resource_link') {
    const uri = exactUri(block.uri, MAX_RESOURCE_URI)
    if (uri === null) return null
    const name = boundedString(block.name, MAX_RESOURCE_NAME) ?? uri
    const title = boundedString(block.title, MAX_RESOURCE_TITLE)
    const mimeType = boundedString(block.mimeType, MAX_RESOURCE_MIME)
    const size = Number.isInteger(block.size) && block.size >= 0 && block.size <= Number.MAX_SAFE_INTEGER
      ? block.size
      : null
    const description = boundedLine(block.description, MAX_RESOURCE_DESCRIPTION)
    const lastModified = validTimestamp(block.annotations?.lastModified)
    return { kind: 'link', name, title, uri, mimeType, size, description, lastModified, ...priorityMetadata, preview: '', truncated: false }
  }
  if (block.type !== 'resource') return null
  const resource = typeof block.resource === 'object' && block.resource !== null ? block.resource : null
  if (resource === null) return null
  const uri = exactUri(resource.uri, MAX_RESOURCE_URI)
  if (uri === null) return null
  const mimeType = boundedString(resource.mimeType, MAX_RESOURCE_MIME)
  const name = boundedString(block.name, MAX_RESOURCE_NAME)
    ?? boundedString(uri.split('/').filter(Boolean).pop(), MAX_RESOURCE_NAME)
    ?? uri
  const text = typeof resource.text === 'string' ? resource.text : ''
  const preview = text === '' ? '' : boundedDetail(text, MAX_RESOURCE_PREVIEW)
  return {
    kind: 'embedded',
    name,
    title: null,
    uri,
    mimeType,
    size: null,
    description: boundedLine(block.description, MAX_RESOURCE_DESCRIPTION),
    lastModified: validTimestamp(block.annotations?.lastModified),
    ...priorityMetadata,
    preview,
    truncated: text.length > MAX_RESOURCE_PREVIEW,
  }
}

/**
 * Normalize one ACP `notice` update.
 *
 * `severity` and a non-empty `title` are required by the protocol; a payload
 * missing either is malformed and dropped whole. `description` is optional
 * (omitted and `null` are equivalent), and every retained string is capped so
 * a flooding agent cannot grow the live view without bound.
 * @param {unknown} update - `notice` session update.
 * @returns {{severity: string, title: string, description: string | null} | null} bounded notice.
 */
export function normalizeNotice(update) {
  if (typeof update !== 'object' || update === null) return null
  if (typeof update.severity !== 'string') return null
  const severity = boundedString(update.severity, MAX_COMPACTION_STATUS)
  if (severity === null) return null
  const title = boundedString(update.title, MAX_NOTICE_TITLE)
  if (title === null) return null
  let description = null
  if (update.description !== undefined && update.description !== null) {
    if (typeof update.description !== 'string') return null
    description = boundedString(update.description, MAX_NOTICE_DESCRIPTION)
  }
  return { severity, title, description }
}

/**
 * Project one ACP content block onto the bounded summary shape.
 *
 * Text keeps its own cap; an image keeps its bytes only below the inline
 * budget (a larger one becomes an `omitted` marker); audio never carries bytes;
 * resources reuse the same bounded card projection as an ordinary message.
 * @param {unknown} content - ACP `ContentBlock`.
 * @returns {object | null} bounded block, or null when unusable.
 */
export function normalizeCompactionBlock(content) {
  if (typeof content !== 'object' || content === null) return null
  if (content.type === 'text') {
    if (typeof content.text !== 'string' || content.text === '') return null
    return {
      type: 'text',
      text: content.text.length <= MAX_COMPACTION_TEXT
        ? content.text
        : `${content.text.slice(0, MAX_COMPACTION_TEXT - 1)}…`,
      ...(content.text.length > MAX_COMPACTION_TEXT ? { truncated: true } : {}),
    }
  }
  if (content.type === 'image') {
    const mimeType = boundedString(content.mimeType, MAX_RESOURCE_MIME)
    if (mimeType === null || typeof content.data !== 'string' || content.data === '') return null
    if (content.data.length > MAX_COMPACTION_IMAGE_CHARS) return { type: 'image', mimeType, omitted: true }
    return { type: 'image', mimeType, data: content.data }
  }
  if (content.type === 'audio') {
    const mimeType = boundedString(content.mimeType, MAX_RESOURCE_MIME)
    if (mimeType === null || typeof content.data !== 'string' || content.data === '') return null
    // Audio bytes are never retained; the row only needs a bounded marker.
    return { type: 'audio', mimeType, omitted: true }
  }
  if (content.type !== 'resource_link' && content.type !== 'resource') return null
  const resource = normalizeMessageResource(content)
  return resource === null ? null : { type: content.type, ...resource }
}

/**
 * Normalize a compaction's replacement `summary` array.
 *
 * The protocol types this field as `ContentBlock[]`; this projection keeps at
 * most one block budget and one shared text budget, marks any clipping, and
 * drops unusable entries rather than failing the whole summary.
 * @param {unknown} value - `summary` field.
 * @returns {{blocks: object[], truncated: boolean} | null} bounded summary, or null when not an array.
 */
export function normalizeCompactionSummary(value) {
  if (!Array.isArray(value)) return null
  const blocks = []
  let chars = 0
  let images = 0
  let truncated = false
  for (const item of value) {
    if (blocks.length >= MAX_COMPACTION_BLOCKS) {
      truncated = true
      break
    }
    const block = normalizeCompactionBlock(item)
    if (block === null) continue
    if (block.type === 'text') {
      const remaining = MAX_COMPACTION_CHARS - chars
      if (remaining <= 0) {
        truncated = true
        break
      }
      if (block.text.length > remaining) {
        block.text = `${block.text.slice(0, remaining - 1)}…`
        truncated = true
      }
      chars += block.text.length
    }
    if (block.type === 'image' && typeof block.data === 'string') {
      images += 1
      if (images > MAX_COMPACTION_IMAGES) {
        blocks.push({ type: 'image', mimeType: block.mimeType, omitted: true })
        truncated = true
        continue
      }
    }
    if (block.truncated === true || block.omitted === true) truncated = true
    blocks.push(block)
  }
  return { blocks, truncated }
}

/**
 * Serialize one `_meta` patch into a bounded, JSON-safe snapshot.
 * @param {unknown} value - `_meta` object.
 * @returns {string | null} bounded JSON, or null when the value is not a plain object.
 */
function boundedCompactionMeta(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  let serialized
  try {
    serialized = JSON.stringify(value)
  } catch {
    return null
  }
  if (typeof serialized !== 'string') return null
  return serialized.length <= MAX_COMPACTION_META ? serialized : `${serialized.slice(0, MAX_COMPACTION_META)}…`
}

/**
 * Count the text characters one summary currently keeps.
 * @param {object[]} summary - normalized blocks.
 * @returns {number} text characters.
 */
function compactionTextChars(summary) {
  let total = 0
  for (const block of summary) {
    if (block.type === 'text') total += block.text.length
  }
  return total
}

/**
 * Identify a leading `/compact` prompt without altering the text sent to ACP.
 * @param {unknown} text - user prompt text.
 * @param {boolean} [hasAttachments] - whether attachments accompany the prompt.
 * @returns {{bare: boolean, hasInstructions: boolean} | null} parsed command, or null.
 */
export function parseCompactCommand(text, hasAttachments = false) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!/^\/compact(?:\s|$)/iu.test(trimmed)) return null
  const rest = trimmed.slice('/compact'.length).trim()
  return {
    bare: rest === '' && hasAttachments !== true,
    hasInstructions: rest !== '',
  }
}

/**
 * Decide whether a drop between two consecutive context-window readings in the
 * same session and model indicates context compaction.
 * @param {unknown} beforeTokens - previous `usage_update.used`.
 * @param {unknown} afterTokens - new `usage_update.used`.
 * @param {{pendingManual?: boolean}} [options] - relaxed bounds for a manual `/compact`.
 * @returns {boolean} true when the drop indicates compaction.
 */
export function isInferredCompactionDrop(beforeTokens, afterTokens, { pendingManual = false } = {}) {
  if (typeof beforeTokens !== 'number' || !Number.isFinite(beforeTokens) || beforeTokens <= 0) return false
  if (typeof afterTokens !== 'number' || !Number.isFinite(afterTokens) || afterTokens < 0) return false
  if (afterTokens >= beforeTokens) return false
  const dropped = beforeTokens - afterTokens
  const ratio = dropped / beforeTokens
  if (pendingManual === true) {
    return dropped >= PENDING_COMPACTION_MIN_DROP_TOKENS && ratio >= PENDING_COMPACTION_MIN_DROP_RATIO
  }
  return dropped >= INFERRED_COMPACTION_MIN_DROP_TOKENS && ratio >= INFERRED_COMPACTION_MIN_DROP_RATIO
}

/**
 * Whether a completed agent segment produced no visible reply or activity.
 * @param {object} segment - transcript agent segment.
 * @returns {boolean} true when the turn ended silently.
 */
function isSilentAgentSegment(segment) {
  return segment.text === ''
    && segment.thought === ''
    && segment.tools.length === 0
    && segment.plans.length === 0
    && segment.resources.length === 0
    && segment.images.length === 0
    && segment.approvals.length === 0
    && segment.elicitations.length === 0
}

/**
 * Append one summary chunk in receive order while honouring the block, text and
 * image budgets. Overflow is marked on the row instead of growing the payload.
 * @param {object} entry - compaction row.
 * @param {object} block - normalized block.
 * @returns {void}
 */
function appendCompactionBlock(entry, block) {
  if (block.truncated === true || block.omitted === true) entry.truncated = true
  if (entry.summary.length >= MAX_COMPACTION_BLOCKS) {
    entry.truncated = true
    return
  }
  if (block.type === 'text') {
    const remaining = MAX_COMPACTION_CHARS - compactionTextChars(entry.summary)
    if (remaining <= 0) {
      entry.truncated = true
      return
    }
    if (block.text.length > remaining) {
      block.text = `${block.text.slice(0, remaining - 1)}…`
      entry.truncated = true
    }
  }
  if (block.type === 'image' && typeof block.data === 'string') {
    let images = 0
    for (const item of entry.summary) {
      if (item.type === 'image' && typeof item.data === 'string') images += 1
    }
    if (images >= MAX_COMPACTION_IMAGES) {
      entry.summary.push({ type: 'image', mimeType: block.mimeType, omitted: true })
      entry.truncated = true
      return
    }
  }
  entry.summary.push(block)
}

/** Hidden/control/format/replacement characters escaped on permission prompts. */
const PERMISSION_HIDDEN_CHAR_RE = /[\t\r\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFFFD\p{Cf}]/u

/**
 * Render control characters, tabs, bare carriage returns, invisible Unicode
 * format characters (such as BiDi overrides or zero-width marks), and Unicode
 * replacement characters as visible escape sequences for permission prompts
 * (aligned with Antigravity CLI 1.6.7 approval hardening).
 *
 * Escaping and bounding are performed together at Unicode code-point boundaries,
 * so truncation never splits an escape sequence (`\x1b`, `\u202e`, `\u{...}`)
 * or a UTF-16 surrogate pair. Normal printable text and (when `preserveNewlines`
 * is true) standard line breaks (`\n` and `\r\n`) are returned unchanged.
 * @param {unknown} value - raw agent-reported permission field.
 * @param {{preserveNewlines?: boolean, maxLength?: number, ellipsis?: boolean}} [options] - formatting and length bounds.
 * @returns {string} display-safe string with hidden characters made visible.
 */
export function escapePermissionDisplayText(value, { preserveNewlines = false, maxLength = Infinity, ellipsis = false } = {}) {
  if (typeof value !== 'string' || value === '' || maxLength <= 0) return ''
  const text = preserveNewlines
    ? value.replace(/\r\n/gu, '\n').replace(/^[ \n]+|[ \n]+$/gu, '')
    : value.replace(/^ +| +$/gu, '')
  if (text === '') return ''
  if (text.length <= maxLength && !PERMISSION_HIDDEN_CHAR_RE.test(text) && (preserveNewlines || !text.includes('\n'))) {
    return text
  }
  let out = ''
  let truncated = false
  for (const ch of text) {
    let piece = ch
    if (ch === '\t') piece = '\\t'
    else if (ch === '\r') piece = '\\r'
    else if (ch === '\n') piece = preserveNewlines ? '\n' : '\\n'
    else if (PERMISSION_HIDDEN_CHAR_RE.test(ch)) {
      const code = ch.codePointAt(0)
      if (code <= 0xff) piece = `\\x${code.toString(16).padStart(2, '0')}`
      else if (code <= 0xffff) piece = `\\u${code.toString(16).padStart(4, '0')}`
      else piece = `\\u{${code.toString(16)}}`
    }
    if (out.length + piece.length > maxLength) {
      truncated = true
      break
    }
    out += piece
  }
  return truncated && ellipsis ? `${out}…` : out
}

/**
 * Normalize one ACP permission option label into a bounded single-line display
 * string, stripping ANSI/control/format characters and falling back safely.
 * @param {unknown} name - reported option name.
 * @param {string} optionId - reported option id.
 * @returns {string} bounded non-empty display label.
 */
export function normalizePermissionOptionName(name, optionId) {
  return boundedSingleLine(name, MAX_PERMISSION_TITLE)
    ?? boundedSingleLine(optionId, MAX_PERMISSION_TITLE)
    ?? (escapePermissionDisplayText(optionId, { preserveNewlines: false, maxLength: MAX_PERMISSION_TITLE }) || 'Option')
}

/**
 * Strip ANSI escape sequences, C0/C1 control characters and Unicode format
 * characters into one bounded single-line label.
 * @param {unknown} value - raw agent-reported header, reason or option label.
 * @param {number} max - character cap.
 * @returns {string | null} cleaned single-line string, or null when empty.
 */
function boundedSingleLine(value, max) {
  if (typeof value !== 'string') return null
  const text = value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '')
    .replace(/\u001b[@-_]/gu, '')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ')
    .trim()
  if (text === '') return null
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Extract and bound Antigravity's `autoReview` metadata from an ACP `_meta` block.
 *
 * Only documented fields (`decision`, `mode`, `trigger.type`, `trigger.detail`)
 * are kept with bounded single-line strings; any other `_meta` keys stay behind.
 * @param {unknown} meta - ACP `_meta` payload on a tool call or permission request.
 * @returns {{decision: string, mode: string | null, trigger?: {type: string, detail?: string}} | null} normalized review, or null.
 */
export function normalizeAutoReview(meta) {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return null
  const antigravity = meta.antigravity
  if (typeof antigravity !== 'object' || antigravity === null || Array.isArray(antigravity)) return null
  const raw = antigravity.autoReview
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const decision = boundedSingleLine(raw.decision, MAX_AUTO_REVIEW_DECISION)
  if (decision === null) return null
  const mode = boundedSingleLine(raw.mode, MAX_AUTO_REVIEW_MODE)
  const review = { decision, mode }
  const rawTrigger = raw.trigger
  if (typeof rawTrigger === 'object' && rawTrigger !== null && !Array.isArray(rawTrigger)) {
    const type = boundedSingleLine(rawTrigger.type, MAX_AUTO_REVIEW_TRIGGER_TYPE)
    const rawDetail = typeof rawTrigger.detail === 'string' ? rawTrigger.detail.trim() : ''
    const detail = rawDetail === ''
      ? null
      : boundedSingleLine(
        redact(rawDetail.slice(0, MAX_AUTO_REVIEW_TRIGGER_DETAIL * 4), MAX_AUTO_REVIEW_TRIGGER_DETAIL * 4),
        MAX_AUTO_REVIEW_TRIGGER_DETAIL,
      )
    if (type !== null || detail !== null) {
      review.trigger = {
        type: type ?? '',
        ...(detail !== null ? { detail } : {}),
      }
    }
  }
  return review
}

/**
 * Normalize the operation a permission request names.
 *
 * The request's `toolCall` is a `ToolCallUpdate`, so it may carry only an id.
 * Standard fields (`title`, `kind`, `status`, `locations`, text/diff/terminal
 * `content`) are merged with the turn's existing tool record in that case.
 * The structured diffs use the same `{path, oldText, newText, truncated}`
 * contract as a live tool row, but with the card's own count/side/total bounds;
 * the request's diffs win path by path and the record fills a sparse request.
 * The detail keeps only non-diff text, so the same preview is never rendered
 * once as structure and once as plain text. `rawInput`/`rawOutput` and any
 * other field are never copied, and every retained string is bounded so the
 * card cannot expose an arbitrary payload.
 * @param {unknown} toolCall - `request_permission.toolCall`.
 * @param {{toolCallId?: unknown, title?: unknown, kind?: unknown, status?: unknown, locations?: unknown, detail?: unknown, diffs?: unknown, diffsTruncated?: unknown, autoReview?: unknown} | null} [known] - the same turn's recorded tool, when present.
 * @param {unknown} [requestMeta] - outer `request_permission._meta`, when present.
 * @returns {{toolCallId: string, title: string, kind: string | null, status: string | null, locations: Array<{path: string, line: number | null}>, detail: string, diffs: Array<{path: string, oldText: string | null, newText: string, truncated: boolean}>, diffsTruncated: boolean, autoReview?: {decision: string, mode: string | null, trigger?: {type: string, detail?: string}}}} bounded operation.
 */
export function normalizePermissionToolCall(toolCall, known = null, requestMeta = null) {
  const request = typeof toolCall === 'object' && toolCall !== null ? toolCall : {}
  const record = typeof known === 'object' && known !== null ? known : {}
  const toolCallId = typeof request.toolCallId === 'string'
    ? request.toolCallId
    : typeof record.toolCallId === 'string' ? record.toolCallId : ''
  const rawTitle = typeof request.title === 'string' && request.title.replace(/^ +| +$/gu, '') !== ''
    ? request.title
    : typeof record.title === 'string' && record.title.replace(/^ +| +$/gu, '') !== ''
      ? record.title
      : toolCallId
  const title = escapePermissionDisplayText(rawTitle, { preserveNewlines: false, maxLength: MAX_PERMISSION_TITLE })
  const kind = boundedSingleLine(request.kind, MAX_PERMISSION_KIND)
    ?? boundedSingleLine(record.kind, MAX_PERMISSION_KIND)
  const status = boundedSingleLine(request.status, MAX_PERMISSION_KIND)
    ?? boundedSingleLine(record.status, MAX_PERMISSION_KIND)
  const requestedLocations = normalizeToolLocations(request.locations, { escapeDisplay: true })
  const locations = requestedLocations.length > 0
    ? requestedLocations
    : normalizeToolLocations(record.locations, { escapeDisplay: true })
  const requestText = Array.isArray(request.content) ? toolContentText(request.content, 'omit', { preserveNulls: true }) : ''
  const projection = permissionDiffs(request.content, record)
  let detail = requestText
  if (detail === '') {
    detail = stripStructuredDiffLines(
      typeof record.detail === 'string' ? record.detail : '',
      projection.diffs,
    )
  }
  const diffs = projection.diffs.map(diff => ({
    ...diff,
    path: escapePermissionDisplayText(diff.path, { preserveNewlines: false, maxLength: MAX_TOOL_DIFF_PATH }),
  }))
  const autoReview = normalizeAutoReview(requestMeta)
    ?? normalizeAutoReview(request._meta)
    ?? (typeof record.autoReview === 'object' && record.autoReview !== null ? record.autoReview : null)
  return {
    toolCallId,
    title,
    kind,
    status,
    locations,
    detail: escapePermissionDisplayText(detail, { preserveNewlines: true, maxLength: MAX_PERMISSION_DETAIL, ellipsis: true }),
    diffs,
    diffsTruncated: projection.diffsTruncated,
    ...(autoReview !== null ? { autoReview } : {}),
  }
}

/**
 * Normalize enum choices for one ACP elicitation field.
 * @param {unknown} raw - `enum` string list or `oneOf`/`anyOf` titled entries.
 * @param {boolean} titled - true when entries carry `{const, title, description?}`.
 * @returns {Array<{value: string, title: string, description: string}>} bounded options.
 */
function normalizeElicitationOptions(raw, titled) {
  if (!Array.isArray(raw)) return []
  const options = []
  const seen = new Set()
  for (const entry of raw) {
    if (options.length >= MAX_ELICITATION_OPTIONS) break
    let value = null
    let title = null
    let description = ''
    if (titled) {
      if (typeof entry !== 'object' || entry === null) continue
      value = typeof entry.const === 'string' && entry.const.length > 0 && entry.const.length <= MAX_ELICITATION_VALUE ? entry.const : null
      title = boundedString(entry.title, MAX_ELICITATION_TITLE)
      description = boundedString(entry.description, MAX_ELICITATION_DESCRIPTION) ?? ''
    } else if (typeof entry === 'string' && entry.length > 0 && entry.length <= MAX_ELICITATION_VALUE) {
      value = entry
      title = boundedString(entry, MAX_ELICITATION_TITLE) ?? entry
    }
    if (value === null || title === null || seen.has(value)) continue
    seen.add(value)
    options.push({ value, title, description })
  }
  return options
}

/**
 * Normalize one property schema from an ACP `elicitation/create` form.
 * @param {string} name - property key.
 * @param {unknown} raw - `ElicitationPropertySchema`.
 * @param {Set<string>} requiredSet - required property keys.
 * @returns {object | null} normalized field, or null when unsupported.
 */
function normalizeElicitationField(name, raw, requiredSet) {
  if (typeof name !== 'string' || name === '' || name.length > MAX_ELICITATION_KEY || /[\u0000-\u001f\u007f]/u.test(name)) {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const title = boundedString(raw.title, MAX_ELICITATION_TITLE) ?? name
  const description = boundedString(raw.description, MAX_ELICITATION_DESCRIPTION) ?? ''
  const required = requiredSet.has(name)
  const finiteInt = value => Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null
  const finiteNum = value => typeof value === 'number' && Number.isFinite(value) ? value : null

  if (raw.type === 'string') {
    const titled = normalizeElicitationOptions(raw.oneOf, true)
    const untitled = titled.length > 0 ? [] : normalizeElicitationOptions(raw.enum, false)
    const options = titled.length > 0 ? titled : untitled
    if (options.length > 0) {
      const def = typeof raw.default === 'string' && options.some(option => option.value === raw.default) ? raw.default : null
      return { name, kind: 'single_select', title, description, required, options, defaultValue: def }
    }
    const format = raw.format === 'email' || raw.format === 'uri' || raw.format === 'date' || raw.format === 'date-time'
      ? raw.format
      : null
    const def = typeof raw.default === 'string' && raw.default.length <= MAX_ELICITATION_VALUE ? raw.default : null
    return {
      name,
      kind: 'text',
      title,
      description,
      required,
      format,
      minLength: finiteInt(raw.minLength),
      maxLength: finiteInt(raw.maxLength),
      defaultValue: def,
    }
  }

  if (raw.type === 'array') {
    const items = typeof raw.items === 'object' && raw.items !== null ? raw.items : null
    if (items === null) return null
    const titled = normalizeElicitationOptions(items.anyOf, true)
    const untitled = titled.length > 0 ? [] : normalizeElicitationOptions(items.enum, false)
    const options = titled.length > 0 ? titled : untitled
    if (options.length === 0) return null
    const allowed = new Set(options.map(option => option.value))
    const defaultValue = Array.isArray(raw.default)
      ? [...new Set(raw.default.filter(item => typeof item === 'string' && allowed.has(item)))]
      : []
    return {
      name,
      kind: 'multi_select',
      title,
      description,
      required,
      options,
      minItems: finiteInt(raw.minItems),
      maxItems: finiteInt(raw.maxItems),
      defaultValue,
    }
  }

  if (raw.type === 'boolean') {
    return {
      name,
      kind: 'boolean',
      title,
      description,
      required,
      defaultValue: typeof raw.default === 'boolean' ? raw.default : null,
    }
  }

  if (raw.type === 'number' || raw.type === 'integer') {
    const def = finiteNum(raw.default)
    return {
      name,
      kind: raw.type,
      title,
      description,
      required,
      minimum: finiteNum(raw.minimum),
      maximum: finiteNum(raw.maximum),
      defaultValue: def !== null && (raw.type === 'number' || Number.isInteger(def)) ? def : null,
    }
  }

  return null
}

/**
 * Validate one URL-mode elicitation address.
 *
 * Only an absolute HTTPS URL on a named host is accepted: the address is shown
 * in full before the user consents to open it, so a scheme downgrade, embedded
 * credentials or a control character must never reach the card. Parsing and
 * re-serializing makes the displayed address the exact one a browser would
 * navigate to. Nothing here fetches, prefetches, opens or relays the address.
 * @param {unknown} raw - `ElicitationUrlMode.url`.
 * @returns {{url: string, host: string, hostname: string, suspicious: boolean} | null} normalized target, or null when unsafe.
 */
export function normalizeElicitationUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ELICITATION_URL) return null
  // C0/C1 controls and bidi overrides cannot change what the card shows: they
  // are rejected rather than allowed to reorder the visible hostname.
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]/u.test(raw)) return null
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.hostname === '') return null
  // Punycode labels are legitimate but can hide a homograph. Keep the address
  // the browser will use and let the page warn instead of decoding it.
  const suspicious = parsed.hostname.split('.').some(label => label.startsWith('xn--'))
  return { url: parsed.href, host: parsed.host, hostname: parsed.hostname, suspicious }
}

/**
 * Normalize an ACP `elicitation/create` form request into bounded view data.
 * @param {unknown} params - raw ACP `elicitation/create` params.
 * @returns {{mode: 'form', message: string, title: string | null, description: string | null, toolCallId: string | null, fields: Array<object>} | {mode: 'url', message: string, title: null, description: null, toolCallId: string | null, elicitationId: string, url: string, host: string, hostname: string, suspicious: boolean, completed: boolean} | null} normalized card, or null when unsupported.
 */
export function normalizeElicitationRequest(params) {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return null
  if (params.mode === 'url') {
    // The ACP schema makes `message`, `elicitationId` and `url` mandatory for
    // URL mode. The id is opaque and must survive unchanged to match the
    // later `elicitation/complete` notification, so it is never truncated.
    // `message` is a required string; an empty one is legal but leaves the
    // host and full address as the card's explanation.
    const message = typeof params.message === 'string'
      ? boundedString(params.message, MAX_ELICITATION_MESSAGE) ?? ''
      : null
    const elicitationId = typeof params.elicitationId === 'string'
      && params.elicitationId !== ''
      && params.elicitationId.length <= MAX_ELICITATION_ID
      && !/[\u0000-\u001f\u007f-\u009f]/u.test(params.elicitationId)
      ? params.elicitationId
      : null
    const target = normalizeElicitationUrl(params.url)
    if (message === null || elicitationId === null || target === null) return null
    return {
      mode: 'url',
      message,
      title: null,
      description: null,
      toolCallId: boundedString(params.toolCallId, MAX_ELICITATION_KEY),
      elicitationId,
      url: target.url,
      host: target.host,
      hostname: target.hostname,
      suspicious: target.suspicious,
      completed: false,
    }
  }
  if (params.mode !== 'form') return null
  const message = boundedString(params.message, MAX_ELICITATION_MESSAGE)
  const schema = typeof params.requestedSchema === 'object' && params.requestedSchema !== null && !Array.isArray(params.requestedSchema)
    ? params.requestedSchema
    : {}
  const title = boundedString(schema.title, MAX_ELICITATION_TITLE)
  const description = boundedString(schema.description, MAX_ELICITATION_DESCRIPTION)
  const toolCallId = boundedString(params.toolCallId, MAX_ELICITATION_KEY)
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter(item => typeof item === 'string') : [])
  const properties = typeof schema.properties === 'object' && schema.properties !== null && !Array.isArray(schema.properties)
    ? schema.properties
    : {}
  const fields = []
  for (const [key, value] of Object.entries(properties)) {
    if (fields.length >= MAX_ELICITATION_FIELDS) break
    const field = normalizeElicitationField(key, value, requiredSet)
    if (field !== null) fields.push(field)
  }
  if (message === null && fields.length === 0) return null
  return {
    mode: 'form',
    message: message ?? title ?? '',
    title,
    description,
    toolCallId,
    fields,
  }
}

/**
 * Validate and sanitize browser-submitted answers against the waiting form schema.
 * @param {{fields: Array<object>}} elicitation - active normalized elicitation.
 * @param {unknown} rawContent - submitted `content` map.
 * @returns {{ok: true, content: Record<string, unknown>} | {ok: false, message: string}} validated payload.
 */
export function validateElicitationContent(elicitation, rawContent) {
  if (rawContent !== undefined && rawContent !== null && (typeof rawContent !== 'object' || Array.isArray(rawContent))) {
    return { ok: false, message: 'The answer payload must be an object.' }
  }
  const source = rawContent ?? {}
  const content = {}
  for (const field of elicitation.fields) {
    const value = Object.prototype.hasOwnProperty.call(source, field.name) ? source[field.name] : undefined
    const absent = value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
    if (field.kind === 'single_select') {
      if (absent) {
        if (field.required) return { ok: false, message: `Please select an option for ${field.title}.` }
        continue
      }
      if (typeof value !== 'string' || !field.options.some(option => option.value === value)) {
        return { ok: false, message: `That option is not valid for ${field.title}.` }
      }
      content[field.name] = value
      continue
    }
    if (field.kind === 'multi_select') {
      if (value === undefined || value === null) {
        if (field.required || (field.minItems !== null && field.minItems > 0)) {
          return { ok: false, message: `Please select at least one option for ${field.title}.` }
        }
        continue
      }
      if (!Array.isArray(value)) return { ok: false, message: `Invalid selection list for ${field.title}.` }
      const allowed = new Set(field.options.map(option => option.value))
      const selected = []
      const seen = new Set()
      for (const item of value) {
        if (typeof item !== 'string' || !allowed.has(item)) {
          return { ok: false, message: `That option is not valid for ${field.title}.` }
        }
        if (!seen.has(item)) {
          seen.add(item)
          selected.push(item)
        }
      }
      if (selected.length === 0 && field.required) {
        return { ok: false, message: `Please select at least one option for ${field.title}.` }
      }
      if (field.minItems !== null && selected.length < field.minItems) {
        return { ok: false, message: `Select at least ${field.minItems} option(s) for ${field.title}.` }
      }
      if (field.maxItems !== null && selected.length > field.maxItems) {
        return { ok: false, message: `Select at most ${field.maxItems} option(s) for ${field.title}.` }
      }
      if (selected.length > 0 || field.required) content[field.name] = selected
      continue
    }
    if (field.kind === 'boolean') {
      if (value === undefined || value === null) {
        if (field.required) return { ok: false, message: `Please choose yes or no for ${field.title}.` }
        continue
      }
      if (typeof value !== 'boolean') return { ok: false, message: `Expected true or false for ${field.title}.` }
      content[field.name] = value
      continue
    }
    if (field.kind === 'number' || field.kind === 'integer') {
      if (value === undefined || value === null || value === '') {
        if (field.required) return { ok: false, message: `Please enter a number for ${field.title}.` }
        continue
      }
      const parsed = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN)
      if (!Number.isFinite(parsed) || (field.kind === 'integer' && !Number.isInteger(parsed))) {
        return { ok: false, message: `Please enter a valid ${field.kind} for ${field.title}.` }
      }
      if (field.minimum !== null && parsed < field.minimum) {
        return { ok: false, message: `${field.title} must be at least ${field.minimum}.` }
      }
      if (field.maximum !== null && parsed > field.maximum) {
        return { ok: false, message: `${field.title} must be at most ${field.maximum}.` }
      }
      content[field.name] = parsed
      continue
    }
    if (field.kind === 'text') {
      if (absent) {
        if (field.required) return { ok: false, message: `Please answer ${field.title}.` }
        continue
      }
      if (typeof value !== 'string') return { ok: false, message: `Expected text for ${field.title}.` }
      if (value.length > MAX_ELICITATION_VALUE) {
        return { ok: false, message: `${field.title} exceeds the maximum length.` }
      }
      if (field.minLength !== null && value.length < field.minLength) {
        return { ok: false, message: `${field.title} must be at least ${field.minLength} characters.` }
      }
      if (field.maxLength !== null && value.length > field.maxLength) {
        return { ok: false, message: `${field.title} must be at most ${field.maxLength} characters.` }
      }
      content[field.name] = value
    }
  }
  return { ok: true, content }
}

/**
 * Decode bytes as UTF-8 only when they really are text.
 * @param {Buffer} bytes - attachment bytes.
 * @returns {string | null} decoded text, or null for binary content.
 */
function decodeText(bytes) {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/**
 * Build the ACP prompt blocks for one user message.
 *
 * Attachments are refused, never silently dropped, when the agent did not
 * advertise the capability their content block requires.
 * @param {string} text - typed message text.
 * @param {Array<{name: string, mimeType: string, data: string}>} attachments - base64 payloads.
 * @param {{image: boolean, audio?: boolean, embeddedContext: boolean}} capabilities - prompt capabilities.
 * @param {number} maxBytes - per-attachment byte cap.
 * @param {number} [maxTotalBytes] - combined raw attachment byte cap for one prompt.
 * @returns {Array<object>} ACP content blocks.
 * @throws {AcpError} with a stable code when the message cannot be delivered faithfully.
 */
export function buildPromptBlocks(text, attachments, capabilities, maxBytes, maxTotalBytes = MAX_TOTAL_ATTACHMENT_BYTES) {
  const blocks = []
  let totalBytes = 0
  // Trimming is an emptiness check, not a rewrite of the user's input.
  if (typeof text === 'string' && text.trim() !== '') blocks.push({ type: 'text', text })
  for (const attachment of attachments) {
    if (typeof attachment !== 'object' || attachment === null) {
      throw new AcpError('attachment-invalid', 'an attachment is not an object')
    }
    const { name, mimeType, data } = attachment
    if (typeof name !== 'string' || name.trim() === '' || typeof mimeType !== 'string' || typeof data !== 'string') {
      throw new AcpError('attachment-invalid', 'attachments need a name, a MIME type, and base64 data')
    }
    const bytes = Buffer.from(data, 'base64')
    if (bytes.byteLength === 0) throw new AcpError('attachment-invalid', `${name} is empty`)
    if (bytes.byteLength > maxBytes) {
      throw new AcpError('attachment-too-large', `${name} exceeds the ${maxBytes}-byte attachment limit`)
    }
    totalBytes += bytes.byteLength
    if (totalBytes > maxTotalBytes) {
      throw new AcpError('attachment-too-large', `attachments exceed the ${maxTotalBytes}-byte total prompt limit`)
    }
    const safeName = name.trim()
    if (mimeType.startsWith('image/')) {
      if (!capabilities.image) {
        throw new AcpError('attachment-image-unsupported', 'the agent did not advertise image prompt support')
      }
      const baseMime = mimeType.split(';', 1)[0].trim().toLowerCase()
      if (!SUPPORTED_IMAGE_MIMES.has(baseMime)) {
        throw new AcpError('attachment-image-type-unsupported', `${safeName} uses unsupported image format "${baseMime}"`)
      }
      // Catch real truncated PNG/JPEG payloads before they can brick a native
      // conversation with persistent HTTP 400 errors, while keeping synthetic
      // fixture payloads that lack binary image signatures untouched.
      if (baseMime === 'image/png' && bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) {
        const iendAt = bytes.indexOf(PNG_IEND, 8)
        if (iendAt < 0 || iendAt + 8 > bytes.length) {
          throw new AcpError('attachment-image-corrupt', `${safeName} appears to be a truncated or corrupted PNG image`)
        }
      } else if ((baseMime === 'image/jpeg' || baseMime === 'image/jpg')
        && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        if (bytes.indexOf(JPEG_EOI, 2) < 0) {
          throw new AcpError('attachment-image-corrupt', `${safeName} appears to be a truncated or corrupted JPEG image`)
        }
      }
      blocks.push({ type: 'image', mimeType, data })
      continue
    }
    if (mimeType.startsWith('audio/')) {
      if (!capabilities.audio) {
        throw new AcpError('attachment-audio-unsupported', 'the agent did not advertise audio prompt support')
      }
      blocks.push({ type: 'audio', mimeType, data })
      continue
    }
    if (!capabilities.embeddedContext) {
      throw new AcpError('attachment-embed-unsupported', 'the agent did not advertise embedded context support')
    }
    const resource = {
      uri: `dsh-attachment://local/${encodeURIComponent(safeName)}`,
      mimeType,
    }
    const binaryMedia = mimeType === 'application/pdf' || mimeType.startsWith('video/')
    const decoded = binaryMedia ? null : decodeText(bytes)
    if (decoded === null) resource.blob = data
    else resource.text = decoded
    blocks.push({ type: 'resource', resource })
  }
  if (blocks.length === 0) throw new AcpError('empty-message', 'the message has neither text nor attachments')
  return blocks
}

/**
 * Accept only a bounded stable key generated by the page.
 *
 * A missing key is the legacy trusted path used by internal callers and
 * fixtures. A key that is present but unusable is refused instead of silently
 * becoming an unkeyed submission, because that would lose idempotency exactly
 * where the caller expected it.
 * @param {unknown} value - request key from the page.
 * @returns {string | null} the usable key, or null when none was supplied.
 */
function normalizeRequestKey(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REQUEST_KEY_LENGTH) return null
  return REQUEST_KEY_PATTERN.test(value) ? value : null
}

/**
 * Digest the exact text and attachment bytes of one submission.
 *
 * The ledger only needs equality, never the prompt itself, so a hash keeps the
 * retained record small even when a message carried large attachments.
 * @param {unknown} text - typed message text.
 * @param {unknown} attachments - raw attachment payloads.
 * @returns {string} hex digest of this submission's content.
 */
function submissionSignature(text, attachments) {
  const hash = createHash('sha256')
  // JSON string framing keeps embedded NULs and lone UTF-16 surrogates from
  // becoming ambiguous separators or the same UTF-8 replacement character.
  const field = value => hash.update(JSON.stringify(typeof value === 'string' ? value : '')).update('\n')
  const list = Array.isArray(attachments) ? attachments : []
  field(text)
  hash.update(`${list.length}\n`)
  for (const attachment of list) {
    if (typeof attachment !== 'object' || attachment === null) {
      hash.update('invalid\n')
      continue
    }
    field(attachment.name)
    field(attachment.mimeType)
    field(attachment.data)
  }
  return hash.digest('hex')
}

// Only an estimate: ACP does not tell us whether the model honors the override.
function compactEstimate(raw, size) {
  if (typeof raw !== 'string') return null
  const match = /^(\d+(?:\.\d+)?)([KM%]?)$/i.exec(raw.trim())
  if (!match || (!match[2] && match[1].includes('.'))) return null
  const unit = match[2].toUpperCase()
  const value = Number(match[1])
  const tokens = Math.round(unit === '%' ? size * value / 100 : value * (unit === 'M' ? 1e6 : unit === 'K' ? 1e3 : 1))
  return tokens > 0 && tokens < size ? tokens : null
}

/**
 * Normalize one ACP `usage_update` payload.
 *
 * `used` and `size` must be finite, non-negative, safe-range numbers; any other
 * payload is ignored rather than guessed. An optional `cost` is retained only
 * when it is `{amount: finite number, currency: non-empty string}`.
 * @param {unknown} update - session update payload.
 * @param {string} updatedAt - ISO instant for this observation.
 * @param {string} [override] - CLI auto-compaction override at launch.
 * @returns {{used: number, size: number, compactEstimate?: number, updatedAt: string, cost?: {amount: number, currency: string}} | null} normalized usage.
 */
export function normalizeUsageUpdate(update, updatedAt, override) {
  if (typeof update !== 'object' || update === null) return null
  const { used, size } = update
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > Number.MAX_SAFE_INTEGER) return null
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0 || size > Number.MAX_SAFE_INTEGER) return null
  const usage = { used, size, updatedAt }
  const estimate = compactEstimate(override, size)
  if (estimate !== null) usage.compactEstimate = estimate
  const cost = update.cost
  if (typeof cost === 'object' && cost !== null && !Array.isArray(cost)) {
    const amount = cost.amount
    const currency = cost.currency
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER
      && typeof currency === 'string' && currency.trim() !== '' && currency.length <= 16) {
      usage.cost = { amount, currency }
    }
  }
  return usage
}

function optionalTokenCount(value) {
  if (value === undefined || value === null) return { ok: true, value: null }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    return { ok: false, value: null }
  }
  return { ok: true, value: Math.trunc(value) }
}

/**
 * Normalize one ACP `session/prompt` response `usage` payload.
 *
 * Accepts the ACP `Usage` shape (`totalTokens`, `inputTokens`, `outputTokens`,
 * optional `thoughtTokens`, `cachedReadTokens`, `cachedWriteTokens`). Handles
 * both inclusive `inputTokens` (OpenAI/Gemini style) and uncached-only
 * `inputTokens` (Anthropic style) when deriving `uncachedInputTokens`.
 * @param {unknown} raw - `result.usage` payload.
 * @returns {{totalTokens: number, inputTokens: number, uncachedInputTokens: number, outputTokens: number, thoughtTokens: number | null, cachedReadTokens: number | null, cachedWriteTokens: number | null} | null} normalized usage.
 */
export function normalizePromptUsage(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { totalTokens, inputTokens, outputTokens } = raw
  if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens < 0 || totalTokens > Number.MAX_SAFE_INTEGER) return null
  if (typeof inputTokens !== 'number' || !Number.isFinite(inputTokens) || inputTokens < 0 || inputTokens > Number.MAX_SAFE_INTEGER) return null
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens < 0 || outputTokens > Number.MAX_SAFE_INTEGER) return null
  const thought = optionalTokenCount(raw.thoughtTokens)
  const cachedRead = optionalTokenCount(raw.cachedReadTokens)
  const cachedWrite = optionalTokenCount(raw.cachedWriteTokens)
  if (!thought.ok || !cachedRead.ok || !cachedWrite.ok) return null
  const total = Math.trunc(totalTokens)
  const input = Math.trunc(inputTokens)
  const output = Math.trunc(outputTokens)
  let uncachedInputTokens = input
  if (cachedRead.value !== null || cachedWrite.value !== null) {
    const cr = cachedRead.value ?? 0
    const cw = cachedWrite.value ?? 0
    const th = thought.value ?? 0
    const exclusive = cr + cw > input
      || input + cr + cw + output === total
      || input + cr + cw + output + th === total
    uncachedInputTokens = exclusive ? input : Math.max(0, input - cr - cw)
  }
  return {
    totalTokens: total,
    inputTokens: input,
    uncachedInputTokens,
    outputTokens: output,
    thoughtTokens: thought.value,
    cachedReadTokens: cachedRead.value,
    cachedWriteTokens: cachedWrite.value,
  }
}

function emptySessionStats() {
  return { turns: 0, toolCalls: 0, durationMs: 0 }
}

function sumNullableTokens(current, incoming) {
  if (incoming === null || incoming === undefined) return current ?? null
  return (current ?? 0) + incoming
}

function hasNonZeroUsage(usage) {
  return usage.totalTokens > 0
    || usage.inputTokens > 0
    || usage.outputTokens > 0
    || (usage.thoughtTokens ?? 0) > 0
    || (usage.cachedReadTokens ?? 0) > 0
    || (usage.cachedWriteTokens ?? 0) > 0
}

function accumulateTokenUsage(current, turnUsage) {
  if (turnUsage === null || turnUsage === undefined) return current
  if (current === null) {
    return {
      totalTokens: turnUsage.totalTokens,
      inputTokens: turnUsage.inputTokens,
      uncachedInputTokens: turnUsage.uncachedInputTokens,
      outputTokens: turnUsage.outputTokens,
      thoughtTokens: turnUsage.thoughtTokens,
      cachedReadTokens: turnUsage.cachedReadTokens,
      cachedWriteTokens: turnUsage.cachedWriteTokens,
      turnsWithUsage: 1,
    }
  }
  return {
    totalTokens: current.totalTokens + turnUsage.totalTokens,
    inputTokens: current.inputTokens + turnUsage.inputTokens,
    uncachedInputTokens: current.uncachedInputTokens + turnUsage.uncachedInputTokens,
    outputTokens: current.outputTokens + turnUsage.outputTokens,
    thoughtTokens: sumNullableTokens(current.thoughtTokens, turnUsage.thoughtTokens),
    cachedReadTokens: sumNullableTokens(current.cachedReadTokens, turnUsage.cachedReadTokens),
    cachedWriteTokens: sumNullableTokens(current.cachedWriteTokens, turnUsage.cachedWriteTokens),
    turnsWithUsage: current.turnsWithUsage + 1,
  }
}

function accumulateSessionStats(current, turn) {
  const base = current ?? emptySessionStats()
  const tools = Array.isArray(turn?.tools) ? turn.tools.length : 0
  const duration = typeof turn?.durationMs === 'number' && Number.isFinite(turn.durationMs) && turn.durationMs >= 0
    ? Math.trunc(turn.durationMs)
    : 0
  return {
    turns: base.turns + 1,
    toolCalls: base.toolCalls + tools,
    durationMs: base.durationMs + duration,
  }
}

/**
 * Live ACP chat state and the protocol calls the routes drive.
 */
const CUSTOM_API_AUTH_FAILURE_CODES = new Set([
  'relay-auth-failed',
  'relay-auth-unsupported',
  'gateway-auth-failed',
  'gateway-auth-unsupported',
  'gateway-model-unavailable',
  'custom-api-gateway-invalid',
  'relay-key-missing',
  'custom-api-profile-missing',
  'custom-api-key-missing',
  'custom-api-url-invalid',
  'custom-api-url-insecure',
])

export class AntigravityChat {
  #shared
  #cancelTimer = null
  #config
  #authNames = new WeakMap()
  #keyAuthenticated = new WeakSet()
  #launchSpec
  #connection = null
  #state
  #agentTurn = null
  /** Logical prompt turn; multiple agent segments share it after a mid-turn steer. */
  #promptGroup = null
  #renameRequest = null
  #protocolPlanTurn = null
  // Only the heads are published. RPC ids and originating turns stay private.
  #pendingCards = { permission: [], elicitation: [] }
  #disposed = false
  #entrySeed = 0
  #listWorkspaces
  #optionRequest = null
  #forkRequest = null
  #optionUpdate = 0
  #pendingCommands = null
  #pendingSessionTitle = null
  #sessionOperation = null
  #replacing = false
  #epoch = 0
  #retiring = new Set()
  #settingsEdit = false
  #retiredConnections = new WeakSet()
  #closableConnections = new WeakSet()
  #history
  #historyTarget = null
  #liveTranscript = null
  #resumedHistory = []
  /** Cumulative stats for the active conversation, including turns trimmed from both display arrays. */
  #conversationStats = { tokenUsage: null, sessionStats: emptySessionStats() }
  #historyOperation = null
  #diagnostics
  #processGate
  #platform
  #quota
  #cli
  #cliUpdate
  #updatedAt = Date.now()
  #stateListeners = new Set()
  #idleTimer = null
  #backgroundTurn = null
  #backgroundTurnTimer = null
  // Bind the private option snapshot to the exact suspended-session marker
  // (idleSession, or the same record retained as lastSession after disconnect).
  // It isn't part of the public view or the stored conversation history.
  #suspendedOptions = new WeakMap()
  #resumeOptionsReview = null
  /** Live compaction entities by agent-owned id, mirroring their transcript rows. */
  #compactions = new Map()
  /** Last observed context usage in the active session and model for drop detection. */
  #usageBaseline = null
  /** A silent `/compact` card waiting for the next turn's usage reading. */
  #pendingManualCompaction = null
  /** Whether a protocol `compaction_update` already accounts for the next drop. */
  #protocolCompactionPendingDrop = false
  /** ACP v1 child sessions announced on the live connection, by child id. */
  #subagents = new Map()
  /** Session-directed messages kept for the runtime panel, oldest first. */
  #sessionMessages = []
  /** Child announcements that arrived before `session/new` named the root. */
  #pendingSubagents = []
  /** Child traffic that arrived before `session/new` named the root. */
  #pendingChildUpdates = []
  /**
   * Accepted prompt request keys for the connection named by `sendFence`.
   * Entries survive an idle close so a keyed retry can still be answered; a
   * new fence (adopt, resume or reconnect) starts a clean ledger.
   */
  #submissions = new Map()

  /**
   * @param {ReturnType<typeof import('./config.js').normalizeConfig>} config - normalized plugin config.
   * @param {() => Array<{path: string, title?: string}>} [listWorkspaces] - registered DSH workspaces.
   * @param {import('./history-store.js').ConversationStore | null} [history] - optional transcript store.
   * @param {import('./diagnostics.js').RuntimeDiagnostics} [diagnostics] - runtime diagnostic collector.
   * @param {import('./quota.js').QuotaService} [quota] - account-quota service (separate from the ACP session).
   * @param {import('./cli-info.js').CliInfoService} [cliInfo] - installed-CLI facts (a `--version` print, never an ACP session).
   * @param {AgentProcessGate} [processGate] - shared process admission; optional for isolated fixtures.
   * @param {import('./cli-update.js').CliUpdateService} [cliUpdate] - optional CLI update checker/installer.
   * @param {string} [platform] - Host platform exposed to the page; defaults to `process.platform`.
   * @param {object | null} [shared] - logical connection factory and revision publisher.
   */
  constructor(config, listWorkspaces = () => [], history = null, diagnostics = null, quota = null, cliInfo = null, processGate = null, cliUpdate = null, platform = process.platform, shared = null, launchSpec = describeLaunch) {
    this.#launchSpec = launchSpec
    this.#shared = shared
    this.#config = config
    this.#platform = platform
    this.#processGate = processGate ?? (config.mode === 'real' ? hostAgentProcessGate() : new AgentProcessGate())
    this.#listWorkspaces = listWorkspaces
    this.#history = history
    this.#diagnostics = diagnostics ?? new RuntimeDiagnostics()
    this.#quota = quota ?? shared?.quota ?? new QuotaService({
      mode: config.mode,
      enabled: config.real.enabled,
      executable: config.real.command,
      env: { ...process.env, ...config.real.env },
      cwd: config.real.workingDirectory ?? config.sessionWorkingDirectory ?? process.cwd(),
    })
    this.#cli = cliInfo ?? shared?.cli ?? new CliInfoService({
      executable: config.mode === 'real' && config.real.enabled ? config.real.command : null,
      env: { ...process.env, ...config.real.env },
      runExclusive: task => this.#runUsageExclusive(task),
    })
    this.#cliUpdate = cliUpdate ?? shared?.cliUpdate ?? new CliUpdateService({
      mode: config.mode,
      enabled: config.real.enabled,
      executable: config.real.command,
      cliInfo: this.#cli,
      getRunningVersion: () => this.#state.agent?.version ?? null,
      runExclusive: task => this.#runUpdateExclusive(task),
    })
    const customApiMeta = getCustomApiSnapshotMeta(config)
    this.#state = {
      rev: 0,
      // Presentation only: a `real` row that cannot launch is shown as
      // `setup` so the sidebar offers recovery, while the launch guard and
      // its error codes keep reading the internal `real` mode.
      mode: displayMode(config),
      ...(customApiMeta !== null ? {
        customApi: {
          id: customApiMeta.id,
          name: customApiMeta.name,
          baseUrl: customApiMeta.baseUrl,
          host: customApiMeta.host,
          model: customApiMeta.model,
          ...(customApiMeta.gateway ? { gateway: true, flashLite: customApiMeta.flashLite ?? customApiMeta.model } : {}),
          legacy: customApiMeta.legacy,
        },
        ...(customApiMeta.legacy ? { anyRouter: true } : {}),
      } : {}),
      phase: 'idle',
      error: null,
      agent: null,
      protocolVersion: null,
      sessionId: null,
      // Opaque fence for the current ACP connection. It is minted when a
      // session is adopted and survives an idle close, so a keyed retry can be
      // checked against the ledger of the connection that accepted it.
      sendFence: null,
      sessionTitle: null,
      idleSession: null,
      lastSession: null,
      resumeOptionsWarning: null,
      directory: null,
      additionalDirectories: [],
      options: [],
      commands: [],
      capabilities: null,
      sessionCapabilities: null,
      agentCapabilities: null,
      permission: null,
      elicitation: null,
      usage: null,
      tokenUsage: null,
      sessionStats: emptySessionStats(),
      cancelRequested: false,
      limits: { maxAttachmentBytes: config.maxAttachmentBytes, maxAttachments: MAX_ATTACHMENTS },
      transcript: [],
      viewingHistory: null,
    }
  }

  /** @returns {object} the current JSON-safe view; callers must not mutate it. */
  getSnapshot() {
    const defaultDirectory = this.#defaultDirectory()
    // Saved entries already have their own storage bounds. Keep them separate
    // from the rolling live transcript so the next turn cannot trim them away.
    const transcript = this.#state.viewingHistory === null && this.#resumedHistory.length > 0
      ? this.#resumedHistory.concat(this.#state.transcript)
      : this.#state.transcript
    const additionalWorkspaceOptions = this.#projects(null)
    const projects = additionalWorkspaceOptions.some(project => project.path === defaultDirectory)
      ? additionalWorkspaceOptions
      : [...additionalWorkspaceOptions, { path: defaultDirectory, name: basename(defaultDirectory) || defaultDirectory }]
    return {
      ...this.#state,
      ...(this.#state.customApi !== undefined ? {
        relayAuth: this.#keyAuthenticated.has(this.#connection) && this.#connection.live
          ? 'accepted'
          : CUSTOM_API_AUTH_FAILURE_CODES.has(this.#state.error?.code)
            ? 'failed'
            : 'configured',
      } : {}),
      // The Host platform the page is currently talking to. The browser hides
      // platform-specific affordances (the POSIX-only native handoff) from it;
      // it is never used as a launch decision by this process.
      platform: this.#platform,
      // The page can refresh before the Host. Only this Host knows whether
      // /send understands a steer with a logical-turn fence.
      steeringSupported: supportsSteering(this.#state.agent),
      transcript,
      defaultDirectory,
      projects,
      additionalWorkspaceOptions,
      // ACP v1 child sessions and the session-directed messages between them.
      // Both are live display facts only: they are never written to stored
      // history and never replayed to the agent.
      subagents: {
        items: [...this.#subagents.values()].map(item => ({ ...item })),
        messages: this.#sessionMessages.map(({ key, ...message }) => message),
      },
    }
  }

  /** Read the plugin-owned ACP child's activity without building a chat snapshot. */
  getProcessActive() {
    return !this.#disposed && this.#childPid() !== null
  }

  /** Whether a disconnected connection on this slot is still behind the exit barrier. */
  isRetiring() {
    return this.#retiring.size > 0
  }

  /** Wait until this slot's retiring connections finish closing and exiting, or time out. */
  awaitRetirement(timeoutMs = this.#config.teardownTimeoutMs) {
    return this.#awaitRetirement(timeoutMs)
  }

  // Background slots do not need transcript copies or workspace enumeration.
  sessionSummary(slot) {
    const s = this.#state
    const saved = s.idleSession ?? (s.phase === 'error' ? s.lastSession : null)
    const sessionId = s.sessionId ?? saved?.sessionId
    if (!sessionId) return null
    const transcript = this.#state.viewingHistory !== null && this.#liveTranscript !== null
      ? this.#liveTranscript
      : s.transcript
    let lastAgentTurn = null
    for (let i = transcript.length - 1; i >= 0; i -= 1) {
      const entry = transcript[i]
      if (entry?.kind === 'agent') {
        lastAgentTurn = {
          id: entry.id,
          at: entry.at,
          originId: typeof entry.originId === 'string' && entry.originId !== '' ? entry.originId : entry.id,
          originAt: typeof entry.originAt === 'number' ? entry.originAt : entry.at,
          streaming: entry.streaming === true,
          stopReason: entry.stopReason ?? null,
        }
        break
      }
    }
    return {
      slot, sessionId, directory: s.directory ?? saved?.directory,
      title: s.sessionTitle ?? saved?.title ?? null, phase: s.phase,
      pendingPermission: s.permission !== null, pendingElicitation: s.elicitation !== null,
      lastAgentTurn,
    }
  }

  /** The profile editor can reload this instance; never save over a live child. */
  async withSettingsEdit(edit) {
    if (this.#replacing || this.#sessionOperation !== null || this.#connection !== null || this.#retiring.size > 0) {
      return failure('settings-session-active', 'End the active session and wait for Antigravity to exit before saving settings.')
    }
    if (this.#disposed || this.#settingsEdit || this.#processGate.held) {
      return failure('busy', 'Another plugin operation is in progress. Try saving again after it finishes.')
    }
    this.#settingsEdit = true
    try {
      const outcome = await edit()
      if (outcome?.ok === true) this.#quota.clear?.()
      return outcome
    } finally {
      this.#settingsEdit = false
    }
  }

  /** Register a one-shot wakeup for the current revision; returns an unsubscribe. */
  watchState(rev, wake) {
    if (this.#disposed || rev !== this.#state.rev) {
      wake()
      return () => {}
    }
    this.#stateListeners.add(wake)
    return () => this.#stateListeners.delete(wake)
  }

  #wakeStateListeners() {
    const listeners = [...this.#stateListeners]
    this.#stateListeners.clear()
    for (const wake of listeners) wake()
  }

  /**
   * Read-only local runtime diagnostics: the page's session facts plus the
   * current ACP child, host-wide `agy` process counts, and the installed CLI.
   *
   * This never starts an ACP session or contacts an agent. The only child it
   * may start is the CLI's own `--version` print, cached per binary
   * modification time (see `cli-info.js`). `supported` is false on a
   * non-Linux host or when `/proc` cannot be read; the numeric fields are then
   * null/zero. Foreign pids are never exposed.
   * @returns {{session: {phase: string, sessionId: string | null, directory: string | null, turn: {active: boolean, startedAt: string | null}, updatedAt: string}, child: object, agy: object, cli: {path: string | null, installedAt: string | null, installedVersion: string | null, runningVersion: string | null}, supported: boolean}} diagnostics.
   */
  getDiagnostics(routerPid = null) {
    let runtime
    try {
      runtime = this.#diagnostics.collect(routerPid ?? this.#childPid())
    } catch {
      runtime = {
        supported: false,
        child: { alive: false, pid: null, uptimeMs: null, rssBytes: null, cpuSeconds: null },
        agy: { processCount: 0, totalRssBytes: 0, foreignCount: 0 },
      }
    }
    const turn = this.#agentTurn
    return {
      session: {
        phase: this.#state.phase,
        sessionId: this.#state.sessionId,
        directory: this.#state.directory,
        turn: {
          active: turn !== null && turn.streaming === true,
          startedAt: turn === null ? null : new Date(turn.at).toISOString(),
        },
        updatedAt: new Date(this.#updatedAt).toISOString(),
      },
      child: runtime.child ?? { alive: false, pid: null, uptimeMs: null, rssBytes: null, cpuSeconds: null },
      agy: runtime.agy ?? { processCount: 0, totalRssBytes: 0, foreignCount: 0 },
      cli: { ...this.#cli.read(), runningVersion: this.#state.agent?.version ?? null },
      cliUpdate: this.#cliUpdate.getStatus(),
      supported: runtime.supported === true,
    }
  }

  /**
   * Read the cached Antigravity CLI update status without spawning or fetching.
   * @returns {{ok: true, value: object}} read-only status envelope.
   */
  getCliUpdate() {
    return { ok: true, value: this.#cliUpdate.getStatus() }
  }

  /**
   * Check whether a newer official Antigravity CLI release is available.
   * @returns {ReturnType<CliUpdateService['check']>} outcome.
   */
  async checkCliUpdate() {
    try {
      return await this.#cliUpdate.check()
    } catch (error) {
      return failure('update-failed', redact(error instanceof Error ? error.message : String(error ?? 'update check failed')))
    }
  }

  /**
   * Download, verify, and atomically install the latest Antigravity CLI release.
   * @returns {ReturnType<CliUpdateService['install']>} outcome.
   */
  async installCliUpdate() {
    try {
      return await this.#cliUpdate.install()
    } catch (error) {
      return failure('update-failed', redact(error instanceof Error ? error.message : String(error ?? 'update install failed')))
    }
  }

  /**
   * Read the account quota through the official CLI usage command.
   *
   * This is a separate short-lived read-only process (`num_turns: 0`); it never
   * resumes or touches the ACP session and may run while a session is active.
   * Results are cached by the service (with in-flight coalescing and a 30s
   * cooldown), and a refresh failure keeps the last good snapshot as `stale: true`.
   * @param {boolean} [refresh] - request a fresh read, subject to the cooldown.
   * @returns {ReturnType<QuotaService['get']>} outcome.
   */
  async getUsage(refresh = false) {
    if (this.#disposed) return failure('disposed', 'This chat instance has been closed.')
    if (refresh === true && this.#settingsEdit) return failure('busy', 'Antigravity settings are being saved.')
    try {
      return await this.#quota.get({
        refresh: refresh === true,
      })
    } catch (error) {
      return failure('usage-failed', redactUsageMessage(error instanceof Error ? error.message : error))
    }
  }

  /**
   * Discard the in-memory cached quota snapshot without starting a CLI query
   * or bypassing the read cooldown.
   * @returns {{ok: true}} acknowledgement.
   */
  clearUsage() {
    this.#quota.clear?.()
    return { ok: true }
  }

  /**
   * Pid of the ACP child currently owned by this plugin, if any.
   * @returns {number | null} the live or one-shot operation child pid.
   */
  #childPid() {
    const connection = this.#connection ?? this.#sessionOperation?.connection ?? null
    const pid = connection?.pid
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null
  }

  get routerPid() { return this.#childPid() }

  get runningAgentVersion() { return this.#state.agent?.version ?? null }

  runReadOnlyExclusive(task) { return this.#runUsageExclusive(task) }

  runUpdateExclusive(task) { return this.#runUpdateExclusive(task) }

  #acquireProcess() {
    if (this.#settingsEdit) throw new AcpError('busy', 'Antigravity settings are being saved.')
    const result = this.#processGate.tryAcquire()
    if (result.release === undefined) throw new AcpError(result.code, result.message)
    return result.release
  }

  /** Read-only CLI processes also use the shared slot, until their exit. */
  async #runUsageExclusive(task) {
    if (this.#disposed) throw new AcpError('disposed', 'This plugin instance has been disposed.')
    if (this.#sessionOperation !== null || this.#connection !== null || this.#retiring.size > 0 || this.#replacing || this.#forkRequest !== null) {
      throw new AcpError('busy', 'End the active Antigravity session before running a separate CLI command.')
    }
    const release = this.#acquireProcess()
    try {
      return await task()
    } finally {
      release()
    }
  }

  /**
   * Run the atomic binary replacement behind the Host exit barrier.
   *
   * An idle `ready` session owned by this instance is suspended cleanly (via
   * {@link #suspendIdleSession}) and awaited until OS exit so the next prompt
   * resumes on the updated binary; active turns, pending prompts, history
   * previews, and foreign `agy` processes still fail closed with `busy`.
   * @param {Function} task - atomic binary swap callback.
   * @returns {Promise<unknown>} task result.
   */
  async #runUpdateExclusive(task) {
    if (this.#disposed) throw new AcpError('disposed', 'This plugin instance has been disposed.')
    const busyMessage = 'End the active Antigravity session before running a separate CLI command.'
    if (
      this.#sessionOperation !== null
      || this.#replacing
      || this.#forkRequest !== null
      || this.#settingsEdit
      || this.#agentTurn !== null
      || this.#optionRequest !== null
      || this.#state.permission !== null
      || this.#state.elicitation !== null
      || this.#historyViewActive()
    ) {
      throw new AcpError('busy', busyMessage)
    }
    if (this.#connection !== null) {
      if (!this.#canIdleDisconnect() || !this.#suspendIdleSession()) {
        throw new AcpError('busy', busyMessage)
      }
    }
    if (this.#retiring.size > 0) {
      const retired = await this.#awaitRetirement(this.#config.teardownTimeoutMs)
      if (this.#disposed) throw new AcpError('disposed', 'This plugin instance has been disposed.')
      if (!retired) throw new AcpError('busy', busyMessage)
      if (
        this.#connection !== null
        || this.#sessionOperation !== null
        || this.#replacing
        || this.#forkRequest !== null
        || this.#settingsEdit
        || this.#historyViewActive()
      ) {
        throw new AcpError('busy', busyMessage)
      }
    }
    const release = this.#acquireProcess()
    try {
      return await task()
    } finally {
      release()
    }
  }

  #defaultDirectory() {
    return (this.#config.mode === 'real' ? this.#config.real.workingDirectory : null) ?? this.#config.sessionWorkingDirectory ?? process.cwd()
  }

  #projects(defaultDirectory, { defaultFirst = false } = {}) {
    const projects = new Map()
    const add = (path, title) => {
      if (typeof path !== 'string' || !isAbsolute(path)) return
      projects.set(path, { path, name: title || basename(path) || path })
    }
    const addDefault = () => {
      if (typeof defaultDirectory === 'string' && !projects.has(defaultDirectory)) {
        projects.set(defaultDirectory, { path: defaultDirectory, name: basename(defaultDirectory) || defaultDirectory })
      }
    }
    if (defaultFirst) addDefault()
    for (const { path, title } of this.#listWorkspaces()) add(path, title)
    if (!defaultFirst) addDefault()
    return [...projects.values()]
  }

  #resolveDirectory(selection, fallback) {
    const path = selection === undefined ? fallback : selection
    if (typeof path !== 'string' || !this.#projects(fallback).some(project => project.path === path)) {
      throw new AcpError('project-invalid', 'Choose a registered DSH workspace or the configured default.')
    }
    try {
      const canonical = realpathSync(path)
      if ((path !== fallback && canonical !== path) || !statSync(canonical).isDirectory()) throw new Error('Invalid directory')
      return canonical
    } catch {
      throw new AcpError('project-unavailable', 'The selected project directory is not available.')
    }
  }

  #resolveAdditionalDirectories(selection, primary, fallback, { reported = false } = {}) {
    if (selection === undefined) return []
    if (!Array.isArray(selection) || selection.length > MAX_ADDITIONAL_DIRECTORIES) {
      throw new AcpError('additional-directories-invalid', 'Select at most eight distinct registered workspaces.')
    }
    const allowed = new Set(this.#listWorkspaces().map(workspace => workspace.path))
    const seen = new Set([primary])
    return selection.map(value => {
      let path = value
      if (reported && typeof path === 'string' && path.includes('%') && !allowed.has(path)) {
        try { path = decodeURIComponent(path) } catch {}
      }
      if (typeof path !== 'string' || !allowed.has(path)) {
        throw new AcpError('additional-directories-invalid', 'An additional workspace is not registered.')
      }
      const canonical = this.#resolveDirectory(path, fallback)
      if (seen.has(canonical)) throw new AcpError('additional-directories-invalid', 'Additional workspaces must be distinct from each other and the primary workspace.')
      seen.add(canonical)
      return canonical
    })
  }

  /**
   * Resolve a project selector for a history request.
   *
   * Unlike {@link #resolveDirectory} this does not require the directory to
   * exist: a stored transcript stays listable after its workspace disappears.
   * It still accepts only a registered DSH workspace (or the configured
   * default), so the page cannot enumerate arbitrary host paths.
   * @param {unknown} selection - requested project path.
   * @returns {string} canonical project path.
   * @throws {AcpError} when the selector is not a registered project.
   */
  #resolveHistoryProject(selection) {
    const fallback = this.#defaultDirectory()
    const path = selection === undefined || selection === null ? fallback : selection
    if (typeof path !== 'string' || path.trim() === '' || path.length > 4096) {
      throw new AcpError('project-invalid', 'Choose a registered DSH workspace or the configured default.')
    }
    const projects = this.#projects(fallback)
    if (projects.some(project => project.path === path)) return path
    try {
      const canonical = realpathSync(path)
      if (projects.some(project => project.path === canonical)) return canonical
    } catch {
      // A vanished directory may still have stored transcripts; membership is
      // checked against the configured path set above.
    }
    throw new AcpError('project-invalid', 'Choose a registered DSH workspace or the configured default.')
  }

  /**
   * Claim the single session-operation slot.
   *
   * `connect`, `session/list` and `session/resume` each spawn a child process.
   * The claim is taken synchronously, before the first `await`, so a second
   * request in the same tick cannot start a competing child. A live session
   * also owns this slot: history browsing and resuming must not run beside it.
   * @param {'connect' | 'sessions' | 'resume'} kind - operation kind.
   * @param {'already-connected' | 'busy'} liveCode - stable code for a live session.
   * @returns {{op: object} | {error: {ok: false, error: {code: string, message: string}}}} claim result.
   */
  #beginOperation(kind, liveCode) {
    if (this.#disposed) return { error: failure('disposed', 'this plugin instance has been disposed') }
    if (this.#settingsEdit) return { error: failure('busy', 'Antigravity settings are being saved.') }
    if (this.#replacing || this.#sessionOperation !== null) {
      return { error: failure('busy', 'another session operation is still running') }
    }
    if (this.#connection !== null || (this.#state.phase !== 'idle' && this.#state.phase !== 'error')) {
      return { error: failure(liveCode, 'end the current session before starting another operation') }
    }
    let resolveDone = () => {}
    const done = new Promise(resolve => { resolveDone = resolve })
    const op = {
      kind,
      epoch: this.#epoch,
      cancelled: false,
      connection: null,
      targetSessionId: null,
      pendingCommands: null,
      pendingOptions: null,
      pendingSubagents: [],
      pendingChildUpdates: [],
      done,
      resolveDone,
    }
    this.#sessionOperation = op
    return { op }
  }

  /**
   * Release the session-operation slot if this operation still owns it.
   * @param {object} op - claimed operation.
   * @returns {void}
   */
  #endOperation(op) {
    if (this.#sessionOperation === op) this.#sessionOperation = null
    op.resolveDone()
  }

  /**
   * Abort any in-flight connect/list/resume and close its one-shot child.
   *
   * The operation object stays in the slot until its own `finally` runs, so a
   * new operation cannot race the child that is still shutting down.
   * @returns {void}
   */
  #cancelSessionOperation() {
    const op = this.#sessionOperation
    if (op === null) return
    op.cancelled = true
    op.connection?.close()
  }

  /**
   * Register one closed child in the reap barrier.
   *
   * The barrier is the single source of truth for "may a new child start yet".
   * It deliberately ignores `close()`'s signal delivery: only the observed
   * process `exit` event removes the entry. Antigravity 1.5.x shares session
   * state across `agy acp` processes, so a new process must not overlap an old
   * one that merely received SIGTERM. A connection is registered once, even if
   * disconnect and an operation's finally both close it.
   * @param {AcpConnection | null} connection - child that is shutting down.
   * @returns {void}
   */
  #retire(connection) {
    if (connection === null || this.#retiredConnections.has(connection)) return
    this.#retiredConnections.add(connection)
    const exit = connection.whenExited()
    const pending = exit.then(() => { this.#retiring.delete(pending) })
    this.#retiring.add(pending)
  }

  /**
   * Stop one live child through the shared graceful retire path.
   *
   * The barrier entry is registered synchronously, before any request, so the
   * public `disconnect()` stays synchronous and no new child may start until
   * this one's real `exit` is observed. When the agent advertised
   * `session/close` and a session id is known, the request gets one short
   * deadline and the transport is closed in every case — replied, refused,
   * `-32002` (already closed), timed out or the process left on its own. That
   * keeps the best-effort close invisible to callers: the only observable
   * change is that the child exits a moment later, still behind the barrier.
   * @param {AcpConnection | null} connection - live child to stop.
   * @param {string | null} sessionId - session the live view had adopted.
   * @returns {void}
   */
  #retireGracefully(connection, sessionId, turnActive = false) {
    if (connection === null) return
    this.#retire(connection)
    // On a shared router, notify cancel immediately while this virtual still
    // owns the session id so a slow or unsupported session/close cannot leave
    // an abandoned turn burning quota in the background.
    if (this.#shared && turnActive && sessionId !== null) {
      try { connection.notify('session/cancel', { sessionId }) } catch {}
    }
    if (sessionId === null || !this.#closableConnections.has(connection)) {
      connection.close()
      return
    }
    void (async () => {
      try {
        await connection.request('session/close', { sessionId }, { timeoutMs: SESSION_CLOSE_TIMEOUT_MS })
      } catch {
        // Best effort only: an unsupported, already-closed, refused or timed-out
        // close ends the same way, with the transport stopped below.
      } finally {
        connection.close()
      }
    })()
  }

  /**
   * Wait for every retired child to exit, without ever releasing the barrier
   * early. If the wait times out the caller must fail closed; the entries stay
   * in the barrier and block every later launch until their real exit events.
   * @param {number} timeoutMs - maximum time a caller is willing to wait.
   * @returns {Promise<boolean>} true only when no retired child remains.
   */
  async #awaitRetirement(timeoutMs) {
    if (this.#retiring.size === 0) return true
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000
    const deadline = Date.now() + budget
    while (this.#retiring.size > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      let timer = null
      const timedOut = new Promise(resolve => {
        timer = setTimeout(() => resolve(false), remaining)
      })
      const settled = await Promise.race([
        Promise.all([...this.#retiring]).then(() => true),
        timedOut,
      ])
      if (timer !== null) clearTimeout(timer)
      if (settled !== true && this.#retiring.size > 0) return false
    }
    return true
  }

  /**
   * Whether an operation may still publish its result.
   * @param {object} op - claimed operation.
   * @returns {boolean} true after no disconnect, dispose or newer operation.
   */
  #operationCurrent(op) {
    return !this.#disposed && !op.cancelled && op.epoch === this.#epoch && this.#sessionOperation === op
  }

  /**
   * Whether a connect attempt still owns the live connection slot.
   * @param {object} op - claimed operation.
   * @param {AcpConnection} connection - connection the attempt started.
   * @returns {boolean} true while the attempt may adopt that connection.
   */
  #connectCurrent(op, connection) {
    return this.#operationCurrent(op) && this.#connection === connection
  }

  /**
   * Create the connection callbacks for one child process.
   *
   * A connection is either the live conversation (whose callbacks update the
   * page) or a one-shot operation (which may only collect announcements for the
   * session it is about to resume). The same connection object cannot be both,
   * so a stale child can never write into the live view or answer for it.
   * @param {{command: string, args: string[], cwd: string, env: Record<string, string>}} launch - launch description.
   * @param {object} op - owning operation.
   * @returns {AcpConnection} started-but-not-yet-spawned connection.
   */
  #createConnection(launch, op) {
    let connection = null
    const override = this.#config.mode === 'real' ? launch.env.AGY_CLI_AUTO_COMPACT_OVERRIDE : undefined
    const options = {
      command: launch.command,
      args: this.#shared && launch.kind === 'offline' && !launch.args.includes('--close') ? [...launch.args, '--close'] : launch.args,
      cwd: launch.cwd,
      env: this.#shared && launch.kind === 'offline' ? { ...launch.env, DSH_OFFLINE_ROUTER_ROOT: this.#defaultDirectory() } : launch.env,
      onNotification: (method, params) => {
        if (this.#connection === connection) this.#onNotification(method, params, override)
        else this.#onCandidateNotification(connection, method, params)
      },
      onRequest: (id, method, params) => {
        if (this.#connection === connection) return this.#onAgentRequest(id, method, params)
        return this.#onCandidateRequest(connection, id, method)
      },
      onExit: (exit) => {
        if (this.#connection === connection) this.#onExit(exit)
      },
    }
    connection = this.#shared
      ? this.#shared.router.create({ ...options, acquire: () => this.#acquireProcess() })
      : new AcpConnection(options)
    op.connection = connection
    return connection
  }

  async #startConnection(connection, release = this.#shared ? null : this.#acquireProcess()) {
    // start() assigns the child before returning its promise. Attach the lease
    // before awaiting spawn. whenExited also resolves if no child could start.
    const started = connection.start()
    if (release) void connection.whenExited().then(release)
    await started
  }

  /**
   * Run the ACP setup handshake and read the capabilities this client honors.
   * @param {AcpConnection} connection - fresh child connection.
   * @returns {Promise<{protocolVersion: number, agentInfo: object | null, promptCapabilities: {image: boolean, audio: boolean, embeddedContext: boolean}, sessionCapabilities: {list: boolean, resume: boolean, fork: boolean, additionalDirectories: boolean, load: boolean, close: boolean}, agentCapabilities: {autoReview: boolean}}>} negotiated facts.
   * @throws {AcpError} when the agent does not negotiate ACP v1.
   */
  async #initialize(connection) {
    const gateway = this.#state.customApi?.gateway === true
    const initialized = await connection.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        // Gateway is opt-in on both sides: the process flag enables it,
        // and the client must request it before agy advertises the method.
        ...(gateway ? { auth: { _meta: { gateway: true } } } : {}),
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        // ACP v1 `PlanCapabilities`: `{}` advertises support for both
        // `plan_update` and `plan_removed`. Without it the agent must fall back
        // to the older unnamed `plan` checklist, which is still accepted.
        plan: {},
        // ACP v1 `ElicitationCapabilities`: form mode lets the agent ask
        // structured single/multi-select questions rendered as native cards;
        // url mode only renders a consent card that is never auto-opened.
        elicitation: { form: {}, url: {} },
        // ACP v1 `ClientSessionCapabilities`: `{}` advertises the complete
        // contract for live `notice` updates and ID-addressed compaction
        // updates, both of which this client fully renders below. Neither is
        // session history: notices and compactions stay in the live view and
        // are never handed to the optional DSH-side store.
        session: { notices: {}, compaction: {} },
        // ACP v1 `SubagentCapabilities`: `{}` advertises that this client
        // understands announced child sessions, their work-state snapshots,
        // session-directed messages, and the restricted-session allowlist.
        subagents: {},
      },
      clientInfo: { ...CLIENT_INFO },
    }, { timeoutMs: SETUP_TIMEOUT_MS })
    if (typeof initialized !== 'object' || initialized === null || typeof initialized.protocolVersion !== 'number') {
      throw new AcpError('initialize-invalid', 'the agent returned no protocol version')
    }
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      throw new AcpError('initialize-invalid', 'the agent did not negotiate ACP v1')
    }
    const prompt = initialized.agentCapabilities?.promptCapabilities
    const sessions = initialized.agentCapabilities?.sessionCapabilities
    const antigravityMeta = initialized.agentCapabilities?._meta?.antigravity
    const advertised = value => typeof value === 'object' ? value !== null : value === true
    this.#authNames.set(connection, authMethodNames(initialized.authMethods))
    if (this.#state.customApi !== undefined) {
      // Do not let a cached Google sign-in satisfy session setup. Only the
      // method ID crosses ACP; the CLI reads the key from its environment.
      const methodId = gateway ? 'gateway' : 'gemini-api-key'
      if (!Array.isArray(initialized.authMethods) || !initialized.authMethods.some(item => item?.id === methodId)) {
        if (gateway) throw new AcpError('gateway-auth-unsupported', 'The CLI did not advertise gateway authentication.')
        throw new AcpError('relay-auth-unsupported', 'The CLI did not advertise Gemini API key authentication.')
      }
      const reply = await connection.request('authenticate', { methodId }, { timeoutMs: SETUP_TIMEOUT_MS })
        .catch(() => null)
      if (!reply || typeof reply !== 'object' || Array.isArray(reply) || Object.keys(reply).some(key => key !== '_meta')) {
        if (gateway) throw new AcpError('gateway-auth-failed', 'Gateway authentication failed. Session setup stopped.')
        throw new AcpError('relay-auth-failed', 'Gemini API key authentication failed. Session setup stopped.')
      }
      this.#keyAuthenticated.add(connection)
    }
    return {
      protocolVersion: initialized.protocolVersion,
      agentInfo: normalizeAgentInfo(initialized.agentInfo),
      promptCapabilities: {
        image: prompt?.image === true,
        audio: prompt?.audio === true,
        embeddedContext: prompt?.embeddedContext === true,
      },
      sessionCapabilities: {
        list: advertised(sessions?.list),
        resume: advertised(sessions?.resume),
        fork: advertised(sessions?.fork),
        additionalDirectories: advertised(sessions?.additionalDirectories),
        load: advertised(sessions?.load) || initialized.loadSession === true || initialized.agentCapabilities?.loadSession === true,
        // `session/set_title` is capability-gated per ACP Session Titles.
        title: advertised(sessions?.title),
        // `session/close` releases the agent-side session before the process
        // exits. It is only ever sent when the agent advertised it.
        close: advertised(sessions?.close),
      },
      agentCapabilities: {
        autoReview: typeof antigravityMeta === 'object' && antigravityMeta !== null && antigravityMeta.autoReview === true,
      },
    }
  }

  /**
   * Fold an operation failure into the browser contract.
   *
   * A JSON-RPC error without a more specific code is reported as the
   * operation's own failure code, so the page localizes "could not read the
   * sessions" rather than "agent-error". Transport and timeout codes keep their
   * own stable meaning; the child's stderr tail is appended for diagnosis.
   * @param {unknown} error - thrown failure.
   * @param {AcpConnection} connection - child that failed.
   * @param {'sessions-failed' | 'resume-failed'} fallback - code for an agent error.
   * @returns {{ok: false, error: {code: string, message: string}}} failure.
   */
  #operationFailure(error, connection, fallback) {
    const auth = this.#authFailure(error, connection)
    if (auth !== null) return auth
    if (fallback === 'resume-failed' && isSessionNotFoundError(error)) {
      return failure('session-not-found', 'The agent no longer knows that session.')
    }
    const detail = error instanceof AcpError ? error.message : String(error)
    const stderr = connection.stderrTail.trim()
    if (isBinaryReplacedError(detail, stderr)) {
      return failure('router-binary-replaced', stderr === '' ? detail : `${detail} — ${stderr.slice(-400)}`)
    }
    const code = error instanceof AcpError && error.code === 'timeout' && fallback === 'resume-failed'
      ? 'session-setup-timeout'
      : error instanceof AcpError && error.code !== 'agent-error' && error.code !== 'connection-closed'
        ? error.code
        : fallback
    return failure(code, stderr === '' ? detail : `${detail} — ${stderr.slice(-400)}`)
  }

  #authFailure(error, connection) {
    if (this.#state.customApi !== undefined && error instanceof AcpError) {
      if (['gateway-auth-unsupported', 'gateway-auth-failed', 'gateway-model-unavailable'].includes(error.code)) return failure(error.code, error.message)
      if (error.code === 'relay-auth-unsupported' || error.code === 'relay-auth-failed') return failure(error.code, error.message)
      if (error.code === 'agent-error' && error.cause?.code === -32000) {
        this.#keyAuthenticated.delete(connection)
        if (this.#state.customApi.gateway) return failure('gateway-auth-failed', 'Gateway authentication required.')
        return failure('relay-auth-failed', 'Gemini API key authentication required.')
      }
    }
    if (!(error instanceof AcpError) || error.code !== 'agent-error' || error.cause?.code !== -32000) return null
    // Do not forward the error payload or stderr: either can contain sensitive
    // information about how the agent attempted to authenticate.
    const authMethods = this.#authNames.get(connection) ?? []
    return { ok: false, error: { code: 'auth-required', message: 'Authentication required', authMethods } }
  }

  /**
   * Collect a bounded, scoped inventory of sessions for one canonical project.
   *
   * `session/list` is asked with the canonical `cwd`; every returned row is
   * filtered again by canonical path in `readSessionListPage`, so an agent bug
   * (or a foreign session) cannot widen the result. Pagination stops after
   * `MAX_LIST_PAGES` pages or `MAX_LISTED_SESSIONS` rows, whichever comes first.
   * @param {AcpConnection} connection - initialized child connection.
   * @param {string} target - canonical project directory.
   * @param {object} op - owning operation.
   * @returns {Promise<Array<{id: string, title: string, updatedAt: string | null}>>} bounded sessions.
   * @throws {AcpError} when the operation was cancelled or the result is malformed.
   */
  async #collectSessionList(connection, target, op) {
    const sessions = []
    const ids = new Set()
    const cursors = new Set()
    let cursor = null
    for (let page = 0; page < MAX_LIST_PAGES && sessions.length < MAX_LISTED_SESSIONS; page++) {
      const params = cursor === null ? { cwd: target } : { cwd: target, cursor }
      const result = await connection.request('session/list', params, { timeoutMs: SETUP_TIMEOUT_MS })
      if (!this.#operationCurrent(op)) throw new AcpError('not-connected', 'the session operation was cancelled')
      const normalized = readSessionListPage(result, target)
      if (normalized === null) throw new AcpError('sessions-invalid', 'the agent returned an invalid session list')
      for (const session of normalized.sessions) {
        if (sessions.length >= MAX_LISTED_SESSIONS) break
        if (ids.has(session.id)) continue
        ids.add(session.id)
        if (session.additionalDirectories === undefined) sessions.push(session)
        else {
          let roots = null
          try { roots = this.#resolveAdditionalDirectories(session.additionalDirectories, target, this.#defaultDirectory(), { reported: true }) } catch {}
          sessions.push({ ...session, additionalDirectories: roots })
        }
      }
      const next = normalized.nextCursor
      if (next === null) break
      if (cursors.has(next)) break
      cursors.add(next)
      cursor = next
    }
    return sessions
  }

  /**
   * Collect a command announcement for the session a resume is about to adopt.
   * Updates for any other session are ignored, so a foreign id cannot replace
   * the menu of the session the user chose.
   * @param {AcpConnection} connection - candidate child connection.
   * @param {string} method - notification method.
   * @param {unknown} params - notification parameters.
   * @returns {void}
   */
  #onCandidateNotification(connection, method, params) {
    const op = this.#sessionOperation
    if (op === null || op.connection !== connection || op.kind !== 'resume') return
    if (op.targetSessionId === null || method !== 'session/update') return
    if (typeof params !== 'object' || params === null) return
    const update = params.update
    if (typeof update !== 'object' || update === null) return
    // A resume replays nothing, so child announcements and child traffic that
    // arrive before its response are current. Hold them for adoption; a
    // nested announcement names a child already collected as its parent.
    if (update.sessionUpdate === 'subagent_update') {
      const parentId = params.sessionId
      if (parentId === op.targetSessionId || op.pendingSubagents.some(item => item.parentSessionId === parentId)) {
        op.pendingSubagents.push({ parentSessionId: parentId, update })
        if (op.pendingSubagents.length > MAX_SUBAGENT_SESSIONS * 2) op.pendingSubagents.shift()
      }
      return
    }
    if (params.sessionId !== op.targetSessionId) {
      if (typeof params.sessionId === 'string' && op.pendingChildUpdates.length < MAX_SUBAGENT_SESSIONS * 8) {
        op.pendingChildUpdates.push({ sessionId: params.sessionId, update })
      }
      return
    }
    if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      op.pendingCommands = normalizeCommands(update.availableCommands)
      return
    }
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      op.pendingOptions = update.configOptions
      return
    }
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') {
      // A resume replay may carry the current title before the page adopts the
      // session. Keep only the bounded metadata; no history is replayed.
      op.pendingTitle = boundedString(update.title, MAX_SESSION_TITLE)
    }
  }

  /**
   * Answer an agent request that reached a one-shot child.
   *
   * One-shot children never run a turn, so they must not be able to ask the
   * page for permission or take over a tool. A permission request is cancelled;
   * everything else is refused.
   * @param {AcpConnection} connection - candidate child connection.
   * @param {number | string} id - JSON-RPC request id.
   * @param {string} method - requested method.
   * @returns {unknown} DEFERRED after the one-shot connection answered itself.
   */
  #onCandidateRequest(connection, id, method) {
    if (method === 'session/request_permission') {
      connection.respond(id, { outcome: { outcome: 'cancelled' } })
      return DEFERRED
    }
    if (method === 'elicitation/create') {
      connection.respond(id, { action: 'cancel' })
      return DEFERRED
    }
    connection.respondError(id, -32601, `method not supported by this client: ${method}`)
    return DEFERRED
  }

  /**
   * Publish the view of a session that `session/resume` reopened.
   *
   * Resume restores context on the agent side, without asking it to replay
   * messages. If the user continued from history, keep that local preview
   * above the new live turns.
   * @param {AcpConnection} connection - resumed child connection.
   * @param {string} directory - canonical project directory.
   * @param {string} sessionId - session id that was verified and resumed.
   * @param {{agentInfo: object | null, protocolVersion: number, promptCapabilities: {image: boolean, audio: boolean, embeddedContext: boolean}}} initialized - negotiated facts.
   * @param {ReturnType<typeof sessionOptions>} options - normalized options from the resumed session.
   * @param {Array<{name: string, description: string, hint: string | null}> | null} pendingCommands - announcements collected for this id.
   * @param {Array<{parentSessionId: string, update: object}>} [pendingSubagents] - child announcements collected before adoption.
   * @param {Array<{sessionId: string, update: object}>} [pendingChildUpdates] - child traffic collected before adoption.
   * @returns {void}
   */
  #adoptResumedSession(connection, directory, sessionId, initialized, options, pendingCommands, pendingSubagents = [], pendingChildUpdates = []) {
    this.#connection = connection
    this.#optionRequest = null
    this.#forkRequest = null
    this.#renameRequest = null
    this.#pendingCommands = null
    this.#pendingSessionTitle = null
    this.#agentTurn = null
    this.#promptGroup = null
    this.#state.transcript = []
    this.#compactions.clear()
    this.#resetCompactionTracking()
    this.#clearSubagents()
    this.#state.directory = directory
    this.#state.error = null
    this.#state.permission = null
    this.#state.elicitation = null
    this.#state.sessionId = sessionId
    this.#state.idleSession = null
    this.#state.lastSession = null
    this.#state.capabilities = initialized.promptCapabilities
    this.#state.sessionCapabilities = { ...initialized.sessionCapabilities }
    this.#state.agentCapabilities = { ...initialized.agentCapabilities }
    if (initialized.sessionCapabilities.close === true) this.#closableConnections.add(connection)
    this.#state.agent = initialized.agentInfo
    this.#state.protocolVersion = initialized.protocolVersion
    this.#state.options = options
    this.#state.commands = Array.isArray(pendingCommands) ? pendingCommands : []
    this.#state.cancelRequested = false
    // A resume replays nothing, so every announcement collected before its
    // response is current. Apply them now that the root id is known.
    this.#pendingSubagents = Array.isArray(pendingSubagents) ? pendingSubagents.slice() : []
    this.#adoptPendingSubagents()
    this.#adoptPendingChildUpdates(pendingChildUpdates)
    this.#openSendFence()
    this.#setPhase('ready')
  }

  /**
   * Validate a target directory before tearing down an active session so a bad
   * path fails without disturbing the live conversation.
   * @param {unknown} directory - requested workspace or configured default.
   * @returns {{ok: true} | {ok: false, error: {code: string, message: string}}} outcome.
   */
  #describeLaunch() {
    return this.#launchSpec(
      this.#config,
      typeof this.#shared?.multiSession === 'function' ? { multiSession: this.#shared.multiSession() } : undefined,
    )
  }

  #checkReplaceDirectory(directory) {
    try {
      const checkLaunch = this.#describeLaunch()
      this.#resolveDirectory(directory, checkLaunch.cwd)
      return { ok: true }
    } catch (error) {
      return failure(error.code ?? 'config-invalid', error instanceof Error ? error.message : 'invalid config')
    }
  }

  /**
   * Stop any live conversation or in-flight session operation before a
   * replacement connect/resume starts, keeping the exit barrier intact.
   * @param {unknown} directory - requested workspace or configured default.
   * @returns {Promise<{ok: true} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async #prepareReplace(directory) {
    if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
    if (this.#replacing) return failure('busy', 'another session operation is still running')
    const checked = this.#checkReplaceDirectory(directory)
    if (checked.ok !== true) return checked
    if (this.#connection === null && this.#sessionOperation === null
      && (this.#state.phase === 'idle' || this.#state.phase === 'error')) {
      return { ok: true }
    }
    const activeOp = this.#sessionOperation
    this.#disconnectSession()
    if (activeOp !== null) {
      const budget = Number.isFinite(this.#config.teardownTimeoutMs) && this.#config.teardownTimeoutMs > 0
        ? this.#config.teardownTimeoutMs
        : 5000
      this.#replacing = true
      try {
        let timer = null
        const settled = await Promise.race([
          activeOp.done.then(() => true),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), budget) }),
        ])
        if (timer !== null) clearTimeout(timer)
        if (settled !== true || this.#sessionOperation !== null) {
          return failure('busy', 'another session operation is still running')
        }
      } finally {
        this.#replacing = false
      }
      if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
    }
    return { ok: true }
  }

  /**
   * Start the configured agent and create the ACP session.
   * @param {unknown} [directory] - registered DSH workspace or configured default.
   * @param {{replace?: boolean}} [options] - optional replace behavior when already live.
   * @returns {Promise<{ok: true} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async connect(directory, { replace = false, additionalDirectories } = {}) {
    if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
    if (this.#replacing) return failure('busy', 'another session operation is still running')
    if (this.#historyViewActive()) return failure('busy', 'close the history view before starting a session')
    const requestedDirectory = replace === true && (directory === undefined || directory === null || directory === '') && this.#state.directory !== null
      ? this.#state.directory
      : directory
    let roots = []
    if (additionalDirectories !== undefined) {
      try {
        const fallback = this.#defaultDirectory()
        roots = this.#resolveAdditionalDirectories(additionalDirectories, this.#resolveDirectory(requestedDirectory, fallback), fallback)
      } catch (error) {
        return failure(error.code ?? 'additional-directories-invalid', error.message)
      }
    }
    if (replace === true) {
      const prepared = await this.#prepareReplace(requestedDirectory)
      if (prepared.ok !== true) return prepared
      if (this.#historyViewActive()) return failure('busy', 'close the history view before starting a session')
    }
    const begun = this.#beginOperation('connect', 'already-connected')
    if (begun.error !== undefined) return begun.error
    const op = begun.op
    let connection = null
    try {
      let launch
      try {
        launch = this.#describeLaunch()
        launch.cwd = this.#resolveDirectory(requestedDirectory, launch.cwd)
      } catch (error) {
        return this.#failPhase(error.code ?? 'config-invalid', error.message)
      }
      const retired = await this.#awaitRetirement(this.#config.teardownTimeoutMs)
      if (!this.#operationCurrent(op)) return failure('not-connected', 'the conversation has ended')
      if (!retired) return failure('busy', 'the previous agent process has not exited yet; try again once it is gone')
      // A history view may have opened while the retirement wait yielded.
      if (this.#historyViewActive()) return failure('busy', 'close the history view before starting a session')
      let release
      try {
        release = this.#shared ? null : this.#acquireProcess()
      } catch (error) {
        return failure(error.code, error.message)
      }
      try {
        connection = this.#createConnection(launch, op)
      } catch (error) {
        release?.()
        throw error
      }
      this.#historyTarget = null
      this.#state.usage = null
      this.#state.tokenUsage = null
      this.#state.sessionStats = emptySessionStats()
      this.#state.idleSession = null
      this.#state.lastSession = null
      this.#resumedHistory = []
      this.#conversationStats = { tokenUsage: null, sessionStats: emptySessionStats() }
      this.#state.transcript = []
      this.#compactions.clear()
      this.#resetCompactionTracking()
      this.#clearSubagents()
      this.#state.directory = launch.cwd
      this.#state.options = []
      this.#state.commands = []
      this.#pendingCommands = null
      this.#pendingSessionTitle = null
      this.#state.error = null
      this.#state.sessionId = null
      this.#state.sessionTitle = null
      this.#state.capabilities = null
      this.#state.sessionCapabilities = null
      this.#state.agentCapabilities = null
      this.#state.agent = null
      this.#state.protocolVersion = null
      this.#state.cancelRequested = false
      this.#connection = connection
      try {
        const started = this.#startConnection(connection, release)
        this.#setPhase('connecting')
        await started
        if (this.#historyViewActive()) throw new AcpError('busy', 'close the history view before starting a session')
        const initialized = await this.#initialize(connection)
        if (!this.#connectCurrent(op, connection)) return failure('not-connected', 'the conversation has ended')
        if (this.#historyViewActive()) throw new AcpError('busy', 'close the history view before starting a session')
        this.#state.capabilities = initialized.promptCapabilities
        this.#state.sessionCapabilities = { ...initialized.sessionCapabilities }
        this.#state.agentCapabilities = { ...initialized.agentCapabilities }
        if (initialized.sessionCapabilities.close === true) this.#closableConnections.add(connection)
        this.#state.protocolVersion = initialized.protocolVersion
        this.#state.agent = initialized.agentInfo
        if (roots.length > 0 && !initialized.sessionCapabilities.additionalDirectories) {
          throw new AcpError('additional-directories-unsupported', 'The agent does not advertise additional workspace roots.')
        }
        const created = await connection.request('session/new', {
          cwd: launch.cwd, mcpServers: [], ...(roots.length === 0 ? {} : { additionalDirectories: roots }),
        }, { timeoutMs: SESSION_SETUP_TIMEOUT_MS })
        if (typeof created !== 'object' || created === null || typeof created.sessionId !== 'string' || created.sessionId === '') {
          throw new AcpError('session-invalid', 'the agent returned no session id')
        }
        if (!this.#connectCurrent(op, connection)) return failure('not-connected', 'the conversation has ended')
        if (this.#historyViewActive()) throw new AcpError('busy', 'close the history view before starting a session')
        this.#state.sessionId = created.sessionId
        this.#state.additionalDirectories = roots
        this.#state.options = sessionOptions(created.configOptions)
        const withDefaultModel = await this.#applyDefaultCustomApiModel(connection, created.sessionId, this.#state.options)
        if (!this.#connectCurrent(op, connection)) return failure('not-connected', 'the conversation has ended')
        if (this.#historyViewActive()) throw new AcpError('busy', 'close the history view before starting a session')
        if (withDefaultModel !== null) this.#state.options = withDefaultModel
        const configured = await this.#applyDefaultMode(connection, created.sessionId, this.#state.options)
        if (!this.#connectCurrent(op, connection)) return failure('not-connected', 'the conversation has ended')
        if (this.#historyViewActive()) throw new AcpError('busy', 'close the history view before starting a session')
        if (configured !== null) this.#state.options = configured
        // A command announcement may have arrived while `session/new` was still
        // in flight (the response and the notification can share one stdout
        // chunk). Adopt it now that the session id is known; it belongs to this
        // session only. The same holds for a title update.
        const pending = this.#pendingCommands
        this.#pendingCommands = null
        const pendingTitle = this.#pendingSessionTitle
        this.#pendingSessionTitle = null
        this.#state.commands = pending !== null && pending.sessionId === created.sessionId ? pending.commands : []
        this.#historyTarget = { project: launch.cwd, nativeSessionId: created.sessionId, nativeTitle: null, additionalDirectories: roots }
        if (pendingTitle !== null && pendingTitle.sessionId === created.sessionId) {
          this.#setSessionTitle(pendingTitle.title)
        }
        this.#adoptPendingSubagents()
        this.#adoptPendingChildUpdates(this.#pendingChildUpdates)
        this.#pendingChildUpdates = []
        this.#openSendFence()
        this.#setPhase('ready')
        this.#warnIfModelCatalogEmpty()
        return { ok: true }
      } catch (error) {
        if (!this.#connectCurrent(op, connection)) return failure('not-connected', 'the conversation has ended')
        const auth = this.#authFailure(error, connection)
        const detail = error instanceof AcpError ? error.message : String(error)
        const stderr = connection.stderrTail.trim()
        this.#cancelCards('session-reset')
        this.#connection = null
        this.#state.directory = null
        this.#state.additionalDirectories = []
        this.#state.options = []
        this.#state.commands = []
        this.#pendingCommands = null
        this.#pendingSessionTitle = null
        this.#clearSubagents()
        this.#state.sessionId = null
        this.#state.sessionTitle = null
        this.#state.capabilities = null
        this.#state.sessionCapabilities = null
        this.#state.agentCapabilities = null
        this.#state.agent = null
        if (auth !== null) return this.#failPhase(auth.error.code, auth.error.message, auth.error.authMethods)
        const code = isBinaryReplacedError(detail, stderr)
          ? 'router-binary-replaced'
          : error instanceof AcpError && error.code === 'timeout' && detail.startsWith('session/new ')
            ? 'session-setup-timeout'
            : error instanceof AcpError ? error.code : 'connect-failed'
        return this.#failPhase(code, stderr === '' ? detail : `${detail} — ${stderr.slice(-400)}`)
      }
    } finally {
      if (this.#connection !== connection && connection !== null) {
        connection.close()
        this.#retire(connection)
      }
      this.#endOperation(op)
    }
  }

  /**
   * List native ACP sessions for one registered project.
   *
   * This starts a one-shot child, completes only `initialize`, then reads a
   * bounded `session/list` inventory. It never calls `session/new`, `load` or
   * `session/prompt`, so a listing cannot create or modify an agent session.
   * The child is always closed before the answer leaves this method.
   * @param {unknown} directory - registered DSH workspace or the configured default.
   * @returns {Promise<{ok: true, value: {sessions: Array<{id: string, title: string, updatedAt: string | null}>, canResume: boolean}} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async listSessions(directory) {
    if (this.#historyViewActive()) return failure('busy', 'close the history view before listing sessions')
    const begun = this.#beginOperation('sessions', 'busy')
    if (begun.error !== undefined) return begun.error
    const op = begun.op
    let connection = null
    try {
      let launch
      try {
        launch = this.#describeLaunch()
        launch.cwd = this.#resolveDirectory(directory, launch.cwd)
      } catch (error) {
        return failure(error.code ?? 'config-invalid', error.message)
      }
      const retired = await this.#awaitRetirement(this.#config.teardownTimeoutMs)
      if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
      if (!retired) return failure('busy', 'the previous agent process has not exited yet; try again once it is gone')
      if (this.#historyViewActive()) return failure('busy', 'close the history view before listing sessions')
      connection = this.#createConnection(launch, op)
      try {
        await this.#startConnection(connection)
        if (this.#historyViewActive()) return failure('busy', 'close the history view before listing sessions')
        const initialized = await this.#initialize(connection)
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        if (this.#historyViewActive()) return failure('busy', 'close the history view before listing sessions')
        if (!initialized.sessionCapabilities.list) {
          return failure('list-unsupported', 'The agent does not advertise ACP session/list.')
        }
        const sessions = await this.#collectSessionList(connection, launch.cwd, op)
        if (this.#historyViewActive()) return failure('busy', 'close the history view before listing sessions')
        return {
          ok: true,
          value: { sessions, canResume: initialized.sessionCapabilities.list && initialized.sessionCapabilities.resume },
        }
      } catch (error) {
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        return this.#operationFailure(error, connection, 'sessions-failed')
      }
    } finally {
      if (this.#connection !== connection && connection !== null) {
        connection.close()
        this.#retire(connection)
      }
      this.#endOperation(op)
    }
  }

  /**
   * Continue one listed native ACP session.
   *
   * The supplied id is never trusted on its own: this call performs a fresh,
   * bounded `session/list` for the same canonical project and only resumes an
   * id that inventory contains. `session/resume` is used because it restores
   * the agent's context without replaying history; `session/load` is never
   * called. A failure closes the one-shot child and leaves the page without a
   * session, so a rejected resume can never fall through to `session/new`.
   * @param {unknown} directory - registered DSH workspace or the configured default.
   * @param {unknown} sessionId - id selected from the listed sessions.
   * @param {unknown} [historyId] - explicitly continue the currently viewed record instead.
   * @param {{replace?: boolean}} [options] - optional replace behavior when already live.
   * @returns {Promise<{ok: true} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async resumeSession(directory, sessionId, historyId, { replace = false, additionalDirectories } = {}) {
    if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
    if (this.#replacing) return failure('busy', 'another session operation is still running')
    const viewed = this.#state.viewingHistory
    if (historyId !== undefined) {
      if (viewed === null || viewed.id !== historyId) {
        return failure('history-not-found', 'Open that stored conversation before continuing it.')
      }
      directory = viewed.project
      sessionId = viewed.nativeSessionId
    }
    const blockedByHistory = () => this.#historyOperation !== null
      || (historyId === undefined ? this.#state.viewingHistory !== null : this.#state.viewingHistory !== viewed)
    if (blockedByHistory()) return failure('busy', 'close the history view before continuing a session')
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 512 || sessionId.trim() === '' || /[\u0000-\u001f\u007f]/u.test(sessionId)) {
      return failure('session-invalid', 'Choose a session from the session history.')
    }
    if (replace === true) {
      const prepared = await this.#prepareReplace(directory)
      if (prepared.ok !== true) return prepared
      if (blockedByHistory()) return failure('busy', 'close the history view before continuing a session')
    }
    const begun = this.#beginOperation('resume', 'busy')
    if (begun.error !== undefined) return begun.error
    const op = begun.op
    this.#historyTarget = null
    this.#state.usage = null
    this.#resetCompactionTracking()
    this.#state.tokenUsage = null
    this.#state.sessionStats = emptySessionStats()
    let connection = null
    try {
      let launch
      try {
        launch = this.#describeLaunch()
        launch.cwd = this.#resolveDirectory(directory, launch.cwd)
      } catch (error) {
        return failure(error.code ?? 'config-invalid', error instanceof Error ? error.message : 'invalid config')
      }
      const retired = await this.#awaitRetirement(this.#config.teardownTimeoutMs)
      if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
      if (!retired) return failure('busy', 'the previous agent process has not exited yet; try again once it is gone')
      if (blockedByHistory()) return failure('busy', 'close the history view before continuing a session')
      connection = this.#createConnection(launch, op)
      try {
        await this.#startConnection(connection)
        if (blockedByHistory()) throw new AcpError('busy', 'close the history view before continuing a session')
        const initialized = await this.#initialize(connection)
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        if (blockedByHistory()) throw new AcpError('busy', 'close the history view before continuing a session')
        if (!initialized.sessionCapabilities.resume) {
          return failure('resume-unsupported', 'The agent does not advertise ACP session/resume.')
        }
        if (!initialized.sessionCapabilities.list) {
          return failure('list-unsupported', 'The agent cannot list sessions, so this id cannot be verified.')
        }
        const listed = await this.#collectSessionList(connection, launch.cwd, op)
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        if (blockedByHistory()) throw new AcpError('busy', 'close the history view before continuing a session')
        const resumed = listed.find(session => session.id === sessionId)
        if (resumed === undefined) {
          if (viewed === null && this.#state.idleSession?.sessionId === sessionId) {
            this.#state.idleSession = null
            this.#bump()
          }
          if (viewed === null && this.#state.lastSession?.sessionId === sessionId) {
            this.#state.lastSession = null
            this.#bump()
          }
          return failure('session-not-found', 'That session is not listed for this project.')
        }
        const idle = this.#state.idleSession
        const last = this.#state.lastSession
        const resumingIdle = viewed === null && idle?.directory === launch.cwd && idle?.sessionId === sessionId
        const resumingLast = viewed === null && !resumingIdle && last?.directory === launch.cwd && last?.sessionId === sessionId
        const suspended = resumingIdle
          ? idle
          : (resumingLast && this.#suspendedOptions.has(last) ? last : null)
        const savedRoots = suspended !== null
          ? suspended.additionalDirectories
          : resumingLast && resumed.additionalDirectories === undefined
            ? last.additionalDirectories
            : viewed?.additionalDirectories
        const selection = additionalDirectories === undefined ? savedRoots : additionalDirectories
        const roots = this.#resolveAdditionalDirectories(selection, launch.cwd, this.#defaultDirectory())
        const reportedRoots = resumed.additionalDirectories
        if (reportedRoots === null || (reportedRoots !== undefined && JSON.stringify(reportedRoots) !== JSON.stringify(roots))) {
          return failure('additional-directories-changed', 'Confirm the listed additional workspace roots before resuming.')
        }
        if (roots.length > 0 && (!initialized.sessionCapabilities.additionalDirectories
          || (savedRoots === undefined && reportedRoots === undefined))) {
          return failure('additional-directories-unsupported', 'The agent did not confirm support for these additional workspace roots.')
        }
        op.targetSessionId = sessionId
        const result = await connection.request('session/resume', {
          sessionId,
          cwd: launch.cwd,
          mcpServers: [],
          ...(roots.length === 0 ? {} : { additionalDirectories: roots }),
        }, { timeoutMs: SESSION_SETUP_TIMEOUT_MS })
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        if (blockedByHistory()) throw new AcpError('busy', 'close the history view before continuing a session')
        if (typeof result !== 'object' || result === null) {
          throw new AcpError('resume-invalid', 'the agent returned an invalid session resume result')
        }
        if (result.sessionId !== undefined && result.sessionId !== null && result.sessionId !== sessionId) {
          throw new AcpError('session-mismatch', 'the agent resumed a different session id')
        }
        const pendingOptions = op.pendingOptions
        const options = sessionOptions(Array.isArray(result.configOptions) ? result.configOptions : pendingOptions)
        const rawWanted = suspended === null ? [] : this.#suspendedOptions.get(suspended) ?? []
        const wanted = this.#state.customApi?.gateway ? rawWanted.filter(item => item.kind !== 'model') : rawWanted
        const restored = suspended !== null ? await this.#restoreIdleOptions(op, connection, sessionId, options, wanted) : null
        const afterRestorePending = restored ? restored.pendingOptions : pendingOptions
        const baseOptions = op.pendingOptions !== afterRestorePending
          ? sessionOptions(op.pendingOptions)
          : (restored?.options ?? options)
        const gatewayModel = this.#state.customApi?.gateway
          ? await this.#applyDefaultCustomApiModel(connection, sessionId, baseOptions)
          : null
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        if (blockedByHistory()) throw new AcpError('busy', 'close the history view before continuing a session')
        if (!connection.live) throw new AcpError('connection-closed', connection.exitReason ?? 'the ACP process is not running')
        const afterModel = gatewayModel ?? baseOptions
        const beforeModePending = op.pendingOptions
        const configured = suspended !== null ? afterModel : await this.#applyDefaultMode(connection, sessionId, afterModel)
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        if (blockedByHistory()) throw new AcpError('busy', 'close the history view before continuing a session')
        if (!connection.live) throw new AcpError('connection-closed', connection.exitReason ?? 'the ACP process is not running')
        const resumedOptions = op.pendingOptions !== beforeModePending
          ? sessionOptions(op.pendingOptions) : (configured ?? afterModel)
        // A saved disconnect notice describes an earlier connection, not the
        // resumed session. Keep it in the archive, but not in the live view.
        const priorTranscript = viewed !== null
          ? this.#state.transcript
          : (this.#resumedHistory.length > 0 ? this.#resumedHistory.concat(this.#state.transcript) : this.#state.transcript)
        const keepResumedHistory = viewed !== null || resumingIdle || resumingLast
        const resumedHistoryStats = keepResumedHistory
          ? (viewed !== null ? this.#summarizeHistoryStats(priorTranscript) : { ...this.#conversationStats })
          : { tokenUsage: null, sessionStats: emptySessionStats() }
        const nextResumedHistory = keepResumedHistory
          ? priorTranscript.filter(entry => entry.kind !== 'notice' || entry.text !== 'disconnected')
          : []
        trimTranscript(nextResumedHistory, {
          maxEntries: MAX_RESUMED_HISTORY_ENTRIES,
          maxChars: MAX_RESUMED_HISTORY_CHARS,
          weight: serializedEntryWeight,
          keepOne: false,
        })
        this.#resumedHistory = nextResumedHistory
        this.#conversationStats = resumedHistoryStats
        this.#state.tokenUsage = resumedHistoryStats.tokenUsage
        this.#state.sessionStats = resumedHistoryStats.sessionStats
        if (viewed !== null) this.closeHistory()
        this.#resumeOptionsReview = wanted.length > 0 ? { wanted, signature: null } : null
        this.#adoptResumedSession(connection, launch.cwd, sessionId, initialized, resumedOptions, op.pendingCommands, op.pendingSubagents, op.pendingChildUpdates)
        this.#state.additionalDirectories = roots
        const listedTitle = typeof resumed?.title === 'string' && resumed.title !== '' ? resumed.title : null
        this.#state.sessionTitle = op.pendingTitle ?? listedTitle
        this.#historyTarget = {
          project: launch.cwd,
          nativeSessionId: sessionId,
          nativeTitle: this.#state.sessionTitle,
          additionalDirectories: roots,
        }
        this.#warnIfModelCatalogEmpty()
        return { ok: true }
      } catch (error) {
        if (!this.#operationCurrent(op)) return failure('not-connected', 'the session operation was cancelled')
        return this.#operationFailure(error, connection, 'resume-failed')
      }
    } finally {
      if (this.#connection !== connection && connection !== null) {
        connection.close()
        this.#retire(connection)
      }
      this.#endOperation(op)
    }
  }

  /**
   * Warn when Antigravity CLI answered `session/new` or `session/resume` with
   * an empty model catalog (upstream network timeout or 5-minute degraded cache
   * that never pushes `config_option_update` after recovery).
   */
  #warnIfModelCatalogEmpty() {
    if (this.#state.agent?.name !== 'Antigravity ACP Server') return
    if (this.#state.options.some(option => option.kind === 'model')) return
    this.#appendNotice('error', 'model-catalog-empty')
  }

  /** Restore confirmed selections on the candidate, before making it sendable. */
  async #restoreIdleOptions(op, connection, sessionId, options, wanted) {
    const wantedModel = wanted.find(item => item.kind === 'model') ?? null
    for (const { kind, id, currentValue: value } of wanted) {
      if (!this.#operationCurrent(op) || !connection.live) break
      // Thinking levels are model-family-specific: only restore thought_level
      // when the intended model is actually active on the resumed session.
      if (kind === 'thought_level' && wantedModel !== null) {
        const activeModel = options.find(item => item.kind === 'model')
        if (!activeModel || activeModel.id !== wantedModel.id || activeModel.currentValue !== wantedModel.currentValue) {
          continue
        }
      }
      const option = options.find(item => item.id === id && item.kind === kind)
      if (!option || option.currentValue === value || !option.choices.some(choice => choice.value === value)) continue
      const before = op.pendingOptions
      let result
      try {
        result = await connection.request('session/set_config_option', { sessionId, configId: id, value }, { timeoutMs: SETUP_TIMEOUT_MS })
      } catch {
        // Keep the agent's last reported state; never assume the write won.
      }
      if (op.pendingOptions !== before) options = sessionOptions(op.pendingOptions)
      else if (Array.isArray(result?.configOptions)) options = sessionOptions(result.configOptions)
    }
    return { options, pendingOptions: op.pendingOptions }
  }

  /** Refresh the warning and invalidate acknowledgment if effective settings change. */
  #updateResumeOptionsWarning() {
    const review = this.#resumeOptionsReview
    if (review === null) {
      this.#state.resumeOptionsWarning = null
      return
    }
    const reported = kind => this.#state.options.find(item => item.kind === kind)
    let modelChanged = false
    const changes = review.wanted.flatMap(({ kind, id, currentValue, label }) => {
      if (kind === 'thought_level' && modelChanged) return []
      const option = reported(kind)
      if (option?.id === id && option.currentValue === currentValue) return []
      if (kind === 'model') modelChanged = true
      const current = option?.choices.find(choice => choice.value === option.currentValue)?.name ?? option?.currentValue ?? null
      return [{ kind, previous: label, current }]
    })
    if (changes.length === 0) {
      this.#resumeOptionsReview = null
      this.#state.resumeOptionsWarning = null
      return
    }
    const signature = JSON.stringify([
      ...['model', 'thought_level', 'mode'].map(kind => [reported(kind)?.id, reported(kind)?.currentValue]), changes,
    ])
    if (signature !== review.signature) {
      review.signature = signature
      this.#state.resumeOptionsWarning = { id: randomUUID(), changes }
    }
  }

  /**
   * Apply the active third-party API profile's optional default model before
   * publishing a new session.
   *
   * Matches only against models advertised by the agent for this session
   * (exact choice value or unique case-insensitive value/name match). An
   * unoffered model or a refused switch leaves the agent's own default intact.
   * @param {AcpConnection} connection - initialized child connection.
   * @param {string} sessionId - the session that was just created.
   * @param {ReturnType<typeof sessionOptions>} options - options advertised for this session.
   * @returns {Promise<ReturnType<typeof sessionOptions> | null>} agent-confirmed options, if returned.
   */
  async #applyDefaultCustomApiModel(connection, sessionId, options) {
    const wanted = getActiveCustomApiDefaultModel(this.#config)
    if (wanted === null) return null
    const option = options.find(item => item.kind === 'model')
    // A gateway's fallback catalog may point to an unrelated billable model.
    // Unlike the legacy optional preference, require confirmation of the ID.
    if (this.#state.customApi?.gateway) {
      const unavailable = new AcpError('gateway-model-unavailable', 'The gateway did not confirm the requested model.')
      if (!option?.choices.some(choice => choice.value === wanted)) throw unavailable
      if (option.currentValue === wanted) return null
      const result = await connection.request('session/set_config_option', { sessionId, configId: option.id, value: wanted }, { timeoutMs: SETUP_TIMEOUT_MS })
        .catch(error => { throw error?.cause?.code === -32000 ? error : unavailable })
      const confirmed = sessionOptions(result?.configOptions)
      if (!confirmed.some(item => item.kind === 'model' && item.currentValue === wanted)) throw unavailable
      return confirmed
    }
    if (option === undefined) return null
    const lower = wanted.toLowerCase()
    const match = option.choices.find(choice => choice.value === wanted)
      ?? (() => {
        const valueMatches = option.choices.filter(choice => choice.value.toLowerCase() === lower)
        if (valueMatches.length === 1) return valueMatches[0]
        const exactNameMatches = option.choices.filter(choice => choice.name === wanted)
        if (exactNameMatches.length === 1) return exactNameMatches[0]
        const nameMatches = option.choices.filter(choice => choice.name.toLowerCase() === lower)
        return nameMatches.length === 1 ? nameMatches[0] : null
      })()
    if (match === null || option.currentValue === match.value) return null
    try {
      const result = await connection.request('session/set_config_option', { sessionId, configId: option.id, value: match.value }, { timeoutMs: SETUP_TIMEOUT_MS })
      if (Array.isArray(result?.configOptions)) return sessionOptions(result.configOptions)
    } catch {
      // The agent keeps its own default model; the picker still offers switching.
    }
    return null
  }

  /**
   * Apply the configured `defaultMode` before publishing a new or resumed session.
   *
   * The value is only ever one the agent just advertised for this session's
   * `mode` select; an unoffered value, a missing selector or a refused switch
   * leaves the session on the agent's own mode. The caller still owns the
   * operation checks and publishes only if the connection is current.
   * @param {AcpConnection} connection - initialized child connection.
   * @param {string} sessionId - the session that was just created or resumed.
   * @param {ReturnType<typeof sessionOptions>} options - options advertised for this session.
   * @returns {Promise<ReturnType<typeof sessionOptions> | null>} agent-confirmed options, if returned.
   */
  async #applyDefaultMode(connection, sessionId, options) {
    const wanted = this.#config.defaultMode
    if (wanted === null) return null
    const option = options.find(item => item.kind === 'mode')
    if (option === undefined || option.currentValue === wanted) return null
    if (!option.choices.some(choice => choice.value === wanted)) return null
    try {
      const result = await connection.request('session/set_config_option', { sessionId, configId: option.id, value: wanted }, { timeoutMs: SETUP_TIMEOUT_MS })
      if (Array.isArray(result?.configOptions)) return sessionOptions(result.configOptions)
    } catch {
      // The agent keeps its own mode; the picker still offers the switch.
    }
    return null
  }

  #replaceLiveOptions(configOptions) {
    const model = options => options.find(item => item.kind === 'model')?.currentValue
    const next = sessionOptions(configOptions)
    if (model(next) !== model(this.#state.options)) {
      this.#state.usage = null
      this.#resetCompactionTracking()
    }
    this.#state.options = next
  }

  /** Change an advertised native ACP option without sending a chat prompt. */
  async setOption(configId, value) {
    if (this.#historyViewActive()) return failure('busy', 'close the history view before changing a session option')
    const connection = this.#connection
    const sessionId = this.#state.sessionId
    if (this.#state.phase === 'working' || this.#optionRequest !== null || this.#forkRequest !== null || this.#renameRequest !== null || this.#state.permission !== null || this.#state.elicitation !== null) return failure('busy', 'The session is busy.')
    if (this.#state.phase !== 'ready' || !connection || !sessionId) return failure('not-connected', 'Start a conversation first.')
    const option = this.#state.options.find(option => option.id === configId)
    if (!option?.choices.some(choice => choice.value === value)) return failure('option-invalid', 'The agent did not offer that option.')
    if (option.currentValue === value) return { ok: true }
    const request = { connection, sessionId }
    const revision = this.#optionUpdate
    this.#optionRequest = request
    this.#clearIdleTimer()
    try {
      const result = await connection.request('session/set_config_option', { sessionId, configId, value }, { timeoutMs: SETUP_TIMEOUT_MS })
      if (this.#optionRequest !== request) return failure('not-connected', 'The conversation has ended.')
      if (!Array.isArray(result?.configOptions)) return failure('option-failed', 'The agent did not return session options.')
      if (revision === this.#optionUpdate) {
        this.#replaceLiveOptions(result.configOptions)
        this.#bump()
      }
      if (!this.#state.options.some(item => item.id === configId && item.currentValue === value)) {
        return failure('option-failed', 'The agent did not confirm that value.')
      }
      return { ok: true }
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        return failure('session-unavailable', 'This session is no longer available. Please reconnect.')
      }
      return failure('option-failed', 'The agent could not change the session option.')
    } finally {
      if (this.#optionRequest === request) this.#optionRequest = null
      if (this.#state.phase === 'ready') this.#armIdleTimer()
    }
  }

  /**
   * Stop the agent process and keep the finished view on screen.
   * @returns {{ok: true} | {ok: false, error: {code: string, message: string}}} outcome.
   */
  disconnect() {
    if (this.#historyViewActive()) return failure('busy', 'close the history view before disconnecting')
    return this.#disconnectSession()
  }

  /**
   * Stop the active agent process and clear live session bindings without
   * disturbing an open read-only history preview.
   *
   * The child is handed to {@link #retireGracefully} with the session id the
   * live view had adopted, so explicit disconnect, a replacing connect/resume,
   * a handoff and the idle shutdown all share one best-effort `session/close`
   * path. The barrier entry is registered before this returns; the request
   * itself never delays the synchronous answer or a later fail-closed launch.
   * @returns {{ok: true}} outcome.
   */
  #disconnectSession() {
    this.#clearIdleTimer()
    this.#settleBackgroundTurn({ persist: true, bump: false })
    this.#epoch += 1
    // An in-flight connect/resume child is reclaimed directly, before the
    // graceful path below. That covers the pre-`ready` window in which
    // `session/new` or `session/resume` has succeeded but `#applyDefaultMode` is
    // still running: such a child is stopped with SIGTERM instead of
    // `session/close`. That is the deliberate conservative degradation of the
    // best-effort close, and it stays fail-closed because the barrier still
    // waits for the real `exit` event.
    this.#cancelSessionOperation()
    this.#optionRequest = null
    this.#forkRequest = null
    this.#state.options = []
    this.#state.commands = []
    this.#pendingCommands = null
    this.#pendingSessionTitle = null
    const wasActive = this.#state.phase !== 'idle' || this.#state.sessionId !== null
    const closing = this.#connection
    const closingSession = this.#state.sessionId
    const closingTurn = this.#agentTurn !== null
    const closingRecord = resumableSessionOf(this.#state)
    const previousSession = this.#state.idleSession ?? this.#state.lastSession
    this.#state.directory = null
    this.#state.additionalDirectories = []
    this.#cancelCards('disconnected')
    this.#connection = null
    this.#retireGracefully(closing, closingSession, closingTurn)
    this.#abortPrompts('cancelled')
    this.#renameRequest = null
    this.#state.sessionId = null
    this.#state.sessionTitle = null
    this.#state.idleSession = null
    this.#state.lastSession = closingRecord ?? previousSession
    this.#state.capabilities = null
    this.#state.sessionCapabilities = null
    this.#state.agentCapabilities = null
    this.#state.agent = null
    this.#state.cancelRequested = false
    this.#state.usage = null
    this.#resetCompactionTracking()
    this.#state.tokenUsage = null
    this.#state.sessionStats = emptySessionStats()
    // No agent update can arrive after this point, so an open compaction must
    // not stay in progress forever; the row becomes a terminal client-side
    // cancellation without inventing an agent report.
    this.#closeOpenCompactions('disconnected')
    this.#clearSubagents()
    if (wasActive) this.#appendNotice('info', 'disconnected')
    this.#historyTarget = null
    this.#setPhase('idle')
    return { ok: true }
  }

  /**
   * Stop the ACP child, wait until the operating system has observed its real
   * exit, and return the exact native command that continues the conversation.
   *
   * The command is data only: this method never spawns it and never writes it
   * to a file. Waiting behind the same reap barrier as connect/resume keeps a
   * second agy from overlapping the child that is still shutting down. The
   * session id is captured before the live state is cleared so `/sessions` plus
   * `/resume` can restore the conversation later.
   * @returns {Promise<{ok: true, value: {command: string, cwd: string, sessionId: string, project: string}} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  /**
   * Build the non-sensitive custom API / Gateway notice attached to a handoff
   * reply when the plugin launches ACP with custom environment overrides.
   * @returns {{name: string, gateway: boolean, legacy: boolean} | null} safe notice metadata.
   */
  #handoffCustomApiNotice() {
    const customApi = this.#state.customApi
    if (customApi === undefined) return null
    return {
      name: typeof customApi.name === 'string' ? customApi.name : '',
      gateway: customApi.gateway === true,
      legacy: customApi.legacy === true,
    }
  }

  /**
   * Whether terminal handoff should include `--no-server`.
   *
   * Live handoffs rely exclusively on the active connection's reported
   * `agentInfo`; offline handoffs (suspended or saved history) may consult the
   * in-memory CLI version cache without spawning `agy --version`.
   * @param {object | null} agent - active ACP agentInfo, or null for offline handoffs.
   * @returns {boolean} true when Antigravity CLI 1.6.0+ is known.
   */
  #handoffNoServer(agent) {
    if (agent !== null && agent !== undefined) return supportsNoServerHandoff(agent)
    const cachedVersion = typeof this.#cli?.peekVersion === 'function' ? this.#cli.peekVersion() : null
    if (typeof cachedVersion !== 'string' || cachedVersion === '') return false
    return supportsNoServerHandoff({ name: 'Antigravity ACP Server', version: cachedVersion })
  }

  /**
   * Build the validated handoff payload for one conversation without starting
   * or stopping any process.
   * @param {{cwd: unknown, sessionId: unknown, additionalDirectories?: unknown, agent?: object | null, historyId?: string | null}} target - handoff target facts.
   * @returns {{ok: true, value: object} | {ok: false, error: {code: string, message: string}}} validated payload or failure.
   */
  #buildHandoffPayload({ cwd, sessionId, additionalDirectories = [], agent = null, historyId = null }) {
    const executable = this.#config.real.command
    if (!isSafeHandoffPath(executable, this.#platform)) {
      return failure('real-command-missing', 'handoff needs real.command configured to an absolute executable')
    }
    if (!isHandoffSessionId(sessionId)) return failure('session-invalid', 'the session id cannot be handed off safely')
    const roots = Array.isArray(additionalDirectories)
      ? additionalDirectories.filter(dir => typeof dir === 'string' && dir !== '' && dir !== cwd)
      : []
    const command = buildHandoffCommand({
      executable,
      cwd,
      sessionId,
      additionalDirectories: roots,
      platform: this.#platform,
      noServer: this.#handoffNoServer(agent),
    })
    if (command === null) return failure('handoff-unavailable', 'the native handoff command could not be built')
    const customApiNotice = this.#handoffCustomApiNotice()
    return {
      ok: true,
      value: {
        command,
        cwd,
        sessionId,
        project: cwd,
        shell: handoffShellFor(this.#platform),
        ...(roots.length > 0 ? { additionalDirectories: roots } : {}),
        ...(typeof historyId === 'string' && historyId !== '' ? { historyId } : {}),
        ...(customApiNotice !== null ? { customApiNotice } : {}),
      },
    }
  }

  /**
   * Generate a native-terminal handoff command for the current idle live
   * session, the current idle-suspended session, or a stored conversation.
   *
   * For a live session, this stops the ACP child, waits until the operating
   * system has observed its real exit, and checks process occupancy before
   * returning the command. For a suspended or stored conversation, it never
   * starts `agy` and never mutates active session state, while still requiring
   * that no ACP child or external `agy` process is running.
   * @param {{source?: 'live' | 'suspended' | 'history', historyId?: string}} [input] - optional offline target.
   * @returns {Promise<{ok: true, value: object} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async handoff(input = {}) {
    if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
    const source = input?.source === 'suspended'
      ? 'suspended'
      : (input?.source === 'history' || input?.historyId !== undefined ? 'history' : 'live')
    if (source === 'suspended') return this.#handoffSuspended()
    if (source === 'history') return this.#handoffHistory(input?.historyId)

    if (this.#state.permission !== null) {
      return failure('busy', 'a permission request is still waiting')
    }
    if (this.#state.elicitation !== null) {
      return failure('busy', 'a question prompt is still waiting')
    }
    if (this.#state.phase === 'working') return failure('busy', 'the agent is still answering')
    if (this.#optionRequest !== null) return failure('busy', 'a session option change is still running')
    if (this.#forkRequest !== null) return failure('busy', 'a session fork is still running')
    if (this.#renameRequest !== null) return failure('busy', 'a session rename is still running')
    if (this.#sessionOperation !== null) return failure('busy', 'another session operation is still running')
    if (this.#historyViewActive()) return failure('busy', 'close the history view before handing off')
    if (this.#connection === null || this.#state.phase !== 'ready'
      || this.#state.sessionId === null || this.#state.directory === null) {
      return failure('not-connected', 'start a conversation first')
    }
    const built = this.#buildHandoffPayload({
      cwd: this.#state.directory,
      sessionId: this.#state.sessionId,
      additionalDirectories: this.#state.additionalDirectories,
      agent: this.#state.agent,
    })
    if (built.ok !== true) return built

    const stopped = this.disconnect()
    if (stopped.ok !== true) return stopped
    const handoffEpoch = this.#epoch
    const exited = await this.#awaitRetirement(this.#config.teardownTimeoutMs)
    if (!exited) return failure('busy', 'the agent process has not been observed exiting yet; handoff is not safe')
    // A concurrent resume may be waiting on the same exit. Do not also hand
    // out a terminal command when this sidebar has claimed the conversation.
    if (this.#epoch !== handoffEpoch || this.#sessionOperation !== null || this.#connection !== null) {
      return failure('busy', 'a session operation started while waiting to hand off')
    }
    try {
      // This is an occupancy check, not a reservation of a pasted command.
      this.#acquireProcess()()
    } catch (error) {
      return failure(error.code ?? 'busy', error.message)
    }
    this.#appendNotice('info', 'handoff')
    return built
  }

  /**
   * Build a terminal handoff command for the currently suspended (idle-closed)
   * conversation without starting `agy`.
   * @returns {Promise<{ok: true, value: object} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async #handoffSuspended() {
    if (this.#connection !== null || this.#state.phase !== 'idle') {
      return failure('busy', 'end the active session before handing off a suspended conversation')
    }
    if (this.#optionRequest !== null || this.#forkRequest !== null || this.#renameRequest !== null || this.#sessionOperation !== null) {
      return failure('busy', 'another session operation is still running')
    }
    if (this.#historyViewActive()) return failure('busy', 'close the history view before handing off')
    const target = this.#state.idleSession
    if (target === null) return failure('not-connected', 'no suspended conversation is available to hand off')
    const built = this.#buildHandoffPayload({
      cwd: target.directory,
      sessionId: target.sessionId,
      additionalDirectories: target.additionalDirectories,
      agent: null,
    })
    if (built.ok !== true) return built
    const handoffEpoch = this.#epoch
    const exited = await this.#awaitRetirement(this.#config.teardownTimeoutMs)
    if (!exited) return failure('busy', 'the previous agent process has not exited yet; handoff is not safe')
    if (this.#disposed || this.#epoch !== handoffEpoch || this.#connection !== null
      || this.#sessionOperation !== null || this.#state.idleSession !== target) {
      return failure('busy', 'a session operation started while waiting to hand off')
    }
    try {
      this.#acquireProcess()()
    } catch (error) {
      return failure(error.code ?? 'busy', error.message)
    }
    this.#appendNotice('info', 'handoff')
    return built
  }

  /**
   * Build a terminal handoff command for a stored conversation record without
   * starting `agy` or mutating active session state.
   * @param {unknown} id - stored conversation id.
   * @returns {Promise<{ok: true, value: object} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async #handoffHistory(id) {
    if (this.#connection !== null || this.#state.phase !== 'idle') {
      return failure('busy', 'end the active session before continuing a saved conversation in a terminal')
    }
    if (this.#optionRequest !== null || this.#forkRequest !== null || this.#renameRequest !== null || this.#sessionOperation !== null) {
      return failure('busy', 'another session operation is still running')
    }
    const conversationId = normalizeHistoryId(id)
    if (conversationId === null) return failure('history-invalid', 'Choose a stored conversation.')
    let record = null
    if (this.#state.viewingHistory !== null && this.#state.viewingHistory.id === conversationId) {
      record = this.#state.viewingHistory
    } else {
      if (this.#history === null) return failure('history-unavailable', 'Stored conversation history is not available.')
      try {
        record = await this.#history.get(conversationId)
      } catch (error) {
        return failure('history-failed', error instanceof Error ? error.message : 'could not read the stored conversation')
      }
    }
    if (record === null) return failure('history-not-found', 'That stored conversation is no longer available.')
    if (typeof record.nativeSessionId !== 'string' || record.nativeSessionId === '') {
      return failure('session-invalid', 'This stored conversation is not linked to a native session.')
    }
    const built = this.#buildHandoffPayload({
      cwd: record.project,
      sessionId: record.nativeSessionId,
      additionalDirectories: record.additionalDirectories,
      agent: null,
      historyId: record.id,
    })
    if (built.ok !== true) return built
    const handoffEpoch = this.#epoch
    const exited = await this.#awaitRetirement(this.#config.teardownTimeoutMs)
    if (!exited) return failure('busy', 'the previous agent process has not exited yet; handoff is not safe')
    if (this.#disposed || this.#epoch !== handoffEpoch || this.#connection !== null
      || this.#state.phase !== 'idle' || this.#sessionOperation !== null) {
      return failure('busy', 'a session operation started while waiting to hand off')
    }
    try {
      this.#acquireProcess()()
    } catch (error) {
      return failure(error.code ?? 'busy', error.message)
    }
    return built
  }

  /**
   * Fork the idle live session into a new active session on the same ACP
   * connection, keeping the source session untouched.
   *
   * `session/fork` is only offered when the agent advertised
   * `sessionCapabilities.fork` at `initialize`, and this first version only
   * supports single-workspace sessions (`additionalDirectories` empty). Forking
   * never replays history, so the live branch starts with an explicit notice
   * and an isolated DSH history target. When `messageId` is supplied, it
   * forwards `_meta.jetbrains.air.fork.messageId` (supported by Antigravity CLI
   * 1.5.28+) to branch after that message's turn.
   * @param {{expectSessionId?: unknown, expectDirectory?: unknown, sendFence?: unknown, messageId?: unknown}} [input] - bound source session, workspace, connection fence and optional message anchor.
   * @returns {Promise<{ok: true} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async forkSession(input = {}) {
    if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
    if (this.#replacing || this.#sessionOperation !== null) {
      return failure('busy', 'another session operation is still running')
    }
    if (this.#forkRequest !== null) return failure('busy', 'a session fork is already running')
    if (this.#optionRequest !== null) return failure('busy', 'a session option change is still running')
    if (this.#renameRequest !== null) return failure('busy', 'a session rename is still running')
    if (this.#historyViewActive()) return failure('busy', 'close the history view before forking a session')
    if (this.#state.permission !== null) {
      return failure('busy', 'a permission request is still waiting')
    }
    if (this.#state.elicitation !== null) {
      return failure('busy', 'a question prompt is still waiting')
    }
    if (this.#state.phase === 'working' || this.#agentTurn !== null) {
      return failure('busy', 'the agent is still answering')
    }
    const connection = this.#connection
    const sessionId = this.#state.sessionId
    const directory = this.#state.directory
    if (connection === null || !connection.live || this.#state.phase !== 'ready' || sessionId === null || directory === null) {
      return failure('not-connected', 'start a conversation first')
    }
    const { expectSessionId, expectDirectory, sendFence, messageId } = input ?? {}
    if (expectSessionId !== undefined || expectDirectory !== undefined) {
      if (typeof expectSessionId !== 'string' || expectSessionId === '' || expectSessionId !== sessionId
        || typeof expectDirectory !== 'string' || expectDirectory !== directory) {
        return failure('session-changed', 'the session or workspace changed before forking')
      }
    }
    if (sendFence !== undefined) {
      if (typeof sendFence !== 'string' || sendFence === '' || sendFence !== this.#state.sendFence) {
        return failure('send-fence-stale', 'the page send fence is stale; refresh the conversation')
      }
    }
    let forkMessageId = null
    if (messageId !== undefined && messageId !== null) {
      if (typeof messageId !== 'string' || messageId.trim() === '' || messageId.length > 512 || /[\u0000-\u001f\u007f]/u.test(messageId)) {
        return failure('invalid-request', 'invalid fork message id')
      }
      forkMessageId = messageId
    }
    if (forkMessageId !== null && !supportsTurnFork(this.#state)) {
      return failure('fork-unsupported', 'This agent does not support forking from a specific message.')
    }
    if (this.#state.sessionCapabilities?.fork !== true) {
      return failure('fork-unsupported', 'The agent does not advertise ACP session/fork.')
    }
    if (this.#state.additionalDirectories.length > 0) {
      return failure('fork-multi-root-unsupported', 'Forking multi-workspace sessions is not supported yet.')
    }
    const request = {
      connection,
      sourceSessionId: sessionId,
      epoch: this.#epoch,
      pendingCommands: new Map(),
      pendingOptions: new Map(),
      pendingTitle: new Map(),
    }
    this.#forkRequest = request
    this.#clearIdleTimer()
    let forked = false
    try {
      const result = await connection.request('session/fork', {
        sessionId,
        cwd: directory,
        mcpServers: [],
        ...(forkMessageId !== null ? { _meta: { jetbrains: { air: { fork: { messageId: forkMessageId } } } } } : {}),
      }, { timeoutMs: SETUP_TIMEOUT_MS })
      if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
      if (this.#forkRequest !== request || this.#connection !== connection || !connection.live || this.#epoch !== request.epoch) {
        return failure('not-connected', 'the conversation has ended')
      }
      if (this.#historyViewActive()) return failure('busy', 'close the history view before forking a session')
      const forkedId = typeof result === 'object' && result !== null ? result.sessionId : null
      if (typeof forkedId !== 'string' || forkedId === '' || forkedId.length > 512 || forkedId.trim() === '' || /[\u0000-\u001f\u007f]/u.test(forkedId)) {
        return failure('fork-invalid', 'the agent returned no usable forked session id')
      }
      if (forkedId === sessionId) {
        return failure('fork-invalid', 'the agent did not create a new session id for the fork')
      }
      forked = true
      const pendingCommands = request.pendingCommands.get(forkedId) ?? null
      const pendingOptions = request.pendingOptions.get(forkedId) ?? null
      const pendingTitle = request.pendingTitle.has(forkedId) ? request.pendingTitle.get(forkedId) : null
      const options = sessionOptions(Array.isArray(result.configOptions) ? result.configOptions : pendingOptions)
      const confirmedOptions = this.#state.customApi?.gateway
        ? await this.#applyDefaultCustomApiModel(connection, forkedId, options)
        : null
      if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
      if (this.#forkRequest !== request || this.#connection !== connection || !connection.live || this.#epoch !== request.epoch) {
        return failure('not-connected', 'the conversation has ended')
      }
      if (this.#historyViewActive()) return failure('busy', 'close the history view before forking a session')
      this.#adoptForkedSession(connection, directory, forkedId, confirmedOptions ?? options, pendingCommands, pendingTitle)
      return { ok: true }
    } catch (error) {
      if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
      if (this.#forkRequest !== request || this.#connection !== connection || this.#epoch !== request.epoch) {
        return failure('not-connected', 'the conversation has ended')
      }
      const auth = this.#authFailure(error, connection)
      if (forked) {
        // The parent session may already have been retired by the router;
        // close the connection fail-closed rather than adopting an unconfirmed fork.
        const detail = error instanceof AcpError ? error.message : String(error)
        const stderr = connection.stderrTail.trim()
        this.#cancelCards('session-reset')
        this.#connection = null
        this.#state.directory = null
        this.#state.additionalDirectories = []
        this.#state.options = []
        this.#state.commands = []
        this.#pendingCommands = null
        this.#pendingSessionTitle = null
        this.#clearSubagents()
        this.#state.sessionId = null
        this.#state.sessionTitle = null
        this.#state.capabilities = null
        this.#state.sessionCapabilities = null
        this.#state.agentCapabilities = null
        this.#state.agent = null
        connection.close()
        this.#retire(connection)
        if (auth !== null) return this.#failPhase(auth.error.code, auth.error.message, auth.error.authMethods)
        const code = error instanceof AcpError && error.code !== 'agent-error' && error.code !== 'connection-closed'
          ? error.code : 'fork-failed'
        return this.#failPhase(code, stderr === '' ? detail : `${detail} — ${stderr.slice(-400)}`)
      }
      if (auth !== null) return auth
      if (isSessionNotFoundError(error)) {
        return failure('session-unavailable', 'This session is no longer available. Please reconnect.')
      }
      if (forkMessageId !== null && error instanceof AcpError && error.code === 'agent-error' && error.cause?.code === -32602) {
        return failure('fork-message-invalid', 'The agent could not fork from that message.')
      }
      if (error instanceof AcpError && error.code !== 'agent-error' && error.code !== 'connection-closed') {
        return failure(error.code, error.message)
      }
      if (!connection.live) return failure('not-connected', 'the conversation has ended')
      return failure('fork-failed', 'The agent could not fork this session.')
    } finally {
      if (this.#forkRequest === request) this.#forkRequest = null
      if (this.#state.phase === 'ready' && this.#connection === connection && connection.live) {
        this.#armIdleTimer()
      }
    }
  }

  /**
   * Publish the new branch returned by `session/fork` on the existing ACP
   * connection without replaying the parent session's messages.
   * @param {AcpConnection} connection - active ACP connection.
   * @param {string} directory - canonical project directory.
   * @param {string} sessionId - new forked session id.
   * @param {ReturnType<typeof sessionOptions>} options - normalized options for the branch.
   * @param {Array<{name: string, description: string, hint: string | null}> | null} pendingCommands - commands announced for the branch.
   * @param {string | null} pendingTitle - title announced for the branch, if any.
   * @returns {void}
   */
  #adoptForkedSession(connection, directory, sessionId, options, pendingCommands, pendingTitle) {
    this.#optionRequest = null
    this.#renameRequest = null
    this.#cancelCards('session-reset')
    this.#pendingCommands = null
    this.#pendingSessionTitle = null
    this.#agentTurn = null
    this.#promptGroup = null
    this.#resumedHistory = []
    this.#conversationStats = { tokenUsage: null, sessionStats: emptySessionStats() }
    this.#state.transcript = []
    this.#compactions.clear()
    this.#resetCompactionTracking()
    this.#clearSubagents()
    this.#state.directory = directory
    this.#state.additionalDirectories = []
    this.#state.error = null
    this.#state.permission = null
    this.#state.elicitation = null
    this.#state.sessionId = sessionId
    this.#state.sessionTitle = pendingTitle ?? null
    this.#state.idleSession = null
    this.#resumeOptionsReview = null
    this.#state.resumeOptionsWarning = null
    this.#state.options = options
    this.#state.commands = Array.isArray(pendingCommands) ? pendingCommands : []
    this.#state.cancelRequested = false
    this.#state.usage = null
    this.#state.tokenUsage = null
    this.#state.sessionStats = emptySessionStats()
    this.#historyTarget = {
      project: directory,
      nativeSessionId: sessionId,
      nativeTitle: this.#state.sessionTitle,
      additionalDirectories: [],
    }
    this.#openSendFence()
    this.#appendNotice('info', 'forked')
    this.#setPhase('ready')
  }

  /**
   * Mint the opaque fence for a newly adopted ACP connection.
   *
   * A new fence also starts a new accepted-submission ledger, so a key from a
   * previous connection can never be replayed into this one.
   * @returns {void}
   */
  #openSendFence() {
    this.#state.sendFence = randomUUID()
    this.#submissions.clear()
  }

  /**
   * Recall one stable prompt request key for the current send fence.
   * @param {string} directory - workspace the submission was bound to.
   * @param {string} requestKey - stable key generated for this submission.
   * @param {string} signature - digest of the submitted text and attachments.
   * @returns {'new' | 'duplicate' | 'conflict'} whether this key was seen.
   */
  #recallSubmission(directory, requestKey, signature) {
    const record = this.#submissions.get(requestKey)
    if (record === undefined) return 'new'
    if (record.directory !== directory || record.signature !== signature) return 'conflict'
    return 'duplicate'
  }

  /**
   * Remember one accepted prompt request key.
   *
   * Deliberately no eviction: once full, the caller refuses new keys instead.
   * Forgetting an accepted key would let the same submission prompt the agent
   * twice, which is worse than making the user resume or reconnect.
   * @param {string} directory - workspace the submission was bound to.
   * @param {string} requestKey - stable key generated for this submission.
   * @param {string} signature - digest of the submitted text and attachments.
   * @returns {void}
   */
  #rememberSubmission(directory, requestKey, signature) {
    this.#submissions.set(requestKey, { directory, signature, at: Date.now() })
  }

  /**
   * Rename the active ACP session natively via `session/set_title`.
   *
   * Strictly gated on the agent advertising `sessionCapabilities.title`. Uses
   * the server-confirmed `result.title` (falling back to the trimmed request
   * only when the server returns an empty object) and syncs DSH history.
   * @param {unknown} title - requested non-empty session title.
   * @returns {Promise<{ok: true, value: {title: string}} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async renameSession(title) {
    if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
    if (this.#historyViewActive()) return failure('busy', 'close the history view before renaming a session')
    if (this.#state.permission !== null || this.#state.elicitation !== null) {
      return failure('busy', 'Answer the pending request before renaming this session.')
    }
    if (this.#state.phase === 'working') return failure('busy', 'Wait for the running turn to finish before renaming.')
    if (this.#optionRequest !== null || this.#forkRequest !== null || this.#sessionOperation !== null || this.#renameRequest !== null) {
      return failure('busy', 'another session operation is still running')
    }
    const connection = this.#connection
    const sessionId = this.#state.sessionId
    if (connection === null || !connection.live || this.#state.phase !== 'ready' || sessionId === null) {
      return failure('not-connected', 'start a conversation first')
    }
    if (this.#state.sessionCapabilities?.title !== true) {
      return failure('rename-unsupported', 'This agent does not advertise native session renaming.')
    }
    const cleaned = boundedString(title, MAX_SESSION_TITLE)
    if (cleaned === null) {
      return failure('rename-invalid', 'Enter a non-empty session title.')
    }
    const request = { epoch: this.#epoch }
    this.#renameRequest = request
    this.#clearIdleTimer()
    try {
      const result = await connection.request('session/set_title', { sessionId, title: cleaned }, { timeoutMs: SETUP_TIMEOUT_MS })
      if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
      if (this.#renameRequest !== request || this.#connection !== connection || !connection.live
        || this.#epoch !== request.epoch || this.#state.sessionId !== sessionId) {
        return failure('not-connected', 'the conversation has ended')
      }
      const confirmed = typeof result?.title === 'string' && boundedString(result.title, MAX_SESSION_TITLE) !== null
        ? boundedString(result.title, MAX_SESSION_TITLE)
        : cleaned
      this.#setSessionTitle(confirmed)
      return { ok: true, value: { title: confirmed } }
    } catch (error) {
      if (this.#disposed) return failure('disposed', 'this plugin instance has been disposed')
      if (this.#renameRequest !== request || this.#connection !== connection || this.#epoch !== request.epoch) {
        return failure('not-connected', 'the conversation has ended')
      }
      if (isSessionNotFoundError(error)) {
        return failure('session-unavailable', 'This session is no longer available. Please reconnect.')
      }
      if (error instanceof AcpError && error.code === 'agent-error' && error.cause?.code === -32601) {
        return failure('rename-unsupported', 'This agent does not support native session renaming.')
      }
      if (error instanceof AcpError && error.code === 'agent-error' && error.cause?.code === -32602) {
        return failure('rename-invalid', error.message || 'The agent rejected that session title.')
      }
      return failure('rename-failed', error instanceof Error ? error.message : 'could not rename the session')
    } finally {
      if (this.#renameRequest === request) this.#renameRequest = null
      if (this.#state.phase === 'ready' && this.#connection === connection && connection.live) {
        this.#armIdleTimer()
      }
    }
  }

  /**
   * Send exactly one user message to the current ACP session.
   *
   * A submission from the page carries a stable request key, the opaque fence
   * of the connection that issued it, and the session/workspace it was
   * composed for. The same key, fence and content is answered as an accepted
   * duplicate instead of prompting the agent again; the same key with other
   * content, or any key from a stale fence, is refused. A missing key is the
   * legacy trusted path used by internal callers.
   * @param {{text?: unknown, attachments?: unknown, requestKey?: unknown, sendFence?: unknown, expectSessionId?: unknown, expectDirectory?: unknown, expectTurnId?: unknown, expectTurnAt?: unknown, resumeOptionsAck?: unknown, steer?: unknown}} input - user input and optional request/queue fence; `steer` sends into the running turn.
   * @returns {{ok: true, duplicate?: boolean} | {ok: false, error: {code: string, message: string}}} outcome.
   */
  send(input) {
    const requestKey = normalizeRequestKey(input?.requestKey)
    if (input?.requestKey !== undefined && requestKey === null) {
      return failure('invalid-request', 'the prompt request key is not usable')
    }
    const { expectSessionId, expectDirectory, expectTurnId, expectTurnAt } = input ?? {}
    const steer = input?.steer === true
    const sendFence = typeof input?.sendFence === 'string' && input.sendFence !== '' ? input.sendFence : null
    if (requestKey !== null && sendFence === null) {
      return failure('invalid-request', 'a keyed prompt needs its send fence')
    }
    const signature = requestKey === null ? null : submissionSignature(input?.text, input?.attachments)
    const idle = this.#state.idleSession
    if (requestKey !== null && this.#state.phase === 'idle' && this.#state.sessionId === null
      && idle !== null && expectSessionId === idle.sessionId && expectDirectory === idle.directory) {
      // The idle close keeps the last connection's fence and ledger. A key it
      // accepted answers as a duplicate; an unseen key is a definitive
      // not-connected and may be resumed safely. Even a full ledger is safe
      // here: every accepted key is still retained, so an unseen key did not
      // land on this connection, and the explicit resume starts a new ledger.
      if (sendFence !== this.#state.sendFence) {
        return failure('send-fence-stale', 'the page send fence is stale; refresh the conversation')
      }
      const recall = this.#recallSubmission(expectDirectory, requestKey, signature)
      if (recall === 'conflict') return failure('request-conflict', 'the request key was already used for a different message')
      if (recall === 'duplicate') return { ok: true, duplicate: true }
      return failure('not-connected', 'the session is idle; resume it before sending')
    }
    if (requestKey !== null || expectSessionId !== undefined || expectDirectory !== undefined
      || expectTurnId !== undefined || expectTurnAt !== undefined) {
      if (typeof expectSessionId !== 'string' || expectSessionId === '' || expectSessionId !== this.#state.sessionId
        || typeof expectDirectory !== 'string' || expectDirectory !== this.#state.directory) {
        return failure('session-changed', 'the queued message belongs to a different conversation')
      }
    }
    if (requestKey !== null && sendFence !== this.#state.sendFence) {
      return failure('send-fence-stale', 'the page send fence is stale; refresh the conversation')
    }
    // Recall before the busy checks so a retry still gets its accepted answer
    // while the original turn runs. It also precedes the turn fence: a keyed
    // replay must answer the original acceptance even after that turn settled.
    if (requestKey !== null) {
      const recall = this.#recallSubmission(this.#state.directory, requestKey, signature)
      if (recall === 'conflict') return failure('request-conflict', 'the request key was already used for a different message')
      if (recall === 'duplicate') return { ok: true, duplicate: true }
      if (this.#submissions.size >= MAX_SUBMISSION_KEYS) {
        return failure('send-limit', 'this session has reached its accepted-message limit; resume or reconnect to continue')
      }
    }
    if (this.#historyViewActive()) return failure('busy', 'close the history view before sending a message')
    if (!steer && (expectTurnId !== undefined || expectTurnAt !== undefined)) {
      // Check and send synchronously. Another tab cannot insert a turn or
      // replace the session between this fence and the prompt admission below.
      const latest = this.#state.transcript.findLast(entry => entry.kind === 'agent')
      const originId = latest?.originId ?? latest?.id
      const originAt = latest?.originAt ?? latest?.at
      if (this.#state.phase !== 'ready' || this.#agentTurn !== null || this.#backgroundTurn !== null
        || this.#state.permission !== null || this.#state.elicitation !== null
        || typeof expectTurnId !== 'string' || originId !== expectTurnId || !Number.isSafeInteger(expectTurnAt)
        || originAt !== expectTurnAt || latest.streaming || latest.stopReason !== 'end_turn'
        || isMaskedProviderErrorTurn(latest)) {
        return failure('turn-changed', 'the queued message no longer follows the expected completed reply')
      }
    }
    if (this.#state.permission || this.#state.elicitation) return failure('busy', 'Answer the pending request before sending a message.')
    if (this.#optionRequest !== null) return failure('busy', 'Wait for the session option to finish changing.')
    if (this.#forkRequest !== null) return failure('busy', 'Wait for the session fork to finish.')
    if (this.#renameRequest !== null) return failure('busy', 'Wait for the session rename to finish.')
    if (steer) {
      if (!supportsSteering(this.#state.agent)) {
        return failure('unsupported', 'this agent does not advertise mid-turn steering')
      }
      if (this.#state.cancelRequested) return failure('busy', 'the turn is being cancelled')
      if (this.#state.phase !== 'working' || this.#agentTurn === null || this.#promptGroup === null) {
        return failure('turn-changed', 'the running turn already ended')
      }
      // The connection fence survives successive turns. Bind even delayed
      // requests to the logical turn the user saw, not its newest segment.
      if (expectTurnId !== this.#promptGroup.originId || expectTurnAt !== this.#promptGroup.originAt) {
        return failure('turn-changed', 'the running turn changed before steering')
      }
      if (this.#state.sessionId === null || this.#connection === null || !this.#connection.live) {
        return failure('not-connected', 'start a conversation first')
      }
    } else {
      if (this.#state.phase === 'working') return failure('busy', 'the agent is still answering')
      if (this.#state.phase !== 'ready' || this.#state.sessionId === null || this.#connection === null) {
        return failure('not-connected', 'start a conversation first')
      }
    }
    const warning = this.#state.resumeOptionsWarning
    if (warning !== null && (steer || input?.resumeOptionsAck !== warning.id || expectTurnId !== undefined || expectTurnAt !== undefined)) {
      return failure('resume-options-changed', 'Review the current model and permission settings before sending.')
    }
    const text = typeof input?.text === 'string' ? input.text : ''
    const attachments = Array.isArray(input?.attachments) ? input.attachments : []
    if (attachments.length > MAX_ATTACHMENTS) {
      return failure('attachment-count', `at most ${MAX_ATTACHMENTS} attachments are accepted per message`)
    }
    let blocks
    try {
      blocks = buildPromptBlocks(text, attachments, this.#state.capabilities ?? { image: false, audio: false, embeddedContext: false }, this.#config.maxAttachmentBytes)
    } catch (error) {
      return failure(error instanceof AcpError ? error.code : 'invalid-message', error instanceof Error ? error.message : 'the message is invalid')
    }
    const userText = blocks[0]?.type === 'text' ? blocks[0].text : ''
    const hasAttachments = attachments.length > 0
    const entry = {
      id: `user-${++this.#entrySeed}`,
      kind: 'user',
      at: Date.now(),
      text: userText,
      // Live UI correlation only. Neither prompt blocks nor saved history include it.
      ...(hasAttachments && requestKey !== null ? { attachmentSubmission: { sendFence, requestKey } } : {}),
      attachments: attachments.map(attachment => {
        const mime = String(attachment.mimeType)
        return {
          name: String(attachment.name),
          mimeType: mime,
          type: mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : 'file',
        }
      }),
    }
    if (!steer) this.#settleBackgroundTurn({ persist: true, bump: false })
    const group = steer
      ? this.#promptGroup
      : { originId: null, originAt: null, records: [], pending: new Set(), failure: null, abnormalStop: null }
    const previous = steer ? this.#agentTurn : null
    let previousRecord = null
    if (steer) {
      if (group === null || previous === null) return failure('turn-changed', 'the running turn already ended')
      previousRecord = group.records.find(record => record.segment === previous) ?? null
      if (previousRecord === null) return failure('turn-changed', 'the running turn does not belong to this connection')
    }
    const now = Date.now()
    const turn = {
      id: `agent-${++this.#entrySeed}`,
      kind: 'agent',
      at: now,
      lastActivityAt: now,
      // Segments split by a mid-turn steer keep the original turn's fence so a
      // queued follow-up still waits for the whole logical turn to finish.
      originId: group?.originId ?? null,
      originAt: group?.originAt ?? null,
      text: '',
      thought: '',
      tools: [],
      plans: [],
      resources: [],
      images: [],
      presentation: [],
      approvals: [],
      elicitations: [],
      stopReason: null,
      streaming: true,
      error: null,
    }
    if (group !== null && (group.originId === null || group.originAt === null)) {
      group.originId = turn.id
      group.originAt = turn.at
      turn.originId = turn.id
      turn.originAt = turn.at
    }
    const compactCommand = parseCompactCommand(userText, hasAttachments)
    const preUsageUsed = this.#usageBaseline ?? this.#state.usage?.used ?? null
    const hadPriorHistory = preUsageUsed !== null
      || this.#resumedHistory.length > 0
      || this.#state.transcript.some(item => item.kind === 'agent' && item.streaming !== true)
    const record = {
      segment: turn,
      hasAttachments,
      splitAt: null,
      settled: false,
      finalized: false,
      outcome: null,
      userText,
      userAttachments: attachments,
      userPersisted: false,
      compactCommand,
      preUsageUsed,
      hadPriorHistory,
      sawProtocolCompaction: false,
      sawInferredCompaction: false,
    }
    if (steer) {
      // A steer splits output at this boundary. Earlier segments in the same
      // group stay in transcript order and are finalized in that order, even
      // when their prompt already answered before an older prompt.
      previous.streaming = false
      if (previousRecord !== null && previousRecord.splitAt === null) previousRecord.splitAt = turn.at
    }
    group.records.push(record)
    group.pending.add(record)
    this.#state.transcript.push(entry, turn)
    this.#trimTranscript()
    if (!steer || previousRecord === null || previousRecord.finalized) this.#persistRecordUser(record)
    this.#promptGroup = group
    this.#agentTurn = turn
    this.#resumeOptionsReview = null
    this.#setPhase('working')
    const sessionId = this.#state.sessionId
    if (requestKey !== null) this.#rememberSubmission(this.#state.directory, requestKey, signature)
    this.#connection.request('session/prompt', { sessionId, prompt: blocks })
      .then(result => { this.#settlePrompt(record, { ok: true, result }) })
      .catch(error => { this.#settlePrompt(record, { ok: false, error }) })
    return { ok: true }
  }

  /**
   * Ask the agent to cancel the running turn, per `session/cancel`.
   * @returns {{ok: true} | {ok: false, error: {code: string, message: string}}} outcome.
   */
  cancel() {
    if (this.#historyViewActive()) return failure('busy', 'close the history view before cancelling a turn')
    if (this.#state.sessionId === null || this.#connection === null) return failure('not-connected', 'there is no running conversation')
    if (this.#state.phase !== 'working') return failure('idle', 'the agent is not answering')
    this.#requestTurnCancellation()
    return { ok: true }
  }

  #requestTurnCancellation() {
    this.#connection.notify('session/cancel', { sessionId: this.#state.sessionId })
    this.#cancelSessionCards(this.#state.sessionId, 'turn-cancelled')
    this.#state.cancelRequested = true
    // A cancel is a notification, not an acknowledged RPC. Fall back to
    // suspending the connection in both multi-session and single-session mode
    // if the agent ignores `session/cancel` and never settles the running turn.
    if (this.#cancelTimer === null) {
      const group = this.#promptGroup
      this.#cancelTimer = setTimeout(() => {
        this.#cancelTimer = null
        if (group !== null && this.#promptGroup === group && group.pending.size > 0 && this.#state.cancelRequested) {
          this.#suspendCancelledTurn()
        }
      }, this.#config.teardownTimeoutMs)
      this.#cancelTimer.unref?.()
    }
    this.#bump()
  }

  #suspendCancelledTurn() {
    const saved = resumableSessionOf(this.#state)
    const failure = this.#promptGroup?.failure ?? null
    this.#disconnectSession()
    this.#state.idleSession = saved
    this.#state.lastSession = null
    if (failure !== null) {
      this.#appendNotice('error', classifyPromptFailure(failure.error, failure.hasAttachments).noticeKey)
    }
    this.#bump()
  }

  /**
   * Cancel one announced child's foreground work, per ACP v1 subagents.
   *
   * Only a child announced on this live root connection, and only while its
   * immediate parent advertised `capabilities.cancel`, may be cancelled. A
   * child is a restricted session: this sends nothing else for it, and no
   * prompt, load, resume, close, option or terminal request is ever addressed
   * to a child id. The agent confirms with an `idle` snapshot, which is the
   * only outcome this client presents.
   * @param {unknown} sessionId - child session id from the snapshot.
   * @returns {{ok: true} | {ok: false, error: {code: string, message: string}}} outcome.
   */
  cancelSubagent(sessionId) {
    if (this.#historyViewActive()) return failure('busy', 'close the history view before cancelling a subagent')
    const connection = this.#connection
    const phase = this.#state.phase
    if (connection === null || (phase !== 'ready' && phase !== 'working')) {
      return failure('not-connected', 'start a conversation first')
    }
    const id = sessionIdValue(sessionId, MAX_SUBAGENT_ID)
    if (id === null) return failure('subagent-invalid', 'choose a subagent from the runtime panel')
    const entry = this.#subagents.get(id)
    if (entry === undefined) return failure('subagent-unknown', 'that subagent is not part of this conversation')
    if (entry.canCancel !== true) {
      return failure('subagent-cancel-unsupported', 'the agent did not grant cancellation for this subagent')
    }
    if (entry.cancelRequested === true) return { ok: true }
    connection.notify('session/cancel', { sessionId: id })
    this.#cancelSessionCards(id, 'turn-cancelled')
    entry.cancelRequested = true
    entry.updatedAt = Date.now()
    this.#bump()
    return { ok: true }
  }

  /**
   * Answer the pending ACP `elicitation/create` question card.
   *
   * For a form, `accept` validates the submitted fields against the active card
   * schema and forwards `{ action: 'accept', content }`. For a URL, `accept`
   * only records that the user consented to open the address: the protocol
   * defines that acceptance as consent, not completion, so no `content` is
   * sent and the address is never fetched by the host. `decline` answers with
   * `{ action: 'decline' }`. `cancel` answers with `{ action: 'cancel' }` and
   * leaves the turn running unless the user explicitly cancels the turn.
   * When `requestId` is given it must name the question currently waiting;
   * question ids are opaque UUIDs so an old page cannot answer a replacement
   * host's card. An absent id keeps older in-process callers working; the HTTP
   * route always requires one.
   * @param {{requestId?: unknown, action?: unknown, content?: unknown}} input - answer payload.
   * @returns {{ok: true} | {ok: false, error: {code: string, message: string}}} outcome.
   */
  answerElicitation(input) {
    if (this.#historyViewActive()) return failure('busy', 'close the history view before answering a question')
    const elicitation = this.#state.elicitation
    if (elicitation === null) {
      return failure('elicitation-missing', 'no question is waiting')
    }
    const requestKey = input?.requestId === null || input?.requestId === undefined ? null : input.requestId
    if (requestKey !== null && requestKey !== elicitation.id) {
      return failure('elicitation-stale', 'that question is no longer waiting')
    }
    const action = input?.action
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
      return failure('elicitation-invalid', 'choose a valid question action')
    }
    if (action !== 'accept') {
      this.#answerElicitation(action, null, action === 'decline' ? 'user-declined' : 'user-cancelled')
      return { ok: true }
    }
    if (elicitation.mode === 'url') {
      // URL mode has no schema and no content. The click that opened the link
      // is the consent this action reports; a later `elicitation/complete`
      // notification, never this answer, marks the external flow finished.
      this.#answerElicitation('accept', null, 'user-opened')
      return { ok: true }
    }
    const validated = validateElicitationContent(elicitation, input?.content)
    if (validated.ok !== true) {
      return failure('elicitation-invalid', validated.message)
    }
    this.#answerElicitation('accept', validated.content, 'user-answered')
    return { ok: true }
  }

  /**
   * Answer the pending permission request.
   *
   * For a child, `null` only declines this request. For the root it also
   * abandons the turn: the request is answered with the
   * protocol's `cancelled` outcome and `session/cancel` is sent, which is what
   * the page's "Decline and cancel turn" action promises. When `requestId` is
   * given it must name the request currently waiting, so a click from a stale
   * card can never answer a newer one. Permission ids are opaque UUIDs, so a
   * card held by a page that outlived a replaced host instance can never name
   * the card the new instance is showing. An absent id keeps older in-process
   * callers working unchanged; the HTTP route always requires one.
   * @param {string | null} optionId - chosen option id, or null for the cancelled outcome.
   * @param {string | null} [requestId] - `permission.id` the page rendered, when known.
   * @returns {{ok: true} | {ok: false, error: {code: string, message: string}}} outcome.
   */
  choosePermission(optionId, requestId = null) {
    if (this.#historyViewActive()) return failure('busy', 'close the history view before answering a permission request')
    const permission = this.#state.permission
    if (permission === null) return failure('permission-missing', 'no permission request is waiting')
    const requestKey = requestId === null || requestId === undefined ? null : requestId
    if (requestKey !== null && requestKey !== permission.id) {
      return failure('permission-stale', 'that permission request is no longer waiting')
    }
    if (optionId !== null && !permission.options.some(option => option.optionId === optionId)) {
      return failure('permission-unknown', 'that option was not offered by the agent')
    }
    const stopRoot = optionId === null && !permission.sourceSessionId && this.#state.sessionId !== null && this.#connection !== null
    if (stopRoot) {
      this.#connection.notify('session/cancel', { sessionId: this.#state.sessionId })
      this.#state.cancelRequested = true
    }
    this.#answerPermission(optionId, optionId === null ? 'user-declined' : 'user-selected')
    if (stopRoot) this.#cancelSessionCards(this.#state.sessionId, 'turn-cancelled')
    return { ok: true }
  }

  /**
   * Release the agent process and the live view. The optional history store is
   * owned by the caller and is not disposed here.
   * @returns {void}
   */
  dispose() {
    clearTimeout(this.#cancelTimer)
    clearTimeout(this.#backgroundTurnTimer)
    this.#backgroundTurnTimer = null
    this.#backgroundTurn = null
    this.#disposed = true
    if (!this.#shared?.cli) this.#cli.dispose?.()
    const cliUpdateDisposal = this.#shared?.cliUpdate ? undefined : this.#cliUpdate.dispose?.()
    if (cliUpdateDisposal !== undefined && typeof cliUpdateDisposal.catch === 'function') cliUpdateDisposal.catch(() => {})
    const quotaDisposal = this.#shared?.quota ? undefined : this.#quota.dispose?.()
    if (quotaDisposal !== undefined && typeof quotaDisposal.catch === 'function') quotaDisposal.catch(() => {})
    this.#clearIdleTimer()
    this.#epoch += 1
    this.#cancelSessionOperation()
    const closing = this.#connection
    const closingTurn = this.#agentTurn !== null
    this.#cancelCards('disposed')
    this.#connection = null
    if (closing !== null) {
      this.#retireGracefully(closing, this.#state.sessionId, closingTurn)
    }
    this.#sessionOperation = null
    this.#optionRequest = null
    this.#forkRequest = null
    this.#renameRequest = null
    this.#pendingCommands = null
    this.#pendingSessionTitle = null
    this.#historyTarget = null
    this.#promptGroup = null
    this.#agentTurn = null
    if (this.#historyOperation !== null) {
      this.#historyOperation.cancelled = true
      this.#historyOperation = null
    }
    this.#liveTranscript = null
    this.#resumedHistory = []
    this.#conversationStats = { tokenUsage: null, sessionStats: emptySessionStats() }
    this.#state.viewingHistory = null
    this.#state.usage = null
    this.#state.tokenUsage = null
    this.#state.sessionStats = emptySessionStats()
    this.#state.commands = []
    this.#state.permission = null
    this.#state.elicitation = null
    this.#state.transcript = []
    this.#compactions.clear()
    this.#resetCompactionTracking()
    this.#clearSubagents()
    this.#state.sessionId = null
    this.#state.sessionTitle = null
    this.#state.idleSession = null
    this.#state.capabilities = null
    this.#state.sessionCapabilities = null
    this.#state.agentCapabilities = null
    this.#resumeOptionsReview = null
    this.#state.resumeOptionsWarning = null
    this.#wakeStateListeners()
  }

  /**
   * List stored DSH-side conversations for one project.
   *
   * This reads only the plugin's own store: it never starts an agent, calls
   * `session/list`, or touches the live ACP session. With a non-empty `query`
   * it also matches stored message text, bounded by the store's scan budget.
   * @param {unknown} directory - registered DSH workspace or the configured default.
   * @param {unknown} [query] - optional search text (title and message body).
   * @returns {Promise<{ok: true, value: {project: string, conversations: Array<object>, truncated: boolean, total?: number, searchTruncated?: boolean}} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async listHistory(directory, query, options = {}) {
    if (this.#history === null) return failure('history-unavailable', 'Stored conversation history is not available.')
    const allProjects = options?.allProjects === true
    const needle = typeof query === 'string' ? query.trim() : ''
    if (allProjects && needle !== '') {
      try {
        const listed = typeof this.#history.searchAll === 'function'
          ? await this.#history.searchAll(needle)
          : { conversations: [], truncated: false, total: 0, searchTruncated: false }
        return {
          ok: true,
          value: {
            project: null,
            allProjects: true,
            conversations: listed.conversations,
            truncated: listed.truncated,
            total: listed.total,
            searchTruncated: listed.searchTruncated === true,
          },
        }
      } catch (error) {
        return failure('history-failed', error instanceof Error ? error.message : 'could not read stored history')
      }
    }
    let project
    try {
      project = this.#resolveHistoryProject(directory)
    } catch (error) {
      return failure(error instanceof AcpError ? error.code : 'project-invalid', error instanceof Error ? error.message : 'invalid project')
    }
    try {
      if (needle === '') {
        const listed = await this.#history.list(project)
        return { ok: true, value: { project, conversations: listed.conversations, truncated: listed.truncated } }
      }
      const listed = await this.#history.search(project, needle)
      return {
        ok: true,
        value: {
          project,
          conversations: listed.conversations,
          truncated: listed.truncated,
          total: listed.total,
          searchTruncated: listed.searchTruncated === true,
        },
      }
    } catch (error) {
      return failure('history-failed', error instanceof Error ? error.message : 'could not read stored history')
    }
  }

  /**
   * Read the single most recently updated stored conversation (optionally
   * scoped to one workspace) for offline default display when the panel opens.
   *
   * Never starts an agent, never enters `viewingHistory` mode, and never alters
   * live session state.
   * @param {unknown} [directory] - optional workspace directory filter.
   * @returns {Promise<{ok: true, value: {conversation: object | null}} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async getLatestHistory(directory) {
    if (this.#history === null) return failure('history-unavailable', 'Stored conversation history is not available.')
    let projects
    if (directory !== undefined && directory !== null && directory !== '') {
      try {
        projects = [this.#resolveHistoryProject(directory)]
      } catch (error) {
        return failure(error instanceof AcpError ? error.code : 'project-invalid', error instanceof Error ? error.message : 'invalid project')
      }
    } else {
      projects = this.#projects(this.#defaultDirectory(), { defaultFirst: true }).map(project => project.path)
    }
    try {
      let best = null
      let bestAt = -Infinity
      for (const project of projects) {
        const listed = await this.#history.list(project, 1)
        const row = Array.isArray(listed?.conversations) ? listed.conversations[0] : null
        if (row === null || row === undefined) continue
        const at = Date.parse(row.updatedAt ?? '')
        const score = Number.isFinite(at) ? at : 0
        if (best === null || score > bestAt) {
          best = row
          bestAt = score
        }
      }
      if (best === null) return { ok: true, value: { conversation: null } }
      const record = await this.#history.get(best.id)
      if (record === null) return { ok: true, value: { conversation: null } }
      return {
        ok: true,
        value: {
          conversation: {
            id: record.id,
            title: typeof record.title === 'string' ? record.title : '',
            project: record.project,
            nativeSessionId: typeof record.nativeSessionId === 'string' && record.nativeSessionId !== '' ? record.nativeSessionId : null,
            additionalDirectories: Array.isArray(record.additionalDirectories) ? record.additionalDirectories : [],
            updatedAt: record.updatedAt ?? null,
            transcript: Array.isArray(record.messages)
              ? record.messages.map((message, index) => historyTranscriptEntry(record.id, message, index))
              : [],
          },
        },
      }
    } catch (error) {
      return failure('history-failed', error instanceof Error ? error.message : 'could not read stored history')
    }
  }

  /**
   * Open one stored conversation in a read-only view.
   *
   * Opening never spawns a process and never calls the agent. The live session
   * fields (`phase`, `sessionId`, `directory`, `options`, `commands`,
   * `permission`, `elicitation`) are left exactly as they were; only the
   * transcript shown to the page and the `viewingHistory` marker change, while
   * any running turn continues updating the saved live transcript in place until
   * {@link closeHistory} restores it. Only a handshake (`connecting` /
   * `#sessionOperation`) or a fork that resets the transcript is refused with
   * `busy`.
   * @param {unknown} id - DSH-side conversation id from {@link listHistory}.
   * @returns {Promise<{ok: true, value: object} | {ok: false, error: {code: string, message: string}}>} outcome with the full stored record.
   */
  async openHistory(id) {
    if (this.#history === null) return failure('history-unavailable', 'Stored conversation history is not available.')
    const conversationId = normalizeHistoryId(id)
    if (conversationId === null) return failure('history-invalid', 'Choose a stored conversation.')
    const begun = this.#beginHistoryView()
    if (begun.error !== undefined) return begun.error
    const operation = begun.operation
    try {
      let record
      try {
        record = await this.#history.get(conversationId)
      } catch (error) {
        return failure('history-failed', error instanceof Error ? error.message : 'could not read the stored conversation')
      }
      // The view may have been closed, superseded, or blocked by a session
      // operation that started during the store read. Never publish state from
      // a stale operation.
      if (this.#historyOperation !== operation || operation.cancelled === true) {
        return failure('busy', 'the history view was closed or superseded; open it again')
      }
      const busy = this.#historyViewBusy()
      if (busy !== null) return failure('busy', busy)
      if (record === null) return failure('history-not-found', 'That stored conversation is no longer available.')
      if (this.#state.viewingHistory === null) this.#liveTranscript = this.#state.transcript
      this.#clearIdleTimer()
      this.#state.viewingHistory = {
        id: record.id,
        title: typeof record.title === 'string' ? record.title : '',
        project: record.project,
        nativeSessionId: record.nativeSessionId,
        ...(record.additionalDirectories?.length > 0 ? { additionalDirectories: record.additionalDirectories } : {}),
      }
      this.#state.transcript = Array.isArray(record.messages)
        ? record.messages.map((message, index) => historyTranscriptEntry(record.id, message, index))
        : []
      this.#bump()
      return { ok: true, value: record }
    } finally {
      this.#endHistoryView(operation)
    }
  }

  /**
   * Leave the read-only history view and restore the live transcript.
   *
   * Closing also cancels an open that is still waiting on the store: the stale
   * open resolves with `busy` and publishes nothing. The call itself is
   * synchronous, so no half-closed state is observable afterwards.
   * @returns {{ok: true}} outcome.
   */
  closeHistory() {
    const operation = this.#historyOperation
    if (operation !== null) {
      operation.cancelled = true
      this.#historyOperation = null
    }
    if (this.#state.viewingHistory === null) return { ok: true }
    if (this.#liveTranscript !== null) this.#state.transcript = this.#liveTranscript
    this.#liveTranscript = null
    this.#state.viewingHistory = null
    if (this.#state.phase === 'ready') this.#armIdleTimer()
    this.#bump()
    return { ok: true }
  }

  /**
   * Delete one stored conversation. Deleting the conversation currently shown
   * closes the read-only view first so the page never keeps a phantom record.
   * @param {unknown} id - DSH-side conversation id.
   * @returns {Promise<{ok: true, value: {deleted: boolean}} | {ok: false, error: {code: string, message: string}}>} outcome.
   */
  async deleteHistory(id) {
    if (this.#history === null) return failure('history-unavailable', 'Stored conversation history is not available.')
    const conversationId = normalizeHistoryId(id)
    if (conversationId === null) return failure('history-invalid', 'Choose a stored conversation.')
    if (this.#state.viewingHistory?.id === conversationId) this.closeHistory()
    try {
      const deleted = await this.#history.delete(conversationId)
      return { ok: true, value: { deleted } }
    } catch (error) {
      return failure('history-failed', error instanceof Error ? error.message : 'could not delete the stored conversation')
    }
  }

  /**
   * Claim the single history-view operation slot.
   *
   * The claim is taken synchronously, before the store read's first `await`, so
   * a concurrent `connect`/`resume`/`sessions` request observes it immediately
   * and answers `busy` instead of starting a session behind a read-only view.
   * @returns {{operation: object} | {error: {ok: false, error: {code: string, message: string}}}} claim result.
   */
  #beginHistoryView() {
    if (this.#disposed) return { error: failure('disposed', 'this plugin instance has been disposed') }
    if (this.#historyOperation !== null) {
      return { error: failure('busy', 'another history view is still opening') }
    }
    const busy = this.#historyViewBusy()
    if (busy !== null) return { error: failure('busy', busy) }
    const operation = { cancelled: false }
    this.#historyOperation = operation
    return { operation }
  }

  /**
   * Release the history-view slot if this operation still owns it.
   * @param {object} operation - claimed operation.
   * @returns {void}
   */
  #endHistoryView(operation) {
    if (this.#historyOperation === operation) this.#historyOperation = null
  }

  /**
   * Whether a read-only view is visible or a history operation is in flight.
   * Session-starting and mutating actions must refuse while this is true.
   * @returns {boolean} true when the page is showing or opening stored history.
   */
  #historyViewActive() {
    return this.#state.viewingHistory !== null || this.#historyOperation !== null
  }

  /**
   * Why the page may not replace the live transcript right now.
   * @returns {string | null} a busy detail, or null when a read-only view may open.
   */
  #historyViewBusy() {
    if (this.#sessionOperation !== null || this.#state.phase === 'connecting') {
      return 'another session operation is still running'
    }
    if (this.#forkRequest !== null) return 'a session fork is still running'
    return null
  }

  /**
   * Record one accepted user message, reducing attachments to text markers.
   * @param {string} text - accepted text as sent to the agent, or empty.
   * @param {Array<{mimeType?: unknown}>} attachments - accepted attachments.
   * @returns {void}
   */
  #persistUser(text, attachments) {
    if (this.#history === null || this.#historyTarget === null) return
    const parts = text === '' ? [] : [text]
    for (const attachment of attachments) {
      if (typeof attachment !== 'object' || attachment === null) continue
      const mime = String(attachment.mimeType)
      parts.push(mime.startsWith('image/') ? '[image]' : mime.startsWith('audio/') ? '[audio]' : '[file]')
    }
    this.#recordHistory('user', parts.join(' ') || '[message]')
  }

  /**
   * Record one finalized assistant turn, if this session has stored history.
   *
   * The row keeps the bounded display facts the page already showed — reply
   * text, thinking, tool rows with their diffs, plans and resource cards — but
   * never the live permission card or its receipt. Approvals stay in the
   * in-memory turn and are deliberately absent here, so reopening a stored
   * conversation cannot resurrect a pending authorization choice.
   * @param {{text?: string, images?: unknown[], thought?: string, tools?: unknown[], plans?: unknown[], resources?: unknown[]} | null} turn - finalized turn.
   * @returns {void}
   */
  #persistAssistantTurn(turn) {
    if (turn === null || this.#history === null || this.#historyTarget === null) return
    const hasImages = Array.isArray(turn.images) && turn.images.length > 0
    let text = typeof turn.text === 'string' ? turn.text.trim() : ''
    const thought = typeof turn.thought === 'string' ? turn.thought.trim() : ''
    const tools = Array.isArray(turn.tools) ? turn.tools : []
    const plans = Array.isArray(turn.plans) ? turn.plans : []
    const resources = Array.isArray(turn.resources) ? turn.resources : []
    const stopReason = typeof turn.stopReason === 'string' && STORED_STOP_REASONS.has(turn.stopReason)
      ? turn.stopReason
      : undefined
    // A normal-ended turn that produced no text, image or displayable activity
    // has nothing to store; interrupted turns still record their bounded stop
    // reason so offline history shows why the reply stopped.
    if (text === '' && !hasImages && thought === '' && tools.length === 0
      && plans.length === 0 && resources.length === 0 && stopReason === undefined) return
    if (hasImages) text = text === '' ? '[image]' : `${text}\n[image]`
    this.#recordHistory('assistant', text, {
      thought: thought === '' ? undefined : turn.thought,
      tools: tools.length === 0 ? undefined : tools,
      plans: plans.length === 0 ? undefined : plans,
      resources: resources.length === 0 ? undefined : resources,
      usage: turn.usage ?? undefined,
      durationMs: typeof turn.durationMs === 'number' ? turn.durationMs : undefined,
      stopReason,
    })
  }

  /**
   * Summarize accumulated session stats and token usage from history entries.
   * @param {Array<object>} entries - resumed transcript entries.
   * @returns {{tokenUsage: object | null, sessionStats: object}} totals for the entries.
   */
  #summarizeHistoryStats(entries) {
    let tokenUsage = null
    let sessionStats = emptySessionStats()
    for (const entry of entries) {
      if (entry?.kind !== 'agent') continue
      sessionStats = accumulateSessionStats(sessionStats, entry)
      const usage = normalizePromptUsage(entry.usage)
      if (usage !== null) tokenUsage = accumulateTokenUsage(tokenUsage, usage)
    }
    return { tokenUsage, sessionStats }
  }

  /**
   * Record one notice key; notices never invent a conversation of their own.
   * @param {string} text - stable notice key.
   * @returns {void}
   */
  #persistNotice(text) {
    if (this.#history === null || this.#historyTarget === null) return
    this.#recordHistory('notice', text)
  }

  /**
   * Publish one agent-reported session title and mirror it into stored history.
   *
   * `null` clears the title, matching `session_info_update`. A record that does
   * not exist yet keeps the title on the in-memory target, so the first stored
   * row is created with the agent's latest title instead of a stale one.
   * @param {string | null} value - reported title, or null to clear it.
   * @returns {void}
   */
  #setSessionTitle(value) {
    const next = value === null ? null : boundedString(value, MAX_SESSION_TITLE)
    if (next === this.#state.sessionTitle) return
    this.#state.sessionTitle = next
    const target = this.#historyTarget
    const history = this.#history
    if (target !== null) {
      target.nativeTitle = next
      if (history !== null) {
        try {
          const pending = history.updateTitle({
            project: target.project,
            nativeSessionId: target.nativeSessionId,
            title: next,
          })
          Promise.resolve(pending).catch(() => {})
        } catch {
          // A failing title write never takes the conversation down.
        }
      }
    }
    this.#bump()
  }

  /**
   * Queue one history append against the current target. The store is
   * fail-soft, so persistence errors never reach the page.
   * @param {'user' | 'assistant' | 'notice'} role - stored role.
   * @param {string} text - stored text.
   * @param {{thought?: string, tools?: unknown[], plans?: unknown[], resources?: unknown[]}} [extras] - bounded display facts for an assistant row.
   * @returns {void}
   */
  #recordHistory(role, text, extras = {}) {
    const target = this.#historyTarget
    const history = this.#history
    if (target === null || history === null) return
    const input = {
      project: target.project,
      nativeSessionId: target.nativeSessionId,
      nativeTitle: target.nativeTitle,
      additionalDirectories: target.additionalDirectories,
      text,
      ...extras,
    }
    try {
      const pending = role === 'user'
        ? history.appendUser(input)
        : role === 'assistant' ? history.appendAssistant(input) : history.appendNotice(input)
      Promise.resolve(pending).catch(() => {})
    } catch {
      // A failing history write never takes the conversation down.
    }
  }

  #publishCard(kind) {
    const queue = this.#pendingCards[kind]
    this.#state[kind] = queue.length ? { ...queue[0].card, queuedCount: queue.length - 1 } : null
    this.#bump()
  }

  #enqueueCard(kind, rpcId, child, card) {
    if (child) {
      card.sourceSessionId = child.sessionId
      card.sourceTitle = child.title
    }
    this.#pendingCards[kind].push({ rpcId, turn: this.#agentTurn, card })
    this.#publishCard(kind)
  }

  // ACP v1 cancellation targets exactly one session. Descendants can still
  // be working after the parent finishes; only connection teardown drains all.
  #cancelSessionCards(sessionId, reason) {
    this.#cancelCards(reason, ({ card }) => (card.sourceSessionId ?? this.#state.sessionId) === sessionId)
  }

  #cancelCards(reason, matches = () => true) {
    for (const kind of ['permission', 'elicitation']) {
      const queue = this.#pendingCards[kind]
      const removed = queue.filter(matches)
      if (!removed.length) continue
      this.#pendingCards[kind] = queue.filter(item => !matches(item))
      for (const item of removed) {
        if (kind === 'permission') this.#resolvePermission(item, null, reason)
        else this.#resolveElicitation(item, 'cancel', null, reason)
      }
      this.#publishCard(kind)
    }
  }

  #answerPermission(optionId, reason) {
    if (this.#agentTurn !== null) this.#agentTurn.lastActivityAt = Date.now()
    this.#resolvePermission(this.#pendingCards.permission.shift(), optionId, reason)
    this.#publishCard('permission')
  }

  #resolvePermission({ rpcId, turn, card }, optionId, reason) {
    this.#connection?.respond(rpcId, optionId === null
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId } })
    this.#recordApproval(turn, card, optionId, reason)
  }

  /**
   * Append one bounded receipt to the agent turn that asked for permission.
   *
   * The receipt is frozen from the card the user actually saw: only a real
   * selected option yields `selected` with its original name/kind, while a
   * decline, a stop, a finished/failed turn, an agent exit, a disconnect or a
   * withdrawn request is recorded as `cancelled` with its own reason so it is
   * never presented as a user choice. Nothing here is persisted.
   *
   * The receipt never carries the structured diff list: no receipt UI renders
   * it, and every later snapshot would otherwise re-send the whole preview.
   * @param {object | null} turn - original turn, if still available.
   * @param {object} permission - the answered card.
   * @param {string | null} optionId - chosen option id, or null.
   * @param {string} reason - why the request resolved.
   * @returns {void}
   */
  #recordApproval(turn, permission, optionId, reason) {
    if (permission === null || turn === null || !Array.isArray(turn.approvals)) return
    const selected = optionId === null
      ? null
      : permission.options.find(option => option.optionId === optionId) ?? null
    const toolCall = { ...permission.toolCall }
    delete toolCall.diffs
    delete toolCall.diffsTruncated
    turn.approvals.push({
      id: permission.id,
      ...(permission.sourceSessionId ? { sourceSessionId: permission.sourceSessionId, sourceTitle: permission.sourceTitle } : {}),
      turnId: turn.id,
      at: Date.now(),
      toolCall,
      outcome: selected === null ? 'cancelled' : 'selected',
      option: selected === null ? null : { optionId: selected.optionId, name: selected.name, kind: selected.kind },
      reason: selected === null ? reason : 'user-selected',
    })
    if (turn.approvals.length > MAX_TURN_APPROVALS) {
      turn.approvals.splice(0, turn.approvals.length - MAX_TURN_APPROVALS)
    }
  }

  /**
   * Answer one pending `elicitation/create` request and record its live-only receipt.
   * @param {'accept' | 'decline' | 'cancel'} action - elicitation outcome action.
   * @param {Record<string, unknown> | null} content - validated answer values when accepted.
   * @param {string} reason - why the prompt resolved.
   * @returns {void}
   */
  #answerElicitation(action, content, reason) {
    if (this.#agentTurn !== null) this.#agentTurn.lastActivityAt = Date.now()
    this.#resolveElicitation(this.#pendingCards.elicitation.shift(), action, content, reason)
    this.#publishCard('elicitation')
  }

  #resolveElicitation({ rpcId, turn, card }, action, content, reason) {
    // URL mode never carries content: acceptance is only consent to open.
    this.#connection?.respond(rpcId, action === 'accept' && card.mode !== 'url'
      ? { action, content: content ?? {} } : { action })
    this.#recordElicitation(turn, card, action, content, reason)
  }

  /**
   * Append one bounded live-only receipt for a settled elicitation card.
   * @param {object | null} turn - originating turn.
   * @param {object | null} elicitation - the card shown to the user.
   * @param {'accept' | 'decline' | 'cancel'} action - settled action.
   * @param {Record<string, unknown> | null} content - submitted answers.
   * @param {string} reason - resolution reason.
   * @returns {void}
   */
  #recordElicitation(turn, elicitation, action, content, reason) {
    if (elicitation === null || turn === null || !Array.isArray(turn.elicitations)) return
    let summary = null
    if (action === 'accept' && content !== null && typeof content === 'object' && Array.isArray(elicitation.fields)) {
      const parts = []
      for (const field of elicitation.fields) {
        if (!Object.prototype.hasOwnProperty.call(content, field.name)) continue
        const value = content[field.name]
        if (field.kind === 'single_select') {
          const match = field.options.find(option => option.value === value)
          parts.push(match ? match.title : String(value))
        } else if (field.kind === 'multi_select' && Array.isArray(value)) {
          const labels = value.map(item => field.options.find(option => option.value === item)?.title ?? String(item))
          parts.push(labels.join(', '))
        } else {
          parts.push(String(value))
        }
      }
      summary = boundedString(parts.join(' · '), MAX_ELICITATION_TITLE)
    }
    const receipt = {
      id: elicitation.id,
      ...(elicitation.sourceSessionId ? { sourceSessionId: elicitation.sourceSessionId, sourceTitle: elicitation.sourceTitle } : {}),
      turnId: turn.id,
      at: Date.now(),
      message: elicitation.message,
      action,
      summary,
      reason: action === 'accept' ? (elicitation.mode === 'url' ? 'user-opened' : 'user-answered') : reason,
    }
    if (elicitation.mode === 'url') {
      // The live-only receipt keeps the full hostname (never a shortened form)
      // and the opaque id that `elicitation/complete` must match. The path and
      // query stay out of the receipt: only the card needs the full address.
      receipt.mode = 'url'
      receipt.elicitationId = elicitation.elicitationId
      receipt.host = elicitation.host
      // A completion notification may arrive while the card still waits (the
      // user finished the flow elsewhere). Only an accepted URL can carry that
      // fact: a decline or cancel is never presented as a completed resource.
      receipt.completed = action === 'accept' && elicitation.completed === true
    }
    turn.elicitations.push(receipt)
    if (turn.elicitations.length > MAX_TURN_ELICITATIONS) {
      turn.elicitations.splice(0, turn.elicitations.length - MAX_TURN_ELICITATIONS)
    }
  }

  /**
   * Mark one URL elicitation completed from the agent's own notification.
   *
   * Only a URL this connection showed is eligible, and matching is by the
   * opaque `elicitationId` the agent supplied. A matching notification for a
   * card that is still waiting marks the card; otherwise the live-only receipt
   * that recorded the user's consent is marked. Unknown, replayed and
   * never-consented ids are ignored, and no HTTP request, callback relay or
   * automatic consent ever happens here.
   * @param {string} elicitationId - opaque id from `elicitation/complete`.
   * @returns {void}
   */
  #completeElicitation(elicitationId) {
    const pending = this.#pendingCards.elicitation.find(({ card }) => card.mode === 'url' && card.elicitationId === elicitationId)?.card
    if (pending) {
      if (pending.completed === true) return
      pending.completed = true
      this.#publishCard('elicitation')
      return
    }
    const transcript = this.#state.viewingHistory !== null && this.#liveTranscript !== null
      ? this.#liveTranscript
      : this.#state.transcript
    for (let turnIndex = transcript.length - 1; turnIndex >= 0; turnIndex -= 1) {
      const receipts = transcript[turnIndex]?.elicitations
      if (!Array.isArray(receipts)) continue
      for (let receiptIndex = receipts.length - 1; receiptIndex >= 0; receiptIndex -= 1) {
        const receipt = receipts[receiptIndex]
        if (receipt.mode !== 'url' || receipt.elicitationId !== elicitationId) continue
        if (receipt.completed === true) return
        // Without explicit consent there was no out-of-band interaction to
        // complete, so a notification cannot turn a decline into a success.
        if (receipt.action !== 'accept') return
        receipt.completed = true
        this.#bump()
        return
      }
    }
  }

  /**
   * Present one live ACP notice.
   *
   * A notice is fire-and-forget information for the user, not session
   * history: it stays in the live transcript, is bounded by count and text,
   * and is never handed to the DSH-side store. A malformed payload (missing
   * severity or title) is dropped whole instead of guessed at.
   * @param {object} update - ACP `notice` session update.
   * @returns {void}
   */
  #onNotice(update) {
    const notice = normalizeNotice(update)
    if (notice === null) return
    this.#appendAcpNotice({
      id: `acp-notice-${++this.#entrySeed}`,
      kind: 'acp-notice',
      severity: notice.severity,
      title: notice.title,
      description: notice.description,
      at: Date.now(),
    })
    this.#bump()
  }

  /**
   * Apply one ID-addressed compaction update or summary chunk.
   *
   * The first update for an id fixes the entity's transcript position; any
   * later update patches that same row in place. `summary`, `error` and
   * `_meta` follow the protocol's patch semantics: an omitted field is left
   * unchanged, `null` clears it, and a concrete value replaces it. Everything
   * retained is bounded, and a malformed field rejects only its own update.
   * @param {object} update - ACP `compaction_update` or `compaction_summary_chunk`.
   * @returns {void}
   */
  #onCompaction(update) {
    const compactionId = typeof update.compactionId === 'string' ? update.compactionId.trim() : ''
    if (compactionId === '' || compactionId.length > MAX_COMPACTION_ID) return
    if (update.sessionUpdate === 'compaction_summary_chunk') {
      this.#onCompactionChunk(compactionId, update)
      return
    }
    const status = typeof update.status === 'string' ? boundedString(update.status, MAX_COMPACTION_STATUS) : null
    if (status === null) return
    let summary = null
    if (Object.prototype.hasOwnProperty.call(update, 'summary')) {
      if (update.summary === null) {
        summary = { blocks: [], truncated: false }
      } else {
        summary = normalizeCompactionSummary(update.summary)
        if (summary === null) return
      }
    }
    let hasError = false
    let error = null
    if (Object.prototype.hasOwnProperty.call(update, 'error')) {
      if (update.error === null) {
        hasError = true
      } else if (typeof update.error === 'string') {
        hasError = true
        error = boundedDetail(redact(update.error), MAX_COMPACTION_ERROR)
      } else {
        return
      }
    }
    let hasMeta = false
    let meta = null
    if (Object.prototype.hasOwnProperty.call(update, '_meta')) {
      if (update._meta === null) {
        hasMeta = true
      } else {
        const bounded = boundedCompactionMeta(update._meta)
        if (bounded === null) return
        hasMeta = true
        meta = bounded
      }
    }
    let entry = this.#compactions.get(compactionId)
    if (entry === undefined) {
      entry = this.#createCompaction(compactionId)
      if (entry === null) return
    }
    this.#markProtocolCompaction()
    entry.status = status
    if (summary !== null) {
      entry.summary = summary.blocks
      entry.truncated = summary.truncated
    }
    if (hasError) entry.error = error
    if (hasMeta) entry.meta = meta
    entry.closedBy = null
    entry.updatedAt = Date.now()
    this.#bump()
  }

  /**
   * Append one summary chunk to its compaction, creating an in-progress entity
   * for a first-seen id exactly as the protocol specifies.
   * @param {string} compactionId - agent-owned compaction id.
   * @param {{content?: unknown, [key: string]: unknown}} update - chunk update.
   * @returns {void}
   */
  #onCompactionChunk(compactionId, update) {
    const block = normalizeCompactionBlock(update.content)
    if (block === null) return
    let entry = this.#compactions.get(compactionId)
    if (entry === undefined) {
      entry = this.#createCompaction(compactionId)
      if (entry === null) return
    }
    this.#markProtocolCompaction()
    appendCompactionBlock(entry, block)
    entry.updatedAt = Date.now()
    this.#bump()
  }

  /**
   * Reset client-side compaction inference trackers when the session or model
   * boundary changes so unrelated readings are never compared.
   * @returns {void}
   */
  #resetCompactionTracking() {
    if (this.#pendingManualCompaction !== null) {
      this.#pendingManualCompaction.entry.awaitingUsage = false
      this.#pendingManualCompaction.entry.updatedAt = Date.now()
    }
    this.#usageBaseline = null
    this.#pendingManualCompaction = null
    this.#protocolCompactionPendingDrop = false
  }

  /**
   * Record that the agent itself reported compaction over ACP, so the client
   * does not emit a duplicate inferred compaction card for the same drop.
   * @returns {void}
   */
  #markProtocolCompaction() {
    this.#protocolCompactionPendingDrop = true
    if (this.#pendingManualCompaction !== null) {
      this.#pendingManualCompaction.entry.awaitingUsage = false
      this.#pendingManualCompaction = null
    }
    const active = this.#activePromptRecord()
    if (active !== null) active.sawProtocolCompaction = true
  }

  /**
   * Locate the running prompt record for the current agent segment, if any.
   * @returns {object | null} active record or null.
   */
  #activePromptRecord() {
    if (this.#promptGroup === null || this.#agentTurn === null) return null
    return this.#promptGroup.records.find(record => record.segment === this.#agentTurn) ?? null
  }

  /**
   * Append a client-inferred compaction card when `agy acp` compacts silently
   * without emitting `compaction_update`. Live-only: never persisted to history.
   * @param {{trigger: 'manual' | 'auto', beforeTokens: number | null, afterTokens: number | null, durationMs: number | null, awaitingUsage?: boolean}} details - observed compaction metrics.
   * @returns {object | null} created row, or null when the compaction cap is reached.
   */
  #appendInferredCompaction({ trigger, beforeTokens, afterTokens, durationMs, awaitingUsage = false }) {
    const compactionId = `inferred-compaction-${++this.#entrySeed}`
    const entry = this.#createCompaction(compactionId)
    if (entry === null) return null
    entry.status = 'completed'
    entry.inferred = true
    entry.trigger = trigger
    entry.beforeTokens = beforeTokens
    entry.afterTokens = afterTokens
    entry.durationMs = durationMs
    entry.awaitingUsage = awaitingUsage === true
    return entry
  }

  /**
   * Inspect one incoming `usage_update` against the active session baseline to
   * complete a pending manual `/compact` card or detect silent auto-compaction.
   * @param {{used: number, size: number}} usage - normalized ACP usage update.
   * @returns {void}
   */
  #onUsageUpdate(usage) {
    const prevUsed = this.#usageBaseline
    this.#state.usage = usage
    this.#usageBaseline = usage.used
    const active = this.#activePromptRecord()
    const now = Date.now()

    if (this.#pendingManualCompaction !== null) {
      const pending = this.#pendingManualCompaction
      const before = pending.beforeTokens ?? prevUsed
      if (before !== null && isInferredCompactionDrop(before, usage.used, { pendingManual: true })) {
        pending.entry.beforeTokens = before
        pending.entry.afterTokens = usage.used
        pending.entry.awaitingUsage = false
        pending.entry.updatedAt = now
        this.#pendingManualCompaction = null
        if (active !== null) active.sawInferredCompaction = true
        return
      }
      if (before === null && usage.used > 0) {
        pending.entry.afterTokens = usage.used
        pending.entry.awaitingUsage = false
        pending.entry.updatedAt = now
        this.#pendingManualCompaction = null
        if (active !== null) active.sawInferredCompaction = true
        return
      }
      return
    }

    if (prevUsed === null) return
    const manualInTurn = active?.compactCommand !== null && active?.compactCommand !== undefined
    if (!isInferredCompactionDrop(prevUsed, usage.used, { pendingManual: manualInTurn })) return

    if (this.#protocolCompactionPendingDrop === true || active?.sawProtocolCompaction === true) {
      this.#protocolCompactionPendingDrop = false
      return
    }

    const durationMs = active?.compactCommand?.bare === true
      ? Math.max(0, now - active.segment.at)
      : null
    this.#appendInferredCompaction({
      trigger: manualInTurn ? 'manual' : 'auto',
      beforeTokens: prevUsed,
      afterTokens: usage.used,
      durationMs,
      awaitingUsage: false,
    })
    if (active !== null) active.sawInferredCompaction = true
  }

  /**
   * Create the bounded row for one compaction at its first-seen position.
   * @param {string} compactionId - agent-owned compaction id.
   * @returns {object | null} new row, or null when the session already keeps the maximum.
   */
  #createCompaction(compactionId) {
    if (this.#compactions.size >= MAX_COMPACTIONS) return null
    const entry = {
      id: `compaction-${++this.#entrySeed}`,
      kind: 'compaction',
      compactionId,
      status: 'in_progress',
      summary: [],
      error: null,
      meta: null,
      truncated: false,
      closedBy: null,
      at: Date.now(),
      updatedAt: Date.now(),
    }
    this.#compactions.set(compactionId, entry)
    this.#appendLiveEntry(entry)
    return entry
  }

  /**
   * Append one row to whichever transcript the page is currently showing.
   *
   * A live notice or compaction that arrives while a read-only history view is
   * open belongs to the restored live transcript, never to the stored view.
   * @param {object} entry - transcript row.
   * @returns {void}
   */
  #appendLiveEntry(entry) {
    if (this.#state.viewingHistory !== null && this.#liveTranscript !== null) {
      this.#liveTranscript.push(entry)
      trimTranscript(this.#liveTranscript)
      return
    }
    this.#state.transcript.push(entry)
    this.#trimTranscript()
  }

  /**
   * Append one live ACP notice, dropping the oldest notice at the count cap.
   * @param {object} entry - notice row.
   * @returns {void}
   */
  #appendAcpNotice(entry) {
    const transcript = this.#state.viewingHistory !== null && this.#liveTranscript !== null
      ? this.#liveTranscript
      : this.#state.transcript
    let count = 0
    for (const item of transcript) {
      if (item.kind === 'acp-notice') count += 1
    }
    if (count >= MAX_LIVE_NOTICES) {
      const oldest = transcript.findIndex(item => item.kind === 'acp-notice')
      if (oldest >= 0) transcript.splice(oldest, 1)
    }
    transcript.push(entry)
    trimTranscript(transcript)
  }

  /**
   * Give every still-open compaction a terminal state when the agent goes away.
   * @param {'disconnected' | 'agent-exited'} reason - why no further update can arrive.
   * @returns {boolean} whether any row changed.
   */
  #closeOpenCompactions(reason) {
    let changed = false
    const now = Date.now()
    for (const entry of this.#compactions.values()) {
      if (entry.status !== 'in_progress') continue
      entry.status = 'cancelled'
      entry.closedBy = reason
      entry.updatedAt = now
      changed = true
    }
    return changed
  }

  /**
   * Route one agent notification.
   * @param {string} method - notification method.
   * @param {unknown} params - notification parameters.
   * @param {string} [override] - CLI auto-compaction override at launch.
   * @returns {void}
   */
  /**
   * Settle an autonomous post-`end_turn` background follow-up turn once updates
   * quiet down or another lifecycle event takes over.
   * @param {{persist?: boolean, bump?: boolean}} [options] - settlement behavior.
   * @returns {void}
   */
  #settleBackgroundTurn({ persist = true, bump = true } = {}) {
    clearTimeout(this.#backgroundTurnTimer)
    this.#backgroundTurnTimer = null
    const turn = this.#backgroundTurn
    if (turn === null) return
    this.#backgroundTurn = null
    turn.streaming = false
    turn.stopReason = 'end_turn'
    turn.durationMs = Math.max(0, Date.now() - turn.at)
    if (persist) this.#persistAssistantTurn(turn)
    if (this.#state.phase === 'ready') this.#armIdleTimer()
    if (bump) this.#bump()
  }

  /**
   * Arm or refresh the quiet-period timer for an autonomous daemon follow-up
   * turn, because `agy acp` emits no end-of-turn marker after `end_turn` (#2815).
   * @returns {void}
   */
  #touchBackgroundTurn() {
    if (this.#backgroundTurn === null) return
    this.#backgroundTurn.lastActivityAt = Date.now()
    this.#clearIdleTimer()
    clearTimeout(this.#backgroundTurnTimer)
    const settleMs = Number.isFinite(this.#config.backgroundTurnSettleMs) && this.#config.backgroundTurnSettleMs > 0
      ? this.#config.backgroundTurnSettleMs
      : DEFAULT_BACKGROUND_TURN_SETTLE_MS
    this.#backgroundTurnTimer = setTimeout(() => {
      this.#backgroundTurnTimer = null
      this.#settleBackgroundTurn({ persist: true, bump: true })
    }, settleMs)
    this.#backgroundTurnTimer.unref?.()
  }

  /**
   * Create or return the active autonomous background follow-up turn when
   * `agy acp` streams updates after a daemon task finishes post-`end_turn`.
   * @returns {object | null} target turn, or null when not ready.
   */
  #ensureBackgroundTurn() {
    if (this.#state.phase !== 'ready' || this.#state.sessionId === null) return null
    if (this.#backgroundTurn !== null) {
      this.#touchBackgroundTurn()
      return this.#backgroundTurn
    }
    const now = Date.now()
    const turn = {
      id: `agent-${++this.#entrySeed}`,
      kind: 'agent',
      background: true,
      at: now,
      lastActivityAt: now,
      text: '',
      thought: '',
      tools: [],
      plans: [],
      resources: [],
      images: [],
      presentation: [],
      approvals: [],
      elicitations: [],
      stopReason: null,
      streaming: true,
      error: null,
    }
    this.#backgroundTurn = turn
    this.#appendLiveEntry(turn)
    this.#touchBackgroundTurn()
    return turn
  }

  /**
   * Find a tool from the latest finished agent turn so a post-`end_turn`
   * daemon completion update (`tool_call_update`) updates that tool in place.
   * @param {string} toolCallId - tool call id from the update.
   * @returns {{turn: object, tool: object} | null} matching turn and tool.
   */
  #findLatestTurnTool(toolCallId) {
    const list = this.#state.viewingHistory !== null && this.#liveTranscript !== null
      ? this.#liveTranscript
      : this.#state.transcript
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const entry = list[index]
      if (entry?.kind !== 'agent') continue
      const tool = Array.isArray(entry.tools) ? entry.tools.find(candidate => candidate.toolCallId === toolCallId) : undefined
      if (tool !== undefined) return { turn: entry, tool }
      break
    }
    return null
  }

  #onNotification(method, params, override) {
    if (method === '$/cancel_request') {
      this.#cancelCards('superseded', item => item.rpcId === params?.requestId)
      return
    }
    // ACP URL completion is its own agent notification, not a session update.
    // It only marks a URL this connection already showed as completed; an
    // unknown or already-completed `elicitationId` is ignored, per the protocol.
    if (method === 'elicitation/complete') {
      const elicitationId = typeof params === 'object' && params !== null ? params.elicitationId : null
      if (typeof elicitationId !== 'string' || elicitationId === '' || elicitationId.length > MAX_ELICITATION_ID) return
      this.#completeElicitation(elicitationId)
      return
    }
    if (method !== 'session/update') return
    if (typeof params !== 'object' || params === null) return
    const update = params.update
    if (typeof update !== 'object' || update === null) return
    // ACP v1 subagent traffic names its own session: `subagent_update` is sent
    // on the parent, and a session-directed message may be sent on the root or
    // on an announced child. Both are handled before the root-session filter.
    if (update.sessionUpdate === 'subagent_update') {
      this.#onSubagentUpdate(params.sessionId, update)
      return
    }
    if (update.sessionUpdate === 'session_message' || update.sessionUpdate === 'session_message_chunk') {
      this.#onSessionMessage(params.sessionId, update)
      return
    }
    // Command announcements do not depend on a running turn and may precede
    // the `session/new` response, so they are handled before both filters.
    if (update.sessionUpdate === 'available_commands_update') {
      this.#onCommands(params.sessionId, update)
      return
    }
    // Session metadata is likewise independent of a turn. A title can arrive
    // before the `session/new` response names the session, so hold it until
    // connect adopts that session id instead of dropping it.
    if (update.sessionUpdate === 'session_info_update') {
      const title = update.title === null ? null
        : typeof update.title === 'string' ? update.title : undefined
      if (title === undefined) return
      if (this.#state.sessionId === null) {
        if (this.#state.phase !== 'connecting' || typeof params.sessionId !== 'string') return
        if (this.#pendingSessionTitle !== null && this.#pendingSessionTitle.sessionId !== params.sessionId) return
        this.#pendingSessionTitle = { sessionId: params.sessionId, title }
        return
      }
      if (params.sessionId === this.#state.sessionId) {
        this.#setSessionTitle(title)
        return
      }
      if (this.#forkRequest !== null && typeof params.sessionId === 'string' && !this.#subagents.has(params.sessionId)) {
        if (this.#forkRequest.pendingTitle.size < 8 || this.#forkRequest.pendingTitle.has(params.sessionId)) {
          this.#forkRequest.pendingTitle.set(params.sessionId, title === null ? null : boundedString(title, MAX_SESSION_TITLE))
        }
      }
      return
    }
    if (params.sessionId !== this.#state.sessionId) {
      if (this.#forkRequest !== null && typeof params.sessionId === 'string' && !this.#subagents.has(params.sessionId)) {
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)
          && (this.#forkRequest.pendingOptions.size < 8 || this.#forkRequest.pendingOptions.has(params.sessionId))) {
          this.#forkRequest.pendingOptions.set(params.sessionId, update.configOptions)
        }
        return
      }
      // A known child's own updates never enter the root transcript; only the
      // bounded activity facts the runtime panel shows are kept.
      this.#onChildUpdate(params.sessionId, update)
      return
    }
    // Live, non-turn updates keep their own switch so the turn transcript
    // branch below stays untouched: a notice is shown once and never stored,
    // while a compaction is one entity upserted by its agent-owned id at the
    // timeline position of its first update.
    switch (update.sessionUpdate) {
      case 'notice':
        this.#onNotice(update)
        return
      case 'compaction_update':
      case 'compaction_summary_chunk':
        this.#onCompaction(update)
        return
      default:
        break
    }
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.#replaceLiveOptions(update.configOptions)
      this.#optionUpdate++
      this.#bump()
      return
    }
    if (update.sessionUpdate === 'current_mode_update') {
      const modeId = typeof update.currentModeId === 'string' ? update.currentModeId : ''
      const mode = this.#state.options.find(option => option.kind === 'mode')
      if (modeId === '' || mode === undefined) return
      if (!mode.choices.some(choice => choice.value === modeId)) return
      if (mode.currentValue === modeId) return
      mode.currentValue = modeId
      this.#bump()
      return
    }
    if (update.sessionUpdate === 'usage_update') {
      const usage = normalizeUsageUpdate(update, new Date().toISOString(), override)
      if (usage === null) return
      this.#onUsageUpdate(usage)
      if (this.#agentTurn !== null) this.#agentTurn.lastActivityAt = Date.now()
      else if (this.#backgroundTurn !== null) this.#touchBackgroundTurn()
      this.#bump()
      return
    }
    let turn = this.#agentTurn
    if (turn === null) {
      if (this.#state.phase !== 'ready') return
      if (update.sessionUpdate === 'tool_call_update') {
        const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
        const existing = id === '' ? null : (this.#backgroundTurn?.tools.find(candidate => candidate.toolCallId === id)
          ? { turn: this.#backgroundTurn, tool: this.#backgroundTurn.tools.find(candidate => candidate.toolCallId === id) }
          : this.#findLatestTurnTool(id))
        if (existing !== null) {
          turn = existing.turn
          if (turn === this.#backgroundTurn) this.#touchBackgroundTurn()
          else this.#armIdleTimer()
        } else {
          return
        }
      } else if (update.sessionUpdate === 'agent_message_chunk'
        || update.sessionUpdate === 'agent_thought_chunk'
        || update.sessionUpdate === 'tool_call'
        || update.sessionUpdate === 'plan'
        || update.sessionUpdate === 'plan_update'
        || update.sessionUpdate === 'plan_removed') {
        turn = this.#ensureBackgroundTurn()
        if (turn === null) return
      } else {
        return
      }
    } else {
      turn.lastActivityAt = Date.now()
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const messageId = typeof update.messageId === 'string' && update.messageId.trim() !== '' && update.messageId.length <= 512
          ? update.messageId
          : null
        if (messageId !== null && supportsTurnFork(this.#state)) turn.forkMessageId = messageId
        const content = update.content
        if (content?.type === 'text' && typeof content.text === 'string') {
          const start = turn.text.length
          turn.text = capText(turn.text + content.text)
          if (turn.text.length > start) {
            const last = turn.presentation?.at(-1)
            if (last?.kind === 'text' && last.message === messageId) last.end = turn.text.length
            else pushPresentation(turn, { kind: 'text', start, end: turn.text.length, message: messageId })
          }
        } else if (content?.type === 'image' && typeof content.data === 'string' && typeof content.mimeType === 'string') {
          if (turn.images.length < MAX_TURN_IMAGES) {
            pushPresentation(turn, { kind: 'image', index: turn.images.length })
            turn.images.push({ mimeType: content.mimeType, data: content.data })
          }
        } else if (content?.type === 'resource_link' || content?.type === 'resource') {
          // A resource is display content, never a file access request: keep
          // only bounded metadata and a short text preview, and never fetch or
          // store the referenced bytes.
          const resource = normalizeMessageResource(content)
          if (resource !== null) {
            const last = turn.resources.at(-1)?.presentationIndex ?? -1
            resource.presentationIndex = last + 1
            pushPresentation(turn, { kind: 'resource', index: resource.presentationIndex })
            turn.resources.push(resource)
          }
        }
        boundTurn(turn)
        this.#bump()
        return
      }
      case 'agent_thought_chunk': {
        const messageId = typeof update.messageId === 'string' && update.messageId.trim() !== '' && update.messageId.length <= 512
          ? update.messageId
          : null
        if (messageId !== null && supportsTurnFork(this.#state)) turn.forkMessageId = messageId
        const content = update.content
        if (content?.type === 'text' && typeof content.text === 'string') {
          turn.thought = capText(turn.thought + content.text)
          this.#bump()
        }
        return
      }
      case 'tool_call': {
        const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
        if (id === '') return
        const at = Date.now()
        const diffs = collectToolDiffs(update.content)
        const tool = {
          toolCallId: id,
          title: boundedString(update.title, MAX_PERMISSION_TITLE) ?? '',
          kind: boundedString(update.kind, MAX_PERMISSION_KIND),
          status: boundedString(update.status, MAX_PERMISSION_KIND),
          locations: normalizeToolLocations(update.locations),
          detail: boundedDetail(toolContentText(update.content), MAX_TOOL_DETAIL),
          diffs: diffs.diffs,
          startedAt: at,
          updatedAt: at,
        }
        if (diffs.truncated) tool.diffsTruncated = true
        const sessionRefs = collectToolSessionRefs(update.content)
        if (sessionRefs.length > 0) tool.subagentSessionId = sessionRefs[0]
        const subagent = normalizeSubagentLaunch(update.title, update.rawInput)
        if (subagent !== null) tool.subagent = subagent
        const autoReview = normalizeAutoReview(update._meta)
        if (autoReview !== null) tool.autoReview = autoReview
        turn.tools.push(tool)
        if (this.#protocolPlanTurn !== turn) {
          const toolPlan = normalizeToolCallPlan(update.title, update.rawInput)
          if (toolPlan !== null) applyPlanUpdate(turn.plans, toolPlan, at)
        }
        pushPresentation(turn, { kind: 'tool', id })
        boundTurn(turn)
        this.#bump()
        return
      }
      case 'tool_call_update': {
        const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
        const tool = turn.tools.find(candidate => candidate.toolCallId === id)
        if (tool === undefined) return
        const before = tool.title
        const title = boundedString(update.title, MAX_PERMISSION_TITLE)
        if (title !== null) tool.title = title
        if (typeof update.kind === 'string') tool.kind = boundedString(update.kind, MAX_PERMISSION_KIND)
        if (typeof update.status === 'string') tool.status = boundedString(update.status, MAX_PERMISSION_KIND)
        if (Array.isArray(update.locations)) tool.locations = normalizeToolLocations(update.locations)
        if (Array.isArray(update.content)) {
          tool.detail = boundedDetail(toolContentText(update.content), MAX_TOOL_DETAIL)
          const diffs = collectToolDiffs(update.content)
          tool.diffs = diffs.diffs
          if (diffs.truncated) tool.diffsTruncated = true
          else delete tool.diffsTruncated
          const sessionRefs = collectToolSessionRefs(update.content)
          if (sessionRefs.length > 0) tool.subagentSessionId = sessionRefs[0]
        }
        const at = Date.now()
        tool.updatedAt = at
        if (tool.subagent === undefined) {
          // `rawInput` may arrive on a later update, and a rename must not hide
          // the launch-shaped title the first notification carried.
          const subagent = normalizeSubagentLaunch(before, update.rawInput)
            ?? normalizeSubagentLaunch(tool.title, update.rawInput)
          if (subagent !== null) tool.subagent = subagent
        }
        if (this.#protocolPlanTurn !== turn && update.rawInput !== undefined) {
          const toolPlan = normalizeToolCallPlan(before, update.rawInput)
            ?? normalizeToolCallPlan(tool.title, update.rawInput)
          if (toolPlan !== null) applyPlanUpdate(turn.plans, toolPlan, at)
        }
        const autoReview = normalizeAutoReview(update._meta)
        if (autoReview !== null) tool.autoReview = autoReview
        boundTurn(turn)
        this.#bump()
        return
      }
      case 'plan':
      case 'plan_update': {
        // `plan` is the baseline checklist; `plan_update` is the identified
        // form this client advertises. Each one replaces the whole plan with
        // the same id, so a checklist is never merged from two sources.
        const plan = normalizePlanUpdate(update)
        if (plan === null) return
        this.#protocolPlanTurn = turn
        removePlan(turn.plans, 'update_steps')
        applyPlanUpdate(turn.plans, plan)
        boundTurn(turn)
        this.#bump()
        return
      }
      case 'plan_removed': {
        removePlan(turn.plans, update.planId)
        boundTurn(turn)
        this.#bump()
        return
      }
      default:
        // Unknown future update kinds stay with the agent; this client ignores
        // them rather than inventing a meaning or a transcript row.
        return
    }
  }

  /**
   * Register or patch one child session announced by its immediate parent.
   *
   * The outer id names the parent (the root session or an announced child);
   * the payload names the child it owns. Only that parent may announce or
   * patch a child, and an association never moves. Before `session/new`
   * answers, announcements are held and applied when the root id is adopted.
   * @param {unknown} parentSessionId - outer `params.sessionId`.
   * @param {object} update - `subagent_update` payload.
   * @returns {void}
   */
  #onSubagentUpdate(parentSessionId, update) {
    const parentId = sessionIdValue(parentSessionId, MAX_SUBAGENT_ID)
    const childId = sessionIdValue(update.sessionId, MAX_SUBAGENT_ID)
    if (parentId === null || childId === null) return
    if (this.#state.sessionId === null) {
      if (this.#state.phase !== 'connecting') return
      this.#pendingSubagents.push({ parentSessionId: parentId, update })
      if (this.#pendingSubagents.length > MAX_SUBAGENT_SESSIONS * 2) this.#pendingSubagents.shift()
      return
    }
    this.#applySubagentUpdate(parentId, childId, update)
  }

  /**
   * Apply one announcement or patch to the known child map.
   * @param {string} parentId - immediate parent session id.
   * @param {string} childId - announced child session id.
   * @param {object} update - `subagent_update` payload.
   * @returns {void}
   */
  #applySubagentUpdate(parentId, childId, update) {
    if (parentId !== this.#state.sessionId && !this.#subagents.has(parentId)) return
    if (childId === parentId) return
    let entry = this.#subagents.get(childId)
    if (entry === undefined) {
      if (this.#subagents.size >= MAX_SUBAGENT_SESSIONS) return
      // A child has exactly one parent, and the association cannot form a
      // cycle: walk the known chain before creating the edge.
      for (let cursor = parentId, depth = 0; depth <= MAX_SUBAGENT_SESSIONS; depth += 1) {
        if (cursor === childId) return
        const parent = this.#subagents.get(cursor)
        if (parent === undefined) break
        cursor = parent.parentSessionId
      }
      entry = {
        sessionId: childId,
        parentSessionId: parentId,
        title: '',
        description: '',
        canCancel: false,
        state: null,
        stopReason: null,
        error: null,
        cwd: null,
        additionalDirectories: null,
        toolCalls: 0,
        activity: '',
        cancelRequested: false,
        updatedAt: Date.now(),
      }
      this.#subagents.set(childId, entry)
    } else if (entry.parentSessionId !== parentId) {
      // A known child cannot be moved to another parent or re-announced.
      return
    }
    if (update.title === null) entry.title = ''
    else if (typeof update.title === 'string') {
      entry.title = sanitizeSubagentText(update.title, MAX_SUBAGENT_TITLE)
    }
    if (update.description === null) entry.description = ''
    else if (typeof update.description === 'string') {
      entry.description = sanitizeSubagentText(update.description, MAX_SUBAGENT_DESCRIPTION)
    }
    if (update.capabilities === null) entry.canCancel = false
    else if (typeof update.capabilities === 'object') {
      // `cancel` is the only child mutation defined today. `{}` permits
      // nothing, so only an object marker enables it.
      const cancel = update.capabilities.cancel
      entry.canCancel = typeof cancel === 'object' && cancel !== null && !Array.isArray(cancel)
    }
    if (update.state === null) {
      entry.state = null
      entry.stopReason = null
      entry.error = null
      // A cleared snapshot no longer describes the requested cancellation.
      entry.cancelRequested = false
    } else {
      const state = normalizeChildState(update.state)
      if (state !== null) {
        entry.state = state.state
        entry.stopReason = state.stopReason
        entry.error = state.error
        if (state.state === 'idle' && state.stopReason === 'cancelled') {
          this.#cancelSessionCards(childId, 'turn-cancelled')
        }
        // A concrete state is a new snapshot; a previous cancel request no
        // longer describes it.
        entry.cancelRequested = false
      }
    }
    if (update.cwd === null) entry.cwd = null
    else if (typeof update.cwd === 'string' && isAbsolute(update.cwd) && update.cwd.length <= MAX_SUBAGENT_PATH) {
      entry.cwd = update.cwd
    }
    if (update.additionalDirectories === null) entry.additionalDirectories = null
    else if (Array.isArray(update.additionalDirectories)
      && update.additionalDirectories.length <= MAX_ADDITIONAL_DIRECTORIES
      && update.additionalDirectories.every(path => typeof path === 'string' && isAbsolute(path) && path.length <= MAX_SUBAGENT_PATH)) {
      entry.additionalDirectories = [...update.additionalDirectories]
    }
    entry.updatedAt = Date.now()
    this.#bump()
  }

  /**
   * Keep bounded activity facts for one known child's own updates.
   *
   * Child updates never enter the root transcript. Only the latest tool title
   * and a count are kept, so a busy child cannot grow the live view.
   * @param {unknown} sessionId - session the update names.
   * @param {object} update - session update payload.
   * @returns {void}
   */
  #onChildUpdate(sessionId, update) {
    if (this.#state.sessionId === null) {
      if (this.#state.phase !== 'connecting' || typeof sessionId !== 'string') return
      if (this.#pendingChildUpdates.length < MAX_SUBAGENT_SESSIONS * 8) {
        this.#pendingChildUpdates.push({ sessionId, update })
      }
      return
    }
    const entry = typeof sessionId === 'string' ? this.#subagents.get(sessionId) : undefined
    if (entry === undefined) return
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const title = sanitizeSubagentText(update.title, MAX_SUBAGENT_ACTIVITY)
    if (title !== '') entry.activity = title
    if (update.sessionUpdate === 'tool_call') entry.toolCalls = Math.min(entry.toolCalls + 1, 9999)
    entry.updatedAt = Date.now()
    this.#bump()
  }

  /**
   * Upsert one session-directed message, or append one of its chunks.
   *
   * A message belongs to the transcript named by the outer `sessionId`, which
   * must be the root or an announced child. Participants, cross-references and
   * content are patches, and chunks may arrive before, between or after the
   * upserts. The display copy is bounded by count and total characters.
   * @param {unknown} sessionId - session whose transcript owns the message.
   * @param {object} update - `session_message` or `session_message_chunk`.
   * @returns {void}
   */
  #onSessionMessage(sessionId, update) {
    const ownerId = sessionIdValue(sessionId, MAX_SUBAGENT_ID)
    if (ownerId === null) return
    if (ownerId !== this.#state.sessionId && !this.#subagents.has(ownerId)) {
      // A message may arrive in the same stdout chunk as `session/new`; hold
      // it until the announcement is adopted.
      if (this.#state.sessionId === null && this.#state.phase === 'connecting'
        && this.#pendingChildUpdates.length < MAX_SUBAGENT_SESSIONS * 8) {
        this.#pendingChildUpdates.push({ sessionId: ownerId, update })
      }
      return
    }
    const messageId = sessionIdValue(update.messageId, MAX_SESSION_MESSAGE_ID)
    if (messageId === null) return
    const key = `${ownerId}\u0000${messageId}`
    let entry = this.#sessionMessages.find(message => message.key === key)
    if (entry === undefined) {
      if (this.#sessionMessages.length >= MAX_SESSION_MESSAGES) this.#sessionMessages.shift()
      entry = {
        key,
        messageId,
        sessionId: ownerId,
        senderSessionId: null,
        recipientSessionId: null,
        senderMessageId: null,
        recipientMessageId: null,
        text: '',
        truncated: false,
        updatedAt: Date.now(),
      }
      this.#sessionMessages.push(entry)
    }
    if (update.sessionUpdate === 'session_message_chunk') {
      if (!entry.truncated) {
        const chunk = sessionMessageText(update.content)
        if (chunk.text !== '') {
          const appended = appendSessionMessageText(entry.text, chunk.text)
          entry.text = appended.text
          entry.truncated = chunk.truncated || appended.truncated
        }
      }
    } else {
      for (const field of ['senderSessionId', 'recipientSessionId', 'senderMessageId', 'recipientMessageId']) {
        if (update[field] === null) entry[field] = null
        else if (update[field] !== undefined) {
          const value = sessionIdValue(update[field], MAX_SUBAGENT_ID)
          if (value !== null) entry[field] = value
        }
      }
      if (update.content === null) {
        entry.text = ''
        entry.truncated = false
      } else if (Array.isArray(update.content)) {
        const content = sessionMessageText(update.content)
        entry.text = content.text
        entry.truncated = content.truncated
      }
    }
    entry.updatedAt = Date.now()
    this.#trimSessionMessages()
    this.#bump()
  }

  /** Drop the oldest session messages until both display caps hold. */
  #trimSessionMessages() {
    let total = 0
    for (const message of this.#sessionMessages) total += message.text.length
    while (this.#sessionMessages.length > 0
      && (this.#sessionMessages.length > MAX_SESSION_MESSAGES || total > MAX_SESSION_MESSAGE_CHARS)) {
      total -= this.#sessionMessages.shift().text.length
    }
  }

  /** Apply child announcements held while the root session id was unknown. */
  #adoptPendingSubagents() {
    const pending = this.#pendingSubagents
    this.#pendingSubagents = []
    for (const item of pending) {
      if (typeof item !== 'object' || item === null) continue
      const parentId = sessionIdValue(item.parentSessionId, MAX_SUBAGENT_ID)
      const childId = sessionIdValue(item.update?.sessionId, MAX_SUBAGENT_ID)
      if (parentId === null || childId === null) continue
      this.#applySubagentUpdate(parentId, childId, item.update)
    }
  }

  /**
   * Replay child traffic held while the root session id was unknown.
   * @param {unknown} list - `{sessionId, update}` entries in receive order.
   * @returns {void}
   */
  #adoptPendingChildUpdates(list) {
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'object' || item === null || typeof item.sessionId !== 'string') continue
      const update = item.update
      if (typeof update !== 'object' || update === null) continue
      if (update.sessionUpdate === 'session_message' || update.sessionUpdate === 'session_message_chunk') {
        this.#onSessionMessage(item.sessionId, update)
      } else {
        this.#onChildUpdate(item.sessionId, update)
      }
    }
  }

  /** Forget every child association and message when the connection changes. */
  #clearSubagents() {
    this.#subagents.clear()
    this.#sessionMessages = []
    this.#pendingSubagents = []
    this.#pendingChildUpdates = []
  }

  /**
   * Replace the command menu with one agent-advertised list.
   *
   * The protocol makes each `available_commands_update` a full replacement;
   * `[]` is therefore a legitimate clear. A non-array payload is malformed and
   * leaves the last good list visible. An update whose session id is not known
   * yet can only be the session this client is creating, so it is held until
   * `session/new` answers.
   * @param {unknown} sessionId - session the notification names.
   * @param {{availableCommands?: unknown}} update - command update payload.
   * @returns {void}
   */
  #onCommands(sessionId, update) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (!Array.isArray(update.availableCommands)) return
    const commands = normalizeCommands(update.availableCommands)
    if (this.#state.sessionId !== null) {
      if (sessionId === this.#state.sessionId) {
        this.#state.commands = commands
        this.#bump()
        return
      }
      if (this.#forkRequest !== null && !this.#subagents.has(sessionId)
        && (this.#forkRequest.pendingCommands.size < 8 || this.#forkRequest.pendingCommands.has(sessionId))) {
        this.#forkRequest.pendingCommands.set(sessionId, commands)
      }
      return
    }
    if (this.#state.phase !== 'connecting') return
    if (this.#pendingCommands !== null && this.#pendingCommands.sessionId !== sessionId) return
    this.#pendingCommands = { sessionId, commands }
  }

  /**
   * Route one agent-initiated request.
   * @param {number | string} id - JSON-RPC request id.
   * @param {string} method - requested method.
   * @param {unknown} params - request parameters.
   * @returns {unknown} a result for the agent, or DEFERRED when answered later.
   */
  #onAgentRequest(id, method, params) {
    const request = typeof params === 'object' && params !== null ? params : {}
    // Only session-less elicitation on a dedicated connection is implicit.
    // Never infer ownership from a tool id, title, or displayed launch ledger.
    const sessionId = method === 'elicitation/create' && request.sessionId === undefined
      ? this.#state.sessionId : request.sessionId
    const child = this.#subagents.get(sessionId)
    const allowed = child ? !child.cancelRequested
      : sessionId != null && sessionId === this.#state.sessionId && !this.#state.cancelRequested
    if (method === 'elicitation/create') {
      if (!allowed || this.#pendingCards.elicitation.length >= MAX_PENDING_PER_KIND) {
        this.#connection?.respond(id, { action: 'cancel' })
        return DEFERRED
      }
      const normalized = normalizeElicitationRequest(request)
      if (normalized === null) {
        this.#connection?.respondError(id, -32602, 'unsupported or invalid elicitation request')
        return DEFERRED
      }
      if (this.#agentTurn !== null) this.#agentTurn.lastActivityAt = Date.now()
      this.#enqueueCard('elicitation', id, child, {
        id: `elicitation-${randomUUID()}`,
        turnId: this.#agentTurn?.id ?? null,
        ...normalized,
      })
      return DEFERRED
    }
    if (method !== 'session/request_permission') {
      this.#connection?.respondError(id, -32601, 'method not supported by this client')
      return DEFERRED
    }
    if (!allowed || this.#pendingCards.permission.length >= MAX_PENDING_PER_KIND) {
      this.#connection?.respond(id, { outcome: { outcome: 'cancelled' } })
      return DEFERRED
    }
    const options = Array.isArray(request.options)
      ? request.options
        .filter(option => typeof option?.optionId === 'string' && option.optionId !== '')
        .map(option => ({
          optionId: option.optionId,
          name: normalizePermissionOptionName(option.name, option.optionId),
          kind: typeof option.kind === 'string' ? option.kind : null,
        }))
      : []
    if (options.length === 0) {
      this.#connection?.respond(id, { outcome: { outcome: 'cancelled' } })
      this.#appendNotice('error', 'permission-options-missing')
      return DEFERRED
    }
    const turn = this.#agentTurn
    const requestedId = typeof request.toolCall?.toolCallId === 'string' ? request.toolCall.toolCallId : ''
    // Child and parent tool-call ids may collide. Never borrow a parent diff.
    const known = !child && turn !== null && requestedId !== ''
      ? turn.tools.find(tool => tool.toolCallId === requestedId) ?? null
      : null
    if (this.#agentTurn !== null) this.#agentTurn.lastActivityAt = Date.now()
    this.#enqueueCard('permission', id, child, {
      // Opaque per request, not a local counter: when the plugin instance is
      // replaced its counter restarts, and an old page's card can still be
      // waiting, so a counter would hand the new card the id the old one holds.
      id: `approval-${randomUUID()}`,
      turnId: turn === null ? null : turn.id,
      toolCall: normalizePermissionToolCall(request.toolCall, known, request._meta),
      options,
    })
    return DEFERRED
  }

  /**
   * Observe the agent process leaving while a conversation is live.
   * @param {{code: number | null, signal: string | null, stderr: string}} exit - exit details.
   * @returns {void}
   */
  #onExit(exit) {
    if (this.#state.phase === 'idle') return
    this.#clearIdleTimer()
    this.#settleBackgroundTurn({ persist: true, bump: false })
    this.#abortPrompts('exit')
    this.#connection = null
    this.#cancelCards('agent-exited')
    this.#optionRequest = null
    this.#forkRequest = null
    this.#renameRequest = null
    this.#pendingCommands = null
    this.#pendingSessionTitle = null
    this.#historyTarget = null
    const exitingRecord = resumableSessionOf(this.#state)
    this.#state.sessionId = null
    this.#state.sessionTitle = null
    this.#state.idleSession = null
    this.#state.lastSession = exitingRecord
    this.#state.capabilities = null
    this.#state.sessionCapabilities = null
    this.#state.agentCapabilities = null
    this.#state.directory = null
    this.#state.additionalDirectories = []
    this.#state.options = []
    this.#state.commands = []
    this.#state.cancelRequested = false
    this.#state.usage = null
    this.#resetCompactionTracking()
    this.#closeOpenCompactions('agent-exited')
    this.#clearSubagents()
    const heapCorruption = isWindowsHeapCorruptionExit(exit)
    const detail = `agent process exited (${exit.signal ?? `code ${exit.code}`})`
    this.#state.error = {
      code: heapCorruption ? 'agent-heap-corruption' : 'agent-exited',
      message: redact(exit.stderr.trim() === '' ? detail : `${detail} — ${exit.stderr.trim().slice(-400)}`),
    }
    this.#setPhase('error')
  }

  /**
   * Record one prompt's accepted user message in transcript history order.
   * A steered message waits until the preceding segment is finalized so stored
   * history keeps the same user/assistant interleaving the page shows.
   * @param {object} record - prompt group record.
   * @returns {void}
   */
  #persistRecordUser(record) {
    if (record.userPersisted === true) return
    record.userPersisted = true
    this.#persistUser(record.userText, record.userAttachments)
  }

  /**
   * Finalize one agent segment of the running logical turn.
   *
   * The segment may cover a steered prompt that resolved before another one.
   * History is still written in group order: finalizing a record stores the
   * next record's user row only after this segment's assistant row.
   * @param {object} record - settled prompt group record.
   * @returns {void}
   */
  #finalizePromptRecord(record) {
    if (record.finalized === true) return
    record.finalized = true
    const segment = record.segment
    const outcome = record.outcome ?? { ok: false, error: new Error('the agent request failed') }
    segment.streaming = false
    const now = Date.now()
    const endAt = record.splitAt !== null ? Math.min(now, record.splitAt) : now
    segment.durationMs = Math.max(0, endAt - segment.at)
    if (outcome.exited === true) {
      segment.error = 'agent-exited'
    } else if (outcome.ok === true) {
      segment.stopReason = this.#state.cancelRequested ? 'cancelled'
        : (typeof outcome.result?.stopReason === 'string' ? outcome.result.stopReason : 'unknown')
      const turnUsage = normalizePromptUsage(outcome.result?.usage)
      if (turnUsage !== null && hasNonZeroUsage(turnUsage)) {
        segment.usage = turnUsage
        this.#state.tokenUsage = accumulateTokenUsage(this.#state.tokenUsage, turnUsage)
      }
      this.#state.sessionStats = accumulateSessionStats(this.#state.sessionStats, segment)
      this.#conversationStats = { tokenUsage: this.#state.tokenUsage, sessionStats: this.#state.sessionStats }
    } else {
      const detail = classifyPromptFailure(outcome.error, record.hasAttachments)
      segment.stopReason = 'error'
      segment.error = detail.errorText
    }
    const group = this.#promptGroup
    // Both the queue and background slot summaries consult the last segment.
    // A successful steer cannot override an earlier abnormal termination.
    if (group !== null && !outcome.exited) {
      if (segment.stopReason !== 'end_turn') group.abnormalStop ??= segment.stopReason
      if (segment === this.#agentTurn) {
        if (group.failure !== null) segment.stopReason = 'error'
        else if (segment.stopReason === 'end_turn') segment.stopReason = group.abnormalStop ?? 'end_turn'
      }
    }
    if (this.#pendingManualCompaction !== null && this.#pendingManualCompaction.sourceRecord !== record) {
      this.#pendingManualCompaction.entry.awaitingUsage = false
      this.#pendingManualCompaction.entry.updatedAt = now
      this.#pendingManualCompaction = null
    }
    if (record.compactCommand?.bare === true
      && outcome.ok === true
      && segment.stopReason === 'end_turn'
      && isSilentAgentSegment(segment)
      && record.sawProtocolCompaction !== true
      && record.sawInferredCompaction !== true
      && record.hadPriorHistory === true) {
      const beforeTokens = record.preUsageUsed ?? this.#usageBaseline ?? null
      const entry = this.#appendInferredCompaction({
        trigger: 'manual',
        beforeTokens,
        afterTokens: null,
        durationMs: segment.durationMs,
        awaitingUsage: true,
      })
      if (entry !== null) {
        this.#pendingManualCompaction = { entry, beforeTokens, sourceRecord: record }
      }
    }
    if (record.sawProtocolCompaction !== true) {
      this.#protocolCompactionPendingDrop = false
    }
    this.#persistAssistantTurn(segment)
    if (group !== null) {
      const index = group.records.indexOf(record)
      const next = index >= 0 ? group.records[index + 1] : undefined
      if (next !== undefined) this.#persistRecordUser(next)
    }
  }

  /**
   * Finalize every ready segment in transcript order, then close the group.
   * The newest segment waits for every overlapping prompt to settle so late
   * updates from an earlier prompt cannot land in a finalized segment.
   * @param {object} group - prompt group being drained.
   * @returns {void}
   */
  #drainPromptRecords(group) {
    if (this.#promptGroup !== group) return
    for (const record of group.records) {
      if (record.finalized === true) continue
      if (record.settled !== true) break
      if (record.segment === this.#agentTurn && group.pending.size > 0) break
      this.#finalizePromptRecord(record)
    }
    if (group.pending.size === 0 && group.records.every(record => record.finalized === true)) {
      this.#finishPromptGroup(group.failure)
    }
  }

  /**
   * Apply one `session/prompt` outcome to its segment and group.
   * @param {object} record - record created by `send`.
   * @param {{ok: true, result: unknown} | {ok: false, error: unknown}} outcome - prompt response or rejection.
   * @returns {void}
   */
  #settlePrompt(record, outcome) {
    const group = this.#promptGroup
    if (group === null || record.settled === true || !group.records.includes(record)) return
    record.settled = true
    record.outcome = outcome
    group.pending.delete(record)
    if (!outcome.ok && group.failure === null) {
      group.failure = { error: outcome.error, hasAttachments: record.hasAttachments }
      // Keep overlapping RPCs pending until they really settle. If the agent
      // ignores cancellation the teardown watchdog retires this connection.
      if (group.pending.size > 0 && this.#connection?.live && this.#state.sessionId !== null) {
        this.#requestTurnCancellation()
      }
    }
    this.#drainPromptRecords(group)
  }

  /**
   * Clear the logical turn and publish its terminal state.
   * @param {{error: unknown, hasAttachments?: boolean} | null} [failure] - protocol failure, or null for a normal end.
   * @returns {void}
   */
  #finishPromptGroup(failure = null) {
    const group = this.#promptGroup
    if (group === null) return
    this.#promptGroup = null
    this.#agentTurn = null
    if (this.#cancelTimer !== null) {
      clearTimeout(this.#cancelTimer)
      this.#cancelTimer = null
    }
    this.#state.cancelRequested = false
    if (failure === null) {
      this.#cancelSessionCards(this.#state.sessionId, 'turn-ended')
      this.#setPhase('ready')
      return
    }
    const detail = classifyPromptFailure(failure.error, failure.hasAttachments)
    this.#cancelSessionCards(this.#state.sessionId, 'turn-failed')
    if (this.#connection === null || !this.#connection.live) {
      this.#pendingCommands = null
      this.#pendingSessionTitle = null
      this.#state.commands = []
      this.#closeOpenCompactions('agent-exited')
      this.#state.error = { code: 'agent-exited', message: redact(detail.message, MAX_TURN_ERROR) }
      this.#setPhase('error')
      return
    }
    this.#appendNotice('error', detail.noticeKey)
    this.#setPhase('ready')
  }

  /**
   * Drop the live prompt group when its connection is going away.
   * `exit` keeps the agent's own error marker and persists each segment; a
   * deliberate disconnect marks them cancelled without writing partial turns.
   * @param {'exit' | 'cancelled'} mode - terminal reason.
   * @returns {void}
   */
  #abortPrompts(mode) {
    const group = this.#promptGroup
    if (group !== null) {
      if (mode === 'exit') {
        for (const record of group.records) {
          if (record.finalized === true) continue
          record.settled = true
          record.outcome = { exited: true }
          group.pending.delete(record)
        }
        for (const record of group.records) this.#finalizePromptRecord(record)
      } else {
        const now = Date.now()
        for (const record of group.records) {
          if (record.finalized === true) continue
          record.finalized = true
          const segment = record.segment
          segment.streaming = false
          const endAt = record.splitAt !== null ? Math.min(now, record.splitAt) : now
          segment.durationMs = Math.max(0, endAt - segment.at)
          if (record.settled === true && record.outcome && record.outcome.ok === false) {
            const detail = classifyPromptFailure(record.outcome.error, record.hasAttachments)
            segment.stopReason = 'error'
            segment.error = detail.errorText
          } else {
            segment.stopReason = 'cancelled'
          }
        }
      }
    }
    this.#promptGroup = null
    this.#agentTurn = null
  }

  /**
   * Enter a terminal error phase with a message.
   * @param {string} code - stable code.
   * @param {string} message - human detail.
   * @param {string[]} [authMethods] - display-only authentication method names.
   * @returns {{ok: false, error: {code: string, message: string}}} the same failure.
   */
  #failPhase(code, message, authMethods) {
    const outcome = failure(code, message)
    if (authMethods !== undefined) outcome.error.authMethods = authMethods
    this.#pendingCommands = null
    this.#pendingSessionTitle = null
    this.#state.commands = []
    this.#state.error = outcome.error
    this.#setPhase('error')
    return outcome
  }

  /**
   * Cancel any pending ready-idle shutdown timer.
   * @returns {void}
   */
  #clearIdleTimer() {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = null
    }
  }

  /**
   * Arm the ready-idle shutdown timer when the session is connected and idle.
   * @returns {void}
   */
  #armIdleTimer() {
    this.#clearIdleTimer()
    const timeoutMs = this.#config.idleTimeoutMs
    if (this.#disposed || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    if (this.#state.phase !== 'ready' || this.#connection === null || this.#state.sessionId === null) return
    const timer = setTimeout(() => {
      if (this.#idleTimer === timer) this.#idleTimer = null
      this.#onIdleTimeout()
    }, timeoutMs)
    timer.unref?.()
    this.#idleTimer = timer
  }

  /**
   * Whether the host may stop the idle ACP child without disturbing active work.
   * @returns {boolean} true only when `ready` and no turn/permission/option/history op is running.
   */
  #canIdleDisconnect() {
    if (this.#disposed || this.#state.phase !== 'ready') return false
    if (this.#connection === null || this.#state.sessionId === null || this.#state.directory === null) return false
    if (this.#agentTurn !== null || this.#backgroundTurn !== null || this.#optionRequest !== null || this.#forkRequest !== null || this.#renameRequest !== null || this.#sessionOperation !== null) return false
    if (this.#state.permission !== null || this.#state.elicitation !== null) return false
    if ([...this.#subagents.values()].some(child => child.state && child.state !== 'idle')) return false
    // Do not send `session/close` while a daemon/background tool from the
    // latest turn is still reported active; upstream kills background tasks
    // with a misleading user-cancellation notice (#2018).
    const latestAgent = this.#state.transcript.findLast(entry => entry.kind === 'agent')
    if (Array.isArray(latestAgent?.tools) && latestAgent.tools.some(tool => {
      const status = typeof tool?.status === 'string' ? tool.status.trim().toLowerCase() : ''
      return status === 'in_progress' || status === 'running' || status === 'pending'
    })) return false
    if (this.#historyViewActive()) return false
    return true
  }

  /**
   * Suspend the idle ACP child into `idleSession` so the next prompt can
   * transparently resume it later.
   * @returns {boolean} true when the session was suspended cleanly.
   */
  #suspendIdleSession() {
    const pausedSession = resumableSessionOf(this.#state)
    if (pausedSession === null) return false
    const options = ['model', 'thought_level', 'mode'].flatMap(kind => {
      const previous = this.#resumeOptionsReview?.wanted.find(item => item.kind === kind)
      if (previous) return [previous]
      const option = this.#state.options.find(item => item.kind === kind)
      if (!option) return []
      const label = option.choices.find(choice => choice.value === option.currentValue)?.name ?? option.currentValue
      return [{ kind, id: option.id, currentValue: option.currentValue, label }]
    })
    const stopped = this.disconnect()
    if (stopped.ok !== true) return false
    this.#suspendedOptions.set(pausedSession, options)
    this.#state.idleSession = pausedSession
    this.#state.lastSession = null
    this.#bump()
    return true
  }

  /**
   * Close the ACP child process after an idle period in `ready`, retaining the
   * resumable session identity and transcript so the user can `/resume` later.
   * @returns {void}
   */
  #onIdleTimeout() {
    if (!this.#canIdleDisconnect()) {
      if (this.#state.phase === 'ready') this.#armIdleTimer()
      return
    }
    this.#suspendIdleSession()
  }

  /**
   * Publish one phase change.
   * @param {'idle' | 'connecting' | 'ready' | 'working' | 'error'} phase - next phase.
   * @returns {void}
   */
  #setPhase(phase) {
    if (phase !== 'working') {
      clearTimeout(this.#cancelTimer)
      this.#cancelTimer = null
    }
    this.#state.phase = phase
    if (phase === 'idle' || phase === 'error' || phase === 'connecting') this.#resumeOptionsReview = null
    if (phase === 'ready') this.#armIdleTimer()
    else this.#clearIdleTimer()
    this.#bump()
  }

  /**
   * Publish one transcript notice.
   * @param {'info' | 'error'} level - notice severity.
   * @param {string} text - stable message key the browser localizes.
   * @returns {void}
   */
  #appendNotice(level, text) {
    const safeText = redact(text)
    const entry = { id: `notice-${++this.#entrySeed}`, kind: 'notice', level, text: safeText, at: Date.now() }
    this.#persistNotice(safeText)
    if (this.#state.viewingHistory !== null && this.#liveTranscript !== null) {
      // Keep the read-only history view intact; the notice belongs to the live
      // transcript that `/history/close` restores.
      this.#liveTranscript.push(entry)
      trimTranscript(this.#liveTranscript)
    } else {
      this.#state.transcript.push(entry)
      this.#trimTranscript()
    }
    this.#bump()
  }

  /** Keep the live view bounded. */
  #trimTranscript() {
    trimTranscript(this.#state.transcript)
  }

  /** Mark the view as changed and wake waiting browsers. */
  #bump() {
    this.#updateResumeOptionsWarning()
    this.#state.rev += 1
    this.#updatedAt = Date.now()
    this.#wakeStateListeners()
    this.#shared?.changed()
  }
}

/**
 * Estimate the live-view weight of one transcript entry.
 *
 * Text alone is no longer the dominant field: a turn may carry thinking, tool
 * details, diffs, plans and resources. Counting their serialized size as well
 * keeps one `/state` response bounded instead of allowing 200 entries of
 * unbounded tool payloads.
 * @param {object} entry - transcript entry.
 * @returns {number} approximate retained characters.
 */
function entryWeight(entry) {
  let total = typeof entry.text === 'string' ? entry.text.length : 0
  if (typeof entry.thought === 'string') total += entry.thought.length
  // Live notices and compactions are rows too; their own bounded fields must
  // still count against the transcript budget so they cannot crowd it out.
  if (typeof entry.title === 'string') total += entry.title.length
  if (typeof entry.description === 'string') total += entry.description.length
  if (typeof entry.error === 'string') total += entry.error.length
  if (Array.isArray(entry.summary) && entry.summary.length > 0) total += JSON.stringify(entry.summary).length
  for (const key of ['tools', 'plans', 'resources']) {
    if (Array.isArray(entry[key]) && entry[key].length > 0) total += JSON.stringify(entry[key]).length
  }
  return total
}

/**
 * Count the full JSON payload of a resumed entry so images, approvals and
 * presentation records are budgeted as well as live text fields.
 * @param {object} entry - resumed transcript entry.
 * @returns {number} serialized characters, with the live estimate as fallback.
 */
function serializedEntryWeight(entry) {
  try {
    return JSON.stringify(entry)?.length ?? 0
  } catch {
    return entryWeight(entry)
  }
}

/**
 * Keep one turn's tool, diff, plan and resource payloads within their budgets.
 *
 * The newest tool row is the current action, so count/character overflows drop
 * from the oldest end. Detail and diff previews are sacrificed before the tool
 * rows themselves, preserving the list of what ran while bounding the response.
 * @param {{tools?: Array<object>, plans?: Array<object>, resources?: Array<object>}} turn - live agent turn.
 * @returns {void}
 */
function pushPresentation(turn, entry) {
  if (!Array.isArray(turn.presentation)) return
  // Prefer a complete flat rendering to showing a partial event order.
  if (turn.presentation.length >= 256) turn.presentation = null
  else turn.presentation.push(entry)
}

function boundTurn(turn) {
  if (typeof turn !== 'object' || turn === null) return
  if (Array.isArray(turn.tools) && turn.tools.length > MAX_TURN_TOOLS) {
    turn.tools.splice(0, turn.tools.length - MAX_TURN_TOOLS)
  }
  const tools = Array.isArray(turn.tools) ? turn.tools : []
  let detailChars = 0
  for (const tool of tools) detailChars += typeof tool.detail === 'string' ? tool.detail.length : 0
  for (const tool of tools) {
    if (detailChars <= MAX_TURN_TOOL_DETAIL_CHARS) break
    if (typeof tool.detail !== 'string' || tool.detail === '') continue
    detailChars -= tool.detail.length
    tool.detail = ''
  }
  let diffChars = 0
  for (const tool of tools) {
    if (Array.isArray(tool.diffs) && tool.diffs.length > 0) diffChars += JSON.stringify(tool.diffs).length
  }
  for (const tool of tools) {
    if (diffChars <= MAX_TURN_DIFF_CHARS) break
    if (!Array.isArray(tool.diffs) || tool.diffs.length === 0) continue
    diffChars -= JSON.stringify(tool.diffs).length
    tool.diffs = []
    // The turn budget, not the agent, dropped this list; a permission card
    // that falls back to this record must say the diff list is incomplete.
    tool.diffsTruncated = true
  }
  if (Array.isArray(turn.resources) && turn.resources.length > MAX_TURN_RESOURCES) {
    turn.resources.splice(0, turn.resources.length - MAX_TURN_RESOURCES)
  }
  if (Array.isArray(turn.plans)) {
    let planChars = 0
    for (const plan of turn.plans) planChars += JSON.stringify(plan).length
    while (turn.plans.length > MAX_TURN_PLANS || (planChars > MAX_TURN_PLAN_CHARS && turn.plans.length > 1)) {
      const dropped = turn.plans.shift()
      planChars -= JSON.stringify(dropped).length
    }
  }
}

/**
 * Snapshot the identity a later resume needs from a live or resumable state.
 * @param {{sessionId: unknown, directory: unknown, sessionTitle: unknown, additionalDirectories?: unknown}} state - session fields.
 * @returns {{directory: string, sessionId: string, title: string | null, additionalDirectories?: string[]} | null} resumable record, or null without an id and directory.
 */
function resumableSessionOf({ sessionId, directory, sessionTitle: title, additionalDirectories }) {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof directory !== 'string' || directory === '') return null
  const roots = Array.isArray(additionalDirectories) ? [...additionalDirectories] : []
  return {
    directory,
    sessionId,
    title: typeof title === 'string' ? title : null,
    ...(roots.length > 0 ? { additionalDirectories: roots } : {}),
  }
}

/**
 * Keep one transcript array within the requested entry and character bounds.
 * @param {Array<object>} transcript - entries to trim in place.
 * @param {{maxEntries?: number, maxChars?: number, weight?: (entry: object) => number, keepOne?: boolean}} [options] - budget and weighting.
 * @returns {void}
 */
function trimTranscript(transcript, {
  maxEntries = MAX_TRANSCRIPT_ENTRIES,
  maxChars = MAX_TRANSCRIPT_CHARS,
  weight = entryWeight,
  keepOne = true,
} = {}) {
  if (transcript.length > maxEntries) {
    transcript.splice(0, transcript.length - maxEntries)
  }
  let total = 0
  for (const entry of transcript) total += weight(entry)
  const minimum = keepOne ? 1 : 0
  while (total > maxChars && transcript.length > minimum) {
    const dropped = transcript.shift()
    total -= weight(dropped)
  }
}

/**
 * Read one DSH-side conversation id from a request.
 * @param {unknown} value - candidate id.
 * @returns {string | null} the id, or null when unusable.
 */
function normalizeHistoryId(value) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '' || id.length > 128 || /[\u0000-\u001f\u007f]/u.test(id)) return null
  return id
}

/**
 * Project one stored message onto the page's transcript entry shape.
 *
 * Version 1 records carry only role/text/at; every fidelity field added in
 * version 2 is optional, so a saved conversation from either generation opens
 * with the same renderer. Approval cards were never stored and are therefore
 * never reconstructed here.
 * @param {string} conversationId - owning conversation id.
 * @param {{role?: unknown, text?: unknown, at?: unknown, thought?: unknown, tools?: unknown, plans?: unknown, resources?: unknown}} message - stored message.
 * @param {number} index - position in the stored array.
 * @returns {object} a read-only transcript entry.
 */
function historyTranscriptEntry(conversationId, message, index) {
  const at = typeof message?.at === 'string' ? Date.parse(message.at) : Number.NaN
  const timestamp = Number.isFinite(at) ? at : 0
  const text = typeof message?.text === 'string' ? message.text : ''
  const id = `history-${conversationId}-${index}`
  if (message?.role === 'user') return { id, kind: 'user', at: timestamp, text, attachments: [] }
  if (message?.role === 'assistant') {
    const usage = normalizePromptUsage(message.usage)
    const durationMs = typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs >= 0
      ? Math.trunc(message.durationMs)
      : undefined
    return {
      id,
      kind: 'agent',
      at: timestamp,
      text,
      thought: typeof message.thought === 'string' ? message.thought : '',
      tools: Array.isArray(message.tools) ? message.tools : [],
      plans: Array.isArray(message.plans) ? message.plans : [],
      resources: Array.isArray(message.resources) ? message.resources : [],
      ...(usage !== null ? { usage } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      images: [],
      approvals: [],
      elicitations: [],
      stopReason: typeof message.stopReason === 'string' && STORED_STOP_REASONS.has(message.stopReason) ? message.stopReason : 'end_turn',
      streaming: false,
      error: null,
    }
  }
  return { id, kind: 'notice', level: 'info', text, at: timestamp }
}

/**
 * Cap one streamed buffer.
 * @param {string} text - accumulated text.
 * @returns {string} text within the per-entry cap.
 */
function capText(text) {
  if (text.length <= MAX_ENTRY_TEXT) return text
  return `${text.slice(0, MAX_ENTRY_TEXT)}\n…`
}

/** Keep bounded display names only, never method arguments or environment. */
function authMethodNames(methods) {
  const names = new Set()
  for (const method of Array.isArray(methods) ? methods.slice(0, 32) : []) {
    if (typeof method?.id !== 'string' || method.id.trim() === '' || typeof method.name !== 'string') continue
    const name = redact(method.name.slice(0, 400).replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim()).slice(0, 80)
    if (name !== '') names.add(name)
    if (names.size === 8) break
  }
  return [...names]
}

/**
 * Normalize the agent's self-description.
 * @param {unknown} info - `agentInfo` from `initialize`.
 * @returns {{name: string, title: string | null, version: string | null} | null} normalized info.
 */
function normalizeAgentInfo(info) {
  if (typeof info !== 'object' || info === null || typeof info.name !== 'string') return null
  return {
    name: info.name,
    title: typeof info.title === 'string' ? info.title : null,
    version: typeof info.version === 'string' ? info.version : null,
  }
}

/**
 * Whether the initialized agent is an official Antigravity build at or above a minimum version.
 * @param {{name?: unknown, version?: unknown} | null} agent - agentInfo from `initialize`.
 * @param {string} minimum - inclusive semver floor.
 * @returns {boolean} true only for an Antigravity build at or above the floor.
 */
function supportsAntigravityVersion(agent, minimum) {
  if (agent?.name !== 'Antigravity ACP Server') return false
  const comparison = compareSemver(agent.version, minimum)
  return comparison !== null && comparison >= 0
}

/** Non-normal stop reasons stored alongside assistant rows in DSH history. */
const STORED_STOP_REASONS = new Set(['cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'error'])

// ACP steering landed with the official ACP server. The protocol has no
// steering capability, so keep the version floor fail-closed.
function supportsSteering(agent) {
  return supportsAntigravityVersion(agent, '1.5.0')
}

// Ordinary fork support does not guarantee that the agent honors the anchor.
// https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.28
function supportsTurnFork({ agent, sessionCapabilities }) {
  return Boolean(sessionCapabilities?.fork) && supportsAntigravityVersion(agent, '1.5.28')
}

// Antigravity CLI 1.6.0 added `--no-server` so terminal handoff stays
// standalone even when the user enabled `Shared Server` in `/config`.
// https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.0
function supportsNoServerHandoff(agent) {
  return supportsAntigravityVersion(agent, '1.6.0')
}

/** Whether an ACP JSON-RPC error specifically reports an unknown or missing session (`-32002`). */
function isSessionNotFoundError(error) {
  return error instanceof AcpError && error.code === 'agent-error' && error.cause?.code === -32002
}

/**
 * Classify one `session/prompt` failure into its notice key and bounded segment error.
 * @param {unknown} error - rejection from the prompt request.
 * @param {boolean} [hasAttachments] - whether the rejected prompt carried attachments.
 * @returns {{noticeKey: string, errorText: string, message: string}} classified detail.
 */
function classifyPromptFailure(error, hasAttachments = false) {
  const sessionUnavailable = isSessionNotFoundError(error)
  const mediaRejected = hasAttachments === true
    && error instanceof AcpError
    && error.code === 'agent-error'
    && error.cause?.code === -32602
  const message = error instanceof Error ? error.message : 'the agent request failed'
  const modelCatalogStale = !sessionUnavailable && !mediaRejected && isModelCatalogStaleError(message)
  const noticeKey = sessionUnavailable
    ? 'session-unavailable'
    : mediaRejected
      ? 'media-rejected'
      : modelCatalogStale
        ? 'model-catalog-stale'
        : 'prompt-failed'
  const errorText = sessionUnavailable
    ? 'session-unavailable'
    : mediaRejected
      ? 'media-rejected'
      : modelCatalogStale
        ? 'model-catalog-stale'
        : redact(message, MAX_TURN_ERROR)
  return { noticeKey, errorText, message }
}

/**
 * Whether a session launch failed because background auto-update renamed and
 * unlinked the running `--process-per-session` binary (#2121).
 * @param {string} detail - error message.
 * @param {string} stderr - retained stderr tail.
 * @returns {boolean} true when the error matches the replaced-binary failure.
 */
export function isBinaryReplacedError(detail, stderr = '') {
  const combined = `${detail ?? ''}\n${stderr ?? ''}`
  return /fork\/exec\b[^\n]*\.old\b[^\n]*no such file or directory/iu.test(combined)
}

/**
 * Whether a turn failed because upstream's periodic model cache refresh lost
 * or poisoned the active model key (#2092, #2059).
 * @param {unknown} message - error message.
 * @returns {boolean} true when the error matches the stale model key failure.
 */
export function isModelCatalogStaleError(message) {
  return typeof message === 'string' && /unknown model key\b[^\n]*model not found/iu.test(message)
}

/**
 * Whether a child exited with Windows native `STATUS_HEAP_CORRUPTION`
 * (`0xC0000374` = unsigned `3221226356` / signed `-1073740940`) (#2810).
 * @param {{code?: number | null} | null} exit - exit status object.
 * @returns {boolean} true when exit code is `0xC0000374`.
 */
export function isWindowsHeapCorruptionExit(exit) {
  return exit?.code === 3221226356 || exit?.code === -1073740940
}

/**
 * Whether a finished `end_turn` reply actually carries only an upstream masked
 * provider failure (`⚠ Agent execution terminated due to error.` etc., #1485/#1570).
 * @param {unknown} turn - transcript entry.
 * @returns {boolean} true when the turn should not auto-trigger queued sends.
 */
export function isMaskedProviderErrorTurn(turn) {
  if (typeof turn !== 'object' || turn === null || turn.kind !== 'agent') return false
  if (turn.stopReason !== 'end_turn' || turn.streaming === true || turn.error) return false
  if (typeof turn.text !== 'string') return false
  return /^\s*⚠\s*(?:Agent execution terminated due to error|agent executor error|There was a network issue|API error|The response was blocked by content safety filters|This feature is not available in your location)/iu.test(turn.text)
}

/**
 * Build one failure shape.
 * @param {string} code - stable code.
 * @param {string} message - human detail.
 * @returns {{ok: false, error: {code: string, message: string}}} failure.
 */
function failure(code, message) {
  return { ok: false, error: { code, message: redact(message) } }
}
