/**
 * Local account-quota read through the official Antigravity CLI.
 *
 * `agy usage --output-format json` is the official 1.5.22 form; its release
 * notes state that it is equivalent to the older `agy -p /usage` print-mode
 * call. Only that one form is used: there is no automatic legacy fallback, so a
 * CLI that rejects it fails closed instead of silently running a different
 * command.
 *
 * The query starts no conversation and never resumes the ACP session, but the
 * official CLI can contact its backend to refresh the snapshot. Results are cached
 * in memory for five minutes;
 * concurrent callers share one child, a failed read keeps serving the last good
 * snapshot with `stale: true`, and a short minimum interval between actual
 * reads stops a forced refresh from hammering the CLI after a success or a
 * failure.
 *
 * One failure is deliberately not a quiet stale success: a command that exits
 * cleanly but whose `response` text holds no recognizable quota row means the
 * CLI answer shape changed. That reports `usage-format-unsupported` (with the
 * last good snapshot, if any, still attached as stale facts) and never replaces
 * that snapshot with an empty result.
 *
 * Nothing here reads credentials, private endpoints or the ACP child's state.
 * Error messages are redacted and truncated before they reach the page.
 */
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { redact } from './redact.js'

/** Official CLI query. The release notes equate it with the legacy `-p /usage` form. */
export const USAGE_ARGS = Object.freeze(['usage', '--output-format', 'json'])

/** Default deadline for one CLI query. */
export const DEFAULT_USAGE_TIMEOUT_MS = 45000

/** Default cap for the CLI's stdout. */
export const DEFAULT_USAGE_MAX_STDOUT_BYTES = 1024 * 1024

/** Default cache lifetime. */
export const DEFAULT_USAGE_CACHE_MS = 5 * 60 * 1000

/** Default minimum interval between two actual CLI reads, success or failure. */
export const DEFAULT_USAGE_MIN_READ_INTERVAL_MS = 30 * 1000

/**
 * Stable code for a completed CLI answer whose text cannot be read as quota.
 *
 * The parser below recognizes the `response` text the CLI has produced so far.
 * No explicit "empty" answer has been observed and none is specified, so this
 * module does not invent one: a completed read with zero recognized rows is
 * treated as an unsupported format rather than as "no plans on this account",
 * because caching it would erase the last good snapshot.
 */
export const USAGE_FORMAT_UNSUPPORTED_CODE = 'usage-format-unsupported'

/**
 * Stable code for an explicit CLI answer saying quota info is unavailable.
 *
 * Added in Antigravity CLI 1.5.28/1.5.29 so missing quota balances report
 * `"quota info unavailable"` instead of `0%`. Kept distinct from
 * `usage-format-unsupported` so the UI does not blame an older CLI version.
 */
export const USAGE_DATA_UNAVAILABLE_CODE = 'usage-data-unavailable'

/** Grace between SIGTERM and SIGKILL for a child that must stop. */
const STOP_GRACE_MS = 1000

/** Grace after `exit` for stdio to drain before settling on the exit facts. */
const EXIT_DRAIN_GRACE_MS = 250

/** Cap for one diagnostic tail included in a failure. */
const MAX_ERROR_TAIL_CHARS = 400

/** One accepted quota table row (percentage remaining). */
const USAGE_ROW = /^\s*([^\t]+?)\s*\t\s*(Weekly|Five Hour) Limit Remaining\s*\t\s*(\d{1,3})\s*%\s*\t\s*(\S+)\s*$/

/** One accepted quota table row (counted remaining balance, 1.5.29+). */
const USAGE_COUNT_ROW = /^\s*([^\t]+?)\s*\t\s*(Weekly|Five Hour) Limit Remaining\s*\t\s*(\d+)\s+remaining\s*(?:\t\s*(\S+))?\s*$/i

/** One accepted quota table row whose data is currently unavailable (1.5.28+). */
const USAGE_UNAVAILABLE_ROW = /^\s*([^\t]+?)\s*\t\s*(Weekly|Five Hour) Limit Remaining\s*\t\s*quota info unavailable\s*(?:\t\s*(\S+))?\s*$/i

