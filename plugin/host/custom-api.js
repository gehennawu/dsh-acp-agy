/**
 * Validation, normalization and safe projection helpers for user-configured
 * third-party Gemini API profiles stored in the plugin's DSH profile row.
 *
 * Profiles run the unmodified `agy acp` process with Gemini API key
 * authentication (`modelProvider: "gemini"`, `GEMINI_API_KEY`,
 * `GOOGLE_GEMINI_BASE_URL`, plus explicit ACP `authenticate`). Plaintext API
 * keys live only in the saved profile config and the ACP child environment;
 * settings reads, snapshots and diagnostics never echo them back.
 */

export const MAX_CUSTOM_API_PROFILES = 20
export const MAX_CUSTOM_API_NAME_LENGTH = 80
export const MAX_CUSTOM_API_URL_LENGTH = 2048
export const MAX_CUSTOM_API_KEY_LENGTH = 4096
export const MAX_CUSTOM_API_MODEL_LENGTH = 160

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SAFE_API_KEY = /^[!-~]+$/
const SINGLE_LABEL_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.localdomain', '.home.arpa']

/**
 * Whether an IPv4 dotted-quad belongs to loopback or a private network.
 * Explicitly rejects `0.0.0.0` and link-local `169.254.0.0/16` (cloud metadata).
 * @param {string} address - canonical dotted IPv4 string.
 * @returns {boolean} true when safe for plain `http://`.
 */
function isPrivateIpv4(address) {
  const parts = address.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : -1))
  if (octets.some(n => n < 0 || n > 255)) return false
  const [a, b] = octets
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 10) return true // 10.0.0.0/8 RFC 1918
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 RFC 6598 (CGNAT / Tailscale)
  return false
}

/**
 * Whether a URL hostname refers to localhost or a private/local network.
 * @param {string} rawHostname - `URL.hostname` (may include IPv6 brackets).
 * @returns {boolean} true when plain `http://` is permitted.
 */
export function isLocalOrPrivateHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false
  let host = rawHostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host.endsWith('.')) host = host.slice(0, -1)
  if (host === '') return false
  if (host === 'localhost') return true
  if (host.includes(':')) {
    if (host === '::1') return true
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
    if (mappedHex !== null) {
      const hi = parseInt(mappedHex[1], 16)
      const lo = parseInt(mappedHex[2], 16)
      return isPrivateIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`)
    }
    const mappedDot = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
    if (mappedDot !== null) return isPrivateIpv4(mappedDot[1])
    // Unique local IPv6 addresses (fc00::/7) only; reject link-local fe80:: and unspecified ::.
    const first = host.split(':')[0]
    if (/^[0-9a-f]{1,4}$/.test(first)) {
      const head = parseInt(first, 16)
      if (head >= 0xfc00 && head <= 0xfdff) return true
    }
    return false
  }
  if (/^\d+(?:\.\d+){3}$/.test(host)) return isPrivateIpv4(host)
  if (!host.includes('.')) return SINGLE_LABEL_HOST.test(host) && !/^\d+$/.test(host)
  return LOCAL_SUFFIXES.some(suffix => host.endsWith(suffix) && host.length > suffix.length)
}

/**
 * Validate and normalize one custom Gemini API base URL.
 * Allows `https://` for any host and `http://` only for loopback/private hosts.
 * Rejects embedded credentials, query strings and fragments.
 * @param {unknown} raw - candidate URL string.
 * @returns {{ok: true, value: string} | {ok: false, code: 'custom-api-url-invalid' | 'custom-api-url-insecure', message: string}} result.
 */
export function validateCustomApiBaseUrl(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'custom-api-url-invalid', message: 'Enter a valid https:// URL (or http:// for localhost or private networks).' }
  }
  if (CONTROL_CHARS.test(raw)) {
    return { ok: false, code: 'custom-api-url-invalid', message: 'Enter a valid https:// URL (or http:// for localhost or private networks).' }
  }
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_CUSTOM_API_URL_LENGTH) {
    return { ok: false, code: 'custom-api-url-invalid', message: 'Enter a valid https:// URL (or http:// for localhost or private networks).' }
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, code: 'custom-api-url-invalid', message: 'Enter a valid https:// URL (or http:// for localhost or private networks).' }
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, code: 'custom-api-url-invalid', message: 'Base URL must not include credentials, query parameters, or fragments.' }
  }
  if (parsed.protocol === 'http:') {
    if (!isLocalOrPrivateHost(parsed.hostname)) {
      return { ok: false, code: 'custom-api-url-insecure', message: 'Public endpoints must use https://. Plain http:// is only allowed for localhost or private networks.' }
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'custom-api-url-invalid', message: 'Enter a valid https:// URL (or http:// for localhost or private networks).' }
  }
  if (!parsed.hostname) {
    return { ok: false, code: 'custom-api-url-invalid', message: 'Enter a valid https:// URL (or http:// for localhost or private networks).' }
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return { ok: true, value: `${parsed.origin}${pathname}` }
}

