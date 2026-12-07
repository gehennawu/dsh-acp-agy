import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityChat, normalizePermissionToolCall } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @returns {Promise<unknown>} the truthy predicate value.
 */
async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition was not met')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Start one offline chat and send the scripted prompt that reaches its
 * permission request.
 * @param {import('node:test').TestContext} t - test context.
 * @param {string} prompt - scripted fixture command.
 * @returns {Promise<AntigravityChat>} the chat with a waiting permission card.
 */
async function chatAtPermission(t, prompt) {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => { chat.dispose() })
  assert.equal((await chat.connect()).ok, true)
  assert.equal(chat.send({ text: prompt }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  return chat
}

test('the request wins its paths, fills gaps from the record and keeps repeated spans', () => {
  const normalized = normalizePermissionToolCall({
    toolCallId: 'tool-1',
    content: [
      { type: 'diff', path: '/p/a.txt', oldText: 'request-a-old', newText: 'request-a-new' },
      { type: 'diff', path: '/p/a.txt', oldText: 'request-a2-old', newText: 'request-a2-new' },
      { type: 'diff', path: '/p/new.txt', oldText: null, newText: 'created' },
    ],
  }, {
    toolCallId: 'tool-1',
    title: 'Edit',
    kind: 'edit',
    status: 'pending',
    detail: 'Keep this explanation.\ndiff /p/a.txt\ndiff /p/b.txt',
    diffs: [
      { path: '/p/a.txt', oldText: 'recorded-a-old', newText: 'recorded-a-new', truncated: false },
      { path: '/p/b.txt', oldText: 'b-old', newText: 'b-new', truncated: false },
    ],
  })

  assert.deepEqual(normalized.diffs.map(diff => diff.path),
    ['/p/a.txt', '/p/a.txt', '/p/new.txt', '/p/b.txt'])
  assert.equal(normalized.diffs[0].newText, 'request-a-new', 'the request content wins its path')
  assert.equal(normalized.diffs[1].newText, 'request-a2-new', 'a second genuine span of the same path survives')
  assert.equal(normalized.diffs[2].oldText, null, 'a request-created file keeps its null original')
  assert.equal(normalized.diffs[3].newText, 'b-new', 'an unmentioned recorded path fills the card')
  assert.equal(normalized.diffsTruncated, false)
  assert.equal(normalized.detail, 'Keep this explanation.',
    'only the explanation survives; every shown diff placeholder is dropped')
})

test('a request with text and a diff keeps the text and never repeats the diff as plain text', () => {
  const normalized = normalizePermissionToolCall({
    toolCallId: 'tool-2',
    content: [
      { type: 'content', content: { type: 'text', text: 'Writes the config.' } },
      { type: 'diff', path: '/p/c.txt', oldText: 'before-marker', newText: 'after-marker' },
    ],
  }, {
    toolCallId: 'tool-2',
    detail: 'stale record',
    diffs: [{ path: '/p/c.txt', oldText: 'recorded-old', newText: 'recorded-new', truncated: false }],
  })

  assert.equal(normalized.detail, 'Writes the config.')
  assert.doesNotMatch(normalized.detail, /diff \/p\/c\.txt/u)
  assert.doesNotMatch(normalized.detail, /before-marker|after-marker|recorded-/u)
  assert.equal(normalized.diffs.length, 1)
  assert.equal(normalized.diffs[0].newText, 'after-marker')
})

test('permission diffs bound the count, each side and the total text', () => {
  const many = normalizePermissionToolCall({
    toolCallId: 'tool-3',
    content: Array.from({ length: 6 }, (_, index) => ({
      type: 'diff', path: `/p/many-${index}.txt`, oldText: 'o', newText: 'n',
    })),
  })
  assert.equal(many.diffs.length, 4)
  assert.equal(many.diffsTruncated, true)

  const flood = normalizePermissionToolCall({
    toolCallId: 'tool-3b',
    content: Array.from({ length: 200 }, (_, index) => ({
      type: 'diff', path: `/p/flood-${index}.txt`, newText: 'n',
    })),
  })
  assert.equal(flood.diffs.length, 4)
  assert.equal(flood.diffsTruncated, true, 'a request flood is scanned within a bound')

  const longSide = normalizePermissionToolCall({
    toolCallId: 'tool-4',
    content: [{ type: 'diff', path: '/p/long.txt', oldText: 'o'.repeat(9000), newText: 'n'.repeat(9000) }],
  })
  assert.equal(longSide.diffs[0].oldText.length, 2001)
  assert.equal(longSide.diffs[0].newText.length, 2001)
  assert.equal(longSide.diffs[0].truncated, true)
  assert.equal(longSide.diffsTruncated, false, 'clipping one side is not an omitted diff')

  const total = normalizePermissionToolCall({
    toolCallId: 'tool-5',
    content: [
      { type: 'diff', path: '/p/one.txt', oldText: 'o'.repeat(2000), newText: 'n'.repeat(2000) },
      { type: 'diff', path: '/p/two.txt', oldText: 'o'.repeat(2000), newText: 'n'.repeat(2000) },
      { type: 'diff', path: '/p/small.txt', oldText: 'a', newText: 'b' },
    ],
  })
  assert.deepEqual(total.diffs.map(diff => diff.path), ['/p/one.txt', '/p/small.txt'])
  assert.equal(total.diffsTruncated, true, 'the entry over the total budget is reported, not hidden')
})

test('a sparse request inherits the record omission mark, a diff-carrying request does not', () => {
  const budgetEmptied = normalizePermissionToolCall({ toolCallId: 'tool-6' }, {
    toolCallId: 'tool-6',
    detail: '',
    diffs: [],
    diffsTruncated: true,
  })
  assert.deepEqual(budgetEmptied.diffs, [])
  assert.equal(budgetEmptied.diffsTruncated, true,
    'the turn budget emptied the list, but the card must still say the preview is incomplete')

  const countCapped = normalizePermissionToolCall({ toolCallId: 'tool-6' }, {
    toolCallId: 'tool-6',
    diffs: [{ path: '/p/a.txt', oldText: 'a', newText: 'b', truncated: false }],
    diffsTruncated: true,
  })
  assert.equal(countCapped.diffsTruncated, true)

  const fresh = normalizePermissionToolCall({
    toolCallId: 'tool-6',
    content: [{ type: 'diff', path: '/p/a.txt', oldText: 'a', newText: 'b' }],
  }, {
    toolCallId: 'tool-6',
    diffs: [],
    diffsTruncated: true,
  })
  assert.equal(fresh.diffsTruncated, false, 'the request brings its own complete diff list')
})

test('reported diff shapes are validated instead of guessed', () => {
  const normalized = normalizePermissionToolCall({
    toolCallId: 'tool-7',
    content: [
      { type: 'diff', path: '', newText: 'x' },
      { type: 'diff', path: '/p/no-new.txt' },
      { type: 'content', content: { type: 'text', text: 'only text' } },
    ],
  })
  assert.deepEqual(normalized.diffs, [])
  assert.equal(normalized.diffsTruncated, false)
  assert.equal(normalized.detail, 'only text')
})

test('an offline request wins per path while the recorded tool fills the rest', async t => {
  const chat = await chatAtPermission(t, '/fixture-permission-diff')
  const snapshot = chat.getSnapshot()
  const turn = snapshot.transcript.find(entry => entry.kind === 'agent')
  assert.deepEqual(turn.tools[0].diffs.map(diff => diff.path),
    ['/offline/request.txt', '/offline/record-only.txt'])
  assert.equal(turn.tools[0].diffs[0].oldText, 'recorded-old')

  const tool = snapshot.permission.toolCall
  assert.deepEqual(tool.diffs.map(diff => diff.path),
    ['/offline/request.txt', '/offline/new-file.txt', '/offline/record-only.txt'])
  assert.equal(tool.diffs[0].oldText, 'request-old')
  assert.equal(tool.diffs[0].newText, 'request-new')
  assert.equal(tool.diffs[1].oldText, null)
  assert.equal(tool.diffs[2].newText, 'recorded-only-new')
  assert.equal(tool.diffsTruncated, false)
  assert.equal(tool.detail, 'Reviewed the scripted file.')
  assert.equal(chat.choosePermission('allow-once').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
})

test('a count-capped tool list makes the sparse permission card say it is incomplete', async t => {
  const chat = await chatAtPermission(t, '/fixture-diff-budget')
  const snapshot = chat.getSnapshot()
  const turn = snapshot.transcript.find(entry => entry.kind === 'agent')
  assert.equal(turn.tools[0].diffs.length, 4)
  assert.equal(turn.tools[0].diffsTruncated, true)

  const tool = snapshot.permission.toolCall
  assert.equal(tool.diffs.length, 4)
  assert.deepEqual(tool.diffs.map(diff => diff.path),
    ['/offline/d0.txt', '/offline/d1.txt', '/offline/d2.txt', '/offline/d3.txt'])
  assert.equal(tool.diffs.some(diff => diff.truncated), false)
  assert.equal(tool.diffsTruncated, true)
  assert.match(tool.detail, /Five scripted diffs\./u)
  assert.doesNotMatch(tool.detail, /diff \/offline\/d0\.txt/u,
    'a structured diff is not repeated as a plain placeholder line')
  assert.match(tool.detail, /diff \/offline\/d4\.txt/u,
    'an omitted diff keeps its path line instead of vanishing')
  assert.equal(chat.choosePermission('allow-once').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
})
