import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { apply, inject, listRegisteredWorkspaces } from '../index.js'
import { normalizeConfig } from '../host/config.js'

test('the host entry declares the Web server dependency', () => {
  assert.deepEqual(inject, ['webServer'])
})

test('the host entry mounts thirty routes and removes them on disposal', async () => {
  const routes = new Map()
  const authPolicies = new Map()
  const cleanups = []
  const ctx = {
    effect(run) {
      cleanups.push(run())
      return () => {}
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        authPolicies.set(route.path, route.auth)
        return () => { routes.delete(route.path) }
      },
    },
  }
  apply(ctx, { mode: 'offline' })
  assert.equal(routes.size, 30)
  for (const [path, auth] of authPolicies) {
    assert.equal(auth, 'required', `route ${path} must declare auth: 'required'`)
  }
  assert.deepEqual([...routes.keys()].sort(), [
    '/dsh-antigravity-chat/cancel',
    '/dsh-antigravity-chat/cli-update',
    '/dsh-antigravity-chat/cli-update/check',
    '/dsh-antigravity-chat/cli-update/install',
    '/dsh-antigravity-chat/config-option',
    '/dsh-antigravity-chat/connect',
    '/dsh-antigravity-chat/diagnostics',
    '/dsh-antigravity-chat/disconnect',
    '/dsh-antigravity-chat/elicitation',
    '/dsh-antigravity-chat/fork',
    '/dsh-antigravity-chat/handoff',
    '/dsh-antigravity-chat/history',
    '/dsh-antigravity-chat/history/close',
    '/dsh-antigravity-chat/history/delete',
    '/dsh-antigravity-chat/history/open',
    '/dsh-antigravity-chat/permission',
    '/dsh-antigravity-chat/plugin-update',
    '/dsh-antigravity-chat/plugin-update/check',
    '/dsh-antigravity-chat/plugin-update/install',
    '/dsh-antigravity-chat/release-notes',
    '/dsh-antigravity-chat/rename',
    '/dsh-antigravity-chat/resume',
    '/dsh-antigravity-chat/select-slot',
    '/dsh-antigravity-chat/select-workspace',
    '/dsh-antigravity-chat/send',
    '/dsh-antigravity-chat/sessions',
    '/dsh-antigravity-chat/settings',
    '/dsh-antigravity-chat/settings/discover',
    '/dsh-antigravity-chat/state',
    '/dsh-antigravity-chat/usage',
  ])
  for (const cleanup of cleanups) await cleanup()
  assert.equal(routes.size, 0)
})

