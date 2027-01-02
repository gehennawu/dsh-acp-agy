/**
 * Configuration of the Antigravity chat bundle.
 *
 * The plugin accepts a plain `config` object from its loader row. No schema
 * package is imported, so every field is normalized defensively here and a
 * rejection carries a stable code the browser can localize.
 *
 * The only launch targets are:
 * - `offline`: the scripted ACP stand-in shipped in `fixtures/`, which is not a
 *   real agent and never leaves this machine.
 * - `real`: an operator-provided ACP command. It stays unreachable until
 *   `real.enabled` is explicitly true and `real.command` names a program.
 * - `setup`: no launch target at all. It is the default for a missing or
 *   unrecognized `mode`, so a fresh install never falls back to the stand-in
 *   or an unconfigured real command.
 *
 * Only the opt-in third-party API launch injects its configured Gemini API key
 * and base URL into the real ACP child, never Google login state.
 */
import { anyRouterKey } from './anyrouter.js'
import { hasCustomApiEnabled, hasGatewayCustomApiEnabled, isValidGatewayProfile, normalizeCustomApiConfig, validateCustomApiBaseUrl } from './custom-api.js'
import { isAbsolute, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSemver } from './cli-update.js'

/** Plugin version sent as ACP client metadata; `scripts/build.mjs` keeps it equal to package.json. */
export const PLUGIN_VERSION = '0.5.8'

/** Minimum official Antigravity CLI version that safely supports `--process-per-session`. */
export const MULTI_SESSION_MIN_VERSION = '1.5.28'

/** Minimum official Antigravity CLI version when the host runs as container PID 1. */
export const MULTI_SESSION_PID1_MIN_VERSION = '1.6.1'

/**
 * Required CLI version floor for multi-session `--process-per-session` mode.
 * @param {number} [pid] - current host PID (defaults to `process.pid`).
 * @returns {string} inclusive minimum semver string.
 */
export function multiSessionMinVersion(pid = process.pid) {
  return pid === 1 ? MULTI_SESSION_PID1_MIN_VERSION : MULTI_SESSION_MIN_VERSION
}

/**
 * Whether multi-session `--process-per-session` is allowed for this config and CLI version.
 *
 * `offline` mode uses the bundled stand-in which always supports multi-session.
 * `real` mode fails closed to single-session when the CLI version is missing,
 * unparseable, or below the floor (`1.5.28`, or `1.6.1` when `pid === 1`).
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {unknown} version - reported CLI version string.
 * @param {number} [pid] - current host PID.
 * @returns {boolean} true when `--process-per-session` is safe to enable.
 */
export function supportsMultiSession(config, version, pid = process.pid) {
  if (config?.mode === 'offline') return true
  if (config?.mode !== 'real') return false
  // Direct API key mode stays single-session: a separate worker may reuse
  // cached OAuth rather than the front's key auth. Gateway mode uses the
  // gateway process env and supports `--process-per-session` once the CLI
  // meets the version floor.
  if (hasCustomApiEnabled(config) && !hasGatewayCustomApiEnabled(config)) return false
  if (typeof version !== 'string' || version.trim() === '') return false
  const cmp = compareSemver(version.trim(), multiSessionMinVersion(pid))
  return cmp !== null && cmp >= 0
}

/** Default cap for one attachment payload. */
const DEFAULT_MAX_ATTACHMENT_BYTES = 262144

/** Hard cap for one attachment payload (20 MiB, matching Antigravity ACP media limit). */
export const MAX_ATTACHMENT_BYTES_CEILING = 20 * 1024 * 1024

/** Hard cap for total raw attachment payload bytes in one prompt (30 MiB, matching Antigravity ACP prompt limit). */
export const MAX_TOTAL_ATTACHMENT_BYTES = 30 * 1024 * 1024

/** Default wait for a closed agent process to be observed gone. */
const DEFAULT_TEARDOWN_TIMEOUT_MS = 5000

/** Upper bound for the teardown wait; longer waits only delay a fail-closed answer. */
const MAX_TEARDOWN_TIMEOUT_MS = 30000

/** Lower bound for the teardown wait. */
const MIN_TEARDOWN_TIMEOUT_MS = 100

/** Default idle duration in `ready` before closing the ACP child process (30 minutes). */
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000

/** Upper bound for the host idle disconnect threshold (24 hours). */
export const MAX_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000

/** Lower bound when a positive host idle threshold is configured. */
export const MIN_IDLE_TIMEOUT_MS = 50

