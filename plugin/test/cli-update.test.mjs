import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, createWriteStream, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { AntigravityChat } from '../host/chat.js'
import { MultiChat } from '../host/multi-chat.js'
import { CliInfoService } from '../host/cli-info.js'
import {
  CliUpdateService,
  compareSemver,
  extractBinaryFromTarGz,
  parseManifest,
  resolveManifestPlatform,
  validateDownloadUrl,
} from '../host/cli-update.js'
import { closeWriteStream, guardWriteStream, writeStreamChunk } from '../host/cli-archive.js'
import { normalizeConfig } from '../host/config.js'
import { AgentProcessGate } from '../host/process-gate.js'
import { registerChatRoutes, ROUTE_BASE } from '../host/routes.js'

/**
 * Build an in-memory `.tar.gz` archive containing the specified files.
 * @param {Array<{name: string, content: Buffer | string}>} entries - tar entries.
 * @returns {Buffer} gzipped tar archive.
 */
function buildTarGz(entries) {
  const blocks = []
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8')
    header.write('0000755\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let checksum = 0
    for (let i = 0; i < 512; i += 1) checksum += header[i]
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header)
    if (content.length > 0) {
      blocks.push(content)
      const pad = (512 - (content.length % 512)) % 512
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

function sha512Hex(buffer) {
  return createHash('sha512').update(buffer).digest('hex')
}

async function startFixtureServer(routes) {
  const hits = []
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    hits.push(path)
    const entry = routes.get(path)
    if (!entry) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const payload = typeof entry === 'function' ? entry() : entry
    res.writeHead(payload.status ?? 200, { 'Content-Type': payload.contentType ?? 'application/octet-stream' })
    res.end(payload.body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    origin: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

test('platform mapping and semver comparison handle official targets and versions', () => {
  assert.equal(resolveManifestPlatform({ platform: 'linux', arch: 'x64', isMusl: false }), 'linux_amd64')
  assert.equal(resolveManifestPlatform({ platform: 'linux', arch: 'x64', isMusl: true }), 'linux_amd64_musl')
  assert.equal(resolveManifestPlatform({ platform: 'linux', arch: 'arm64', isMusl: false }), 'linux_arm64')
  assert.equal(resolveManifestPlatform({ platform: 'linux', arch: 'arm64', isMusl: true }), 'linux_arm64_musl')
  assert.equal(resolveManifestPlatform({ platform: 'darwin', arch: 'arm64' }), 'darwin_arm64')
  assert.equal(resolveManifestPlatform({ platform: 'darwin', arch: 'x64' }), 'darwin_amd64')
  assert.equal(resolveManifestPlatform({ platform: 'win32', arch: 'x64' }), null)
  assert.equal(resolveManifestPlatform({ platform: 'linux', arch: 'ia32' }), null)

  assert.equal(compareSemver('1.5.23', '1.5.24'), -1)
  assert.equal(compareSemver('1.5.24', '1.5.24'), 0)
  assert.equal(compareSemver('1.10.0', '1.5.24'), 1)
  assert.equal(compareSemver('1.5.24-beta.1', '1.5.24'), -1)
  assert.equal(compareSemver('1.5.24-beta.2', '1.5.24-beta.10'), -1)
  assert.equal(compareSemver('bad', '1.5.24'), null)
})

test('manifest parser rejects non-HTTPS, third-party URLs and bad digests', () => {
  const validDigest = 'a'.repeat(128)
  const validUrl = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.24/linux-x64/cli.tar.gz'
  assert.deepEqual(parseManifest({ version: '1.5.24', url: validUrl, sha512: validDigest }), {
    version: '1.5.24',
    url: validUrl,
    sha512: validDigest,
  })
  assert.throws(() => validateDownloadUrl('http://storage.googleapis.com/antigravity-public/antigravity-cli/x.tar.gz'), {
    code: 'update-manifest-invalid',
  })
  assert.throws(() => validateDownloadUrl('https://evil.example.com/antigravity.tar.gz'), {
    code: 'update-manifest-invalid',
  })
  assert.throws(() => parseManifest({ version: 'not-semver', url: validUrl, sha512: validDigest }), {
    code: 'update-manifest-invalid',
  })
  assert.throws(() => parseManifest({ version: '1.5.24', url: validUrl, sha512: 'deadbeef' }), {
    code: 'update-manifest-invalid',
  })
})

test('Windows self-update is reported unsupported and fails closed before network or file work', async () => {
  let fetched = 0
  const service = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: '/opt/agy',
    platformInfo: { platform: 'win32', arch: 'x64' },
    fetchImpl: async () => {
      fetched += 1
      throw new Error('Windows update must not fetch')
    },
  })
  assert.equal(service.getStatus().supported, false)
  assert.equal((await service.check()).error.code, 'update-platform-unsupported')
  assert.equal((await service.install()).error.code, 'update-platform-unsupported')
  assert.equal(fetched, 0)
})

test('extractBinaryFromTarGz extracts antigravity or bin/antigravity and ignores unrelated entries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-tar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const archivePath = join(dir, 'release.tar.gz')
  const outPath = join(dir, 'antigravity.bin')
  writeFileSync(archivePath, buildTarGz([
    { name: 'README.txt', content: 'ignore me' },
    { name: './antigravity', content: '#!/bin/sh\necho 1.5.24\n' },
  ]))
  await extractBinaryFromTarGz(archivePath, outPath)
  assert.equal(statSync(outPath).mode & 0o077, 0, 'staged binary remains private until installation')
  assert.equal(readFileSync(outPath, 'utf8'), '#!/bin/sh\necho 1.5.24\n')

  const nestedPath = join(dir, 'nested.tar.gz')
  const nestedOut = join(dir, 'antigravity-nested.bin')
  writeFileSync(nestedPath, buildTarGz([
    { name: './bin/antigravity', content: '#!/bin/sh\necho 1.5.25\n' },
  ]))
  await extractBinaryFromTarGz(nestedPath, nestedOut)
  assert.equal(readFileSync(nestedOut, 'utf8'), '#!/bin/sh\necho 1.5.25\n')

  const missingPath = join(dir, 'missing.tar.gz')
  writeFileSync(missingPath, buildTarGz([{ name: 'other/antigravity', content: 'nope' }]))
  await assert.rejects(() => extractBinaryFromTarGz(missingPath, join(dir, 'unused')), {
    code: 'update-archive-invalid',
  })
})

test('CliUpdateService checks, downloads, verifies, and atomically updates the configured CLI binary', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const newBinary = Buffer.from(`#!/usr/bin/env node\nconsole.log('1.5.24')\n`, 'utf8')
  const archive = buildTarGz([{ name: 'antigravity', content: newBinary }])
  const archiveDigest = sha512Hex(archive)
  let manifestVersion = '1.5.24'
  let downloadDigest = archiveDigest

  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())

  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: manifestVersion,
      url: `${server.origin}/packages/agy_cli_linux_x64.tar.gz`,
      sha512: downloadDigest,
    }),
  }))
  routes.set('/packages/agy_cli_linux_x64.tar.gz', () => ({
    body: archive,
  }))

  const cliInfo = new CliInfoService({ executable: binPath })
  t.after(() => cliInfo.dispose())

  const service = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    manifestBaseUrl: `${server.origin}/manifests`,
    allowedDownloadPrefixes: [`${server.origin}/packages/`],
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
  })
  t.after(() => service.dispose())

  // Concurrent checks coalesce into a single manifest fetch.
  const [checkA, checkB] = await Promise.all([service.check(), service.check()])
  assert.equal(checkA.ok, true)
  assert.equal(checkB.ok, true)
  assert.equal(checkA.value.installedVersion, '1.5.23')
  assert.equal(checkA.value.latestVersion, '1.5.24')
  assert.equal(checkA.value.updateAvailable, true)
  assert.equal(server.hits.filter(hit => hit === '/manifests/linux_amd64.json').length, 1)

  // Checksum mismatch fails closed and leaves the existing binary untouched.
  downloadDigest = 'b'.repeat(128)
  const badDigest = await service.install()
  assert.equal(badDigest.ok, false)
  assert.equal(badDigest.error.code, 'update-checksum-mismatch')
  assert.match(readFileSync(binPath, 'utf8'), /1\.5\.23/)
  assert.deepEqual(readdirSync(dir), ['agy'], 'no staging temp files remain after failure')

  // Valid digest atomically replaces the binary and refreshes CliInfoService.
  downloadDigest = archiveDigest
  const installed = await service.install()
  assert.equal(installed.ok, true)
  assert.equal(installed.value.installedVersion, '1.5.24')
  assert.equal(installed.value.latestVersion, '1.5.24')
  assert.equal(installed.value.updateAvailable, false)
  assert.equal(installed.value.updatedToVersion, '1.5.24')
  assert.ok(installed.value.updatedAt)
  assert.match(readFileSync(binPath, 'utf8'), /1\.5\.24/)
  assert.equal((statSync(binPath).mode & 0o111) !== 0, true, 'executable bit is preserved')
  assert.deepEqual(readdirSync(dir), ['agy'], 'no staging temp files remain after success')

  // Installing again when already up-to-date skips runExclusive and skips downloading the archive.
  const hitsBefore = server.hits.length
  const upToDate = await service.install()
  assert.equal(upToDate.ok, true)
  assert.equal(upToDate.value.updateAvailable, false)
  assert.equal(
    server.hits.slice(hitsBefore).filter(hit => hit === '/packages/agy_cli_linux_x64.tar.gz').length,
    0,
  )
})