/** Standalone notice returned when the CLI has no quota data for any bucket. */
const USAGE_UNAVAILABLE_LINE = /^\s*quota info unavailable\s*$/i

// 1.5.30 may return a server-supplied informational group without buckets.
// Require explicit sharing semantics. Never cache or forward arbitrary prose.
function isSharedNotice(line) {
  if (line.length > 1024 || /limit remaining|unavailable|\b(?:error|failed|not|disabled|denied)\b|\bno (?:shared|pooled)|不可用|失败|未共享|不共享/i.test(line)) return false
  return /\b(?:shared[ -](?:(?:ai |credit |quota )?pool|quota|usage|(?:ai )?credits|limits?)|pooled (?:quota|usage|credits)|(?:quota|usage|credits|limits?) (?:is |are )?(?:shared|pooled))\b/i.test(line)
    || /共享(?:额度|配额|用量|池)|(?:额度|配额|用量)共享/.test(line)
}

/**
 * Strip ANSI escape sequences, control characters, and Unicode format chars
 * from CLI text (matching Antigravity 1.5.31+ headless sanitization on older
 * or wrapped binaries while keeping tab/newline delimiters when parsing).
 * @param {string} text - raw CLI text.
 * @param {{preserveTabsAndNewlines?: boolean}} [options] - delimiter mode.
 * @returns {string} cleaned text.
 */
function stripTerminalFormatting(text, { preserveTabsAndNewlines = false } = {}) {
  let clean = text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/\p{Cf}/gu, '')
  clean = preserveTabsAndNewlines
    ? clean.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    : clean.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
  return clean
}

/**
 * Remove token-looking runs and terminal formatting from one diagnostic message.
 *
 * Quota output should never contain a token; this is defense in depth for a
 * wrapped CLI or a future error payload. Terminal escapes/control chars are
 * removed, Bearer values and long base64-ish runs are replaced, then the tail
 * is bounded.
 * @param {unknown} value - error text.
 * @returns {string} safe, bounded text.
 */
export function redactUsageMessage(value) {
  if (value === null || value === undefined) return ''
  return redact(stripTerminalFormatting(String(value)), MAX_ERROR_TAIL_CHARS)
}

/**
 * Build a typed "the answer shape is not quota" error.
 *
 * The `code` is what `QuotaService` keys on, so the caller can tell a changed
 * CLI answer apart from an unrelated spawn/timeout failure.
 * @param {string} message - private, human-readable reason.
 * @returns {Error & {code: string}} typed parse failure.
 */
function usageFormatError(message, code = USAGE_FORMAT_UNSUPPORTED_CODE) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Build a cancellation error shared by the runner and the service.
 * @returns {Error & {code: string}} abort-shaped error.
 */
function abortError() {
  const error = new Error('usage command was cancelled')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

/**
 * Parse one `${name}\t... Limit Remaining\t...` row (percent, count, or unavailable).
 * @param {string} line - one response line.
 * @returns {{name: string, kind: 'Weekly' | 'Five Hour', remainingPercent: number | null, remainingCount?: number, unavailable?: true, resetsAt: string | null} | null} parsed row.
 */
export function parseUsageRow(line) {
  if (typeof line !== 'string') return null
  const match = USAGE_ROW.exec(line)
  if (match !== null) {
    const percent = Number(match[3])
    if (!Number.isSafeInteger(percent) || percent < 0 || percent > 100) return null
    const name = match[1].trim()
    if (name === '') return null
    return { name, kind: match[2] === 'Weekly' ? 'Weekly' : 'Five Hour', remainingPercent: percent, resetsAt: match[4] }
  }
  const countMatch = USAGE_COUNT_ROW.exec(line)
  if (countMatch !== null) {
    const count = Number(countMatch[3])
    if (!Number.isSafeInteger(count) || count < 0) return null
    const name = countMatch[1].trim()
    if (name === '') return null
    return {
      name,
      kind: countMatch[2] === 'Weekly' ? 'Weekly' : 'Five Hour',
      remainingPercent: null,
      remainingCount: count,
      resetsAt: countMatch[4] ?? null,
    }
  }
  const unavailableMatch = USAGE_UNAVAILABLE_ROW.exec(line)
  if (unavailableMatch !== null) {
    const name = unavailableMatch[1].trim()
    if (name === '') return null
    return {
      name,
      kind: unavailableMatch[2] === 'Weekly' ? 'Weekly' : 'Five Hour',
      remainingPercent: null,
      unavailable: true,
      resetsAt: unavailableMatch[3] ?? null,
    }
  }
  return null
}

/**
 * Parse a reported numeric counter value (finite number or plain numeric string).
 * @param {unknown} value - raw JSON field value.
 * @returns {{valid: boolean, number: number}} parsed result.
 */
function parseCounterValue(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { valid: true, number: value } : { valid: false, number: NaN }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (Number.isFinite(numeric)) return { valid: true, number: numeric }
    }
    return { valid: false, number: NaN }
  }
  return { valid: false, number: NaN }
}

