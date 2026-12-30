import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Contract checks for the plan dock above the composer.
 *
 * The panel keeps exactly one plan in view: the newest agent turn's own plan
 * while it streams, a finished checklist only once every step is done, and
 * never an older turn or a stored history transcript. The row itself is a
 * compact progress line that unfolds into the same literal checklist the
 * transcript already renders. The components are exercised through a tiny
 * element stub, so these checks need no DOM and never start `agy`.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const regionStart = SOURCE.indexOf('// #region plan-dock')
const regionEnd = SOURCE.indexOf('// #endregion plan-dock')
assert.ok(regionStart >= 0 && regionEnd > regionStart, 'client.js must expose the plan-dock region')
const REGION = SOURCE.slice(regionStart, regionEnd)

/**
 * Load the plan region with a minimal element builder.
 * @returns {{planProgressOf: Function, planTotals: Function, dockedPlan: Function, planEntries: Function, PlanList: Function, PlanDock: Function}} region exports.
 */
function createHarness() {
  const h = (type, props, ...children) => ({
    type,
    props: props === null || props === undefined ? {} : props,
    children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
  })
  const scrollRegionAttributes = (className, label) => ({ className, 'aria-label': label })
  return runInNewContext(
    `${REGION}\n({ planProgressOf, planTotals, dockedPlan, planEntries, PlanList, PlanDock })`,
    { h, scrollRegionAttributes },
  )
}

/** Find the first descendant (or self) whose props carry one class name. */
function byClass(node, className) {
  if (node === null || typeof node !== 'object') return null
  if (node.props?.className === className) return node
  for (const child of node.children ?? []) {
    const found = byClass(child, className)
    if (found !== null) return found
  }
  return null
}

const PARTIAL = {
  planId: 'plan-work',
  type: 'items',
  entries: [
    { status: 'completed', content: 'Read the routes' },
    { status: 'pending', content: 'Add the dock' },
  ],
}
const DONE = {
  planId: 'plan-done',
  type: 'items',
  entries: [{ status: 'completed', content: 'Ship the dock' }],
}
const DOCUMENT = {
  planId: 'plan-doc',
  type: 'markdown',
  path: 'docs/plan.md',
  content: '# Raw *plan*\nnever parsed',
}
const translate = (key, params) => (params === undefined ? key : `${key}:${params.step ?? `${params.done}/${params.total}`}`)

test('progress counts only checklists and treats a document as uncountable', () => {
  const { planProgressOf, planTotals } = createHarness()
  // The region runs in its own VM context, so compare plain host objects.
  assert.deepEqual({ ...planProgressOf(PARTIAL) }, { done: 1, total: 2, percent: 50, complete: false })
  assert.deepEqual({ ...planProgressOf(DONE) }, { done: 1, total: 1, percent: 100, complete: true })
  assert.deepEqual({ ...planProgressOf({ type: 'items', entries: [] }) }, { done: 0, total: 0, percent: 0, complete: false })
  assert.deepEqual({ ...planProgressOf(DOCUMENT) }, { done: 0, total: 0, percent: 0, complete: false })
  assert.deepEqual({ ...planProgressOf(null) }, { done: 0, total: 0, percent: 0, complete: false })
  assert.deepEqual(
    { ...planTotals([PARTIAL, DOCUMENT, { type: 'items', entries: [{ status: 'completed' }] }]) },
    { done: 2, total: 3 },
    'the activity summary still counts every checklist across a turn',
  )
})

