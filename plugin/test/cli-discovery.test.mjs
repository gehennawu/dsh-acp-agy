import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverAgy } from '../host/cli-discovery.js'

/**
 * Discovery is exercised on the real filesystem for POSIX, and through an
 * in-memory stat seam for Windows so both syntaxes stay testable on one host.
 */

const posixResult = (path, source) => ({ platform: 'linux', path, source })

function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acp-discovery-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function put(directory, name, { executable }) {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, name)
  writeFileSync(path, '#!/bin/sh\nexit 0\n')
  chmodSync(path, executable ? 0o755 : 0o644)
  return path
}

function virtualFs(paths) {
  const files = new Set(paths)
  const stats = []
  return {
    stats,
    stat(path) {
      stats.push(path)
      if (!files.has(path)) {
        const error = new Error(`ENOENT: ${path}`)
        error.code = 'ENOENT'
        throw error
      }
      return { isFile: () => true }
    },
    access() {
      throw new Error('Windows discovery must not check a POSIX execute bit')
    },
  }
}

test('POSIX PATH lookup skips missing, directory and non-executable candidates', t => {
  const root = workspace(t)
  const directoryHit = join(root, 'first')
  mkdirSync(join(directoryHit, 'agy'), { recursive: true })
  const nonExecutable = put(join(root, 'second'), 'agy', { executable: false })
  const expected = put(join(root, 'third'), 'agy', { executable: true })
  const later = put(join(root, 'later'), 'agy', { executable: true })
  const result = discoverAgy({
    platform: 'linux',
    env: { PATH: [directoryHit, join(root, 'second'), join(root, 'third'), join(root, 'later')].join(':') },
  })
  assert.deepEqual(result, posixResult(expected, 'path'))
  assert.notEqual(result.path, nonExecutable)
  assert.notEqual(result.path, later)
})

test('POSIX configured absolute paths are authoritative and symlinks count', t => {
  const root = workspace(t)
  const target = put(join(root, 'install'), 'agy', { executable: true })
  const link = join(root, 'bin', 'agy')
  mkdirSync(join(root, 'bin'), { recursive: true })
  symlinkSync(target, link)
  const onPath = put(join(root, 'path'), 'agy', { executable: true })

  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: link, env: { PATH: join(root, 'path') } }),
    posixResult(link, 'configured'),
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: `  "${target}"  `, env: { PATH: join(root, 'path') } }),
    posixResult(target, 'configured'),
    'surrounding whitespace and one pair of quotes are accepted',
  )
  assert.notEqual(link, target)
  assert.notEqual(onPath, link)
})

test('POSIX invalid absolute commands are terminal, with no PATH fallback', t => {
  const root = workspace(t)
  const onPath = put(join(root, 'path'), 'agy', { executable: true })
  const nonExecutable = put(join(root, 'plain'), 'agy', { executable: false })
  const directory = join(root, 'directory')
  mkdirSync(directory, { recursive: true })
  const brokenLink = join(root, 'broken')
  symlinkSync(join(root, 'missing-target'), brokenLink)

  for (const command of [join(root, 'missing', 'agy'), nonExecutable, directory, brokenLink]) {
    const result = discoverAgy({ platform: 'linux', command, env: { PATH: join(root, 'path') } })
    assert.deepEqual(result, posixResult(null, null), `terminal for ${command}`)
  }
  assert.equal(discoverAgy({ platform: 'linux', command: onPath }).source, 'configured')
})

test('POSIX relative commands are refused instead of resolved against the cwd', t => {
  const root = workspace(t)
  const directory = join(root, 'bin')
  const expected = put(directory, 'agy', { executable: true })

  for (const command of ['./agy', 'bin/agy', '../agy']) {
    assert.deepEqual(
      discoverAgy({ platform: 'linux', command, env: { PATH: directory } }),
      posixResult(null, null),
      `relative command ${command}`,
    )
  }
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: 'agy', env: { PATH: directory } }),
    posixResult(expected, 'path'),
    'a bare program name is a PATH lookup, not a cwd lookup',
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: '   ', env: { PATH: directory } }),
    posixResult(expected, 'path'),
    'a blank command means auto-detection',
  )
})