/**
 * Inspect turn/token counters on one parsed envelope.
 *
 * A quota read is a local slash command: every reported turn/token counter
 * must be zero. Nonzero counters or malformed top-level counters are refused
 * rather than shown as quota. When an envelope omits all known counters
 * altogether, parsing stays compatible while reporting `hasZeroCounter: false`
 * so the caller can log an explicit warning.
 * @param {Record<string, unknown>} parsed - parsed JSON envelope.
 * @returns {{positive: string | null, invalid: string | null, hasZeroCounter: boolean}} counter summary.
 */
function inspectUsageCounters(parsed) {
  let hasZeroCounter = false
  for (const key of ['num_turns', 'numTurns', 'total_tokens', 'totalTokens']) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue
    const value = parsed[key]
    if (value === undefined || value === null) continue
    const checked = parseCounterValue(value)
    if (!checked.valid || checked.number < 0) {
      return { positive: null, invalid: key, hasZeroCounter }
    }
    if (checked.number > 0) return { positive: key, invalid: null, hasZeroCounter }
    hasZeroCounter = true
  }
  const usage = parsed.usage
  if (usage !== undefined && usage !== null) {
    if (typeof usage === 'number') {
      if (!Number.isFinite(usage) || usage < 0) return { positive: null, invalid: 'usage', hasZeroCounter }
      if (usage > 0) return { positive: 'usage', invalid: null, hasZeroCounter }
      hasZeroCounter = true
    } else if (typeof usage === 'object' && !Array.isArray(usage)) {
      for (const [key, value] of Object.entries(usage)) {
        if (value === undefined || value === null) continue
        if (typeof value === 'number') {
          if (!Number.isFinite(value) || value < 0) return { positive: null, invalid: `usage.${key}`, hasZeroCounter }
          if (value > 0) return { positive: `usage.${key}`, invalid: null, hasZeroCounter }
          hasZeroCounter = true
        } else if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
          const numeric = Number(value.trim())
          if (!Number.isFinite(numeric) || numeric < 0) return { positive: null, invalid: `usage.${key}`, hasZeroCounter }
          if (numeric > 0) return { positive: `usage.${key}`, invalid: null, hasZeroCounter }
          hasZeroCounter = true
        }
      }
    }
  }
  return { positive: null, invalid: null, hasZeroCounter }
}

/**
 * Parse the CLI's JSON envelope into per-model groups.
 *
 * Unknown and malformed lines are ignored individually, so a response that
 * mixes recognizable rows with headings or wrapper text still parses. Invalid
 * JSON, a missing `response` string and a response with no recognizable row at
 * all fail with `usage-format-unsupported`, because an empty result must never
 * be mistaken for a successful quota snapshot. A nonzero or invalid turn/token
 * counter fails with the separate policy message: the shape was understood, but
 * the read could not be verified as a zero-turn local slash command.
 * @param {string} stdout - raw CLI stdout.
 * @param {{onMissingCounters?: () => void}} [options] - optional diagnostics hook.
 * @throws {Error & {code?: string}} `usage-format-unsupported` when the answer is not quota text.
 * @returns {Array<{name: string, weekly: object | null, fiveHour: object | null, shared?: true}>} groups in first-seen order.
 */
