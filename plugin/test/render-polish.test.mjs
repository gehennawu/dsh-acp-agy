import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Contract tests for the UI and streaming rendering polish:
 * 1. Smooth streaming reveal helper (surrogate-pair safe, bounded catch-up).
 * 2. Turn top-anchor scroll math and overflow detection.
 * 3. Floating selection quote toolbar normalization, clamping and flip.
 * 4. Shimmer, reduced-motion fallback, sticky code header and theme tokens.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function loadRegion(name, exportsList) {
  const start = SOURCE.indexOf(`// #region ${name}`)
  const end = SOURCE.indexOf(`// #endregion ${name}`)
  assert.ok(start >= 0 && end > start, `client.js must expose region ${name}`)
  return runInNewContext(`${SOURCE.slice(start, end)}\n({ ${exportsList.join(', ')} })`)
}

const smooth = loadRegion('smooth-stream', ['clampSafeSliceEnd', 'nextSmoothTextLength'])
const anchor = loadRegion('turn-top-anchor', [
  'TURN_TOP_ANCHOR_OFFSET',
  'USER_SCROLL_INTENT_WINDOW_MS',
  'computeTurnSpacerHeight',
  'shouldReleaseTurnAnchorOnScroll',
  'shouldResetTurnAnchorOnSurfaceChange',
  'computeTurnTopScroll',
  'isViewportOverflowed',
])
const selection = loadRegion('selection-quote', ['MAX_SELECTION_QUOTE_CHARS', 'resolveSelectionQuote', 'computeSelectionToolbarPosition'])

test('smooth streaming advances progressively without splitting UTF-16 surrogate pairs', () => {
  assert.equal(smooth.nextSmoothTextLength(0, 0, 16), 0)
  assert.equal(smooth.nextSmoothTextLength(10, 10, 16), 10)
  assert.equal(smooth.nextSmoothTextLength(10, 8, 16), 8, 'shrinking snaps immediately')
  assert.equal(smooth.nextSmoothTextLength(10, 12, 16), 12, 'tiny backlog snaps cleanly')

  const step1 = smooth.nextSmoothTextLength(0, 140, 16)
  assert.ok(step1 > 0 && step1 < 140, `expected partial step, got ${step1}`)
  const stepLarge = smooth.nextSmoothTextLength(0, 700, 16)
  assert.ok(stepLarge > step1, 'larger backlog catches up faster')

  const emoji = 'Hi 🚀 ok'
  // High surrogate of 🚀 sits at index 3; slicing at 4 would split the pair.
  assert.equal(smooth.clampSafeSliceEnd(emoji, 4), 5)
  assert.equal(emoji.slice(0, smooth.clampSafeSliceEnd(emoji, 4)), 'Hi 🚀')
  assert.equal(smooth.clampSafeSliceEnd(emoji, 99), emoji.length)
})