/** The scripted stand-in agent that ships with the package. */
export const OFFLINE_AGENT_PATH = fileURLToPath(new URL('../fixtures/offline-acp-agent.mjs', import.meta.url))

/** Absolute package root, used for diagnostics only. */
export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * A configuration rejection the browser can present verbatim.
 */
export class ConfigError extends Error {
  /**
   * @param {string} code - stable machine code such as `real-disabled`.
   * @param {string} message - English detail; the browser shows its own localized text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ConfigError'
    this.code = code
  }
}

/** Environment variable controlling `agy` CLI / ACP auto-compaction threshold. */
export const AUTO_COMPACT_ENV_KEY = 'AGY_CLI_AUTO_COMPACT_OVERRIDE'

/** Upper token bound accepted for an explicit auto-compaction threshold (100M tokens). */
export const MAX_AUTO_COMPACT_TOKENS = 100_000_000

/**
 * Validate and normalize one `AGY_CLI_AUTO_COMPACT_OVERRIDE` value.
 *
 * Accepts a positive integer token count (`512000`), a `K`/`M` shorthand
 * (`512K`, `0.5M`), or a percentage in `(0, 100]` (`75%`).
 * @param {unknown} raw - candidate threshold string.
 * @returns {string | null} canonical uppercase-unit value, or null when invalid.
 */
export function normalizeAutoCompactOverride(raw) {
  if (typeof raw !== 'string') return null
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 32) return null
  const match = /^(\d+(?:\.\d+)?)([KM%]?)$/i.exec(trimmed)
  if (!match || (!match[2] && match[1].includes('.'))) return null
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return null
  const unit = match[2].toUpperCase()
  if (unit === '%') return value <= 100 ? `${match[1]}%` : null
  const tokens = Math.round(value * (unit === 'M' ? 1e6 : unit === 'K' ? 1e3 : 1))
  if (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > MAX_AUTO_COMPACT_TOKENS) return null
  return `${match[1]}${unit}`
}

/**
 * Read an optional trimmed string.
 * @param {unknown} value - candidate.
 * @returns {string | null} trimmed text, or null for anything unusable.
 */
function stringOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Read an optional string list.
 * @param {unknown} value - candidate array.
 * @returns {string[]} the accepted strings; other entries are dropped.
 */
function stringList(value) {
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : []
}

/**
 * Read an optional flat environment patch.
 * @param {unknown} value - candidate object.
 * @returns {Record<string, string>} accepted `string -> string` pairs.
 */
function environment(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const entries = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') entries[key] = entry
  }
  return entries
}

/**
 * Read an absolute directory, or null.
 * @param {unknown} value - candidate path.
 * @returns {string | null} absolute path, or null for a missing/relative value.
 */
function absoluteOrNull(value) {
  const text = stringOrNull(value)
  return text !== null && isAbsolute(text) ? resolve(text) : null
}

/**
 * Normalize the loader row's config.
 * @param {unknown} raw - raw row config.
 * @returns {{mode: 'offline' | 'real' | 'setup', offlineScript: string, offlineArgs: string[], real: {enabled: boolean, command: string | null, args: string[], env: Record<string, string>, workingDirectory: string | null}, sessionWorkingDirectory: string | null, defaultMode: string | null, maxAttachmentBytes: number, teardownTimeoutMs: number, idleTimeoutMs: number}} normalized config.
 */
