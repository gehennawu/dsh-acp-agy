import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ConversationStore,
  MemoryKvTable,
  conversationSchema,
  openHistoryDomain,
  titleFromUserText,
  MAX_HISTORY_CONVERSATIONS,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_MESSAGE_CHARS,
  MAX_LISTED_HISTORY,
} from '../host/history-store.js'

/**
 * Build one valid stored conversation for schema checks.
 * @param {object} [overrides] - fields to replace.
 * @returns {object} a schema-valid record.
 */
function conversation(overrides = {}) {
  const at = '2026-01-01T00:00:00.000Z'
  return {
    id: 'conversation-1',
    project: '/workspace/example',
    nativeSessionId: 'native-1',
    title: 'Example',
    createdAt: at,
    updatedAt: at,
    messages: [{ role: 'user', text: 'hello', at }],
    summary: { messageCount: 1 },
    ...overrides,
  }
}

test('the stored conversation schema rejects oversized, malformed and inconsistent records', () => {
  assert.equal(conversationSchema.safeParse(conversation()).success, true)
  assert.equal(conversationSchema.safeParse(conversation({ nativeSessionId: null })).success, true)

  const invalid = [
    conversation({ id: '' }),
    conversation({ project: '' }),
    conversation({ title: 'x'.repeat(121) }),
    conversation({ createdAt: 'not-an-instant' }),
    conversation({ messages: [{ role: 'system', text: 'no', at: '2026-01-01T00:00:00.000Z' }], summary: { messageCount: 1 } }),
    conversation({ messages: [{ role: 'user', text: 'x'.repeat(MAX_HISTORY_MESSAGE_CHARS + 1), at: '2026-01-01T00:00:00.000Z' }] }),
    conversation({
      messages: Array.from({ length: MAX_HISTORY_MESSAGES + 1 }, () => ({
        role: 'user', text: 'x', at: '2026-01-01T00:00:00.000Z',
      })),
      summary: { messageCount: MAX_HISTORY_MESSAGES + 1 },
    }),
    conversation({ summary: { messageCount: 2 } }),
    conversation({ extra: true }),
    conversation({ messages: [{ role: 'user', text: 'hi', at: '2026-01-01T00:00:00.000Z', extra: true }] }),
  ]
  for (const record of invalid) {
    assert.equal(conversationSchema.safeParse(record).success, false, JSON.stringify(record).slice(0, 120))
  }
})

test('stored resource cards accept the older shape and the new display fields', () => {
  const at = '2026-01-01T00:00:00.000Z'
  const withResources = resources => conversation({
    messages: [{ role: 'assistant', text: 'reply', at, resources }],
    summary: { messageCount: 1 },
  })
  const older = {
    kind: 'link', name: 'a.txt', title: null, uri: 'file:///p/a.txt', mimeType: 'text/plain',
    size: 1, preview: '', truncated: false,
  }
  const newer = {
    ...older,
    description: 'A scripted report.',
    lastModified: '2026-01-02T03:04:05.000Z',
  }
  assert.equal(conversationSchema.safeParse(withResources([older])).success, true, 'older records still open')
  assert.equal(conversationSchema.safeParse(withResources([newer])).success, true)
  assert.equal(conversationSchema.safeParse(withResources([{ ...newer, description: 'x'.repeat(301) }])).success, false)
})