test('POSIX PATH entries that are empty or relative are never probed', t => {
  const root = workspace(t)
  const directory = join(root, 'bin')
  const expected = put(directory, 'agy', { executable: true })
  const calls = []
  const stat = path => {
    calls.push(path)
    throw new Error('unexpected probe')
  }
  const empty = discoverAgy({ platform: 'linux', env: { PATH: '.:bin::' }, stat, access: () => {} })
  assert.deepEqual(empty, posixResult(null, null))
  assert.deepEqual(calls, [], 'no candidate is built from a relative or empty entry')

  const probed = []
  const found = discoverAgy({
    platform: 'linux',
    env: { PATH: `.::${directory}` },
    stat: path => {
      probed.push(path)
      return { isFile: () => true }
    },
    access: () => {},
  })
  assert.deepEqual(found, posixResult(expected, 'path'))
  assert.ok(probed.length > 0)
  assert.ok(probed.every(path => path.startsWith('/')), 'only absolute candidates are probed')
})

test('auto-detection without a command is PATH on POSIX and nothing without PATH', () => {
  const emptyFs = virtualFs([])
  assert.deepEqual(
    discoverAgy({ platform: 'darwin', env: {}, stat: emptyFs.stat, access: () => {} }),
    { platform: 'darwin', path: null, source: null },
  )
  assert.deepEqual(discoverAgy({ platform: 'linux', env: { PATH: '' } }), posixResult(null, null))
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: 42, env: { PATH: '' } }),
    posixResult(null, null),
    'a non-string command means auto-detection',
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: null, env: { PATH: '' } }),
    posixResult(null, null),
  )
})

test('POSIX auto-detection checks the per-user install before PATH', t => {
  const root = workspace(t)
  const home = join(root, 'home')
  const expected = put(join(home, '.local', 'bin'), 'agy', { executable: true })
  const onPath = put(join(root, 'path'), 'agy', { executable: true })
  const elsewhere = join(root, 'elsewhere')

  assert.deepEqual(
    discoverAgy({ platform: 'linux', env: { HOME: home, PATH: join(root, 'path') } }),
    posixResult(expected, 'default'),
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', homedir: home, env: { HOME: elsewhere, PATH: join(root, 'path') } }),
    posixResult(expected, 'default'),
    'the homedir seam wins over HOME',
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', homedir: elsewhere, env: { HOME: home, PATH: join(root, 'path') } }),
    posixResult(onPath, 'path'),
    'no silent fallback to HOME when the homedir seam is given',
  )

  const nonExecutableHome = join(root, 'plain-home')
  put(join(nonExecutableHome, '.local', 'bin'), 'agy', { executable: false })
  assert.deepEqual(
    discoverAgy({ platform: 'linux', homedir: nonExecutableHome, env: { PATH: join(root, 'path') } }),
    posixResult(onPath, 'path'),
    'a non-executable per-user candidate does not win',
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', env: { HOME: '.', PATH: join(root, 'path') } }),
    posixResult(onPath, 'path'),
    'a relative HOME is never resolved against the cwd',
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: 'agy', homedir: home, env: { PATH: '' } }),
    posixResult(null, null),
    'a configured command never falls back to the default directory',
  )

  const geminiHome = join(root, 'gemini-home')
  const geminiBin = put(join(geminiHome, '.gemini', 'bin'), 'agy', { executable: true })
  assert.deepEqual(
    discoverAgy({ platform: 'linux', homedir: geminiHome, env: { PATH: join(root, 'path') } }),
    posixResult(geminiBin, 'default'),
    '~/.gemini/bin/agy is checked before PATH when ~/.local/bin/agy is absent',
  )
  const localAndGemini = join(root, 'both-home')
  const localWin = put(join(localAndGemini, '.local', 'bin'), 'agy', { executable: true })
  put(join(localAndGemini, '.gemini', 'bin'), 'agy', { executable: true })
  assert.deepEqual(
    discoverAgy({ platform: 'linux', homedir: localAndGemini, env: { PATH: join(root, 'path') } }),
    posixResult(localWin, 'default'),
    '~/.local/bin/agy takes precedence over ~/.gemini/bin/agy',
  )
})