export function normalizeConfig(raw) {
  const input = typeof raw === 'object' && raw !== null ? raw : {}
  const realInput = typeof input.real === 'object' && input.real !== null ? input.real : {}
  const offlineInput = typeof input.offline === 'object' && input.offline !== null ? input.offline : {}
  const requestedMode = stringOrNull(input.mode)
  const bytes = Number(input.maxAttachmentBytes)
  const teardown = Number(input.teardownTimeoutMs)
  const idle = input.idleTimeoutMs === undefined || input.idleTimeoutMs === null ? Number.NaN : Number(input.idleTimeoutMs)
  const customApi = normalizeCustomApiConfig(realInput.customApi)
  const hasCustomApiConfig = customApi.enabled || customApi.profiles.length > 0
  return {
    // Only an explicit `real` or `offline` selects a launch target. A missing
    // or unrecognized value is `setup`, which launches nothing and points the
    // owner at the settings page instead of silently using the stand-in.
    mode: requestedMode === 'real' || requestedMode === 'offline' ? requestedMode : 'setup',
    offlineScript: absoluteOrNull(offlineInput.script) ?? OFFLINE_AGENT_PATH,
    offlineArgs: stringList(offlineInput.args),
    real: {
      enabled: realInput.enabled === true,
      anyRouter: realInput.anyRouter === true && !hasCustomApiConfig,
      customApi,
      command: stringOrNull(realInput.command),
      args: stringList(realInput.args),
      env: environment(realInput.env),
      workingDirectory: absoluteOrNull(realInput.workingDirectory),
    },
    sessionWorkingDirectory: absoluteOrNull(input.sessionWorkingDirectory),
    defaultMode: stringOrNull(input.defaultMode),
    maxAttachmentBytes: Number.isFinite(bytes) && bytes > 0
      ? Math.min(Math.round(bytes), MAX_ATTACHMENT_BYTES_CEILING)
      : DEFAULT_MAX_ATTACHMENT_BYTES,
    teardownTimeoutMs: Number.isFinite(teardown) && teardown > 0
      ? Math.min(Math.max(Math.round(teardown), MIN_TEARDOWN_TIMEOUT_MS), MAX_TEARDOWN_TIMEOUT_MS)
      : DEFAULT_TEARDOWN_TIMEOUT_MS,
    idleTimeoutMs: idle === 0
      ? 0
      : Number.isFinite(idle) && idle > 0
        ? Math.min(Math.max(Math.round(idle), MIN_IDLE_TIMEOUT_MS), MAX_IDLE_TIMEOUT_MS)
        : DEFAULT_IDLE_TIMEOUT_MS,
  }
}

/**
 * Describe the state the sidebar and settings page should present.
 *
 * This is presentation only: `normalizeConfig` keeps `real` so
 * {@link describeLaunch} can still answer `real-disabled` or
 * `real-command-missing`. A `real` row that cannot launch, like a fresh or
 * malformed row, is shown as `setup` so the owner gets the recovery path
 * instead of an offline label.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @returns {'offline' | 'real' | 'setup'} presented mode.
 */
export function displayMode(config) {
  if (config.mode === 'offline') return 'offline'
  return config.mode === 'real' && config.real.enabled && config.real.command !== null ? 'real' : 'setup'
}

/**
 * Describe the child process one connection must start.
 *
 * `real` refuses unless the operator enabled it in the row config; the plugin
 * never substitutes a real program on its own. Only the real ACP child in
 * AnyRouter mode gets the relay key and endpoint, never the usage probe.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {{multiSession?: boolean}} [options] - launch options; defaults to multi-session unless `false` (gateway requires explicit `true`).
 * @returns {{kind: 'offline' | 'real', command: string, args: string[], cwd: string, env: Record<string, string>}} launch description.
 * @throws {ConfigError} when the requested mode cannot be launched safely.
 */