export function parseUsageResponse(stdout, options = {}) {
  let parsed
  try {
    parsed = JSON.parse(String(stdout).trim())
  } catch {
    throw usageFormatError('usage output is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.response !== 'string') {
    throw usageFormatError('usage output has no response text')
  }
  const counters = inspectUsageCounters(parsed)
  if (counters.positive !== null) {
    throw new Error(`usage output reported nonzero ${counters.positive}; refusing a quota read that consumed a model turn`)
  }
  if (counters.invalid !== null) {
    throw new Error(`usage output reported invalid ${counters.invalid}; refusing a quota read with unverifiable turn count`)
  }
  const groups = []
  const byName = new Map()
  let sawUnavailableLine = false
  let shared = false
  const cleanedResponse = stripTerminalFormatting(parsed.response, { preserveTabsAndNewlines: true })
  for (const line of cleanedResponse.split(/\r?\n/)) {
    const row = parseUsageRow(line)
    if (row === null) {
      if (USAGE_UNAVAILABLE_LINE.test(line)) sawUnavailableLine = true
      else if (isSharedNotice(line)) shared = true
      continue
    }
    let group = byName.get(row.name)
    if (group === undefined) {
      group = { name: row.name, weekly: null, fiveHour: null }
      byName.set(row.name, group)
      groups.push(group)
    }
    const value = row.unavailable === true
      ? { remainingPercent: null, unavailable: true, resetsAt: row.resetsAt }
      : row.remainingCount !== undefined
        ? { remainingPercent: null, remainingCount: row.remainingCount, resetsAt: row.resetsAt }
        : { remainingPercent: row.remainingPercent, resetsAt: row.resetsAt }
    if (row.kind === 'Weekly') group.weekly = value
    else group.fiveHour = value
  }
  if (shared && !sawUnavailableLine) groups.push({ name: '', shared: true, weekly: null, fiveHour: null })
  if (groups.length === 0) {
    if (sawUnavailableLine) {
      throw usageFormatError('usage output reported quota info unavailable', USAGE_DATA_UNAVAILABLE_CODE)
    }
    // Keep the guard here, next to parsing: the service only caches what this
    // function returns, and an empty list means the answer was not understood.
    throw usageFormatError('usage output had no recognizable quota rows')
  }
  if (!counters.hasZeroCounter && typeof options?.onMissingCounters === 'function') {
    options.onMissingCounters()
  }
  return groups
}

/**
 * Run the CLI and return its stdout.
 *
 * The child is killed on timeout, on an oversized stdout and on an abort. The
 * promise settles only after the child process itself has exited (`exit`), not
 * merely after its stdio closed: a grandchild that inherited the pipes must not
 * hold the host's process guard forever. A short post-exit drain collects the
 * remaining stdout. Errors carry only a bounded stderr tail; `QuotaService`
 * redacts it before returning it.
 * @param {{executable: unknown, args?: readonly string[], timeoutMs?: number, maxStdoutBytes?: number, env?: NodeJS.ProcessEnv, cwd?: string, signal?: AbortSignal}} options - process facts.
 * @returns {Promise<{stdout: string}>} captured stdout.
 */
export function runBoundedCliCommand(options) {
  const executable = options?.executable
  const args = Array.isArray(options?.args) ? [...options.args] : [...USAGE_ARGS]
  const timeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_USAGE_TIMEOUT_MS
  const maxStdoutBytes = Number.isFinite(options?.maxStdoutBytes) && options.maxStdoutBytes > 0
    ? options.maxStdoutBytes
    : DEFAULT_USAGE_MAX_STDOUT_BYTES
  const env = options?.env ?? process.env
  const cwd = typeof options?.cwd === 'string' && options.cwd !== '' ? options.cwd : undefined
  const signal = options?.signal ?? null
  return new Promise((resolve, reject) => {
    if (typeof executable !== 'string' || !isAbsolute(executable)) {
      reject(new Error('real.command is not configured as an absolute executable'))
      return
    }
    if (signal !== null && signal.aborted) {
      reject(abortError())
      return
    }
    let child
    try {
      child = spawn(executable, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        ...(cwd === undefined ? {} : { cwd }),
        windowsHide: true,
      })
    } catch (error) {
      reject(new Error(`usage command could not start: ${error instanceof Error ? error.message : error}`))
      return
    }
    const chunks = []
    let size = 0
    let stderr = ''
    let failure = null
    let settled = false
    let exited = false
    let exitCode = null
    let exitSignal = null
    let timer = null
    let forceTimer = null
    let exitTimer = null
    let abortListener = null
    const finish = (error, stdout) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (forceTimer !== null) clearTimeout(forceTimer)
      if (exitTimer !== null) clearTimeout(exitTimer)
      if (signal !== null && abortListener !== null) {
        try {
          signal.removeEventListener('abort', abortListener)
        } catch {
          // A foreign signal implementation without removal is harmless.
        }
      }
      // Release our pipe ends so an inherited-stdio grandchild cannot keep the
      // event loop (or the caller's guard) alive after this promise settles.
      try {
        child.stdout?.destroy?.()
        child.stderr?.destroy?.()
        child.unref?.()
      } catch {
        // Streams may already be gone.
      }
      if (error !== null) reject(error)
      else resolve({ stdout })
    }
    const stop = (error, killSignal = 'SIGKILL') => {
      if (failure === null) failure = error
      if (exited) return false
      try {
        child.kill(killSignal)
      } catch {
        // Already gone.
      }
      return true
    }
    abortListener = () => {
      if (!stop(abortError(), 'SIGTERM')) {
        finish(failure)
        return
      }
      forceTimer = setTimeout(() => stop(abortError(), 'SIGKILL'), STOP_GRACE_MS)
      forceTimer.unref?.()
    }
    if (signal !== null && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', abortListener, { once: true })
    }
    timer = setTimeout(() => {
      const timeout = new Error(`usage command timed out after ${timeoutMs} ms`)
      // The process may already be gone while a grandchild still holds stdio.
      if (!stop(timeout, 'SIGTERM')) {
        finish(failure)
        return
      }
      forceTimer = setTimeout(() => {
        stop(timeout, 'SIGKILL')
      }, STOP_GRACE_MS)
      forceTimer.unref?.()
    }, timeoutMs)
    timer.unref?.()

    child.stdout.on('data', chunk => {
      if (failure !== null) return
      size += chunk.length
      if (size > maxStdoutBytes) {
        if (!stop(new Error(`usage output exceeded ${maxStdoutBytes} bytes`))) finish(failure)
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8192)
    })
    child.on('error', error => {
      // A spawn failure has no PID and no exit. Other errors can be from a
      // failed signal; the caller still holds the lease until the child exits.
      if (child.pid === undefined) finish(failure ?? new Error(`usage command could not start: ${error.message}`))
    })
    child.on('exit', (code, exitKillSignal) => {
      exited = true
      exitCode = code
      exitSignal = exitKillSignal
      if (failure !== null) {
        finish(failure)
        return
      }
      // Give stdout/stderr a brief chance to drain, then settle on the exit
      // facts even if an inherited pipe is still open elsewhere.
      exitTimer = setTimeout(() => {
        if (settled) return
        if (exitCode !== 0) {
          const tail = stderr.trim() === '' ? '' : `: ${stderr.trim()}`
          finish(new Error(`usage command exited (${exitSignal ?? `code ${exitCode}`})${tail}`))
          return
        }
        finish(null, Buffer.concat(chunks).toString('utf8'))
      }, EXIT_DRAIN_GRACE_MS)
    })
    child.on('close', (code, closeSignal) => {
      exited = true
      exitCode = code
      exitSignal = closeSignal
      if (failure !== null) {
        finish(failure)
        return
      }
      if (code !== 0) {
        const tail = stderr.trim() === '' ? '' : `: ${stderr.trim()}`
        finish(new Error(`usage command exited (${closeSignal ?? `code ${code}`})${tail}`))
        return
      }
      finish(null, Buffer.concat(chunks).toString('utf8'))
    })
  })
}

