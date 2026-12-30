import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Contract checks for the mobile adaptation of the chat page.
 *
 * The client is one classic browser script and the suite runs without a DOM,
 * so these checks pin the scoped CSS and markup decisions plus the pure layout
 * math that make the page usable in a narrow main panel, a standalone Web app
 * and a short software keyboard viewport: real keyboard insets, measured menu
 * room with a sheet fallback, bounded layout, one safe inset per edge, 44 px
 * controls, 16 px form text on touch, local scrolling for wide content and a
 * transcript that only follows output while it was already sticky. The desktop
 * rules and the ACP flow stay put.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const styleMarker = 'const STYLE = `'
const styleStart = SOURCE.indexOf(styleMarker)
const styleEnd = SOURCE.indexOf('\n`', styleStart)
assert.ok(styleStart >= 0 && styleEnd > styleStart, 'client.js must carry one scoped STYLE block')
const sharedUpdateCss = SOURCE.match(/const PLUGIN_UPDATE_STYLE = `([\s\S]*?)\n`/)
assert.ok(sharedUpdateCss, 'the two update surfaces share one stylesheet')
const CSS = SOURCE.slice(styleStart + styleMarker.length, styleEnd).replace('${PLUGIN_UPDATE_STYLE}', sharedUpdateCss[1])

// The layout math is pure and self-contained, delimited so behavior can be
// exercised directly without a browser or a DOM.
const mathStart = SOURCE.indexOf('// #region mobile-layout-math')
const mathEnd = SOURCE.indexOf('// #endregion mobile-layout-math')
assert.ok(mathStart >= 0 && mathEnd > mathStart, 'client.js must expose the mobile-layout math region')
const math = new Function(
  `${SOURCE.slice(mathStart, mathEnd)}; return { keyboardInsetFor, menuRoomFor, menuSheetFor, pickerAnchorFor, sessionPopoverLayoutFor, isStickyFor }`,
)()

/**
 * Slice one `@media` block out of the scoped style sheet.
 * @param {string} start - opening query.
 * @param {string | null} end - query starting the next block, or null for the last block.
 * @returns {string} block text, including its selector.
 */
function mediaBlock(start, end) {
  const from = CSS.indexOf(start)
  const to = end === null ? CSS.length : CSS.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `missing media block ${start}`)
  return CSS.slice(from, to)
}

/**
 * Extract one rule that starts its own line in a style slice.
 * @param {string} block - CSS text.
 * @param {string} selector - exact selector before ` {`.
 * @returns {string} the rule, or an empty string when absent.
 */
