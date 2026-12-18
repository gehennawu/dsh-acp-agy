import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { win32 } from 'node:path'

/** Default deadline for the Windows `tasklist` process scan. */
export const WINDOWS_TASKLIST_TIMEOUT_MS = 5000

/** Hard ceiling for the Windows scan deadline; a larger seam value fails closed. */
export const WINDOWS_TASKLIST_MAX_TIMEOUT_MS = 30000

/** Default stdout cap for the Windows scan; a larger table is treated as unknown. */
export const WINDOWS_TASKLIST_MAX_BYTES = 512 * 1024

/**
 * Native executable names that count as Antigravity on Windows.
 *
 * `agy.exe` mirrors the discovered CLI name; `antigravity.exe` mirrors the
 * `antigravity` binary name the official release archive and the Linux scan
 * already treat as the same product.
 */
const WINDOWS_IMAGE_NAMES = Object.freeze(['agy.exe', 'antigravity.exe'])

/** Native executable basenames that count as Antigravity on POSIX. */
const POSIX_IMAGE_NAMES = Object.freeze(['agy', 'antigravity'])

/**
 * Read one environment value, matching the key case-insensitively.
 * @param {Record<string, unknown>} env - environment to read.
 * @param {string} key - variable name.
 * @returns {string | null} the value, or null when missing or not text.
 */
function environmentText(env, key) {
  if (env === null || typeof env !== 'object') return null
  const wanted = key.toLowerCase()
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() === wanted && typeof value === 'string') return value
  }
  return null
}

/**
 * Resolve the trusted absolute `tasklist.exe` under `%SystemRoot%\System32`.
 *
 * Never consults `PATH` or the current directory: a missing, relative,
 * UNC/device-namespace or malformed `SystemRoot` yields null so the caller
 * fails closed instead of running another executable with that name.
 * @param {Record<string, unknown>} env - environment to read.
 * @returns {string | null} absolute path, or null when it cannot be trusted.
 */
function windowsTasklistPath(env) {
  const raw = environmentText(env, 'SystemRoot')
  if (raw === null) return null
  let root = raw.trim()
  if (root.length >= 2 && root.startsWith('"') && root.endsWith('"')) root = root.slice(1, -1).trim()
  if (!/^[A-Za-z]:[\\/]/.test(root) || root.includes('\0')) return null
  const normalized = win32.normalize(root)
  if (!/^[A-Za-z]:\\/.test(normalized)) return null
  return win32.join(normalized, 'System32', 'tasklist.exe')
}

/**
 * Parse one `tasklist /FO CSV` line into its fields.
 *
 * Fields are normally double-quoted and may contain doubled quotes or commas
 * (memory usage carries thousands separators). Anything that is not a clean
 * comma-separated row yields null, so the caller can fail closed.
 * @param {string} line - one output line, without the newline.
 * @returns {string[] | null} parsed fields, or null when the row is malformed.
 */
function parseCsvLine(line) {
  if (typeof line !== 'string' || line === '') return null
  const fields = []
  let value = ''
  let quoted = false
  let closed = false
  for (let i = 0; i < line.length; i += 1) {
    const character = line[i]
    if (quoted) {
      if (character === '"') {
        if (line[i + 1] === '"') {
          value += '"'
          i += 1
        } else {
          quoted = false
          closed = true
        }
      } else {
        value += character
      }
      continue
    }
    if (character === ',') {
      fields.push(value)
      value = ''
      closed = false
      continue
    }
    if (character === '"') {
      if (value !== '' || closed) return null
      quoted = true
      continue
    }
    if (closed) return null
    value += character
  }
  if (quoted) return null
  fields.push(value)
  return fields
}

/**
 * Decide occupancy from a complete `tasklist /FO CSV /NH` print.
 *
 * Every row must carry exactly the five columns `tasklist /FO CSV` always
 * prints, a non-empty image name and a numeric PID. The trailing session and
 * memory fields are deliberately not validated beyond their presence: they
 * are localized and formatted differently between Windows versions. One
 * truncated row, an empty print, or an unrecognized line makes the whole
 * answer `unavailable`: a partial table must never read as `clear`.
 * @param {unknown} stdout - raw tasklist stdout.
 * @returns {'busy' | 'clear' | 'unavailable'} occupancy.
 */
