/**
 * DSH-side transcript history for the Antigravity chat.
 *
 * This is the optional, disposable half of the plugin's state. The agent still
 * owns its native ACP sessions and its own history; this module keeps only a
 * bounded copy of what the page already showed so the sidebar can list and
 * reopen a conversation after the agent process is gone.
 *
 * A stored message always keeps its role, text and instant. An assistant row
 * may additionally keep bounded display facts — thinking text, tool rows with
 * their diffs, plans and resource cards — under both per-field caps and a
 * per-conversation extras budget. When that budget is exceeded, the oldest
 * assistant rows lose their extras first and degrade to text only; no message
 * is dropped, so the transcript stays readable and the single JSON document
 * cannot grow by gigabytes.
 *
 * Persistence is a `@deepseek-ai/dsh-storage-domain` domain named
 * `antigravity_chat` (see the README's "Stored history" section):
 * - one table, `conversations`, keyed by a DSH-generated id;
 * - `layout: 'single'` because every record is small and bounded;
 * - `invalidRecords: 'backup-and-skip'` where the backend can move one record
 *   document aside; a single-document backend without that hook rejects the
 *   open instead, and `index.js` falls back to the in-memory table;
 * - every record is validated by {@link conversationSchema} and every write is
 *   parsed again before it reaches the medium.
 *
 * The store never throws at its callers. `apply()` can build a store over an
 * in-memory table, attach a real domain later, or keep the in-memory table when
 * `storageDomain` is missing or `open()` rejects: chat stays fully functional
 * and the history feature merely becomes process-local.
 *
 * Nothing here stores attachment bytes, credentials, model configuration or
 * permission cards/approval receipts. Agent text, thinking, tool display rows,
 * diffs, plans and resource metadata are kept only as bounded display facts.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { REDACT_MAX_CHARS, redact } from './redact.js'

/** Domain name on disk: `/home/node/.dsh/storages/antigravity_chat.json`. */
export const HISTORY_DOMAIN_NAME = 'antigravity_chat'

/** Current domain format version. */
export const HISTORY_DOMAIN_VERSION = 2

/**
 * Older domain versions whose records the current schema still accepts.
 *
 * Version 1 stored only `{role, text, at}` per message. Every field added in
 * version 2 is optional, so an old record opens unchanged; a rewritten record
 * is stamped with version 2 without restamping the untouched ones.
 */
export const HISTORY_COMPATIBLE_VERSIONS = Object.freeze([1])

/** Most conversations retained for one DSH profile. */
export const MAX_HISTORY_CONVERSATIONS = 100

/** Most messages retained for one conversation. */
export const MAX_HISTORY_MESSAGES = 500

/** Cap for one stored message text, in characters (32 KiB of UTF-16 units). */
export const MAX_HISTORY_MESSAGE_CHARS = 32768

/** Cap for a stored conversation title, in characters. */
export const MAX_HISTORY_TITLE_CHARS = 120

/** How many characters of the first user message become the fallback title. */
export const HISTORY_TITLE_CHARS = 60

/** Cap for a DSH-side conversation id. */
export const MAX_HISTORY_ID_CHARS = 128

/** Cap for a stored canonical project path. */
export const MAX_HISTORY_PROJECT_CHARS = 4096

/** Cap for a stored native ACP session id. */
export const MAX_HISTORY_NATIVE_ID_CHARS = 512

/** Caps for the bounded fidelity extras stored beside an assistant message. */
export const MAX_HISTORY_THOUGHT_CHARS = 16384
export const MAX_HISTORY_TOOLS = 24
export const MAX_HISTORY_TOOL_TITLE_CHARS = 200
export const MAX_HISTORY_TOOL_KIND_CHARS = 32
export const MAX_HISTORY_TOOL_DETAIL_CHARS = 4096
export const MAX_HISTORY_TOOL_LOCATIONS = 8
export const MAX_HISTORY_TOOL_LOCATION_CHARS = 1024
export const MAX_HISTORY_TOOL_DIFFS = 4
export const MAX_HISTORY_SUBAGENT_ROLE_CHARS = 120
export const MAX_HISTORY_SUBAGENT_PROMPT_CHARS = 320
export const MAX_HISTORY_SUBAGENT_BATCH = 64
export const MAX_HISTORY_DIFF_PATH_CHARS = 1024
export const MAX_HISTORY_DIFF_TEXT_CHARS = 4096
export const MAX_HISTORY_PLANS = 4
export const MAX_HISTORY_PLAN_ID_CHARS = 128
export const MAX_HISTORY_PLAN_ENTRIES = 50
export const MAX_HISTORY_PLAN_ENTRY_CHARS = 500
export const MAX_HISTORY_PLAN_CONTENT_CHARS = 16384
export const MAX_HISTORY_PLAN_PATH_CHARS = 1024
export const MAX_HISTORY_RESOURCES = 16
export const MAX_HISTORY_RESOURCE_NAME_CHARS = 200
export const MAX_HISTORY_RESOURCE_TITLE_CHARS = 300
export const MAX_HISTORY_RESOURCE_URI_CHARS = 2048
export const MAX_HISTORY_RESOURCE_MIME_CHARS = 128
export const MAX_HISTORY_RESOURCE_DESCRIPTION_CHARS = 300
export const MAX_HISTORY_RESOURCE_TIME_CHARS = 64
export const MAX_HISTORY_RESOURCE_PREVIEW_CHARS = 400

/**
 * Total character budget for one message's fidelity extras (thinking, tools,
 * diffs, plans and resources). Per-field caps alone would still let one turn
 * carry hundreds of kilobytes; this budget makes the whole row bounded.
 */
export const MAX_HISTORY_EXTRA_CHARS = 65536

/**
 * Total character budget for fidelity extras across one conversation.
 *
 * 500 messages at the per-row budget would otherwise allow tens of megabytes
 * in a single JSON document (and gigabytes across the profile). When a write
 * crosses this budget, the oldest assistant rows are degraded to text only
 * until it fits; the messages themselves are always retained.
 */
export const MAX_HISTORY_CONVERSATION_EXTRA_CHARS = 262144

/** Default number of conversations one `/history` listing returns; the whole retained set. */
export const MAX_LISTED_HISTORY = MAX_HISTORY_CONVERSATIONS

/** Cap for one history search needle, in characters. */
export const MAX_SEARCH_QUERY_CHARS = 200

/** Cap for the last-message excerpt one listing row carries, in characters. */
export const MAX_HISTORY_SUMMARY_CHARS = 160

/** Cap for one search-hit excerpt, in characters. */
export const MAX_HISTORY_SNIPPET_CHARS = 280

/**
 * Total stored message characters one search may scan.
 *
 * Searching is a bounded read over the plugin's own in-memory records: a
 * pathological store must not turn one keystroke into a multi-second scan.
 * Titles are always checked; text scanning stops at this budget and reports
 * `searchTruncated` so the page can say the results are partial.
 */
export const MAX_SEARCH_SCAN_CHARS = 2_000_000