test('CliUpdateService preserves the existing CLI permission bits without widening access', async t => {
  const archive = buildTarGz([{
    name: 'antigravity',
    content: `#!/usr/bin/env node\nconsole.log('1.5.24')\n`,
  }])
  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: '1.5.24',
      url: `${server.origin}/packages/agy_cli_linux_x64.tar.gz`,
      sha512: sha512Hex(archive),
    }),
  }))
  routes.set('/packages/agy_cli_linux_x64.tar.gz', () => ({ body: archive }))

  for (const mode of [0o700, 0o750, 0o755]) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-update-mode-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const binPath = join(dir, 'agy')
    writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })
    chmodSync(binPath, mode)

    const cliInfo = new CliInfoService({ executable: binPath })
    const service = new CliUpdateService({
      mode: 'real',
      enabled: true,
      executable: binPath,
      cliInfo,
      manifestBaseUrl: `${server.origin}/manifests`,
      allowedDownloadPrefixes: [`${server.origin}/packages/`],
      platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
    })
    try {
      const result = await service.install()
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.value.updatedToVersion, '1.5.24')
      assert.equal(statSync(binPath).mode & 0o777, mode, `permission bits changed from ${mode.toString(8)}`)
      assert.deepEqual(readdirSync(dir), ['agy'])
    } finally {
      await service.dispose()
      cliInfo.dispose()
    }
  }
})