export function parseTasklistCsv(stdout) {
  if (typeof stdout !== 'string') return 'unavailable'
  // A redirected Windows console stream may start with a UTF-8 BOM.
  const text = stdout.startsWith('\uFEFF') ? stdout.slice(1) : stdout
  let rows = 0
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    const fields = parseCsvLine(line)
    if (fields === null || fields.length !== 5) return 'unavailable'
    const image = fields[0].trim().toLowerCase()
    const pid = fields[1]
    if (image === '' || !/^\d{1,10}$/.test(pid)) return 'unavailable'
    if (!Number.isSafeInteger(Number(pid))) return 'unavailable'
    rows += 1
    if (WINDOWS_IMAGE_NAMES.includes(image)) return 'busy'
  }
  return rows === 0 ? 'unavailable' : 'clear'
}

/**
 * The Windows admission scan: one bounded, shell-free `tasklist.exe` print.
 * @param {{env: Record<string, unknown>, spawn: Function, timeoutMs: number, maxBytes: number}} options - seams and bounds.
 * @returns {'busy' | 'clear' | 'unavailable'} occupancy.
 */
function windowsAgyOccupancy({ env, spawn, timeoutMs, maxBytes }) {
  const tasklist = windowsTasklistPath(env)
  if (tasklist === null) return 'unavailable'
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > WINDOWS_TASKLIST_MAX_TIMEOUT_MS) return 'unavailable'
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return 'unavailable'
  let result
  try {
    result = spawn(tasklist, ['/FO', 'CSV', '/NH'], {
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: maxBytes,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return 'unavailable'
  }
  if (typeof result !== 'object' || result === null) return 'unavailable'
  if (result.error !== undefined && result.error !== null) return 'unavailable'
  if (result.status !== 0) return 'unavailable'
  if (result.signal !== undefined && result.signal !== null) return 'unavailable'
  if (typeof result.stdout !== 'string') return 'unavailable'
  if (typeof result.stderr === 'string' && result.stderr.trim() !== '') return 'unavailable'
  if (Buffer.byteLength(result.stdout, 'utf8') > maxBytes) return 'unavailable'
  if (result.stdout.includes('\0')) return 'unavailable'
  return parseTasklistCsv(result.stdout)
}

/**
 * Decide occupancy from a complete macOS `ps -axo state=,comm=` print.
 *
 * `comm` is the executable path or command name and may contain spaces, while
 * `state` is the leading non-whitespace token. Zombies (`Z`) and dead (`X`)
 * entries are ignored just like on Linux; any malformed or empty output fails
 * closed as `unavailable`.
 * @param {unknown} stdout - raw `ps` stdout.
 * @returns {'busy' | 'clear' | 'unavailable'} occupancy.
 */
export function parseDarwinPs(stdout) {
  if (typeof stdout !== 'string') return 'unavailable'
  let rows = 0
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^(\S+)\s+(.+)$/.exec(line)
    if (match === null) return 'unavailable'
    rows += 1
    const state = match[1]
    if (state.startsWith('Z') || state.startsWith('X')) continue
    const comm = match[2].trim()
    const slash = comm.lastIndexOf('/')
    const name = slash >= 0 ? comm.slice(slash + 1) : comm
    if (POSIX_IMAGE_NAMES.includes(name)) return 'busy'
  }
  return rows === 0 ? 'unavailable' : 'clear'
}

/**
 * The macOS admission scan: one bounded, shell-free `/bin/ps` print.
 * @param {{spawn: Function, psPath?: string, timeoutMs: number, maxBytes: number}} options - seams and bounds.
 * @returns {'busy' | 'clear' | 'unavailable'} occupancy.
 */