/** RFC 3339 instant with an explicit offset; every write here uses UTC `Z`. */
const instantSchema = z.iso.datetime({ offset: true })

/** One reported file location, bounded to a path and an optional line. */
const toolLocationSchema = z.object({
  path: z.string().min(1).max(MAX_HISTORY_TOOL_LOCATION_CHARS),
  line: z.number().int().min(0).nullable(),
}).strict()

/** One tool diff; `oldText` is null for a newly created file. */
const toolDiffSchema = z.object({
  path: z.string().min(1).max(MAX_HISTORY_DIFF_PATH_CHARS),
  oldText: z.string().max(MAX_HISTORY_DIFF_TEXT_CHARS).nullable(),
  newText: z.string().max(MAX_HISTORY_DIFF_TEXT_CHARS),
  truncated: z.boolean(),
}).strict()

/** Bounded launch facts for one subagent tool call. */
const subagentSchema = z.object({
  source: z.enum(['invoke', 'swarm']),
  count: z.number().int().min(1).max(MAX_HISTORY_SUBAGENT_BATCH),
  role: z.string().max(MAX_HISTORY_SUBAGENT_ROLE_CHARS).optional(),
  prompt: z.string().max(MAX_HISTORY_SUBAGENT_PROMPT_CHARS).optional(),
}).strict()

/** One bounded tool row kept for a stored turn. */
const toolSchema = z.object({
  toolCallId: z.string().min(1).max(512),
  title: z.string().max(MAX_HISTORY_TOOL_TITLE_CHARS),
  kind: z.string().max(MAX_HISTORY_TOOL_KIND_CHARS).nullable(),
  status: z.string().max(MAX_HISTORY_TOOL_KIND_CHARS).nullable(),
  elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  locations: z.array(toolLocationSchema).max(MAX_HISTORY_TOOL_LOCATIONS).optional(),
  detail: z.string().max(MAX_HISTORY_TOOL_DETAIL_CHARS).optional(),
  diffs: z.array(toolDiffSchema).max(MAX_HISTORY_TOOL_DIFFS).optional(),
  subagent: subagentSchema.optional(),
}).strict()

/** One plan checklist entry. */
const planEntrySchema = z.object({
  content: z.string().min(1).max(MAX_HISTORY_PLAN_ENTRY_CHARS),
  priority: z.enum(['high', 'medium', 'low']),
  status: z.enum(['pending', 'in_progress', 'completed']),
  elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
}).strict()

/** One plan document: the baseline checklist or a Markdown plan. */
const planSchema = z.discriminatedUnion('type', [
  z.object({
    planId: z.string().min(1).max(MAX_HISTORY_PLAN_ID_CHARS),
    type: z.literal('items'),
    entries: z.array(planEntrySchema).max(MAX_HISTORY_PLAN_ENTRIES),
    elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }).strict(),
  z.object({
    planId: z.string().min(1).max(MAX_HISTORY_PLAN_ID_CHARS),
    type: z.literal('markdown'),
    content: z.string().max(MAX_HISTORY_PLAN_CONTENT_CHARS),
    path: z.string().max(MAX_HISTORY_PLAN_PATH_CHARS).nullable(),
    elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }).strict(),
])

/** One resource card referenced or embedded by a stored message. */
const resourceSchema = z.object({
  kind: z.enum(['link', 'embedded']),
  name: z.string().min(1).max(MAX_HISTORY_RESOURCE_NAME_CHARS),
  title: z.string().max(MAX_HISTORY_RESOURCE_TITLE_CHARS).nullable(),
  uri: z.string().min(1).max(MAX_HISTORY_RESOURCE_URI_CHARS),
  mimeType: z.string().max(MAX_HISTORY_RESOURCE_MIME_CHARS).nullable(),
  size: z.number().int().min(0).nullable(),
  // Added after version 1 and optional, so an older stored card still opens.
  description: z.string().max(MAX_HISTORY_RESOURCE_DESCRIPTION_CHARS).nullable().optional(),
  lastModified: z.string().max(MAX_HISTORY_RESOURCE_TIME_CHARS).nullable().optional(),
  priority: z.number().min(0).max(1).optional(),
  preview: z.string().max(MAX_HISTORY_RESOURCE_PREVIEW_CHARS),
  truncated: z.boolean(),
}).strict()

const tokenCountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

const turnUsageSchema = z.object({
  totalTokens: tokenCountSchema,
  inputTokens: tokenCountSchema,
  uncachedInputTokens: tokenCountSchema,
  outputTokens: tokenCountSchema,
  thoughtTokens: tokenCountSchema.nullable(),
  cachedReadTokens: tokenCountSchema.nullable(),
  cachedWriteTokens: tokenCountSchema.nullable(),
}).strict()

/**
 * One stored transcript line.
 *
 * Version 1 wrote only `role`, `text` and `at`; those keys stay required and
 * every fidelity field is optional, so both generations validate. Attachments
 * remain reduced to a text marker, and approvals are never a stored field.
 */