test('CliUpdateService reports a version mismatch after replacement and clears the previous success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-update-mismatch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  let manifestVersion = '1.5.24'
  let archive = buildTarGz([{ name: 'antigravity', content: `#!/usr/bin/env node\nconsole.log('1.5.24')\n` }])
  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: manifestVersion,
      url: `${server.origin}/packages/agy.tar.gz`,
      sha512: sha512Hex(archive),
    }),
  }))
  routes.set('/packages/agy.tar.gz', () => ({ body: archive }))

  const cliInfo = new CliInfoService({ executable: binPath })
  t.after(() => cliInfo.dispose())
  const service = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    manifestBaseUrl: `${server.origin}/manifests`,
    allowedDownloadPrefixes: [`${server.origin}/packages/`],
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
  })
  t.after(() => service.dispose())

  const first = await service.install()
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.updatedToVersion, '1.5.24')
  assert.ok(first.value.updatedAt)

  manifestVersion = '1.5.25'
  archive = buildTarGz([{ name: 'antigravity', content: `#!/usr/bin/env node\nconsole.log('1.5.26')\n` }])
  const second = await service.install()
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'update-version-mismatch')
  assert.match(second.error.message, /1\.5\.26/)
  assert.match(second.error.message, /1\.5\.25/)
  assert.equal(second.value.installedVersion, '1.5.26')
  assert.equal(second.value.error.code, 'update-version-mismatch')
  assert.equal(second.value.stage, 'error')
  assert.equal(second.value.updatedAt, null, 'a failed replacement must not retain the old success timestamp')
  assert.equal(second.value.updatedToVersion, null, 'a failed replacement must not retain the old success version')
  assert.equal(second.value.logs.some(entry => entry.code === 'install-complete'), false)
  assert.ok(second.value.logs.some(entry => (
    entry.level === 'error' && entry.code === 'failed' && entry.params?.code === 'update-version-mismatch'
  )))
  assert.match(readFileSync(binPath, 'utf8'), /1\.5\.26/)
  assert.deepEqual(readdirSync(dir), ['agy'])
})