function rule(block, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped} \\{`).exec(block)
  if (match === null) return ''
  const from = match.index + match[0].indexOf(selector)
  const to = block.indexOf('}', from)
  return to < 0 ? '' : block.slice(from, to + 1)
}

const coarse = mediaBlock('@media (pointer: coarse) {\n  .dsh-agchat-scroll-bottom', '@media (max-height: 460px) and (pointer: coarse) {')
const narrow = mediaBlock('@media (max-width: 600px) {', '@media (max-height: 560px) {')
const short = mediaBlock('@media (max-height: 560px) {', '@media (max-height: 460px) {')
const shorter = mediaBlock('@media (max-height: 460px) {', null)

test('the injected stylesheet stays balanced and fully scoped', () => {
  let depth = 0
  for (const char of CSS) {
    if (char === '{') depth += 1
    if (char === '}') depth -= 1
    assert.ok(depth >= 0, 'the stylesheet closes a block it never opened')
  }
  assert.equal(depth, 0, 'the stylesheet must close every block')
  for (const line of CSS.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('@')) continue
    const brace = trimmed.indexOf('{')
    if (brace < 0) continue
    const selector = trimmed.slice(0, brace).trim()
    assert.ok(
      selector.includes('.dsh-agchat'),
      `unscoped selector would leak into the Host shell: ${selector}`,
    )
  }
})

test('the injected stylesheet parses as CSS', {
  skip: !existsSync(new URL('../node_modules/esbuild/package.json', import.meta.url)),
}, async () => {
  const { transform } = await import('esbuild')
  const result = await transform(CSS, { loader: 'css' })
  assert.equal(result.warnings.length, 0, 'the scoped stylesheet must parse without warnings')
  assert.ok(result.code.length > 0)
})

test('activity buttons and file summaries bound long titles in mobile and narrow right panes', () => {
  assert.match(rule(CSS, '.dsh-agchat-activity-jump'), /min-width:0; max-width:100%/)
  assert.match(rule(CSS, '.dsh-agchat-activity-jump-label'), /min-width:0; overflow:hidden; text-overflow:ellipsis/)
  assert.match(rule(CSS, '.dsh-agchat-activity-label'), /min-width:0; text-overflow:ellipsis; white-space:nowrap; overflow:hidden/)
  assert.match(rule(CSS, '.dsh-agchat-diff-summary'), /min-width:0; max-width:100%/)
  assert.match(rule(CSS, '.dsh-agchat-diff-summary-list > li'), /max-width:100%/)
  assert.match(rule(CSS, '.dsh-agchat-diff-summary-path'), /min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap/)
  assert.match(rule(CSS, ".dsh-agchat[data-surface='right'] .dsh-agchat-scroll"), /padding:/)
  assert.match(narrow, /\.dsh-agchat-composer/)
})

test('the page is a bounded flex column that cannot widen the Host frame', () => {
  const root = rule(CSS, '.dsh-agchat')
  assert.match(root, /display:flex/)
  assert.match(root, /flex-direction:column/)
  assert.match(root, /flex:1 1 auto/)
  assert.match(root, /min-width:0/)
  assert.match(root, /min-height:0/)
  assert.match(root, /max-width:100%/)
  assert.match(root, /overflow-x:clip/, 'clip keeps overflow local without making a scroll container')
  assert.doesNotMatch(root, /position:fixed/, 'the Host frame owns positioning; the page must stay in flow')

  assert.match(
    CSS,
    /\.dsh-agchat, \.dsh-agchat \*, \.dsh-agchat \*::before, \.dsh-agchat \*::after \{ box-sizing:border-box; \}/,
    'padding and borders must stay inside the scoped boxes',
  )

  const scroll = rule(CSS, '.dsh-agchat-scroll')
  assert.match(scroll, /overflow-x:hidden/)
  assert.match(scroll, /overflow-y:auto/)
  assert.match(scroll, /overscroll-behavior:contain/, 'the transcript scroll stops at its own edges')
  assert.match(scroll, /min-width:0/)

  const toolbar = rule(CSS, '.dsh-agchat-toolbar')
  assert.match(toolbar, /display:flex/)
  assert.match(toolbar, /flex-wrap:nowrap/, 'the composer bar stays on one line')
  assert.match(CSS, /\.dsh-agchat-spacer \{ flex:1 1 auto; min-width:0; \}/)
})

test('wide code, tables and images scroll inside their own box', () => {
  assert.match(rule(CSS, '.dsh-agchat-body pre'), /overflow-x:auto/)
  assert.match(rule(CSS, '.dsh-agchat-body pre'), /overscroll-behavior-x:contain/)
  const table = rule(CSS, '.dsh-agchat-md-table')
  assert.match(table, /max-width:100%/)
  assert.match(table, /overflow-x:auto/)
  assert.match(table, /overscroll-behavior-x:contain/)
  const code = rule(CSS, '.dsh-agchat-md-code')
  assert.match(code, /max-width:100%/)
  assert.match(code, /overflow:hidden/)
  const image = rule(CSS, '.dsh-agchat-images img')
  assert.match(image, /max-width:min\(240px, 100%\)/)
  assert.match(rule(CSS, '.dsh-agchat-row'), /min-width:0/)
  assert.match(rule(CSS, '.dsh-agchat-body'), /min-width:0/)
  assert.match(rule(CSS, '.dsh-agchat-attachment > span'), /text-overflow:ellipsis/)
})

test('every viewport edge uses at most one safe inset', () => {
  const root = rule(CSS, '.dsh-agchat')
  assert.match(root, /--dsh-agchat-safe-left: max\(var\(--dsh-agchat-pad-inline\), env\(safe-area-inset-left, 0px\)\)/)
  assert.match(root, /--dsh-agchat-safe-right: max\(var\(--dsh-agchat-pad-inline\), env\(safe-area-inset-right, 0px\)\)/)
  assert.match(
    root,
    /--dsh-agchat-top-chrome: max\(env\(titlebar-area-y, 0px\) \+ env\(titlebar-area-height, 0px\), env\(safe-area-inset-top, 0px\)\)/,
    'top chrome is the larger of the titlebar strip and the notch, never their sum',
  )
  assert.match(
    CSS,
    /html\[data-platform='darwin'\] \.dsh-agchat \{ --dsh-agchat-top-chrome: max\(var\(--dsh-frame-top-clearance, 0px\), env\(titlebar-area-y, 0px\) \+ env\(titlebar-area-height, 0px\), env\(safe-area-inset-top, 0px\)\); \}/,
  )
  const composer = rule(CSS, '.dsh-agchat-composer')
  assert.match(
    composer,
    /padding:10px var\(--dsh-agchat-safe-right\) max\(4px, env\(safe-area-inset-bottom, 0px\), var\(--dsh-agchat-keyboard-inset, 0px\)\) var\(--dsh-agchat-safe-left\)/,
    'bottom padding is one max() (Host 4px floor), so base, safe area and keyboard never stack',
  )
  // No `+ env(safe-area-inset-*)`: an additive edge would count twice when the
  // Host also opts into edge-to-edge drawing.
  assert.doesNotMatch(CSS, /\+\s*env\(safe-area-inset-(?:top|right|bottom|left)/)
  assert.doesNotMatch(CSS, /env\(safe-area-inset-(?:top|right|bottom|left)[^;{}]*?\+/)
  // The popover is anchored to the card, so it spans the card edge to edge;
  // only the fixed sheet keeps the page's safe-area edges.
  assert.match(rule(CSS, '.dsh-agchat-card'), /position:relative/)
  assert.match(rule(CSS, '.dsh-agchat-menu'), /left:0/)
  assert.match(rule(CSS, '.dsh-agchat-menu'), /right:0/)
  const sheet = rule(CSS, ".dsh-agchat-menu[data-sheet='true']")
  assert.match(sheet, /left:max\(var\(--dsh-agchat-sheet-left, 0px\), env\(safe-area-inset-left, 0px\)\)/)
  assert.match(sheet, /right:max\(var\(--dsh-agchat-sheet-right, 0px\), env\(safe-area-inset-right, 0px\)\)/)
})

test('touch controls are at least 44px and form text is 16px', () => {
  assert.match(rule(coarse, '.dsh-agchat-button'), /min-height:44px/)
  assert.match(rule(coarse, '.dsh-agchat-add'), /position:relative; width:32px; height:32px;/)
  assert.match(rule(coarse, '.dsh-agchat-model'), /position:relative; height:30px; padding:0 5px 0 7px; font-size:12px;/)
  assert.match(rule(coarse, '.dsh-agchat-mode'), /position:relative; height:30px; padding:0 5px 0 6px; font-size:12px;/)
  assert.match(rule(coarse, '.dsh-agchat-chip-title'), /position:relative; min-height:28px; padding:2px 8px;/)
  assert.match(rule(coarse, '.dsh-agchat-status'), /position:relative; height:32px; padding:0 6px;/)
  assert.match(rule(coarse, '.dsh-agchat-iconbtn'), /position:relative; width:32px; height:32px;/)
  assert.match(coarse, /\.dsh-agchat-model::after, \.dsh-agchat-chip-title::after, \.dsh-agchat-status::after \{ content:''; position:absolute; inset:-8px 0; \}/)
  assert.match(coarse, /\.dsh-agchat-mode::after \{ content:''; position:absolute; inset:-8px 0; \}/)
  assert.match(coarse, /\.dsh-agchat-iconbtn::after \{ content:''; position:absolute; inset:-6px -1px; \}/)
  assert.match(coarse, /\.dsh-agchat-add::after \{ content:''; position:absolute; inset:-6px; \}/)
  assert.match(coarse, /\.dsh-agchat-send::after \{ content:''; position:absolute; inset:-8px; \}/)
  assert.match(rule(coarse, '.dsh-agchat-copy'), /position:relative; width:24px; height:24px;/)
  assert.match(coarse, /\.dsh-agchat-copy::after \{ content:''; position:absolute; inset:-10px -4px; \}/)
  assert.match(rule(coarse, '.dsh-agchat-toolbar .dsh-agchat-send-group'), /gap:20px/)
  assert.match(rule(coarse, '.dsh-agchat-usage-refresh'), /min-height:44px/)
  assert.match(rule(coarse, '.dsh-agchat-send'), /position:relative;/)
  const menuIcon = rule(coarse, '.dsh-agchat-menu-icon')
  assert.match(menuIcon, /width:44px/)
  assert.match(menuIcon, /height:44px/)
  assert.match(rule(coarse, '.dsh-agchat-menu-row'), /min-height:44px/)
  assert.match(rule(coarse, '.dsh-agchat-md-copy'), /min-height:44px/)
  assert.match(rule(coarse, '.dsh-agchat-attachment button'), /min-width:44px/)
  assert.match(rule(coarse, '.dsh-agchat-attachment button'), /min-height:44px/)
  assert.match(rule(coarse, '.dsh-agchat-lightbox-zoom button, .dsh-agchat-hit-nav .dsh-agchat-button, .dsh-agchat-session-pin, .dsh-agchat-session-row-more'), /min-height:44px/)
  assert.match(
    rule(CSS, '.dsh-agchat-session-item.dsh-agchat-session-history-item'),
    /justify-content:center/,
    'column history rows center vertically against 44px touch-height action icons',
  )
  assert.match(
    rule(coarse, '.dsh-agchat-input'),
    /font-size: max\(16px, var\(--dsh-content-font-size, 14px\)\)/,
    'iOS only zooms a focused field below 16px, while larger Appearance text sizes still apply',
  )
  const search = rule(coarse, '.dsh-agchat-menu-search')
  assert.match(search, /font-size:16px/, 'iOS only zooms a focused field below 16px')
  assert.match(search, /min-height:44px/, 'the filter is a touch control too')
  // The desktop density stays untouched until a coarse pointer asks for it.
  const input = rule(CSS, '.dsh-agchat-input')
  assert.match(input, /font-size: var\(--dsh-content-font-size, 14px\)/)
  assert.match(input, /line-height: calc\(24px \+ var\(--dsh-content-font-delta, 0px\)\)/)
  assert.match(input, /min-height:36px/)
  assert.match(input, /max-height:336px/)
  assert.match(input, /resize:none/)
  assert.match(input, /border:0/)
  assert.match(rule(CSS, '.dsh-agchat-menu-search'), /font-size:12px/)
  assert.match(rule(CSS, '.dsh-agchat-button'), /padding:5px 10px/)
})

test('narrow panels and short keyboards recompute space instead of hiding the composer', () => {
  assert.match(narrow, /\.dsh-agchat \{ --dsh-agchat-pad-inline:20px; --dsh-agchat-pad-block:12px; \}/)
  assert.match(narrow, /\.dsh-agchat-statusbar-inner \{ gap:6px; \}/)
  assert.match(narrow, /\.dsh-agchat-status \{ flex:none; min-width:32px; height:32px; max-width:min\(96px, 26vw\);/)
  assert.match(narrow, /\.dsh-agchat-status > svg \{ width:15px; height:15px; \}/)
  assert.match(narrow, /\.dsh-agchat-heading \{ flex:0 2 auto; min-width:0; max-width:min\(112px, 28vw\); margin-inline-start:0; \}/)
  assert.match(narrow, /\.dsh-agchat-iconbtn \{ width:32px; height:32px; border-radius:8px; \}/)
  assert.match(narrow, /\.dsh-agchat-chip-title \{ flex:0 1 auto; height:32px; min-height:32px; max-width:min\(168px, 40vw\);/)
  assert.match(narrow, /@media \(max-width: 420px\)/)
  assert.match(narrow, /\.dsh-agchat-toolbar \{ gap:10px; \}/)
  assert.match(narrow, /\.dsh-agchat-toolbar > \.dsh-agchat-spacer \{ display:none; \}/)
  assert.match(narrow, /\.dsh-agchat-toolbar > \.dsh-agchat-add \{ margin-inline-end:auto; \}/)
  assert.match(narrow, /\.dsh-agchat-toolbar > :is\(\.dsh-agchat-send, \.dsh-agchat-send-group\) \{ margin-inline-start:auto; \}/)
  assert.match(narrow, /\.dsh-agchat-config-pickers \{ gap:10px; \}/)
  assert.match(narrow, /\.dsh-agchat-add \{ width:28px; height:28px; \}/)
  assert.match(narrow, /\.dsh-agchat-send \{ width:28px; height:28px; \}/)
  assert.match(narrow, /\.dsh-agchat-queued \{ flex-wrap:wrap; \}/)
  assert.match(narrow, /\.dsh-agchat-queued-main \{ flex:1 1 100%; \}/)
  assert.match(narrow, /\.dsh-agchat-composer-hint \{ display:none; \}/)
  assert.match(narrow, /\.dsh-agchat-history-row \{ flex-wrap:wrap; \}/)
  assert.match(narrow, /\.dsh-agchat-menu \{ max-height:min\(320px, 50dvh, var\(--dsh-agchat-menu-room, 50dvh\)\); \}/)
  assert.match(narrow, /\.dsh-agchat-model \{ height:28px; max-width:min\(160px, 42vw\); padding:0 5px 0 7px; gap:2px; font-size:12px; line-height:16px; \}/, 'the pill compacts and truncates before wrapping; Send keeps its seat')
  assert.match(narrow, /\.dsh-agchat-config-pickers \.dsh-agchat-model\[data-picker='effort'\] \{ flex:0 1 auto; max-width:min\(84px, 26vw\); \}/)
  assert.match(narrow, /\.dsh-agchat-mode \{ height:28px; padding:0 5px 0 6px; gap:2px; font-size:12px; line-height:16px; \}/)
  assert.match(narrow, /\.dsh-agchat-mode-icon svg \{ width:14px; height:14px; \}/)
  assert.match(narrow, /\.dsh-agchat-diag \{ position:fixed; top:calc\(var\(--dsh-agchat-top-chrome\) \+ 8px\); left:8px; right:8px; width:auto;/, 'the runtime panel becomes a narrow sheet')
  assert.match(narrow, /@media \(max-width: 600px\) and \(pointer: coarse\)/)
  assert.match(narrow, /\.dsh-agchat-add::after \{ inset:-8px -6px; \}/)
  assert.match(narrow, /\.dsh-agchat-send::after \{ inset:-8px; \}/)
  assert.match(narrow, /\.dsh-agchat-iconbtn::after \{ inset:-6px -3px; \}/)
  assert.match(narrow, /\.dsh-agchat-model::after \{ inset:-8px 0; \}/)
  assert.match(narrow, /\.dsh-agchat-mode::after \{ inset:-8px 0; \}/)

  assert.match(short, /\.dsh-agchat-input \{ min-height:36px; max-height:120px; \}/)

  assert.match(shorter, /\.dsh-agchat-input \{ min-height:36px; max-height:88px; \}/)
  assert.match(shorter, /\.dsh-agchat-input \{ min-height:36px; max-height:88px; \}/)

  // The base composer is one flex child: the scroll region absorbs the rest.
  const composer = rule(CSS, '.dsh-agchat-composer')
  assert.match(composer, /flex:none/)
  assert.match(composer, /position:relative/)
  assert.match(composer, /display:flex/)
  const composerAt = CSS.indexOf('.dsh-agchat-composer {')
  assert.ok(
    composerAt >= 0 && composerAt < CSS.indexOf('@media (max-width: 600px)', composerAt),
    'the reflow rules must follow the composer shorthand',
  )
})

test('the Host drawer strip becomes page surface instead of a banner', () => {
  // A global panel under the Host's drawer frame receives a 48px top padding
  // for the leading opener. That strip paints the frame background and reads as
  // a separate banner above the chat. The page covers it and indents the
  // statusbar by the same gutter the 28px opener occupies, so the opener reads
  // as the header's leading control. The rule is gated on the Host opener and
  // never touches the right-side pane.
  assert.match(rule(CSS, '.dsh-agchat'), /--dsh-agchat-drawer-gutter:0px/)
  assert.match(
    CSS,
    /body:has\(\[data-sidebar-opener\]\) \[data-sidebar-drawer\] \[data-global-panel\] \.dsh-agchat:not\(\[data-surface='right'\]\) \{ --dsh-agchat-drawer-gutter:40px; margin-top: calc\(-1 \* max\(0px, 48px - var\(--dsh-frame-top-clearance, 0px\)\)\); \}/,
    'the page lifts by exactly the Host global-panel padding and leaves the opener a 40px gutter',
  )
  assert.match(
    rule(CSS, '.dsh-agchat-statusbar'),
    /padding-left:calc\(var\(--dsh-agchat-safe-left\) \+ var\(--dsh-agchat-drawer-gutter\)\)/,
    'the title and chips clear the opener without moving the action row',
  )
})

test('the right-side tab responds to pane dimensions and keeps short-pane overlays inside', () => {
  const pane = ".dsh-agchat[data-surface='right']"
  assert.match(rule(CSS, pane), /container:dsh-agchat-pane \/ size; height:100%; --dsh-agchat-pad-inline:24px/)
  const condensed = mediaBlock('@container dsh-agchat-pane (max-width: 560px)', '@container dsh-agchat-pane (max-width: 300px)')
  assert.match(rule(condensed, `${pane} > :is(.dsh-agchat-header, .dsh-agchat-reading-pane, .dsh-agchat-composer)`), /--dsh-agchat-pad-inline:24px/)
  assert.match(rule(condensed, `${pane} .dsh-agchat-model`), /36cqw/)
  const veryNarrow = mediaBlock('@container dsh-agchat-pane (max-width: 300px)', '@container dsh-agchat-pane (max-height: 460px)')
  assert.match(rule(veryNarrow, `${pane} > :is(.dsh-agchat-header, .dsh-agchat-reading-pane, .dsh-agchat-composer)`), /--dsh-agchat-pad-inline:20px/)
  assert.match(rule(veryNarrow, `${pane} .dsh-agchat-toolbar`), /flex-wrap:wrap/)
  const low = mediaBlock('@container dsh-agchat-pane (max-height: 460px)', null)
  assert.match(low, /max-height:24cqh; overflow:auto/)
  assert.match(low, /\.dsh-agchat-handoff/)
  assert.match(rule(CSS, `${pane} .dsh-agchat-diag`), /position:absolute;.*max-height:min\(560px, 76cqh\)/)
  assert.match(rule(CSS, `${pane} .dsh-agchat-menu[data-sheet='true']`), /position:absolute;.*--dsh-agchat-pane-menu-top.*100cqh/)
  assert.match(rule(CSS, `${pane} .dsh-agchat-lightbox`), /position:absolute/)
  assert.match(SOURCE, /'data-surface': inRightSidebar \? 'right' : undefined/)
})

test('the keyboard inset reserves the full real strip and cleans up', () => {
  // 375x667 portrait with a 300px keyboard.
  assert.equal(math.keyboardInsetFor(667, { scale: 1, offsetTop: 0, height: 367 }), 300)
  // 568x320 landscape with a 160px keyboard: the old H-220/0.6H clamps kept
  // only 120px here and left the send row under the keyboard.
  assert.equal(math.keyboardInsetFor(320, { scale: 1, offsetTop: 0, height: 160 }), 160)
  // A keyboard taller than the remaining page still reserves its real strip.
  assert.equal(math.keyboardInsetFor(400, { scale: 1, offsetTop: 0, height: 150 }), 250)
  // A browser pan already moved the page; only the still-covered part counts.
  assert.equal(math.keyboardInsetFor(844, { scale: 1, offsetTop: 100, height: 544 }), 200)
  // Toolbar movement is not a keyboard.
  assert.equal(math.keyboardInsetFor(844, { scale: 1, offsetTop: 0, height: 800 }), 0)
  // Pinch zoom shrinks the visual viewport without a keyboard.
  assert.equal(math.keyboardInsetFor(844, { scale: 2, offsetTop: 0, height: 300 }), 0)
  assert.equal(math.keyboardInsetFor(844, null), 0)
  assert.equal(math.keyboardInsetFor(0, { scale: 1, offsetTop: 0, height: 300 }), 0)
  assert.equal(math.keyboardInsetFor(844, { scale: 1, offsetTop: 0, height: 0 }), 0, 'a hidden visual viewport is not a keyboard')

  assert.match(SOURCE, /keyboardInsetFor\(layoutHeight, viewport\)/, 'the sync uses the tested helper')
  assert.doesNotMatch(SOURCE, /reservedRoom|layoutHeight \* 0\.6|layoutHeight - 220/, 'no below-real clamp remains')
  assert.match(SOURCE, /window\.visualViewport/, 'only the visual viewport knows the soft keyboard height')
  assert.match(SOURCE, /viewport\.addEventListener\('resize', sync\)/)
  assert.match(SOURCE, /viewport\.addEventListener\('scroll', sync\)/)
  assert.match(SOURCE, /viewport\.removeEventListener\('resize', sync\)/)
  assert.match(SOURCE, /viewport\.removeEventListener\('scroll', sync\)/)
  assert.match(SOURCE, /root\.style\.setProperty\('--dsh-agchat-keyboard-inset'/)
  assert.match(SOURCE, /root\.style\.removeProperty\('--dsh-agchat-keyboard-inset'\)/)
  assert.match(SOURCE, /root\.removeAttribute\('data-keyboard-open'\)/)
  assert.match(SOURCE, /root\.style\.setProperty\('--dsh-agchat-sheet-top'/)
  assert.match(SOURCE, /root\.style\.setProperty\('--dsh-agchat-sheet-height'/)
  assert.match(SOURCE, /root\.style\.removeProperty\('--dsh-agchat-sheet-top'\)/)
  assert.match(SOURCE, /root\.style\.removeProperty\('--dsh-agchat-sheet-height'\)/)
  assert.match(SOURCE, /if \(root === null\) return undefined/)
  assert.match(SOURCE, /if \(viewport === undefined \|\| viewport === null\) return undefined/, 'no visualViewport means no listener at all')
  assert.match(rule(CSS, '.dsh-agchat-composer'), /var\(--dsh-agchat-keyboard-inset, 0px\)/)
})

test('command-menu room is page-relative and falls back to a sheet below 160px', () => {
  assert.equal(math.menuRoomFor(120, 600), 462, 'page top, composer top, 6px gap and 12px margin')
  assert.equal(math.menuRoomFor(0, 400), 382)
  assert.equal(math.menuRoomFor(500, 400), 0, 'a composer above the page cannot have negative room')
  assert.equal(math.menuRoomFor(100.4, 600.6), 482, 'room is rounded for stable CSS pixels')
  assert.equal(math.menuSheetFor(200), false)
  assert.equal(math.menuSheetFor(160), false, '160px is the last anchored height')
  assert.equal(math.menuSheetFor(159), true)
  assert.equal(math.menuSheetFor(0), true)

  const menu = rule(CSS, '.dsh-agchat-menu')
  assert.match(menu, /max-height:min\(340px, 52dvh, var\(--dsh-agchat-menu-room, 52dvh\)\)/)
  const sheet = rule(CSS, ".dsh-agchat-menu[data-sheet='true']")
  assert.match(sheet, /position:fixed/)
  for (const side of ['left', 'right']) {
    assert.ok(sheet.includes(`${side}:max(var(--dsh-agchat-sheet-${side}, 0px), env(safe-area-inset-${side}, 0px))`))
    assert.ok(SOURCE.includes(`setProperty('--dsh-agchat-sheet-${side}'`))
    assert.ok(SOURCE.includes(`removeProperty('--dsh-agchat-sheet-${side}'`))
  }
  assert.ok(SOURCE.includes('viewportWidth - bounds.right'))
  assert.match(sheet, /top:var\(--dsh-agchat-sheet-top, 0px\)/)
  assert.match(sheet, /height:var\(--dsh-agchat-sheet-height, 100dvh\)/)
  assert.match(sheet, /max-height:none/)
  assert.doesNotMatch(sheet, /overflow-y/, 'the sheet itself never scrolls; head and filter stay pinned')
  assert.match(rule(CSS, '.dsh-agchat-menu-head'), /flex:none/)
  assert.match(rule(CSS, '.dsh-agchat-menu-filter'), /flex:none/)
  assert.match(rule(CSS, '.dsh-agchat-menu-body'), /overflow-y:auto/)
  assert.match(rule(CSS, '.dsh-agchat-menu-body'), /min-height:0/)

  assert.match(SOURCE, /const room = menuRoomFor\(bounds\.top, card\.getBoundingClientRect\(\)\.top\)/, 'room is measured to the card top')
  assert.match(SOURCE, /observer\.observe\(card\)/, 'card growth re-measures the room')
  assert.match(SOURCE, /menuElement\.style\.setProperty\('--dsh-agchat-menu-room'/, 'the room is published without a re-render')
  assert.match(SOURCE, /menuElement\.setAttribute\('data-sheet', 'true'\)/)
  assert.match(SOURCE, /menuElement\.removeAttribute\('data-sheet'\)/)
  assert.match(SOURCE, /new ResizeObserver\(measure\)/)
  assert.match(SOURCE, /observer\.observe\(pageElement\)/)
  assert.match(SOURCE, /observer\.observe\(composer\)/)
  assert.match(SOURCE, /viewport\.addEventListener\('resize', measure\)/)
  assert.match(SOURCE, /viewport\.addEventListener\('scroll', measure\)/)
  assert.match(SOURCE, /composerRef/)
  assert.match(SOURCE, /if \(menuRef\.current !== menuElement\) return/, 'a stale menu element is never measured')
})

test('transcript re-pins on real height changes only while already sticky', () => {
  assert.equal(math.isStickyFor(1000, 700, 300), true, 'exact bottom')
  assert.equal(math.isStickyFor(1000, 640, 300), true, 'within the stick threshold')
  assert.equal(math.isStickyFor(1000, 580, 300), true, 'at the threshold')
  assert.equal(math.isStickyFor(1000, 579, 300), false, 'just above the threshold')
  assert.equal(math.isStickyFor(1000, 750, 300), true, 'overscrolled below the live edge')
  assert.equal(math.isStickyFor(Number.NaN, 0, 0), false)

  const revStart = SOURCE.indexOf('const rev = snapshot')
  const revEnd = SOURCE.indexOf('useLayoutEffect', revStart)
  const revEffect = SOURCE.slice(revStart, revEnd)
  assert.match(revEffect, /if \(stickRef\.current\) scheduleRepin\(\)/, 'a revision only follows live output')
  assert.doesNotMatch(revEffect, /scrollTop|scrollHeight/, 'the revision path never forces a position directly')

  assert.match(SOURCE, /new ResizeObserver\(repinOnRegionResize\)/)
  assert.match(SOURCE, /observer\.observe\(region\)/)
  assert.match(SOURCE, /region\.clientHeight === lastRegionHeightRef\.current/, 'content growth alone is not a height change')
  assert.match(SOURCE, /if \(!stickRef\.current\) return/)
  assert.match(SOURCE, /region\.clientHeight === 0/)
  assert.match(SOURCE, /requestAnimationFrame/)
  assert.match(SOURCE, /cancelAnimationFrame/)
  assert.match(SOURCE, /stickRef\.current = isStickyFor\(region\.scrollHeight, region\.scrollTop, region\.clientHeight\)/)
})

test('the keyboard and narrow layouts compact the composer but keep options reachable', () => {
  const keyboard = ".dsh-agchat[data-keyboard-open='true']"
  assert.match(
    CSS,
    new RegExp(`${keyboard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\.dsh-agchat-model \\{ max-width:min\\(180px, 42vw\\); \\}`),
    'the pill tightens instead of leaving the compact bar',
  )
  assert.match(
    CSS,
    new RegExp(`${keyboard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\.dsh-agchat-input \\{ height:44px; min-height:36px; max-height:96px; \\}`),
    'an explicit height can shrink a rows=3 textarea',
  )
  assert.match(
    SOURCE,
    /\.dsh-agchat\[data-keyboard-open='true'\] \.dsh-agchat-header \{ display:none; \}/,
    'a short landscape keyboard yields the header so the send row stays visible',
  )
  assert.match(
    SOURCE,
    /\.dsh-agchat\[data-keyboard-open='true'\] \.dsh-agchat-composer \{ padding-top:2px; gap:2px; \}/,
  )
  assert.match(
    SOURCE,
    /@media \(max-height: 460px\) and \(pointer: coarse\) \{\n  \.dsh-agchat-model \{ max-width:min\(160px, 36vw\); \}/,
    'short coarse pages compact the pill even before the keyboard opens',
  )
  assert.match(SOURCE, /root\.setAttribute\('data-keyboard-open', 'true'\)/)
  // The same native options stay reachable from the "+" menu at every size.
  assert.match(SOURCE, /const optionRows = configOptions\.filter\(option => option\.kind !== 'mode'\)\.map/)
  assert.match(SOURCE, /menuLevel === 'option'/)
  assert.match(SOURCE, /dsh-agchat-add/)
  assert.match(SOURCE, /dsh-agchat-model/)
})

test('the composer textarea has a Message label in both dictionaries', () => {
  assert.match(SOURCE, /'composer\.label': 'Message'/)
  assert.match(SOURCE, /'composer\.label': '消息'/)
  assert.match(SOURCE, /'aria-label': t\('composer\.label'\)/)
  assert.doesNotMatch(SOURCE, /'aria-label': t\('panel'\)/, 'the panel name is not a field label')
})

test('mobile markup keeps the send action visible and the desktop flow intact', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-send'/)
  const send = rule(CSS, '.dsh-agchat-send')
  assert.match(send, /flex:none/, 'Send keeps its seat while the pill truncates')
  assert.match(send, /width:32px/, 'the send circle keeps the Host 32px control')
  assert.match(send, /height:32px/)
  assert.match(send, /background: var\(--dsw-alias-button-info-fill\)/)
  assert.match(SOURCE, /enterKeyHint: working \? 'enter' : 'send'/, 'the touch keyboard offers a line break while drafting')
  assert.match(SOURCE, /h\('div', \{\s*className: 'dsh-agchat',\s*ref: pageRef,/)
  assert.match(SOURCE, /fileRef\.current\.click\(\)/, 'the file picker remains a normal attachment flow')
  assert.match(SOURCE, /postAction\('\/send'/, 'mobile changes never bypass the ACP send route')
  assert.match(SOURCE, /onComposerKeyDown/, 'Enter/Shift+Enter keeps its existing behaviour')
  assert.match(CSS, /\.dsh-agchat-header \{ flex:none; min-width:0; max-width:100%/)
  assert.match(CSS, /\.dsh-agchat-session-popover \{ position:absolute;/)
  assert.match(CSS, /\.dsh-agchat\[data-surface='right'\] \.dsh-agchat-sub \{ max-width:min\(140px, 34cqw\); \}/, 'narrow right pane keeps the current project name visible')
})

test('narrow session popovers keep a definite width under inline-size containment', () => {
  // .dsh-agchat-session-popover declares `container: dsh-agchat-sessions / inline-size`,
  // so width:auto with right:auto collapses its content width to 0px.
  assert.equal(rule(narrow, '.dsh-agchat-session-popover'), '', 'bare popover rule must not leak width:auto to composer or right-pane popovers')
  const headerPopover = rule(narrow, ".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-anchor='header']")
  assert.match(headerPopover, /position:fixed/)
  assert.match(headerPopover, /left:8px/)
  assert.match(headerPopover, /right:8px/)
  assert.match(headerPopover, /width:auto/)
  const composerPopover = rule(narrow, ".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-anchor='composer']")
  assert.match(composerPopover, /position:absolute/)
  assert.match(composerPopover, /bottom:calc\(100% \+ 6px\)/)
  assert.match(composerPopover, /left:0/)
  assert.match(composerPopover, /right:0/)
  assert.match(composerPopover, /width:100%/)
})

test('project selection popover expands to viewport room and only scrolls when exceeding screen', () => {
  assert.deepEqual(
    math.sessionPopoverLayoutFor({ placement: 'down', boundTop: 0, boundBottom: 900, anchorEdge: 48 }),
    { room: 844, shift: 0 },
  )
  assert.deepEqual(
    math.sessionPopoverLayoutFor({ placement: 'up', boundTop: 0, boundBottom: 900, anchorEdge: 824 }),
    { room: 816, shift: 0 },
  )
  assert.deepEqual(
    math.sessionPopoverLayoutFor({ placement: 'down-shift', boundTop: 48, boundBottom: 868, anchorEdge: 488, contentHeight: 260 }),
    { room: 372, shift: 0 },
    'welcome popover stays anchored below the trigger when all projects fit',
  )
  assert.deepEqual(
    math.sessionPopoverLayoutFor({ placement: 'down-shift', boundTop: 48, boundBottom: 868, anchorEdge: 488, contentHeight: 560 }),
    { room: 560, shift: 188 },
    'welcome popover shifts upward before introducing an internal scrollbar',
  )
  assert.deepEqual(
    math.sessionPopoverLayoutFor({ placement: 'down-shift', boundTop: 48, boundBottom: 868, anchorEdge: 488, contentHeight: 1120 }),
    { room: 804, shift: 432 },
    'welcome popover clamps to full usable screen height and scrolls only past screen bounds',
  )
  assert.deepEqual(
    math.sessionPopoverLayoutFor({ placement: 'down-shift', boundTop: 42, boundBottom: 308, anchorEdge: 320, contentHeight: 400 }),
    { room: 250, shift: 270 },
    'welcome popover recovers even when its unshifted edge starts below the scroll bottom',
  )

  const basePopover = rule(CSS, '.dsh-agchat-session-popover')
  assert.match(basePopover, /max-height:var\(--dsh-agchat-session-room,/)
  assert.doesNotMatch(basePopover, /440px/)

  const emptyPopover = rule(CSS, ".dsh-agchat-empty .dsh-agchat-session-popover[data-anchor='composer']")
  assert.match(emptyPopover, /--dsh-agchat-session-shift/)
  assert.match(emptyPopover, /max-height:var\(--dsh-agchat-session-room,/)
  assert.doesNotMatch(emptyPopover, /260px/)

  const narrowHeader = rule(narrow, ".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-anchor='header']")
  const narrowComposer = rule(narrow, ".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-anchor='composer']")
  const narrowEmpty = rule(narrow, ".dsh-agchat:not([data-surface='right']) .dsh-agchat-empty .dsh-agchat-session-popover[data-anchor='composer']")
  assert.match(narrowHeader, /max-height:var\(--dsh-agchat-session-room,/)
  assert.match(narrowComposer, /max-height:var\(--dsh-agchat-session-room,/)
  assert.match(narrowEmpty, /max-height:var\(--dsh-agchat-session-room,/)
  assert.match(narrowEmpty, /--dsh-agchat-session-shift/)

  const rightPopover = rule(CSS, ".dsh-agchat[data-surface='right'] .dsh-agchat-session-popover")
  const rightPreview = rule(CSS, ".dsh-agchat[data-surface='right'] .dsh-agchat-session-popover[data-history-preview='true']")
  const rightEmpty = rule(CSS, ".dsh-agchat[data-surface='right'] .dsh-agchat-empty .dsh-agchat-session-popover[data-anchor='composer']")
  assert.match(rightPopover, /max-height:var\(--dsh-agchat-session-room,/)
  assert.match(rightPreview, /height:var\(--dsh-agchat-session-room,/)
  assert.doesNotMatch(rightPreview, /420px|440px/)
  assert.match(rightEmpty, /max-height:var\(--dsh-agchat-session-room,/)
  assert.match(rightEmpty, /--dsh-agchat-session-shift/)

  const basePreview = rule(CSS, ".dsh-agchat-session-popover[data-history-preview='true']")
  assert.match(basePreview, /height:var\(--dsh-agchat-session-room,/)
  assert.doesNotMatch(basePreview, /420px|440px/)

  const narrowHeaderPreview = rule(narrow, ".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-history-preview='true'][data-anchor='header']")
  const narrowComposerPreview = rule(narrow, ".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-history-preview='true'][data-anchor='composer']")
  assert.match(narrowHeaderPreview, /height:var\(--dsh-agchat-session-room,/)
  assert.match(narrowHeaderPreview, /max-height:var\(--dsh-agchat-session-room,/)
  assert.doesNotMatch(narrowHeaderPreview, /440px/)
  assert.match(narrowComposerPreview, /height:var\(--dsh-agchat-session-room,/)
  assert.match(narrowComposerPreview, /max-height:var\(--dsh-agchat-session-room,/)
  assert.doesNotMatch(narrowComposerPreview, /440px/)

  assert.match(SOURCE, /popoverElement\.style\.setProperty\('--dsh-agchat-session-room'/)
  assert.match(SOURCE, /popoverElement\.style\.setProperty\('--dsh-agchat-session-shift'/)
})

test('model and effort config picker anchors directly above its trigger button inside card bounds', () => {
  assert.deepEqual(
    math.pickerAnchorFor({
      cardRight: 800,
      cardBottom: 720,
      cardWidth: 760,
      triggerTop: 684,
      triggerRight: 640,
      menuWidth: 340,
    }),
    { bottom: 42, right: 160 },
    'popover sits 6px above the trigger and aligns to its right edge',
  )
  assert.deepEqual(
    math.pickerAnchorFor({
      cardRight: 800,
      cardBottom: 720,
      cardWidth: 760,
      triggerTop: 684,
      triggerRight: 820,
      menuWidth: 340,
    }),
    { bottom: 42, right: 0 },
    'popover clamps to the right edge of the card',
  )
  assert.deepEqual(
    math.pickerAnchorFor({
      cardRight: 800,
      cardBottom: 720,
      cardWidth: 760,
      triggerTop: 684,
      triggerRight: 200,
      menuWidth: 340,
    }),
    { bottom: 42, right: 420 },
    'popover clamps to the left edge of the card when trigger is near the left',
  )
  assert.deepEqual(
    math.pickerAnchorFor({
      cardRight: 320,
      cardBottom: 700,
      cardWidth: 300,
      triggerTop: 660,
      triggerRight: 260,
      menuWidth: 300,
    }),
    { bottom: 46, right: 0 },
    'narrow card spans edge to edge above the button',
  )
  assert.deepEqual(
    math.pickerAnchorFor({
      cardRight: NaN,
      cardBottom: 700,
      cardWidth: 300,
      triggerTop: 660,
      triggerRight: 260,
      menuWidth: 300,
    }),
    { bottom: 0, right: 0 },
  )

  const sessionMenuRule = rule(CSS, '.dsh-agchat-menu[data-pane="session"]:not([data-sheet="true"])')
  assert.match(sessionMenuRule, /right:var\(--dsh-agchat-picker-right, 0px\)/)
  assert.match(sessionMenuRule, /bottom:var\(--dsh-agchat-picker-bottom, calc\(100% \+ 6px\)\)/)
  assert.match(SOURCE, /menuElement\.style\.setProperty\('--dsh-agchat-picker-bottom'/)
  assert.match(SOURCE, /menuElement\.style\.setProperty\('--dsh-agchat-picker-right'/)
  assert.match(SOURCE, /\[menu === null, menu\?\.origin\]/)
})

test('UI motion stays scoped and honors prefers-reduced-motion', () => {
  const keyframes = [...CSS.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)].map(match => match[1])
  assert.ok(keyframes.length >= 10, 'motion keyframes must be defined')
  for (const name of keyframes) {
    assert.ok(name.startsWith('dsh-agchat-'), `unscoped keyframe name: ${name}`)
  }
  assert.match(CSS, /\.dsh-agchat-body\[data-streaming="true"\]::after \{ animation: dsh-agchat-caret/)
  assert.match(CSS, /\.dsh-agchat-row \{ animation: dsh-agchat-enter-up/)
  assert.match(CSS, /\.dsh-agchat-menu:not\(\[data-sheet='true'\]\) \{[^}]*animation: dsh-agchat-popover-up/)
  assert.match(CSS, /\.dsh-agchat-menu\[data-sheet='true'\] \{ animation: dsh-agchat-sheet-up/)
  assert.match(CSS, /\.dsh-agchat-add\[data-open="true"\] svg \{ transform: rotate\(45deg\); \}/)
  assert.match(
    CSS,
    /@media \(prefers-reduced-motion: reduce\) \{\n  \.dsh-agchat \*, \.dsh-agchat \*::before, \.dsh-agchat \*::after \{ animation:none !important; transition:none !important; \}\n\}/,
  )
})

test('unified composer session bar expands upward and adapts cleanly on mobile viewports', () => {
  assert.doesNotMatch(
    rule(CSS, '.dsh-agchat-live-sessions'),
    /--dsh-agchat-drawer-gutter/,
    'composer session bar must never carry header drawer-gutter indentation',
  )
  assert.match(CSS, /\.dsh-agchat-live-switcher-menu \{[^}]*bottom:calc\(100% \+ 6px\); top:auto;/)
  assert.match(narrow, /\.dsh-agchat-composer-dock \{ flex-wrap:wrap; row-gap:2px; column-gap:4px; padding-top:0; \}/)
  assert.match(narrow, /\.dsh-agchat-quick-new \{ display:none; \}/)
  assert.match(narrow, /\.dsh-agchat-live-tabs \{ overflow:hidden; \}/)
  assert.match(narrow, /\.dsh-agchat-live-bar-project \{ flex:0 0 auto; max-width:min\(220px, 58%\); padding:0 8px 0 2px; font-size:12px; \}/)
  assert.doesNotMatch(narrow, /\.dsh-agchat-stat-detail-inline \{ display:none; \}/)
  assert.doesNotMatch(narrow, /\[data-composer-stat='usage'\] \.dsh-agchat-stat-label \{ display:none; \}/)
  assert.match(narrow, /\.dsh-agchat-stat-panel \{ max-width:min\(340px, calc\(100vw - 24px\)\); \}/)
  assert.match(narrow, /\.dsh-agchat-live-switcher-trigger \{ height:32px; padding:0 8px; margin-inline-start:auto; font-size:12px; \}/)
  assert.match(CSS, /\.dsh-agchat\[data-keyboard-open='true'\] \.dsh-agchat-live-sessions \{ display:none; \}/)
})
