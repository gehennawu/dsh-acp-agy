/**
 * Offline ACP URL elicitation tests.
 *
 * These tests use only the bundled stand-in agent and the plugin's own host
 * classes. They pin the actual ACP v1 contract for URL mode (capability,
 * request shape, consent response without content, the separate
 * `elicitation/complete` notification), the HTTPS-only address validation and
 * the client card's explicit-open contract. No real agy process, network,
 * browser or deployment is involved.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat, normalizeElicitationRequest, normalizeElicitationUrl } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Wait until a predicate holds.
 * @param {() => unknown} predicate - condition.
 * @param {number} [timeoutMs] - deadline.
 * @param {() => unknown} [describe] - failure context.
 * @returns {Promise<unknown>} the truthy predicate value.
 */
async function waitFor(predicate, timeoutMs = 10000, describe = () => '') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`condition was not met: ${String(describe())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Create one connected chat against the offline stand-in.
 * @param {import('node:test').TestContext} t - test context.
 * @param {string} prefix - temp prefix.
 * @returns {Promise<{chat: AntigravityChat, trace: string}>} chat facts.
 */
async function connectedChat(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const trace = join(root, 'trace.jsonl')
  const state = join(root, 'state.json')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`] },
  })
  const chat = new AntigravityChat(config)
  t.after(() => chat.dispose())
  const connected = await chat.connect()
  assert.equal(connected.ok, true, JSON.stringify(connected))
  return { chat, trace }
}

/**
 * Read the newest agent transcript entry.
 * @param {AntigravityChat} chat - connected chat.
 * @returns {object} newest agent entry.
 */
function lastAgent(chat) {
  return [...chat.getSnapshot().transcript].reverse().find(entry => entry.kind === 'agent')
}

test('normalizeElicitationUrl accepts only an absolute HTTPS address without credentials', () => {
  const target = normalizeElicitationUrl('HTTPS://Agent.Example.Test:8443/connect?x=1#frag')
  assert.equal(target.url, 'https://agent.example.test:8443/connect?x=1#frag')
  assert.equal(target.host, 'agent.example.test:8443')
  assert.equal(target.hostname, 'agent.example.test')
  assert.equal(target.suspicious, false)

  // A hidden or lower-cased scheme still normalizes to HTTPS.
  assert.equal(normalizeElicitationUrl('https://example.test').url, 'https://example.test/')

  for (const unsafe of [
    'http://example.test/connect',
    'ftp://example.test/file',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    '//example.test/connect',
    '/relative/connect',
    'https://user:pass@example.test/connect',
    'https://user@example.test/connect',
    ' https://example.test/connect',
    'https://exa\u0000mple.test/connect',
    'https://example.test/\u202eevil',
    'https://example.test/connect\n',
    '',
    null,
    42,
  ]) {
    assert.equal(normalizeElicitationUrl(unsafe), null, `expected null for ${String(unsafe)}`)
  }

  const punycode = normalizeElicitationUrl('https://xn--e1afmkfd.example.test/connect')
  assert.equal(punycode.suspicious, true)
  assert.equal(punycode.hostname, 'xn--e1afmkfd.example.test')

  assert.equal(normalizeElicitationUrl(`https://example.test/${'a'.repeat(3000)}`), null)
})

