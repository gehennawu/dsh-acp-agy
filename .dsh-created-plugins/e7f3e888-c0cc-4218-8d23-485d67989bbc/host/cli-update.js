/**
 * Official Antigravity CLI update check and verified self-update installer.
 *
 * Reads the same public release manifest endpoint used by the official
 * `install.sh` bootstrapper, validates the download URL and SHA-512 digest,
 * extracts the `antigravity` binary from `.tar.gz`, and atomically replaces the
 * configured `real.command` executable only when the Host process gate confirms
 * no Antigravity process is active.
 *
 * Nothing here reads credentials, opens an ACP session, or accepts URLs or
 * filesystem paths from browser requests.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join, isAbsolute } from 'node:path'
import { createGunzip } from 'node:zlib'
import { redact } from './redact.js'

/** Official Antigravity CLI release manifest base URL (from official install.sh). */
export const DEFAULT_MANIFEST_BASE_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'

/** Official GCS archive prefix accepted in release manifests. */
export const DEFAULT_ALLOWED_DOWNLOAD_PREFIXES = Object.freeze([
  'https://storage.googleapis.com/antigravity-public/antigravity-cli/',
])

/** Default timeout for fetching the release manifest JSON. */
export const DEFAULT_CHECK_TIMEOUT_MS = 15000

/** Default timeout for downloading and installing a CLI release archive. */
export const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000

/** Hard cap for a manifest JSON response. */
export const MAX_MANIFEST_BYTES = 64 * 1024

/** Hard cap for a downloaded release archive. */
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024

/** Hard cap for an extracted CLI binary. */
export const MAX_BINARY_BYTES = 1024 * 1024 * 1024

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const SHA512_RE = /^[0-9a-f]{128}$/i

/**
 * Create a typed update error whose `code` reaches the UI cleanly.
 * @param {string} code - stable machine error code.
 * @param {string} message - concise diagnostic detail.
 * @returns {Error & {code: string}} typed error.
 */
function updateError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Detect whether the current Linux host uses musl libc.
 * @returns {boolean} true when musl is detected.
 */
function detectLinuxMusl() {
  if (existsSync('/lib/libc.musl-x86_64.so.1') || existsSync('/lib/libc.musl-aarch64.so.1')) return true
  const header = process.report?.getReport?.()?.header
  if (header && typeof header === 'object' && typeof header.glibcVersionRuntime === 'string' && header.glibcVersionRuntime !== '') {
    return false
  }
  return existsSync('/lib/ld-musl-x86_64.so.1') || existsSync('/lib/ld-musl-aarch64.so.1')
}

/**
 * Map runtime OS, architecture, and libc to the official manifest platform key.
 * @param {{platform?: string, arch?: string, isMusl?: boolean | (() => boolean)}} [info] - optional platform overrides.
 * @returns {string | null} manifest key such as `linux_amd64`, or null if unsupported.
 */
export function resolveManifestPlatform(info = {}) {
  const platform = info.platform ?? process.platform
  const arch = info.arch ?? process.arch
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null
  if (cpu === null) return null
  if (platform === 'darwin') return `darwin_${cpu}`
  if (platform === 'linux') {
    const musl = typeof info.isMusl === 'function' ? info.isMusl() : typeof info.isMusl === 'boolean' ? info.isMusl : detectLinuxMusl()
    return musl ? `linux_${cpu}_musl` : `linux_${cpu}`
  }
  return null
}

/**
 * Compare two dotted semver strings (with optional pre-release identifiers).
 * @param {unknown} left - first version.
 * @param {unknown} right - second version.
 * @returns {-1 | 0 | 1 | null} comparison result, or null when either input is invalid.
 */