test('the in-memory store creates one conversation per native session and records all roles', async () => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table, now: () => '2026-01-01T00:00:00.000Z' })
  const project = '/workspace/example'
  const created = await store.appendUser({ project, nativeSessionId: 'native-1', text: '  first   message  ' })
  assert.equal(typeof created, 'string')
  assert.ok(created.length > 0)

  const listed = await store.list(project)
  assert.equal(listed.conversations.length, 1)
  assert.equal(listed.conversations[0].id, created)
  assert.equal(listed.conversations[0].title, 'first message')
  assert.equal(listed.conversations[0].messageCount, 1)
  assert.equal(listed.conversations[0].nativeSessionId, 'native-1')

  const id = listed.conversations[0].id
  await store.appendAssistant({ project, nativeSessionId: 'native-1', text: ' the answer ' })
  await store.appendNotice({ project, nativeSessionId: 'native-1', text: ' disconnected ' })
  await store.appendUser({ project, nativeSessionId: 'native-1', text: 'follow up' })

  const record = await store.get(id)
  assert.deepEqual(record.messages.map(message => message.role), ['user', 'assistant', 'notice', 'user'])
  assert.deepEqual(record.messages.map(message => message.text), ['  first   message  ', 'the answer', 'disconnected', 'follow up'])
  assert.equal(record.summary.messageCount, 4)
  assert.equal(record.title, 'first message', 'the first user message remains the title')
})

test('the native title wins over the first user message when the agent advertises one', async () => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table })
  await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'user text', nativeTitle: 'Native title' })
  const listed = await store.list('/p')
  assert.equal(listed.conversations[0].title, 'Native title')
})

test('assistant turns and notices never invent a conversation', async () => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table })
  assert.equal(await store.appendAssistant({ project: '/p', nativeSessionId: 'n', text: 'orphan' }), null)
  assert.equal(await store.appendNotice({ project: '/p', nativeSessionId: 'n', text: 'orphan' }), null)
  assert.deepEqual(await store.list('/p'), { conversations: [], truncated: false })
})

test('titles are flattened and truncated to about sixty characters', () => {
  assert.equal(titleFromUserText('  a\n\nb  '), 'a b')
  const title = titleFromUserText('x'.repeat(100))
  assert.equal(title.length, 60)
  assert.match(title, /…$/)
})

test('the store caps a conversation at five hundred messages and drops the oldest', async () => {
  const table = new MemoryKvTable()
  let tick = 0
  const store = new ConversationStore({ table, now: () => 1_700_000_000_000 + tick++ })
  for (let index = 0; index < MAX_HISTORY_MESSAGES + 50; index += 1) {
    await store.appendUser({ project: '/p', nativeSessionId: 'n', text: `message-${index}` })
  }
  const listed = await store.list('/p')
  assert.equal(listed.conversations[0].messageCount, MAX_HISTORY_MESSAGES)
  const record = await store.get(listed.conversations[0].id)
  assert.equal(record.messages.length, MAX_HISTORY_MESSAGES)
  assert.equal(record.messages[0].text, 'message-50')
  assert.equal(record.messages.at(-1).text, `message-${MAX_HISTORY_MESSAGES + 49}`)
  assert.equal(store.available, true)
})

test('one message body is capped at 32 KiB', async () => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table })
  const huge = 'x'.repeat(MAX_HISTORY_MESSAGE_CHARS + 500)
  await store.appendUser({ project: '/p', nativeSessionId: 'n', text: huge })
  const record = await store.get((await store.list('/p')).conversations[0].id)
  assert.equal(record.messages[0].text.length, MAX_HISTORY_MESSAGE_CHARS)
})

test('the store keeps at most one hundred conversations and drops the least recently updated', async () => {
  const table = new MemoryKvTable()
  let tick = 0
  const store = new ConversationStore({ table, now: () => 1_700_000_000_000 + tick++ })
  const first = await store.appendUser({ project: '/p', nativeSessionId: 'native-0', text: 'oldest' })
  for (let index = 1; index < MAX_HISTORY_CONVERSATIONS + 5; index += 1) {
    await store.appendUser({ project: '/p', nativeSessionId: `native-${index}`, text: `conversation-${index}` })
  }
  assert.equal(await store.get(first), null, 'the first conversation was evicted')
  const all = await store.list('/p')
  assert.equal(MAX_LISTED_HISTORY, MAX_HISTORY_CONVERSATIONS, 'the listing reaches the whole retained set')
  assert.equal(all.conversations.length, MAX_HISTORY_CONVERSATIONS)
  assert.equal(all.truncated, false)
  assert.equal(all.conversations.at(-1).title, 'conversation-5')
  const listed = await store.list('/p', 50)
  assert.equal(listed.conversations.length, 50)
  assert.equal(listed.truncated, true)
  assert.equal(listed.conversations.at(-1).title, 'conversation-55')
  const stored = [...table.entries()].map(([, record]) => record)
  assert.equal(stored.length, MAX_HISTORY_CONVERSATIONS)
  const titles = new Set(stored.map(record => record.messages[0].text))
  assert.equal(titles.has('conversation-4'), false, 'the oldest five rows are gone')
  assert.equal(titles.has('conversation-5'), true, 'the sixth-oldest row is retained')
})

