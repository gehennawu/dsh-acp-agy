/**
 * Normalization of ACP `available_commands_update` payloads for the sidebar
 * command menu.
 *
 * The wire shape is the ACP v1 one:
 *
 *   { sessionUpdate: 'available_commands_update',
 *     availableCommands: [
 *       { name: string, description: string,
 *         input?: { hint: string } | null }
 *     ] }
 *
 * `name` is the bare command token; a command is invoked as `/<name>` in a
 * prompt. The browser half owns the leading slash, so this module never keeps
 * one. Everything here is display metadata from the agent: it is bounded and
 * copied into fresh objects so a broken or hostile agent cannot grow the live
 * view without limit or mutate it through shared references.
 */

/** Most commands kept from one agent announcement. */
export const MAX_COMMANDS = 50

/** Longest accepted command token, in characters. */
const MAX_COMMAND_NAME = 80

/** Longest kept command description, in characters. */
const MAX_COMMAND_DESCRIPTION = 500

/** Longest kept input hint, in characters. */
const MAX_COMMAND_HINT = 300

/** How many raw entries are inspected before the list is considered hostile. */
const MAX_COMMAND_CANDIDATES = 200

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
 * Normalize one command token and drop its leading slash.
 *
 * A name that cannot be addressed as one slash-command token (empty, too long,
 * whitespace, or another slash) is skipped rather than rewritten into a
 * different command the agent would not recognize.
 * @param {unknown} value - raw `name` field.
 * @returns {string | null} bare token, or null when unusable.
 */
function normalizeName(value) {
  if (typeof value !== 'string') return null
  let name = value.trim()
  while (name.startsWith('/')) name = name.slice(1).trim()
  if (name === '' || name.length > MAX_COMMAND_NAME) return null
  if (/[\s/\u0000-\u001f\u007f]/u.test(name)) return null
  return name
}

/**
 * Normalize one optional input hint from `input.hint`.
 * @param {unknown} input - raw `input` field.
 * @returns {string | null} hint text, or null when absent/empty/unusable.
 */
function normalizeHint(input) {
  if (typeof input !== 'object' || input === null) return null
  const hint = displayText(input.hint, MAX_COMMAND_HINT)
  return hint === '' ? null : hint
}

/**
 * Convert one agent-advertised command list into the snapshot contract
 * `[{ name, description, hint }]`.
 *
 * Invalid entries and duplicate names are dropped; order is preserved; count
 * and text lengths are bounded. A non-array value yields no commands and is
 * meant to be treated as malformed by the caller, while `[]` is a legitimate
 * clear.
 * @param {unknown} value - raw `availableCommands` array.
 * @returns {Array<{name: string, description: string, hint: string | null}>} normalized commands.
 */
export function normalizeCommands(value) {
  if (!Array.isArray(value)) return []
  const commands = []
  const seen = new Set()
  for (const item of value.slice(0, MAX_COMMAND_CANDIDATES)) {
    if (commands.length >= MAX_COMMANDS) break
    if (typeof item !== 'object' || item === null) continue
    const name = normalizeName(item.name)
    if (name === null || seen.has(name)) continue
    seen.add(name)
    commands.push({
      name,
      description: displayText(item.description, MAX_COMMAND_DESCRIPTION),
      hint: normalizeHint(item.input),
    })
  }
  return commands
}