test('macOS auto-detection falls back to standard Homebrew and /usr/local/bin directories after PATH', () => {
  const homebrewOnly = virtualFs(['/opt/homebrew/bin/agy', '/usr/local/bin/agy'])
  assert.deepEqual(
    discoverAgy({ platform: 'darwin', env: {}, stat: homebrewOnly.stat, access: () => {} }),
    { platform: 'darwin', path: '/opt/homebrew/bin/agy', source: 'default' },
    'Apple Silicon Homebrew is checked before /usr/local/bin',
  )

  const usrLocalOnly = virtualFs(['/usr/local/bin/agy'])
  assert.deepEqual(
    discoverAgy({ platform: 'darwin', env: {}, stat: usrLocalOnly.stat, access: () => {} }),
    { platform: 'darwin', path: '/usr/local/bin/agy', source: 'default' },
  )

  const pathAndHomebrew = virtualFs(['/custom/bin/agy', '/opt/homebrew/bin/agy'])
  assert.deepEqual(
    discoverAgy({ platform: 'darwin', env: { PATH: '/custom/bin' }, stat: pathAndHomebrew.stat, access: () => {} }),
    { platform: 'darwin', path: '/custom/bin/agy', source: 'path' },
    'explicit PATH wins over macOS fallback directories',
  )

  assert.deepEqual(
    discoverAgy({ platform: 'darwin', command: 'agy', env: { PATH: '' }, stat: homebrewOnly.stat, access: () => {} }),
    { platform: 'darwin', path: null, source: null },
    'a bare configured command never falls back to macOS default directories',
  )

  assert.deepEqual(
    discoverAgy({ platform: 'linux', env: { PATH: '' }, stat: homebrewOnly.stat, access: () => {} }),
    posixResult(null, null),
    'Linux does not probe macOS Homebrew fallback directories',
  )
})

test('Windows auto-detection prefers the drive-qualified LOCALAPPDATA install', () => {
  const localAppData = 'C:\\Users\\u\\AppData\\Local'
  const defaultExe = `${localAppData}\\agy\\bin\\agy.exe`
  const pathExe = 'C:\\Tools\\agy.exe'
  const fs = virtualFs([defaultExe, pathExe])

  const result = discoverAgy({
    platform: 'win32',
    env: { LocalAppData: localAppData, Path: 'C:\\Tools' },
    stat: fs.stat,
    access: fs.access,
  })
  assert.deepEqual(result, { platform: 'win32', path: defaultExe, source: 'default' })
  assert.deepEqual(fs.stats, [defaultExe], 'PATH is not touched when the per-user install exists')
})

test('Windows auto-detection falls back to PATH for agy.exe only', () => {
  const pathExe = 'C:\\Tools\\agy.exe'
  const fs = virtualFs([pathExe])
  const result = discoverAgy({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: 'C:\\Tools' },
    stat: fs.stat,
    access: fs.access,
  })
  assert.deepEqual(result, { platform: 'win32', path: pathExe, source: 'path' })

  const wrappers = virtualFs([
    'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.cmd',
    'C:\\Tools\\agy',
    'C:\\Tools\\agy.bat',
  ])
  const rejected = discoverAgy({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: 'C:\\Tools' },
    stat: wrappers.stat,
    access: wrappers.access,
  })
  assert.deepEqual(rejected, { platform: 'win32', path: null, source: null })
  assert.ok(wrappers.stats.length > 0)
  assert.ok(
    wrappers.stats.every(path => path.toLowerCase().endsWith('.exe')),
    'auto-detection probes the native executable name only',
  )
})

test('Windows PATH parsing keeps drive letters, accepts quoted local entries and skips the rest', () => {
  const quoted = 'C:\\Quoted'
  const fs = virtualFs([`${quoted}\\agy.exe`, 'C:\\Tools\\agy.exe', '\\\\server\\share\\agy.exe'])
  const result = discoverAgy({
    platform: 'win32',
    env: { PATH: `;.\\bin;bin;"${quoted}";\\\\server\\share;C:\\Tools` },
    stat: fs.stat,
    access: fs.access,
  })
  assert.deepEqual(result, { platform: 'win32', path: `${quoted}\\agy.exe`, source: 'path' })
  assert.ok(fs.stats.every(path => /^[A-Za-z]:\\/.test(path)), 'relative and UNC entries are never probed')

  const uncLocalAppData = virtualFs(['C:\\Tools\\agy.exe'])
  const fromPath = discoverAgy({
    platform: 'win32',
    env: { LOCALAPPDATA: '\\\\server\\share\\local', PATH: 'C:\\Tools' },
    stat: uncLocalAppData.stat,
    access: uncLocalAppData.access,
  })
  assert.deepEqual(fromPath, { platform: 'win32', path: 'C:\\Tools\\agy.exe', source: 'path' })
  assert.ok(uncLocalAppData.stats.every(path => /^[A-Za-z]:\\/.test(path)))
})