test('normalizeElicitationRequest implements the URL-mode schema and keeps form mode unchanged', () => {
  const card = normalizeElicitationRequest({
    requestId: 12,
    mode: 'url',
    elicitationId: 'github-oauth-001',
    url: 'https://agent.example.com/connect?elicitationId=github-oauth-001',
    message: '  Please authorize access to your repositories.  ',
  })
  assert.deepEqual(card, {
    mode: 'url',
    message: 'Please authorize access to your repositories.',
    title: null,
    description: null,
    toolCallId: null,
    elicitationId: 'github-oauth-001',
    url: 'https://agent.example.com/connect?elicitationId=github-oauth-001',
    host: 'agent.example.com',
    hostname: 'agent.example.com',
    suspicious: false,
    completed: false,
  })

  // `message`, `elicitationId` and `url` are required by the schema.
  const valid = {
    mode: 'url',
    elicitationId: 'id-1',
    url: 'https://example.test/connect',
    message: 'Continue in the browser.',
  }
  // `message` is required but may be an empty string.
  assert.equal(normalizeElicitationRequest({ ...valid, message: '' }).message, '')
  assert.equal(normalizeElicitationRequest({ ...valid, message: undefined }), null)
  assert.equal(normalizeElicitationRequest({ ...valid, elicitationId: '' }), null)
  assert.equal(normalizeElicitationRequest({ ...valid, url: 'http://example.test/connect' }), null)
  assert.equal(normalizeElicitationRequest({ ...valid, url: 'https://user:pass@example.test/x' }), null)
  // The opaque id must not be truncated, or completion could never match.
  assert.equal(normalizeElicitationRequest({ ...valid, elicitationId: 'i'.repeat(600) }), null)

  // Form mode still normalizes exactly as before, and URL-only fields are ignored.
  const form = normalizeElicitationRequest({
    mode: 'form',
    message: 'Pick one',
    requestedSchema: {
      type: 'object',
      required: ['choice'],
      properties: { choice: { type: 'string', enum: ['a', 'b'] } },
    },
  })
  assert.equal(form.mode, 'form')
  assert.equal(form.fields[0].kind, 'single_select')
  assert.equal(form.fields[0].options[1].value, 'b')
  assert.equal(normalizeElicitationRequest({ mode: 'form', message: '', requestedSchema: {} }), null)
  assert.equal(normalizeElicitationRequest({ mode: 'other', message: 'x' }), null)
})

test('URL elicitation advertises both modes and keeps consent separate from completion', async t => {
  const { chat, trace } = await connectedChat(t, 'dsh-acp-url-')

  const init = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(line => line.method === 'initialize')
  assert.deepEqual(init.params.clientCapabilities.elicitation, { form: {}, url: {} })

  assert.equal(chat.send({ text: '/fixture-elicitation-url' }).ok, true)
  await waitFor(() => chat.getSnapshot().elicitation !== null, 10000, () => JSON.stringify(chat.getSnapshot()))
  const pending = chat.getSnapshot().elicitation
  assert.equal(pending.mode, 'url')
  assert.equal(pending.elicitationId, 'url-oauth-001')
  assert.equal(pending.url, 'https://agent.example.test/connect?elicitationId=url-oauth-001')
  assert.equal(pending.host, 'agent.example.test')
  assert.equal(pending.completed, false)
  assert.equal(pending.fields, undefined)

  // A stale click cannot consent to the current card, and handoff stays busy.
  assert.equal(chat.answerElicitation({ requestId: 'elicitation-wrong', action: 'accept' }).ok, false)
  assert.equal((await chat.handoff()).error.code, 'busy')

  const accepted = chat.answerElicitation({ requestId: pending.id, action: 'accept' })
  assert.equal(accepted.ok, true)
  assert.equal(chat.getSnapshot().elicitation, null)

  // The explicit action is recorded as "opened", not "completed": completion
  // only comes from the matching `elicitation/complete` notification.
  const opened = lastAgent(chat).elicitations[0]
  assert.equal(opened.mode, 'url')
  assert.equal(opened.action, 'accept')
  assert.equal(opened.reason, 'user-opened')
  assert.equal(opened.host, 'agent.example.test')
  assert.equal(opened.completed, false)

  await waitFor(() => chat.getSnapshot().phase === 'ready', 15000, () => JSON.stringify(chat.getSnapshot().error))
  const turn = lastAgent(chat)
  // The wire response for URL mode is exactly `{action:"accept"}`, with no
  // content and no URL echoed back.
  assert.match(turn.text, /URL elicitation result: \{"action":"accept"\}/)
  assert.equal(turn.elicitations.length, 1)
  assert.equal(turn.elicitations[0].completed, true)
  assert.equal(turn.elicitations[0].host, 'agent.example.test')
})

test('a completion that matches a waiting card is recorded without answering it', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-url-early-')
  assert.equal(chat.send({ text: '/fixture-elicitation-url-early' }).ok, true)
  await waitFor(() => chat.getSnapshot().elicitation !== null, 10000)
  const pending = chat.getSnapshot().elicitation
  assert.equal(pending.completed, false)

  // The stand-in sends the matching completion before the user acts.
  await waitFor(() => chat.getSnapshot().elicitation?.completed === true, 10000)
  assert.equal(chat.getSnapshot().elicitation.id, pending.id)

  const accepted = chat.answerElicitation({ requestId: pending.id, action: 'accept' })
  assert.equal(accepted.ok, true)
  // The explicit answer still happens, and its receipt already knows the
  // external interaction completed.
  assert.equal(lastAgent(chat).elicitations[0].completed, true)
  assert.equal(lastAgent(chat).elicitations[0].reason, 'user-opened')
  await waitFor(() => chat.getSnapshot().phase === 'ready', 15000)
})