test('turn top-anchor scroll math aligns new user turns near viewport top and detects overflow', () => {
  const scrollTop = anchor.computeTurnTopScroll({
    turnTop: 620,
    viewportTop: 100,
    scrollTop: 400,
    scrollHeight: 2000,
    clientHeight: 600,
  })
  assert.equal(scrollTop, 400 + (620 - 100) - anchor.TURN_TOP_ANCHOR_OFFSET)

  assert.equal(anchor.computeTurnTopScroll({
    turnTop: 120,
    viewportTop: 100,
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 600,
  }), 4)

  assert.equal(anchor.computeTurnTopScroll({
    turnTop: 900,
    viewportTop: 100,
    scrollTop: 500,
    scrollHeight: 1000,
    clientHeight: 600,
  }), 400, 'clamps to maxScroll')

  assert.equal(anchor.isViewportOverflowed(600, 0, 600), false)
  assert.equal(anchor.isViewportOverflowed(620, 0, 600), false)
  assert.equal(anchor.isViewportOverflowed(640, 0, 600), true)

  // Spacer shrinks as the turn grows and clamps at 0 once the viewport fills.
  assert.equal(anchor.computeTurnSpacerHeight({ clientHeight: 600, turnBlockHeight: 80 }), 480)
  assert.equal(anchor.computeTurnSpacerHeight({ clientHeight: 600, turnBlockHeight: 700 }), 0)

  // Non-user scroll events (layout/spacer/programmatic) never release the anchor.
  assert.equal(anchor.shouldReleaseTurnAnchorOnScroll({
    now: 1000, lastUserIntentAt: 0, scrollTop: 300, lastAnchoredScrollTop: 400, applied: true,
  }), false)
  assert.equal(anchor.shouldReleaseTurnAnchorOnScroll({
    now: 1000, lastUserIntentAt: 950, scrollTop: 300, lastAnchoredScrollTop: 400, applied: false,
  }), false, 'scroll before initial alignment cannot cancel a pending anchor')
  assert.equal(anchor.shouldReleaseTurnAnchorOnScroll({
    now: 1000, lastUserIntentAt: 950, scrollTop: 401, lastAnchoredScrollTop: 400, applied: true,
  }), false, 'sub-2px jitter around anchored offset stays pinned')
  assert.equal(anchor.shouldReleaseTurnAnchorOnScroll({
    now: 1000, lastUserIntentAt: 950, scrollTop: 350, lastAnchoredScrollTop: 400, applied: true,
  }), true, 'deliberate user scroll releases the anchor')
  assert.equal(anchor.shouldReleaseTurnAnchorOnScroll({
    now: 1000 + anchor.USER_SCROLL_INTENT_WINDOW_MS + 10, lastUserIntentAt: 1000, scrollTop: 350, lastAnchoredScrollTop: 400, applied: true,
  }), false, 'stale user intent outside window does not release on later spacer shrink')

  // Surface transition keeps first sessionId binding on a brand-new chat,
  // while switching views, slots or established sessions clears the anchor.
  assert.equal(anchor.shouldResetTurnAnchorOnSurfaceChange({
    prevViewing: false, nextViewing: false, prevSlot: 's1', nextSlot: 's1', prevSessionId: '', nextSessionId: 'sess-1',
  }), false)
  assert.equal(anchor.shouldResetTurnAnchorOnSurfaceChange({
    prevViewing: false, nextViewing: false, prevSlot: 's1', nextSlot: 's1', prevSessionId: 'sess-1', nextSessionId: 'sess-2',
  }), true)
  assert.equal(anchor.shouldResetTurnAnchorOnSurfaceChange({
    prevViewing: false, nextViewing: false, prevSlot: 's1', nextSlot: 's2', prevSessionId: 'sess-1', nextSessionId: 'sess-1',
  }), true)
  assert.equal(anchor.shouldResetTurnAnchorOnSurfaceChange({
    prevViewing: false, nextViewing: true, prevSlot: 's1', nextSlot: 's1', prevSessionId: 'sess-1', nextSessionId: 'sess-1',
  }), true)
})