test('CliUpdateService reports an unverifiable installed version without claiming success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-update-unverified-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const archive = buildTarGz([{
    name: 'antigravity',
    content: `#!/usr/bin/env node\nconsole.log('development build')\n`,
  }])
  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: '1.5.24',
      url: `${server.origin}/packages/agy.tar.gz`,
      sha512: sha512Hex(archive),
    }),
  }))
  routes.set('/packages/agy.tar.gz', () => ({ body: archive }))

  const cliInfo = new CliInfoService({ executable: binPath })
  t.after(() => cliInfo.dispose())
  const service = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    manifestBaseUrl: `${server.origin}/manifests`,
    allowedDownloadPrefixes: [`${server.origin}/packages/`],
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
  })
  t.after(() => service.dispose())

  const result = await service.install()
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'update-version-unverified')
  assert.match(result.error.message, /1\.5\.24/)
  assert.equal(result.value.installedVersion, null)
  assert.equal(result.value.error.code, 'update-version-unverified')
  assert.equal(result.value.stage, 'error')
  assert.equal(result.value.updatedAt, null)
  assert.equal(result.value.updatedToVersion, null)
  assert.equal(result.value.logs.some(entry => entry.code === 'install-complete'), false)
  assert.ok(result.value.logs.some(entry => (
    entry.level === 'error' && entry.code === 'failed' && entry.params?.code === 'update-version-unverified'
  )))
  assert.match(readFileSync(binPath, 'utf8'), /development build/)
  assert.deepEqual(readdirSync(dir), ['agy'])
})

test('CliUpdateService downloads without holding the gate and enforces gate and permissions cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-gate-'))
  t.after(() => {
    try { chmodSync(dir, 0o755) } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const newBinary = Buffer.from(`#!/usr/bin/env node\nconsole.log('1.5.24')\n`, 'utf8')
  const archive = buildTarGz([{ name: 'antigravity', content: newBinary }])
  let lockHeldDuringDownload = null
  let exclusiveCalls = 0
  let occupancy = 'busy'
  const gate = new AgentProcessGate(() => occupancy)

  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: '1.5.24',
      url: `${server.origin}/packages/agy_cli_linux_x64.tar.gz`,
      sha512: sha512Hex(archive),
    }),
  }))
  routes.set('/packages/agy_cli_linux_x64.tar.gz', () => {
    lockHeldDuringDownload = gate.held
    return { body: archive }
  })

  const cliInfo = new CliInfoService({ executable: binPath })
  t.after(() => cliInfo.dispose())
  const service = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    runExclusive: task => {
      exclusiveCalls += 1
      const slot = gate.tryAcquire()
      if (!slot.release) {
        const err = new Error(slot.message)
        err.code = slot.code
        throw err
      }
      return Promise.resolve().then(task).finally(() => slot.release())
    },
    manifestBaseUrl: `${server.origin}/manifests`,
    allowedDownloadPrefixes: [`${server.origin}/packages/`],
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
  })
  t.after(() => service.dispose())

  // Download and staging proceed without locking the process gate; replacement
  // still fails closed when a foreign agy is running and cleans up temp files.
  const busyResult = await service.install()
  assert.equal(busyResult.ok, false)
  assert.equal(busyResult.error.code, 'busy')
  assert.equal(lockHeldDuringDownload, false)
  assert.equal(exclusiveCalls, 1)
  assert.match(readFileSync(binPath, 'utf8'), /1\.5\.23/)
  assert.deepEqual(readdirSync(dir), ['agy'])

  // Clear occupancy replaces atomically; repeating when up-to-date never enters runExclusive.
  occupancy = 'clear'
  const okResult = await service.install()
  assert.equal(okResult.ok, true)
  assert.equal(okResult.value.installedVersion, '1.5.24')
  assert.equal(exclusiveCalls, 2)
  const upToDate = await service.install()
  assert.equal(upToDate.ok, true)
  assert.equal(exclusiveCalls, 2)

  // Unwritable directory fails before downloading.
  const hitsBeforeDenied = server.hits.length
  chmodSync(dir, 0o555)
  const denied = await service.install()
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'update-permission-denied')
  assert.equal(server.hits.slice(hitsBeforeDenied).filter(hit => hit.startsWith('/packages/')).length, 0)

  // Offline mode fails closed with update-unavailable.
  const offline = new CliUpdateService({ mode: 'offline', enabled: false, executable: null })
  assert.equal((await offline.check()).error.code, 'update-unavailable')
  assert.equal((await offline.install()).error.code, 'update-unavailable')
})