/**
 * Validate a profile identifier.
 * @param {unknown} value - candidate id.
 * @returns {string | null} trimmed id, or null when invalid.
 */
export function normalizeProfileId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return SAFE_ID.test(trimmed) ? trimmed : null
}

/**
 * Validate a profile display name.
 * @param {unknown} value - candidate name.
 * @returns {string | null} trimmed name, or null when invalid.
 */
export function normalizeProfileName(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_CUSTOM_API_NAME_LENGTH || CONTROL_CHARS.test(trimmed)) return null
  return trimmed
}

/**
 * Validate an optional default model value (model ID or display label) for a profile.
 * @param {unknown} value - candidate model string.
 * @returns {string | null} trimmed model string, or null when unset/invalid.
 */
export function normalizeProfileModel(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_CUSTOM_API_MODEL_LENGTH || CONTROL_CHARS.test(trimmed)) return null
  return trimmed
}

/**
 * Validate a Gemini API key string (printable non-whitespace ASCII).
 * @param {unknown} value - candidate key.
 * @returns {string | null} trimmed key, or null when invalid.
 */
export function normalizeApiKey(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_CUSTOM_API_KEY_LENGTH || !SAFE_API_KEY.test(trimmed)) return null
  return trimmed
}

/**
 * Build a non-reversible masked preview of an API key for settings display.
 * @param {unknown} value - plaintext key.
 * @returns {string | null} masked preview, or null when absent.
 */
export function maskApiKey(value) {
  const key = normalizeApiKey(value)
  if (key === null) return null
  if (key.length <= 8) return '••••'
  if (key.length <= 12) return `${key.slice(0, 2)}…${key.slice(-2)}`
  return `${key.slice(0, 4)}…${key.slice(-4)}`
}

/**
 * Defensively normalize `real.customApi` read from a loader row.
 *
 * Preserves `enabled` and `activeId` even if a hand-edited profile has a
 * broken URL or missing key so launch fails closed instead of silently falling
 * back to default Google OAuth sign-in.
 * @param {unknown} raw - raw `real.customApi` config object.
 * @returns {{enabled: boolean, activeId: string | null, profiles: Array<{id: string, name: string, baseUrl: string, apiKey: string | null, model: string | null}>}} normalized config.
 */
export function normalizeCustomApiConfig(raw) {
  const input = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}
  const enabled = input.enabled === true
  const activeId = typeof input.activeId === 'string' && input.activeId.trim() !== '' ? input.activeId.trim() : null
  const rawProfiles = Array.isArray(input.profiles) ? input.profiles : []
  const profiles = []
  const seen = new Set()
  for (const entry of rawProfiles) {
    if (profiles.length >= MAX_CUSTOM_API_PROFILES) break
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const id = normalizeProfileId(entry.id)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    const name = normalizeProfileName(entry.name) ?? id
    const rawUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : ''
    const urlCheck = validateCustomApiBaseUrl(rawUrl)
    const baseUrl = urlCheck.ok ? urlCheck.value : rawUrl
    const apiKey = normalizeApiKey(entry.apiKey)
    const model = normalizeProfileModel(entry.model)
    profiles.push({ id, name, baseUrl, apiKey, model })
  }
  return { enabled, activeId, profiles }
}

