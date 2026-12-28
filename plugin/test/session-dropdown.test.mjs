import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntigravityChat } from '../host/chat.js'
import { normalizeConfig } from '../host/config.js'
import { ConversationStore, MemoryKvTable } from '../host/history-store.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Poll a condition until truthy or throw after timeout.
 * @param {() => unknown} predicate - check function.
 * @param {number} [timeoutMs] - wait budget.
 * @returns {Promise<unknown>} resolved condition value.
 */
async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition timed out')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/**
 * Read traced child start/exit events written by `offline-acp-agent.mjs`.
 * @param {string} traceFile - JSONL trace path.
 * @returns {Array<{event: string, pid: number}>} lifecycle events.
 */
function tracedProcesses(traceFile) {
  try {
    return readFileSync(traceFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .filter(entry => entry.event === 'start' || entry.event === 'exit')
  } catch {
    return []
  }
}

/**
 * Mount chat routes behind an ephemeral localhost HTTP server for testing.
 * @param {AntigravityChat} chat - chat state machine.
 * @param {ReturnType<typeof normalizeConfig>} config - host configuration.
 * @returns {Promise<{post: (path: string, body?: object) => Promise<object>, close: () => Promise<void>}>} test server client.
 */
async function startApp(chat, config) {
  const routes = new Map()
  const disposeRoutes = registerChatRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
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
  /** Give setup sends the binding and stable key the browser always supplies. */
  const sendBody = payload => {
    const view = chat.getSnapshot()
    return {
      requestKey: `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      sendFence: typeof view.sendFence === 'string' ? view.sendFence : '',
      expectSessionId: typeof view.sessionId === 'string' ? view.sessionId : '',
      expectDirectory: typeof view.directory === 'string' ? view.directory : '',
      ...payload,
    }
  }
  return {
    post: async (path, body = {}) => (await fetch(`${base}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(path === 'send' ? sendBody(body) : body),
    })).json(),
    close: async () => {
      disposeRoutes()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(() => resolve()))
      chat.dispose()
    },
  }
}

test('connect with replace retires the live ACP child through the exit barrier and creates a new session', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-replace-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'alpha')
  mkdirSync(project, { recursive: true })
  const stateFile = join(root, 'state.json')
  const trace = join(root, 'trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${stateFile}`, `--trace=${trace}`, '--exit-delay=250'] },
    teardownTimeoutMs: 5000,
  })
  const chat = new AntigravityChat(
    config,
    () => [{ path: project, title: 'Alpha' }],
    { historyTable: new MemoryKvTable() },
  )
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const first = await app.post('connect', { directory: project })
  assert.equal(first.ok, true, JSON.stringify(first))
  const firstSessionId = first.value.sessionId
  assert.equal(typeof firstSessionId, 'string')

  // Plain connect without replace remains blocked by already-connected.
  const duplicate = await app.post('connect', { directory: project })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.error.code, 'already-connected')

  // Invalid target with replace fails without disturbing the live session.
  const invalid = await app.post('connect', { directory: '/not-a-registered-project', replace: true })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'project-invalid')
  assert.equal(chat.getSnapshot().sessionId, firstSessionId)

  // Replace omits directory -> inherits current session directory, retires child, creates new session.
  const replaced = await app.post('connect', { replace: true })
  assert.equal(replaced.ok, true, JSON.stringify(replaced))
  assert.equal(replaced.value.phase, 'ready')
  assert.equal(replaced.value.directory, project)
  assert.notEqual(replaced.value.sessionId, firstSessionId)

  // Check child ordering: first child exited before second child started.
  chat.disconnect()
  await waitFor(() => tracedProcesses(trace).length >= 4)
  const events = tracedProcesses(trace)
  assert.deepEqual(events.map(entry => entry.event), ['start', 'exit', 'start', 'exit'])
  assert.equal(events[0].pid, events[1].pid)
  assert.equal(events[2].pid, events[3].pid)
  assert.notEqual(events[0].pid, events[2].pid)
})

