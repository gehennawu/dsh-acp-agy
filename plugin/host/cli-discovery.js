/**
 * Cross-platform discovery of the official `agy` CLI.
 *
 * This module answers exactly one question, synchronously and from the local
 * filesystem: which absolute file should the chat launch? It never spawns a
 * process, runs a shell, expands `~` or `%VAR%`, downloads anything, or searches
 * the current working directory.
 *
 * Contract of `discoverAgy({command, ...seams})`:
 *
 * - An absolute `command` is authoritative. A missing, non-file, or
 *   non-executable target is terminal: the result is `path: null` and the
 *   resolver does not fall back to `PATH` or a platform default.
 * - A bare `command` (a program name with no path separator) is looked up in
 *   fully qualified `PATH` entries only. On Windows an extensionless name is
 *   tried with the native `.exe` suffix.
 * - A relative `command` (it contains a separator, or is a Windows
 *   drive-relative form such as `C:agy`) is refused instead of being resolved
 *   against the current directory. Windows only accepts drive-qualified local
 *   paths, so an owner-supplied UNC share, device-namespace path, or
 *   drive-rooted relative path is terminal instead of triggering network I/O.
 * - Without `command`, POSIX first checks per-user install locations
 *   (`$HOME/.local/bin/agy`, then `$HOME/.gemini/bin/agy`, or under an
 *   injected `homedir`), then searches `PATH` for `agy`; on macOS, if still
 *   not found, it also checks standard Homebrew / system fallback directories
 *   (`/opt/homebrew/bin/agy`, `/usr/local/bin/agy`) for non-login desktop
 *   hosts. Windows first checks `%LOCALAPPDATA%\agy\bin\agy.exe` and then
 *   searches `PATH` for `agy.exe`. Windows auto-detection never accepts
 *   `agy.cmd`, `agy.bat`, or an extensionless file: only the native `agy.exe`
 *   counts.
 * - Empty and relative `PATH` entries are skipped, so a cwd entry can never
 *   leak into the result; on Windows only drive-qualified entries are read.
 *   Environment keys are matched case-insensitively on Windows.
 * - POSIX candidates must be regular executable files, and a symlink to one
 *   counts. Windows candidates must be regular files.
 *
 * Result sources:
 * - `configured`: a valid absolute `command`.
 * - `default`: the platform's per-user install directory (`~/.local/bin` or
 *   `~/.gemini/bin` on POSIX, `%LOCALAPPDATA%\agy\bin` on Windows) or a macOS
 *   standard fallback directory (`/opt/homebrew/bin`, `/usr/local/bin`).
 * - `path`: `PATH` answered, whether the name came from a bare `command` or
 *   from auto-detection.
 * - `null`: nothing usable was found; `path` is null too.
 *
 * A picker that accepts a new explicit `command` should pass
 * `requireNativeName: true`. That restricts the basename to `agy` on POSIX and
 * `agy.exe` on Windows, so the picker cannot store an arbitrary program.
 * Advanced commands already present in the profile config stay accepted
 * because the flag defaults to false.
 *
 * Discovery is structural only. It checks the name, shape, file type, and
 * POSIX execute bit; it never reads the file, its signature, hash, version, or
 * origin, so a match is not proof that the file is the official Antigravity
 * CLI. Callers must not treat a discovered path as authenticity verification.
 */
import { accessSync, constants, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'

/** Executable name used by auto-detection on POSIX systems. */
const POSIX_EXECUTABLE_NAME = 'agy'

/** Native executable name used by auto-detection on Windows. */
const WINDOWS_EXECUTABLE_NAME = 'agy.exe'

/** Common macOS directories omitted from non-login GUI/service PATHs. */
const DARWIN_FALLBACK_DIRECTORIES = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin'])

/**
 * Read a usable environment/platform string.
 * @param {unknown} value - candidate.
 * @returns {string | null} trimmed non-empty text, or null.
 */
function textOrNull(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/**
 * Strip one pair of surrounding double quotes, as Windows PATH entries and
 * hand-written config values sometimes carry.
 * @param {string} text - input text.
 * @returns {string} unquoted text.
 */
function unquote(text) {
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1).trim() : text
}

/**
 * Whether a configured value is a fully qualified path in this platform's
 * syntax.
 *
 * Windows accepts drive-qualified local paths only (`C:\Tools`). UNC shares,
 * device-namespace paths (`\\?\`, `\\.\`), and drive-rooted relative paths
 * (`\Tools`, `C:Tools`) are rejected: they are either ambiguous or could send
 * an owner-supplied lookup to the network.
 * @param {string} text - candidate path.
 * @param {string} platform - `process.platform` value.
 * @returns {boolean} true when the path is fully qualified.
 */
function fullyQualified(text, platform) {
  if (platform !== 'win32') return posix.isAbsolute(text)
  return /^[A-Za-z]:[\\/]/.test(text)
}

/**
 * Read an environment variable, matching keys case-insensitively on Windows.
 * @param {Record<string, unknown>} env - environment to read.
 * @param {string} key - upper-case variable name.
 * @param {string} platform - `process.platform` value.
 * @returns {string | null} the value, or null when it is missing or not text.
 */
function environmentValue(env, key, platform) {
  if (env === null || typeof env !== 'object') return null
  const direct = env[key]
  if (typeof direct === 'string') return direct
  if (platform !== 'win32') return null
  const wanted = key.toLowerCase()
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() === wanted && typeof value === 'string') return value
  }
  return null
}