test('only the newest agent turn docks a plan, preferring the streaming one', () => {
  const { dockedPlan } = createHarness()
  const finished = { id: 'agent-1', kind: 'agent', streaming: false, plans: [DONE] }
  const streaming = { id: 'agent-2', kind: 'agent', streaming: true, plans: [PARTIAL] }
  const newer = { id: 'agent-3', kind: 'agent', streaming: true, plans: [DONE, PARTIAL] }

  assert.equal(dockedPlan([]), null)
  assert.equal(dockedPlan([{ id: 'user-1', kind: 'user', text: 'hi' }]), null)

  const live = dockedPlan([{ id: 'user-1', kind: 'user' }, finished, { id: 'user-2', kind: 'user' }, streaming])
  assert.equal(live.plan, PARTIAL, 'the in-flight turn wins over an older finished plan')
  assert.equal(live.streaming, true)
  assert.equal(live.entryId, 'agent-2')
  assert.equal(live.currentEntry.content, 'Add the dock')
  assert.deepEqual({ ...live.progress }, { done: 1, total: 2, percent: 50, complete: false })

  assert.equal(dockedPlan([newer]).plan, PARTIAL, 'the plan reported last by the turn is the current one')
  const activeStep = { status: 'in_progress', content: 'Verify the dock' }
  const active = { ...streaming, plans: [{ ...PARTIAL, entries: [...PARTIAL.entries, activeStep] }] }
  assert.equal(dockedPlan([active]).currentEntry, activeStep, 'in-progress work beats an earlier pending step')
  assert.equal(dockedPlan([active], { stale: true }), null)
})

test('a stale unfinished plan, an older plan and history never dock', () => {
  const { dockedPlan } = createHarness()
  const finished = { id: 'agent-1', kind: 'agent', streaming: false, plans: [DONE] }
  const stale = { id: 'agent-4', kind: 'agent', streaming: false, plans: [PARTIAL] }
  const document = { id: 'agent-5', kind: 'agent', streaming: false, plans: [DOCUMENT] }

  assert.equal(dockedPlan([finished]).progress.complete, true, 'a completed checklist stays after its turn ends')
  assert.equal(dockedPlan([stale]), null, 'a partially executed plan from a finished turn is stale')
  assert.equal(dockedPlan([document]), null, 'a document left by a finished turn is not live progress')

  const nextTurn = { id: 'agent-6', kind: 'agent', streaming: true, plans: [] }
  assert.equal(
    dockedPlan([finished, { id: 'user-2', kind: 'user', text: 'next' }, nextTurn]),
    null,
    'a new turn without a plan must not resurrect the previous one',
  )

  assert.equal(dockedPlan([{ id: 'agent-7', kind: 'agent', streaming: true, plans: [PARTIAL] }], { history: true }), null)
  assert.equal(dockedPlan([finished], { history: true }), null)
})

test('the transcript list can show the newest plan only and unfold it by default', () => {
  const { PlanList } = createHarness()
  const folded = PlanList({ plans: [PARTIAL, DONE], t: translate })
  assert.equal(folded.children.length, 2)
  assert.equal(folded.children[0].props.open, undefined, 'a transcript plan stays folded by default')
  assert.equal(byClass(folded.children[0], 'dsh-agchat-plan-count').children[0], 'plan.summary:1/2')

  const single = PlanList({ plans: [PARTIAL, DOCUMENT], t: translate, latestOnly: true, initiallyOpen: true })
  assert.equal(single.children.length, 1, 'latestOnly keeps exactly one plan row')
  const [document] = single.children
  assert.equal(document.props['data-type'], 'markdown')
  assert.equal(document.props.open, true)

  const [head, body] = document.children
  assert.equal(head.props.className, 'dsh-agchat-plan-head')
  assert.equal(body.type, 'pre')
  assert.equal(body.props.className, 'dsh-agchat-plan-document')
  assert.equal(body.children[0], DOCUMENT.content, 'the document text stays literal')
})

