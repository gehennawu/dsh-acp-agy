import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { anyRouterKey } from '../host/anyrouter.js'
import { describeLaunch, normalizeConfig, supportsMultiSession } from '../host/config.js'
import { AntigravityChat } from '../host/chat.js'
import { AgentProcessGate } from '../host/process-gate.js'
import { createSettings } from '../host/settings.js'
import { redact } from '../host/redact.js'

test('dedicated key must be a private, single-line regular file', { skip: process.platform !== 'linux' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-key-'))
  t.after(() => rmSync(home, { recursive: true }))
  const dir = join(home, '.config', 'dsh-acp-agy')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'anyrouter.key')
  assert.equal(anyRouterKey(home), null)
  writeFileSync(path, 'GEMINI_API_KEY=fixture\n', { mode: 0o600 })
  assert.equal(anyRouterKey(home), 'fixture')
  chmodSync(path, 0o644)
  assert.equal(anyRouterKey(home), null)
  chmodSync(path, 0o600)
  writeFileSync(path, 'GEMINI_API_KEY=fixture\nOTHER=extra')
  assert.equal(anyRouterKey(home), null)
  rmSync(path)
  writeFileSync(path + '.other', 'GEMINI_API_KEY=fixture', { mode: 0o600 })
  symlinkSync(path + '.other', path)
  assert.equal(anyRouterKey(home), null)
})

test('switch only persists opt-in and scopes relay credentials to real ACP', async () => {
  let row = { mode: 'real', real: { command: '/fixture/agy', enabled: true } }
  let key = null
  const readRelayKey = () => key
  const settings = createSettings({ config: normalizeConfig(row), entry: {}, platform: 'linux', readRelayKey,
    getEditor: () => ({ edit: (_, change) => { row = change(row) } }), chat: { withSettingsEdit: fn => fn() } })
  const form = { ...settings.read().value, anyRouter: true }
  assert.equal((await settings.save(form)).error.code, 'relay-key-missing')
  key = 'fixture-key'
  assert.equal((await settings.save(form)).value.anyRouter, true)
  assert.ok(!JSON.stringify([row, settings.read()]).includes(key))
  const launch = describeLaunch(normalizeConfig(row), { readRelayKey })
  assert.equal(supportsMultiSession(normalizeConfig(row), '1.6.4'), false)
  assert.deepEqual(launch.args, ['--settings', '{"modelProvider":"gemini"}', 'acp'])
  assert.equal(launch.env.GEMINI_API_KEY, key)
  assert.equal(launch.env.GOOGLE_GEMINI_BASE_URL, 'https://anyrouter.top')
  key = null
  assert.throws(() => describeLaunch(normalizeConfig(row), { readRelayKey }), { code: 'relay-key-missing' })
  assert.equal((await settings.save({ ...form, anyRouter: false })).ok, true)
  assert.deepEqual(describeLaunch(normalizeConfig(row), { readRelayKey }).args, ['acp', '--process-per-session'])
  for (const text of ['GEMINI_API_KEY=fixture', 'x-goog-api-key: fixture', 'https://example.org/?key=fixture']) {
    assert.ok(!redact(text).includes('fixture'))
  }
})

for (const [scenario, args, expected] of [
  ['accepted', ['--require-key'], null],
  ['not advertised', [], 'relay-auth-unsupported'],
  ['rejected', ['--require-key', '--reject-key'], 'relay-auth-failed'],
  ['negative result', ['--require-key', '--bad-key-result'], 'relay-auth-failed'],
]) test(`relay ACP authentication: ${scenario}`, async t => {
  const fixture = normalizeConfig({ mode: 'offline', offline: { args } })
  const config = normalizeConfig({ mode: 'real', real: { enabled: true, command: '/invalid/fixture-only', anyRouter: true } })
  const chat = new AntigravityChat(config, undefined, null, null, null, null, new AgentProcessGate(), null, process.platform, null,
    () => describeLaunch(fixture))
  t.after(() => chat.dispose())
  const result = await chat.connect()
  assert.equal(result.error?.code ?? null, expected)
  assert.equal(chat.getSnapshot().relayAuth, expected ? 'failed' : 'accepted')
  assert.equal(chat.getSnapshot().sessionId === null, !!expected)
  assert.ok(!JSON.stringify(result).includes('fixture-private'))
})