test('search matches titles and message text inside one project only', async () => {
  const store = new ConversationStore({ table: new MemoryKvTable(), now: () => '2026-01-01T00:00:00.000Z' })
  const project = '/workspace/example'
  await store.appendUser({ project, nativeSessionId: 'native-1', text: 'How do I rotate the signing key?' })
  await store.appendAssistant({ project, nativeSessionId: 'native-1', text: 'Use the scheduled KMS rotation job.' })
  await store.appendUser({ project, nativeSessionId: 'native-2', text: 'Unrelated prompt' })
  await store.appendUser({ project: '/workspace/other', nativeSessionId: 'native-3', text: 'signing key elsewhere' })

  const byBody = await store.search(project, 'KMS ROTATION')
  assert.equal(byBody.total, 2)
  assert.equal(byBody.conversations.length, 1)
  assert.match(byBody.conversations[0].title, /rotate the signing key/i)
  assert.equal(byBody.searchTruncated, false)

  const byTitle = await store.search(project, 'unrelated')
  assert.deepEqual(byTitle.conversations.map(row => row.title), ['Unrelated prompt'])

  const none = await store.search(project, 'does not appear')
  assert.deepEqual(none, { conversations: [], truncated: false, total: 2, searchTruncated: false })

  const blank = await store.search(project, '   ')
  assert.deepEqual(blank, { conversations: [], truncated: false, total: 0, searchTruncated: false })
})

test('list rows carry a bounded last-message excerpt and search rows carry the first hit', async () => {
  const store = new ConversationStore({ table: new MemoryKvTable(), now: () => '2026-01-01T00:00:00.000Z' })
  const project = '/workspace/example'
  const surrounding = `prefix ${'x'.repeat(300)}`
  await store.appendUser({ project, nativeSessionId: 'native-1', text: 'please review the release checklist' })
  await store.appendAssistant({
    project,
    nativeSessionId: 'native-1',
    text: `${surrounding} the audit trail is kept ${surrounding}`,
  })

  const listed = await store.list(project)
  assert.equal(listed.conversations.length, 1)
  const [row] = listed.conversations
  assert.ok(row.lastMessage.startsWith('prefix x'), 'the last text message becomes the row excerpt')
  assert.ok(row.lastMessage.endsWith('…'), 'the row excerpt is bounded')
  assert.ok(row.lastMessage.length <= 160, 'the row excerpt stays inside its cap')

  // A body-only hit carries the matched message excerpt; the title is unchanged.
  const byBody = await store.search(project, 'AUDIT TRAIL')
  assert.equal(byBody.conversations.length, 1)
  const [hit] = byBody.conversations
  assert.match(hit.title, /release checklist/i)
  assert.equal(hit.match.role, 'assistant')
  assert.match(hit.match.snippet, /the audit trail is kept/)
  assert.ok(hit.match.snippet.startsWith('…') && hit.match.snippet.endsWith('…'), 'both clipped sides are marked')
  assert.ok(hit.match.snippet.length <= 280, 'the snippet stays inside its cap')

  // Stored notices are searchable too; the excerpt reports their real role.
  await store.appendNotice({ project, nativeSessionId: 'native-1', text: 'rotated the staging token' })
  const byNotice = await store.search(project, 'STAGING TOKEN')
  assert.equal(byNotice.conversations[0].match.role, 'notice')
  assert.match(byNotice.conversations[0].match.snippet, /rotated the staging token/)

  // A title-only hit is answered by highlighting the title; no body excerpt is invented.
  const byTitle = await store.search(project, 'RELEASE CHECKLIST')
  assert.equal(byTitle.conversations.length, 1)
  assert.equal(byTitle.conversations[0].match, undefined)
})