test('the dock is one compact row with progress that unfolds into the checklist', () => {
  const { PlanDock, planProgressOf } = createHarness()
  const dock = PlanDock({ plan: PARTIAL, progress: planProgressOf(PARTIAL), currentEntry: PARTIAL.entries[1], streaming: true, t: translate })

  assert.equal(dock.type, 'details')
  assert.equal(dock.props.key, 'plan-work', 'a new plan remounts the row collapsed')
  assert.equal(dock.props.className, 'dsh-agchat-plan-dock')
  assert.equal(dock.props['data-plan-dock'], 'true')
  assert.equal(dock.props['data-type'], 'items')
  assert.equal(dock.props['data-streaming'], 'true')
  assert.equal(dock.props['data-complete'], undefined)

  const [row, body] = dock.children
  assert.equal(row.type, 'summary', 'the compact row is the summary of the disclosure')
  assert.equal(row.props.className, 'dsh-agchat-plan-dock-row')
  assert.equal(row.props.title, 'plan.dock.expand')
  assert.equal(byClass(row, 'dsh-agchat-plan-dock-title').children[0], 'plan.dock.current:Add the dock')
  assert.equal(byClass(row, 'dsh-agchat-plan-dock-count'), null, 'the row keeps only percent, like the Host dock')
  assert.equal(byClass(row, 'dsh-agchat-plan-dock-percent').children[0], '50.00%')
  assert.equal(byClass(row, 'dsh-agchat-plan-dock-part').props.style.width, '50%', 'the done segment leads the bar')
  assert.equal(byClass(row, 'dsh-agchat-plan-dock-glow').props.style.width, '50%', 'the flow overlay spans finished and active work')
  assert.equal(byClass(row, 'dsh-agchat-plan-dock-bar').props['aria-hidden'], 'true')
  assert.equal(byClass(row, 'dsh-agchat-sr').children[0], 'plan.dock.progress:1/2', 'screen readers still hear the counts')

  assert.equal(body.type, 'ul', 'the fold holds the same checklist rows as the transcript')
  assert.equal(body.props.className, 'dsh-agchat-plan-list')
  assert.equal(body.children.length, 2)
  assert.equal(body.children[0].props['data-status'], 'completed')
  assert.equal(body.children[1].props['data-status'], 'pending')
})

test('a finished checklist docks complete and a document docks without a counter', () => {
  const { PlanDock, planProgressOf } = createHarness()
  const complete = PlanDock({ plan: DONE, progress: planProgressOf(DONE), streaming: false, t: translate })
  assert.equal(complete.props['data-complete'], 'true')
  assert.equal(complete.props['data-streaming'], undefined)
  assert.equal(byClass(complete, 'dsh-agchat-plan-dock-title').children[0], 'plan.dock.complete')
  assert.equal(byClass(complete, 'dsh-agchat-plan-dock-percent').children[0], '100.00%')
  assert.equal(byClass(complete, 'dsh-agchat-plan-dock-part').props.style.width, '100%', 'a finished checklist fills the done segment')

  const document = PlanDock({ plan: DOCUMENT, progress: planProgressOf(DOCUMENT), streaming: false, t: translate })
  assert.equal(document.props['data-type'], 'markdown')
  assert.equal(byClass(document, 'dsh-agchat-plan-dock-title').children[0], 'plan.markdown')
  assert.equal(byClass(document, 'dsh-agchat-plan-dock-count'), null, 'a document has no step counter')
  assert.equal(byClass(document, 'dsh-agchat-plan-dock-bar'), null, 'a document has no progress bar')
  const body = document.children[1]
  assert.equal(body.type, 'pre')
  assert.equal(body.children[0], DOCUMENT.content)
})

