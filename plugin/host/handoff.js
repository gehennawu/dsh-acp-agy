/**
 * Native-terminal handoff command construction.
 *
 * The handoff itself is only a string returned to the page: this module never
 * spawns a process and never writes a file. The executable is the operator's
 * configured absolute `real.command`, not a guessed program name, and every path
 * (working directory, executable, and optional `--add-dir` roots) is quoted as
 * a single literal word for the Host's shell. The session id must be a plain
 * token before it is interpolated.
 *
 * Linux/macOS emit POSIX single-quoted syntax (`cd … && …`); Windows emits
 * PowerShell single-quoted literal syntax (`Set-Location -LiteralPath …; & …`).
 * Any control character or unsafe path fails closed by returning null.
 */
import { posix, win32 } from 'node:path'

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
// PowerShell treats Unicode curly single quotes as string delimiters alongside `'`.
const POWERSHELL_CURLY_QUOTES = /[\u2018-\u201b]/
const MAX_HANDOFF_PATH_CHARS = 4096

/**
 * Quote one value for a POSIX shell as a single-quoted word.
 * @param {string} value - value to quote.
 * @returns {string} `'value'` with every embedded quote escaped as `'\''`.
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/**
 * Quote one value for PowerShell as a single-quoted literal word.
 * @param {string} value - value to quote.
 * @returns {string} `'value'` with every embedded single quote doubled.
 */
export function powershellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * Target shell dialect for a Host platform.
 * @param {string} [platform] - Node `process.platform` string.
 * @returns {'powershell' | 'posix'} shell syntax used by {@link buildHandoffCommand}.
 */
export function handoffShellFor(platform = process.platform) {
  return platform === 'win32' ? 'powershell' : 'posix'
}

/**
 * Whether a path is absolute and safe to quote for the target Host platform.
 * @param {unknown} value - candidate path.
 * @param {string} [platform] - Node `process.platform` string.
 * @returns {boolean} true when safe for literal quoting.
 */
export function isSafeHandoffPath(value, platform = process.platform) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_HANDOFF_PATH_CHARS) return false
  if (CONTROL_CHARS.test(value)) return false
  if (platform === 'win32') {
    if (POWERSHELL_CURLY_QUOTES.test(value)) return false
    return win32.isAbsolute(value)
  }
  return posix.isAbsolute(value)
}

/**
 * Whether a session id is safe to place in the command without quoting.
 * @param {unknown} value - candidate id.
 * @returns {boolean} true for a bounded plain token.
 */
export function isHandoffSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 512
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

/**
 * Build the exact native invocation for one conversation.
 * @param {{executable: unknown, cwd: unknown, sessionId: unknown, additionalDirectories?: unknown, platform?: string, noServer?: boolean}} input - handoff facts.
 * @returns {string | null} the command, or null when a fact cannot be used safely.
 */
export function buildHandoffCommand(input) {
  const {
    executable,
    cwd,
    sessionId,
    additionalDirectories = [],
    platform = process.platform,
    noServer = false,
  } = input ?? {}
  if (!isSafeHandoffPath(executable, platform)) return null
  if (!isSafeHandoffPath(cwd, platform)) return null
  if (!isHandoffSessionId(sessionId)) return null
  if (!Array.isArray(additionalDirectories)) return null

  const seen = new Set([cwd])
  const extraDirs = []
  for (const dir of additionalDirectories) {
    if (!isSafeHandoffPath(dir, platform)) return null
    if (seen.has(dir)) continue
    seen.add(dir)
    extraDirs.push(dir)
  }

  const quote = platform === 'win32' ? powershellQuote : shellQuote
  const args = []
  if (noServer === true) args.push('--no-server')
  for (const dir of extraDirs) args.push('--add-dir', quote(dir))
  args.push('--conversation', sessionId)

  if (platform === 'win32') {
    return `Set-Location -LiteralPath ${quote(cwd)}; & ${quote(executable)} ${args.join(' ')}`
  }
  return `cd ${quote(cwd)} && ${quote(executable)} ${args.join(' ')}`
}