test('listings are scoped to one canonical project and sorted newest first', async () => {
  const table = new MemoryKvTable()
  let tick = 0
  const store = new ConversationStore({ table, now: () => 1_700_000_000_000 + tick++ })
  await store.appendUser({ project: '/a', nativeSessionId: 'native-a', text: 'a first' })
  await store.appendUser({ project: '/b', nativeSessionId: 'native-b', text: 'b only' })
  await store.appendUser({ project: '/a', nativeSessionId: 'native-a2', text: 'a second' })

  const listed = await store.list('/a')
  assert.equal(listed.conversations.length, 2)
  assert.deepEqual(listed.conversations.map(row => row.title), ['a second', 'a first'])
  assert.deepEqual((await store.list('/b')).conversations.map(row => row.title), ['b only'])
  assert.deepEqual((await store.list('/c')).conversations, [])
})

test('delete removes the record and its native-session index entry', async () => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table })
  const id = await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'hello' })
  assert.equal(await store.delete(id), true)
  assert.equal(await store.get(id), null)
  assert.equal(await store.delete(id), false)
  const reborn = await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'after delete' })
  assert.notEqual(reborn, id)
  assert.equal((await store.list('/p')).conversations[0].title, 'after delete')
})

test('a failing medium is logged once and never rejects a caller', async () => {
  class FailingTable extends MemoryKvTable {
    async put() {
      throw new Error('disk full')
    }
  }
  const warnings = []
  const store = new ConversationStore({
    table: new FailingTable(),
    logger: { warn: message => warnings.push(message) },
  })
  assert.equal(await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'hello' }), null)
  assert.equal(await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'again' }), null)
  assert.ok(warnings.length >= 1)
  assert.match(warnings[0], /write failed: disk full/)
  assert.deepEqual((await store.list('/p')).conversations, [])
})

test('a rejected open keeps the in-memory table usable', async () => {
  const warnings = []
  const store = new ConversationStore({ logger: { warn: message => warnings.push(message) } })
  store.bind(Promise.reject(new Error('no backend')))
  await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'still here' })
  assert.equal((await store.list('/p')).conversations[0].title, 'still here')
  assert.ok(warnings.some(message => /storage is unavailable/.test(message)))
})

test('the domain declaration carries the required layout, table and skip policy', async () => {
  let opened = null
  const domain = await openHistoryDomain({
    async open(spec) {
      opened = spec
      return { name: 'opened' }
    },
  }, async () => ({
    defineDomain: spec => spec,
    domainTable: schema => ({ valueSchema: schema }),
  }))
  assert.deepEqual(domain, { name: 'opened' })
  assert.equal(opened.name, 'antigravity_chat')
  assert.equal(opened.version, 2)
  assert.deepEqual(opened.compatibleVersions, [1], 'version 1 records stay readable')
  assert.equal(opened.layout, 'single')
  assert.equal(opened.invalidRecords, 'backup-and-skip')
  assert.equal(opened.tables.conversations.valueSchema, conversationSchema)
  await assert.rejects(() => openHistoryDomain({}, async () => ({})), TypeError)
})

