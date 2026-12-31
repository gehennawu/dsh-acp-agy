import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import {
  AntigravityChat,
  applyPlanUpdate,
  buildPromptBlocks,
  isBinaryReplacedError,
  isMaskedProviderErrorTurn,
  isModelCatalogStaleError,
  isWindowsHeapCorruptionExit,
  normalizePlanEntries,
  normalizeToolCallPlan,
  sanitizeToolText,
} from '../host/chat.js'
import { describeLaunch, normalizeConfig } from '../host/config.js'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function createTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail(`condition not met within ${timeoutMs}ms`)
}

function writeScriptedAgent(root, filename, body) {
  const path = join(root, filename)
  writeFileSync(path, body, 'utf8')
  return path
}

function offlineConfig(script, extra = {}) {
  return normalizeConfig({
    mode: 'offline',
    offline: { script, args: extra.args ?? [] },
    teardownTimeoutMs: extra.teardownTimeoutMs ?? 2000,
    idleTimeoutMs: extra.idleTimeoutMs ?? 0,
  })
}

test('real ACP appends the user bin only to inherited POSIX PATH', { skip: process.platform === 'win32' }, () => {
  const previous = process.env.PATH
  const launch = env => describeLaunch(normalizeConfig({
    mode: 'real',
    real: { enabled: true, command: '/usr/local/bin/agy', env: { HOME: '/home/example', ...env } },
  })).env.PATH
  try {
    process.env.PATH = '/usr/bin:/bin'
    assert.equal(launch(), '/usr/bin:/bin:/home/example/.local/bin')
    assert.equal(process.env.PATH, '/usr/bin:/bin')
    assert.equal(launch({ PATH: '/restricted' }), '/restricted')
    assert.equal(launch({ HOME: '/bad:/path' }), '/usr/bin:/bin')
    process.env.PATH = '/home/example/.local/bin:/usr/bin'
    assert.equal(launch(), process.env.PATH)
  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  }
})

test('real ACP appends macOS user and Homebrew bins only to inherited PATH', () => {
  const previous = process.env.PATH
  const launch = env => describeLaunch(normalizeConfig({
    mode: 'real',
    real: { enabled: true, command: '/opt/homebrew/bin/agy', env: { HOME: '/Users/example', ...env } },
  }), { platform: 'darwin' }).env.PATH
  try {
    process.env.PATH = '/usr/bin:/bin'
    assert.equal(
      launch(),
      '/usr/bin:/bin:/Users/example/.local/bin:/Users/example/.gemini/bin:/opt/homebrew/bin:/usr/local/bin',
    )
    assert.equal(process.env.PATH, '/usr/bin:/bin')
    assert.equal(launch({ PATH: '/restricted' }), '/restricted')
    assert.equal(launch({ HOME: '/bad:/path' }), '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin')
    process.env.PATH = '/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin'
    assert.equal(
      launch(),
      '/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin:/Users/example/.gemini/bin:/usr/local/bin',
    )
  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  }
})