/**
 * Strictly validate a `customApi` payload submitted to `POST /settings`,
 * preserving stored API keys for existing profile IDs left blank during edits.
 * @param {unknown} raw - request `customApi` object.
 * @param {Array<{id: string, apiKey: string | null}>} [existingProfiles] - currently stored profiles.
 * @returns {{ok: true, value: {enabled: boolean, activeId: string | null, profiles: Array<{id: string, name: string, baseUrl: string, apiKey: string, model: string | null}>}} | {ok: false, error: {code: string, message: string}}} outcome.
 */
export function validateCustomApiInput(raw, existingProfiles = []) {
  const fail = (code, message) => ({ ok: false, error: { code, message } })
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail('invalid-request', 'Custom API settings must be an object.')
  }
  if (typeof raw.enabled !== 'boolean') {
    return fail('invalid-request', 'Custom API enabled flag must be a boolean.')
  }
  if (raw.activeId !== undefined && raw.activeId !== null && typeof raw.activeId !== 'string') {
    return fail('invalid-request', 'Custom API activeId must be a string or null.')
  }
  if (!Array.isArray(raw.profiles)) {
    return fail('invalid-request', 'Custom API profiles must be an array.')
  }
  if (raw.profiles.length > MAX_CUSTOM_API_PROFILES) {
    return fail('custom-api-too-many', `At most ${MAX_CUSTOM_API_PROFILES} third-party API profiles are supported.`)
  }
  const existingById = new Map()
  for (const item of existingProfiles) {
    if (item && typeof item.id === 'string') existingById.set(item.id, item)
  }
  const profiles = []
  const seen = new Set()
  for (const item of raw.profiles) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return fail('custom-api-profile-invalid', 'Each third-party API profile must be an object.')
    }
    const id = normalizeProfileId(item.id)
    if (id === null || seen.has(id)) {
      return fail('custom-api-profile-invalid', 'Each third-party API profile needs a unique valid ID.')
    }
    seen.add(id)
    const name = normalizeProfileName(item.name)
    if (name === null) {
      return fail('custom-api-name-invalid', 'Enter a profile name (1 to 80 characters).')
    }
    const urlCheck = validateCustomApiBaseUrl(item.baseUrl)
    if (!urlCheck.ok) {
      return fail(urlCheck.code, urlCheck.message)
    }
    let apiKey = null
    if (item.apiKey === undefined || item.apiKey === null || (typeof item.apiKey === 'string' && item.apiKey.trim() === '')) {
      const existingKey = normalizeApiKey(existingById.get(id)?.apiKey)
      if (existingKey === null) {
        return fail('custom-api-key-missing', `Enter an API key for "${name}".`)
      }
      apiKey = existingKey
    } else if (typeof item.apiKey === 'string') {
      apiKey = normalizeApiKey(item.apiKey)
      if (apiKey === null) {
        return fail('custom-api-key-invalid', `API key for "${name}" must use printable ASCII characters without spaces.`)
      }
    } else {
      return fail('custom-api-key-invalid', `API key for "${name}" must be a string.`)
    }
    let model = null
    if (item.model !== undefined && item.model !== null) {
      if (typeof item.model !== 'string') {
        return fail('custom-api-model-invalid', `Default model for "${name}" must be a string.`)
      }
      if (CONTROL_CHARS.test(item.model)) {
        return fail('custom-api-model-invalid', `Default model for "${name}" must not contain control characters.`)
      }
      const trimmedModel = item.model.trim()
      if (trimmedModel !== '') {
        if (trimmedModel.length > MAX_CUSTOM_API_MODEL_LENGTH) {
          return fail('custom-api-model-invalid', `Default model for "${name}" must be at most ${MAX_CUSTOM_API_MODEL_LENGTH} characters.`)
        }
        model = trimmedModel
      }
    }
    profiles.push({ id, name, baseUrl: urlCheck.value, apiKey, model })
  }
  const activeId = typeof raw.activeId === 'string' && raw.activeId.trim() !== '' ? raw.activeId.trim() : null
  if (activeId !== null && !seen.has(activeId)) {
    return fail('custom-api-profile-missing', 'The selected third-party API profile does not exist.')
  }
  if (raw.enabled && activeId === null) {
    return fail('custom-api-profile-required', 'Add and select a third-party API profile before enabling custom API mode.')
  }
  return { ok: true, value: { enabled: raw.enabled, activeId, profiles } }
}