test('the dock is rendered above the composer card and hidden in history', () => {
  const handoff = SOURCE.indexOf('renderHandoffPanel(),')
  const dock = SOURCE.indexOf('renderPlanDock()', handoff)
  const card = SOURCE.indexOf("className: 'dsh-agchat-card',")
  assert.ok(handoff >= 0 && dock > handoff && card > dock, 'the dock sits between the handoff panel and the input card')
  assert.match(SOURCE, /const dockedPlanInfo = useMemo\(\s*\(\) => dockedPlan\(transcript, \{ history: viewing, stale \}\),\s*\[transcript, viewing, stale\],/)
  assert.match(SOURCE, /if \(viewing \|\| dockedPlanInfo === null\) return null/)
  assert.match(SOURCE, /viewing \? null : h\(React\.Fragment, null,[\s\S]*?renderHandoffPanel\(\),\s*renderPlanDock\(\)\)/,
    'the composer column renders the dock only outside history')
  assert.doesNotMatch(REGION, /markdown\(/, 'plan text is never parsed as Markdown')
  assert.doesNotMatch(REGION, /dangerouslySetInnerHTML/)
})

test('the dock styles stay scoped and both dictionaries translate the row', () => {
  for (const className of [
    'dsh-agchat-plan-dock',
    'dsh-agchat-plan-dock-row',
    'dsh-agchat-plan-dock-title',
    'dsh-agchat-plan-dock-percent',
    'dsh-agchat-plan-dock-bar',
    'dsh-agchat-plan-dock-part',
  ]) {
    assert.ok(SOURCE.includes(`.${className}`), `${className} has a style`)
  }
  assert.match(
    SOURCE,
    /\.dsh-agchat-plan-dock\[open\] > \.dsh-agchat-plan-dock-row \.dsh-agchat-plan-chevron \{ transform: rotate\(90deg\); \}/,
    'the row turns its chevron when opened',
  )
  assert.match(SOURCE, /\.dsh-agchat-plan-dock-bar \{ [^}]*height:8px/)
  assert.match(SOURCE, /\.dsh-agchat-plan-dock-bar \{ [^}]*background: var\(--dsw-alias-bg-layer-1\)/)
  assert.match(SOURCE, /\.dsh-agchat-plan-dock-part\[data-part="active"\] \{ background: var\(--dsw-alias-state-business-primary\)/)
  assert.match(SOURCE, /\.dsh-agchat-plan-dock-part\[data-part="done"\] \{ background: var\(--dsw-alias-state-success-primary\)/)
  assert.match(SOURCE, /\.dsh-agchat-plan-dock \{ [^}]*height:36px/, 'the dock matches the Host timeline-dock-bar height')
  assert.match(SOURCE, /\.dsh-agchat-plan-dock \{ [^}]*box-shadow: var\(--dsw-elevation-panel\)/)
  for (const key of ['plan.dock.progress', 'plan.dock.expand', 'plan.dock.hoverProgress', 'plan.dock.hoverComplete']) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} exists in both dictionaries`)
  }
})

test('the dock renders a hover popover listing plan steps and caps long lists cleanly', () => {
  const { PlanDock, planProgressOf } = createHarness()
  const many = {
    planId: 'plan-many',
    type: 'items',
    entries: Array.from({ length: 7 }, (_, i) => ({
      status: i < 5 ? 'completed' : i === 5 ? 'in_progress' : 'pending',
      content: `Step ${i + 1}`,
    })),
  }
  const splitDock = PlanDock({
    plan: many,
    progress: planProgressOf(many),
    currentEntry: many.entries[5],
    streaming: true,
    onOpenTimeline: () => {},
    timelineOpen: false,
    t: translate,
  })
  const popover = byClass(splitDock, 'dsh-agchat-plan-dock-popover')
  assert.ok(popover !== null)
  assert.equal(popover.props['aria-hidden'], 'true')
  const head = byClass(popover, 'dsh-agchat-plan-dock-popover-head')
  assert.equal(head.children[0], 'plan.dock.hoverProgress:5/7')
  const list = byClass(popover, 'dsh-agchat-plan-dock-popover-list')
  assert.equal(list.children.length, 6, 'lists over 6 items cap at 5 entries plus ellipsis')
  assert.equal(list.children[5].props.className, 'dsh-agchat-plan-dock-popover-more')
  const firstMark = byClass(list.children[0], 'dsh-agchat-plan-dock-popover-mark')
  assert.equal(firstMark?.children?.[0]?.type, 'svg', 'popover items reuse SVG status marks instead of raw Unicode glyphs')

  const completeDock = PlanDock({
    plan: DONE,
    progress: planProgressOf(DONE),
    streaming: false,
    onOpenTimeline: () => {},
    timelineOpen: false,
    t: translate,
  })
  const completeHead = byClass(completeDock, 'dsh-agchat-plan-dock-popover-head')
  assert.equal(completeHead.children[0], 'plan.dock.hoverComplete:undefined/1')

  const docDock = PlanDock({
    plan: DOCUMENT,
    progress: planProgressOf(DOCUMENT),
    streaming: false,
    t: translate,
  })
  assert.equal(byClass(docDock, 'dsh-agchat-plan-dock-popover'), null)
  assert.match(SOURCE, /\.dsh-agchat-plan-dock:not\(\[open\]\):hover > \.dsh-agchat-plan-dock-popover/)
  assert.match(SOURCE, /body\[data-ds-dark-theme\] \.dsh-agchat-plan-dock-popover \{ --dsw-elevation-stroke-color: var\(--dsw-alias-border-l3\); \}/)
})
