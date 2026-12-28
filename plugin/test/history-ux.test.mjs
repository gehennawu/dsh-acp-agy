import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Contract checks for the saved-history reading experience.
 *
 * The browser half is one classic script, so these checks pin the source
 * decisions that make the feature honest and testable without a DOM: excerpts
 * come from the Host's bounded hit window (never a second scan), the list is
 * grouped and locally pinned, and a search-opened preview lands on its first
 * hit while keeping the list's term and offset for the way back.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const STORE = readFileSync(new URL('../host/history-store.js', import.meta.url), 'utf8')

const styleMarker = 'const STYLE = `'
const styleStart = SOURCE.indexOf(styleMarker)
const styleEnd = SOURCE.indexOf('\n`', styleStart)
assert.ok(styleStart >= 0 && styleEnd > styleStart, 'client.js must carry one scoped STYLE block')
const CSS = SOURCE.slice(styleStart + styleMarker.length, styleEnd)

test('history grouping and search use real local dates and literal, Unicode-safe offsets', () => {
  const helpers = SOURCE.slice(SOURCE.indexOf('function historySearchPattern('), SOURCE.indexOf('function resolveHistoryStorage('))
  const { group, pattern } = new Function(`${helpers}; return { group: groupHistoryConversations, pattern: historySearchPattern }`)()
  const at = days => new Date(2026, 0, 2 - days, 12)
  const rows = [0, 1, 2, 5, 8].map(days => ({ id: String(days), updatedAt: at(days).toISOString() }))
  const grouped = group(rows, new Set(['2']), at(0).getTime())
  assert.deepEqual(grouped.map(({ key, rows }) => [key, ...rows.map(row => row.id)]), [
    ['pinned', '2'], ['today', '0'], ['yesterday', '1'], ['week', '5'], ['earlier', '8'],
  ])
  assert.equal(pattern(' [a].* ').exec('İ🙂 [A].*').index, 4)
  assert.equal(pattern(' '), null)
  assert.equal(pattern('a'.repeat(201)), null)
})

test('search excerpts are built from the located hit, never a second scan', () => {
  const start = STORE.indexOf('function searchMatch(')
  const end = STORE.indexOf('\n}', start)
  assert.ok(start >= 0 && end > start, 'the store carries one excerpt builder')
  const builder = STORE.slice(start, end)
  assert.match(builder, /function searchMatch\(message, at, needleLength\)/, 'the matched message and offset are passed in')
  assert.doesNotMatch(builder, /record\.messages|record\)/, 'the builder never walks the stored messages again')
  assert.match(STORE, /match = searchMatch\(message, at, needle\.length\)/, 'the search loop reuses the index it already found')
  assert.match(STORE, /lastMessage: lastMessageText\(record\)/, 'every listing row carries its last message excerpt')
})