/**
 * Path flavor matching the target platform. Tests run on one host but must be
 * able to exercise both syntaxes, so the flavor never comes from the host.
 * @param {string} platform - `process.platform` value.
 * @returns {typeof posix} the matching `node:path` flavor.
 */
function flavorFor(platform) {
  return platform === 'win32' ? win32 : posix
}

/**
 * Decide what a configured command means without touching the filesystem.
 * @param {string} command - trimmed, unquoted configured command.
 * @param {string} platform - `process.platform` value.
 * @returns {'absolute' | 'name' | 'invalid'} its shape.
 */
function commandShape(command, platform) {
  if (fullyQualified(command, platform)) return 'absolute'
  if (platform === 'win32') {
    if (/^[A-Za-z]:/.test(command)) return 'invalid'
    if (command.includes('/') || command.includes('\\')) return 'invalid'
    return 'name'
  }
  return command.includes('/') ? 'invalid' : 'name'
}

/**
 * File names to try for one configured bare program name.
 * @param {string} name - program name from the config.
 * @param {string} platform - `process.platform` value.
 * @returns {string[]} names; an extensionless Windows name gets one `.exe` try.
 */
function configuredNames(name, platform) {
  if (platform !== 'win32' || win32.extname(name) !== '') return [name]
  return [`${name}.exe`]
}

/**
 * Whether a configured command uses the official native executable name.
 * @param {string} command - trimmed, unquoted configured command.
 * @param {string} platform - `process.platform` value.
 * @returns {boolean} true for `agy` on POSIX and `agy.exe` (any case) on Windows.
 */
function nativeExecutableName(command, platform) {
  const base = flavorFor(platform).basename(command)
  if (platform === 'win32') return base.toLowerCase() === WINDOWS_EXECUTABLE_NAME
  return base === POSIX_EXECUTABLE_NAME
}

/**
 * Split `PATH` into fully qualified, non-empty entries.
 *
 * The Windows delimiter is `;`, so drive letters are preserved; the POSIX
 * delimiter is `:`.
 * @param {Record<string, unknown>} env - environment to read.
 * @param {string} platform - `process.platform` value.
 * @returns {string[]} usable directory entries, in order.
 */
function pathEntries(env, platform) {
  const raw = textOrNull(environmentValue(env, 'PATH', platform))
  if (raw === null) return []
  const entries = []
  for (const part of raw.split(platform === 'win32' ? ';' : ':')) {
    const entry = unquote(part.trim())
    if (entry === '' || !fullyQualified(entry, platform)) continue
    entries.push(entry)
  }
  return entries
}

/**
 * Whether one candidate is a usable CLI file.
 * @param {string} candidate - absolute candidate path.
 * @param {string} platform - `process.platform` value.
 * @param {(path: string) => {isFile?: () => boolean}} stat - stat seam.
 * @param {(path: string, mode: number) => void} access - access seam.
 * @returns {boolean} true for a regular file (and executable on POSIX).
 */
