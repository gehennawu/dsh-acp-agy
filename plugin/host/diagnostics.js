/**
 * Read-only local runtime diagnostics for the Antigravity plugin.
 *
 * On Linux this reads a small, fixed set of `/proc` files directly: the child's
 * `status`, `stat` and the system `uptime`, plus a bounded `comm` scan to count
 * `agy` processes. It never executes a command, never reads another process's
 * command line or environment, and never returns a foreign pid. Non-Linux
 * platforms and an unreadable `/proc` return a zeroed shape with
 * `supported: false`.
 *
 * The `agy` scan is cached for a couple of seconds so a polling page cannot
 * turn it into a busy loop; the child's own figures stay fresh on every call.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'

/** Assumed Linux user-clock ticks per second for `/proc/<pid>/stat`. */
export const CLOCK_TICKS_PER_SECOND = 100

/** Default lifetime of one `/proc` scan, in milliseconds. */
export const DEFAULT_SCAN_CACHE_MS = 2000

/** Default cap on the number of numeric `/proc/<pid>` entries examined. */
export const DEFAULT_MAX_SCANNED_PROCESSES = 256

/**
 * Parse the numeric fields this module needs from one `/proc/<pid>/stat`.
 *
 * The second field is the command name in parentheses and may itself contain
 * spaces or parentheses, so only the final `)` is treated as its end.
 * @param {string} text - raw stat contents.
 * @returns {{utimeTicks: number, stimeTicks: number, startTicks: number} | null} parsed ticks, or null.
 */
export function parseProcStat(text) {
  if (typeof text !== 'string' || text === '') return null
  const close = text.lastIndexOf(')')
  if (close < 0) return null
  const rest = text.slice(close + 1).trim().split(/\s+/)
  const utime = Number(rest[11])
  const stime = Number(rest[12])
  const start = Number(rest[19])
  if (![utime, stime, start].every(value => Number.isSafeInteger(value) && value >= 0)) return null
  return { utimeTicks: utime, stimeTicks: stime, startTicks: start }
}

/**
 * Read `VmRSS` from one `/proc/<pid>/status` document.
 * @param {string} text - raw status contents.
 * @returns {number | null} resident bytes, or null when absent.
 */
export function parseVmRssBytes(text) {
  if (typeof text !== 'string') return null
  const match = /^VmRSS:\s+(\d+)\s*kB\s*$/m.exec(text)
  if (match === null) return null
  const bytes = Number(match[1]) * 1024
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null
}

/**
 * Read the first value of `/proc/uptime` as seconds.
 * @param {string} text - raw uptime contents.
 * @returns {number | null} seconds since boot, or null.
 */
export function parseUptimeSeconds(text) {
  if (typeof text !== 'string') return null
  const seconds = Number(text.trim().split(/\s+/)[0])
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null
}

/**
 * Build the default reader over the real `/proc` filesystem.
 * @returns {{listPids: () => string[] | null, readFile: (path: string) => string | null, exists: (path: string) => boolean}} reader.
 */