test('assistant tool rows keep bounded subagent launches and elapsed time without live clocks', async () => {
  const table = new MemoryKvTable()
  const store = new ConversationStore({ table, now: () => '2026-01-01T00:00:00.000Z' })
  const project = '/workspace/example'
  const id = await store.appendUser({ project, nativeSessionId: 'native-1', text: 'launch one' })
  await store.appendAssistant({
    project,
    nativeSessionId: 'native-1',
    text: 'launched',
    tools: [{
      toolCallId: 'tool-1',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'completed',
      startedAt: 111,
      updatedAt: 222,
      subagent: { source: 'invoke', count: 2, role: 'research', prompt: 'Find the tests.' },
    }],
  })
  const record = await store.get(id)
  const tool = record.messages[1].tools[0]
  assert.deepEqual(tool.subagent, { source: 'invoke', count: 2, role: 'research', prompt: 'Find the tests.' })
  assert.equal('startedAt' in tool, false)
  assert.equal('updatedAt' in tool, false)
  assert.equal(tool.elapsedMs, 111)
})

test('appendAssistant persists bounded interrupted stopReason and searchAll finds across projects', async () => {
  const table = new MemoryKvTable()
  let tick = 0
  const store = new ConversationStore({
    table,
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)).toISOString(),
  })
  const idA = await store.appendUser({ project: '/proj/alpha', nativeSessionId: 's-a', text: 'deploy alpha' })
  // Empty interrupted turn is persisted with bounded stopReason; normal end_turn and unknown stopReason are omitted.
  await store.appendAssistant({ project: '/proj/alpha', nativeSessionId: 's-a', text: '', stopReason: 'cancelled' })
  await store.appendAssistant({ project: '/proj/alpha', nativeSessionId: 's-a', text: 'normal reply', stopReason: 'end_turn' })
  await store.appendAssistant({ project: '/proj/alpha', nativeSessionId: 's-a', text: 'partial reply', stopReason: 'max_tokens' })
  await store.appendAssistant({ project: '/proj/alpha', nativeSessionId: 's-a', text: 'clean reply', stopReason: 'weird_custom' })

  const recA = await store.get(idA)
  assert.equal(recA.messages.length, 5)
  assert.equal(recA.messages[1].stopReason, 'cancelled')
  assert.equal('stopReason' in recA.messages[2], false)
  assert.equal(recA.messages[3].stopReason, 'max_tokens')
  assert.equal('stopReason' in recA.messages[4], false)

  await store.appendUser({ project: '/proj/beta', nativeSessionId: 's-b', text: 'deploy beta pipeline' })
  await store.appendAssistant({ project: '/proj/beta', nativeSessionId: 's-b', text: 'beta deployed' })

  const all = await store.searchAll('deploy')
  assert.equal(all.conversations.length, 2)
  assert.deepEqual(all.conversations.map(row => row.project).sort(), ['/proj/alpha', '/proj/beta'])
  const scoped = await store.search('/proj/alpha', 'deploy')
  assert.equal(scoped.conversations.length, 1)
  assert.equal('project' in scoped.conversations[0], false, 'single-project search keeps existing row shape')
})

test('storage warning diagnostics redact credentials and bound message length', async () => {
  class LeakyTable extends MemoryKvTable {
    async put() {
      const padding = 'x'.repeat(1200)
      throw new Error(
        `write error ${padding} Authorization: Bearer sk-secret-token-1234567890abcdef api_key=AIzaSySecretKey1234567890`,
      )
    }
  }
  const warnings = []
  const store = new ConversationStore({
    table: new LeakyTable(),
    logger: { warn: message => warnings.push(message) },
  })
  assert.equal(await store.appendUser({ project: '/p', nativeSessionId: 'n', text: 'hello' }), null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^conversation history write failed: /)
  assert.match(warnings[0], /<redacted>/)
  assert.doesNotMatch(warnings[0], /sk-secret-token/)
  assert.doesNotMatch(warnings[0], /AIzaSySecretKey/)
  assert.ok(warnings[0].length <= 400, `expected bounded warning length, got ${warnings[0].length}`)
})