/**
 * Five-minute quota cache with in-flight coalescing and a read interval.
 *
 * `get()` owns the cache/read-interval/in-flight decisions. The actual child process
 * is started through an optional `runExclusive(task)` seam supplied by the chat
 * host's process guard, so this module never coordinates with ACP on its own.
 */
export class QuotaService {
  /** @type {'real' | 'offline'} */
  #mode
  /** @type {boolean} */
  #enabled
  /** @type {unknown} */
  #executable
  /** @type {NodeJS.ProcessEnv} */
  #env
  /** @type {string} */
  #cwd
  /** @type {Function} */
  #runner
  /** @type {Function | null} */
  #runExclusive
  /** @type {() => number} */
  #now
  /** @type {number} */
  #cacheMs
  /** @type {number} */
  #minReadIntervalMs
  /** @type {number} */
  #timeoutMs
  /** @type {number} */
  #maxStdoutBytes
  /** @type {{at: number, groups: object[], fetchedAt: string} | null} */
  #cache = null
  /** @type {{at: number, code: string, message: string} | null} */
  #failure = null
  /** @type {number | null} */
  #lastReadAt = null
  /** @type {Promise<object> | null} */
  #inflight = null
  /** @type {AbortController | null} */
  #controller = null
  /** @type {boolean} */
  #disposed = false
  /** @type {Promise<void> | null} */
  #disposePromise = null
  /** @type {{warn?: (message: string) => void} | null} */
  #logger = null
  /** @type {boolean} */
  #warnedMissingCounters = false

