/**
 * Normalization and validation for ACP `session/list` results.
 *
 * The agent, not this client, owns session history. `session/list` is therefore
 * untrusted input: it may name sessions from another workspace, repeat ids,
 * omit fields, or report a percent-encoded `cwd` (Antigravity 1.5.17 does this
 * for paths containing spaces or non-ASCII characters). This module keeps the
 * browser contract narrow (`{id, title, updatedAt}`), bounds every value, and
 * only accepts a row when its `cwd` canonicalizes to the exact project the
 * caller asked about.
 *
 * The percent-decoding path deliberately does not "clean up" a path that is
 * merely similar to the target. A decoded candidate must resolve to the same
 * directory as the already-canonical target. Prefixes, suffixes, aliases that
 * resolve elsewhere, and undecodable values are rejected, so a hostile or buggy
 * agent cannot widen the set of projects whose sessions this page shows.
 */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/** Most sessions one listing returns, across every page. */
export const MAX_LISTED_SESSIONS = 50

/** Most `session/list` pages this client asks for before truncating. */
export const MAX_LIST_PAGES = 10

/** Most raw candidates inspected in one page. */
const MAX_PAGE_CANDIDATES = 200

/** Longest accepted session id, in characters. */
const MAX_SESSION_ID = 512

/** Longest retained session title, in characters. */
const MAX_SESSION_TITLE = 200

/** Longest accepted `updatedAt` value, in characters. */
const MAX_UPDATED_AT = 64

/** Longest accepted opaque cursor, in characters. */
const MAX_CURSOR = 1024

/** Maximum additional roots accepted in one session. */
export const MAX_ADDITIONAL_DIRECTORIES = 8

/**
 * Collapse untrusted display text to one bounded line.
 * @param {unknown} value - candidate text.
 * @param {number} limit - maximum retained characters.
 * @returns {string} normalized text; empty for anything unusable.
 */
function displayText(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return text.length > limit ? text.slice(0, limit) : text
}

/**
 * Read one opaque session id without rewriting it.
 *
 * The id is sent back to the agent verbatim, so it is copied, never trimmed or
 * percent-decoded. Control characters and unbounded values are refused because
 * they cannot be a usable session handle.
 * @param {unknown} value - candidate id.
 * @returns {string | null} the id, or null when unusable.
 */
function sessionId(value) {
  if (typeof value !== 'string') return null
  if (value === '' || value.length > MAX_SESSION_ID || value.trim() === '') return null
  if (/[\u0000-\u001f\u007f]/u.test(value)) return null
  return value
}

/**
 * Read one ISO 8601 timestamp, or null.
 * @param {unknown} value - candidate timestamp.
 * @returns {string | null} the timestamp when parseable and bounded.
 */
function timestamp(value) {
  if (typeof value !== 'string' || value.length > MAX_UPDATED_AT) return null
  return Number.isNaN(Date.parse(value)) ? null : value
}

/**
 * Normalize one raw `SessionInfo` object.
 *
 * The returned object keeps the raw `cwd` for the caller to validate; it is not
 * part of the browser contract.
 * @param {unknown} value - raw session entry.
 * @returns {{id: string, cwd: string, title: string, updatedAt: string | null} | null} normalized entry.
 */
export function normalizeSessionInfo(value) {
  if (typeof value !== 'object' || value === null) return null
  const id = sessionId(value.sessionId)
  if (id === null) return null
  if (typeof value.cwd !== 'string' || !isAbsolute(value.cwd)) return null
  return {
    id,
    cwd: value.cwd,
    title: displayText(value.title, MAX_SESSION_TITLE),
    updatedAt: timestamp(value.updatedAt),
  }
}

/**
 * Decide whether one agent-reported `cwd` names exactly the canonical project.
 *
 * A raw match is accepted directly. When the raw value contains percent escapes,
 * one decoded candidate is tried as well, because Antigravity 1.5.17 reports
 * `My%20Project` for a directory literally named `My Project`. Both candidates
 * must canonicalize (realpath) to the same directory as the target, so a
 * lookalike path is not included.
 * @param {string} rawCwd - agent-reported cwd.
 * @param {string} canonicalTarget - canonical project directory already resolved by the host.
 * @returns {boolean} whether the row belongs to that project.
 */
export function canonicalCwdMatches(rawCwd, canonicalTarget) {
  if (typeof rawCwd !== 'string' || !isAbsolute(rawCwd)) return false
  const candidates = new Set([rawCwd])
  if (rawCwd.includes('%')) {
    try {
      const decoded = decodeURIComponent(rawCwd)
      if (decoded !== rawCwd && isAbsolute(decoded)) candidates.add(decoded)
    } catch {
      // A malformed escape is not a path this client can validate.
    }
  }
  for (const candidate of candidates) {
    try {
      if (realpathSync(candidate) === canonicalTarget && statSync(canonicalTarget).isDirectory()) return true
    } catch {
      // Missing or unreadable candidates do not belong to the project.
    }
  }
  return false
}

/**
 * Normalize one `session/list` page and keep only rows for the target project.
 *
 * A malformed result is reported to the caller as `null`; an empty `sessions`
 * array is a legitimate empty page.
 * @param {unknown} result - raw JSON-RPC result.
 * @param {string} canonicalTarget - canonical project directory.
 * @returns {{sessions: Array<{id: string, title: string, updatedAt: string | null}>, nextCursor: string | null} | null} normalized page.
 */
export function readSessionListPage(result, canonicalTarget) {
  if (typeof result !== 'object' || result === null || !Array.isArray(result.sessions)) return null
  const sessions = []
  const seen = new Set()
  for (const candidate of result.sessions.slice(0, MAX_PAGE_CANDIDATES)) {
    if (sessions.length >= MAX_LISTED_SESSIONS) break
    const info = normalizeSessionInfo(candidate)
    if (info === null || !canonicalCwdMatches(info.cwd, canonicalTarget)) continue
    if (seen.has(info.id)) continue
    seen.add(info.id)
    const roots = candidate.additionalDirectories
    sessions.push({ id: info.id, title: info.title, updatedAt: info.updatedAt,
      ...(roots === undefined ? {} : { additionalDirectories: Array.isArray(roots)
        && roots.length <= MAX_ADDITIONAL_DIRECTORIES
        && roots.every(path => typeof path === 'string' && path.length <= 4096 && isAbsolute(path))
        ? roots : null }),
    })
  }
  const rawCursor = result.nextCursor
  const nextCursor = typeof rawCursor === 'string' && rawCursor !== '' && rawCursor.length <= MAX_CURSOR
    ? rawCursor
    : null
  return { sessions, nextCursor }
}
