import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

/**
 * Explicit native-session contract tests.
 *
 * The Host validates the workspace roots and native session identity before
 * it resumes a session. Every child here is the bundled offline stand-in;
 * no real agent or account is involved.
 */

/**
 * Create one isolated fixture root.
 * @param {string} prefix - temp directory prefix.
 * @returns {string} real temporary directory.
 */
function fixtureRoot(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/**
 * Create one project directory under a fixture root.
 * @param {string} root - fixture root.
 * @param {string} name - directory name.
 * @returns {string} canonical project path.
 */
function projectDirectory(root, name) {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return realpathSync(path)
}

/**
 * Build an offline config that isolates fixture history and trace output.
 * @param {string} root - fixture root.
 * @param {string[]} [extra] - extra fixture arguments.
 * @returns {{config: object, state: string, trace: string}} config and fixture files.
 */
function offlineFixture(root, extra = []) {
  const state = join(root, 'fixture-state.json')
  const trace = join(root, 'fixture-trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${state}`, `--trace=${trace}`, ...extra] },
  })
  return { config, state, trace }
}

/**
 * Build the workspace registry seam for one chat object.
 * @param {Array<{path: string, title?: string}>} projects - registered projects.
 * @returns {() => Array<{path: string, title: string}>} workspace list.
 */
function workspaces(projects) {
  return () => projects.map(project => ({ path: project.path, title: project.title ?? 'Project' }))
}

/**
 * Serve the registered chat routes over a real HTTP listener.
 * @param {AntigravityChat} chat - chat state machine.
 * @param {object} config - normalized config.
 * @returns {Promise<{post: Function, get: Function, close: Function}>} running app.
 */
async function startApp(chat, config) {
  const routes = new Map()
  const dispose = registerChatRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }, chat, config)
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const handler = routes.get(path)
    if (handler === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}${ROUTE_BASE}`
  return {
    async post(path, body = {}) {
      const response = await fetch(`${base}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return response.json()
    },
    async get(path) {
      return (await fetch(`${base}/${path}`)).json()
    },
    async close() {
      dispose()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(() => resolve()))
      chat.dispose()
    },
  }
}

/**
 * Read the request messages recorded by the stand-in.
 * @param {string} path - trace file path.
 * @returns {Array<{method: string}>} traced requests.
 */
function tracedRequests(path) {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line))
      .filter(entry => entry.type === 'request')
  } catch {
    return []
  }
}

test('confirmed workspace roots are listed, must be forwarded unchanged, and never replay history', async t => {
  const root = fixtureRoot('dsh-acp-native-roots-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = projectDirectory(root, 'alpha')
  const beta = projectDirectory(root, 'beta')
  const { config, trace } = offlineFixture(root, ['--additional-directories'])
  const registered = workspaces([{ path: alpha }, { path: beta }])

  const creator = new AntigravityChat(config, registered)
  const created = await creator.connect(alpha, { additionalDirectories: [beta] })
  assert.equal(created.ok, true, JSON.stringify(created))
  const sessionId = creator.getSnapshot().sessionId
  assert.equal(typeof sessionId, 'string')
  creator.disconnect()
  creator.dispose()
  writeFileSync(trace, '')

  const chat = new AntigravityChat(config, registered)
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const listed = await app.post('sessions', { directory: alpha })
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.equal(listed.value.canResume, true)
  const row = listed.value.sessions.find(item => item.id === sessionId)
  assert.ok(row, 'the created session is listed for its project')
  assert.deepEqual(row.additionalDirectories, [beta])

  const omitted = await app.post('resume', { directory: alpha, sessionId })
  assert.equal(omitted.ok, false)
  assert.equal(omitted.error.code, 'additional-directories-changed')

  const emptied = await app.post('resume', { directory: alpha, sessionId, additionalDirectories: [] })
  assert.equal(emptied.ok, false)
  assert.equal(emptied.error.code, 'additional-directories-changed')

  const resumed = await app.post('resume', { directory: alpha, sessionId, additionalDirectories: [beta] })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.sessionId, sessionId)
  assert.deepEqual(resumed.value.additionalDirectories, [beta])

  const methods = tracedRequests(trace).map(entry => entry.method)
  assert.ok(methods.includes('session/resume'), 'the explicit continue uses session/resume')
  assert.equal(methods.includes('session/load'), false, 'a continue never replays history via session/load')
  assert.equal(methods.includes('session/new'), false, 'a continue never falls through to a new session')
})

test('a session whose roots are no longer registered is listed as unusable and cannot be resumed', async t => {
  const root = fixtureRoot('dsh-acp-native-null-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = projectDirectory(root, 'alpha')
  const beta = projectDirectory(root, 'beta')
  const { config } = offlineFixture(root, ['--additional-directories'])

  const creator = new AntigravityChat(config, workspaces([{ path: alpha }, { path: beta }]))
  const created = await creator.connect(alpha, { additionalDirectories: [beta] })
  assert.equal(created.ok, true, JSON.stringify(created))
  const sessionId = creator.getSnapshot().sessionId
  creator.dispose()

  // beta is gone from the registry: the Host cannot confirm its roots.
  const chat = new AntigravityChat(config, workspaces([{ path: alpha }]))
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const listed = await app.post('sessions', { directory: alpha })
  assert.equal(listed.ok, true, JSON.stringify(listed))
  const row = listed.value.sessions.find(item => item.id === sessionId)
  assert.ok(row, 'the row is still listed so the page can explain why it is disabled')
  assert.equal(row.additionalDirectories, null)

  const resumed = await app.post('resume', { directory: alpha, sessionId })
  assert.equal(resumed.ok, false)
  assert.equal(resumed.error.code, 'additional-directories-changed')
  assert.equal(chat.getSnapshot().phase, 'idle')
})
