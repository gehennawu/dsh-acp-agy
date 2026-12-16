/**
 * Contract checks for the quota rings in the runtime panel.
 *
 * The suite runs without a DOM, so these checks pin the SVG geometry, the
 * theme-token colours and the accessibility decision: the ring is decorative,
 * the number beside it stays real text. Every percentage still comes from the
 * Host's read-only CLI snapshot; nothing here invents a denominator.
 */
import assert from 'node:assert/strict'
import { parseUsageRow } from '../host/quota.js'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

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

test('usage query cards pair visual progress bars and themed card layers without header dots', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-usage-meter-bar'/)
  assert.match(SOURCE, /className: 'dsh-agchat-usage-meter-bar-fill'/)
  assert.doesNotMatch(SOURCE, /className: 'dsh-agchat-usage-dots'/)
  assert.equal(rule('.dsh-agchat-usage-dots'), '')
  assert.match(SOURCE, /className: 'dsh-agchat-usage-state-card'/)
  assert.match(SOURCE, /className: 'dsh-agchat-usage-meta'/)
  assert.match(rule('.dsh-agchat-usage-group-card'), /background:var\(--dsw-alias-bg-layer-2\)/)
  assert.match(rule('.dsh-agchat-usage-meter'), /background:var\(--dsw-alias-bg-layer-1\)/)
  assert.match(rule('.dsh-agchat-usage-meter[data-tone="warn"]'), /state-warn-primary/)
  assert.match(rule('.dsh-agchat-usage-meter[data-tone="danger"]'), /state-error-primary/)
  assert.match(rule('.dsh-agchat-usage-refresh[data-busy="true"] > svg'), /dsh-agchat-spin/)
})