export function compareSemver(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return null
  const a = SEMVER_RE.exec(left.trim())
  const b = SEMVER_RE.exec(right.trim())
  if (a === null || b === null) return null
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(a[i]) - Number(b[i])
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  const preA = a[4] ?? null
  const preB = b[4] ?? null
  if (preA === null && preB === null) return 0
  if (preA === null) return 1
  if (preB === null) return -1
  const partsA = preA.split('.')
  const partsB = preB.split('.')
  const count = Math.max(partsA.length, partsB.length)
  for (let i = 0; i < count; i += 1) {
    if (i >= partsA.length) return -1
    if (i >= partsB.length) return 1
    const idA = partsA[i]
    const idB = partsB[i]
    const numA = /^\d+$/.test(idA)
    const numB = /^\d+$/.test(idB)
    if (numA && numB) {
      const diff = Number(idA) - Number(idB)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (numA !== numB) {
      return numA ? -1 : 1
    } else if (idA !== idB) {
      return idA < idB ? -1 : 1
    }
  }
  return 0
}

/**
 * Validate a release package URL against the allowed official download prefixes.
 * @param {unknown} rawUrl - candidate URL.
 * @param {readonly string[]} [allowedPrefixes] - accepted URL prefixes.
 * @returns {string} validated URL string.
 */
export function validateDownloadUrl(rawUrl, allowedPrefixes = DEFAULT_ALLOWED_DOWNLOAD_PREFIXES) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw updateError('update-manifest-invalid', 'release manifest omitted package url')
  }
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw updateError('update-manifest-invalid', 'release manifest url is malformed')
  }
  const allowsHttp = allowedPrefixes.some(prefix => prefix.startsWith('http://'))
  if (parsed.protocol !== 'https:' && !(allowsHttp && parsed.protocol === 'http:')) {
    throw updateError('update-manifest-invalid', 'release package url must use HTTPS')
  }
  if (!allowedPrefixes.some(prefix => parsed.href.startsWith(prefix))) {
    throw updateError('update-manifest-invalid', 'release package url is outside the official host')
  }
  return parsed.href
}

/**
 * Validate and normalize an Antigravity CLI release manifest JSON object.
 * @param {unknown} payload - parsed manifest JSON.
 * @param {readonly string[]} [allowedPrefixes] - accepted package URL prefixes.
 * @returns {{version: string, url: string, sha512: string}} validated manifest.
 */
export function parseManifest(payload, allowedPrefixes = DEFAULT_ALLOWED_DOWNLOAD_PREFIXES) {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw updateError('update-manifest-invalid', 'release manifest must be a JSON object')
  }
  const version = typeof payload.version === 'string' ? payload.version.trim() : ''
  if (!SEMVER_RE.test(version)) {
    throw updateError('update-manifest-invalid', 'release manifest has an invalid version')
  }
  const sha512 = typeof payload.sha512 === 'string' ? payload.sha512.trim().toLowerCase() : ''
  if (!SHA512_RE.test(sha512)) {
    throw updateError('update-manifest-invalid', 'release manifest has an invalid sha512 checksum')
  }
  const url = validateDownloadUrl(payload.url, allowedPrefixes)
  return { version, url, sha512 }
}

/**
 * Parse a null-terminated ASCII/UTF-8 string from a tar header slice.
 * @param {Buffer} header - 512-byte tar header block.
 * @param {number} start - start byte offset.
 * @param {number} end - exclusive end byte offset.
 * @returns {string} extracted string.
 */
function readTarString(header, start, end) {
  const zero = header.indexOf(0, start)
  const limit = zero >= 0 && zero < end ? zero : end
  return header.subarray(start, limit).toString('utf8')
}

/**
 * Parse an octal size field from a tar header block.
 * @param {Buffer} header - 512-byte tar header block.
 * @returns {number} non-negative integer size.
 */
function readTarSize(header) {
  const raw = readTarString(header, 124, 136).trim()
  if (raw === '') return 0
  if (!/^[0-7]+$/.test(raw)) {
    throw updateError('update-archive-invalid', 'tar header contains an invalid file size')
  }
  const size = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(size) || size < 0) {
    throw updateError('update-archive-invalid', 'tar header size is out of range')
  }
  return size
}

/**
 * Parse a PAX extended header payload for an overriding `path` attribute.
 * @param {Buffer} data - PAX record bytes.
 * @returns {string | null} path override when present.
 */