/**
 * Project custom API settings for `GET /settings` without plaintext keys.
 * @param {ReturnType<typeof normalizeCustomApiConfig>} customApi - normalized config.
 * @returns {{enabled: boolean, activeId: string | null, profiles: Array<{id: string, name: string, baseUrl: string, model: string | null, hasApiKey: boolean, apiKeyPreview: string | null}>}} safe view.
 */
export function summarizeCustomApiForSettings(customApi) {
  return {
    enabled: customApi.enabled === true,
    activeId: customApi.activeId ?? null,
    profiles: customApi.profiles.map(profile => ({
      id: profile.id,
      name: profile.name,
      baseUrl: profile.baseUrl,
      model: profile.model ?? null,
      hasApiKey: profile.apiKey !== null,
      apiKeyPreview: maskApiKey(profile.apiKey),
    })),
  }
}

/**
 * Exact comparison of two normalized `customApi` configs, including keys.
 * @param {ReturnType<typeof normalizeCustomApiConfig>} a - first config.
 * @param {ReturnType<typeof normalizeCustomApiConfig>} b - second config.
 * @returns {boolean} true when identical.
 */
export function equalCustomApi(a, b) {
  if (a.enabled !== b.enabled || (a.activeId ?? null) !== (b.activeId ?? null)) return false
  if (a.profiles.length !== b.profiles.length) return false
  for (let i = 0; i < a.profiles.length; i += 1) {
    const left = a.profiles[i]
    const right = b.profiles[i]
    if (left.id !== right.id || left.name !== right.name
      || left.baseUrl !== right.baseUrl
      || (left.model ?? null) !== (right.model ?? null)
      || (left.apiKey ?? null) !== (right.apiKey ?? null)) {
      return false
    }
  }
  return true
}

/**
 * Return the active third-party API profile's configured default model, if any.
 * @param {object} config - normalized plugin config.
 * @returns {string | null} trimmed model ID or label, or null when unset.
 */
export function getActiveCustomApiDefaultModel(config) {
  if (config?.mode !== 'real' || config.real?.customApi?.enabled !== true) return null
  const profile = config.real.customApi.profiles.find(item => item.id === config.real.customApi.activeId) ?? null
  return profile?.model ?? null
}

/**
 * Whether real mode is configured to use a third-party Gemini API
 * (either multi-profile `customApi` or legacy `anyRouter`).
 * @param {object} config - normalized plugin config.
 * @returns {boolean} true when third-party Gemini API auth is enabled.
 */
export function hasCustomApiEnabled(config) {
  return config?.mode === 'real' && (config.real?.customApi?.enabled === true || config.real?.anyRouter === true)
}

/**
 * Extract safe host text from a base URL for diagnostics display.
 * @param {unknown} rawUrl - base URL string.
 * @returns {string | null} host or null.
 */
function safeHost(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return null
  try {
    return new URL(rawUrl).host || null
  } catch {
    return null
  }
}

/**
 * Non-secret metadata for snapshots and runtime diagnostics. Never includes API keys.
 * @param {object} config - normalized plugin config.
 * @returns {{id: string | null, name: string | null, baseUrl: string | null, host: string | null, model: string | null, legacy: boolean} | null} active custom API metadata, or null when disabled.
 */
export function getCustomApiSnapshotMeta(config) {
  if (config?.mode !== 'real') return null
  if (config.real?.customApi?.enabled === true) {
    const profile = config.real.customApi.profiles.find(item => item.id === config.real.customApi.activeId) ?? null
    return {
      id: profile?.id ?? config.real.customApi.activeId ?? null,
      name: profile?.name ?? null,
      baseUrl: profile?.baseUrl ?? null,
      host: safeHost(profile?.baseUrl),
      model: profile?.model ?? null,
      legacy: false,
    }
  }
  if (config.real?.anyRouter === true) {
    return {
      id: 'legacy-anyrouter',
      name: 'AnyRouter',
      baseUrl: 'https://anyrouter.top',
      host: 'anyrouter.top',
      model: null,
      legacy: true,
    }
  }
  return null
}
