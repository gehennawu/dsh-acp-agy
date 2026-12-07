import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { AntigravityChat } from '../host/chat.js'
import { CliInfoService } from '../host/cli-info.js'
import {
  CliUpdateService,
  compareSemver,
  extractBinaryFromTarGz,
  parseManifest,
  resolveManifestPlatform,
  validateDownloadUrl,
} from '../host/cli-update.js'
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

test('extractBinaryFromTarGz extracts antigravity and ignores unrelated entries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-tar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const archivePath = join(dir, 'release.tar.gz')
  const outPath = join(dir, 'antigravity.bin')
  writeFileSync(archivePath, buildTarGz([
    { name: 'README.txt', content: 'ignore me' },
    { name: './antigravity', content: '#!/bin/sh\necho 1.5.24\n' },
  ]))
  await extractBinaryFromTarGz(archivePath, outPath)
  assert.equal(readFileSync(outPath, 'utf8'), '#!/bin/sh\necho 1.5.24\n')

  const missingPath = join(dir, 'missing.tar.gz')
  writeFileSync(missingPath, buildTarGz([{ name: 'other', content: 'nope' }]))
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

  // Installing again when already up-to-date skips downloading the archive.
  const hitsBefore = server.hits.length
  const upToDate = await service.install()
  assert.equal(upToDate.ok, true)
  assert.equal(upToDate.value.updateAvailable, false)
  assert.equal(
    server.hits.slice(hitsBefore).filter(hit => hit === '/packages/agy_cli_linux_x64.tar.gz').length,
    0,
  )
})

test('CliUpdateService enforces the host process gate and writable permissions before downloading', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-gate-'))
  t.after(() => {
    try { chmodSync(dir, 0o755) } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const binPath = join(dir, 'agy')
  writeFileSync(binPath, `#!/usr/bin/env node\nconsole.log('1.5.23')\n`, { mode: 0o755 })

  const routes = new Map()
  const server = await startFixtureServer(routes)
  t.after(() => server.close())
  routes.set('/manifests/linux_amd64.json', () => ({
    contentType: 'application/json',
    body: JSON.stringify({
      version: '1.5.24',
      url: `${server.origin}/packages/agy_cli_linux_x64.tar.gz`,
      sha512: 'a'.repeat(128),
    }),
  }))

  let occupancy = 'busy'
  const gate = new AgentProcessGate(() => occupancy)
  const cliInfo = new CliInfoService({ executable: binPath })
  t.after(() => cliInfo.dispose())
  const service = new CliUpdateService({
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
  t.after(() => service.dispose())

  const busyResult = await service.install()
  assert.equal(busyResult.ok, false)
  assert.equal(busyResult.error.code, 'busy')
  assert.equal(server.hits.filter(hit => hit.startsWith('/packages/')).length, 0)

  occupancy = 'clear'
  // Offline mode fails closed with update-unavailable.
  const offline = new CliUpdateService({ mode: 'offline', enabled: false, executable: null })
  assert.equal((await offline.check()).error.code, 'update-unavailable')
  assert.equal((await offline.install()).error.code, 'update-unavailable')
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
})