test('selection quote normalizes text and keeps floating toolbar inside reading pane bounds', () => {
  assert.equal(selection.resolveSelectionQuote('   \n\t  '), '')
  assert.equal(selection.resolveSelectionQuote('  hello\r\nworld  '), 'hello\nworld')
  const longText = 'a'.repeat(selection.MAX_SELECTION_QUOTE_CHARS + 50)
  const truncated = selection.resolveSelectionQuote(longText)
  assert.equal(truncated.length, selection.MAX_SELECTION_QUOTE_CHARS + 1)
  assert.ok(truncated.endsWith('…'))

  const above = selection.computeSelectionToolbarPosition({
    selectionRect: { left: 300, right: 420, top: 240, bottom: 260 },
    containerRect: { left: 100, top: 100, width: 600, height: 500 },
    toolbarWidth: 148,
    toolbarHeight: 34,
  })
  assert.equal(above.placement, 'above')
  assert.equal(above.left, 186)
  assert.equal(above.top, 98)

  const flipped = selection.computeSelectionToolbarPosition({
    selectionRect: { left: 105, right: 145, top: 110, bottom: 130 },
    containerRect: { left: 100, top: 100, width: 600, height: 500 },
    toolbarWidth: 148,
    toolbarHeight: 34,
  })
  assert.equal(flipped.placement, 'below', 'flips below when top margin is tight')
  assert.equal(flipped.left, 8, 'clamps left edge inside container margin')
  assert.equal(flipped.top, 38)

  const rightClamped = selection.computeSelectionToolbarPosition({
    selectionRect: { left: 660, right: 695, top: 260, bottom: 280 },
    containerRect: { left: 100, top: 100, width: 600, height: 500 },
    toolbarWidth: 148,
    toolbarHeight: 34,
  })
  assert.equal(rightClamped.left, 600 - 148 - 8)
})

test('shimmer, sticky code header, selection toolbar and reduced-motion fallbacks use DSH tokens', () => {
  assert.match(SOURCE, /@keyframes dsh-agchat-shimmer/)
  assert.match(SOURCE, /\.dsh-agchat-tools-group\[data-running="true"\] \.dsh-agchat-activity-label, \.dsh-agchat-details\[data-thinking="true"\] summary \{[^}]*dsh-agchat-shimmer/)
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?-webkit-text-fill-color:currentColor !important;/)
  assert.match(SOURCE, /\.dsh-agchat-md-code-head \{ position:sticky; top:0;/)
  assert.match(SOURCE, /\.dsh-agchat-selection-toolbar \{[^}]*background: var\(--dsw-specific-menu\);[^}]*backdrop-filter: var\(--dsw-menu-backdrop-filter\);[^}]*box-shadow: var\(--dsw-elevation-prominent\);/)
  assert.match(SOURCE, /body\[data-ds-dark-theme\] \.dsh-agchat-selection-toolbar \{ --dsw-elevation-stroke-color: var\(--dsw-alias-border-l3\); \}/)
  assert.match(SOURCE, /\.dsh-agchat-turn-spacer \{/)
  assert.match(SOURCE, /\.dsh-agchat-body strong, \.dsh-agchat-body b \{ font-weight:600;/)
  assert.match(SOURCE, /\.dsh-agchat-body li::marker \{ color: var\(--dsw-alias-label-tertiary\);/)
  assert.match(SOURCE, /\.dsh-agchat-body li\.dsh-agchat-md-task-item \{ list-style:none;/)
  assert.match(SOURCE, /\.dsh-agchat-body code \{[^}]*border:0; border-radius:5px; padding:1px 5px;/)
  assert.match(SOURCE, /\.dsh-agchat-md-table-card \{[^}]*border:1px solid var\(--dsw-alias-border-l2\); border-radius:12px; background: var\(--dsw-alias-card-fill\);/)
  assert.match(SOURCE, /\.dsh-agchat-md-table-head \{[^}]*background: var\(--dsw-alias-markdown-code-block-banner\);/)
  assert.match(SOURCE, /\.dsh-agchat-md-checkbox\[data-state="checked"\]::after \{[^}]*box-sizing:border-box;[^}]*left:50%; top:50%;[^}]*translate\(-50%, -60%\) rotate\(45deg\)/)
  assert.match(SOURCE, /\.dsh-agchat-md-checkbox\[data-state="in-progress"\]::after \{/)
  assert.match(SOURCE, /\.dsh-agchat-body th \{ background: var\(--dsw-alias-markdown-code-block-banner\);[^}]*white-space:nowrap;/)

  for (const key of ['selection.toolbar', 'selection.quote', 'selection.copy', 'selection.copied', 'markdown.copyTable']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} must exist in both locales`)
  }
})
