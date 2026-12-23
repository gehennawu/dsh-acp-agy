import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Light/dark theme contract checks for the Antigravity chat client stylesheet.
 *
 * The plugin runs inside DSH where `body` owns the light palette and
 * `body[data-ds-dark-theme]` flips the semantic `--dsw-*` tokens. Light mode
 * leaves `--dsw-alias-bg-layer-*` equal to `#fff` and `--dsw-alias-border-l1`
 * at 4% opacity, while dark mode flips `--dsw-alias-button-primary-fill` to
 * near-white and `--dsw-specific-menu` to a 64%-opaque fill. These assertions
 * pin the token pairings that keep every control, surface and overlay legible
 * in both themes without hardcoded colors.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const styleMarker = 'const STYLE = `'
const styleStart = SOURCE.indexOf(styleMarker)
const styleEnd = SOURCE.indexOf('\n`', styleStart)
assert.ok(styleStart >= 0 && styleEnd > styleStart, 'client.js must carry one scoped STYLE block')
const CSS = SOURCE.slice(styleStart + styleMarker.length, styleEnd)

/**
 * Extract one CSS rule whose selector starts a line.
 * @param {string} selector - exact selector before ` {`.
 * @returns {string} matched rule.
 */
function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped} \\{[^}]*\\}`).exec(CSS)
  assert.ok(match !== null, `missing CSS rule ${selector}`)
  return match[0]
}

test('the stylesheet has no hardcoded hex or rgb/rgba color literals', () => {
  assert.doesNotMatch(CSS, /#[0-9a-fA-F]{3,8}\b/, 'no hardcoded hex colors')
  assert.doesNotMatch(CSS, /\brgba?\s*\(/, 'no hardcoded rgb/rgba colors')
  assert.doesNotMatch(CSS, /\bhsla?\s*\(/, 'no hardcoded hsl/hsla colors')
})

test('primary and saturated buttons use theme ink tokens for both light and dark fills', () => {
  const primary = cssRule('.dsh-agchat-button[data-variant="primary"]')
  assert.match(primary, /background: var\(--dsw-alias-button-primary-fill\)/)
  assert.match(primary, /color: var\(--dsw-alias-label-primary-foreground\)/)

  const send = cssRule('.dsh-agchat-send')
  assert.match(send, /background: var\(--dsw-alias-button-info-fill\)/)
  assert.match(send, /color: var\(--dsw-alias-label-on-color\)/)
})

test('translucent menu surfaces pair backdrop blur with dark-mode border-l3 strokes and opaque sheet fallback', () => {
  for (const selector of [
    '.dsh-agchat-diag',
    '.dsh-agchat-menu',
    '.dsh-agchat-scroll-bottom',
    '.dsh-agchat-lightbox-card',
    '.dsh-agchat-stat-panel',
  ]) {
    const ruleText = cssRule(selector)
    assert.match(ruleText, /background: var\(--dsw-specific-menu\)/)
    assert.match(ruleText, /backdrop-filter: var\(--dsw-menu-backdrop-filter\)/)
    assert.match(ruleText, /--dsw-elevation-stroke-color: var\(--dsw-alias-border-l1\)/)
    assert.match(ruleText, /box-shadow: var\(--dsw-elevation-prominent\)/)
  }

  const darkMenuStroke = cssRule(
    'body[data-ds-dark-theme] .dsh-agchat-diag, body[data-ds-dark-theme] .dsh-agchat-menu, body[data-ds-dark-theme] .dsh-agchat-scroll-bottom, body[data-ds-dark-theme] .dsh-agchat-turn-panel, body[data-ds-dark-theme] .dsh-agchat-turn-preview, body[data-ds-dark-theme] .dsh-agchat-lightbox-card',
  )
  assert.match(darkMenuStroke, /--dsw-elevation-stroke-color: var\(--dsw-alias-border-l3\)/)
  assert.match(cssRule('body[data-ds-dark-theme] .dsh-agchat-stat-panel'), /--dsw-elevation-stroke-color: var\(--dsw-alias-border-l3\)/)

  const sheet = cssRule(".dsh-agchat-menu[data-sheet='true']")
  assert.match(sheet, /background: var\(--dsw-alias-bg-base\)/)
  assert.match(sheet, /backdrop-filter:none/)

  assert.match(cssRule('.dsh-agchat-lightbox'), /background: var\(--dsw-alias-bg-mask-3\)/)
})

test('cards, markdown code blocks, diffs and rings use tokens that separate surfaces in light mode too', () => {
  assert.match(cssRule('.dsh-agchat-body code'), /background: var\(--dsw-alias-markdown-inline-code\)/)
  assert.match(cssRule('.dsh-agchat-body pre'), /background: var\(--dsw-alias-markdown-code-block\)/)
  assert.match(cssRule('.dsh-agchat-md-code-head'), /background: var\(--dsw-alias-markdown-code-block-banner\)/)
  assert.match(cssRule('.dsh-agchat-body th, .dsh-agchat-body td'), /border-bottom:1px solid var\(--dsw-alias-border-l2\)/)
  assert.match(cssRule('.dsh-agchat-body th'), /color: var\(--dsw-alias-label-secondary\)/)
  assert.match(cssRule('.dsh-agchat-diff-old'), /background: var\(--dsw-alias-code-diff-deleted\)/)
  assert.match(cssRule('.dsh-agchat-diff-new'), /background: var\(--dsw-alias-code-diff-added\)/)
  assert.match(cssRule('.dsh-agchat-tool'), /background: var\(--dsw-alias-card-fill\)/)
  assert.match(cssRule('.dsh-agchat-launch-card'), /background:var\(--dsw-specific-input-major\)/)
  assert.match(cssRule('.dsh-agchat-session-delete-confirm'), /background:var\(--dsw-alias-markdown-code-block-banner\)/)
  assert.match(cssRule('.dsh-agchat-context-ring-track'), /stroke: var\(--dsw-alias-border-l3\)/)
  assert.match(cssRule('.dsh-agchat-card'), /background: var\(--dsw-specific-input-major\)/)
  assert.match(cssRule('.dsh-agchat-card'), /box-shadow: var\(--dsw-elevation-soft\)/)
  assert.match(cssRule('.dsh-agchat-permission'), /box-shadow: var\(--dsw-shadow-lv2\)/)
})

test('typography follows DSH Appearance font-family and font-size tokens with safe fallbacks', () => {
  assert.match(cssRule('.dsh-agchat'), /font-family: var\(--dsw-font-family, var\(--dsh-font-family-text, inherit\)\)/)
  assert.match(cssRule('.dsh-agchat-bubble'), /font-size: var\(--dsh-content-font-size, 14px\)/)
  assert.match(cssRule('.dsh-agchat-body'), /font-size: var\(--dsh-content-font-size, 14px\)/)
  assert.match(cssRule('.dsh-agchat-input'), /font-size: var\(--dsh-content-font-size, 14px\)/)
  assert.match(cssRule('.dsh-agchat-body table'), /font-size: var\(--dsh-content-font-size, 14px\)/)
  assert.match(cssRule('.dsh-agchat-body th'), /font-size: var\(--dsh-content-font-size-secondary, 13px\)/)

  assert.match(cssRule('.dsh-agchat-body code'), /font-family: var\(--ds-font-family-code, monospace\)/)
  assert.match(cssRule('.dsh-agchat-body code'), /font-size: calc\(12px \+ var\(--dsh-code-font-delta, 0px\)\)/)
  assert.match(cssRule('.dsh-agchat-body pre code'), /font-size: var\(--dsh-code-font-size, 11px\)/)
  assert.match(cssRule('.dsh-agchat-tool-detail'), /font-size: var\(--dsh-code-font-size, 11px\)/)
  assert.match(cssRule('.dsh-agchat-diff-lines'), /font-size: var\(--dsh-code-font-size, 11px\)/)
  assert.match(cssRule('.dsh-agchat-handoff-code'), /font-size: calc\(12px \+ var\(--dsh-code-font-delta, 0px\)\)/)

  assert.match(cssRule('.dsh-agchat-details div'), /calc\(12px \+ var\(--dsh-content-font-delta-secondary, 0px\)\)/)
  assert.match(cssRule('.dsh-agchat-activity-thought'), /font-size: var\(--dsh-content-font-size-secondary, 13px\)/)
  assert.match(cssRule('.dsh-agchat-tool'), /calc\(12px \+ var\(--dsh-content-font-delta-secondary, 0px\)\)/)
  assert.match(cssRule('.dsh-agchat-qcard-option-label'), /calc\(12\.5px \+ var\(--dsh-content-font-delta-secondary, 0px\)\)/)
})