  /**
   * @param {{mode?: unknown, enabled?: unknown, executable?: unknown, env?: NodeJS.ProcessEnv, cwd?: string, runner?: Function, now?: () => number, cacheMs?: number, minReadIntervalMs?: number, timeoutMs?: number, maxStdoutBytes?: number, logger?: {warn?: (message: string) => void} | null}} [options] - service seams.
   */
  constructor(options = {}) {
    this.#mode = options.mode
    this.#enabled = options.enabled
    this.#executable = options.executable ?? null
    this.#env = options.env ?? process.env
    this.#cwd = options.cwd ?? process.cwd()
    this.#runner = options.runner ?? runBoundedCliCommand
    this.#runExclusive = typeof options.runExclusive === 'function' ? options.runExclusive : null
    this.#now = options.now ?? (() => Date.now())
    this.#logger = options.logger ?? null
    this.#cacheMs = Number.isFinite(options.cacheMs) && options.cacheMs >= 0 ? options.cacheMs : DEFAULT_USAGE_CACHE_MS
    const readInterval = options.minReadIntervalMs
    this.#minReadIntervalMs = Number.isFinite(readInterval) && readInterval >= 0
      ? readInterval
      : DEFAULT_USAGE_MIN_READ_INTERVAL_MS
    this.#timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_USAGE_TIMEOUT_MS
    this.#maxStdoutBytes = Number.isFinite(options.maxStdoutBytes) && options.maxStdoutBytes > 0
      ? options.maxStdoutBytes
      : DEFAULT_USAGE_MAX_STDOUT_BYTES
  }