test('parseUsageReply and UsageReplyCard turn /usage transcript replies into graphical cards', () => {
  const start = SOURCE.indexOf('// #region usage-reply-card')
  const end = SOURCE.indexOf('// #endregion usage-reply-card')
  assert.ok(start >= 0 && end > start, 'client.js must expose the usage-reply-card region')
  const colorFnMatch = SOURCE.match(/function usageRemainingColor\([\s\S]*?\n    \}/)
  assert.ok(colorFnMatch !== null, 'client.js must expose usageRemainingColor')
  const usageRemainingColor = runInNewContext(`(${colorFnMatch[0]})`)
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
  })
  const useState = (init) => [typeof init === 'function' ? init() : init, () => {}]
  const React = { Fragment: 'Fragment' }
  const GaugeIcon = () => h('svg', { 'data-icon': 'gauge' })
  const DatabaseIcon = () => h('svg', { 'data-icon': 'db' })
  const harness = runInNewContext(
    `${SOURCE.slice(start, end)}\n({ isUsageCommandPrompt, parseUsageReply, UsageReplyCard })`,
    {
      h,
      React,
      useState,
      GaugeIcon,
      DatabaseIcon,
      USAGE_RING_CENTER: 20,
      USAGE_RING_RADIUS: 16,
      USAGE_RING_LENGTH: 2 * Math.PI * 16,
      usageTone: (p) => (typeof p !== 'number' ? 'unknown' : p < 10 ? 'danger' : p < 30 ? 'warn' : 'normal'),
      usageRemainingColor,
      formatUsagePercent: (p) => (typeof p === 'number' ? `${p}%` : '—'),
      formatSessionTime: (v) => (typeof v === 'string' && v.includes('T') ? { text: v } : null),
    },
  )

  assert.equal(harness.isUsageCommandPrompt({ kind: 'user', text: ' /usage ' }), true)
  assert.equal(harness.isUsageCommandPrompt({ kind: 'user', text: '/quota' }), true)
  assert.equal(harness.isUsageCommandPrompt({ kind: 'user', text: 'explain usage' }), false)
  assert.equal(harness.isUsageCommandPrompt({ kind: 'agent', text: '/usage' }), false)

  // Fixture / CLI 1.5.31+ style reply with context, tokens, and inline quota.
  const fixtureText = [
    'Session context: 1,500 / 8,192 (18%)',
    'Cumulative tokens: 12,400 (input 9,000, cache read 2,000, thinking 400, output 1,000)',
    'Quota: Gemini Models 100% remaining',
    'Claude\tFive Hour Limit Remaining\t22%\t2026-12-15T18:00:00Z',
    'Plan: Pro',
  ].join('\n')
  const parsed = harness.parseUsageReply(fixtureText)
  assert.ok(parsed !== null)
  assert.equal(parsed.context.percent, 18)
  assert.equal(parsed.tokens.totalValue, 12400)
  assert.equal(parsed.tokens.input, 9000)
  assert.equal(parsed.tokens.cacheRead, 2000)
  assert.equal(parsed.tokens.thought, 400)
  assert.equal(parsed.tokens.output, 1000)
  assert.equal(parsed.quotaGroups.length, 2)
  assert.equal(parsed.quotaGroups[0].other[0].remainingPercent, 100)
  assert.equal(parsed.quotaGroups[1].fiveHour.remainingPercent, 22)
  assert.equal(parsed.meta[0].value, 'Pro')

  // The Host reads CLI rows and the client reads Markdown. Cross-check their
  // overlapping formats without loading a Node module in the Web client.
  for (const [kind, key, percent] of [['Weekly', 'weekly', 0], ['Five Hour', 'fiveHour', 100]]) {
    const line = `Models\t${kind} Limit Remaining\t${percent}%\t2026-12-15T18:00:00Z`
    const row = parseUsageRow(line)
    const group = harness.parseUsageReply(`Session context: 1 / 100 (1%)\n${line}`).quotaGroups[0]
    assert.equal(group.name, row.name)
    assert.equal(group[key].remainingPercent, row.remainingPercent)
  }

  // Nested markdown bullets (`- **Gemini Models**` -> `- Weekly Limit Remaining: ...`) keep group names accurately.
  const nestedMarkdown = [
    'Session context: 404347 / 1048576 (39%)',
    'Cumulative tokens: 34015628 (input 807,498, output 145,871)',
    '- **Gemini Models**',
    '  - Weekly Limit Remaining: 61% (resets 2026-12-19T02:45:00Z)',
    '  - Five Hour Limit Remaining: 69% (resets 2026-12-15T17:59:00Z)',
    '- **Claude and GPT models**',
    '  - Weekly Limit Remaining: 100%',
    '  - Five Hour Limit Remaining: 100%',
  ].join('\n')
  const nested = harness.parseUsageReply(nestedMarkdown)
  assert.ok(nested !== null)
  assert.equal(nested.notes.length, 0)
  assert.equal(nested.quotaGroups.length, 2)
  assert.equal(nested.quotaGroups[0].name, 'Gemini Models')
  assert.equal(nested.quotaGroups[0].weekly.remainingPercent, 61)
  assert.equal(nested.quotaGroups[0].fiveHour.remainingPercent, 69)
  assert.equal(nested.quotaGroups[1].name, 'Claude and GPT models')
  assert.equal(nested.quotaGroups[1].weekly.remainingPercent, 100)
  assert.equal(nested.quotaGroups[1].fiveHour.remainingPercent, 100)

  // Plain error prose does not misclassify as a usage card.
  assert.equal(harness.parseUsageReply('Authentication required. Please log in again.'), null)

  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  assert.equal(usageRemainingColor(100), 'var(--dsw-alias-state-success-primary)')
  assert.match(usageRemainingColor(61), /^color-mix\(in srgb, var\(--dsw-alias-state-success-primary\) \d+%, var\(--dsw-alias-state-business-primary\)\)$/)
  assert.equal(usageRemainingColor(22), 'var(--dsw-alias-state-warn-primary)')
  assert.match(usageRemainingColor(5), /^color-mix\(in srgb, var\(--dsw-alias-state-error-primary\) \d+%, var\(--dsw-alias-state-warn-primary\)\)$/)

  const card = harness.UsageReplyCard({ parsed, rawText: fixtureText, t })
  assert.equal(card.props['data-usage-card'], 'true')
  const serialized = JSON.stringify(card)
  assert.match(serialized, /dsh-agchat-usage-reply-ring/)
  assert.match(serialized, /dsh-agchat-usage-reply-stack/)
  assert.match(serialized, /dsh-agchat-usage-meter-bar-fill/)
  assert.match(serialized, /dsh-agchat-usage-reply-toggle/)
  assert.doesNotMatch(serialized, /dsh-agchat-usage-dots/)
  assert.ok(serialized.includes('"stroke":"var(--dsw-alias-state-success-primary)"'))
  assert.ok(serialized.includes('"background":"var(--dsw-alias-state-warn-primary)"'))

  // TranscriptEntry & ChatPage wiring + dictionary completeness.
  assert.match(SOURCE, /isUsageReply: entry\.kind === 'agent' && isUsageCommandPrompt\(transcript\[entryIndex - 1\]\)/)
  assert.match(SOURCE, /usageReply !== null\s*\n\s*\? h\(UsageReplyCard, \{ parsed: usageReply, rawText: entry\.text, t \}\)/)
  for (const key of ['usage.reply.title', 'usage.reply.context', 'usage.reply.tokens', 'usage.reply.quota', 'usage.reply.raw', 'usage.reply.hideRaw', 'usage.reply.breakdown']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} exists in en and zh`)
  }
})
