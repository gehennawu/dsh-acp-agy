import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat, normalizePromptUsage } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore, MemoryKvTable } from '../host/history-store.js'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const formatStart = CLIENT_SOURCE.indexOf('// #region diagnostics-format')
const formatEnd = CLIENT_SOURCE.indexOf('// #endregion diagnostics-format')
assert.ok(formatStart >= 0 && formatEnd > formatStart)
const clientFormat = new Function(
  `${CLIENT_SOURCE.slice(formatStart, formatEnd)}; return { formatTokens, formatExactTokens, formatCompactDuration, formatCacheHitPercent, normalizeSessionTokenUsage, deriveTranscriptStats }`,
)()

async function waitFor(predicate, timeoutMs = 10000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function connectedChat(t, prefix, store = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const state = join(root, 'fixture-state.json')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`] },
  })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'project' }], store)
  t.after(() => chat.dispose())
  const connected = await chat.connect(canonical)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  return { chat, project: canonical, store }
}

async function finishTurn(chat, text) {
  assert.equal(chat.send({ text }).ok, true)
  const answered = new Set()
  await waitFor(() => {
    const snap = chat.getSnapshot()
    if (snap.permission !== null && !answered.has(snap.permission.id)) {
      answered.add(snap.permission.id)
      const optionId = snap.permission.options?.[0]?.optionId ?? 'allow-once'
      assert.equal(chat.choosePermission(optionId, snap.permission.id).ok, true)
    }
    return snap.phase === 'ready'
  }, 15000, () => JSON.stringify(chat.getSnapshot().error))
}

test('normalizePromptUsage handles inclusive, exclusive and malformed ACP usage payloads', () => {
  // Inclusive inputTokens (Gemini/OpenAI style: inputTokens includes cachedReadTokens).
  assert.deepEqual(normalizePromptUsage({
    inputTokens: 1200,
    outputTokens: 84,
    thoughtTokens: 16,
    cachedReadTokens: 960,
    cachedWriteTokens: 0,
    totalTokens: 1300,
  }), {
    totalTokens: 1300,
    inputTokens: 1200,
    uncachedInputTokens: 240,
    outputTokens: 84,
    thoughtTokens: 16,
    cachedReadTokens: 960,
    cachedWriteTokens: 0,
  })

  // Exclusive inputTokens (Anthropic style: inputTokens excludes cachedReadTokens/cachedWriteTokens).
  assert.deepEqual(normalizePromptUsage({
    inputTokens: 100,
    outputTokens: 50,
    cachedReadTokens: 900,
    cachedWriteTokens: 50,
    totalTokens: 1100,
  }), {
    totalTokens: 1100,
    inputTokens: 100,
    uncachedInputTokens: 100,
    outputTokens: 50,
    thoughtTokens: null,
    cachedReadTokens: 900,
    cachedWriteTokens: 50,
  })

  // Agent omitted cache/thought fields: preserve null instead of inventing zeroes.
  assert.deepEqual(normalizePromptUsage({
    inputTokens: 500,
    outputTokens: 120,
    totalTokens: 620,
  }), {
    totalTokens: 620,
    inputTokens: 500,
    uncachedInputTokens: 500,
    outputTokens: 120,
    thoughtTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
  })

  assert.equal(normalizePromptUsage(null), null)
  assert.equal(normalizePromptUsage([]), null)
  assert.equal(normalizePromptUsage({ inputTokens: 'many', outputTokens: 1, totalTokens: 1 }), null)
  assert.equal(normalizePromptUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedReadTokens: -1 }), null)
})

test('client token and cache-hit formatters never round partial hits to 100%', () => {
  assert.equal(clientFormat.formatExactTokens(1300420), '1,300,420')
  assert.equal(clientFormat.formatExactTokens(-1), '—')
  assert.equal(clientFormat.formatCompactDuration(4230), '4.2s')
  assert.equal(clientFormat.formatCompactDuration(59960), '1m0s')
  assert.equal(clientFormat.formatCompactDuration(162000), '2m42s')
  assert.equal(clientFormat.formatCompactDuration(3660000), '1h1m')
  assert.equal(clientFormat.formatCompactDuration(0), null)

  assert.equal(clientFormat.formatCacheHitPercent(940, 1000), '94')
  assert.equal(clientFormat.formatCacheHitPercent(1000, 1000), '100')
  assert.equal(clientFormat.formatCacheHitPercent(9995, 10000), '99.95')
  assert.equal(clientFormat.formatCacheHitPercent(0, 0), null)
  assert.equal(clientFormat.formatCacheHitPercent(null, 1000), null)

  const summary = clientFormat.normalizeSessionTokenUsage({
    totalTokens: 1300,
    inputTokens: 1200,
    uncachedInputTokens: 240,
    outputTokens: 84,
    thoughtTokens: 16,
    cachedReadTokens: 960,
    cachedWriteTokens: 0,
  })
  assert.equal(summary.cacheHitPercent, '80')

  const noCacheSummary = clientFormat.normalizeSessionTokenUsage({
    totalTokens: 620,
    inputTokens: 500,
    uncachedInputTokens: 500,
    outputTokens: 120,
    thoughtTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
  })
  assert.equal(noCacheSummary.cacheHitPercent, null)
})

test('offline turns accumulate session tokenUsage, ignore malformed payloads, persist to history and reset on disconnect', async (t) => {
  const store = new ConversationStore(new MemoryKvTable())
  const { chat, project } = await connectedChat(t, 'agchat-session-usage-', store)

  assert.equal(chat.getSnapshot().tokenUsage, null)
  assert.deepEqual(chat.getSnapshot().sessionStats, { turns: 0, toolCalls: 0, durationMs: 0 })

  // Turn 1: malformed usage must be ignored rather than corrupting session totals.
  await finishTurn(chat, '/fixture-usage-bad')
  assert.equal(chat.getSnapshot().usage, null)
  assert.equal(chat.getSnapshot().tokenUsage, null)
  assert.equal(chat.getSnapshot().sessionStats.turns, 1)

  // Turn 2: normal scripted reply emits usage_update and PromptResponse.usage.
  await finishTurn(chat, 'First real usage turn')
  let snap = chat.getSnapshot()
  assert.deepEqual(snap.tokenUsage, {
    totalTokens: 1300,
    inputTokens: 1200,
    uncachedInputTokens: 240,
    outputTokens: 84,
    thoughtTokens: 16,
    cachedReadTokens: 960,
    cachedWriteTokens: 0,
    turnsWithUsage: 1,
  })
  assert.equal(snap.sessionStats.turns, 2)
  assert.ok(snap.sessionStats.durationMs >= 0)

  // Turn 3: accumulates cleanly across turns.
  await finishTurn(chat, 'Second real usage turn')
  snap = chat.getSnapshot()
  assert.deepEqual(snap.tokenUsage, {
    totalTokens: 2600,
    inputTokens: 2400,
    uncachedInputTokens: 480,
    outputTokens: 168,
    thoughtTokens: 32,
    cachedReadTokens: 1920,
    cachedWriteTokens: 0,
    turnsWithUsage: 2,
  })
  assert.equal(snap.sessionStats.turns, 3)

  // Persisted history preserves turn usage so read-only view and resume derive the same totals.
  const listed = await chat.listHistory(project)
  assert.equal(listed.ok, true)
  assert.equal(listed.value.conversations.length, 1)
  const historyId = listed.value.conversations[0].id

  assert.equal((await chat.disconnect()).ok, true)
  assert.equal(chat.getSnapshot().tokenUsage, null)
  assert.deepEqual(chat.getSnapshot().sessionStats, { turns: 0, toolCalls: 0, durationMs: 0 })

  const opened = await chat.openHistory(historyId)
  assert.equal(opened.ok, true)
  const viewed = clientFormat.deriveTranscriptStats(chat.getSnapshot().transcript)
  assert.equal(viewed.tokenUsage.totalTokens, 2600)
  assert.equal(viewed.tokenUsage.cachedReadTokens, 1920)
  assert.equal(viewed.tokenUsage.cacheHitPercent, '80')
  // `/fixture-usage-bad` produced no output or tools, so only the 2 non-empty turns are persisted.
  assert.equal(viewed.sessionStats.turns, 2)

  // Continuing from the viewed history seeds live session totals before the next turn.
  const resumed = await chat.resumeSession(undefined, undefined, historyId)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(chat.getSnapshot().tokenUsage.totalTokens, 2600)
  assert.equal(chat.getSnapshot().sessionStats.turns, 2)

  await finishTurn(chat, 'Third real usage turn after resume')
  assert.equal(chat.getSnapshot().tokenUsage.totalTokens, 3900)
  assert.equal(chat.getSnapshot().sessionStats.turns, 3)
})

test('ACP /usage command updates context without adding zero-token charges to tokenUsage', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agchat-acp-usage-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const canonical = realpathSync(project)
  const state = join(root, 'fixture-state.json')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, '--acp-usage'] },
  })
  const chat = new AntigravityChat(config, () => [{ path: canonical, title: 'project' }])
  t.after(() => chat.dispose())

  assert.equal((await chat.connect(canonical)).ok, true)
  assert.equal(chat.getSnapshot().commands.some(cmd => cmd.name === 'usage'), true)

  await finishTurn(chat, '/usage')
  let snap = chat.getSnapshot()
  assert.equal(snap.usage?.used, 1500)
  assert.equal(snap.usage?.size, 8192)
  assert.equal(snap.tokenUsage, null, 'zero-token local /usage reply must not initialize tokenUsage')
  assert.match(snap.transcript.findLast(entry => entry.kind === 'agent')?.text ?? '', /Session context: 1,500 \/ 8,192/)

  await finishTurn(chat, 'First real turn after /usage')
  snap = chat.getSnapshot()
  assert.equal(snap.tokenUsage?.totalTokens, 1300)
  assert.equal(snap.tokenUsage?.turnsWithUsage, 1)
})