test('AntigravityChat suspends an idle ready session for update replacement and blocks active turns', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-chat-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fixturePath = fileURLToPath(new URL('../fixtures/offline-acp-agent.mjs', import.meta.url))
  const statePath = join(dir, 'agent-state.json')
  const wrapper = version => `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
if (process.argv.includes('--version')) {
  console.log('${version}')
  process.exit(0)
}
const res = spawnSync(process.execPath, [${JSON.stringify(fixturePath)}, '--state=${statePath}', ...process.argv.slice(2)], {
  stdio: 'inherit',
})
process.exit(res.status ?? 1)
`
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, wrapper('1.5.23'), { mode: 0o755 })

  const platformKey = resolveManifestPlatform()
  assert.ok(platformKey)
  const archive = buildTarGz([{ name: 'antigravity', content: wrapper('1.5.24') }])
  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  const packageUrl = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.24/agy.tar.gz'
  routes.set(`/manifests/${platformKey}.json`, () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: '1.5.24',
      url: packageUrl,
      sha512: sha512Hex(archive),
    }),
  }))
  routes.set('/packages/agy.tar.gz', () => ({ body: archive }))

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const text = String(url)
    if (text.endsWith(`/manifests/${platformKey}.json`)) {
      return new Response(JSON.stringify({
        version: '1.5.24',
        url: packageUrl,
        sha512: sha512Hex(archive),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (text === packageUrl) {
      return new Response(archive, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }
    return originalFetch(url, init)
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const config = normalizeConfig({ mode: 'real', real: { enabled: true, command: binPath, args: [] }, sessionWorkingDirectory: dir })
  const gate = new AgentProcessGate(() => 'clear')
  const cliInfo = new CliInfoService({ executable: binPath })
  const chat = new AntigravityChat(config, () => [{ path: dir, name: 'proj' }], null, null, null, cliInfo, gate)
  t.after(() => chat.dispose())

  const connected = await chat.connect(dir)
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const sessionId = chat.getSnapshot().sessionId
  assert.ok(sessionId)
  assert.equal(chat.getSnapshot().phase, 'ready')
  assert.equal(gate.held, true)

  // While a turn is waiting for permission (active turn), updating fails closed with busy.
  const sent = chat.send({ text: '/fixture-mixed-permission' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  while (chat.getSnapshot().permission === null) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const blockedDuringTurn = await chat.installCliUpdate()
  assert.equal(blockedDuringTurn.ok, false)
  assert.equal(blockedDuringTurn.error.code, 'busy')
  assert.match(readFileSync(binPath, 'utf8'), /1\.5\.23/)
  assert.equal(chat.getSnapshot().phase, 'working')
  chat.cancel()
  while (chat.getSnapshot().phase !== 'ready') {
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  // Once idle in ready, updating suspends the session, waits for exit, replaces atomically, and updates version.
  const updated = await chat.installCliUpdate()
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.equal(updated.value.installedVersion, '1.5.24')
  assert.equal(chat.getSnapshot().phase, 'idle')
  assert.equal(chat.getSnapshot().idleSession?.sessionId, sessionId)
  assert.equal(gate.held, false)
  assert.match(readFileSync(binPath, 'utf8'), /1\.5\.24/)
})

test('HTTP /cli-update/check and /cli-update/install wire into AntigravityChat and diagnostics', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-http-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const archive = buildTarGz([{ name: 'antigravity', content: `#!/usr/bin/env node\nconsole.log('1.5.24')\n` }])
  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: '1.5.24',
      url: `${server.origin}/packages/agy.tar.gz`,
      sha512: sha512Hex(archive),
    }),
  }))
  routes.set('/packages/agy.tar.gz', () => ({ body: archive }))

  const config = normalizeConfig({ mode: 'real', real: { enabled: true, command: binPath } })
  const cliInfo = new CliInfoService({ executable: binPath })
  const gate = new AgentProcessGate(() => 'clear')
  const cliUpdate = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    runExclusive: task => {
      const slot = gate.tryAcquire()
      if (!slot.release) {
        const err = new Error(slot.message)
        err.code = slot.code
        throw err
      }
      return Promise.resolve().then(task).finally(() => slot.release())
    },
    manifestBaseUrl: `${server.origin}/manifests`,
    allowedDownloadPrefixes: [`${server.origin}/packages/`],
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
  })
  const chat = new AntigravityChat(config, () => [], null, null, null, cliInfo, gate, cliUpdate)

  const appRoutes = new Map()
  const disposeRoutes = registerChatRoutes({
    webServer: {
      register(route) {
        appRoutes.set(route.path, route.handler)
        return () => appRoutes.delete(route.path)
      },
    },
  }, chat, config)
  const appServer = createServer((req, res) => {
    const handler = appRoutes.get(new URL(req.url, 'http://localhost').pathname)
    if (!handler) { res.writeHead(404); res.end(); return }
    handler(req, res)
  })
  await new Promise(resolve => appServer.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${appServer.address().port}${ROUTE_BASE}`
  t.after(async () => {
    disposeRoutes()
    await new Promise(resolve => appServer.close(() => resolve()))
    chat.dispose()
  })

  const checkRes = await (await fetch(`${base}/cli-update/check`, { method: 'POST' })).json()
  assert.equal(checkRes.ok, true)
  assert.equal(checkRes.value.updateAvailable, true)
  assert.equal(checkRes.value.latestVersion, '1.5.24')

  const installRes = await (await fetch(`${base}/cli-update/install`, { method: 'POST' })).json()
  assert.equal(installRes.ok, true)
  assert.equal(installRes.value.installedVersion, '1.5.24')
  assert.equal(installRes.value.updateAvailable, false)

  const diagRes = await (await fetch(`${base}/diagnostics`)).json()
  assert.equal(diagRes.ok, true)
  assert.equal(diagRes.value.cli.installedVersion, '1.5.24')
  assert.equal(diagRes.value.cliUpdate.updateAvailable, false)
  assert.equal(diagRes.value.cliUpdate.updatedToVersion, '1.5.24')
  assert.equal(diagRes.value.cliUpdate.stage, 'done')
  assert.ok(Array.isArray(diagRes.value.cliUpdate.logs))
  assert.ok(diagRes.value.cliUpdate.logs.some(entry => entry.code === 'install-complete'))
})

test('CliUpdateService reports live download bytes, stage transitions, and failure logs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-progress-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const archive = buildTarGz([{ name: 'antigravity', content: `#!/usr/bin/env node\nconsole.log('1.5.24')\n` }])
  const half = Math.floor(archive.length / 2)
  const snapshots = []
  let service

  const cliInfo = new CliInfoService({ executable: binPath })
  t.after(() => cliInfo.dispose())

  service = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
    manifestBaseUrl: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/manifests',
    fetchImpl: async url => {
      if (String(url).endsWith('.json')) {
        return new Response(JSON.stringify({
          version: '1.5.24',
          url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.24/agy.tar.gz',
          sha512: sha512Hex(archive),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(archive.subarray(0, half))
          await new Promise(resolve => setTimeout(resolve, 15))
          snapshots.push(service.getStatus())
          controller.enqueue(archive.subarray(half))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(archive.length),
        },
      })
    },
  })
  t.after(() => service.dispose())

  const okRes = await service.install()
  assert.equal(okRes.ok, true)
  assert.equal(okRes.value.installing, false)
  assert.equal(okRes.value.checking, false)
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].installing, true)
  assert.equal(snapshots[0].stage, 'downloading')
  assert.equal(snapshots[0].totalBytes, archive.length)
  assert.equal(snapshots[0].downloadedBytes, half)
  assert.equal(okRes.value.stage, 'done')
  assert.equal(okRes.value.downloadedBytes, archive.length)
  assert.equal(okRes.value.totalBytes, archive.length)
  assert.ok(okRes.value.logs.some(entry => entry.code === 'download-start'))
  assert.ok(okRes.value.logs.some(entry => entry.code === 'download-progress' && entry.params?.percent === 50))
  assert.ok(okRes.value.logs.some(entry => entry.code === 'download-verified'))
  assert.ok(okRes.value.logs.some(entry => entry.code === 'install-complete'))

  // Failure path logs an error entry, clears checking/installing, and sets stage to error.
  const failing = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
    fetchImpl: async () => new Response('down', { status: 502 }),
  })
  t.after(() => failing.dispose())
  const errRes = await failing.check()
  assert.equal(errRes.ok, false)
  assert.equal(errRes.value.checking, false)
  assert.equal(errRes.value.installing, false)
  assert.equal(errRes.value.stage, 'error')
  assert.ok(errRes.value.logs.some(entry => entry.level === 'error' && entry.code === 'failed'))
})