function parsePaxPath(data) {
  const text = data.toString('utf8')
  let offset = 0
  while (offset < text.length) {
    const space = text.indexOf(' ', offset)
    if (space <= offset) break
    const length = Number(text.slice(offset, space))
    if (!Number.isInteger(length) || length <= 0 || offset + length > text.length) break
    const record = text.slice(space + 1, offset + length).replace(/\n$/, '')
    if (record.startsWith('path=')) return record.slice(5)
    offset += length
  }
  return null
}

/**
 * Extract the `antigravity` binary from a `.tar.gz` archive without buffering it in memory.
 * @param {string} archivePath - path to the verified `.tar.gz` file.
 * @param {string} outputPath - staging file path for the extracted binary.
 * @param {{signal?: AbortSignal | null, maxBinaryBytes?: number}} [options] - extraction controls.
 * @returns {Promise<void>} resolution once the binary is written and flushed.
 */
export async function extractBinaryFromTarGz(archivePath, outputPath, options = {}) {
  const signal = options.signal ?? null
  const maxBinaryBytes = options.maxBinaryBytes ?? MAX_BINARY_BYTES
  const source = createReadStream(archivePath)
  const gunzip = createGunzip()
  const stream = source.pipe(gunzip)
  const cleanupStreams = () => {
    try { source.destroy() } catch {}
    try { gunzip.destroy() } catch {}
  }
  const onAbort = () => cleanupStreams()
  if (signal !== null) {
    if (signal.aborted) {
      cleanupStreams()
      throw updateError('update-aborted', 'update installation was cancelled')
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }

  let buffer = Buffer.alloc(0)
  let state = 'header'
  let remaining = 0
  let padding = 0
  let pendingPath = null
  let collectChunks = []
  let paxMode = null
  let writer = null
  let found = false

  const closeWriter = () => new Promise((resolve, reject) => {
    if (writer === null) {
      resolve()
      return
    }
    const target = writer
    writer = null
    target.once('error', reject)
    target.end(() => resolve())
  })

  const writeChunk = chunk => new Promise((resolve, reject) => {
    if (writer === null) {
      reject(new Error('missing tar output stream'))
      return
    }
    if (writer.write(chunk)) {
      resolve()
      return
    }
    writer.once('drain', resolve)
    writer.once('error', reject)
  })

  try {
    for await (const rawChunk of stream) {
      if (signal?.aborted) throw updateError('update-aborted', 'update installation was cancelled')
      buffer = buffer.length === 0 ? rawChunk : Buffer.concat([buffer, rawChunk])
      while (buffer.length > 0 && !found) {
        if (state === 'header') {
          if (buffer.length < 512) break
          const header = buffer.subarray(0, 512)
          buffer = buffer.subarray(512)
          if (header.every(byte => byte === 0)) {
            state = 'eof'
            break
          }
          const size = readTarSize(header)
          const typeflag = String.fromCharCode(header[156])
          const magic = readTarString(header, 257, 263)
          const prefix = magic.startsWith('ustar') ? readTarString(header, 345, 500) : ''
          const rawName = readTarString(header, 0, 100)
          const defaultName = prefix !== '' ? `${prefix}/${rawName}` : rawName
          const entryName = (pendingPath ?? defaultName).replace(/^\.\//, '')
          pendingPath = null
          padding = (512 - (size % 512)) % 512

          if (typeflag === 'x' || typeflag === 'L') {
            if (size > MAX_MANIFEST_BYTES) {
              throw updateError('update-archive-invalid', 'tar metadata entry exceeds limit')
            }
            paxMode = typeflag
            collectChunks = []
            remaining = size
            state = size === 0 ? 'skip' : 'collect'
          } else if ((typeflag === '0' || typeflag === '\0') && entryName === 'antigravity') {
            if (size <= 0 || size > maxBinaryBytes) {
              throw updateError('update-archive-invalid', 'extracted binary size is outside allowed bounds')
            }
            writer = createWriteStream(outputPath, { flags: 'wx', mode: 0o755 })
            remaining = size
            state = 'extract'
          } else {
            remaining = size
            state = size === 0 ? 'skip' : 'skip-data'
          }
          continue
        }

        if (state === 'collect') {
          const take = Math.min(remaining, buffer.length)
          collectChunks.push(buffer.subarray(0, take))
          buffer = buffer.subarray(take)
          remaining -= take
          if (remaining === 0) {
            const payload = Buffer.concat(collectChunks)
            collectChunks = []
            if (paxMode === 'x') pendingPath = parsePaxPath(payload)
            else if (paxMode === 'L') pendingPath = payload.toString('utf8').replace(/\0+$/, '')
            paxMode = null
            state = 'skip'
          }
          continue
        }

        if (state === 'extract') {
          const take = Math.min(remaining, buffer.length)
          const slice = buffer.subarray(0, take)
          buffer = buffer.subarray(take)
          remaining -= take
          if (slice.length > 0) await writeChunk(slice)
          if (remaining === 0) {
            await closeWriter()
            found = true
          }
          continue
        }

        if (state === 'skip-data') {
          const take = Math.min(remaining, buffer.length)
          buffer = buffer.subarray(take)
          remaining -= take
          if (remaining === 0) state = 'skip'
          continue
        }

        if (state === 'skip') {
          const take = Math.min(padding, buffer.length)
          buffer = buffer.subarray(take)
          padding -= take
          if (padding === 0) state = 'header'
          continue
        }

        if (state === 'eof') break
      }
      if (found || state === 'eof') break
    }
    if (!found) {
      throw updateError('update-archive-invalid', 'release archive did not contain the antigravity binary')
    }
  } finally {
    if (signal !== null) signal.removeEventListener('abort', onAbort)
    if (writer !== null) {
      try { writer.destroy() } catch {}
    }
    cleanupStreams()
  }
}

/**
 * Normalize one caught error into a stable `{code, message}` pair.
 * @param {unknown} error - caught failure.
 * @param {string} fallbackCode - code used when `error.code` is absent.
 * @returns {{code: string, message: string}} safe error object.
 */
function normalizeError(error, fallbackCode) {
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') {
    if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EROFS') {
      return { code: 'update-permission-denied', message: redact(error.message ?? 'permission denied') }
    }
    if (error.code === 'ENOENT') {
      return { code: 'update-target-missing', message: redact(error.message ?? 'CLI target does not exist') }
    }
    if (error.code === 'ABORT_ERR' || error.name === 'AbortError') {
      return { code: 'update-aborted', message: 'update request timed out or was cancelled' }
    }
    return { code: error.code, message: redact(error instanceof Error ? error.message : String(error)) }
  }
  const message = redact(error instanceof Error ? error.message : String(error ?? 'update failed'))
  return { code: fallbackCode, message }
}