test('connect with replace fails closed as busy when teardown timeout expires before child exit', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-replace-timeout-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'alpha')
  mkdirSync(project, { recursive: true })
  const stateFile = join(root, 'state.json')
  const trace = join(root, 'trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${stateFile}`, `--trace=${trace}`, '--exit-delay=1200'] },
    teardownTimeoutMs: 200,
  })
  const chat = new AntigravityChat(config, () => [{ path: project, title: 'Alpha' }])
  t.after(() => chat.dispose())

  assert.equal((await chat.connect(project)).ok, true)
  const replaced = await chat.connect(project, { replace: true })
  assert.equal(replaced.ok, false)
  assert.equal(replaced.error.code, 'busy')
  assert.equal(chat.getSnapshot().phase, 'idle')

  // Once the retiring process finishes exiting, connect succeeds cleanly.
  await waitFor(() => tracedProcesses(trace).length >= 2)
  const retry = await chat.connect(project, { replace: true })
  assert.equal(retry.ok, true, JSON.stringify(retry))
})

test('connect with replace works while working or connecting and preserves the exit barrier', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-replace-busy-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = join(root, 'alpha')
  const beta = join(root, 'beta')
  mkdirSync(alpha, { recursive: true })
  mkdirSync(beta, { recursive: true })
  const stateFile = join(root, 'state.json')
  const trace = join(root, 'trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${stateFile}`, `--trace=${trace}`, '--exit-delay=200'] },
    teardownTimeoutMs: 5000,
  })
  const chat = new AntigravityChat(config, () => [{ path: alpha, title: 'Alpha' }, { path: beta, title: 'Beta' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())

  // Replace while a turn is active / waiting for permission.
  const first = await app.post('connect', { directory: alpha })
  assert.equal(first.ok, true)
  const firstSessionId = first.value.sessionId
  assert.equal((await app.post('send', { text: 'mid-turn work' })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal(chat.getSnapshot().phase, 'working')

  const replacedWorking = await app.post('connect', { directory: beta, replace: true })
  assert.equal(replacedWorking.ok, true, JSON.stringify(replacedWorking))
  assert.equal(replacedWorking.value.phase, 'ready')
  assert.equal(replacedWorking.value.directory, beta)
  assert.equal(replacedWorking.value.permission, null)
  assert.notEqual(replacedWorking.value.sessionId, firstSessionId)

  chat.disconnect()
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length
    === tracedProcesses(trace).filter(entry => entry.event === 'start').length)
  const events = tracedProcesses(trace)
  assert.deepEqual(events.map(entry => entry.event), ['start', 'exit', 'start', 'exit'])
  assert.equal(events[0].pid, events[1].pid)
  assert.equal(events[2].pid, events[3].pid)
  assert.notEqual(events[0].pid, events[2].pid)
})

test('connect with replace aborts an in-flight connecting session and replaces it cleanly', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-replace-connecting-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = join(root, 'alpha')
  const beta = join(root, 'beta')
  mkdirSync(alpha, { recursive: true })
  mkdirSync(beta, { recursive: true })
  const trace = join(root, 'trace.jsonl')
  const script = join(root, 'slow-connect-agent.mjs')
  writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const trace = ${JSON.stringify(trace)}
const log = entry => appendFileSync(trace, JSON.stringify({ ...entry, pid: process.pid }) + '\\n')
log({ event: 'start' })
process.on('SIGTERM', () => {
  setTimeout(() => { log({ event: 'exit' }); process.exit(0) }, 120)
})
let buffer = ''
let sessionSeq = 0
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  for (;;) {
    const idx = buffer.indexOf('\\n')
    if (idx < 0) break
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: {}, sessionCapabilities: {} } } })
    } else if (msg.method === 'session/new') {
      const delay = msg.params?.cwd === ${JSON.stringify(alpha)} ? 1500 : 10
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + (++sessionSeq) } }), delay)
    }
  }
})
`)
  const config = normalizeConfig({ mode: 'offline', offline: { script }, teardownTimeoutMs: 5000 })
  const chat = new AntigravityChat(config, () => [{ path: alpha, title: 'Alpha' }, { path: beta, title: 'Beta' }])
  const app = await startApp(chat, config)
  t.after(() => app.close())

  const connecting = app.post('connect', { directory: alpha })
  await waitFor(() => chat.getSnapshot().phase === 'connecting'
    && tracedProcesses(trace).some(entry => entry.event === 'start'))

  const replaced = await app.post('connect', { directory: beta, replace: true })
  assert.equal(replaced.ok, true, JSON.stringify(replaced))
  assert.equal(replaced.value.phase, 'ready')
  assert.equal(replaced.value.directory, beta)
  const aborted = await connecting
  assert.equal(aborted.ok, false)

  chat.disconnect()
  await waitFor(() => tracedProcesses(trace).length >= 4)
  const events = tracedProcesses(trace)
  assert.deepEqual(events.map(entry => entry.event), ['start', 'exit', 'start', 'exit'])
  assert.equal(events[0].pid, events[1].pid)
  assert.equal(events[2].pid, events[3].pid)
  assert.notEqual(events[0].pid, events[2].pid)
})

test('resume with replace ends the live session through the exit barrier and adopts the selected history', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-resume-replace-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = join(root, 'alpha')
  const beta = join(root, 'beta')
  mkdirSync(alpha, { recursive: true })
  mkdirSync(beta, { recursive: true })
  const stateFile = join(root, 'state.json')
  const trace = join(root, 'trace.jsonl')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${stateFile}`, `--trace=${trace}`, '--exit-delay=200'] },
    teardownTimeoutMs: 5000,
  })
  const store = new ConversationStore({ table: new MemoryKvTable() })
  const chat = new AntigravityChat(
    config,
    () => [{ path: alpha, title: 'Alpha' }, { path: beta, title: 'Beta' }],
    store,
  )
  const app = await startApp(chat, config)
  t.after(() => app.close())

  // Create and record a historical conversation in alpha.
  const first = await app.post('connect', { directory: alpha })
  assert.equal(first.ok, true)
  const histSessionId = first.value.sessionId
  assert.equal((await app.post('send', { text: 'saved prompt' })).ok, true)
  await waitFor(() => chat.getSnapshot().permission !== null)
  assert.equal((await app.post('permission', { optionId: 'allow-once', requestId: chat.getSnapshot().permission.id })).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const historyRow = (await app.post('history', { directory: alpha })).value.conversations[0]
  assert.equal((await app.post('disconnect', {})).ok, true)

  // Start a different live session in beta.
  const live = await app.post('connect', { directory: beta })
  assert.equal(live.ok, true)
  const liveSessionId = live.value.sessionId
  assert.notEqual(liveSessionId, histSessionId)

  // Open the alpha history preview while beta is still live.
  const opened = await app.post('history/open', { id: historyRow.id })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(opened.value.viewingHistory.id, historyRow.id)
  assert.equal(opened.value.phase, 'ready')

  // Plain resume without replace stays refused while a live session exists.
  const refused = await app.post('resume', { historyId: historyRow.id })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'busy')
  assert.equal(chat.getSnapshot().sessionId, liveSessionId)

  // A wrong historyId with replace fails without disturbing the live session.
  const wrongId = await app.post('resume', { historyId: 'missing-id', replace: true })
  assert.equal(wrongId.ok, false)
  assert.equal(wrongId.error.code, 'history-not-found')
  assert.equal(chat.getSnapshot().sessionId, liveSessionId)

  // Confirmed resume with replace stops beta through the exit barrier and adopts alpha's session.
  const resumed = await app.post('resume', { historyId: historyRow.id, replace: true })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.phase, 'ready')
  assert.equal(resumed.value.viewingHistory, null)
  assert.equal(resumed.value.directory, alpha)
  assert.equal(resumed.value.sessionId, histSessionId)
  assert.equal(resumed.value.transcript.some(entry => entry.kind === 'user' && entry.text === 'saved prompt'), true)

  chat.disconnect()
  await waitFor(() => tracedProcesses(trace).filter(entry => entry.event === 'exit').length >= 3)
  const events = tracedProcesses(trace)
  assert.deepEqual(events.map(entry => entry.event), ['start', 'exit', 'start', 'exit', 'start', 'exit'])
  assert.equal(events[2].pid, events[3].pid)
  assert.equal(events[4].pid, events[5].pid)
  assert.notEqual(events[2].pid, events[4].pid)
})

