import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Offline unit and contract tests for bidirectional drag-to-resize chat column
 * width in the main desktop panel.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const styleMarker = 'const STYLE = `'
const styleStart = SOURCE.indexOf(styleMarker)
const styleEnd = SOURCE.indexOf('\n`', styleStart)
assert.ok(styleStart >= 0 && styleEnd > styleStart, 'client.js must carry one scoped STYLE block')
const CSS = SOURCE.slice(styleStart + styleMarker.length, styleEnd)

const regionStart = SOURCE.indexOf('// #region chat-width-resize')
const regionEnd = SOURCE.indexOf('// #endregion chat-width-resize')
assert.ok(regionStart >= 0 && regionEnd > regionStart, 'client.js must expose the chat-width-resize region')
const resize = new Function(
  `${SOURCE.slice(regionStart, regionEnd)}; return {
    CHAT_WIDTH_STORAGE_KEY,
    CHAT_WIDTH_DEFAULT,
    CHAT_WIDTH_MIN,
    CHAT_WIDTH_STORAGE_MAX,
    CHAT_WIDTH_EDGE_GUTTER,
    CHAT_WIDTH_STEP,
    chatWidthBoundsFor,
    clampChatWidth,
    effectiveChatWidthFor,
    dragChatWidthFor,
    stepChatWidthFor,
    needsTurnGutterFor,
    readPersistedChatWidth,
    writePersistedChatWidth,
  }`,
)()

