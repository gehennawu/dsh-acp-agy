import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Contract checks for the transcript's bounded line diff.
 *
 * The client is one classic browser script, so the pure alignment is sliced
 * out of its marked region and exercised directly: identical edge cropping,
 * created files, bounded LCS, context folding over six unchanged lines and
 * the truncated/fallback contract the file chips read their counts from.
 * Markup and CSS checks keep a fold expandable on request without putting the
 * hidden lines into the DOM first.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const regionStart = SOURCE.indexOf('    // #region diff-lines')
const regionEnd = SOURCE.indexOf('    // #endregion diff-lines')
assert.ok(regionStart >= 0 && regionEnd > regionStart, 'client.js must expose the diff-lines region')
const diff = new Function(
  `${SOURCE.slice(regionStart, regionEnd)}
  return { splitDiffLines, cropDiffLines, alignDiffLines, foldDiffRows, computeLineDiff, getToolLineDiff,
    computeIntralineDiff, buildSplitDiffRows,
    MAX_LCS_CELLS, MAX_DIFF_ROWS, DIFF_FOLD_THRESHOLD }`,
)()

const styleMarker = 'const STYLE = `'
const styleStart = SOURCE.indexOf(styleMarker)
const styleEnd = SOURCE.indexOf('\n`', styleStart)
assert.ok(styleStart >= 0 && styleEnd > styleStart, 'client.js must carry one scoped STYLE block')
const CSS = SOURCE.slice(styleStart + styleMarker.length, styleEnd)

/**
 * Row kinds in display order.
 * @param {{rows: Array<object>}} result - computed diff.
 * @returns {string[]} kinds.
 */
function kinds(result) {
  return result.rows.map(row => row.kind)
}

/**
 * One CSS rule that starts its own line.
 * @param {string} selector - exact selector before ` {`.
 * @returns {string} the rule text, or an empty string.
 */