const storedStopReasonSchema = z.enum(['cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'error'])

const messageSchema = z.object({
  role: z.enum(['user', 'assistant', 'notice']),
  text: z.string().max(MAX_HISTORY_MESSAGE_CHARS),
  at: instantSchema,
  thought: z.string().max(MAX_HISTORY_THOUGHT_CHARS).optional(),
  tools: z.array(toolSchema).max(MAX_HISTORY_TOOLS).optional(),
  plans: z.array(planSchema).max(MAX_HISTORY_PLANS).optional(),
  resources: z.array(resourceSchema).max(MAX_HISTORY_RESOURCES).optional(),
  usage: turnUsageSchema.optional(),
  durationMs: z.number().int().min(0).max(86400000).optional(),
  stopReason: storedStopReasonSchema.optional(),
}).strict()

/** Explicit summary, kept in sync with the array length by the schema. */
const summarySchema = z.object({
  messageCount: z.number().int().min(0).max(MAX_HISTORY_MESSAGES),
}).strict()

/**
 * One stored conversation.
 *
 * `nativeSessionId` identifies the agent-side session this DSH record mirrors;
 * it is null when an older record cannot name one. The schema rejects records
 * that exceed any cap, carry unknown keys, or disagree with their summary, so a
 * single malformed document is backed up and skipped instead of bricking the
 * whole domain.
 */
export const conversationSchema = z.object({
  id: z.string().min(1).max(MAX_HISTORY_ID_CHARS),
  project: z.string().min(1).max(MAX_HISTORY_PROJECT_CHARS),
  nativeSessionId: z.string().min(1).max(MAX_HISTORY_NATIVE_ID_CHARS).nullable(),
  additionalDirectories: z.array(z.string().min(1).max(4096)).max(8).optional(),
  title: z.string().max(MAX_HISTORY_TITLE_CHARS),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  messages: z.array(messageSchema).max(MAX_HISTORY_MESSAGES),
  summary: summarySchema,
}).strict().refine(record => record.summary.messageCount === record.messages.length, {
  message: 'summary.messageCount must equal messages.length',
})

/**
 * Minimal table surface the store needs. The real domain `KvTable` is larger,
 * but using only these four methods keeps the store testable with a plain Map
 * and keeps the write path independent of domain-only helpers.
 * @typedef {object} HistoryTable
 * @property {(key: string) => object | undefined} get - read one record.
 * @property {() => IterableIterator<[string, object]>} entries - snapshot pairs.
 * @property {(key: string, value: object) => Promise<unknown>} put - durable write.
 * @property {(key: string) => Promise<boolean>} delete - durable delete.
 */

/**
 * In-memory table used when no storage domain is available and as the test
 * seam. It intentionally implements the same four methods as the real table.
 */
export class MemoryKvTable {
  /** @type {Map<string, object>} */
  #records = new Map()

  /** @param {string} key - record key. @returns {object | undefined} stored record. */
  get(key) {
    return this.#records.get(key)
  }

  /** @returns {IterableIterator<[string, object]>} snapshot pairs. */
  entries() {
    return this.#records.entries()
  }

  /** @param {string} key - record key. @param {object} value - record value. @returns {Promise<void>} resolution after the write. */
  async put(key, value) {
    this.#records.set(key, value)
  }

  /** @param {string} key - record key. @returns {Promise<boolean>} whether a record was removed. */
  async delete(key) {
    return this.#records.delete(key)
  }
}

/**
 * Flatten whitespace and cap a title for display.
 * @param {string} text - candidate title.
 * @returns {string} the title within {@link MAX_HISTORY_TITLE_CHARS}.
 */
export function capTitle(text) {
  const flat = String(text).replace(/\s+/gu, ' ').trim()
  return flat.length <= MAX_HISTORY_TITLE_CHARS ? flat : flat.slice(0, MAX_HISTORY_TITLE_CHARS)
}

/**
 * Derive the fallback title from the first user message.
 * @param {string} text - first user message text, possibly with markers.
 * @returns {string} at most {@link HISTORY_TITLE_CHARS} characters.
 */
export function titleFromUserText(text) {
  const flat = String(text).replace(/\s+/gu, ' ').trim()
  if (flat === '') return ''
  return flat.length <= HISTORY_TITLE_CHARS ? flat : `${flat.slice(0, HISTORY_TITLE_CHARS - 1)}…`
}

/**
 * Cap one message body without changing its whitespace.
 * @param {string} text - candidate text.
 * @returns {string} at most {@link MAX_HISTORY_MESSAGE_CHARS} characters.
 */
function capMessage(text) {
  return text.length <= MAX_HISTORY_MESSAGE_CHARS ? text : text.slice(0, MAX_HISTORY_MESSAGE_CHARS)
}

/**
 * Whether a value is a plausible canonical project path.
 * @param {unknown} value - candidate.
 * @returns {boolean} true for a non-empty, bounded string.
 */
function isProject(value) {
  return typeof value === 'string' && value !== '' && value.length <= MAX_HISTORY_PROJECT_CHARS
}

/**
 * Whether a value is a plausible native session id.
 * @param {unknown} value - candidate.
 * @returns {boolean} true for a non-empty, bounded string.
 */
function isNativeSessionId(value) {
  return typeof value === 'string' && value !== '' && value.length <= MAX_HISTORY_NATIVE_ID_CHARS
}

/**
 * Parse an instant into epoch milliseconds, never returning NaN.
 * @param {unknown} value - stored instant.
 * @returns {number} epoch milliseconds, or 0 for an unusable value.
 */
function instantEpoch(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : 0
}

/** Clamp a listing limit to the documented bound. */
function listCap(limit) {
  return Number.isSafeInteger(limit) && limit > 0
    ? Math.min(limit, MAX_LISTED_HISTORY)
    : MAX_LISTED_HISTORY
}

/** One public listing row built from a stored record. */
function historyRow(record) {
  return {
    id: record.id,
    title: typeof record.title === 'string' ? record.title : '',
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : new Date(0).toISOString(),
    messageCount: record.summary?.messageCount ?? (Array.isArray(record.messages) ? record.messages.length : 0),
    nativeSessionId: typeof record.nativeSessionId === 'string' ? record.nativeSessionId : null,
    hasNative: typeof record.nativeSessionId === 'string' && record.nativeSessionId !== '',
    lastMessage: lastMessageText(record),
  }
}

/**
 * Collapse whitespace and cap one display excerpt.
 * @param {unknown} value - candidate text.
 * @param {number} max - maximum characters.
 * @returns {string} a single-line excerpt; empty for unusable text.
 */
function excerpt(value, max) {
  if (typeof value !== 'string') return ''
  const compact = value.replace(/\s+/gu, ' ').trim()
  if (compact.length <= max) return compact
  return `${compact.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Last non-empty message text of one stored conversation, for a list row.
 * @param {object} record - stored conversation.
 * @returns {string} a bounded excerpt; empty when the conversation has no text.
 */
function lastMessageText(record) {
  const messages = Array.isArray(record.messages) ? record.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = typeof messages[index]?.text === 'string' ? messages[index].text : ''
    if (text.trim() === '') continue
    return excerpt(text, MAX_HISTORY_SUMMARY_CHARS)
  }
  return ''
}

/**
 * Build one message excerpt around an already-located search hit.
 *
 * The excerpt keeps the match inside the returned window even for the longest
 * admitted query, and marks the clipped sides with an ellipsis. This only
 * formats the hit the caller already found, so it never scans another message
 * beyond the search budget.
 * @param {object} message - the stored message that matched.
 * @param {number} at - lowercased offset of the needle inside its text.
 * @param {number} needleLength - needle length, to keep the whole match inside the window.
 * @returns {{snippet: string, role: string | null}} bounded excerpt and display role.
 */
function searchMatch(message, at, needleLength) {
  const text = typeof message?.text === 'string' ? message.text : ''
  // A two-line sidebar excerpt must expose the hit even in a narrow CJK row.
  const head = Math.max(0, at - 12)
  const tail = Math.min(text.length, at + needleLength + 120)
  const compact = text.slice(head, tail).trim()
  const lead = head > 0 ? '…' : ''
  const trail = tail < text.length ? '…' : ''
  const budget = MAX_HISTORY_SNIPPET_CHARS - lead.length - trail.length
  const clipped = compact.length <= budget
    ? compact
    : `${compact.slice(0, Math.max(0, budget - 1))}…`
  return {
    snippet: `${lead}${clipped}${trail}`,
    // Stored roles are `user`, `assistant` or `notice`; keep whichever matched.
    role: typeof message.role === 'string' ? message.role : null,
  }
}

/**
 * Trim and cap one required display string.
 * @param {unknown} value - candidate text.
 * @param {number} max - character cap.
 * @returns {string} the normalized text; empty for anything unusable.
 */
function capField(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Trim and cap one optional display string.
 * @param {unknown} value - candidate text.
 * @param {number} max - character cap.
 * @returns {string | null} normalized text, or null for an absent value.
 */
function capOptional(value, max) {
  const text = capField(value, max)
  return text === '' ? null : text
}

/**
 * Normalize the tool locations stored beside one tool row.
 * @param {unknown} value - reported locations.
 * @returns {Array<{path: string, line: number | null}> | undefined} bounded locations.
 */
function normalizeStoredLocations(value) {
  if (!Array.isArray(value)) return undefined
  const locations = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const path = capField(item.path, MAX_HISTORY_TOOL_LOCATION_CHARS)
    if (path === '') continue
    const line = Number.isInteger(item.line) && item.line >= 0 ? item.line : null
    locations.push({ path, line })
    if (locations.length >= MAX_HISTORY_TOOL_LOCATIONS) break
  }
  return locations.length === 0 ? undefined : locations
}

/**
 * Normalize the diffs stored beside one tool row.
 * @param {unknown} value - reported diffs.
 * @returns {Array<object> | undefined} bounded diffs.
 */
function normalizeStoredDiffs(value) {
  if (!Array.isArray(value)) return undefined
  const diffs = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const path = capField(item.path, MAX_HISTORY_DIFF_PATH_CHARS)
    if (path === '' || typeof item.newText !== 'string') continue
    const newText = item.newText.slice(0, MAX_HISTORY_DIFF_TEXT_CHARS)
    const oldText = typeof item.oldText === 'string'
      ? item.oldText.slice(0, MAX_HISTORY_DIFF_TEXT_CHARS)
      : null
    diffs.push({
      path,
      oldText,
      newText,
      truncated: item.truncated === true
        || item.newText.length > MAX_HISTORY_DIFF_TEXT_CHARS
        || (typeof item.oldText === 'string' && item.oldText.length > MAX_HISTORY_DIFF_TEXT_CHARS),
    })
    if (diffs.length >= MAX_HISTORY_TOOL_DIFFS) break
  }
  return diffs.length === 0 ? undefined : diffs
}

/**
 * Normalize one stored subagent launch record.
 *
 * Only the bounded display facts survive; raw input and live timestamps are
 * never stored, so a reopened conversation cannot claim a stale run is stuck.
 * @param {unknown} value - live `tool.subagent`.
 * @returns {{source: 'invoke' | 'swarm', count: number, role?: string, prompt?: string} | undefined} bounded record, or undefined when unusable.
 */
function normalizeStoredSubagent(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const source = value.source === 'invoke' || value.source === 'swarm' ? value.source : null
  if (source === null) return undefined
  const count = Number.isInteger(value.count) ? value.count : 0
  if (count < 1 || count > MAX_HISTORY_SUBAGENT_BATCH) return undefined
  const subagent = { source, count }
  const role = capField(value.role, MAX_HISTORY_SUBAGENT_ROLE_CHARS)
  if (role !== '') subagent.role = role
  const prompt = capField(value.prompt, MAX_HISTORY_SUBAGENT_PROMPT_CHARS)
  if (prompt !== '') subagent.prompt = prompt
  return subagent
}

/**
 * Normalize the tool rows stored beside one assistant message.
 * @param {unknown} value - live tool rows.
 * @returns {Array<object> | undefined} bounded tool rows.
 */
function normalizeStoredTools(value) {
  if (!Array.isArray(value)) return undefined
  const tools = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const toolCallId = capField(item.toolCallId, 512)
    if (toolCallId === '') continue
    const tool = {
      toolCallId,
      title: capField(item.title, MAX_HISTORY_TOOL_TITLE_CHARS),
      kind: capOptional(item.kind, MAX_HISTORY_TOOL_KIND_CHARS),
      status: capOptional(item.status, MAX_HISTORY_TOOL_KIND_CHARS),
    }
    // Persist only the elapsed interval, not the live observation clocks.
    if (Number.isSafeInteger(item.startedAt) && Number.isSafeInteger(item.updatedAt)) {
      const elapsedMs = item.updatedAt - item.startedAt
      if (Number.isSafeInteger(elapsedMs) && elapsedMs >= 0) tool.elapsedMs = elapsedMs
    }
    const locations = normalizeStoredLocations(item.locations)
    if (locations !== undefined) tool.locations = locations
    const detail = capField(item.detail, MAX_HISTORY_TOOL_DETAIL_CHARS)
    if (detail !== '') tool.detail = detail
    const diffs = normalizeStoredDiffs(item.diffs)
    if (diffs !== undefined) tool.diffs = diffs
    const subagent = normalizeStoredSubagent(item.subagent)
    if (subagent !== undefined) tool.subagent = subagent
    tools.push(tool)
    if (tools.length >= MAX_HISTORY_TOOLS) break
  }
  return tools.length === 0 ? undefined : tools
}

/**
 * Persist only an observed elapsed interval for a plan or plan step, never the
 * live observation clocks.
 * @param {object} item - live or stored plan/step object.
 * @param {boolean} allowUpdated - whether `updatedAt` may serve as the end instant.
 * @returns {number | undefined} non-negative integer milliseconds, or undefined.
 */
function storedPlanElapsedMs(item, allowUpdated) {
  if (Number.isSafeInteger(item.elapsedMs) && item.elapsedMs >= 0) return item.elapsedMs
  if (!Number.isSafeInteger(item.startedAt)) return undefined
  const end = Number.isSafeInteger(item.completedAt)
    ? item.completedAt
    : (allowUpdated && Number.isSafeInteger(item.updatedAt) ? item.updatedAt : null)
  if (end === null) return undefined
  const elapsedMs = end - item.startedAt
  return Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 ? elapsedMs : undefined
}

/**
 * Normalize one plan entry list for storage.
 * @param {unknown} value - plan entries.
 * @returns {Array<object> | null} bounded entries, or null when unusable.
 */
function normalizeStoredPlanEntries(value) {
  if (!Array.isArray(value)) return null
  const entries = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const content = capField(item.content, MAX_HISTORY_PLAN_ENTRY_CHARS)
    if (content === '') continue
    const entry = {
      content,
      priority: item.priority === 'high' || item.priority === 'low' ? item.priority : 'medium',
      status: item.status === 'in_progress' || item.status === 'completed' ? item.status : 'pending',
    }
    const elapsedMs = storedPlanElapsedMs(item, false)
    if (elapsedMs !== undefined) entry.elapsedMs = elapsedMs
    entries.push(entry)
    if (entries.length >= MAX_HISTORY_PLAN_ENTRIES) break
  }
  return entries
}

/**
 * Normalize the plans stored beside one assistant message.
 * @param {unknown} value - live plan documents.
 * @returns {Array<object> | undefined} bounded plans.
 */
function normalizeStoredPlans(value) {
  if (!Array.isArray(value)) return undefined
  const plans = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const planId = capField(item.planId, MAX_HISTORY_PLAN_ID_CHARS)
    if (planId === '') continue
    const elapsedMs = storedPlanElapsedMs(item, true)
    if (item.type === 'markdown') {
      const content = capField(item.content, MAX_HISTORY_PLAN_CONTENT_CHARS)
      if (content === '') continue
      const plan = {
        planId,
        type: 'markdown',
        content,
        path: capOptional(item.path, MAX_HISTORY_PLAN_PATH_CHARS),
      }
      if (elapsedMs !== undefined) plan.elapsedMs = elapsedMs
      plans.push(plan)
    } else {
      const entries = normalizeStoredPlanEntries(item.entries)
      if (entries === null) continue
      const plan = { planId, type: 'items', entries }
      if (elapsedMs !== undefined) plan.elapsedMs = elapsedMs
      plans.push(plan)
    }
    if (plans.length >= MAX_HISTORY_PLANS) break
  }
  return plans.length === 0 ? undefined : plans
}

/**
 * Normalize the resource cards stored beside one assistant message.
 * @param {unknown} value - live resource cards.
 * @returns {Array<object> | undefined} bounded resource cards.
 */
function normalizeStoredResources(value) {
  if (!Array.isArray(value)) return undefined
  const resources = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    // A URI is kept exactly or not at all: truncating one can create a
    // different, still-clickable destination.
    if (typeof item.uri !== 'string') continue
    const uri = item.uri.trim()
    if (uri === '' || uri.length > MAX_HISTORY_RESOURCE_URI_CHARS || /[\u0000-\u001f\u007f]/u.test(uri)) continue
    const name = capField(item.name, MAX_HISTORY_RESOURCE_NAME_CHARS)
    if (name === '') continue
    resources.push({
      kind: item.kind === 'embedded' ? 'embedded' : 'link',
      name,
      title: capOptional(item.title, MAX_HISTORY_RESOURCE_TITLE_CHARS),
      uri,
      mimeType: capOptional(item.mimeType, MAX_HISTORY_RESOURCE_MIME_CHARS),
      size: Number.isInteger(item.size) && item.size >= 0 ? item.size : null,
      description: capOptional(item.description, MAX_HISTORY_RESOURCE_DESCRIPTION_CHARS),
      lastModified: capOptional(item.lastModified, MAX_HISTORY_RESOURCE_TIME_CHARS),
      ...(Number.isFinite(item.priority) && item.priority >= 0 && item.priority <= 1 ? { priority: item.priority } : {}),
      preview: capField(item.preview, MAX_HISTORY_RESOURCE_PREVIEW_CHARS),
      truncated: item.truncated === true,
    })
    if (resources.length >= MAX_HISTORY_RESOURCES) break
  }
  return resources.length === 0 ? undefined : resources
}

function normalizeStoredTokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? Math.trunc(value)
    : null
}

function normalizeStoredUsage(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const totalTokens = normalizeStoredTokenCount(value.totalTokens)
  const inputTokens = normalizeStoredTokenCount(value.inputTokens)
  const uncachedInputTokens = normalizeStoredTokenCount(value.uncachedInputTokens)
  const outputTokens = normalizeStoredTokenCount(value.outputTokens)
  if (totalTokens === null || inputTokens === null || uncachedInputTokens === null || outputTokens === null) {
    return undefined
  }
  return {
    totalTokens,
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    thoughtTokens: normalizeStoredTokenCount(value.thoughtTokens),
    cachedReadTokens: normalizeStoredTokenCount(value.cachedReadTokens),
    cachedWriteTokens: normalizeStoredTokenCount(value.cachedWriteTokens),
  }
}

function normalizeStoredDuration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.min(86400000, Math.trunc(value))
}

function messageExtraSize(message) {
  if (message.thought === undefined && message.tools === undefined
    && message.plans === undefined && message.resources === undefined
    && message.usage === undefined && message.durationMs === undefined) {
    return 0
  }
  return JSON.stringify({
    thought: message.thought,
    tools: message.tools,
    plans: message.plans,
    resources: message.resources,
    usage: message.usage,
    durationMs: message.durationMs,
  }).length
}

/** Non-normal stop reasons worth keeping in offline history. */
const STORED_STOP_REASONS = new Set(['cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'error'])

/**
 * Enforce the per-conversation budget for fidelity extras.
 *
 * The oldest assistant rows lose their extras first, degrading to the same
 * `{role,text,at}` shape a version-1 record has. Every message is retained:
 * the transcript keeps its turns and reply text even when the profile holds
 * hundreds of tool-heavy conversations. The returned array may replace old
 * message objects, so the stored records are never mutated in place.
 * @param {Array<object>} messages - messages in chronological order.
 * @returns {Array<object>} the messages within the conversation budget.
 */
function boundConversationExtras(messages) {
  let total = 0
  for (const message of messages) total += messageExtraSize(message)
  for (let index = 0; index < messages.length && total > MAX_HISTORY_CONVERSATION_EXTRA_CHARS; index += 1) {
    const message = messages[index]
    const extra = messageExtraSize(message)
    if (extra === 0) continue
    total -= extra
    messages[index] = { role: message.role, text: message.text, at: message.at }
  }
  return messages
}

/**
 * Bound the optional fidelity fields of one assistant message.
 *
 * Per-field caps prevent one runaway field, but a turn can still combine many
 * of them. This budget keeps the whole stored row bounded. If it is exceeded,
 * preview detail is sacrificed in a fixed order before whole rows are dropped,
 * so a stored transcript never loses its reply text to a giant diff.
 * @param {{thought?: unknown, tools?: unknown, plans?: unknown, resources?: unknown, usage?: unknown, durationMs?: unknown}} input - live turn facts.
 * @returns {{thought?: string, tools?: Array<object>, plans?: Array<object>, resources?: Array<object>, usage?: object, durationMs?: number}} bounded extras.
 */
function boundAssistantExtras(input) {
  const extras = {}
  const thought = capField(input.thought, MAX_HISTORY_THOUGHT_CHARS)
  if (thought !== '') extras.thought = thought
  const tools = normalizeStoredTools(input.tools)
  if (tools !== undefined) extras.tools = tools
  const plans = normalizeStoredPlans(input.plans)
  if (plans !== undefined) extras.plans = plans
  const resources = normalizeStoredResources(input.resources)
  if (resources !== undefined) extras.resources = resources
  const usage = normalizeStoredUsage(input.usage)
  if (usage !== undefined) extras.usage = usage
  const durationMs = normalizeStoredDuration(input.durationMs)
  if (durationMs !== undefined) extras.durationMs = durationMs
  if (typeof input.stopReason === 'string' && STORED_STOP_REASONS.has(input.stopReason)) {
    extras.stopReason = input.stopReason
  }
  const size = () => JSON.stringify(extras).length
  if (size() <= MAX_HISTORY_EXTRA_CHARS) return extras
  const stripEvery = (field) => {
    let changed = false
    for (const tool of extras.tools ?? []) {
      if (tool[field] !== undefined) {
        delete tool[field]
        changed = true
      }
    }
    return changed
  }
  while (size() > MAX_HISTORY_EXTRA_CHARS) {
    if (stripEvery('diffs')) continue
    if (stripEvery('detail')) continue
    if (stripEvery('locations')) continue
    if (extras.resources !== undefined && extras.resources.length > 0) {
      extras.resources.pop()
      if (extras.resources.length === 0) delete extras.resources
      continue
    }
    if (extras.plans !== undefined && extras.plans.length > 0) {
      extras.plans.pop()
      if (extras.plans.length === 0) delete extras.plans
      continue
    }
    if (extras.tools !== undefined && extras.tools.length > 0) {
      extras.tools.pop()
      if (extras.tools.length === 0) delete extras.tools
      continue
    }
    if (extras.thought !== undefined) {
      const over = size() - MAX_HISTORY_EXTRA_CHARS
      const next = extras.thought.slice(0, Math.max(0, extras.thought.length - over - 1))
      if (next === '') delete extras.thought
      else extras.thought = next
      continue
    }
    break
  }
  return extras
}

/**
 * Bounded, fail-soft transcript store.
 *
 * Writes are serialized on one promise chain so a slow medium cannot reorder
 * two appends of the same conversation, and every failure is logged once and
 * swallowed. Reads wait for the chain and for the optional domain open.
 */
export class ConversationStore {
  /** @type {HistoryTable} */
  #table
  /** @type {{warn?: (message: string) => void} | null} */
  #logger
  /** @type {() => number | Date} */
  #now
  /** @type {Promise<void>} */
  #ready = Promise.resolve()
  /** @type {Promise<void>} */
  #chain = Promise.resolve()
  /** @type {Map<string, string>} */
  #index = new Map()
  /** @type {Set<string>} */
  #warned = new Set()

  /**
   * @param {{table?: HistoryTable, logger?: {warn?: (message: string) => void} | null, now?: () => number | Date}} [options] - store seams.
   */
  constructor(options = {}) {
    this.#table = options.table ?? new MemoryKvTable()
    this.#logger = options.logger ?? null
    this.#now = options.now ?? (() => Date.now())
    this.#rebuildIndex()
  }

  /**
   * Bind the store to the optional domain-open promise. Methods wait for it
   * before touching the table, so a write issued during boot cannot race the
   * domain that is about to replace the in-memory fallback.
   * @param {Promise<unknown>} ready - open promise; rejections are absorbed.
   * @returns {void}
   */
  bind(ready) {
    this.#ready = Promise.resolve(ready).then(() => undefined, error => {
      this.#warn(`conversation history storage is unavailable; keeping it in memory: ${describeError(error)}`)
    })
  }

  /**
   * Install the table of an opened domain and rebuild the native-id index.
   * Records already held by the previous (in-memory) table are dropped; the
   * import path binds this before any write is admitted.
   * @param {HistoryTable} table - `conversations` table handle.
   * @returns {void}
   */
  attach(table) {
    this.#table = table
    this.#rebuildIndex()
  }

  /**
   * Whether the store currently has a table attached. Exposed for diagnostics.
   * @returns {boolean} always true; a store always has a memory or domain table.
   */
  get available() {
    return true
  }

  /**
   * List conversations for one canonical project, newest update first.
   * @param {string} project - canonical project directory.
   * @param {number} [limit] - maximum rows, bounded by {@link MAX_LISTED_HISTORY}.
   * @returns {Promise<{conversations: Array<{id: string, title: string, updatedAt: string, messageCount: number, nativeSessionId: string | null, hasNative: boolean}>, truncated: boolean}>} bounded listing.
   */
  async list(project, limit = MAX_LISTED_HISTORY) {
    if (!isProject(project)) return { conversations: [], truncated: false }
    await this.#drained()
    const records = this.#sortedProjectRecords(project)
    const cap = listCap(limit)
    return {
      conversations: records.slice(0, cap).map(historyRow),
      truncated: records.length > cap,
    }
  }

  /**
   * Search one project's stored conversations by title and message text.
   *
   * The title is always checked. Message text is scanned case-insensitively
   * until {@link MAX_SEARCH_SCAN_CHARS} is reached; past that point only titles
   * are still matched and `searchTruncated` reports the partial coverage. The
   * store never starts an agent, reads native sessions or touches the live ACP
   * session.
   * @param {string} project - canonical project directory.
   * @param {unknown} query - user search text.
   * @param {number} [limit] - maximum rows, bounded by {@link MAX_LISTED_HISTORY}.
   * @returns {Promise<{conversations: Array<object>, truncated: boolean, total: number, searchTruncated: boolean}>} bounded matches and coverage.
   */
  async search(project, query, limit = MAX_LISTED_HISTORY) {
    if (!isProject(project)) return { conversations: [], truncated: false, total: 0, searchTruncated: false }
    const needle = typeof query === 'string'
      ? query.trim().slice(0, MAX_SEARCH_QUERY_CHARS).toLocaleLowerCase()
      : ''
    if (needle === '') return { conversations: [], truncated: false, total: 0, searchTruncated: false }
    await this.#drained()
    const records = this.#sortedProjectRecords(project)
    const total = records.length
    const matched = []
    let scanned = 0
    let searchTruncated = false
    for (const record of records) {
      const title = typeof record.title === 'string' ? record.title : ''
      let hit = title.toLocaleLowerCase().includes(needle)
      let match = null
      if (!hit && !searchTruncated && Array.isArray(record.messages)) {
        for (const message of record.messages) {
          const text = typeof message?.text === 'string' ? message.text : ''
          if (text === '') continue
          if (scanned + text.length > MAX_SEARCH_SCAN_CHARS) {
            searchTruncated = true
            break
          }
          scanned += text.length
          const at = text.toLocaleLowerCase().indexOf(needle)
          if (at >= 0) {
            hit = true
            match = searchMatch(message, at, needle.length)
            break
          }
        }
      }
      if (hit) matched.push({ record, match })
    }
    const cap = listCap(limit)
    return {
      conversations: matched.slice(0, cap).map(entry => {
        const row = historyRow(entry.record)
        return entry.match === null ? row : { ...row, match: entry.match }
      }),
      truncated: matched.length > cap,
      total,
      searchTruncated,
    }
  }

  /**
   * Search stored conversations across every project by title and message text.
   *
   * Applies the same {@link MAX_SEARCH_SCAN_CHARS} scan budget as single-project
   * search, never starts an agent, and attaches `project` to each returned row
   * so callers can badge cross-project results cleanly.
   * @param {unknown} query - user search text.
   * @param {number} [limit] - maximum rows, bounded by {@link MAX_LISTED_HISTORY}.
   * @returns {Promise<{conversations: Array<object>, truncated: boolean, total: number, searchTruncated: boolean}>} bounded matches and coverage.
   */
  async searchAll(query, limit = MAX_LISTED_HISTORY) {
    const needle = typeof query === 'string'
      ? query.trim().slice(0, MAX_SEARCH_QUERY_CHARS).toLocaleLowerCase()
      : ''
    if (needle === '') return { conversations: [], truncated: false, total: 0, searchTruncated: false }
    await this.#drained()
    const records = this.#sortedAllRecords()
    const total = records.length
    const matched = []
    let scanned = 0
    let searchTruncated = false
    for (const record of records) {
      const title = typeof record.title === 'string' ? record.title : ''
      let hit = title.toLocaleLowerCase().includes(needle)
      let match = null
      if (!hit && !searchTruncated && Array.isArray(record.messages)) {
        for (const message of record.messages) {
          const text = typeof message?.text === 'string' ? message.text : ''
          if (text === '') continue
          if (scanned + text.length > MAX_SEARCH_SCAN_CHARS) {
            searchTruncated = true
            break
          }
          scanned += text.length
          const at = text.toLocaleLowerCase().indexOf(needle)
          if (at >= 0) {
            hit = true
            match = searchMatch(message, at, needle.length)
            break
          }
        }
      }
      if (hit) matched.push({ record, match })
    }
    const cap = listCap(limit)
    return {
      conversations: matched.slice(0, cap).map(entry => {
        const row = { ...historyRow(entry.record), project: entry.record.project }
        return entry.match === null ? row : { ...row, match: entry.match }
      }),
      truncated: matched.length > cap,
      total,
      searchTruncated,
    }
  }

  /**
   * Every stored record across all projects, newest update first.
   * @returns {Array<object>} records in listing order.
   */
  #sortedAllRecords() {
    const records = []
    for (const [, record] of this.#table.entries()) {
      if (typeof record !== 'object' || record === null) continue
      if (!isProject(record.project) || typeof record.id !== 'string') continue
      records.push(record)
    }
    records.sort((left, right) => {
      const byUpdate = instantEpoch(right.updatedAt) - instantEpoch(left.updatedAt)
      if (byUpdate !== 0) return byUpdate
      return String(left.id).localeCompare(String(right.id))
    })
    return records
  }

  /**
   * Every record of one project, newest update first.
   * @param {string} project - canonical project directory.
   * @returns {Array<object>} records in listing order.
   */
  #sortedProjectRecords(project) {
    const records = []
    for (const [, record] of this.#table.entries()) {
      if (typeof record !== 'object' || record === null) continue
      if (record.project !== project || typeof record.id !== 'string') continue
      records.push(record)
    }
    records.sort((left, right) => {
      const byUpdate = instantEpoch(right.updatedAt) - instantEpoch(left.updatedAt)
      if (byUpdate !== 0) return byUpdate
      return String(left.id).localeCompare(String(right.id))
    })
    return records
  }

  /**
   * Read one full stored conversation.
   * @param {string} id - DSH-side conversation id.
   * @returns {Promise<object | null>} the stored record, or null when absent.
   */
  async get(id) {
    if (typeof id !== 'string' || id === '') return null
    await this.#drained()
    const record = this.#table.get(id)
    if (typeof record !== 'object' || record === null || record.id !== id) return null
    return record
  }

  /**
   * Delete one stored conversation.
   * @param {string} id - DSH-side conversation id.
   * @returns {Promise<boolean>} whether a record was removed.
   */
  async delete(id) {
    if (typeof id !== 'string' || id === '') return false
    const outcome = await this.#enqueue(async () => {
      const deleted = await this.#table.delete(id)
      this.#forget(id)
      return deleted === true
    })
    return outcome === true
  }

  /**
   * Append one user message, creating the conversation on the first message.
   * @param {{project: string, nativeSessionId: string, text: string, nativeTitle?: string | null}} input - message facts.
   * @returns {Promise<string | null>} the conversation id, or null when nothing was written.
   */
  async appendUser(input) {
    return this.#append('user', input, true)
  }

  /**
   * Append one finalized assistant turn. A conversation with no user message
   * yet is not invented for an assistant-only turn.
   *
   * Besides the reply text, a stored assistant row may carry the bounded
   * thinking, tool rows (with diffs), plans and resource cards the page already
   * rendered. Permission cards and approval receipts are intentionally absent:
   * only the page's own in-memory turn keeps those.
   * @param {{project: string, nativeSessionId: string, text: string, nativeTitle?: string | null, thought?: string, tools?: unknown[], plans?: unknown[], resources?: unknown[]}} input - message facts.
   * @returns {Promise<string | null>} the conversation id, or null when nothing was written.
   */
  async appendAssistant(input) {
    return this.#append('assistant', input, false)
  }

  /**
   * Append one transcript notice. Like assistant text, a notice never creates
   * a conversation on its own.
   * @param {{project: string, nativeSessionId: string, text: string, nativeTitle?: string | null}} input - message facts.
   * @returns {Promise<string | null>} the conversation id, or null when nothing was written.
   */
  async appendNotice(input) {
    return this.#append('notice', input, false)
  }

  /**
   * Update the stored title of one existing conversation.
   *
   * `session_info_update` may arrive before or after the first message. When no
   * record exists yet this resolves false and the chat keeps the new title on
   * its in-memory target, which the next `appendUser` uses to create the row.
   * @param {{project: string, nativeSessionId: string, title: string | null}} input - identity and new title; null clears it.
   * @returns {Promise<boolean>} whether a stored record was updated.
   */
  async updateTitle(input) {
    const project = input?.project
    const nativeSessionId = input?.nativeSessionId
    if (!isProject(project) || !isNativeSessionId(nativeSessionId)) return false
    const title = capTitle(input?.title ?? '')
    const outcome = await this.#enqueue(async () => {
      const record = this.#findByNative(project, nativeSessionId)
      if (record === undefined) return false
      if (record.title === title) return true
      const now = this.#instant()
      await this.#write({
        ...record,
        title,
        updatedAt: now,
      })
      return true
    })
    return outcome === true
  }

  /**
   * Append one message inside the serialized write chain.
   * @param {'user' | 'assistant' | 'notice'} role - message role.
   * @param {{project: string, nativeSessionId: string, text: string, nativeTitle?: string | null, thought?: string, tools?: unknown[], plans?: unknown[], resources?: unknown[]}} input - message facts.
   * @param {boolean} create - whether a missing conversation is created.
   * @returns {Promise<string | null>} the conversation id, or null when nothing was written.
   */
  #append(role, input, create) {
    const project = input?.project
    const nativeSessionId = input?.nativeSessionId
    if (!isProject(project) || !isNativeSessionId(nativeSessionId)) {
      this.#warn('conversation history: refusing a record without a canonical project and native session id')
      return Promise.resolve(null)
    }
    const nativeTitle = typeof input.nativeTitle === 'string' ? input.nativeTitle : null
    return this.#enqueue(async () => {
      let record = this.#findByNative(project, nativeSessionId)
      if (record === undefined) {
        if (!create) return null
        record = await this.#create(project, nativeSessionId, nativeTitle)
      }
      const now = this.#instant()
      const text = typeof input.text === 'string' ? input.text : ''
      const message = { role, text: capMessage(role === 'user' ? text : text.trim()), at: now }
      if (role === 'assistant') Object.assign(message, boundAssistantExtras(input))
      const messages = [...record.messages, message]
      if (messages.length > MAX_HISTORY_MESSAGES) messages.splice(0, messages.length - MAX_HISTORY_MESSAGES)
      boundConversationExtras(messages)
      const title = record.title === ''
        ? create ? titleFromUserText(capMessage(text.trim())) : ''
        : record.title
      const next = {
        ...record,
        ...(Array.isArray(input.additionalDirectories) ? { additionalDirectories: input.additionalDirectories.slice() } : {}),
        title,
        updatedAt: now,
        messages,
        summary: { messageCount: messages.length },
      }
      await this.#write(next)
      return next.id
    })
  }

  /**
   * Create one conversation record and enforce the conversation cap.
   * @param {string} project - canonical project directory.
   * @param {string} nativeSessionId - native ACP session id.
   * @param {string | null} nativeTitle - title advertised by the agent, if any.
   * @returns {Promise<object>} the new stored record.
   */
  async #create(project, nativeSessionId, nativeTitle) {
    const now = this.#instant()
    const record = {
      id: randomUUID(),
      project,
      nativeSessionId,
      title: capTitle(nativeTitle ?? ''),
      createdAt: now,
      updatedAt: now,
      messages: [],
      summary: { messageCount: 0 },
    }
    await this.#write(record)
    this.#index.set(this.#nativeKey(project, nativeSessionId), record.id)
    await this.#enforceConversationCap(record.id)
    return record
  }

  /**
   * Validate and durably replace one record.
   * @param {object} record - complete next record.
   * @returns {Promise<void>} resolution after the medium accepted it.
   */
  async #write(record) {
    const parsed = conversationSchema.parse(record)
    await this.#table.put(parsed.id, parsed)
  }

  /**
   * Drop the least recently updated conversations beyond the cap.
   * @param {string} keepId - id that must never be dropped.
   * @returns {Promise<void>} resolution after every needed delete.
   */
  async #enforceConversationCap(keepId) {
    const records = []
    for (const [key, record] of this.#table.entries()) {
      if (typeof record !== 'object' || record === null || typeof record.id !== 'string') continue
      records.push({ key, record })
    }
    if (records.length <= MAX_HISTORY_CONVERSATIONS) return
    records.sort((left, right) => instantEpoch(left.record.updatedAt) - instantEpoch(right.record.updatedAt))
    let excess = records.length - MAX_HISTORY_CONVERSATIONS
    for (const { key } of records) {
      if (excess <= 0) return
      if (key === keepId) continue
      await this.#table.delete(key)
      this.#forget(key)
      excess -= 1
    }
  }

  /**
   * Find a record by its (project, native session) identity.
   * @param {string} project - canonical project directory.
   * @param {string} nativeSessionId - native ACP session id.
   * @returns {object | undefined} the stored record.
   */
  #findByNative(project, nativeSessionId) {
    const key = this.#nativeKey(project, nativeSessionId)
    const id = this.#index.get(key)
    if (id === undefined) return undefined
    const record = this.#table.get(id)
    if (typeof record !== 'object' || record === null
      || record.project !== project || record.nativeSessionId !== nativeSessionId) {
      this.#index.delete(key)
      return undefined
    }
    return record
  }

  /**
   * Rebuild the native-session index from the attached table.
   * @returns {void}
   */
  #rebuildIndex() {
    this.#index.clear()
    for (const [key, record] of this.#table.entries()) {
      if (typeof record !== 'object' || record === null) continue
      if (record.id !== key || !isProject(record.project) || !isNativeSessionId(record.nativeSessionId)) continue
      this.#index.set(this.#nativeKey(record.project, record.nativeSessionId), record.id)
    }
  }

  /**
   * Remove one id from every index entry that points at it.
   * @param {string} id - deleted record id.
   * @returns {void}
   */
  #forget(id) {
    for (const [key, value] of this.#index) {
      if (value === id) this.#index.delete(key)
    }
  }

  /**
   * Wait for the open promise and the write chain before a read.
   * @returns {Promise<void>} resolution when the table is current.
   */
  async #drained() {
    await this.#ready
    await this.#chain
  }

  /**
   * Queue one write job and absorb its failure.
   * @param {() => Promise<unknown>} work - job run inside the chain.
   * @returns {Promise<unknown>} the job result, or null when it failed.
   */
  #enqueue(work) {
    const task = this.#chain.then(async () => {
      await this.#ready
      return work()
    }).catch(error => {
      this.#warn(`conversation history write failed: ${describeError(error)}`)
      return null
    })
    this.#chain = task.then(() => undefined)
    return task
  }

  /**
   * Current instant as the stored RFC 3339 form.
   * @returns {string} UTC instant with milliseconds.
   */
  #instant() {
    const value = this.#now()
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  }

  /**
   * Compose the in-memory identity key.
   * @param {string} project - canonical project directory.
   * @param {string} nativeSessionId - native ACP session id.
   * @returns {string} index key.
   */
  #nativeKey(project, nativeSessionId) {
    return `${project}\u0000${nativeSessionId}`
  }

  /**
   * Log one warning, at most once per distinct message and bounded overall.
   * @param {string} message - diagnostic text.
   * @returns {void}
   */
  #warn(message) {
    const safe = redact(message, REDACT_MAX_CHARS)
    if (this.#warned.size >= 20 || this.#warned.has(safe)) return
    this.#warned.add(safe)
    try {
      this.#logger?.warn?.(safe)
    } catch {
      // A broken logger must not break the chat.
    }
  }
}

/**
 * Build the storage-domain declaration and open it through the mounted
 * facility. The package is imported lazily so a profile without
 * `@deepseek-ai/dsh-storage-domain` still loads the plugin (history then stays
 * in memory).
 * @param {{open: (spec: object) => Promise<object>}} facility - `ctx.get('storageDomain')`.
 * @param {() => Promise<{defineDomain: Function, domainTable: Function}>} [load] - module loader seam.
 * @returns {Promise<object>} the opened domain handle.
 */
export async function openHistoryDomain(facility, load = () => import('@deepseek-ai/dsh-storage-domain')) {
  if (facility === null || typeof facility !== 'object' || typeof facility.open !== 'function') {
    throw new TypeError('storageDomain.open is not available')
  }
  const { defineDomain, domainTable } = await load()
  if (typeof defineDomain !== 'function' || typeof domainTable !== 'function') {
    throw new TypeError('@deepseek-ai/dsh-storage-domain does not export defineDomain/domainTable')
  }
  const spec = defineDomain({
    name: HISTORY_DOMAIN_NAME,
    version: HISTORY_DOMAIN_VERSION,
    compatibleVersions: HISTORY_COMPATIBLE_VERSIONS,
    layout: 'single',
    invalidRecords: 'backup-and-skip',
    tables: { conversations: domainTable(conversationSchema) },
  })
  return facility.open(spec)
}

/** Maximum retained characters for one storage error diagnostic detail. */
const MAX_HISTORY_ERROR_CHARS = 240

/**
 * Render an error for one warning line, redacting secrets and bounding length.
 * @param {unknown} error - caught failure.
 * @returns {string} short sanitized diagnostic.
 */
function describeError(error) {
  const raw = error instanceof Error ? error.message : String(error)
  return redact(raw.replace(/[\r\n]+/g, ' '), MAX_HISTORY_ERROR_CHARS)
}