test('Windows configured commands are validated and never fall back', () => {
  const defaultExe = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe'
  const fs = virtualFs([defaultExe, 'C:\\Tools\\agy.exe', 'C:\\Tools\\agy.cmd'])
  const base = {
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: 'C:\\Tools' },
    stat: fs.stat,
    access: fs.access,
  }

  assert.deepEqual(
    discoverAgy({ ...base, command: 'C:\\Tools\\agy.exe' }),
    { platform: 'win32', path: 'C:\\Tools\\agy.exe', source: 'configured' },
  )
  assert.deepEqual(
    discoverAgy({ ...base, command: 'C:/Tools/agy.exe' }),
    { platform: 'win32', path: 'C:\\Tools\\agy.exe', source: 'configured' },
    'forward slashes normalize to the native form',
  )
  assert.deepEqual(
    discoverAgy({ ...base, command: 'agy' }),
    { platform: 'win32', path: 'C:\\Tools\\agy.exe', source: 'path' },
    'a bare profile command stays supported',
  )
  assert.deepEqual(
    discoverAgy({ ...base, command: 'agy.cmd' }),
    { platform: 'win32', path: 'C:\\Tools\\agy.cmd', source: 'path' },
    'an advanced profile command keeps its exact name',
  )

  assert.deepEqual(
    discoverAgy({ ...base, command: 'C:\\Tools\\missing.exe' }),
    { platform: 'win32', path: null, source: null },
    'an invalid configured path does not fall back to the default install',
  )

  for (const command of ['\\\\server\\share\\agy.exe', '\\\\?\\C:\\Tools\\agy.exe', '\\Tools\\agy.exe', 'C:agy.exe', '.\\bin\\agy.exe']) {
    assert.deepEqual(
      discoverAgy({ ...base, command }),
      { platform: 'win32', path: null, source: null },
      `terminal for ${command}`,
    )
  }
})

test('requireNativeName only accepts agy / agy.exe for a new explicit path', t => {
  const root = workspace(t)
  const native = put(join(root, 'native'), 'agy', { executable: true })
  const other = put(join(root, 'other'), 'antigravity', { executable: true })

  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: native, requireNativeName: true, env: { PATH: '' } }),
    posixResult(native, 'configured'),
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: other, requireNativeName: true, env: { PATH: '' } }),
    posixResult(null, null),
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: 'agy', requireNativeName: true, env: { PATH: join(root, 'native') } }),
    posixResult(native, 'path'),
  )
  assert.deepEqual(
    discoverAgy({ platform: 'linux', command: 'agy', env: { PATH: join(root, 'native') } }),
    posixResult(native, 'path'),
    'the flag is off by default so an existing profile command is preserved',
  )

  const fs = virtualFs(['C:\\Tools\\agy.exe', 'C:\\Tools\\agy.cmd', 'C:\\Tools\\other.exe'])
  const base = { platform: 'win32', env: { PATH: 'C:\\Tools' }, stat: fs.stat, access: fs.access }
  assert.deepEqual(
    discoverAgy({ ...base, command: 'C:\\Tools\\agy.exe', requireNativeName: true }),
    { platform: 'win32', path: 'C:\\Tools\\agy.exe', source: 'configured' },
  )
  const upper = virtualFs(['C:\\Tools\\AGY.EXE'])
  assert.deepEqual(
    discoverAgy({ platform: 'win32', env: { PATH: '' }, command: 'C:\\Tools\\AGY.EXE', requireNativeName: true, stat: upper.stat, access: upper.access }),
    { platform: 'win32', path: 'C:\\Tools\\AGY.EXE', source: 'configured' },
    'the Windows name check is case-insensitive',
  )
  for (const command of ['C:\\Tools\\agy.cmd', 'C:\\Tools\\other.exe', 'agy']) {
    assert.deepEqual(
      discoverAgy({ ...base, command, requireNativeName: true }),
      { platform: 'win32', path: null, source: null },
      `rejected explicit basename ${command}`,
    )
  }
})

test('the result is always the documented three-key object', () => {
  const result = discoverAgy({ env: { PATH: '' } })
  assert.deepEqual(Object.keys(result), ['platform', 'path', 'source'])
  assert.equal(result.platform, process.platform)
  assert.equal(result.path, null)
  assert.equal(result.source, null)
  assert.doesNotThrow(() => discoverAgy(null))
  assert.doesNotThrow(() => discoverAgy({ env: null, stat: null, access: null }))
})