function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped} \\{[^}]*\\}`).exec(CSS)
  return match === null ? '' : match[0]
}

test('identical edges are cropped so only the changed middle reaches the table', () => {
  const cropped = diff.cropDiffLines(['a', 'b', 'c', 'd'], ['a', 'b', 'X', 'd'])
  assert.deepEqual(cropped.prefix, ['a', 'b'])
  assert.deepEqual(cropped.oldMiddle, ['c'])
  assert.deepEqual(cropped.newMiddle, ['X'])
  assert.deepEqual(cropped.suffix, ['d'])

  const result = diff.computeLineDiff('a\nb\nc\nd', 'a\nb\nX\nd')
  assert.deepEqual(kinds(result), ['same', 'same', 'del', 'add', 'same'])
  assert.equal(result.added, 1)
  assert.equal(result.removed, 1)
  assert.equal(result.exact, true)
  assert.deepEqual(result.rows.filter(row => row.kind === 'del').map(row => row.oldLine), [3])
  assert.deepEqual(result.rows.filter(row => row.kind === 'add').map(row => row.newLine), [3])
})

test('a created file is all additions and never invents a deletion', () => {
  const result = diff.computeLineDiff(null, 'one\ntwo\n')
  assert.deepEqual(kinds(result), ['add', 'add'])
  assert.equal(result.added, 2)
  assert.equal(result.removed, 0)
  assert.equal(result.exact, true)
  assert.deepEqual(result.rows.map(row => row.newLine), [1, 2])
  assert.deepEqual(result.rows.map(row => row.oldLine), [null, null])
})

test('line splitting keeps one trailing newline out of the row count', () => {
  assert.deepEqual(diff.splitDiffLines(''), [])
  assert.deepEqual(diff.splitDiffLines('a\n'), ['a'])
  assert.deepEqual(diff.splitDiffLines('a\nb\n'), ['a', 'b'])
  assert.deepEqual(diff.splitDiffLines('\n'), [''])
  assert.deepEqual(diff.splitDiffLines('a\r\nb'), ['a', 'b'])
})

test('the alignment falls back instead of guessing when its budget is exceeded', () => {
  assert.equal(diff.MAX_LCS_CELLS, 40_000)
  assert.equal(diff.MAX_DIFF_ROWS, 400)
  assert.equal(diff.DIFF_FOLD_THRESHOLD, 6)

  const oldMany = Array.from({ length: 201 }, (_, index) => `old ${index}`).join('\n')
  const newMany = Array.from({ length: 201 }, (_, index) => `new ${index}`).join('\n')
  assert.ok(201 * 201 > diff.MAX_LCS_CELLS, 'the fixture must exceed the cell budget')
  assert.equal(diff.computeLineDiff(oldMany, newMany), null)

  const shortOld = 'only one line'
  const longNew = Array.from({ length: 401 }, (_, index) => `new ${index}`).join('\n')
  assert.equal(diff.computeLineDiff(shortOld, longNew), null)
  assert.equal(diff.computeLineDiff(null, longNew), null)

  const unchanging = diff.computeLineDiff(shortOld, 'only one line')
  assert.deepEqual(kinds(unchanging), ['same'])
  assert.equal(unchanging.added, 0)
  assert.equal(unchanging.removed, 0)
  assert.equal(diff.computeLineDiff(null, 42), null)
  assert.deepEqual(diff.alignDiffLines(['a'], []), [{ kind: 'del', text: 'a' }])
  assert.deepEqual(diff.alignDiffLines([], ['b']), [{ kind: 'add', text: 'b' }])
})

test('repeated lines keep exact matches and deletion-first replacements', () => {
  assert.deepEqual(diff.alignDiffLines(['a', 'b', 'a'], ['a', 'c', 'a']), [
    { kind: 'same', text: 'a' },
    { kind: 'del', text: 'b' },
    { kind: 'add', text: 'c' },
    { kind: 'same', text: 'a' },
  ])
  assert.deepEqual(diff.alignDiffLines(['x', 'a', 'y', 'a'], ['a', 'z', 'a']), [
    { kind: 'del', text: 'x' },
    { kind: 'same', text: 'a' },
    { kind: 'del', text: 'y' },
    { kind: 'add', text: 'z' },
    { kind: 'same', text: 'a' },
  ])
})

test('an unchanged run longer than six lines folds to three context lines each side', () => {
  const before = Array.from({ length: 20 }, (_, index) => `l${index + 1}`)
  const after = [...before.slice(0, 10), 'changed', ...before.slice(10)]
  const result = diff.computeLineDiff(before.join('\n'), after.join('\n'))

  assert.deepEqual(kinds(result), [
    'same', 'same', 'same', 'fold', 'same', 'same', 'same',
    'add',
    'same', 'same', 'same', 'fold', 'same', 'same', 'same',
  ])
  assert.equal(result.added, 1)
  assert.equal(result.removed, 0)

  const folds = result.rows.filter(row => row.kind === 'fold')
  assert.equal(folds.length, 2)
  assert.deepEqual(
    folds.map(fold => ({ count: fold.count, oldStart: fold.oldStart, oldEnd: fold.oldEnd, newStart: fold.newStart, newEnd: fold.newEnd })),
    [
      { count: 4, oldStart: 4, oldEnd: 7, newStart: 4, newEnd: 7 },
      { count: 4, oldStart: 14, oldEnd: 17, newStart: 15, newEnd: 18 },
    ],
  )
  assert.deepEqual(folds[0].hidden.map(row => row.text), ['l4', 'l5', 'l6', 'l7'])
  assert.deepEqual(folds[1].hidden.map(row => row.text), ['l14', 'l15', 'l16', 'l17'])
  assert.equal(folds[0].hidden.every(row => row.kind === 'same' && Number.isInteger(row.oldLine) && Number.isInteger(row.newLine)), true,
    'the hidden rows stay exact and numbered so expanding the fold recovers the source')

  const afterInsert = result.rows.find(row => row.kind === 'same' && row.text === 'l12')
  assert.equal(afterInsert.oldLine, 12)
  assert.equal(afterInsert.newLine, 13, 'the inserted line shifts only the new file numbering')
})

test('six unchanged lines stay visible and a change still reads as deletion then addition', () => {
  const result = diff.computeLineDiff('a\nb\nc\nd\ne\nf\nx', 'a\nb\nc\nd\ne\nf\ny')
  assert.deepEqual(kinds(result), ['same', 'same', 'same', 'same', 'same', 'same', 'del', 'add'])
  assert.equal(kinds(result).includes('fold'), false)

  const sameRun = diff.computeLineDiff('a\nb', 'a\nb')
  assert.deepEqual(kinds(sameRun), ['same', 'same'])
  assert.equal(sameRun.added, 0)
  assert.equal(sameRun.removed, 0)

  const identicalLarge = Array.from({ length: 20 }, (_, i) => `same-${i}`).join('\n')
  const sameFolded = diff.computeLineDiff(identicalLarge, identicalLarge)
  assert.equal(sameFolded.added, 0)
  assert.equal(sameFolded.removed, 0)
  assert.equal(sameFolded.rows.filter(row => row.kind === 'fold').length, 1)
})

test('one-sided line filtering keeps heavily rewritten files aligned without exceeding the LCS cap', () => {
  // 210 old lines vs 210 new lines exceeds MAX_LCS_CELLS (40,000), while only
  // 40 lines appear on both sides (40 * 40 = 1,600 <= MAX_LCS_CELLS).
  const oldLines = []
  const newLines = []
  for (let i = 0; i < 40; i += 1) {
    oldLines.push(`shared-${i}`)
    newLines.push(`shared-${i}`)
    for (let k = 0; k < 4; k += 1) {
      oldLines.push(`old-only-${i}-${k}`)
      newLines.push(`new-only-${i}-${k}`)
    }
  }
  oldLines.push('old-tail-1', 'old-tail-2', 'old-tail-3', 'old-tail-4', 'old-tail-5', 'old-tail-6', 'old-tail-7', 'old-tail-8', 'old-tail-9', 'old-tail-10')
  newLines.push('new-tail-1', 'new-tail-2', 'new-tail-3', 'new-tail-4', 'new-tail-5', 'new-tail-6', 'new-tail-7', 'new-tail-8', 'new-tail-9', 'new-tail-10')
  assert.ok(oldLines.length * newLines.length > diff.MAX_LCS_CELLS)

  const aligned = diff.alignDiffLines(oldLines, newLines)
  assert.ok(Array.isArray(aligned), 'one-sided filtering should align exact shared anchors')
  assert.equal(aligned.filter(row => row.kind === 'same').length, 40)
  assert.equal(aligned.filter(row => row.kind === 'del').length, 170)
  assert.equal(aligned.filter(row => row.kind === 'add').length, 170)
  assert.deepEqual(aligned.filter(row => row.kind !== 'add').map(row => row.text), oldLines)
  assert.deepEqual(aligned.filter(row => row.kind !== 'del').map(row => row.text), newLines)

  const computed = diff.computeLineDiff(oldLines.join('\n'), newLines.join('\n'))
  assert.ok(computed !== null)
  assert.equal(computed.added, 170)
  assert.equal(computed.removed, 170)

  // If the common lines themselves still exceed MAX_LCS_CELLS, keep failing closed.
  const manyCommonOld = Array.from({ length: 201 }, (_, i) => `c-${i}`)
  const manyCommonNew = [...manyCommonOld].reverse()
  assert.equal(diff.alignDiffLines(manyCommonOld, manyCommonNew), null)
})

test('a truncated preview keeps usable rows but marks its counts as preview-only', () => {
  const result = diff.getToolLineDiff({ path: 'a.js', oldText: 'a\nb', newText: 'a\nc', truncated: true })
  assert.equal(result.exact, false)
  assert.equal(result.added, 1)
  assert.equal(result.removed, 1)
  assert.deepEqual(kinds(result), ['same', 'del', 'add'])
})

test('the shared helper caches one alignment per diff object and tolerates gaps', () => {
  const reported = { path: 'a.js', oldText: 'a', newText: 'b', truncated: false }
  const first = diff.getToolLineDiff(reported)
  assert.equal(diff.getToolLineDiff(reported), first, 'the same diff object must reuse its alignment')

  const cloned = { ...reported }
  const second = diff.getToolLineDiff(cloned)
  assert.notEqual(second, first, 'a replacement diff object must not read a stale entry')
  assert.deepEqual(kinds(second), ['del', 'add'])

  assert.equal(diff.getToolLineDiff(null), null)
  assert.equal(diff.getToolLineDiff({ path: 'a.js', newText: 42 }), null)
  assert.equal(diff.getToolLineDiff({ path: 'a.js', oldText: 'a', newText: 'a\nb' }).added, 1)
})

test('the card renders the shared stats, the folded rows and the pane fallback', () => {
  const card = SOURCE.slice(SOURCE.indexOf('    function ToolDiff('), SOURCE.indexOf('    function ToolCallList('))
  assert.match(card, /h\(DiffStats, \{ result, t \}\)/)
  assert.match(card, /dsh-agchat-diff-lines/)
  assert.match(card, /scrollRegionAttributes\('dsh-agchat-diff-old'/)
  assert.match(card, /scrollRegionAttributes\('dsh-agchat-diff-new'/)
  assert.match(card, /result === null/)
  assert.match(card, /openFolds\.has\(key\)/)
  assert.match(card, /expanded \? row\.hidden\.map[^\n]*: null/, 'hidden lines stay out of the DOM until requested')
  assert.match(card, /'aria-expanded': expanded/, 'the same control retains focus when toggled')

  const stats = SOURCE.slice(SOURCE.indexOf('    function DiffStats('), SOURCE.indexOf('    function ToolDiff('))
  assert.match(stats, /dsh-agchat-diff-stats/)
  assert.match(stats, /'data-partial'/)
  assert.match(stats, /tools\.diff\.statsAria/)
  assert.match(stats, /tools\.diff\.statsPartial/)
  assert.match(stats, /className: 'dsh-agchat-diff-stat-add'/)
  assert.match(stats, /className: 'dsh-agchat-diff-stat-del'/)
})

test('the split pane and the folded rows are styled with theme diff tokens', () => {
  assert.match(cssRule('.dsh-agchat-tool-diff'), /background: var\(--dsw-alias-markdown-code-block\)/)
  assert.match(cssRule('.dsh-agchat-diff-lines'), /max-height:220px/)
  assert.match(cssRule('.dsh-agchat-diff-line[data-kind="add"]'), /var\(--dsw-alias-code-diff-added\)/)
  assert.match(cssRule('.dsh-agchat-diff-line[data-kind="del"]'), /var\(--dsw-alias-code-diff-deleted\)/)
  assert.match(cssRule('.dsh-agchat-diff-stat-add'), /var\(--dsw-alias-state-success-primary\)/)
  assert.match(cssRule('.dsh-agchat-diff-stat-del'), /var\(--dsw-alias-state-error-primary\)/)
  assert.match(cssRule('.dsh-agchat-diff-fold'), /cursor:pointer/)
  assert.match(CSS, /\.dsh-agchat-diff-fold \{ min-height:44px; padding:10px 0; \}/, 'a fold is a touch control')
})

test('every new locale key exists in both dictionaries', () => {
  for (const key of [
    'tools.diff.changes', 'tools.diff.statsAria', 'tools.diff.statsPartial',
    'tools.diff.fold', 'tools.diff.foldOne', 'tools.diff.foldShow', 'tools.diff.foldHide',
  ]) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} must exist in EN and ZH`)
  }
})