/**
 * Check for Antigravity CLI updates and install verified releases atomically.
 */
export class CliUpdateService {
  #mode
  #enabled
  #executable
  #cliInfo
  #runExclusive
  #fetch
  #manifestBaseUrl
  #allowedDownloadPrefixes
  #platformInfo
  #now
  #checkTimeoutMs
  #installTimeoutMs
  #disposed = false
  #controller = null
  #inflightCheck = null
  #inflightInstall = null
  #state = {
    checkedAt: null,
    latestVersion: null,
    updatedAt: null,
    updatedToVersion: null,
    error: null,
  }

  /**
   * @param {{mode?: unknown, enabled?: unknown, executable?: unknown, cliInfo?: {read: () => object, ensure?: () => Promise<object>, invalidate?: () => void}, runExclusive?: Function, fetchImpl?: typeof fetch, manifestBaseUrl?: string, allowedDownloadPrefixes?: readonly string[], platformInfo?: {platform?: string, arch?: string, isMusl?: boolean | (() => boolean)}, now?: () => number, checkTimeoutMs?: number, installTimeoutMs?: number}} [options] - service seams.
   */
  constructor(options = {}) {
    this.#mode = options.mode
    this.#enabled = options.enabled
    this.#executable = options.executable ?? null
    this.#cliInfo = options.cliInfo ?? { read: () => ({ path: null, installedAt: null, installedVersion: null }) }
    this.#runExclusive = typeof options.runExclusive === 'function' ? options.runExclusive : null
    this.#fetch = options.fetchImpl ?? globalThis.fetch
    this.#manifestBaseUrl = (options.manifestBaseUrl ?? DEFAULT_MANIFEST_BASE_URL).replace(/\/+$/, '')
    this.#allowedDownloadPrefixes = options.allowedDownloadPrefixes ?? DEFAULT_ALLOWED_DOWNLOAD_PREFIXES
    this.#platformInfo = options.platformInfo ?? {}
    this.#now = options.now ?? (() => Date.now())
    this.#checkTimeoutMs = Number.isFinite(options.checkTimeoutMs) && options.checkTimeoutMs > 0
      ? options.checkTimeoutMs
      : DEFAULT_CHECK_TIMEOUT_MS
    this.#installTimeoutMs = Number.isFinite(options.installTimeoutMs) && options.installTimeoutMs > 0
      ? options.installTimeoutMs
      : DEFAULT_INSTALL_TIMEOUT_MS
  }

  /**
   * Synchronous update status snapshot for `/diagnostics`.
   * @returns {object} JSON-safe status view.
   */
  getStatus() {
    const supported = this.#unavailable() === null
    const cli = this.#cliInfo.read()
    const installedVersion = typeof cli?.installedVersion === 'string' && cli.installedVersion !== '' ? cli.installedVersion : null
    const latestVersion = this.#state.latestVersion
    const compared = installedVersion !== null && latestVersion !== null ? compareSemver(installedVersion, latestVersion) : null
    return {
      supported,
      checking: this.#inflightCheck !== null,
      installing: this.#inflightInstall !== null,
      checkedAt: this.#state.checkedAt,
      installedVersion,
      latestVersion,
      updateAvailable: compared === null ? null : compared < 0,
      updatedAt: this.#state.updatedAt,
      updatedToVersion: this.#state.updatedToVersion,
      error: this.#state.error,
    }
  }

  /**
   * Query the official release manifest to check whether a newer CLI version is available.
   * @returns {Promise<{ok: true, value: object} | {ok: false, value: object, error: {code: string, message: string}}>} check outcome.
   */
  async check() {
    if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')
    const unavailable = this.#unavailable()
    if (unavailable !== null) return this.#failureOutcome(unavailable.code, unavailable.message)
    if (this.#inflightInstall !== null) {
      return this.#failureOutcome('update-in-progress', 'a CLI update installation is already running')
    }
    if (this.#inflightCheck !== null) return await this.#inflightCheck
    const run = this.#runCheck().finally(() => {
      if (this.#inflightCheck === run) this.#inflightCheck = null
    })
    this.#inflightCheck = run
    return await run
  }

  /**
   * Download, verify, and atomically install the latest official Antigravity CLI release.
   * @returns {Promise<{ok: true, value: object} | {ok: false, value: object, error: {code: string, message: string}}>} install outcome.
   */
  async install() {
    if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')
    const unavailable = this.#unavailable()
    if (unavailable !== null) return this.#failureOutcome(unavailable.code, unavailable.message)
    if (this.#inflightInstall !== null) return await this.#inflightInstall
    const run = this.#runInstall().finally(() => {
      if (this.#inflightInstall === run) this.#inflightInstall = null
    })
    this.#inflightInstall = run
    return await run
  }

  /**
   * Cancel any in-flight check or download and wait for settlement.
   * @returns {Promise<void>} settlement promise.
   */
  async dispose() {
    this.#disposed = true
    const controller = this.#controller
    if (controller !== null) {
      try { controller.abort() } catch {}
    }
    const pending = [this.#inflightCheck, this.#inflightInstall].filter(Boolean)
    await Promise.allSettled(pending)
  }

  #unavailable() {
    if (this.#mode !== 'real' || this.#enabled !== true) {
      return { code: 'update-unavailable', message: 'CLI updates require real mode enabled' }
    }
    if (typeof this.#executable !== 'string' || !isAbsolute(this.#executable)) {
      return { code: 'update-unavailable', message: 'real.command is not configured as an absolute executable' }
    }
    return null
  }

  #failureOutcome(code, message) {
    return { ok: false, value: this.getStatus(), error: { code, message: redact(message) } }
  }

  async #fetchManifest(signal) {
    const platform = resolveManifestPlatform(this.#platformInfo)
    if (platform === null) {
      throw updateError('update-platform-unsupported', 'automatic updates are not supported on this platform')
    }
    if (typeof this.#fetch !== 'function') {
      throw updateError('update-network-error', 'HTTP fetch is unavailable in this runtime')
    }
    const manifestUrl = `${this.#manifestBaseUrl}/${platform}.json`
    let response
    try {
      response = await this.#fetch(manifestUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw error
      throw updateError('update-network-error', `failed to fetch release manifest: ${error instanceof Error ? error.message : error}`)
    }
    if (!response.ok) {
      throw updateError('update-network-error', `release manifest request returned HTTP ${response.status}`)
    }
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
      throw updateError('update-manifest-invalid', 'release manifest exceeded maximum size')
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw updateError('update-manifest-invalid', 'release manifest was not valid JSON')
    }
    return parseManifest(parsed, this.#allowedDownloadPrefixes)
  }

  async #runCheck() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.#checkTimeoutMs)
    timer.unref?.()
    this.#controller = controller
    try {
      const [manifest] = await Promise.all([
        this.#fetchManifest(controller.signal),
        typeof this.#cliInfo.ensure === 'function' ? this.#cliInfo.ensure().catch(() => null) : Promise.resolve(null),
      ])
      if (this.#disposed) {
        return this.#failureOutcome('update-disposed', 'the update service was disposed')
      }
      if (controller.signal.aborted) {
        throw updateError('update-aborted', 'update check timed out')
      }
      this.#state = {
        ...this.#state,
        checkedAt: new Date(this.#now()).toISOString(),
        latestVersion: manifest.version,
        error: null,
      }
      return { ok: true, value: this.getStatus() }
    } catch (error) {
      if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')
      const normalized = normalizeError(error, 'update-failed')
      this.#state = { ...this.#state, error: normalized }
      return this.#failureOutcome(normalized.code, normalized.message)
    } finally {
      clearTimeout(timer)
      if (this.#controller === controller) this.#controller = null
    }
  }

  async #runInstall() {
    if (this.#inflightCheck !== null) {
      await this.#inflightCheck.catch(() => null)
    }
    if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')

    // Ensure the installed version is known before entering the process lock,
    // because CliInfoService.ensure() also uses runExclusive.
    if (typeof this.#cliInfo.ensure === 'function') {
      await this.#cliInfo.ensure().catch(() => null)
    }

    let targetPath
    let targetMode = 0o755
    try {
      targetPath = realpathSync(this.#executable)
      const stats = statSync(targetPath)
      if (!stats.isFile()) {
        throw updateError('update-target-missing', 'configured CLI path is not a regular file')
      }
      targetMode = (stats.mode & 0o777) | 0o755
      accessSync(dirname(targetPath), fsConstants.W_OK)
      accessSync(targetPath, fsConstants.W_OK)
    } catch (error) {
      const normalized = normalizeError(error, 'update-target-missing')
      this.#state = { ...this.#state, error: normalized }
      return this.#failureOutcome(normalized.code, normalized.message)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.#installTimeoutMs)
    timer.unref?.()
    this.#controller = controller

    const targetDir = dirname(targetPath)
    const token = randomUUID()
    const downloadPath = join(targetDir, `.agy-download-${token}.tmp`)
    const stagedPath = join(targetDir, `.agy-stage-${token}.tmp`)
    let installedVersion = this.#cliInfo.read()?.installedVersion ?? null
    let manifestVersion = null
    let replaced = false

    const executeInstall = async () => {
      const manifest = await this.#fetchManifest(controller.signal)
      manifestVersion = manifest.version
      const nowIso = new Date(this.#now()).toISOString()
      this.#state = {
        ...this.#state,
        checkedAt: nowIso,
        latestVersion: manifest.version,
      }

      if (installedVersion !== null) {
        const cmp = compareSemver(installedVersion, manifest.version)
        if (cmp !== null && cmp >= 0) {
          this.#state = { ...this.#state, error: null }
          return
        }
      }

      const isArchive = new URL(manifest.url).pathname.endsWith('.tar.gz')
      await this.#downloadVerified(manifest.url, manifest.sha512, downloadPath, controller.signal)
      if (isArchive) {
        await extractBinaryFromTarGz(downloadPath, stagedPath, { signal: controller.signal })
      } else {
        renameSync(downloadPath, stagedPath)
      }
      chmodSync(stagedPath, targetMode)
      renameSync(stagedPath, targetPath)
      replaced = true
      this.#cliInfo.invalidate?.()
    }

    try {
      if (this.#runExclusive !== null) {
        await this.#runExclusive(executeInstall)
      } else {
        await executeInstall()
      }
      if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')

      if (replaced && typeof this.#cliInfo.ensure === 'function') {
        const refreshed = await this.#cliInfo.ensure().catch(() => null)
        if (typeof refreshed?.installedVersion === 'string' && refreshed.installedVersion !== '') {
          installedVersion = refreshed.installedVersion
        }
      }

      const completedAt = new Date(this.#now()).toISOString()
      this.#state = {
        ...this.#state,
        checkedAt: completedAt,
        latestVersion: manifestVersion ?? this.#state.latestVersion,
        updatedAt: replaced ? completedAt : this.#state.updatedAt,
        updatedToVersion: replaced ? (installedVersion ?? manifestVersion) : this.#state.updatedToVersion,
        error: null,
      }
      return { ok: true, value: this.getStatus() }
    } catch (error) {
      if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')
      const normalized = normalizeError(error, 'update-failed')
      this.#state = { ...this.#state, error: normalized }
      return this.#failureOutcome(normalized.code, normalized.message)
    } finally {
      clearTimeout(timer)
      if (this.#controller === controller) this.#controller = null
      try { rmSync(downloadPath, { force: true }) } catch {}
      try { rmSync(stagedPath, { force: true }) } catch {}
    }
  }

  async #downloadVerified(url, expectedSha512, destinationPath, signal) {
    let response
    try {
      response = await this.#fetch(url, { method: 'GET', signal })
    } catch (error) {
      if (signal.aborted) throw error
      throw updateError('update-network-error', `failed to download release package: ${error instanceof Error ? error.message : error}`)
    }
    if (!response.ok) {
      throw updateError('update-network-error', `release package download returned HTTP ${response.status}`)
    }
    if (typeof response.url === 'string' && response.url !== '') {
      validateDownloadUrl(response.url, this.#allowedDownloadPrefixes)
    }
    if (response.body === null || response.body === undefined) {
      throw updateError('update-network-error', 'release package response had an empty body')
    }

    const hash = createHash('sha512')
    const writer = createWriteStream(destinationPath, { flags: 'wx', mode: 0o600 })
    let totalBytes = 0
    const reader = response.body.getReader()
    try {
      for (;;) {
        if (signal.aborted) throw updateError('update-aborted', 'update download was cancelled')
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        totalBytes += chunk.length
        if (totalBytes > MAX_ARCHIVE_BYTES) {
          throw updateError('update-archive-invalid', 'release package exceeded maximum allowed size')
        }
        hash.update(chunk)
        if (!writer.write(chunk)) {
          await new Promise((resolve, reject) => {
            writer.once('drain', resolve)
            writer.once('error', reject)
          })
        }
      }
      await new Promise((resolve, reject) => {
        writer.once('error', reject)
        writer.end(() => resolve())
      })
    } finally {
      try { reader.releaseLock() } catch {}
      try { writer.destroy() } catch {}
    }
    const actualSha512 = hash.digest('hex').toLowerCase()
    if (actualSha512 !== expectedSha512.toLowerCase()) {
      throw updateError('update-checksum-mismatch', 'downloaded package SHA-512 checksum did not match the official manifest')
    }
  }
}
