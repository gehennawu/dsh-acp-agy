import test from 'node:test'
import assert from 'node:assert/strict'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { AgentProcessGate } from '../host/process-gate.js'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installPageRefresh, reloadWhenIdle } from '../host/dev-reload.js'

const applied = { pending: [], warnings: [] }
const offline = () => new AntigravityChat(normalizeConfig({ mode: 'offline' }))

test('only an owner boot publishes the new client before graph capture and coalesces host reloads', async t => {
  const prefix = join(realpathSync(tmpdir()), 'agy-refresh-')
  const dir = mkdtempSync(prefix)
  t.after(() => {
    assert.ok(realpathSync(dir) === dir && dir.startsWith(prefix))
    rmSync(dir, { recursive: true })
  })
  const root = join(dir, 'plugin')
  mkdirSync(join(dir, '.git'))
  for (const sub of ['host', 'scripts', 'src']) mkdirSync(join(root, sub), { recursive: true })
  const put = (file, text) => writeFileSync(join(root, file), text)
  put('package.json', '{"type":"module"}')
  put('index.js', 'export function apply() {}')
  put('src/markdown.js', 'one')
  put('src/markdown-entry.js', '')
  put('scripts/build-markdown.mjs', `import fs from 'node:fs';fs.copyFileSync('src/markdown.js','client.markdown.js');fs.appendFileSync('client.js',';')`)
  const path = join(root, 'client.js')
  put('client.js', 'void 0')
  put('client.images.js', 'void 0')
  let baseline = { path, ...statSync(path) }, render, count = 0, reloads = 0
  const modules = { artifactBaseline: () => baseline, rebuilt() { baseline = { path, ...statSync(path) }; count++ } }
  const hmr = { runExclusive: fn => fn(), reconcileProfile() { reloads++; return applied } }
  const ctx = {
    get: key => ({ clientModules: modules, hmr })[key],
    on(event, fn, options) {
      assert.equal(event, 'webserver/index-inject')
      assert.equal(options.prepend, true)
      render = kind => fn([], { principal: { kind } })
      return () => {}
    },
  }
  const chat = offline()
  t.after(() => chat.dispose())
  const stop = installPageRefresh(ctx, chat, root, new AgentProcessGate(), () => true)
  render('guest')
  assert.equal(count, 0)
  render('owner')
  render('owner')
  assert.equal(count, 1)
  put('src/markdown.js', 'two updated')
  put('index.js', 'export function apply() { return 1 }')
  assert.equal(reloads, 0)
  render('owner')
  assert.equal(readFileSync(join(root, 'client.markdown.js'), 'utf8'), 'two updated')
  assert.equal(count, 2)
  render('owner')
  await t.waitFor(() => reloads === 1)
  put('client.images.js', 'void 12345')
  render('owner')
  render('owner')
  assert.equal(count, 3, 'changing only the image chunk publishes one new client generation')
  stop()
  put('client.js', 'void 1234')
  render('owner')
  assert.equal(count, 3)
})

test('development reload defers for a connected offline child and retries after exit', async t => {
  const chat = offline()
  t.after(() => chat.dispose())
  const gate = new AgentProcessGate()
  const reload = () => reloadWhenIdle(chat, gate, () => applied)
  const connecting = chat.connect(process.cwd())
  assert.notEqual(await reload(), 'applied')
  assert.equal((await connecting).ok, true)
  assert.notEqual(await reload(), 'applied')
  assert.equal(chat.getProcessActive(), true)
  chat.disconnect()
  await t.waitFor(async () => (await reload()) === 'applied', { timeout: 5000 })
})

test('uncertain occupancy fails closed and a failed reload releases both locks', async t => {
  const chat = offline()
  t.after(() => chat.dispose())
  let occupancy = 'unavailable'
  const gate = new AgentProcessGate(() => occupancy)
  assert.equal(await reloadWhenIdle(chat, gate, assert.fail), 'process-check-unavailable')
  occupancy = 'busy'
  assert.equal(await reloadWhenIdle(chat, gate, assert.fail), 'busy')
  occupancy = 'clear'
  await assert.rejects(reloadWhenIdle(chat, gate, async () => {
    assert.equal(gate.held, true)
    assert.equal((await chat.connect(process.cwd())).ok, false)
    throw Error('reload failed')
  }), /reload failed/)
  assert.equal(gate.held, false)
  assert.equal(await reloadWhenIdle(chat, gate, () => applied), 'applied')
  assert.equal(await reloadWhenIdle(chat, gate, () => ({ ...applied, pending: [{}] })), 'check-host')
})