export function createProcReader() {
  return {
    listPids() {
      try {
        return readdirSync('/proc')
      } catch {
        return null
      }
    },
    readFile(path) {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
    exists(path) {
      try {
        return existsSync(path)
      } catch {
        return false
      }
    },
  }
}

/**
 * One empty child/agy result.
 * @returns {{supported: false, child: object, agy: object}} zeroed shape.
 */
function unsupported() {
  return {
    supported: false,
    child: { alive: false, pid: null, uptimeMs: null, rssBytes: null, cpuSeconds: null },
    agy: { processCount: 0, totalRssBytes: 0, foreignCount: 0 },
  }
}

/**
 * Collector for the child and host-wide `agy` process figures.
 */
export class RuntimeDiagnostics {
  /** @type {{listPids: () => string[] | null, readFile: (path: string) => string | null, exists: (path: string) => boolean}} */
  #reader
  /** @type {() => number} */
  #now
  /** @type {boolean} */
  #isLinux
  /** @type {number} */
  #cacheMs
  /** @type {number} */
  #maxScan
  /** @type {{at: number, pids: number[], groups: Map<number, number>, totalRssBytes: number} | null} */
  #cache = null

  /**
   * @param {{reader?: object, now?: () => number, isLinux?: boolean, cacheMs?: number, maxScan?: number}} [options] - test and platform seams.
   */
  constructor(options = {}) {
    this.#reader = options.reader ?? createProcReader()
    this.#now = options.now ?? (() => Date.now())
    this.#isLinux = options.isLinux ?? process.platform === 'linux'
    this.#cacheMs = Number.isFinite(options.cacheMs) && options.cacheMs >= 0
      ? options.cacheMs
      : DEFAULT_SCAN_CACHE_MS
    this.#maxScan = Number.isSafeInteger(options.maxScan) && options.maxScan > 0
      ? options.maxScan
      : DEFAULT_MAX_SCANNED_PROCESSES
  }

  /**
   * Collect the current child and host process figures.
   * @param {number | null} childPid - pid of this plugin's ACP child, when known.
   * @returns {{supported: boolean, child: {alive: boolean, pid: number | null, uptimeMs: number | null, rssBytes: number | null, cpuSeconds: number | null}, agy: {processCount: number, totalRssBytes: number, foreignCount: number}}} diagnostics.
   */
  collect(childPid) {
    if (!this.#isLinux) return unsupported()
    const pid = Number.isSafeInteger(childPid) && childPid > 0 ? childPid : null
    const agy = this.#scanAgy(pid)
    if (agy === null) return unsupported()
    const child = {
      alive: false,
      pid,
      uptimeMs: null,
      rssBytes: null,
      cpuSeconds: null,
    }
    if (pid !== null) this.#readChild(pid, child)
    return { supported: true, child, agy }
  }

  /**
   * Read the child's own `/proc` entries; failures leave the field null.
   * @param {number} pid - child pid.
   * @param {object} child - result object to fill.
   * @returns {void}
   */
  #readChild(pid, child) {
    const status = this.#read(`/proc/${pid}/status`)
    const statText = this.#read(`/proc/${pid}/stat`)
    child.alive = status !== null || statText !== null || this.#exists(`/proc/${pid}`)
    if (status !== null) child.rssBytes = parseVmRssBytes(status)
    const stat = statText === null ? null : parseProcStat(statText)
    if (stat === null) return
    child.cpuSeconds = (stat.utimeTicks + stat.stimeTicks) / CLOCK_TICKS_PER_SECOND
    const uptime = parseUptimeSeconds(this.#read('/proc/uptime'))
    if (uptime !== null) {
      const startSeconds = stat.startTicks / CLOCK_TICKS_PER_SECOND
      child.uptimeMs = Math.max(0, Math.round((uptime - startSeconds) * 1000))
    }
  }

  /**
   * Count host-wide `agy` processes from the cached or fresh bounded scan.
   * The directory listing is part of the cached work, so a polling page does
   * not re-read `/proc` while the cache is fresh.
   * @param {number | null} childPid - this plugin's child, excluded from `foreignCount`.
   * @returns {{processCount: number, totalRssBytes: number, foreignCount: number} | null} aggregate, or null when `/proc` is unreadable.
   */
  #scanAgy(childPid) {
    const now = this.#now()
    let cache = this.#cache
    if (cache === null || now - cache.at >= this.#cacheMs) {
      let names
      try {
        names = this.#reader.listPids()
      } catch {
        return null
      }
      if (!Array.isArray(names)) return null
      const pids = []
      let scanned = 0
      for (const name of names) {
        if (scanned >= this.#maxScan) break
        if (!/^\d+$/.test(name)) continue
        scanned += 1
        const comm = this.#read(`/proc/${name}/comm`)
        if (comm === null || comm.trim() !== 'agy') continue
        pids.push(Number(name))
      }
      let totalRssBytes = 0
      const groups = new Map()
      for (const pid of pids) {
        const status = this.#read(`/proc/${pid}/status`)
        totalRssBytes += status === null ? 0 : parseVmRssBytes(status) ?? 0
        // The router is a private process-group leader. Its agy workers are
        // included in total usage, but are not independent competing clients.
        const stat = this.#read(`/proc/${pid}/stat`)
        const end = stat?.lastIndexOf(')') ?? -1
        if (end > 0) groups.set(pid, Number(stat.slice(end + 2).split(' ')[2]))
      }
      cache = { at: now, pids, groups, totalRssBytes }
      this.#cache = cache
    }
    return {
      processCount: cache.pids.length,
      totalRssBytes: cache.totalRssBytes,
      foreignCount: cache.pids.filter(pid => pid !== childPid && cache.groups.get(pid) !== childPid).length,
    }
  }

  /**
   * Read one file through the injected reader, swallowing failures.
   * @param {string} path - proc path.
   * @returns {string | null} contents or null.
   */
  #read(path) {
    try {
      const value = this.#reader.readFile(path)
      return typeof value === 'string' ? value : null
    } catch {
      return null
    }
  }

  /**
   * Probe one path through the injected reader, swallowing failures.
   * @param {string} path - proc path.
   * @returns {boolean} whether it exists.
   */
  #exists(path) {
    try {
      return this.#reader.exists(path) === true
    } catch {
      return false
    }
  }
}