  /**
   * Return the cached groups, refreshing when needed or forced.
   *
   * `refresh: true` bypasses the five-minute success cache but never the
   * minimum interval between actual reads. Within that interval a forced
   * refresh returns the cached success as fresh with no error; a cached snapshot
   * that follows a failure stays stale. Concurrent callers share one query. The optional
   * `runExclusive(task)` callback is invoked only for a query that will
   * actually start; `task` takes no arguments and is expected to return the
   * runner's promise. A callback that throws before calling `task` (for example
   * the host's `busy` guard) does not start a child and does not arm the read
   * interval, so its stable `error.code` is preserved.
   *
   * A completed read whose answer shape is not quota is a typed failure with
   * `error.code === 'usage-format-unsupported'`, both on the read itself and
   * during the cooldown that follows it; the last good snapshot, when one
   * exists, is still attached as `value` with `stale: true`.
   * @param {{refresh?: boolean, runExclusive?: Function}} [options] - `refresh: true` bypasses the success cache.
   * @returns {Promise<{ok: true, value: {groups: object[], fetchedAt: string, stale: boolean}} | {ok: false, value?: {groups: object[], fetchedAt: string, stale: boolean}, error: {code: string, message: string}}>} outcome.
   */
  async get(options = {}) {
    if (this.#disposed) return this.#errorOutcome('disposed', 'the quota service was disposed')
    const unavailable = this.#unavailable()
    if (unavailable !== null) return this.#errorOutcome(unavailable.code, unavailable.message)
    if (this.#inflight !== null) return await this.#inflight
    const now = this.#now()
    if (options.refresh !== true && this.#failure === null && this.#cache !== null && now - this.#cache.at < this.#cacheMs) {
      return this.#successOutcome(this.#cache, false)
    }
    if (this.#lastReadAt !== null && now - this.#lastReadAt < this.#minReadIntervalMs) {
      // Keep a format failure's own reason for the whole cooldown: a stale
      // success (cached numbers, no error) or a bare `usage-cooldown` would
      // hide that the CLI's answer shape is what broke.
      if (this.#failure !== null && (this.#failure.code === USAGE_FORMAT_UNSUPPORTED_CODE || this.#failure.code === USAGE_DATA_UNAVAILABLE_CODE)) {
        return this.#errorOutcome(this.#failure.code, this.#failure.message)
      }
      if (this.#cache !== null) {
        return { ok: true, value: { groups: this.#cache.groups, fetchedAt: this.#cache.fetchedAt, stale: this.#failure !== null } }
      }
      const remaining = Math.max(0, this.#minReadIntervalMs - (now - this.#lastReadAt))
      return {
        ok: false,
        error: {
          code: 'usage-cooldown',
          message: `the last quota read failed; retry in ${Math.ceil(remaining / 1000)} s`,
        },
      }
    }
    const runExclusive = typeof options.runExclusive === 'function' ? options.runExclusive : this.#runExclusive
    this.#inflight = this.#fetch(runExclusive)
    return await this.#inflight
  }

  /**
   * Discard the in-memory cached snapshot and failure state (for example when
   * switching accounts or authentication profiles). Keeps `#lastReadAt` intact
   * so clearing the cache never bypasses the CLI read cooldown.
   * @returns {void}
   */
  clear() {
    this.#cache = null
    this.#failure = null
  }

  /**
   * Cancel an in-flight query and wait for the child to exit.
   *
   * Idempotent. The returned promise resolves after the child has exited
   * and after in-flight callers have settled, so a caller may release a global
   * process guard once it resolves.
   * @returns {Promise<void>} resolution after cancellation has settled.
   */
  dispose() {
    if (this.#disposePromise !== null) return this.#disposePromise
    this.#disposed = true
    const controller = this.#controller
    const inflight = this.#inflight
    this.#disposePromise = (async () => {
      if (controller !== null) {
        try {
          controller.abort()
        } catch {
          // An already-settled controller is harmless.
        }
      }
      if (inflight !== null) {
        try {
          await inflight
        } catch {
          // get() normalizes failures; a throw here must not block disposal.
        }
      }
    })()
    return this.#disposePromise
  }

  /**
   * Explain why this service may not start a CLI query, or null when it may.
   * @returns {{code: string, message: string} | null} typed refusal.
   */
  #unavailable() {
    if (this.#mode !== 'real') {
      return { code: 'usage-unavailable', message: 'account quota is available only in real mode' }
    }
    if (this.#enabled !== true) {
      return { code: 'usage-unavailable', message: 'real mode is disabled; quota reads stay unavailable' }
    }
    if (typeof this.#executable !== 'string' || !isAbsolute(this.#executable)) {
      return { code: 'usage-unavailable', message: 'real.command is not configured as an absolute executable' }
    }
    return null
  }

  /**
   * Build one successful outcome without exposing the cache object itself.
   * @param {{groups: object[], fetchedAt: string}} cache - snapshot.
   * @param {boolean} stale - whether this is a fallback snapshot.
   * @returns {{ok: true, value: {groups: object[], fetchedAt: string, stale: boolean}}} outcome.
   */
  #successOutcome(cache, stale) {
    return { ok: true, value: { groups: cache.groups, fetchedAt: cache.fetchedAt, stale } }
  }

  /**
   * The last good snapshot, marked stale, or null when there is none.
   * @returns {{groups: object[], fetchedAt: string, stale: true} | null} stale value.
   */
  #staleValue() {
    return this.#cache === null
      ? null
      : { groups: this.#cache.groups, fetchedAt: this.#cache.fetchedAt, stale: true }
  }

  /**
   * Build a typed failure while keeping a stale snapshot when one exists.
   * @param {string} code - stable machine code.
   * @param {string} message - redacted detail.
   * @returns {{ok: false, value?: object, error: {code: string, message: string}}} outcome.
   */
  #errorOutcome(code, message) {
    const value = this.#staleValue()
    return value === null
      ? { ok: false, error: { code, message } }
      : { ok: false, value, error: { code, message } }
  }

  #warnMissingCounters() {
    if (this.#warnedMissingCounters) return
    this.#warnedMissingCounters = true
    try {
      this.#logger?.warn?.('antigravity chat: usage output omitted zero-turn/token counters (num_turns / usage); allowing snapshot for compatibility')
    } catch {
      // A broken logger must not break quota reads.
    }
  }

  /**
   * Run one query through the optional process guard and normalize its result.
   * @param {Function | null} runExclusive - host guard, or null to run directly.
   * @returns {Promise<object>} normalized outcome.
   */
  #fetch(runExclusive) {
    const controller = new AbortController()
    this.#controller = controller
    let started = false
    const task = () => {
      started = true
      this.#lastReadAt = this.#now()
      return this.#runner({
        executable: this.#executable,
        args: [...USAGE_ARGS],
        env: this.#env,
        cwd: this.#cwd,
        timeoutMs: this.#timeoutMs,
        maxStdoutBytes: this.#maxStdoutBytes,
        signal: controller.signal,
      })
    }
    const run = (async () => {
      try {
        const result = runExclusive === null ? await task() : await runExclusive(task)
        if (controller.signal.aborted) throw abortError()
        const stdout = typeof result === 'string' ? result : result?.stdout
        if (typeof stdout !== 'string') throw new Error('usage command returned no stdout')
        const groups = parseUsageResponse(stdout, { onMissingCounters: () => this.#warnMissingCounters() })
        const at = this.#now()
        this.#failure = null
        this.#cache = { at, groups, fetchedAt: new Date(at).toISOString() }
        return this.#successOutcome(this.#cache, false)
      } catch (error) {
        if (this.#disposed || controller.signal.aborted) {
          return this.#errorOutcome('disposed', 'the quota service was disposed')
        }
        if (started) {
          const message = redactUsageMessage(error instanceof Error ? error.message : error)
          const typedFailure = error?.code === USAGE_FORMAT_UNSUPPORTED_CODE || error?.code === USAGE_DATA_UNAVAILABLE_CODE
          const code = typedFailure ? error.code : 'usage-failed'
          this.#failure = { at: this.#now(), code, message }
          if (typedFailure) {
            // An unreadable answer or explicit unavailable notice must not
            // replace the last good snapshot with an empty list. Attach any
            // prior snapshot as stale facts and keep the typed failure code.
            return this.#errorOutcome(code, message)
          }
          const value = this.#staleValue()
          // A failed refresh quietly keeps the last good numbers. A first
          // failure has nothing to show, so it stays a typed error.
          return value !== null ? { ok: true, value } : { ok: false, error: { code: 'usage-failed', message } }
        }
        // The guard refused before any child existed: preserve its code and do
        // not arm the cooldown, because no query was spent.
        const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'usage-unavailable'
        const message = redactUsageMessage(error instanceof Error ? error.message : error)
        return this.#errorOutcome(code, message)
      }
    })().finally(() => {
      if (this.#controller === controller) this.#controller = null
      if (this.#inflight === run) this.#inflight = null
    })
    return run
  }
}
