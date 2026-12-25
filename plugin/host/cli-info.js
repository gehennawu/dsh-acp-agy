/**
 * Installed-CLI facts for the runtime panel: binary path, install time and the
 * version the CLI prints for `--version`.
 *
 * The install time is the binary's modification time, which is also what the
 * self-updater rewrites. The version comes from the CLI's own `--version`
 * print: it starts no ACP session, reads no credentials and never touches the
 * ACP child's state, and it runs through the same bounded runner as the quota
 * read. A probe runs only when the modification time changes (install or
 * self-update) and a failed probe is retried at most once a minute, so an open
 * panel costs at most one short child per update. Results live in memory only.
 */
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { runBoundedCliCommand } from './quota.js'

/** CLI arguments that print the version and exit. */
export const VERSION_ARGS = Object.freeze(['--version'])

/** Default deadline for one version print. */
export const DEFAULT_VERSION_TIMEOUT_MS = 10000

/** Cap for the version print's stdout. */
export const VERSION_MAX_STDOUT_BYTES = 4096

/** Wait before a failed probe is attempted again for the same binary. */
export const VERSION_RETRY_MS = 60 * 1000

/** One dotted version, optionally with a pre-release or build suffix. */
const VERSION_TOKEN = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/

/**
 * Extract the version from a `--version` print.
 *
 * Only the first line is considered, and it must contain a dotted version;
 * banners, JSON or empty output yield null rather than a guessed value.
 * @param {unknown} stdout - raw CLI stdout.
 * @returns {string | null} the first dotted version on the first line, or null.
 */
export function parseVersionOutput(stdout) {
  if (typeof stdout !== 'string') return null
  const match = VERSION_TOKEN.exec(stdout.split(/\r?\n/, 1)[0])
  return match === null ? null : match[0]
}

/**
 * Installed-CLI facts with a per-binary version cache.
 */
export class CliInfoService {
  /** @type {unknown} */
  #executable
  /** @type {Function} */
  #runner
  /** @type {(path: string) => {mtimeMs?: unknown}} */
  #stat
  /** @type {NodeJS.ProcessEnv} */
  #env
  #runExclusive
  #stop = new AbortController()
  /** @type {() => number} */
  #now
  /** @type {number} */
  #timeoutMs
  /** @type {{mtimeMs: number | null, version: string | null, probing: boolean, failedAt: number | null}} */
  #cache = { mtimeMs: null, version: null, probing: false, failedAt: null }
  /** @type {Promise<void> | null} */
  #probePromise = null
  #generation = 0

  /**
   * @param {{executable?: unknown, runner?: Function, stat?: Function, env?: NodeJS.ProcessEnv, now?: () => number, timeoutMs?: number, runExclusive?: Function}} [options] - service seams.
   */
  constructor(options = {}) {
    this.#executable = options.executable ?? null
    this.#runner = options.runner ?? runBoundedCliCommand
    this.#stat = options.stat ?? (path => statSync(path))
    this.#env = options.env ?? process.env
    this.#runExclusive = options.runExclusive ?? (task => task())
    this.#now = options.now ?? (() => Date.now())
    this.#timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_VERSION_TIMEOUT_MS
  }

  /**
   * Synchronous snapshot for the diagnostics route.
   *
   * A missing or stale version starts one background probe; the value appears
   * on a later poll, like the CPU share's second sample.
   * @returns {{path: string | null, installedAt: string | null, installedVersion: string | null}} facts; nothing is invented.
   */
  read() {
    const executable = this.#executable
    if (typeof executable !== 'string' || !isAbsolute(executable)) return { path: null, installedAt: null, installedVersion: null }
    const facts = { path: executable, installedAt: null, installedVersion: null }
    let mtimeMs
    try {
      mtimeMs = this.#stat(executable)?.mtimeMs
    } catch {
      return facts
    }
    if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return facts
    facts.installedAt = new Date(mtimeMs).toISOString()
    const cache = this.#cache
    if (cache.mtimeMs === mtimeMs) {
      facts.installedVersion = cache.version
      return facts
    }
    if (!this.#stop.signal.aborted && !cache.probing && (cache.failedAt === null || this.#now() - cache.failedAt >= VERSION_RETRY_MS)) void this.#probe(mtimeMs)
    return facts
  }

  /**
   * Read the last cached version string without touching the filesystem or
   * spawning a `--version` probe.
   * @returns {string | null} cached version, or null when unknown.
   */
  peekVersion() {
    return this.#cache.version
  }

  /**
   * Drop the cached version so the next read or ensure probes the binary again.
   * @returns {void}
   */
  invalidate() {
    this.#generation += 1
    this.#cache = { mtimeMs: null, version: null, probing: false, failedAt: null }
  }

  /**
   * Wait for an up-to-date version probe for the current binary, if possible.
   * @returns {Promise<{path: string | null, installedAt: string | null, installedVersion: string | null}>} latest facts.
   */
  async ensure() {
    const facts = this.read()
    if (facts.path === null || facts.installedAt === null || this.#stop.signal.aborted) return facts
    if (facts.installedVersion !== null) return facts
    if (this.#probePromise !== null) {
      await this.#probePromise
      return this.read()
    }
    let mtimeMs
    try {
      mtimeMs = this.#stat(facts.path)?.mtimeMs
    } catch {
      return facts
    }
    if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return facts
    await this.#probe(mtimeMs)
    return this.read()
  }

  dispose() {
    this.#stop.abort()
  }

  /**
   * Print the version once for one binary modification time.
   * @param {number} mtimeMs - the modification time the probe belongs to.
   * @returns {Promise<void>} resolution after the cache is updated.
   */
  #probe(mtimeMs) {
    const generation = this.#generation
    this.#cache = { ...this.#cache, probing: true }
    let current = null
    const run = (async () => {
      try {
        const result = await this.#runExclusive(() => this.#runner({
          executable: this.#executable,
          args: [...VERSION_ARGS],
          timeoutMs: this.#timeoutMs,
          maxStdoutBytes: VERSION_MAX_STDOUT_BYTES,
          env: this.#env,
          signal: this.#stop.signal,
        }))
        if (generation !== this.#generation) return
        const stdout = typeof result === 'string' ? result : result?.stdout
        this.#cache = { mtimeMs, version: parseVersionOutput(stdout), probing: false, failedAt: null }
      } catch {
        if (generation !== this.#generation) return
        this.#cache = { mtimeMs: null, version: null, probing: false, failedAt: this.#now() }
      } finally {
        if (current !== null && this.#probePromise === current) this.#probePromise = null
      }
    })()
    current = run
    if (this.#cache.probing) this.#probePromise = run
    return run
  }
}