test('history rows highlight the matched excerpt and group by local date', () => {
  assert.match(SOURCE, /function historyHighlighted\(text, query\)/)
  assert.match(SOURCE, /historyHighlighted\(plainHistoryExcerpt\(excerpt\), historyQuery\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-history-hit'/)
  assert.match(CSS, /\.dsh-agchat ::highlight\(dsh-agchat-history-hit\) \{ background-color:var\(--dsw-alias-state-warn-tertiary\)/)
  assert.match(SOURCE, /function historySearchPattern\(query\)/)
  assert.match(SOURCE, /new RegExp\(escaped, 'giu'\)/, 'a Unicode RegExp reports indexes in the original string')
  assert.match(SOURCE, /function groupHistoryConversations\(conversations, pinnedIds, now = Date\.now\(\)\)/)
  assert.match(SOURCE, /HISTORY_GROUP_ORDER = Object\.freeze\(\['today', 'yesterday', 'week', 'earlier'\]\)/)
  assert.match(SOURCE, /groupHistoryConversations\(entries, pinnedIds, historyNow\)/, 'the unified session dropdown groups by local date')
  assert.match(SOURCE, /t\(`history\.group\.\$\{group\.key\}`\)/)
})

test('saved rows show the last message, activity and a local pin control in the session dropdown', () => {
  assert.match(SOURCE, /const excerpt = entry\.match === null \|\| entry\.match === undefined \? entry\.lastMessage : entry\.match\.snippet/)
  assert.match(SOURCE, /historyActivityKind\(entry, activeNativeId, historyNow\)/)
  assert.match(SOURCE, /HISTORY_PIN_STORAGE_KEY = 'dsh-acp-agy-history-pins'/)
  assert.match(SOURCE, /writeHistoryPins\(historyPinStore, next\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-session-pin'/, 'the project list can pin without leaving the connection')
  assert.match(SOURCE, /toggleHistoryPin\(projectPath \?\? '', entry\.id\)/)
  assert.match(SOURCE, /const entries = sessionMenu\.conversations/, 'the live conversation stays listed with a marker')
  assert.match(SOURCE, /'data-active': activity === 'active' \? 'true' : undefined/)
})

test('delete lives in a collapsed row menu with an inline confirmation instead of the row face', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-session-row-more'/)
  assert.match(SOURCE, /actionsOpen \? h\('div', \{\s*id: actionsId,/, 'the menu is anchored to its trigger')
  assert.match(SOURCE, /className: 'dsh-agchat-session-row-menu'/)
  assert.match(SOURCE, /t\('history\.local\.delete'\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-session-delete-confirm'/)
  assert.match(SOURCE, /className: 'dsh-agchat-session-delete-actions'/)
  assert.match(SOURCE, /h\(CliDeleteCopyButton, \{ command: deleteCliCommand, title: name, t, describedBy: `\$\{confirmId\}-note` \}\)/)
  assert.doesNotMatch(SOURCE, /dsh-agchat-local-delete/, 'no always-visible delete button')
})

test('CLI delete command helper formats safe native ids and rejects flags or shell metacharacters', () => {
  const helpers = SOURCE.slice(SOURCE.indexOf('function historySearchPattern('), SOURCE.indexOf('function resolveHistoryStorage('))
  const { buildCliDeleteCommand } = new Function(`${helpers}; return { buildCliDeleteCommand }`)()
  assert.equal(
    buildCliDeleteCommand('0f6f107f-c720-4c9a-8e12-7d4b1f9a2c08'),
    'agy conversations clean 0f6f107f-c720-4c9a-8e12-7d4b1f9a2c08',
  )
  assert.equal(buildCliDeleteCommand('sess_1.a:b-c'), 'agy conversations clean sess_1.a:b-c')
  assert.equal(buildCliDeleteCommand(null), null)
  assert.equal(buildCliDeleteCommand(''), null)
  assert.equal(buildCliDeleteCommand('--older-than'), null)
  assert.equal(buildCliDeleteCommand('-y'), null)
  assert.equal(buildCliDeleteCommand('abc; rm -rf /'), null)
  assert.equal(buildCliDeleteCommand('abc def'), null)
  assert.equal(buildCliDeleteCommand('abc\ndef'), null)
  assert.equal(buildCliDeleteCommand('a'.repeat(513)), null)
})

test('returning from a preview keeps the search term and list offset', () => {
  assert.match(SOURCE, /historyViewReturnRef\.current = \{ query: sourceQuery, scrollTop: sourceScroll, fromProject \}/)
  assert.match(SOURCE, /sessionRestoreScrollRef\.current = back === null \? null : back\.scrollTop/)
  assert.match(SOURCE, /requestSessionHistory\(directory, query\)/, 'the picker re-runs the preserved search')
  assert.match(SOURCE, /focusProjectSearchRef\.current = query !== ''/)
  assert.match(SOURCE, /if \(body !== null\) body\.scrollTop = restore/)
})

test('a search-opened preview lands on the first hit and can step through hits', () => {
  assert.match(SOURCE, /refreshHistoryHits\('first'\)/)
  assert.match(SOURCE, /const goHistoryHit = \(delta\) =>/)
  assert.match(SOURCE, /scrollHistoryRangeIntoView\(historyPreviewScrollRef\.current, ranges\[next\]\)/)
  assert.match(SOURCE, /event\.altKey/)
  assert.match(SOURCE, /t\('history\.hitCount', \{ index: historyHitState\.index, count \}\)/)
  assert.match(SOURCE, /t\('history\.hitNone'\)/)
  assert.match(SOURCE, /querySelectorAll\('\.dsh-agchat-bubble, \.dsh-agchat-body, \.dsh-agchat-notice'\)/,
    'only message bodies are searched, not timestamps or chrome')
  assert.match(SOURCE, /typeof window\.Highlight !== 'function'/, 'the highlight is optional; navigation still works')
})

test('the preview offers a named way back to the chat and confirms current and target', () => {
  assert.match(SOURCE, /t\('history\.backToChat'\)/)
  assert.match(SOURCE, /onClick: \(\) => \{ void closeViewedHistory\(false\) \}/)
  assert.match(SOURCE, /title: t\('history\.closeView'\)/, 'the header back arrow returns to the list')
  assert.match(SOURCE, /const liveCurrentLabel = sessionTitle === null \? liveProjectName : `\$\{liveProjectName\} · \$\{sessionTitle\}`/)
  assert.match(SOURCE, /current: liveCurrentLabel/)
  assert.match(SOURCE, /target: viewingHistory\.title \|\| t\('history\.untitled'\)/)
})

test('the project picker searches the current workspace and exposes openProjectSearch', () => {
  assert.match(SOURCE, /const openProjectSearch = \(\) =>/)
  assert.match(SOURCE, /const directory = connectedDirectory \?\? idleSession\?\.directory \?\? selectedDirectory/)
  assert.match(SOURCE, /focusProjectSearchRef\.current = true/)
  assert.match(SOURCE, /requestSessionHistory\(directory\)/)
  assert.match(SOURCE, /const updateSessionQuery = \(value\) =>/)
  assert.match(SOURCE, /requestSessionHistory\(directory, value, true\)/)
  assert.match(SOURCE, /if \(needle !== ''\) payload\.q = needle/)
  const searchStart = SOURCE.indexOf('ref: sessionSearchRef')
  const searchEnd = SOURCE.indexOf('onChange: event => updateSessionQuery', searchStart)
  assert.ok(searchStart >= 0 && searchEnd > searchStart)
  assert.doesNotMatch(SOURCE.slice(searchStart, searchEnd), /disabled:/,
    'searching stays possible while a turn runs; opening a row keeps its own guard')
})