test('the card renders without a DOM for new files, folds and the pane fallback', () => {
  const scrollStart = SOURCE.indexOf('    function needsScrollRegion(')
  const scrollEnd = SOURCE.indexOf('    function planTotals(')
  const cardStart = SOURCE.indexOf('    function DiffStats(')
  const cardEnd = SOURCE.indexOf('    function ToolCallList(')
  assert.ok(scrollStart >= 0 && scrollEnd > scrollStart)
  assert.ok(cardStart >= 0 && cardEnd > cardStart)
  const components = new Function(`
    const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
    const React = { Fragment: 'fragment' }
    const useState = (init) => [typeof init === 'function' ? init() : init, () => {}]
    ${SOURCE.slice(scrollStart, scrollEnd)}
    ${SOURCE.slice(regionStart, regionEnd)}
    ${SOURCE.slice(cardStart, cardEnd)}
    return { ToolDiff, DiffStats }
  `)()
  const t = key => key

  /** Class names in a rendered tree. */
  const classesOf = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) classesOf(child, out)
      return out
    }
    if (node === null || typeof node !== 'object') return out
    if (typeof node.props?.className === 'string') out.push(node.props.className)
    for (const child of node.children ?? []) classesOf(child, out)
    return out
  }

  const created = classesOf(components.ToolDiff({
    diff: { path: 'new.js', oldText: null, newText: 'one\ntwo' }, t,
  }))
  assert.ok(created.includes('dsh-agchat-diff-lines'), 'a created file renders aligned rows')
  assert.equal(created.includes('dsh-agchat-diff-fold'), false)

  const before = Array.from({ length: 20 }, (_, index) => `l${index + 1}`)
  const after = [...before.slice(0, 10), 'changed', ...before.slice(10)]
  const folded = classesOf(components.ToolDiff({ diff: { path: 'a.js', oldText: before.join('\n'), newText: after.join('\n') }, t }))
  assert.ok(folded.includes('dsh-agchat-diff-fold'), 'a long unchanged run renders a fold')
  assert.ok(folded.includes('dsh-agchat-diff-line'))

  const oldMany = Array.from({ length: 201 }, (_, index) => `old ${index}`).join('\n')
  const newMany = Array.from({ length: 201 }, (_, index) => `new ${index}`).join('\n')
  const fallback = classesOf(components.ToolDiff({ diff: { path: 'big.js', oldText: oldMany, newText: newMany }, t }))
  assert.ok(fallback.includes('dsh-agchat-diff-old'))
  assert.ok(fallback.includes('dsh-agchat-diff-new'))
  assert.equal(fallback.includes('dsh-agchat-diff-lines'), false)

  assert.equal(components.DiffStats({ result: null, t }), null)
  assert.equal(components.DiffStats({ result: { added: 0, removed: 0, exact: true }, t }), null)
  const stats = components.DiffStats({ result: { added: 2, removed: 1, exact: false }, t })
  assert.equal(stats.props.className, 'dsh-agchat-diff-stats')
  assert.equal(stats.props['data-partial'], 'true')
})

