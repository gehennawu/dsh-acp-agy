import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { MAX_COMMANDS, normalizeCommands } from '../host/commands.js'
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

test('an agent command list becomes the bounded sidebar contract', () => {
  const normalized = normalizeCommands([
    { name: ' plan ', description: '  Create a plan\nnow ', input: { hint: ' goal  text ' } },
    { name: '/review', description: 'Review code' },
    { name: '/review', description: 'Duplicate name' },
    { name: 'no-description' },
    { name: 'bad-hint', description: 'x', input: { hint: 42 } },
    { name: '   ', description: 'blank' },
    { name: 'has space', description: 'not one token' },
    { name: 'has/slash', description: 'not one token' },
    { description: 'missing name' },
    null,
    'plan',
  ])
  assert.deepEqual(normalized, [
    { name: 'plan', description: 'Create a plan now', hint: 'goal text' },
    { name: 'review', description: 'Review code', hint: null },
    { name: 'no-description', description: '', hint: null },
    { name: 'bad-hint', description: 'x', hint: null },
  ])
  assert.deepEqual(normalizeCommands([]), [])
  for (const raw of [undefined, null, {}, 'plan', 42]) assert.deepEqual(normalizeCommands(raw), [])
})

test('command count and text lengths stay bounded', () => {
  const many = Array.from({ length: MAX_COMMANDS + 5 }, (_, index) => ({
    name: `cmd-${index}`,
    description: 'd'.repeat(2000),
    input: { hint: 'h'.repeat(1000) },
  }))
  const bounded = normalizeCommands(many)
  assert.equal(bounded.length, MAX_COMMANDS)
  assert.equal(bounded[0].description.length, 500)
  assert.equal(bounded[0].hint?.length, 300)
  assert.deepEqual(normalizeCommands([{ name: 'n'.repeat(5000), description: 'too long' }]), [])
  assert.deepEqual(normalizeCommands([{ name: 'n'.repeat(80), description: 'ok' }]), [
    { name: 'n'.repeat(80), description: 'ok', hint: null },
  ])
})

test('the offline session announces, replaces, clears and resets commands', async t => {
  const chat = new AntigravityChat(normalizeConfig({ mode: 'offline' }))
  t.after(() => { chat.dispose() })

  const connected = await chat.connect()
  assert.equal(connected.ok, true, JSON.stringify(connected))
  // The fixture announces before its session/new response, so a client that
  // drops the notification while the session id is unknown shows nothing here.
  assert.deepEqual(chat.getSnapshot().commands, [
    { name: 'fixture-plan', description: 'Draft a scripted plan', hint: 'goal to plan' },
    { name: 'fixture-review', description: 'Review the current scripted change', hint: null },
  ])

  assert.equal(chat.send({ text: 'hello' }).ok, true)
  await waitFor(() => chat.getSnapshot().commands.some(item => item.name === 'fixture-status'))
  assert.deepEqual(chat.getSnapshot().commands.map(item => item.name), ['fixture-status', 'fixture-clear'])
  assert.equal(chat.getSnapshot().commands[0].hint, 'area to inspect')
  assert.equal(chat.getSnapshot().commands[1].hint, null)

  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal(chat.choosePermission('reject-once').ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.deepEqual(chat.getSnapshot().commands.map(item => item.name), ['fixture-status', 'fixture-clear'])

  chat.disconnect()
  assert.deepEqual(chat.getSnapshot().commands, [])

  assert.equal((await chat.connect()).ok, true)
  assert.deepEqual(chat.getSnapshot().commands.map(item => item.name), ['fixture-plan', 'fixture-review'])

  assert.equal(chat.send({ text: '/fixture-clear' }).ok, true)
  await waitFor(() => chat.getSnapshot().commands.length === 0)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  assert.deepEqual(chat.getSnapshot().commands, [])
})