test('a missing storage domain keeps the plugin mounted and only costs durability', async () => {
  const routes = new Map()
  const cleanups = []
  const warnings = []
  const ctx = {
    get: () => undefined,
    logger: { warn: message => warnings.push(message) },
    effect(run) {
      cleanups.push(run())
      return () => {}
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  assert.doesNotThrow(() => apply(ctx, { mode: 'offline' }))
  await Promise.resolve()
  assert.equal(routes.size, 30)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /stays in memory/)
  for (const cleanup of cleanups) await cleanup()
})

test('a rejecting storage domain never throws from apply and is backed by memory', async () => {
  const routes = new Map()
  const cleanups = []
  const warnings = []
  const ctx = {
    get: () => ({ open: async () => { throw new Error('backend unavailable') } }),
    logger: { warn: message => warnings.push(message) },
    effect(run) {
      cleanups.push(run())
      return () => {}
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  assert.doesNotThrow(() => apply(ctx, { mode: 'offline' }))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(routes.size, 30)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /could not open the history domain|storageDomain is unavailable/)
  for (const cleanup of cleanups) await cleanup()
})

test('config defaults keep real connections off and leave the launch target unset', () => {
  const config = normalizeConfig(undefined)
  assert.equal(config.mode, 'setup')
  assert.equal(config.real.enabled, false)
  assert.equal(config.real.command, null)
  assert.equal(config.sessionWorkingDirectory, null)
  assert.equal(config.maxAttachmentBytes, 262144)
  assert.equal(config.teardownTimeoutMs, 5000)
  assert.equal(config.idleTimeoutMs, 1800000)
  assert.match(config.offlineScript, /fixtures[/\\]offline-acp-agent\.mjs$/)

  const capped = normalizeConfig({ maxAttachmentBytes: 99999999, idleTimeoutMs: 0 })
  assert.equal(capped.maxAttachmentBytes, 20 * 1024 * 1024)
  assert.equal(capped.idleTimeoutMs, 0)
  assert.equal(normalizeConfig({ idleTimeoutMs: 10 }).idleTimeoutMs, 50)
  const real = normalizeConfig({ mode: 'real', real: { enabled: true, command: 'agent' } })
  assert.equal(real.mode, 'real')
  assert.equal(real.real.command, 'agent')
  // A typo must not silently enable the stand-in or a real program.
  assert.equal(normalizeConfig({ mode: 'weird' }).mode, 'setup')
  assert.equal(normalizeConfig({ mode: 'offline' }).mode, 'offline')
  assert.equal(normalizeConfig({ mode: 'setup' }).mode, 'setup')
  assert.match(
    readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'),
    /^\s+mode: setup$/m,
    'the bundled patch must start a fresh install in setup',
  )
})

test('workspace discovery reads both legacy path records and v3 environment-backed records', async () => {
  assert.deepEqual(listRegisteredWorkspaces(undefined), [])
  assert.deepEqual(listRegisteredWorkspaces({ list() { throw new Error('not started') } }), [])

  // Legacy DSH workspace entries carry `path` directly.
  assert.deepEqual(listRegisteredWorkspaces({
    list: () => [
      { path: '/workspace/legacy-a', title: 'Legacy A' },
      { path: '/workspace/legacy-b' },
      { path: '' },
    ],
  }), [
    { path: '/workspace/legacy-a', title: 'Legacy A' },
    { path: '/workspace/legacy-b' },
  ])

  // DSH 0.4+ workspace entries store directories on `registry.environments`.
  const v3Registry = {
    list: () => [
      { id: 'ws-1', defaultEnvironmentId: 'env-1', title: 'Alpha' },
      { id: 'ws-broken', defaultEnvironmentId: 'env-missing', title: 'Missing' },
      { id: 'ws-2', defaultEnvironmentId: 'env-2', title: '' },
    ],
    environments: {
      mainDirectory(id) {
        if (id === 'env-1') return '/workspace/alpha'
        if (id === 'env-2') return '/workspace/beta'
        throw new Error(`no environment ${id}`)
      },
    },
  }
  assert.deepEqual(listRegisteredWorkspaces(v3Registry), [
    { path: '/workspace/alpha', title: 'Alpha' },
    { path: '/workspace/beta' },
  ])

  // Fallback when only `environments.get()` is present.
  assert.deepEqual(listRegisteredWorkspaces({
    list: () => [{ id: 'ws-3', defaultEnvironmentId: 'env-3', title: 'Gamma' }],
    environments: {
      get: id => id === 'env-3' ? { id, resources: [{ kind: 'dir', path: '/workspace/gamma' }] } : undefined,
    },
  }), [
    { path: '/workspace/gamma', title: 'Gamma' },
  ])

  // End-to-end check through `apply()` -> `/dsh-antigravity-chat/state`.
  const routes = new Map()
  const cleanups = []
  const ctx = {
    get: name => name === 'workspaceRegistry' ? v3Registry : undefined,
    effect(run) {
      cleanups.push(run())
      return () => {}
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  apply(ctx, { mode: 'offline' })
  try {
    let payload = ''
    await routes.get('/dsh-antigravity-chat/state')({
      method: 'GET',
      url: '/dsh-antigravity-chat/state',
      headers: {},
    }, {
      writeHead() {},
      end(body) { payload = String(body ?? '') },
    })
    const parsed = JSON.parse(payload)
    const paths = parsed.value.projects.map(project => project.path)
    assert.ok(paths.includes('/workspace/alpha'))
    assert.ok(paths.includes('/workspace/beta'))
  } finally {
    for (const cleanup of cleanups) await cleanup()
  }
})