test('extractBinaryFromTarGz handles backpressure without leaking error listeners', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-tar-bp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const payload = Buffer.alloc(512 * 1024, 0x61)
  const archivePath = join(dir, 'large.tar.gz')
  const outPath = join(dir, 'antigravity.bin')
  writeFileSync(archivePath, buildTarGz([{ name: 'antigravity', content: payload }]))

  let warnings = 0
  const onWarning = warning => {
    if (warning?.name === 'MaxListenersExceededWarning') warnings += 1
  }
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))

  await extractBinaryFromTarGz(archivePath, outPath)
  assert.equal(statSync(outPath).size, payload.length)
  assert.equal(warnings, 0)
})

test('client CLI update logs retain version details for unverified and mismatched replacements', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = source.indexOf('function settingsCliUpdateText(')
  const end = source.indexOf('/**\n     * Render live CLI update progress', start)
  assert.ok(start > 0 && end > start)
  const helpers = new Function(
    'formatMegabytes',
    `${source.slice(start, end)}\nreturn { settingsCliUpdateText, cliUpdateLogText }`,
  )(() => '0 MB')
  const t = key => key

  const mismatchMsg = 'CLI binary was replaced, but it reports 1.5.26 instead of 1.5.25.'
  const unverifiedMsg = 'CLI binary was replaced, but its installed version could not be verified against 1.5.25.'

  assert.equal(
    helpers.cliUpdateLogText(t, { code: 'failed', message: mismatchMsg, params: { code: 'update-version-mismatch' } }),
    `diag.cli.updateVersionMismatch (${mismatchMsg})`,
  )
  assert.equal(
    helpers.cliUpdateLogText(t, { code: 'failed', message: unverifiedMsg, params: { code: 'update-version-unverified' } }),
    `diag.cli.updateVersionUnverified (${unverifiedMsg})`,
  )
})

