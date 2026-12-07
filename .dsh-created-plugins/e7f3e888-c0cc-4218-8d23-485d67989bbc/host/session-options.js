// Project only standard ACP select options for model, thinking and mode. No
// legacy, vendor or slash-command fallbacks.

/** Cap for one agent-authored choice description; the page shows it on one line. */
const MAX_DESCRIPTION_CHARS = 200

/** Cap for one option's overall description, shown above its choices. */
const MAX_OPTION_DESCRIPTION_CHARS = 500

/** Cap for one agent-authored group name. */
const MAX_GROUP_NAME_CHARS = 120

/**
 * Keep one bounded, single-line agent-authored label.
 *
 * ACP makes descriptions and group names optional. They are display-only text,
 * so control characters are flattened and the result is capped; an empty or
 * non-string value yields no field at all rather than an empty string the page
 * would have to special-case.
 * @param {unknown} value - agent-authored text.
 * @param {number} max - character cap.
 * @returns {string | null} normalized label, or null.
 */
function boundedLine(value, max) {
  if (typeof value !== 'string') return null
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim()
  if (text === '') return null
  return text.length <= max ? text : text.slice(0, max)
}

export function sessionOptions(config) {
  if (!Array.isArray(config)) return []
  const out = []
  const ids = new Set()
  for (const option of config) {
    if (option?.type !== 'select' || typeof option.id !== 'string' || !option.id || ids.has(option.id)) continue
    const kind = option.category ?? option.id
    if ((kind !== 'model' && kind !== 'thought_level' && kind !== 'mode')
      || !Array.isArray(option.options) || typeof option.currentValue !== 'string') continue
    const choices = new Map()
    // ACP select values are either one flat list or a list of named groups.
    // Both shapes arrive under the same `options` key; the group name is kept
    // for display, while the value itself stays the switchable choice.
    for (const entry of option.options) {
      if (typeof entry !== 'object' || entry === null) continue
      const grouped = Array.isArray(entry.options)
      const group = grouped ? boundedLine(entry.name, MAX_GROUP_NAME_CHARS) : null
      for (const item of grouped ? entry.options : [entry]) {
        if (typeof item?.value !== 'string' || typeof item.name !== 'string') continue
        if (choices.has(item.value)) continue
        const choice = { value: item.value, name: item.name }
        // Keep the agent's own group heading, explanation (for example why Auto
        // mode cannot run) and option-wide note so the page can render them.
        // Values without them stay exactly as before.
        if (group !== null) choice.group = group
        const description = boundedLine(item.description, MAX_DESCRIPTION_CHARS)
        if (description !== null) choice.description = description
        choices.set(item.value, choice)
      }
    }
    if (!choices.has(option.currentValue)) {
      // ACP asks agents to put currentValue among the choices, and every agent
      // seen so far does. If one answers with a value it no longer lists, keep
      // the agent's own current value instead of dropping the whole selector:
      // the page then shows the level the session is actually on and can still
      // switch away from it. Nothing is invented — the extra entry is the
      // agent's announcement.
      choices.set(option.currentValue, { value: option.currentValue, name: option.currentValue })
    }
    ids.add(option.id)
    const projected = { id: option.id, kind, name: typeof option.name === 'string' ? option.name : kind, currentValue: option.currentValue, choices: [...choices.values()] }
    const description = boundedLine(option.description, MAX_OPTION_DESCRIPTION_CHARS)
    if (description !== null) projected.description = description
    out.push(projected)
  }
  return out
}
