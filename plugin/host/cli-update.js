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
  createWriteStream,
  existsSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join, isAbsolute } from 'node:path'
import { closeWriteStream, extractBinaryFromTarGz, guardWriteStream, updateError, writeStreamChunk } from './cli-archive.js'
export { extractBinaryFromTarGz, MAX_BINARY_BYTES } from './cli-archive.js'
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
export const DEFAULT_INSTALL_TIMEOUT_MS = 15 * 60 * 1000

/** Hard cap for a manifest JSON response. */
export const MAX_MANIFEST_BYTES = 64 * 1024

/** Hard cap for a downloaded release archive. */
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024

/** Maximum number of update step log entries retained in memory. */
export const MAX_UPDATE_LOGS = 40

/** Maximum length of one sanitized update log message. */
const MAX_LOG_MESSAGE_CHARS = 240

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const SHA512_RE = /^[0-9a-f]{128}$/i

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
  #getRunningVersion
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
  #checking = false
  #installing = false
  #inflightCheck = null
  #inflightInstall = null
  #state = {
    checkedAt: null,
    latestVersion: null,
    updatedAt: null,
    updatedToVersion: null,
    error: null,
    stage: null,
    downloadedBytes: null,
    totalBytes: null,
    logs: [],
  }

  /**
   * @param {{mode?: unknown, enabled?: unknown, executable?: unknown, cliInfo?: {read: () => object, ensure?: () => Promise<object>, invalidate?: () => void}, getRunningVersion?: () => string | null, runExclusive?: Function, fetchImpl?: typeof fetch, manifestBaseUrl?: string, allowedDownloadPrefixes?: readonly string[], platformInfo?: {platform?: string, arch?: string, isMusl?: boolean | (() => boolean)}, now?: () => number, checkTimeoutMs?: number, installTimeoutMs?: number}} [options] - service seams.
   */
  constructor(options = {}) {
    this.#mode = options.mode
    this.#enabled = options.enabled
    this.#executable = options.executable ?? null
    this.#cliInfo = options.cliInfo ?? { read: () => ({ path: null, installedAt: null, installedVersion: null }) }
    this.#getRunningVersion = typeof options.getRunningVersion === 'function' ? options.getRunningVersion : null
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
   * Resolve the best known local version for update comparison.
   * Prefers the probed on-disk binary version; falls back to the active ACP
   * session's reported version when `--version` cannot run while agy is active.
   * @returns {{installedVersion: string | null, effectiveVersion: string | null}} version snapshot.
   */
  #currentVersions() {
    const cli = this.#cliInfo.read()
    const installedVersion = typeof cli?.installedVersion === 'string' && cli.installedVersion !== '' ? cli.installedVersion : null
    let runningVersion = null
    if (this.#getRunningVersion !== null) {
      try {
        const raw = this.#getRunningVersion()
        if (typeof raw === 'string' && raw.trim() !== '') runningVersion = raw.trim()
      } catch {}
    }
    return { installedVersion, effectiveVersion: installedVersion ?? runningVersion }
  }

  /**
   * Synchronous update status snapshot for `/diagnostics`.
   * @returns {object} JSON-safe status view.
   */
  getStatus() {
    const supported = this.#unavailable() === null
    const { installedVersion, effectiveVersion } = this.#currentVersions()
    const latestVersion = this.#state.latestVersion
    const compared = effectiveVersion !== null && latestVersion !== null ? compareSemver(effectiveVersion, latestVersion) : null
    return {
      supported,
      checking: this.#checking,
      installing: this.#installing,
      checkedAt: this.#state.checkedAt,
      installedVersion,
      latestVersion,
      updateAvailable: compared === null ? null : compared < 0,
      updatedAt: this.#state.updatedAt,
      updatedToVersion: this.#state.updatedToVersion,
      error: this.#state.error,
      stage: this.#state.stage,
      downloadedBytes: this.#state.downloadedBytes,
      totalBytes: this.#state.totalBytes,
      logs: this.#state.logs.map(entry => (
        entry.params === undefined ? { ...entry } : { ...entry, params: { ...entry.params } }
      )),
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
    // The official release manifest has no Windows archive. Fail before any
    // network fetch or filesystem staging instead of downloading a POSIX
    // binary for a Windows install.
    if (resolveManifestPlatform(this.#platformInfo) === null) {
      return { code: 'update-platform-unsupported', message: 'automatic updates are not supported on this platform' }
    }
    return null
  }

  #failureOutcome(code, message) {
    return { ok: false, value: this.getStatus(), error: { code, message: redact(message) } }
  }

  #resetProgress(stage) {
    this.#state = {
      ...this.#state,
      stage,
      downloadedBytes: null,
      totalBytes: null,
      error: null,
      logs: [],
    }
  }

  #setStage(stage) {
    this.#state = { ...this.#state, stage }
  }

  #appendLog(stage, code, message, level = 'info', params = undefined) {
    const clean = redact(String(message ?? '')).slice(0, MAX_LOG_MESSAGE_CHARS)
    const entry = {
      at: new Date(this.#now()).toISOString(),
      stage,
      level,
      code,
      message: clean,
      ...(params !== undefined ? { params } : {}),
    }
    const nextLogs = this.#state.logs.length >= MAX_UPDATE_LOGS
      ? [...this.#state.logs.slice(-(MAX_UPDATE_LOGS - 1)), entry]
      : [...this.#state.logs, entry]
    this.#state = { ...this.#state, stage, logs: nextLogs }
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
    this.#checking = true
    this.#resetProgress('fetching-manifest')
    this.#appendLog('fetching-manifest', 'check-start', 'Checking official release manifest…')
    try {
      const [manifest] = await Promise.all([
        this.#fetchManifest(controller.signal),
        typeof this.#cliInfo.ensure === 'function' ? this.#cliInfo.ensure().catch(() => null) : Promise.resolve(null),
      ])
      if (this.#disposed) {
        this.#checking = false
        return this.#failureOutcome('update-disposed', 'the update service was disposed')
      }
      if (controller.signal.aborted) {
        throw updateError('update-aborted', 'update check timed out')
      }
      const { effectiveVersion } = this.#currentVersions()
      const compared = effectiveVersion !== null ? compareSemver(effectiveVersion, manifest.version) : null
      this.#state = {
        ...this.#state,
        checkedAt: new Date(this.#now()).toISOString(),
        latestVersion: manifest.version,
        error: null,
      }
      if (compared !== null && compared >= 0) {
        this.#appendLog('done', 'check-up-to-date', `Already on latest version ${manifest.version}.`, 'success', { version: manifest.version })
      } else if (compared !== null && compared < 0) {
        this.#appendLog('done', 'check-available', `Found newer version ${manifest.version}.`, 'info', { version: manifest.version })
      } else {
        this.#appendLog('done', 'check-known', `Latest manifest version: ${manifest.version}.`, 'info', { version: manifest.version })
      }
      this.#checking = false
      return { ok: true, value: this.getStatus() }
    } catch (error) {
      this.#checking = false
      if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')
      const normalized = normalizeError(error, 'update-failed')
      this.#state = { ...this.#state, error: normalized }
      this.#appendLog('error', 'failed', normalized.message, 'error', { code: normalized.code })
      return this.#failureOutcome(normalized.code, normalized.message)
    } finally {
      this.#checking = false
      clearTimeout(timer)
      if (this.#controller === controller) this.#controller = null
    }
  }

  async #runInstall() {
    this.#installing = true
    try {
      if (this.#inflightCheck !== null) {
        await this.#inflightCheck.catch(() => null)
      }
      if (this.#disposed) {
        this.#installing = false
        return this.#failureOutcome('update-disposed', 'the update service was disposed')
      }

      this.#resetProgress('checking-target')
      this.#appendLog('checking-target', 'install-start', 'Preparing CLI update…')

      // Ensure the installed version is known before entering the process lock,
      // because CliInfoService.ensure() also uses runExclusive.
      if (typeof this.#cliInfo.ensure === 'function') {
        await this.#cliInfo.ensure().catch(() => null)
      }

      let targetPath
      let targetMode
      try {
        targetPath = realpathSync(this.#executable)
        const stats = statSync(targetPath)
        if (!stats.isFile()) {
          throw updateError('update-target-missing', 'configured CLI path is not a regular file')
        }
        // Keep the installed binary's permission bits exactly as they are.
        targetMode = stats.mode & 0o777
        accessSync(dirname(targetPath), fsConstants.W_OK)
        accessSync(targetPath, fsConstants.W_OK)
        this.#appendLog('checking-target', 'target-ready', 'Verified target CLI binary permissions.')
      } catch (error) {
        this.#installing = false
        const normalized = normalizeError(error, 'update-target-missing')
        this.#state = { ...this.#state, error: normalized }
        this.#appendLog('error', 'failed', normalized.message, 'error', { code: normalized.code })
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
      const installedVersion = this.#cliInfo.read()?.installedVersion ?? null
      let manifestVersion = null
      let replaced = false

      const replaceBinary = () => {
        if (this.#disposed) throw updateError('update-disposed', 'the update service was disposed')
        if (controller.signal.aborted) throw updateError('update-aborted', 'update installation was cancelled')
        this.#appendLog('replacing', 'replacing', 'Replacing CLI binary atomically…')
        renameSync(stagedPath, targetPath)
        replaced = true
        // The previous success described the old binary. Until the replacement
        // is verified, this attempt must not inherit that success state.
        this.#state = { ...this.#state, updatedAt: null, updatedToVersion: null }
        this.#cliInfo.invalidate?.()
        this.#appendLog('replacing', 'replaced', 'CLI binary replaced.')
      }

      try {
        this.#appendLog('fetching-manifest', 'manifest-fetch', 'Fetching official release manifest…')
        const manifest = await this.#fetchManifest(controller.signal)
        manifestVersion = manifest.version
        const nowIso = new Date(this.#now()).toISOString()
        this.#state = {
          ...this.#state,
          checkedAt: nowIso,
          latestVersion: manifest.version,
        }
        this.#appendLog('fetching-manifest', 'manifest-ready', `Manifest resolved: v${manifest.version}.`, 'info', { version: manifest.version })

        if (installedVersion !== null) {
          const cmp = compareSemver(installedVersion, manifest.version)
          if (cmp !== null && cmp >= 0) {
            this.#state = { ...this.#state, error: null }
            this.#appendLog('done', 'check-up-to-date', `Already on latest version ${manifest.version}.`, 'success', { version: manifest.version })
            this.#installing = false
            return { ok: true, value: this.getStatus() }
          }
        }

        const isArchive = new URL(manifest.url).pathname.endsWith('.tar.gz')
        await this.#downloadVerified(manifest.url, manifest.sha512, downloadPath, controller.signal)
        if (isArchive) {
          this.#appendLog('extracting', 'extract-start', 'Extracting antigravity binary…')
          await extractBinaryFromTarGz(downloadPath, stagedPath, { signal: controller.signal })
        } else {
          this.#setStage('extracting')
          renameSync(downloadPath, stagedPath)
        }
        chmodSync(stagedPath, targetMode)
        this.#appendLog('extracting', 'extract-ready', 'Staged binary and preserved permissions.')

        if (this.#disposed) {
          this.#installing = false
          return this.#failureOutcome('update-disposed', 'the update service was disposed')
        }

        this.#appendLog('waiting-lock', 'lock-wait', 'Checking active agy processes before replacing binary…')
        if (this.#runExclusive !== null) {
          await this.#runExclusive(replaceBinary)
        } else {
          replaceBinary()
        }
        if (this.#disposed) {
          this.#installing = false
          return this.#failureOutcome('update-disposed', 'the update service was disposed')
        }

        if (!replaced) {
          throw updateError('update-failed', 'CLI update did not replace the configured binary')
        }

        this.#appendLog('verifying-version', 'version-refresh', 'Verifying installed CLI version…')
        let refreshed = null
        try {
          if (typeof this.#cliInfo.ensure === 'function') {
            refreshed = await this.#cliInfo.ensure()
          } else if (typeof this.#cliInfo.read === 'function') {
            refreshed = this.#cliInfo.read()
          }
        } catch {
          refreshed = null
        }
        const observedVersion = typeof refreshed?.installedVersion === 'string'
          ? refreshed.installedVersion.trim()
          : ''
        if (observedVersion === '') {
          throw updateError(
            'update-version-unverified',
            `CLI binary was replaced, but its installed version could not be verified against ${manifestVersion}.`,
          )
        }
        const comparison = compareSemver(observedVersion, manifestVersion)
        if (comparison === null) {
          throw updateError(
            'update-version-unverified',
            `CLI binary was replaced, but reported version "${observedVersion}" could not be verified against ${manifestVersion}.`,
          )
        }
        if (comparison !== 0) {
          throw updateError(
            'update-version-mismatch',
            `CLI binary was replaced, but it reports ${observedVersion} instead of ${manifestVersion}.`,
          )
        }

        const completedAt = new Date(this.#now()).toISOString()
        this.#state = {
          ...this.#state,
          checkedAt: completedAt,
          latestVersion: manifestVersion,
          updatedAt: completedAt,
          updatedToVersion: manifestVersion,
          error: null,
        }
        this.#appendLog(
          'done',
          'install-complete',
          `Updated CLI to ${manifestVersion}.`,
          'success',
          { version: manifestVersion },
        )
        this.#installing = false
        return { ok: true, value: this.getStatus() }
      } catch (error) {
        this.#installing = false
        if (this.#disposed) return this.#failureOutcome('update-disposed', 'the update service was disposed')
        const normalized = normalizeError(error, 'update-failed')
        this.#state = { ...this.#state, error: normalized }
        this.#appendLog('error', 'failed', normalized.message, 'error', { code: normalized.code })
        return this.#failureOutcome(normalized.code, normalized.message)
      } finally {
        clearTimeout(timer)
        if (this.#controller === controller) this.#controller = null
        try { rmSync(downloadPath, { force: true }) } catch {}
        try { rmSync(stagedPath, { force: true }) } catch {}
      }
    } finally {
      this.#installing = false
    }
  }

  async #downloadVerified(url, expectedSha512, destinationPath, signal) {
    this.#setStage('downloading')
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

    const rawLength = response.headers?.get?.('content-length')
    const parsedLength = typeof rawLength === 'string' && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : null
    const contentLength = parsedLength !== null && Number.isSafeInteger(parsedLength) && parsedLength > 0
      ? parsedLength
      : null
    this.#state = { ...this.#state, downloadedBytes: 0, totalBytes: contentLength }
    this.#appendLog(
      'downloading',
      'download-start',
      contentLength !== null ? `Downloading release package (${contentLength} bytes)…` : 'Downloading release package…',
      'info',
      contentLength !== null ? { totalBytes: contentLength } : undefined,
    )

    const hash = createHash('sha512')
    const writer = createWriteStream(destinationPath, { flags: 'wx', mode: 0o600 })
    guardWriteStream(writer)
    let totalBytes = 0
    let nextMilestone = 25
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
        this.#state = { ...this.#state, downloadedBytes: totalBytes }
        if (contentLength !== null) {
          const percent = Math.floor((totalBytes / contentLength) * 100)
          while (nextMilestone <= 75 && percent >= nextMilestone) {
            this.#appendLog(
              'downloading',
              'download-progress',
              `Downloaded ${nextMilestone}% (${totalBytes} / ${contentLength} bytes).`,
              'info',
              { percent: nextMilestone, downloadedBytes: totalBytes, totalBytes: contentLength },
            )
            nextMilestone += 25
          }
        }
        hash.update(chunk)
        await writeStreamChunk(writer, chunk)
      }
      await closeWriteStream(writer)
    } finally {
      try { reader.releaseLock() } catch {}
      try { writer.destroy() } catch {}
    }
    this.#setStage('verifying')
    const actualSha512 = hash.digest('hex').toLowerCase()
    if (actualSha512 !== expectedSha512.toLowerCase()) {
      throw updateError('update-checksum-mismatch', 'downloaded package SHA-512 checksum did not match the official manifest')
    }
    this.#appendLog(
      'verifying',
      'download-verified',
      `Downloaded ${totalBytes} bytes and verified SHA-512.`,
      'success',
      { downloadedBytes: totalBytes },
    )
  }
}