test('closeWriteStream waits until the underlying file descriptor is closed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-close-stream-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outPath = join(dir, 'staged')
  const writer = createWriteStream(outPath, { flags: 'wx', mode: 0o600 })
  writer.write('#!/usr/bin/env node\nconsole.log("1.5.24")\n')
  await closeWriteStream(writer)
  assert.equal(writer.closed, true)
})

test('CliUpdateService falls back to runningVersion when installedVersion cannot be probed while agy is active', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-running-ver-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const archive = buildTarGz([{ name: 'antigravity', content: `#!/usr/bin/env node\nconsole.log('1.5.24')\n` }])
  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: '1.5.24',
      url: `${server.origin}/packages/agy.tar.gz`,
      sha512: sha512Hex(archive),
    }),
  }))

  let installedVersion = null
  const runningVersion = '1.5.23'
  const cliInfo = {
    read: () => ({ path: binPath, installedAt: null, installedVersion }),
    ensure: async () => ({ path: binPath, installedAt: null, installedVersion }),
    invalidate: () => {},
  }
  const service = new CliUpdateService({
    mode: 'real',
    enabled: true,
    executable: binPath,
    cliInfo,
    getRunningVersion: () => runningVersion,
    manifestBaseUrl: `${server.origin}/manifests`,
    allowedDownloadPrefixes: [`${server.origin}/packages/`],
    platformInfo: { platform: 'linux', arch: 'x64', isMusl: false },
  })
  t.after(() => service.dispose())

  // While installedVersion is null (blocked by active agy), runningVersion still detects the update.
  const checked = await service.check()
  assert.equal(checked.ok, true)
  assert.equal(checked.value.installedVersion, null)
  assert.equal(checked.value.latestVersion, '1.5.24')
  assert.equal(checked.value.updateAvailable, true)
  assert.ok(checked.value.logs.some(entry => entry.code === 'check-available'))

  // Once the on-disk binary is already on 1.5.24, installedVersion takes precedence over older runningVersion.
  installedVersion = '1.5.24'
  assert.equal(service.getStatus().updateAvailable, false)
})