export function describeLaunch(config, options = {}) {
  const cwd = config.sessionWorkingDirectory ?? process.cwd()
  if (config.mode === 'offline') {
    return {
      kind: 'offline',
      command: process.execPath,
      args: [config.offlineScript, ...config.offlineArgs],
      cwd,
      env: { ...process.env, DSH_ANTIGRAVITY_CHAT_OFFLINE: '1' },
    }
  }
  if (config.mode === 'real') {
    if (!config.real.enabled) {
      throw new ConfigError(
        'real-disabled',
        'real mode is disabled; set real.enabled: true and real.command in the plugin config to allow it',
      )
    }
    if (config.real.command === null) {
      throw new ConfigError('real-command-missing', 'real mode needs real.command')
    }
    const useCustomApi = config.real.customApi?.enabled === true
    const useLegacyAnyRouter = !useCustomApi && config.real.anyRouter === true
    const customApiActive = useCustomApi || useLegacyAnyRouter
    const gatewayMulti = hasGatewayCustomApiEnabled(config)
    const multiSession = gatewayMulti
      ? options?.multiSession === true
      : (!customApiActive && options?.multiSession !== false)
    const args = config.real.args.length ? [...config.real.args] : ['acp']
    const acp = args.indexOf('acp')
    if (acp !== -1) {
      if (multiSession) {
        // Upgrade existing profiles in memory, never rewrite the owner's config.
        const flags = args.filter(arg => /^--process-per-session(?:=|$)/u.test(arg))
        if (flags.some(arg => arg !== '--process-per-session' && arg !== '--process-per-session=true')) {
          throw new ConfigError('config-invalid', 'Multi-session chat requires --process-per-session.')
        }
        if (!flags.length) args.splice(acp + 1, 0, '--process-per-session')
      } else {
        // Single-session fallback for older or unknown CLI versions: never pass
        // `--process-per-session` even if an operator profile had it configured.
        for (let i = args.length - 1; i >= 0; i -= 1) {
          if (/^--process-per-session(?:=|$)/u.test(args[i])) args.splice(i, 1)
        }
      }
    }
    // Disable in-process background auto-update on the plugin-managed ACP
    // router by default: renaming/unlinking the running binary breaks
    // `--process-per-session` worker spawns (`fork/exec ... .old: ENOENT`).
    // Explicit host or `real.env` values still take precedence.
    const env = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...process.env, ...config.real.env }
    // Non-login hosts may omit user-installed and package-manager tools. Keep
    // explicit PATHs and existing search order intact.
    const launchPlatform = typeof options?.platform === 'string' ? options.platform : process.platform
    if (launchPlatform !== 'win32' && !Object.hasOwn(config.real.env ?? {}, 'PATH')) {
      const extras = []
      if (env.HOME && posix.isAbsolute(env.HOME) && !env.HOME.includes(':')) {
        extras.push(posix.resolve(env.HOME, '.local', 'bin'))
        if (launchPlatform === 'darwin') extras.push(posix.resolve(env.HOME, '.gemini', 'bin'))
      }
      if (launchPlatform === 'darwin') {
        extras.push('/opt/homebrew/bin', '/usr/local/bin')
      }
      if (extras.length) {
        const basePath = env.PATH ?? '/usr/bin:/bin'
        if (basePath) {
          const segments = basePath.split(':')
          const missing = extras.filter(dir => !segments.includes(dir))
          if (missing.length) env.PATH = `${basePath}:${missing.join(':')}`
        }
      }
    }
    if (customApiActive) {
      if (acp !== 0 || args.slice(1).some(arg => !/^--process-per-session(?:=true)?$/.test(arg))) {
        throw new ConfigError('config-invalid', 'Custom API mode requires standard agy acp arguments.')
      }
      let apiKey
      let baseUrl
      let gateway = null
      if (useCustomApi) {
        const profile = config.real.customApi.profiles.find(item => item.id === config.real.customApi.activeId) ?? null
        if (profile === null) {
          throw new ConfigError('custom-api-profile-missing', 'Select a third-party API profile in plugin settings.')
        }
        if (profile.gateway && !isValidGatewayProfile(profile)) {
          throw new ConfigError('custom-api-gateway-invalid', 'Invalid gateway profile.')
        }
        const urlCheck = validateCustomApiBaseUrl(profile.baseUrl)
        if (!urlCheck.ok) {
          throw new ConfigError(urlCheck.code, urlCheck.message)
        }
        if (!profile.apiKey) {
          throw new ConfigError('custom-api-key-missing', `Configure an API key for "${profile.name}" in plugin settings.`)
        }
        apiKey = profile.apiKey
        baseUrl = urlCheck.value
        if (profile.gateway) gateway = profile
      } else {
        apiKey = (options.readRelayKey ?? anyRouterKey)()
        if (!apiKey) throw new ConfigError('relay-key-missing', 'Check ~/.config/dsh-acp-agy/anyrouter.key (mode 600).')
        baseUrl = 'https://anyrouter.top'
      }
      // Never combine a custom API or gateway key with conflicting inherited
      // endpoint, key, gateway, ADC or Vertex environment variables.
      for (const name of Object.keys(env)) {
        if (/^(?:AGY_LLM_GATEWAY_.*|AGY_ACP_ENABLE_GATEWAY_AUTH|AGY_ADC_AUTH|GOOGLE_API_KEY|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|GOOGLE_GENAI_USE_VERTEXAI)$/i.test(name)) delete env[name]
      }
      if (gateway) {
        const lite = gateway.flashLite || gateway.model
        env.AGY_ACP_ENABLE_GATEWAY_AUTH = 'true'
        env.AGY_LLM_GATEWAY_URL = baseUrl
        env.AGY_LLM_GATEWAY_API_KEY = apiKey
        env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'genai'
        env.AGY_LLM_GATEWAY_MODELS = [...new Set([gateway.model, lite])].join(',')
        env.AGY_LLM_GATEWAY_TIER_FLASH_LITE = lite
      } else {
        args.unshift('--settings', JSON.stringify({ modelProvider: 'gemini' }))
        env.GEMINI_API_KEY = apiKey
        env.GOOGLE_GEMINI_BASE_URL = baseUrl
      }
    }
    return {
      kind: 'real',
      command: config.real.command,
      args,
      cwd: config.real.workingDirectory ?? cwd,
      env,
    }
  }
  // `setup` (and anything that bypassed normalization) never launches.
  throw new ConfigError(
    'setup-required',
    'setup mode does not launch an agent; configure the official Antigravity CLI in the plugin settings',
  )
}
