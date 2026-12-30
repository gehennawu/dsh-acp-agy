/**
 * Read-only public GitHub release notes fetcher for the ACP plugin and the
 * official Antigravity CLI.
 *
 * Only two hardcoded public repository endpoints are ever queried. No user-
 * supplied URL, repository name, or credential is accepted, and every entry is
 * bounded to display-safe text fields.
 */
import { PLUGIN_VERSION } from './config.js'
import { redact } from './redact.js'

/** Fixed public release API endpoints keyed by target id. */
export const RELEASE_NOTE_ENDPOINTS = Object.freeze({
  plugin: 'https://api.github.com/repos/gehennawu/dsh-acp-agy/releases?per_page=8',
  cli: 'https://api.github.com/repos/google-antigravity/antigravity-cli/releases?per_page=8',
})

/** Default cache lifetime per target (10 minutes). */
export const DEFAULT_RELEASE_NOTES_CACHE_MS = 10 * 60 * 1000

/** Default timeout for fetching public release notes. */
export const DEFAULT_RELEASE_NOTES_TIMEOUT_MS = 15000

/** Hard cap for raw JSON payload bytes. */
export const MAX_RELEASE_NOTES_BYTES = 1024 * 1024

/** Maximum release entries returned to the browser. */
export const MAX_RELEASE_NOTE_ENTRIES = 8

/** Maximum Markdown body characters retained per release entry. */
export const MAX_RELEASE_NOTE_BODY_CHARS = 49152

const MAX_TAG_CHARS = 64
const MAX_NAME_CHARS = 160
const MAX_DATE_CHARS = 64

function boundedText(value, limit) {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/\r\n?/g, '\n').trim()
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

/**
 * Sanitize raw GitHub releases JSON into bounded display entries.
 * @param {unknown} payload - parsed JSON response.
 * @returns {Array<{tag: string, name: string, publishedAt: string | null, prerelease: boolean, body: string}> | null} clean entries, or null when payload is not an array.
 */
export function parseReleaseNotes(payload) {
  if (!Array.isArray(payload)) return null
  const entries = []
  for (const item of payload) {
    if (entries.length >= MAX_RELEASE_NOTE_ENTRIES) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    if (item.draft === true) continue
    const tag = boundedText(item.tag_name, MAX_TAG_CHARS)
    const name = boundedText(item.name, MAX_NAME_CHARS) || tag
    if (tag === '' && name === '') continue
    const publishedAt = boundedText(item.published_at, MAX_DATE_CHARS) || null
    const body = boundedText(item.body, MAX_RELEASE_NOTE_BODY_CHARS)
    entries.push({
      tag: tag || name,
      name,
      publishedAt,
      prerelease: item.prerelease === true,
      body,
    })
  }
  return entries
}

/**
 * Create a bounded, cached release-notes reader for `plugin` and `cli`.
 * @param {{fetch?: typeof globalThis.fetch, now?: () => number, cacheMs?: number, timeoutMs?: number}} [options] - injectable runtime hooks.
 * @returns {{read: (target: unknown, options?: {refresh?: boolean}) => Promise<object>, dispose: () => void}} reader facade.
 */
export function createReleaseNotes(options = {}) {
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const cacheMs = Number.isFinite(options.cacheMs) && options.cacheMs >= 0 ? options.cacheMs : DEFAULT_RELEASE_NOTES_CACHE_MS
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_RELEASE_NOTES_TIMEOUT_MS
  const cache = new Map()
  const inflight = new Map()
  const lifetime = new AbortController()

  async function fetchTarget(target) {
    const endpoint = RELEASE_NOTE_ENDPOINTS[target]
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)])
    let response
    try {
      response = await fetchImpl(endpoint, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `dsh-acp-agy/${PLUGIN_VERSION}`,
        },
        signal,
      })
    } catch (error) {
      throw new Error(redact(error instanceof Error ? error.message : String(error)))
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_RELEASE_NOTES_BYTES) {
      throw new Error('release notes response exceeded size limit')
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('release notes response was not valid JSON')
    }
    const entries = parseReleaseNotes(parsed)
    if (entries === null) {
      throw new Error('release notes response had an unexpected format')
    }
    const record = {
      target,
      fetchedAt: now(),
      stale: false,
      entries,
    }
    cache.set(target, record)
    return { ok: true, value: record }
  }

  return {
    async read(rawTarget, { refresh = false } = {}) {
      const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
      if (!Object.hasOwn(RELEASE_NOTE_ENDPOINTS, target)) {
        return { ok: false, error: { code: 'invalid-request', message: 'target must be plugin or cli' } }
      }
      if (lifetime.signal.aborted) {
        return { ok: false, error: { code: 'release-notes-unavailable', message: 'release notes service has been disposed' } }
      }
      const cached = cache.get(target) ?? null
      if (!refresh && cached !== null && now() - cached.fetchedAt < cacheMs) {
        return { ok: true, value: cached }
      }
      const pending = inflight.get(target)
      if (pending !== undefined) return await pending
      const request = fetchTarget(target)
        .catch(error => {
          if (cached !== null) {
            return { ok: true, value: { ...cached, stale: true } }
          }
          return {
            ok: false,
            error: {
              code: 'release-notes-unavailable',
              message: redact(error instanceof Error ? error.message : String(error ?? 'release notes unavailable')),
            },
          }
        })
        .finally(() => {
          if (inflight.get(target) === request) inflight.delete(target)
        })
      inflight.set(target, request)
      return await request
    },
    dispose() {
      lifetime.abort()
    },
  }
}