test('completed-turn diff summary renders a structured edited-files card below the answer with aggregate stats and jump rows', () => {
  const card = SOURCE.slice(SOURCE.indexOf('    function EditedFilesCard('), SOURCE.indexOf('    function TurnSubagentCard('))
  assert.match(card, /className: 'dsh-agchat-diff-summary'/)
  assert.match(card, /className: 'dsh-agchat-diff-summary-head'/)
  assert.match(card, /h\(CodeFileIcon, \{ size: 16 \}\)/)
  assert.match(card, /h\(DiffStats, \{ result: aggregateStats, t \}\)/)
  assert.match(card, /className: 'dsh-agchat-diff-summary-row'/)
  assert.match(card, /onClick: \(\) => onActivityJump\('diff', target\)/)
  const entry = SOURCE.slice(SOURCE.indexOf('    function TranscriptEntry('), SOURCE.indexOf('    function ChatPage('))
  const answerAt = entry.indexOf('h(AssistantText,')
  const editedAt = entry.indexOf('h(EditedFilesCard,')
  const footerAt = entry.lastIndexOf("className: 'dsh-agchat-copy-row'")
  assert.ok(answerAt >= 0 && editedAt > answerAt && footerAt > editedAt,
    'EditedFilesCard sits after the assistant answer and directly above the reply footer row')
  const usageAt = entry.indexOf("className: 'dsh-agchat-turn-usage'", footerAt)
  const durationAt = entry.indexOf("className: 'dsh-agchat-turn-duration'", footerAt)
  assert.ok(usageAt > footerAt && durationAt > usageAt,
    'reply duration sits directly after token usage in the reply footer row')
  assert.match(SOURCE, /h\(PlanList, \{ plans, t, initiallyOpen: plans\.length === 1, streaming, now: streaming \? Date\.now\(\) : undefined \}\)/)
  assert.match(entry, /h\(TurnSubagentCard,/)
  for (const key of ['tools.diff.edited', 'tools.diff.editedOne', 'stats.turnUsage', 'stats.turnDuration', 'subagents.dock.label']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} must exist in both locales`)
  }
})

test('computeIntralineDiff and buildSplitDiffRows pair replacements and highlight changed substrings', () => {
  const intra = diff.computeIntralineDiff('const count = 1;', 'const count = 42;')
  assert.ok(intra !== null)
  assert.equal(intra.oldParts.map(p => p.text).join(''), 'const count = 1;')
  assert.equal(intra.newParts.map(p => p.text).join(''), 'const count = 42;')
  assert.deepEqual(intra.oldParts.filter(p => p.changed).map(p => p.text), ['1'])
  assert.deepEqual(intra.newParts.filter(p => p.changed).map(p => p.text), ['42'])
  assert.equal(diff.computeIntralineDiff('a'.repeat(500), 'b'.repeat(500)), null, 'long lines stay bounded')

  const computed = diff.computeLineDiff('keep\nconst a = 1\nend', 'keep\nconst a = 2\nextra\nend')
  const paired = diff.buildSplitDiffRows(computed.rows)
  assert.equal(paired.splitRows.length, 4)
  assert.equal(paired.splitRows[1].left.kind, 'del')
  assert.equal(paired.splitRows[1].right.kind, 'add')
  assert.equal(paired.splitRows[2].left, null)
  assert.equal(paired.splitRows[2].right.kind, 'add')
  assert.ok(paired.intraline.has(paired.splitRows[1].left))
  assert.ok(paired.intraline.has(paired.splitRows[1].right))
})

test('ToolDiff renders line numbers, split toggle, copy action, and inline line annotation controls', () => {
  const scrollStart = SOURCE.indexOf('    function needsScrollRegion(')
  const scrollEnd = SOURCE.indexOf('    function planTotals(')
  const cardStart = SOURCE.indexOf('    function DiffStats(')
  const cardEnd = SOURCE.indexOf('    function ToolCallList(')
  const states = []
  let idx = 0
  const components = new Function('states', 'getIdx', 'incIdx', `
    const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) })
    const React = { Fragment: 'fragment' }
    const useState = (init) => {
      const slot = getIdx()
      incIdx()
      if (!(slot in states)) states[slot] = typeof init === 'function' ? init() : init
      return [states[slot], (next) => { states[slot] = typeof next === 'function' ? next(states[slot]) : next }]
    }
    ${SOURCE.slice(scrollStart, scrollEnd)}
    ${SOURCE.slice(regionStart, regionEnd)}
    ${SOURCE.slice(cardStart, cardEnd)}
    return { ToolDiff }
  `)(states, () => idx, () => { idx += 1 })
  const findAll = (node, pred, out = []) => {
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
    if (node === null || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const c of node.children ?? []) findAll(c, pred, out)
    return out
  }
  const renderDiff = (props) => { idx = 0; return components.ToolDiff(props) }
  const annotations = []
  const props = {
    diff: { path: 'src/app.js', oldText: 'const x = 1\nconst y = 2', newText: 'const x = 2\nconst y = 2' },
    t: key => key,
    onAnnotate: note => annotations.push(note),
  }

  const unified = renderDiff(props)
  assert.ok(findAll(unified, n => n.props.className === 'dsh-agchat-diff-ln').length >= 4)
  assert.ok(findAll(unified, n => n.props.className === 'dsh-agchat-diff-intra').length >= 2)
  const toolBtns = findAll(unified, n => n.props.className === 'dsh-agchat-diff-toolbtn')
  assert.equal(toolBtns.length, 2, 'Split/Unified toggle and Copy diff buttons')

  // Toggle into split mode.
  toolBtns[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
  const split = renderDiff(props)
  assert.ok(findAll(split, n => typeof n.props.className === 'string' && n.props.className.includes('dsh-agchat-diff-split')).length >= 1)

  // Click an annotate line button, enter a comment, and submit.
  const annBtns = findAll(unified, n => n.props.className === 'dsh-agchat-diff-ann-btn')
  assert.ok(annBtns.length > 0)
  annBtns[1].props.onClick({ shiftKey: false })
  const withEditor = renderDiff(props)
  const input = findAll(withEditor, n => n.props.className === 'dsh-agchat-diff-ann-input')[0]
  assert.ok(input)
  input.props.onChange({ target: { value: 'Rename variable x' } })
  const readyEditor = renderDiff(props)
  const submitBtn = findAll(readyEditor, n => n.props['data-variant'] === 'primary')[0]
  submitBtn.props.onClick()
  assert.equal(annotations.length, 1)
  assert.equal(annotations[0].path, 'src/app.js')
  assert.equal(annotations[0].comment, 'Rename variable x')
})