function darwinAgyOccupancy({ spawn, psPath = '/bin/ps', timeoutMs, maxBytes }) {
  if (typeof psPath !== 'string' || !psPath.startsWith('/')) return 'unavailable'
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > WINDOWS_TASKLIST_MAX_TIMEOUT_MS) return 'unavailable'
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return 'unavailable'
  let result
  try {
    result = spawn(psPath, ['-axo', 'state=,comm='], {
      shell: false,
      timeout: timeoutMs,
      maxBuffer: maxBytes,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return 'unavailable'
  }
  if (typeof result !== 'object' || result === null) return 'unavailable'
  if (result.error !== undefined && result.error !== null) return 'unavailable'
  if (result.status !== 0) return 'unavailable'
  if (result.signal !== undefined && result.signal !== null) return 'unavailable'
  if (typeof result.stdout !== 'string') return 'unavailable'
  if (typeof result.stderr === 'string' && result.stderr.trim() !== '') return 'unavailable'
  if (Buffer.byteLength(result.stdout, 'utf8') > maxBytes) return 'unavailable'
  if (result.stdout.includes('\0')) return 'unavailable'
  return parseDarwinPs(result.stdout)
}

/** Unlike diagnostics, launch admission requires a fresh, complete check. */
export function nativeAgyOccupancy({
  platform = process.platform,
  list = () => readdirSync('/proc'),
  read = pid => readFileSync(`/proc/${pid}/stat`, 'utf8'),
  env = process.env,
  spawn = spawnSync,
  psPath = '/bin/ps',
  timeoutMs = WINDOWS_TASKLIST_TIMEOUT_MS,
  maxBytes = WINDOWS_TASKLIST_MAX_BYTES,
} = {}) {
  if (platform === 'win32') return windowsAgyOccupancy({ env, spawn, timeoutMs, maxBytes })
  if (platform === 'darwin') return darwinAgyOccupancy({ spawn, psPath, timeoutMs, maxBytes })
  if (platform !== 'linux') return 'unavailable'
  try {
    let uncertain = false
    for (const pid of list()) {
      if (!/^\d+$/.test(pid)) continue
      let stat
      try {
        stat = read(pid)
      } catch (error) {
        // A process exiting during the scan does not make the result unknown.
        if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') uncertain = true
        continue
      }
      const end = stat.lastIndexOf(')')
      const commStart = stat.indexOf('(')
      const state = stat[end + 2]
      if (commStart < 0 || end <= commStart || !/^[A-Za-z]$/.test(state ?? '')) {
        uncertain = true
        continue
      }
      const command = stat.slice(commStart + 1, end)
      if ((command === 'agy' || command === 'antigravity') && state !== 'Z' && state !== 'X' && state !== 'x') return 'busy'
    }
    return uncertain ? 'unavailable' : 'clear'
  } catch {
    return 'unavailable'
  }
}

/** One synchronous slot, held by the caller until the OS observes child exit. */
export class AgentProcessGate {
  #check
  #held = null

  constructor(check = () => 'clear') {
    this.#check = check
  }

  get held() { return this.#held !== null }

  tryAcquire() {
    if (this.#held !== null) return { code: 'busy', message: 'An Antigravity process is still active in this Host.' }
    const occupancy = this.#check()
    if (occupancy === 'busy') return { code: 'busy', message: 'Antigravity is still active in another client (or background agy server / --hub). Exit it first.' }
    if (occupancy !== 'clear') return { code: 'process-check-unavailable', message: 'Cannot verify that no other Antigravity process is running on this Host.' }
    const holder = Symbol()
    this.#held = holder
    return { release: () => { if (this.#held === holder) this.#held = null } }
  }
}

// The loader can evaluate a newer module while an older plugin is retiring.
// Keep the lease at Host process scope rather than in either module instance.
const HOST_GATE = Symbol.for('dsh-acp-agy.host-process-gate')
export function hostAgentProcessGate() {
  return globalThis[HOST_GATE] ??= new AgentProcessGate(nativeAgyOccupancy)
}
