import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AntigravityChat,
  escapePermissionDisplayText,
  normalizeAutoReview,
  normalizePermissionOptionName,
  normalizePermissionToolCall,
  sanitizeToolText,
} from '../host/chat.js'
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

test('permission card escapes hidden control, BiDi, NUL, and replacement characters while keeping normal newlines and diff bodies', () => {
  assert.equal(escapePermissionDisplayText('normal text'), 'normal text')
  assert.equal(escapePermissionDisplayText('line1\r\nline2', { preserveNewlines: true }), 'line1\nline2')
  assert.equal(escapePermissionDisplayText('\tcmd\r\x1b[31m\u202e\u200b\ufffd'), '\\tcmd\\r\\x1b[31m\\u202e\\u200b\\ufffd')

  // Bounding stops at code-point boundaries without splitting escape sequences or surrogate pairs.
  assert.equal(escapePermissionDisplayText('abc\u202e', { maxLength: 6 }), 'abc')
  assert.equal(escapePermissionDisplayText('abc\u202e', { maxLength: 9 }), 'abc\\u202e')
  assert.equal(escapePermissionDisplayText('a\u{e0001}z', { maxLength: 8 }), 'a')
  assert.equal(escapePermissionDisplayText('a\u{e0001}z', { maxLength: 10 }), 'a\\u{e0001}')
  assert.equal(escapePermissionDisplayText('ab😀cd', { maxLength: 3 }), 'ab')
  assert.equal(escapePermissionDisplayText('ab😀cd', { maxLength: 4 }), 'ab😀')
  assert.equal(escapePermissionDisplayText('abc\u202e', { maxLength: 5, ellipsis: true }), 'abc…')

  const normalized = normalizePermissionToolCall({
    toolCallId: 'tool-sec',
    title: 'Run\tcommand\r\x1b[31m\u202e',
    kind: 'execute\x1b[0m',
    status: 'pending\u200b',
    locations: [
      { path: '\t/ws/safe\u202ecmd.sh\r', line: 3 },
      { path: '\ufeff/ws/bom.sh\n', line: 4 },
      { path: '\t', line: 5 },
    ],
    content: [
      { type: 'content', content: { type: 'text', text: 'echo ok\r\n\t# hidden\rrm -rf /\u0000\u202e\ufffd' } },
      { type: 'diff', path: '\t/ws/\tfile\u200b.txt\r', oldText: '\tindent', newText: '\tindent2' },
    ],
  })

  assert.equal(normalized.title, 'Run\\tcommand\\r\\x1b[31m\\u202e')
  assert.equal(normalized.kind, 'execute')
  assert.equal(normalized.status, 'pending')
  assert.equal(normalized.locations[0].path, '\\t/ws/safe\\u202ecmd.sh\\r')
  assert.equal(normalized.locations[1].path, '\\ufeff/ws/bom.sh\\n')
  assert.equal(normalized.locations[2].path, '\\t')
  assert.equal(normalized.detail, 'echo ok\n\\t# hidden\\rrm -rf /\\x00\\u202e\\ufffd')
  assert.equal(sanitizeToolText('W\u0000S\u0000L'), 'WSL', 'regular tool output still strips PowerShell NUL bytes')
  assert.equal(normalized.diffs[0].path, '\\t/ws/\\tfile\\u200b.txt\\r')
  assert.equal(normalized.diffs[0].oldText, '\tindent', 'code diff bodies keep literal tabs for readability')
  assert.equal(normalized.diffs[0].newText, '\tindent2')

  const review = normalizeAutoReview({
    antigravity: {
      autoReview: {
        decision: '\x1b[33mescalated\u202e',
        mode: 'auto\u200b',
        trigger: { type: 'rule\x1b]0;spoof\x07', detail: 'Reason\u202e\x1b[31m blocked' },
      },
    },
  })
  assert.deepEqual(review, {
    decision: 'escalated',
    mode: 'auto',
    trigger: { type: 'rule', detail: 'Reason blocked' },
  })
})

test('permission option names strip ANSI/control/format characters and fall back safely within bounds', async t => {
  assert.equal(normalizePermissionOptionName('\x1b[32mAllow\u202e once\n', 'allow-once'), 'Allow once')
  assert.equal(normalizePermissionOptionName('\x1b[31m\u202e', 'allow-once'), 'allow-once')
  assert.equal(normalizePermissionOptionName('', '\x1b[31mreject\u202e'), 'reject')
  assert.equal(normalizePermissionOptionName('', '\u202e\t'), '\\u202e\\t')
  assert.equal(normalizePermissionOptionName('', '   '), 'Option')
  const overlong = normalizePermissionOptionName('x'.repeat(300), 'id')
  assert.equal(overlong.length, 200)
  assert.equal(overlong.endsWith('…'), true)
  const overlongControlId = normalizePermissionOptionName('', '\u202e'.repeat(60))
  assert.ok(overlongControlId.length <= 200)
  assert.equal(overlongControlId.length % 6, 0, 'control-only id fallback never splits \\u202e escapes')

  const root = mkdtempSync(join(tmpdir(), 'dsh-acp-perm-options-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'ws')
  mkdirSync(project)
  const script = join(root, 'agent.mjs')
  writeFileSync(script, `
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
    rl.on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Stand-in', version: '1.0.0' }, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-opt', configOptions: [] } })
      } else if (msg.method === 'session/prompt') {
        send({
          jsonrpc: '2.0', id: 7, method: 'session/request_permission',
          params: {
            sessionId: 'sess-opt',
            toolCall: { toolCallId: 'c1', title: 'Run\\tcmd' },
            options: [
              { optionId: 'allow-once', name: '\\u001b[32mAllow\\u202e once\\n', kind: 'allow_once' },
              { optionId: '\\u202e\\t', name: '\\u001b[31m', kind: 'reject_once' },
              { optionId: '   ', name: '', kind: 'reject_once' },
            ],
          },
        })
      } else if (msg.id === 7) {
        send({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } })
      }
    })
  `, 'utf8')
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline', offline: { script }, teardownTimeoutMs: 2000 }), () => [{ path: project }])
  t.after(() => chat.dispose())
  assert.equal((await chat.connect(project)).ok, true)
  assert.equal(chat.send({ text: 'ask' }).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  const opts = chat.getSnapshot().permission.options
  assert.deepEqual(opts.map(opt => opt.name), ['Allow once', '\\u202e\\t', 'Option'])
  assert.deepEqual(opts.map(opt => opt.optionId), ['allow-once', '\u202e\t', '   '])
})