test('client converts the top session pill into a dropdown with new-session creation and offline history', () => {
  assert.match(CLIENT_SOURCE, /className: 'dsh-agchat-chip dsh-agchat-chip-title'/)
  assert.match(CLIENT_SOURCE, /onClick: \(\) => toggleSessionMenu\('header'\)/)
  assert.match(CLIENT_SOURCE, /'aria-controls': sessionMenuOpen && sessionMenuAnchor === 'header' \? SESSION_MENU_ID : undefined/)
  assert.match(CLIENT_SOURCE, /renderSessionMenu\(\)/)

  // Creating a new session uses POST /connect with the caller-controlled replace flag and keeps draft/attachments untouched.
  const createStart = CLIENT_SOURCE.indexOf('const createNewSession = async (')
  const createEnd = CLIENT_SOURCE.indexOf('const openSessionHistory =', createStart)
  assert.ok(createStart >= 0 && createEnd > createStart)
  const createBlock = CLIENT_SOURCE.slice(createStart, createEnd)
  assert.match(createBlock, /postAction\('\/history\/close', \{\}\)/)
  assert.match(createBlock, /postAction\('\/connect', payload\)/)
  assert.match(createBlock, /const createNewSession = async \(targetDirectory, replace = connected \|\| idleResumable\)/)
  assert.match(createBlock, /const payload = targetDirectory === '' \? \{ replace \} : \{ directory: targetDirectory, replace \}/)
  assert.match(createBlock, /additionalFor\(targetDirectory\)/)
  assert.match(createBlock, /focusComposerRef\.current = true/)
  assert.doesNotMatch(createBlock, /setText\(|setAttachments\(/)

  // History listing in the dropdown uses offline /history and never starts agy.
  // Native agent sessions are a separate, explicit request.
  const reqStart = CLIENT_SOURCE.indexOf("const requestSessionHistory = (directory, query = '', keepRows = false")
  const reqEnd = CLIENT_SOURCE.indexOf('const toggleSessionMenu = (', reqStart)
  assert.ok(reqStart >= 0 && reqEnd > reqStart)
  const reqBlock = CLIENT_SOURCE.slice(reqStart, reqEnd)
  assert.match(reqBlock, /postAction\('\/history', payload\)/)
  assert.doesNotMatch(reqBlock, /postAction\('\/sessions'/)
})

test('additional workspaces are configured in the project popover, not under the composer row', () => {
  const popover = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('const renderSessionMenu ='), CLIENT_SOURCE.indexOf('const closeDiagnostics ='))
  const controls = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('const renderResumeRow ='), CLIENT_SOURCE.indexOf('const renderQueueActions ='))
  const picker = controls.slice(controls.indexOf('const renderProjectPicker ='), controls.indexOf('const renderStartCard ='))
  assert.match(popover, /sessionMenuAnchor === 'composer'\s*\? renderAdditionalWorkspaces\(currentProject,/)
  assert.match(controls, /sessionMenuAnchor === 'composer' \? renderSessionMenu\(\) : null/)
  assert.doesNotMatch(controls, /renderAdditionalWorkspaces\(/)
  assert.match(CLIENT_SOURCE, /const roots = additionalFor\(targetDirectory\)\s+if \(roots.length > 0\) payload.additionalDirectories = roots/)
  assert.match(picker, /`\+\$\{chosenAdditional.length\}`/)
  assert.match(picker, /'aria-label': `\$\{projectPickerLabel\}/)
  assert.match(picker, /onClick: \(\) => toggleSessionMenu\('composer'\)/)
  assert.match(CLIENT_SOURCE, /\(choices\.get\(directory\) \?\? \[\]\)/)
  assert.match(CLIENT_SOURCE, /updated\.set\(primary, next\)/)
})

test('every element factory the dropdown opens is declared, so it cannot blank the page', () => {
  // Regression: the dropdown wrapped its list in a bare `Fragment` that
  // client.js never declares. The ReferenceError fired as soon as history
  // stopped loading, React unmounted the page, and the sidebar went white.
  const used = new Set()
  for (const match of CLIENT_SOURCE.matchAll(/(?:^|[^.\w])h\(\s*([A-Z][A-Za-z0-9_]*)\s*,/g)) used.add(match[1])
  assert.ok(used.size > 10, 'the scan must actually see the element factories')
  for (const name of used) {
    assert.ok(
      new RegExp(`(?:function\\s+${name}\\s*\\(|(?:const|let|var)\\s+${name}\\s*=)`).test(CLIENT_SOURCE),
      `${name} is used with h() but never declared in client.js`,
    )
  }
  // React's own namespace is the supported way to group siblings.
  assert.doesNotMatch(CLIENT_SOURCE, /h\(Fragment,/)
  assert.match(CLIENT_SOURCE, /historyBody = h\(React\.Fragment, null, failureBanner, busyNote, noticeNote, listContent, truncatedNote\)/)
})

test('project picker reuses DSH directory browser flow to create and select a workspace without starting agy', () => {
  assert.match(CLIENT_SOURCE, /'project\.new': 'New project…'/)
  assert.match(CLIENT_SOURCE, /'project\.new': '新建项目…'/)
  assert.match(CLIENT_SOURCE, /'error\.project-create-failed': 'Could not create the project workspace\.'/)
  assert.match(CLIENT_SOURCE, /'error\.project-create-failed': '无法创建项目工作区。'/)

  const flowStart = CLIENT_SOURCE.indexOf('const openNewProjectFlow = () => {')
  const flowEnd = CLIENT_SOURCE.indexOf('const renderSessionMenu = () => {', flowStart)
  assert.ok(flowStart >= 0 && flowEnd > flowStart)
  const flowBlock = CLIENT_SOURCE.slice(flowStart, flowEnd)
  assert.match(flowBlock, /closeSessionMenu\(false\)/)
  assert.match(flowBlock, /setProjectFlowOpen\(true\)/)
  assert.match(flowBlock, /await createWorkspaceProject\(path\)/)
  assert.match(flowBlock, /props\.workspaceSource\.choose\(createdPath\)/)
  assert.match(flowBlock, /await readState\(null\)/)
  assert.match(flowBlock, /stateEpoch === stateEpochRef\.current/)
  assert.match(flowBlock, /code: 'project-create-failed', message: note, note/)
  assert.doesNotMatch(flowBlock, /postAction\('\/connect'|createNewSession\(/)

  const popover = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('const renderSessionMenu ='), CLIENT_SOURCE.indexOf('const closeDiagnostics ='))
  assert.match(popover, /className: 'dsh-agchat-session-folder-pane'/)
  assert.match(popover, /className: 'dsh-agchat-session-folder-footer'/)
  assert.match(popover, /onClick: openNewProjectFlow/)
  assert.match(popover, /t\('project\.new'\)/)
  assert.doesNotMatch(popover, /renderFactorySlot\('directory\.browser'/)

  assert.match(CLIENT_SOURCE, /renderFactorySlot\('directory\.browser', \{\s*open: visible && projectFlowOpen,/)
  assert.match(CLIENT_SOURCE, /function RightChatTab\(\{ t, useTabInfo, workspaceSource, canCreateProject, createWorkspaceProject, canOpenTerminal, openTerminal, openFileInRightSidebar, renderFactorySlot \}\)/)
  const entry = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('function RightChatTab('), CLIENT_SOURCE.indexOf('const workspaceSource = createWorkspaceSource('))
  assert.match(entry, /if \(!visible \|\| !active\) return/)
  assert.match(entry, /view\?\.workspaceSelection === true/)
  assert.match(entry, /postActionRoot\('\/select-workspace', \{ directory: active, expectSlot: view\.activeSlot \}/)
  assert.match(entry, /\[visible, active, retry, workspaceSource\]/)
  assert.doesNotMatch(entry, /newSession: true|['"]\/resume['"]|['"]\/send['"]/)
  assert.match(CLIENT_SOURCE, /return h\(ChatPage, \{ t, inRightSidebar: true, visible: tab\.visible, workspaceSource, canCreateProject, createWorkspaceProject, canOpenTerminal, openTerminal, openFileInRightSidebar, renderFactorySlot \}\)/)
  assert.match(CLIENT_SOURCE, /ctx\.slots\.entries\('workspace\.picker\.directoryFlow'\)\.length > 0/)
  assert.match(CLIENT_SOURCE, /return workspaces\.create\(\{ path \}\)/)
  assert.match(CLIENT_SOURCE, /@container dsh-agchat-sessions \(max-width: 449px\) \{\s*\.dsh-agchat-session-popover\[data-project-open='true'\] \.dsh-agchat-session-folder-pane \{ display:none; \}/)
})
