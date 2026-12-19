import { createHash } from 'node:crypto'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { hostAgentProcessGate } from './process-gate.js'

// Check the same file identities before and after asynchronous preflight.
export function hostRevision(root) {
  const hash = createHash('sha256')
  const files = readdirSync(join(root, 'host'), { recursive: true })
    .filter(name => /\.[cm]?js$/.test(name)).sort().map(name => join('host', name))
  for (const file of ['index.js', ...files]) {
    const { ino, mtimeMs, size } = statSync(join(root, file))
    hash.update(JSON.stringify([file, ino, mtimeMs, size]))
  }
  return hash.digest('hex')
}

export async function reloadWhenIdle(chat, gate, reconcile) {
  return chat.withSettingsEdit(async () => {
    const slot = gate.tryAcquire()
    if (!slot.release) return slot.code
    try {
      const result = await reconcile()
      return result.restartReason || result.pending.length || result.warnings.length ? 'check-host' : 'applied'
    } finally {
      slot.release()
    }
  })
}

const run = promisify(execFile)
const id = 'dsh-acp-agy'
function stamp(path) {
  const { ino, mtimeMs, ctimeMs, size } = statSync(path)
  return `${ino}:${mtimeMs}:${ctimeMs}:${size}`
}

// The index event is synchronous. Publish the finished client BEFORE DSH
// snapshots its boot graph; host reconciliation runs outside the render path.
function processClear() {
  return process.platform !== 'linux' || spawnSync('pgrep', ['-x', 'agy'], { timeout: 2000 }).status === 1
}

export function installPageRefresh(ctx, chat, root, gate = hostAgentProcessGate(), clear = processClear) {
  const noop = () => {}
  if (!ctx.on || !existsSync(join(root, 'scripts/build-markdown.mjs')) ||
      !existsSync(join(root, '../.git'))) return noop // source checkout only
  const modules = ctx.get?.('clientModules')
  const hmr = ctx.get?.('hmr')
  const warn = message => ctx.logger?.warn?.(`agy refresh: ${message}`)
  let previous = hostRevision(root)
  const imageChunk = join(root, 'client.images.js')
  let images = existsSync(imageChunk) ? stamp(imageChunk) : null
  let markdown, running, closed = false
  const inputs = () => ['src/markdown.js', 'src/markdown-entry.js', 'scripts/build-markdown.mjs']
    .map(name => stamp(join(root, name))).join(':')
  const options = { cwd: root, timeout: 10000, windowsHide: true }

  async function reload(revision) {
    if (!hmr?.runExclusive || !hmr.reconcileProfile) return warn('HMR unavailable')
    await run(process.execPath, ['--input-type=module', '-e',
      `import {apply} from './index.js'; if(typeof apply !== 'function') process.exit(1)`], options)
    if (closed) return
    const status = await hmr.runExclusive(async () => {
      if (closed || revision !== hostRevision(root)) return 'stale'
      if (!clear()) return 'busy'
      return reloadWhenIdle(chat, gate, () =>
        hmr.reconcileProfile(['include:dsh-acp-agy:antigravity-chat']))
    })
    if (status === 'applied') previous = revision
    else if (!closed) warn('host update deferred; refresh again when idle')
  }

  const off = ctx.on('webserver/index-inject', (_, peer) => {
    if (closed || peer?.principal?.kind !== 'owner') return
    try {
      const next = inputs()
      if (markdown !== next || !existsSync(join(root, 'client.markdown.js'))) {
        execFileSync(process.execPath, ['scripts/build-markdown.mjs'], options)
        markdown = next
      }
      const baseline = modules?.artifactBaseline(id)
      if (baseline) {
        const { mtimeMs, ctimeMs, size } = statSync(baseline.path)
        const nextImages = stamp(imageChunk)
        if (images !== nextImages || mtimeMs !== baseline.mtimeMs || ctimeMs !== baseline.ctimeMs || size !== baseline.size) {
          execFileSync(process.execPath, ['--check', 'client.js'], options)
          execFileSync(process.execPath, ['--check', 'client.images.js'], options)
          modules.rebuilt(id)
          images = nextImages
        }
      }
    } catch { warn('client build failed; keeping previous generation') }
    try {
      const revision = hostRevision(root)
      if (!running && revision !== previous) {
        running = reload(revision).catch(() => warn('host update failed; check imports and HMR logs'))
          .finally(() => { running = undefined })
      }
    } catch { warn('host sources unavailable') }
  }, { prepend: true })
  return () => { closed = true; off() }
}