function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped} \\{[^}]*\\}`).exec(CSS)
  assert.ok(match !== null, `missing CSS rule ${selector}`)
  return match[0]
}

test('chatWidthBoundsFor computes min/max and hides resizing on narrow panes', () => {
  assert.deepEqual(resize.chatWidthBoundsFor(0), { min: 480, max: 760, resizable: false })
  assert.deepEqual(resize.chatWidthBoundsFor(Number.NaN), { min: 480, max: 760, resizable: false })
  assert.deepEqual(resize.chatWidthBoundsFor(540), { min: 480, max: 492, resizable: false })
  assert.deepEqual(resize.chatWidthBoundsFor(1200), { min: 480, max: 1152, resizable: true })
  assert.deepEqual(resize.chatWidthBoundsFor(3200), { min: 480, max: 2400, resizable: true })
})

test('dragChatWidthFor resizes symmetrically from both left and right edges with clamping', () => {
  // Dragging right edge outward (+50px) widens centered column by 100px so edge tracks pointer 1:1.
  assert.equal(
    resize.dragChatWidthFor({ side: 'right', startX: 980, currentX: 1030, startWidth: 760, containerWidth: 1200 }),
    860,
  )
  // Dragging right edge inward (-60px) narrows column by 120px.
  assert.equal(
    resize.dragChatWidthFor({ side: 'right', startX: 980, currentX: 920, startWidth: 760, containerWidth: 1200 }),
    640,
  )
  // Dragging left edge outward (-50px) widens column by 100px.
  assert.equal(
    resize.dragChatWidthFor({ side: 'left', startX: 220, currentX: 170, startWidth: 760, containerWidth: 1200 }),
    860,
  )
  // Dragging left edge inward (+60px) narrows column by 120px.
  assert.equal(
    resize.dragChatWidthFor({ side: 'left', startX: 220, currentX: 280, startWidth: 760, containerWidth: 1200 }),
    640,
  )
  // Clamps to min and container max.
  assert.equal(
    resize.dragChatWidthFor({ side: 'right', startX: 980, currentX: 200, startWidth: 760, containerWidth: 1200 }),
    480,
  )
  assert.equal(
    resize.dragChatWidthFor({ side: 'left', startX: 220, currentX: -400, startWidth: 760, containerWidth: 1200 }),
    1152,
  )
})

test('stepChatWidthFor supports directional arrow keys, shift step, bounds and reset', () => {
  assert.deepEqual(
    resize.stepChatWidthFor({ side: 'right', key: 'ArrowRight', shiftKey: false, currentWidth: 760, containerWidth: 1200 }),
    { action: 'set', width: 784 },
  )
  assert.deepEqual(
    resize.stepChatWidthFor({ side: 'right', key: 'ArrowLeft', shiftKey: true, currentWidth: 760, containerWidth: 1200 }),
    { action: 'set', width: 712 },
  )
  assert.deepEqual(
    resize.stepChatWidthFor({ side: 'left', key: 'ArrowLeft', shiftKey: false, currentWidth: 760, containerWidth: 1200 }),
    { action: 'set', width: 784 },
  )
  assert.deepEqual(
    resize.stepChatWidthFor({ side: 'left', key: 'ArrowRight', shiftKey: true, currentWidth: 760, containerWidth: 1200 }),
    { action: 'set', width: 712 },
  )
  assert.deepEqual(
    resize.stepChatWidthFor({ side: 'right', key: 'Home', currentWidth: 900, containerWidth: 1200 }),
    { action: 'set', width: 480 },
  )
  assert.deepEqual(
    resize.stepChatWidthFor({ side: 'left', key: 'End', currentWidth: 760, containerWidth: 1200 }),
    { action: 'set', width: 1152 },
  )
  for (const key of ['Enter', '0', 'Backspace']) {
    assert.deepEqual(
      resize.stepChatWidthFor({ side: 'right', key, currentWidth: 900, containerWidth: 1200 }),
      { action: 'reset' },
    )
  }
  assert.equal(
    resize.stepChatWidthFor({ side: 'right', key: 'Tab', currentWidth: 760, containerWidth: 1200 }),
    null,
  )
})

test('effectiveChatWidthFor and needsTurnGutterFor adapt to container resizing', () => {
  assert.equal(resize.effectiveChatWidthFor(null, 1200), 760)
  assert.equal(resize.effectiveChatWidthFor(null, 1200, 800), 800)
  // Saved ultrawide width clamps to current smaller pane without dead-zone lag.
  assert.equal(resize.effectiveChatWidthFor(1400, 1000), 952)

  assert.equal(resize.needsTurnGutterFor(800, 760), false, 'sub-880px already uses the narrow container rule')
  assert.equal(resize.needsTurnGutterFor(1200, 760), false, 'default width leaves 220px per side for the turn rail')
  assert.equal(resize.needsTurnGutterFor(1200, 1080), false, '60px per side still clears the turn rail')
  assert.equal(resize.needsTurnGutterFor(1200, 1120), true, '40px margin activates extra left padding for the turn rail')
})

test('readPersistedChatWidth and writePersistedChatWidth validate and handle storage failures', () => {
  const map = new Map()
  const storage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  }

  assert.equal(resize.readPersistedChatWidth(null), null)
  assert.equal(resize.readPersistedChatWidth(storage), null)

  resize.writePersistedChatWidth(storage, 980.4)
  assert.equal(map.get(resize.CHAT_WIDTH_STORAGE_KEY), '980')
  assert.equal(resize.readPersistedChatWidth(storage), 980)

  // Reset clears the stored preference.
  resize.writePersistedChatWidth(storage, null)
  assert.equal(map.has(resize.CHAT_WIDTH_STORAGE_KEY), false)
  assert.equal(resize.readPersistedChatWidth(storage), null)

  // Corrupt or out-of-range values are ignored.
  for (const bad of ['', 'abc', '200', '9999', 'NaN']) {
    map.set(resize.CHAT_WIDTH_STORAGE_KEY, bad)
    assert.equal(resize.readPersistedChatWidth(storage), null)
  }

  // Throwing storage stays silent.
  const broken = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota') },
    removeItem: () => { throw new Error('blocked') },
  }
  assert.equal(resize.readPersistedChatWidth(broken), null)
  assert.doesNotThrow(() => resize.writePersistedChatWidth(broken, 900))
  assert.doesNotThrow(() => resize.writePersistedChatWidth(broken, null))
})

test('CSS and markup wire bidirectional handles without breaking right sidebar or mobile rules', () => {
  assert.match(cssRule('.dsh-agchat-body'), /max-width:min\(var\(--dsh-chat-content-width, 760px\), 100%\)/)
  assert.match(cssRule('.dsh-agchat-qcard'), /max-width:min\(var\(--dsh-chat-content-width, 760px\), 100%\)/)
  assert.match(cssRule('.dsh-agchat-main'), /position:relative/)
  assert.match(cssRule('.dsh-agchat-main[data-resizing]'), /cursor:col-resize; user-select:none/)
  assert.match(cssRule('.dsh-agchat-width-handle'), /cursor:col-resize; touch-action:none/)
  assert.match(cssRule(".dsh-agchat-width-handle[data-side='left']"), /left:max\(2px,/)
  assert.match(cssRule(".dsh-agchat-width-handle[data-side='right']"), /right:max\(10px,/)
  assert.match(CSS, /@media \(pointer: coarse\), \(max-width: 600px\) \{ \.dsh-agchat-width-handle, \.dsh-agchat-width-badge \{ display:none; \} \}/)
  assert.match(
    CSS,
    /\.dsh-agchat:not\(\[data-surface='right'\]\) \.dsh-agchat-reading-pane\[data-turns='true'\]\[data-turn-gutter='true'\] \.dsh-agchat-scroll \{ padding-left:calc\(var\(--dsh-agchat-safe-left\) \+ 40px\); \}/,
  )

  assert.match(SOURCE, /'layout\.resizeWidth': 'Resize chat width'/)
  assert.match(SOURCE, /'layout\.resizeWidth': '调整对话窗口宽度'/)
  assert.match(SOURCE, /'layout\.resizeWidthHint': 'Drag to resize chat width · Double-click to reset'/)
  assert.match(SOURCE, /'layout\.resizeWidthHint': '拖动调整对话窗口宽度 · 双击恢复默认'/)
  assert.match(SOURCE, /role: 'separator'/)
  assert.match(SOURCE, /'aria-orientation': 'vertical'/)
  assert.match(SOURCE, /renderHandle\('left'\)/)
  assert.match(SOURCE, /renderHandle\('right'\)/)
  assert.match(SOURCE, /if \(inRightSidebar \|\| !chatWidthBounds\.resizable\) return null/)
})

test('history list, history preview and continuing recent sessions keep the configured chat width', () => {
  assert.match(cssRule('.dsh-agchat-local-history'), /width:100%/)
  assert.doesNotMatch(cssRule('.dsh-agchat-local-history'), /820px/)

  const previewRule = cssRule(".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-history-preview='true']")
  assert.match(previewRule, /width:100%/)
  assert.match(previewRule, /height:calc\(100dvh - var\(--dsh-agchat-top-chrome\) - 80px\)/)
  assert.match(previewRule, /max-height:calc\(100dvh - var\(--dsh-agchat-top-chrome\) - 80px\)/)

  const composerPreviewRule = cssRule(".dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-history-preview='true'][data-anchor='composer']")
  assert.match(composerPreviewRule, /height:calc\(100dvh - var\(--dsh-agchat-top-chrome\) - 160px\)/)

  assert.match(SOURCE, /const mainWidthStyle = useMemo\(/)
  assert.match(SOURCE, /style: mainWidthStyle/)
  assert.match(SOURCE, /const continuingRecentRef = useRef\(false\)/)
  assert.match(SOURCE, /continuingRecentRef\.current && result\.value\?\.viewingHistory != null/)
  assert.match(SOURCE, /continuingRecentRef\.current = true\s*\n\s*advanceStateEpoch\(\)\s*\n\s*const opened = await postAction\('\/history\/open'/)
})
