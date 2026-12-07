/**
 * Native-terminal handoff command construction.
 *
 * The handoff itself is only a string returned to the page: this module never
 * spawns a process and never writes a file. The executable is the operator's
 * configured absolute `real.command`, not a guessed program name, and both that
 * path and the working directory are shell-quoted as one single-quoted word.
 * The session id must be a plain token before it is interpolated.
 */
import { isAbsolute } from 'node:path'

/**
 * Quote one value for a POSIX shell as a single-quoted word.
 * @param {string} value - value to quote.
 * @returns {string} `'value'` with every embedded quote escaped as `'\''`.
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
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
 * Build the exact native invocation for one live conversation.
 * @param {{executable: unknown, cwd: unknown, sessionId: unknown}} input - handoff facts.
 * @returns {string | null} the command, or null when a fact cannot be used safely.
 */
export function buildHandoffCommand(input) {
  const { executable, cwd, sessionId } = input ?? {}
  if (typeof executable !== 'string' || !isAbsolute(executable)) return null
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null
  if (!isHandoffSessionId(sessionId)) return null
  return `cd ${shellQuote(cwd)} && ${shellQuote(executable)} --conversation ${sessionId}`
}