test('MultiChat shares CLI update state across slots while sessions are open', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-multichat-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const platformKey = resolveManifestPlatform()
  assert.ok(platformKey)
  const archive = buildTarGz([{ name: 'antigravity', content: `#!/usr/bin/env node\nconsole.log('1.5.24')\n` }])
  const packageUrl = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.24/agy.tar.gz'
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith(`/manifests/${platformKey}.json`)) {
      return new Response(JSON.stringify({
        version: '1.5.24',
        url: packageUrl,
        sha512: sha512Hex(archive),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(url, init)
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const wsA = join(dir, 'ws-a')
  const wsB = join(dir, 'ws-b')
  writeFileSync(join(dir, 'placeholder'), '')
  const config = normalizeConfig({ mode: 'real', real: { enabled: true, command: binPath, args: [] }, sessionWorkingDirectory: dir })
  const gate = new AgentProcessGate(() => 'clear')
  const chat = new MultiChat(config, () => [{ path: dir, title: 'root' }, { path: wsA, title: 'A' }, { path: wsB, title: 'B' }], null, gate)
  t.after(() => chat.dispose())

  const checked = await chat.checkCliUpdate()
  assert.equal(checked.ok, true, JSON.stringify(checked))
  assert.equal(checked.value.latestVersion, '1.5.24')
  assert.equal(checked.value.updateAvailable, true)

  // Selecting another workspace creates a new slot, which must retain the shared update check result.
  const switched = chat.selectWorkspace(wsB)
  assert.equal(switched.ok, true, JSON.stringify(switched))
  const diag = chat.getDiagnostics()
  assert.equal(diag.cliUpdate.latestVersion, '1.5.24')
  assert.equal(diag.cliUpdate.updateAvailable, true)
})

test('writeStreamChunk and closeWriteStream trap delayed async ENOSPC without uncaught error events', async () => {
  const diskFull = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
  const writer = new Writable({
    highWaterMark: 64 * 1024,
    write(_chunk, _encoding, callback) {
      // Return true to the caller (below highWaterMark), then fail asynchronously.
      setImmediate(() => callback(diskFull))
    },
  })

  await writeStreamChunk(writer, Buffer.alloc(16 * 1024, 0x61))
  assert.ok(writer.listenerCount('error') >= 1, 'writer must retain a persistent error listener after non-backpressured writes')

  // Allow the delayed ENOSPC error to fire before the next stream call.
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  await assert.rejects(() => writeStreamChunk(writer, Buffer.alloc(1024, 0x62)), { code: 'ENOSPC' })
  await assert.rejects(() => closeWriteStream(writer), { code: 'ENOSPC' })
})

test('guardWriteStream and extractBinaryFromTarGz handle open and source-read failures without uncaught errors', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-stream-err-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. Direct createWriteStream open failure (missing parent directory -> ENOENT).
  const badTarget = join(dir, 'missing-parent', 'download.tar.gz')
  const failingWriter = createWriteStream(badTarget, { flags: 'wx', mode: 0o600 })
  guardWriteStream(failingWriter)
  assert.ok(failingWriter.listenerCount('error') >= 1)
  if (!failingWriter.closed) {
    await new Promise(resolve => failingWriter.once('close', resolve))
  }
  await assert.rejects(() => writeStreamChunk(failingWriter, Buffer.from('chunk')), { code: 'ENOENT' })
  await assert.rejects(() => closeWriteStream(failingWriter), { code: 'ENOENT' })

  // 2. Archive extraction destination open failure (existing file with flags: wx -> EEXIST).
  const archivePath = join(dir, 'valid.tar.gz')
  writeFileSync(archivePath, buildTarGz([{ name: 'antigravity', content: 'binary-bytes' }]))
  const existingOut = join(dir, 'already-exists')
  writeFileSync(existingOut, 'occupied')
  await assert.rejects(() => extractBinaryFromTarGz(archivePath, existingOut), { code: 'EEXIST' })

  // 3. Archive extraction destination open failure (missing parent -> ENOENT).
  await assert.rejects(
    () => extractBinaryFromTarGz(archivePath, join(dir, 'no-such-dir', 'antigravity')),
    { code: 'ENOENT' },
  )

  // 4. Archive source read failure (missing archive -> ENOENT; directory as archive -> EISDIR).
  await assert.rejects(
    () => extractBinaryFromTarGz(join(dir, 'nonexistent.tar.gz'), join(dir, 'unused-1')),
    { code: 'ENOENT' },
  )
  await assert.rejects(
    () => extractBinaryFromTarGz(dir, join(dir, 'unused-2')),
    { code: 'EISDIR' },
  )
})