test('describeLaunch defaults AGY_CLI_DISABLE_AUTO_UPDATE=true for real mode and respects explicit overrides (#2121)', () => {
  const prev = process.env.AGY_CLI_DISABLE_AUTO_UPDATE
  delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
  try {
    const base = normalizeConfig({
      mode: 'real',
      real: { enabled: true, command: '/usr/local/bin/agy', args: ['acp'] },
    })
    assert.equal(describeLaunch(base).env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')

    const explicit = normalizeConfig({
      mode: 'real',
      real: { enabled: true, command: '/usr/local/bin/agy', args: ['acp'], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' } },
    })
    assert.equal(describeLaunch(explicit).env.AGY_CLI_DISABLE_AUTO_UPDATE, 'false')
  } finally {
    if (prev === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = prev
  }
})

test('replaced-binary router error maps to router-binary-replaced (#2121)', async t => {
  assert.equal(isBinaryReplacedError('fork/exec /opt/agy/agy.bin.1764000.old: no such file or directory'), true)
  assert.equal(isBinaryReplacedError('session/new failed'), false)

  const root = createTempDir('dsh-acp-replaced-bin-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'ws')
  mkdirSync(project)
  const script = writeScriptedAgent(root, 'agent.mjs', `
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' }, agentCapabilities: {} },
        }) + '\\n')
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          error: { code: -32603, message: 'fork/exec /opt/agy/agy.bin.1764000.old: no such file or directory' },
        }) + '\\n')
      }
    })
  `)
  const chat = new AntigravityChat(offlineConfig(script), () => [{ path: project }])
  t.after(() => chat.dispose())
  const result = await chat.connect(project)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'router-binary-replaced')
})

test('empty model catalog emits model-catalog-empty notice and stale model key maps to model-catalog-stale (#2851, #2059, #2092)', async t => {
  assert.equal(isModelCatalogStaleError('failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found'), true)
  assert.equal(isModelCatalogStaleError('some other prompt error'), false)

  const root = createTempDir('dsh-acp-empty-models-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'ws')
  mkdirSync(project)
  const script = writeScriptedAgent(root, 'agent.mjs', `
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' }, agentCapabilities: {} },
        }) + '\\n')
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { sessionId: 'sess-empty-models', configOptions: [] },
        }) + '\\n')
      } else if (msg.method === 'session/prompt') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          error: { code: -32603, message: 'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found' },
        }) + '\\n')
      }
    })
  `)
  const chat = new AntigravityChat(offlineConfig(script), () => [{ path: project }])
  t.after(() => chat.dispose())
  assert.equal((await chat.connect(project)).ok, true)
  const snap1 = chat.getSnapshot()
  assert.equal(snap1.transcript.some(entry => entry.kind === 'notice' && entry.text === 'model-catalog-empty'), true)

  assert.equal(chat.send({ text: 'hello' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const snap2 = chat.getSnapshot()
  const agentTurn = snap2.transcript.findLast(entry => entry.kind === 'agent')
  assert.equal(agentTurn.error, 'model-catalog-stale')
  assert.equal(snap2.transcript.some(entry => entry.kind === 'notice' && entry.text === 'model-catalog-stale'), true)
})

test('idle suspension restores model, thought_level, and mode in order (#1460, #1555)', async t => {
  const root = createTempDir('dsh-acp-thought-level-restore-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'ws')
  mkdirSync(project)
  const stateFile = join(root, 'state.json')
  const config = normalizeConfig({
    mode: 'offline',
    offline: { args: [`--state=${stateFile}`, '--model-family-effort'] },
    idleTimeoutMs: 120,
    teardownTimeoutMs: 2000,
  })
  const chat = new AntigravityChat(config, () => [{ path: project }])
  t.after(() => chat.dispose())

  assert.equal((await chat.connect(project)).ok, true)
  const { sessionId } = chat.getSnapshot()
  assert.equal((await chat.setOption('model', 'Fixture B')).ok, true)
  // Switching to Fixture B sets server default effort to High under --model-family-effort;
  // choose Low explicitly so we verify thought_level is restored after model.
  assert.equal((await chat.setOption('thought_level', 'Low')).ok, true)
  assert.equal((await chat.setOption('mode', 'plan')).ok, true)

  await waitFor(() => chat.getSnapshot().idleSession !== null)

  // Simulate upstream agy acp cold-resume reset back to defaults.
  const stored = JSON.parse(readFileSync(stateFile, 'utf8'))
  Object.assign(stored.sessions[sessionId], { model: 'Fixture A', level: 'Low', mode: 'default' })
  writeFileSync(stateFile, JSON.stringify(stored))

  const resumed = await chat.resumeSession(project, sessionId)
  assert.equal(resumed.ok, true)
  const snap = chat.getSnapshot()
  assert.equal(snap.options.find(opt => opt.kind === 'model').currentValue, 'Fixture B')
  assert.equal(snap.options.find(opt => opt.kind === 'thought_level').currentValue, 'Low')
  assert.equal(snap.options.find(opt => opt.kind === 'mode').currentValue, 'plan')
  assert.equal(snap.resumeOptionsWarning, null)
})

test('post-end_turn daemon completion updates tool in place, captures autonomous follow-up, and defers idle close (#2815, #1698, #2018)', async t => {
  const root = createTempDir('dsh-acp-daemon-followup-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'ws')
  mkdirSync(project)
  const script = writeScriptedAgent(root, 'agent.mjs', `
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
    rl.on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Stand-in', version: '1.0.0' }, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-daemon', configOptions: [] } })
      } else if (msg.method === 'session/prompt') {
        send({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: 'sess-daemon', update: { sessionUpdate: 'tool_call', toolCallId: 'call-daemon', title: 'Run sleep', kind: 'execute', status: 'in_progress' } },
        })
        send({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: 'sess-daemon', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STARTED' } } },
        })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        setTimeout(() => {
          send({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: 'sess-daemon', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-daemon', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'DAEMON-DONE' } }] } },
          })
          send({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: 'sess-daemon', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FINISHED' } } },
          })
        }, 160)
      }
    })
  `)
  const config = offlineConfig(script, { idleTimeoutMs: 90 })
  config.backgroundTurnSettleMs = 80
  const chat = new AntigravityChat(config, () => [{ path: project }])
  t.after(() => chat.dispose())

  assert.equal((await chat.connect(project)).ok, true)
  assert.equal(chat.send({ text: 'start daemon' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')

  // Even past idleTimeoutMs (90ms), the in_progress daemon tool prevents idle close.
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(chat.getSnapshot().phase, 'ready')
  assert.equal(chat.getSnapshot().idleSession, null)

  // Wait for daemon completion and autonomous background follow-up to settle.
  await waitFor(() => {
    const agents = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')
    return agents.length === 2 && agents[1].streaming === false && agents[1].text === 'FINISHED'
  })
  const agents = chat.getSnapshot().transcript.filter(entry => entry.kind === 'agent')
  assert.equal(agents[0].tools[0].status, 'completed')
  assert.equal(agents[0].tools[0].detail, 'DAEMON-DONE')
  assert.equal(agents[1].background, true)
  assert.equal(agents[1].stopReason, 'end_turn')

  // Once daemon tool and follow-up settle, idle suspension proceeds normally.
  await waitFor(() => chat.getSnapshot().idleSession !== null)
})

test('single-session cancel() falls back to suspending a wedged turn when agent ignores session/cancel (#2130, #1774)', async t => {
  const root = createTempDir('dsh-acp-cancel-fallback-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'ws')
  mkdirSync(project)
  const script = writeScriptedAgent(root, 'agent.mjs', `
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
    rl.on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Stand-in', version: '1.0.0' }, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-wedged', configOptions: [] } })
      }
      // Deliberately ignore session/prompt and session/cancel to simulate a wedged server.
    })
  `)
  const chat = new AntigravityChat(offlineConfig(script, { teardownTimeoutMs: 120 }), () => [{ path: project }])
  t.after(() => chat.dispose())

  assert.equal((await chat.connect(project)).ok, true)
  assert.equal(chat.send({ text: 'hang forever' }).ok, true)
  assert.equal(chat.getSnapshot().phase, 'working')
  assert.equal(chat.cancel().ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'idle' && chat.getSnapshot().idleSession?.sessionId === 'sess-wedged')
})

test('buildPromptBlocks rejects unsupported image MIME types and truncated PNG/JPEG payloads (#2047, #2080)', () => {
  const caps = { image: true, audio: false, embeddedContext: true }
  const maxBytes = 1024 * 1024

  assert.throws(
    () => buildPromptBlocks('', [{ name: 'favicon.ico', mimeType: 'image/x-icon', data: Buffer.from([0, 0, 1, 0]).toString('base64') }], caps, maxBytes),
    { code: 'attachment-image-type-unsupported' },
  )
  assert.throws(
    () => buildPromptBlocks('', [{ name: 'vector.svg', mimeType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') }], caps, maxBytes),
    { code: 'attachment-image-type-unsupported' },
  )

  const truncatedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  assert.throws(
    () => buildPromptBlocks('', [{ name: 'cut.png', mimeType: 'image/png', data: truncatedPng.toString('base64') }], caps, maxBytes),
    { code: 'attachment-image-corrupt' },
  )

  const completePng = Buffer.concat([truncatedPng, Buffer.from('IEND'), Buffer.from([0xae, 0x42, 0x60, 0x82])])
  assert.equal(buildPromptBlocks('', [{ name: 'ok.png', mimeType: 'image/png', data: completePng.toString('base64') }], caps, maxBytes).length, 1)

  const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  assert.throws(
    () => buildPromptBlocks('', [{ name: 'cut.jpg', mimeType: 'image/jpeg', data: truncatedJpeg.toString('base64') }], caps, maxBytes),
    { code: 'attachment-image-corrupt' },
  )

  const completeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])
  assert.equal(buildPromptBlocks('', [{ name: 'ok.jpg', mimeType: 'image/jpeg', data: completeJpeg.toString('base64') }], caps, maxBytes).length, 1)

  const heicBytes = Buffer.from('fake-heic-payload')
  assert.equal(buildPromptBlocks('', [{ name: 'photo.heic', mimeType: 'image/heic', data: heicBytes.toString('base64') }], caps, maxBytes).length, 1)
  assert.equal(buildPromptBlocks('', [{ name: 'photo.heif', mimeType: 'image/heif', data: heicBytes.toString('base64') }], caps, maxBytes).length, 1)

  // Combined attachment bytes across one prompt enforce the total prompt cap.
  const tenBytes = Buffer.alloc(10, 0x61).toString('base64')
  assert.throws(
    () => buildPromptBlocks('', [
      { name: 'a.txt', mimeType: 'text/plain', data: tenBytes },
      { name: 'b.txt', mimeType: 'text/plain', data: tenBytes },
    ], caps, 16, 15),
    { code: 'attachment-too-large' },
  )
})

test('update_steps and plan entries preserve skipped and failed statuses (#2842, #2846)', () => {
  const parsed = normalizeToolCallPlan('Run update_steps', {
    steps: [
      { title: 'Step 1', status: 'done' },
      { title: 'Step 2', status: 'skipped' },
      { title: 'Step 3', status: 'failed' },
      { title: 'Step 4', status: 'in_progress' },
    ],
  })
  assert.deepEqual(parsed.entries.map(entry => entry.status), ['completed', 'skipped', 'failed', 'in_progress'])

  const normalized = normalizePlanEntries([
    { content: 'A', status: 'cancelled' },
    { content: 'B', status: 'failed' },
  ])
  assert.deepEqual(normalized.map(entry => entry.status), ['skipped', 'failed'])

  const plans = []
  applyPlanUpdate(plans, {
    planId: 'update_steps',
    type: 'items',
    entries: [
      { content: 'Step 1', priority: 'medium', status: 'completed' },
      { content: 'Step 2', priority: 'medium', status: 'skipped' },
      { content: 'Step 3', priority: 'medium', status: 'failed' },
    ],
  }, 5000)
  assert.equal(plans[0].completedAt, 5000)
})

test('sanitizeToolText strips Created At / Completed At headers and NUL bytes (#1506, #2588)', () => {
  const raw = 'Created At: 2026-11-10T19:48:47-08:00\nCompleted At: 2026-11-10T19:48:48-08:00\nCommand exited with code 0.\n\nCommand output:\nW\u0000S\u0000L\u0000\n'
  assert.equal(sanitizeToolText(raw), 'Command exited with code 0.\n\nCommand output:\nWSL\n')

  const midBody = 'Log line\nCreated At: 2026-11-10\nCompleted At: 2026-11-10\n'
  assert.equal(sanitizeToolText(midBody), midBody)
})

test('isWindowsHeapCorruptionExit identifies 0xC0000374 exit codes (#2810)', () => {
  assert.equal(isWindowsHeapCorruptionExit({ code: 3221226356 }), true)
  assert.equal(isWindowsHeapCorruptionExit({ code: -1073740940 }), true)
  assert.equal(isWindowsHeapCorruptionExit({ code: 1 }), false)
  assert.equal(isWindowsHeapCorruptionExit({ code: null }), false)
})

test('masked provider error end_turn blocks queued auto-send on both host and client (#1485, #1570)', async t => {
  const masked = { kind: 'agent', stopReason: 'end_turn', streaming: false, error: null, text: '⚠ Agent execution terminated due to error.' }
  assert.equal(isMaskedProviderErrorTurn(masked), true)
  assert.equal(isMaskedProviderErrorTurn({ ...masked, text: '⚠ The response was blocked by content safety filters.' }), true)
  assert.equal(isMaskedProviderErrorTurn({ ...masked, text: '⚠ This feature is not available in your location.' }), true)
  assert.equal(isMaskedProviderErrorTurn({ ...masked, text: 'All done!' }), false)

  // Client queueAutoDecision holds queued messages after masked provider error turns.
  const qStart = CLIENT_SOURCE.indexOf('// #region composer-queue')
  const qEnd = CLIENT_SOURCE.indexOf('// #endregion composer-queue')
  const { queueAutoDecision } = new Function(`${CLIENT_SOURCE.slice(qStart, qEnd)}; return { queueAutoDecision }`)()
  for (const text of [
    '⚠ agent executor error: Error 404',
    '⚠ The response was blocked by content safety filters.',
    '⚠ This feature is not available in your location.',
  ]) {
    const decision = queueAutoDecision({
      queued: { status: 'queued', sessionId: 's1', directory: '/ws', turnId: 'a1', turnAt: 100 },
      phase: 'ready',
      sessionId: 's1',
      directory: '/ws',
      transcript: [{ id: 'a1', kind: 'agent', at: 100, streaming: false, stopReason: 'end_turn', text }],
    })
    assert.deepEqual(decision, { action: 'hold', reason: 'error' })
  }

  // Host send() rejects expectTurnId when the latest end_turn is a masked provider error.
  const root = createTempDir('dsh-acp-masked-err-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'ws')
  mkdirSync(project)
  const script = writeScriptedAgent(root, 'agent.mjs', `
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
    rl.on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Stand-in', version: '1.0.0' }, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-masked', configOptions: [] } })
      } else if (msg.method === 'session/prompt') {
        send({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: 'sess-masked', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Agent execution terminated due to error.' } } },
        })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      }
    })
  `)
  const chat = new AntigravityChat(offlineConfig(script), () => [{ path: project }])
  t.after(() => chat.dispose())
  assert.equal((await chat.connect(project)).ok, true)
  assert.equal(chat.send({ text: 'first' }).ok, true)
  await waitFor(() => chat.getSnapshot().phase === 'ready')
  const snap = chat.getSnapshot()
  const latest = snap.transcript.findLast(entry => entry.kind === 'agent')
  const blocked = chat.send({
    text: 'queued follow-up',
    expectSessionId: snap.sessionId,
    expectDirectory: snap.directory,
    expectTurnId: latest.id,
    expectTurnAt: latest.at,
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'turn-changed')
})

test('client helpers expose silence status, image MIME guard, skipped/failed plans, and EN/ZH i18n parity', () => {
  // resolveAttachmentMimeType infers HEIC/HEIF when browser omits MIME, and
  // shouldDecodeImagePreflight skips non-native HEIC/HEIF bitmap decoding.
  const mimeHelpersCode = CLIENT_SOURCE.slice(
    CLIENT_SOURCE.indexOf('const resolveAttachmentMimeType ='),
    CLIENT_SOURCE.indexOf('const attachmentRejection ='),
  )
  const { resolveAttachmentMimeType, shouldDecodeImagePreflight } = new Function(`${mimeHelpersCode}; return { resolveAttachmentMimeType, shouldDecodeImagePreflight }`)()
  assert.equal(resolveAttachmentMimeType({ name: 'IMG_001.HEIC', type: '' }), 'image/heic')
  assert.equal(resolveAttachmentMimeType({ name: 'shot.heif', type: 'application/octet-stream' }), 'image/heif')
  assert.equal(resolveAttachmentMimeType({ name: 'notes.bin', type: '' }), 'application/octet-stream')
  assert.equal(resolveAttachmentMimeType({ name: 'photo.heic', type: 'image/heic' }), 'image/heic')
  assert.equal(shouldDecodeImagePreflight('image/heic'), false)
  assert.equal(shouldDecodeImagePreflight('image/heif'), false)
  assert.equal(shouldDecodeImagePreflight('image/png'), true)
  assert.equal(shouldDecodeImagePreflight('image/jpeg'), true)

  // attachmentRejection rejects image/x-icon
  const attachCode = CLIENT_SOURCE.slice(
    CLIENT_SOURCE.indexOf('const attachmentRejection ='),
    CLIENT_SOURCE.indexOf('const queueFiles = async'),
  )
  const checkAttach = new Function('connected', 'snapshot', 'limits', `${attachCode}; return attachmentRejection`)
  const reject = checkAttach(true, { capabilities: { image: true, audio: false, embeddedContext: true } }, { maxAttachmentBytes: 1024 })
  assert.equal(reject({ size: 64 }, 'image/x-icon'), 'attachment-image-type-unsupported')
  assert.equal(reject({ size: 64 }, 'image/png'), null)
  assert.equal(reject({ size: 64 }, 'image/heic'), null)
  assert.equal(reject({ size: 64 }, 'image/heif'), null)

  // runningStatus reports silence hint after 90s and background follow-up label
  const actStart = CLIENT_SOURCE.indexOf('// #region turn-activity-format')
  const actEnd = CLIENT_SOURCE.indexOf('// #endregion turn-activity-format')
  const { runningStatus } = runInNewContext(
    `${CLIENT_SOURCE.slice(actStart, actEnd)}\n({ runningStatus })`,
    { TOOL_STATUS_LABELS: new Map([['in_progress', 'in_progress'], ['pending', 'pending']]) },
  )
  const t = (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  assert.equal(runningStatus({ background: true }, [], false, null, t, 5000), 'activity.backgroundFollowUp')
  assert.equal(runningStatus({ at: 1000, lastActivityAt: 1000 }, [], false, null, t, 125000), 'activity.silent:{"minutes":2}')

  // All newly added i18n keys exist in both EN and ZH dictionaries
  const keys = [
    'plan.status.skipped',
    'plan.status.failed',
    'activity.backgroundFollowUp',
    'activity.silent',
    'notice.model-catalog-empty',
    'notice.model-catalog-stale',
    'error.attachment-image-type-unsupported',
    'error.attachment-image-corrupt',
    'error.agent-heap-corruption',
    'error.router-binary-replaced',
    'error.session-setup-timeout',
    'resumeOptions.thought_level',
  ]
  for (const key of keys) {
    assert.equal(CLIENT_SOURCE.split(`'${key}':`).length - 1, 2, `expected EN and ZH entries for ${key}`)
  }
})