function usableFile(candidate, platform, stat, access) {
  let stats
  try {
    stats = stat(candidate)
  } catch {
    return false
  }
  if (typeof stats?.isFile !== 'function' || !stats.isFile()) return false
  if (platform === 'win32') return true
  try {
    access(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Search fully qualified `PATH` entries for one of the given names.
 * @param {string[]} names - file names to try inside each directory.
 * @param {Record<string, unknown>} env - environment to read.
 * @param {string} platform - `process.platform` value.
 * @param {(path: string) => {isFile?: () => boolean}} stat - stat seam.
 * @param {(path: string, mode: number) => void} access - access seam.
 * @returns {string | null} the first usable absolute candidate, or null.
 */
function findOnPath(names, env, platform, stat, access) {
  const pathApi = flavorFor(platform)
  for (const entry of pathEntries(env, platform)) {
    for (const name of names) {
      const candidate = pathApi.join(entry, name)
      if (usableFile(candidate, platform, stat, access)) return candidate
    }
  }
  return null
}

/**
 * The Windows per-user install candidate, `%LOCALAPPDATA%\agy\bin\agy.exe`.
 * @param {Record<string, unknown>} env - environment to read.
 * @returns {string | null} absolute candidate, or null when the variable is
 *   missing, relative, or root-relative.
 */
function windowsDefaultCandidate(env) {
  const localAppData = textOrNull(environmentValue(env, 'LOCALAPPDATA', 'win32'))
  if (localAppData === null) return null
  const directory = unquote(localAppData)
  if (!fullyQualified(directory, 'win32')) return null
  return win32.join(directory, 'agy', 'bin', WINDOWS_EXECUTABLE_NAME)
}

/**
 * POSIX per-user install candidates, in priority order:
 * `$HOME/.local/bin/agy` (official installer) then `$HOME/.gemini/bin/agy`.
 * @param {string | null} home - home directory from the `homedir` seam or `HOME`.
 * @returns {string[]} absolute candidates, or empty when the home directory
 *   is missing or not absolute.
 */
function posixDefaultCandidates(home) {
  const directory = textOrNull(home)
  if (directory === null) return []
  const unquoted = unquote(directory)
  if (!fullyQualified(unquoted, 'posix')) return []
  return [
    posix.join(unquoted, '.local', 'bin', POSIX_EXECUTABLE_NAME),
    posix.join(unquoted, '.gemini', 'bin', POSIX_EXECUTABLE_NAME),
  ]
}

/**
 * Resolve the absolute path of the official `agy` CLI.
 * @param {{command?: unknown, requireNativeName?: unknown, platform?: unknown, env?: Record<string, unknown>, homedir?: unknown, stat?: Function, access?: Function}} [options] - configured command plus injectable seams; defaults are `process.platform`, `process.env`, `statSync` and `accessSync`, with `HOME` used when `homedir` is not given. `requireNativeName: true` rejects a configured command whose basename is not the native executable.
 * @returns {{platform: string, path: string | null, source: 'configured' | 'default' | 'path' | null}} the platform, the absolute executable path, and how it was found.
 */
export function discoverAgy(options = {}) {
  const input = typeof options === 'object' && options !== null ? options : {}
  const platform = textOrNull(input.platform) ?? process.platform
  const env = typeof input.env === 'object' && input.env !== null ? input.env : process.env
  const stat = typeof input.stat === 'function' ? input.stat : statSync
  const access = typeof input.access === 'function' ? input.access : accessSync
  const pathApi = flavorFor(platform)
  const rawCommand = textOrNull(input.command)
  const command = rawCommand === null ? null : unquote(rawCommand) || null

  if (command !== null) {
    if (input.requireNativeName === true && !nativeExecutableName(command, platform)) {
      return { platform, path: null, source: null }
    }
    const shape = commandShape(command, platform)
    if (shape === 'absolute') {
      const candidate = pathApi.normalize(command)
      return usableFile(candidate, platform, stat, access)
        ? { platform, path: candidate, source: 'configured' }
        : { platform, path: null, source: null }
    }
    if (shape === 'invalid') return { platform, path: null, source: null }
    const found = findOnPath(configuredNames(command, platform), env, platform, stat, access)
    return { platform, path: found, source: found === null ? null : 'path' }
  }

  const defaultCandidates = platform === 'win32'
    ? [windowsDefaultCandidate(env)].filter(candidate => candidate !== null)
    : posixDefaultCandidates(textOrNull(input.homedir) ?? environmentValue(env, 'HOME', platform))
  for (const candidate of defaultCandidates) {
    if (usableFile(candidate, platform, stat, access)) {
      return { platform, path: candidate, source: 'default' }
    }
  }
  const name = platform === 'win32' ? WINDOWS_EXECUTABLE_NAME : POSIX_EXECUTABLE_NAME
  const found = findOnPath([name], env, platform, stat, access)
  if (found !== null) return { platform, path: found, source: 'path' }
  if (platform === 'darwin') {
    for (const directory of DARWIN_FALLBACK_DIRECTORIES) {
      const candidate = posix.join(directory, POSIX_EXECUTABLE_NAME)
      if (usableFile(candidate, platform, stat, access)) {
        return { platform, path: candidate, source: 'default' }
      }
    }
  }
  return { platform, path: null, source: null }
}
