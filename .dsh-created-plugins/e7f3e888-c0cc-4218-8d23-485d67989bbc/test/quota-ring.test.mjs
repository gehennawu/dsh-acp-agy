/**
 * Contract checks for the quota rings in the runtime panel.
 *
 * The suite runs without a DOM, so these checks pin the SVG geometry, the
 * theme-token colours and the accessibility decision: the ring is decorative,
 * the number beside it stays real text. Every percentage still comes from the
 * Host's read-only CLI snapshot; nothing here invents a denominator.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const styleMarker = 'const STYLE = `'
const styleStart = SOURCE.indexOf(styleMarker)
const styleEnd = SOURCE.indexOf('\n`', styleStart)
assert.ok(styleStart >= 0 && styleEnd > styleStart, 'client.js must carry one scoped STYLE block')
const CSS = SOURCE.slice(styleStart + styleMarker.length, styleEnd)

/**
 * Extract one rule that starts its own line.
 * @param {string} selector - exact selector before ` {`.
 * @returns {string} the rule, or an empty string when absent.
 */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped} \\{`).exec(CSS)
  if (match === null) return ''
  const from = match.index + match[0].indexOf(selector)
  const to = CSS.indexOf('}', from)
  return to < 0 ? '' : CSS.slice(from, to + 1)
}

test('the ring geometry is one quarter-turn arc of a closed circle', () => {
  assert.match(SOURCE, /const USAGE_RING_CENTER = 20/)
  assert.match(SOURCE, /const USAGE_RING_RADIUS = 16/)
  assert.match(SOURCE, /const USAGE_RING_LENGTH = 2 \* Math\.PI \* USAGE_RING_RADIUS/)

  // The arc length is the remaining share of the circumference, so a full
  // budget draws the whole circle and an empty one draws nothing at all.
  assert.match(SOURCE, /const known = typeof percent === 'number' && Number\.isFinite\(percent\)/)
  assert.match(SOURCE, /const share = known \? Math\.max\(0, Math\.min\(100, percent\)\) : 0/)
  assert.match(SOURCE, /const arc = \(USAGE_RING_LENGTH \* share\) \/ 100/)
  assert.match(SOURCE, /strokeDasharray: `\$\{arc\} \$\{USAGE_RING_LENGTH\}`/)
  assert.match(SOURCE, /transform: `rotate\(-90 \$\{USAGE_RING_CENTER\} \$\{USAGE_RING_CENTER\}\)`/, 'the arc starts at twelve o\'clock')
  assert.match(SOURCE, /'aria-hidden': 'true'/, 'the graphic is decorative; the number is text')
  assert.doesNotMatch(SOURCE, /dsh-agchat-ring-text/, 'the decorative ring does not repeat the percentage')
})

test('the decorative ring carries its own view box and tone', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-ring'/)
  assert.match(SOURCE, /viewBox: '0 0 40 40'/)
  assert.match(SOURCE, /className: 'dsh-agchat-ring-track'/)
  assert.match(SOURCE, /className: 'dsh-agchat-ring-arc'/)
  assert.match(SOURCE, /'data-tone': tone/)

  const ring = rule('.dsh-agchat-ring')
  assert.match(ring, /flex:none/)
  assert.match(ring, /width:28px/)
  assert.match(ring, /height:28px/)

  const track = rule('.dsh-agchat-ring-track')
  assert.match(track, /fill:none/)
  assert.match(track, /stroke: var\(--dsw-alias-border-l3\)/)
  assert.match(track, /stroke-width:4/)

  const arc = rule('.dsh-agchat-ring-arc')
  assert.match(arc, /fill:none/)
  assert.match(arc, /stroke: var\(--dsw-alias-state-business-primary\)/)
  assert.match(arc, /stroke-width:4/)
  assert.match(arc, /stroke-linecap:round/)

  // The three bands reuse the host's own state tokens, so the ring follows the
  // active theme instead of a locally chosen palette.
  assert.match(rule('.dsh-agchat-ring-arc[data-tone="warn"]'), /stroke: var\(--dsw-alias-state-warn-primary\)/)
  assert.match(rule('.dsh-agchat-ring-arc[data-tone="danger"]'), /stroke: var\(--dsw-alias-state-error-primary\)/)
  assert.match(rule('.dsh-agchat-usage-meter[data-tone="warn"] .dsh-agchat-usage-meter-value'), /color: var\(--dsw-alias-state-warn-primary\)/)
  assert.match(rule('.dsh-agchat-usage-meter[data-tone="danger"] .dsh-agchat-usage-meter-value'), /color: var\(--dsw-alias-state-error-primary\)/)
})

test('each quota window keeps a ring and shows a percentage and reset time only before expiry', () => {
  assert.match(SOURCE, /quotaWindowDisplay\(window, now\)/)
  assert.match(SOURCE, /expired\s*\? h\('span', \{ className: 'dsh-agchat-usage-meter-previous' \}, t\('usage\.previousWindow'\)\)\s*:\s*h\(React\.Fragment/)
  assert.match(SOURCE, /usageRing\(percent, tone\)/, 'one ring per window')
  assert.match(SOURCE, /h\('div', \{ className: 'dsh-agchat-usage-meter-text' \}/)
  assert.match(SOURCE, /h\('span', \{ className: 'dsh-agchat-usage-meter-value' \}, formatUsagePercent\(percent\)\)/)
  assert.match(SOURCE, /h\('span', \{ className: 'dsh-agchat-usage-meter-reset' \}, t\('usage\.reset', \{ time: time\.text \}\)\)/)
  assert.match(SOURCE, /usageMeter\(t\('usage\.fiveHour'\), group\.fiveHour, now\)/)
  assert.match(SOURCE, /usageMeter\(t\('usage\.weekly'\), group\.weekly, now\)/)
  assert.match(rule('.dsh-agchat-usage-meter-text'), /flex-direction:column/)
  assert.match(rule('.dsh-agchat-usage-meter-reset'), /color: var\(--dsw-alias-label-tertiary\)/)
  assert.match(rule('.dsh-agchat-usage-meters'), /grid-template-columns:repeat\(auto-fit, minmax\(min\(100%, 136px\), 1fr\)\)/)
})