test('a matching completion cannot mark an explicitly declined URL as completed', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-url-decline-')
  assert.equal(chat.send({ text: '/fixture-elicitation-url-decline' }).ok, true)
  await waitFor(() => chat.getSnapshot().elicitation !== null, 10000)
  const pending = chat.getSnapshot().elicitation
  assert.equal(pending.mode, 'url')

  const declined = chat.answerElicitation({ requestId: pending.id, action: 'decline' })
  assert.equal(declined.ok, true)
  const receipt = lastAgent(chat).elicitations[0]
  assert.equal(receipt.action, 'decline')
  assert.equal(receipt.reason, 'user-declined')
  assert.equal(receipt.completed, false)

  await waitFor(() => chat.getSnapshot().phase === 'ready', 15000)
  assert.equal(lastAgent(chat).elicitations[0].completed, false)
  assert.match(lastAgent(chat).text, /URL elicitation result: \{"action":"decline"\}/)
})

test('an insecure http URL is refused on the wire instead of becoming a card', async t => {
  const { chat } = await connectedChat(t, 'dsh-acp-url-insecure-')
  assert.equal(chat.send({ text: '/fixture-elicitation-url-insecure' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready', 15000, () => JSON.stringify(chat.getSnapshot().error))
  assert.equal(chat.getSnapshot().elicitation, null)
  assert.match(lastAgent(chat).text, /Insecure URL result: \{"code":-32602/)
  assert.equal(lastAgent(chat).elicitations.length, 0)
})

test('the URL card shows the full hostname and opens only from an explicit click', () => {
  const regionStart = SOURCE.indexOf('function elicitationHttpsUrl')
  const regionEnd = SOURCE.indexOf('function ElicitationCard')
  assert.ok(regionStart > 0, 'client.js must define elicitationHttpsUrl')
  assert.ok(regionEnd > regionStart, 'elicitationHttpsUrl must live with the elicitation card code')

  // The URL card is a distinct branch, and the address must pass HTTPS.
  assert.match(SOURCE, /if \(elicitation\.mode === 'url'\) \{/)
  assert.match(SOURCE, /parsed\.protocol !== 'https:'/)
  assert.match(SOURCE, /parsed\.username !== '' \|\| parsed\.password !== ''/)
  // Navigating is a separate user action and cannot acknowledge the request.
  assert.match(SOURCE, /href, target: '_blank', rel: 'noopener noreferrer'/)
  assert.match(SOURCE, /onClick: \(\) => respond\(\{ action: 'accept' \}\),\s*\}, t\('elicitation\.url\.continue'\)\)/)
  // No automatic open, fetch, probe or callback relay is introduced.
  assert.doesNotMatch(SOURCE, /fetch\(href/)
  assert.doesNotMatch(SOURCE, /fetch\(elicitation\.url/)
  assert.doesNotMatch(SOURCE, /useEffect\(\(\) => \{[^}]*window\.open/s)
  // The full hostname and full address are rendered, not ellipsized.
  assert.match(SOURCE, /dsh-agchat-elicitation-host/)
  assert.match(SOURCE, /dsh-agchat-elicitation-address/)
  assert.match(SOURCE, /\.dsh-agchat-elicitation-host \{[^}]*overflow-wrap:anywhere/)
  assert.match(SOURCE, /\.dsh-agchat-elicitation-address \{[^}]*white-space:normal/)
  assert.doesNotMatch(SOURCE, /\.dsh-agchat-elicitation-host \{[^}]*text-overflow:ellipsis/)
  assert.doesNotMatch(SOURCE, /\.dsh-agchat-elicitation-address \{[^}]*text-overflow:ellipsis/)
  // Opened and completed receipts stay distinguishable.
  assert.match(SOURCE, /receipt\.completed === true/)
  assert.match(SOURCE, /t\('elicitation\.url\.opened'\)/)
  assert.match(SOURCE, /t\('elicitation\.url\.completed'\)/)
  assert.match(SOURCE, /t\('elicitation\.url\.punycode'\)/)
})
