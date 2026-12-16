import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

// Pin the floating scroll control's four states without a browser or agy.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const start = source.indexOf('// #region scroll-hint-state')
const end = source.indexOf('// #endregion scroll-hint-state')
assert.ok(start >= 0 && end > start, 'client.js must expose the scroll hint region')
const helpers = runInNewContext(`${source.slice(start, end)}\n({
  scrollHintState,
  trackScrollSeen,
  keys: Object.fromEntries(SCROLL_HINT_KEYS),
})`)
const { scrollHintState, trackScrollSeen, keys } = helpers

/**
 * One published agent entry.
 * @param {string} id - entry id.
 * @returns {object} transcript entry.
 */
function agent(id) {
  return { id, kind: 'agent', text: '', streaming: false }
}

test('the scroll control prioritizes confirmation, generation, then unseen output', () => {
  assert.equal(scrollHintState({ waiting: true, working: true, unseen: true }), 'waiting')
  assert.equal(scrollHintState({ waiting: false, working: true, unseen: true }), 'generating')
  assert.equal(scrollHintState({ waiting: false, working: false, unseen: true }), 'new')
  assert.equal(scrollHintState({ waiting: false, working: false, unseen: false }), 'bottom')
})

test('the scroll control never promotes a non-boolean or invented flag', () => {
  assert.equal(scrollHintState({ waiting: 'true', working: 'true', unseen: 1 }), 'bottom')
  assert.equal(scrollHintState({}), 'bottom')
})

test('unseen output needs a new agent reply or a finished running turn', () => {
  const base = trackScrollSeen(null, [agent('a1')], false)
  assert.deepEqual({ ...base }, { agentId: 'a1', working: false, unseen: false })
  assert.equal(trackScrollSeen(base, [agent('a1')], false).unseen, false)
  assert.equal(trackScrollSeen(base, [agent('a1'), agent('a2')], false).unseen, true)
  assert.equal(trackScrollSeen(base, [agent('a1')], true).unseen, false, 'an active turn is still generating')

  const running = trackScrollSeen(base, [agent('a1')], true)
  assert.equal(running.working, true)
  assert.equal(trackScrollSeen(running, [agent('a1')], false).unseen, true, 'the turn ending reveals the reply')
})

test('notices and malformed rows never count as a new reply', () => {
  const base = trackScrollSeen(null, [agent('a1')], false)
  const withNotice = [agent('a1'), { id: 'notice-1', kind: 'notice', text: 'disconnected' }]
  assert.equal(trackScrollSeen(base, withNotice, false).unseen, false)
  assert.equal(trackScrollSeen(base, withNotice, true).unseen, false)
  const malformed = trackScrollSeen(null, [null, 'x', { kind: 'agent' }, { id: 7, kind: 'agent' }], false)
  assert.equal(malformed.agentId, '')
  assert.equal(malformed.unseen, false)
})

test('the page derives the hint from live snapshot flags and resets on return', () => {
  assert.match(source, /const \[scrollUnread, setScrollUnread\] = useState\(false\)/)
  assert.match(source, /const next = trackScrollSeen\(scrollSeenRef\.current, transcript, working\)/)
  assert.match(source, /if \(next\.unseen\) setScrollUnread\(true\)/)
  assert.match(source, /waiting: permissionWaiting \|\| elicitationWaiting/)
  assert.match(source, /working: working && !viewing/)
  assert.match(source, /unseen: scrollUnread/)
  assert.match(source, /setShowScrollBottom\(false\)\s+setScrollUnread\(false\)/)
  assert.match(source, /'data-state': scrollHint,/)
  assert.match(source, /title: scrollAction,\s*'aria-label': scrollAction,/)
  assert.match(source, /const scrollAction = .*t\('scroll\.bottom'\).*scrollHintLabel/)
  assert.match(source, /scrollHint === 'bottom' \? null : h\('span', \{/)
})

test('the scroll hint has bilingual labels and theme-token styles', () => {
  for (const key of Object.values(keys)) {
    assert.equal(source.split(`'${key}':`).length - 1, 2, `${key} must exist in both locales`)
  }
  assert.match(source, /\.dsh-agchat-scroll-bottom\[data-state='generating'\] \{ color: var\(--dsw-alias-state-business-primary\); \}/)
  assert.match(source, /\.dsh-agchat-scroll-bottom\[data-state='new'\] \{ color: var\(--dsw-alias-state-success-primary\); \}/)
  assert.match(source, /\.dsh-agchat-scroll-bottom\[data-state='waiting'\] \{ color: var\(--dsw-alias-state-warn-primary\); \}/)
  assert.match(source, /\.dsh-agchat-scroll-bottom:not\(\[data-state='bottom'\]\) \{ width:auto; min-width:32px;/)
  assert.match(source, /\.dsh-agchat-scroll-bottom-label \{ font-size:12px; font-weight:500; line-height:1; white-space:nowrap; \}/)
})

test('the hint logic uses no timer or fabricated state', () => {
  const region = source.slice(start, end)
  assert.doesNotMatch(region, /setTimeout|setInterval|Date\.now|performance\.now/)
})
