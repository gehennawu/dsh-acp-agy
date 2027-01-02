import { discoverAgy } from './cli-discovery.js'
import {
  AUTO_COMPACT_ENV_KEY,
  displayMode,
  MAX_ATTACHMENT_BYTES_CEILING,
  MIN_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  normalizeAutoCompactOverride,
  normalizeConfig,
} from './config.js'
import { equalCustomApi, summarizeCustomApiForSettings, validateCustomApiInput } from './custom-api.js'
import { redact } from './redact.js'
import { anyRouterKey } from './anyrouter.js'
import { selectedKeyMethod } from './acp-auth-state.js'

const ok = value => ({ ok: true, value })
const fail = (code, message) => ({ ok: false, error: { code, message } })
const validCommand = value => typeof value === 'string' && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value)
const MAX_DEFAULT_MODE_LENGTH = 128

function parseDefaultMode(value) {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'string') return fail('invalid-request', 'Default permission mode must be a string or null.')
  if (/[\u0000-\u001f\u007f]/.test(value)) return fail('invalid-request', 'Default permission mode must not contain control characters.')
  const trimmed = value.trim()
  if (trimmed === '') return { ok: true, value: null }
  if (trimmed.length > MAX_DEFAULT_MODE_LENGTH) {
    return fail('invalid-request', `Default permission mode must be at most ${MAX_DEFAULT_MODE_LENGTH} characters.`)
  }
  return { ok: true, value: trimmed }
}

function parseAutoCompactOverride(value) {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'string') {
    return fail('auto-compact-invalid', 'Context compaction threshold must be a string or null.')
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return fail('auto-compact-invalid', 'Context compaction threshold must not contain control characters.')
  }
  const trimmed = value.trim()
  if (trimmed === '') return { ok: true, value: null }
  const normalized = normalizeAutoCompactOverride(trimmed)
  if (normalized === null) {
    return fail('auto-compact-invalid', 'Context compaction threshold must be a positive token count, K/M shorthand (for example 512K), or percentage up to 100%.')
  }
  return { ok: true, value: normalized }
}

function readAutoCompactOverride(config) {
  const raw = config?.real?.env?.[AUTO_COMPACT_ENV_KEY]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  return normalizeAutoCompactOverride(trimmed) ?? trimmed
}

/** Owner-only settings. Discover never spawns a process; save never starts a session. */
export function createSettings({ config, entry, getEditor, chat, platform = process.platform, discover = discoverAgy, readRelayKey = anyRouterKey, retireKeyMethod }) {
  let effective = config
  const editor = () => entry == null ? undefined : getEditor?.()
  const locate = command => discover({ command, platform, requireNativeName: true })
  const read = () => {
    const hasCustomApi = effective.real.customApi.enabled || effective.real.customApi.profiles.length > 0
    return ok({
      mode: displayMode(effective),
      command: effective.real.command,
      ...(effective.real.anyRouter && !hasCustomApi ? { anyRouter: true } : {}),
      ...(hasCustomApi ? { customApi: summarizeCustomApiForSettings(effective.real.customApi) } : {}),
      defaultMode: effective.defaultMode,
      autoCompactOverride: readAutoCompactOverride(effective),
      idleTimeoutMs: effective.idleTimeoutMs,
      maxAttachmentBytes: effective.maxAttachmentBytes,
      platform,
      writable: typeof editor()?.edit === 'function',
    })
  }

  return {
    read,
    discover({ command }) {
      if (!validCommand(command)) return fail('invalid-request', 'Enter a valid CLI path or leave it blank to search.')
      return ok(locate(command.trim()))
    },
    async save({ mode, command, defaultMode, autoCompactOverride, idleTimeoutMs, maxAttachmentBytes, anyRouter, customApi }) {
      const target = editor()
      if (typeof target?.edit !== 'function') return fail('settings-read-only', 'This DSH profile does not allow saving plugin settings.')
      const parsedDefaultMode = defaultMode === undefined
        ? { ok: true, value: effective.defaultMode }
        : parseDefaultMode(defaultMode)
      if (!parsedDefaultMode.ok) return parsedDefaultMode
      const nextDefaultMode = parsedDefaultMode.value
      const hasAutoCompactInput = autoCompactOverride !== undefined
      const currentAutoCompact = readAutoCompactOverride(effective)
      const parsedAutoCompact = hasAutoCompactInput
        ? parseAutoCompactOverride(autoCompactOverride)
        : { ok: true, value: currentAutoCompact }
      if (!parsedAutoCompact.ok) return parsedAutoCompact
      const nextAutoCompact = parsedAutoCompact.value
      const hasCustomApiInput = customApi !== undefined
      const nextAnyRouter = hasCustomApiInput
        ? false
        : (anyRouter === undefined ? effective.real.anyRouter : anyRouter)
      if ((anyRouter !== undefined && typeof anyRouter !== 'boolean')
        || (!hasCustomApiInput && nextAnyRouter && platform !== 'linux')
        || (mode !== 'real' && mode !== 'offline') || !validCommand(command)
        || !Number.isSafeInteger(idleTimeoutMs) || (idleTimeoutMs !== 0 && (idleTimeoutMs < MIN_IDLE_TIMEOUT_MS || idleTimeoutMs > MAX_IDLE_TIMEOUT_MS))
        || !Number.isSafeInteger(maxAttachmentBytes) || maxAttachmentBytes < 1 || maxAttachmentBytes > MAX_ATTACHMENT_BYTES_CEILING) {
        return fail('invalid-request', 'Check the mode, executable path and numeric limits.')
      }
      // Launch admission exists on Linux, Windows and macOS (via /proc,
      // tasklist.exe and /bin/ps). Other hosts keep CLI discovery without
      // claiming a native process-safety check, and an already-enabled real
      // row can still be edited as before.
      if (mode === 'real' && platform !== 'linux' && platform !== 'win32' && platform !== 'darwin' && read().value.mode !== 'real') {
        return fail('process-check-unavailable', 'Real mode requires a Linux, Windows or macOS DSH Host. CLI discovery is still available.')
      }
      // From setup, enabling real mode needs the explicit path the page shows
      // (a discovered candidate after "Use this path", or a manual absolute
      // path). Never turn a blank field into a PATH search here: that would
      // enable whichever executable happened to be found without the owner
      // seeing it. Editing an already-enabled real row keeps its old behavior.
      if (mode === 'real' && command.trim() === '' && read().value.mode === 'setup') {
        return fail('cli-path-required', 'Choose the CLI path before enabling real mode.')
      }
      return chat.withSettingsEdit(async () => {
        const typed = command.trim()
        let selected = typed || null
        // Keep an advanced, manually configured command when editing other settings.
        // A new selection must be a discovered executable, not a shell command.
        if ((typed && typed !== effective.real.command) || (mode === 'real' && (!typed || read().value.mode !== 'real'))) {
          selected = locate(typed).path
          if (selected === null) return fail('cli-not-found', 'No usable Antigravity CLI was found. Check the path or install the official CLI first.')
        }
        let nextCustomApi = effective.real.customApi
        if (hasCustomApiInput) {
          const validated = validateCustomApiInput(customApi, effective.real.customApi.profiles)
          if (!validated.ok) return validated
          nextCustomApi = validated.value
        }
        const before = read().value
        if (mode === 'real' && nextAnyRouter && !nextCustomApi.enabled && !readRelayKey()) {
          return fail('relay-key-missing', 'Check the AnyRouter key file.')
        }
        if (mode === effective.mode && effective.real.enabled === (mode === 'real') && selected === before.command
          && nextAnyRouter === effective.real.anyRouter
          && equalCustomApi(nextCustomApi, effective.real.customApi)
          && nextDefaultMode === effective.defaultMode
          && nextAutoCompact === currentAutoCompact
          && idleTimeoutMs === before.idleTimeoutMs && maxAttachmentBytes === before.maxAttachmentBytes) return read()

        let next
        try {
          await target.edit(entry, current => {
            const real = current.real && typeof current.real === 'object' && !Array.isArray(current.real) ? current.real : {}
            const nextReal = {
              ...real,
              enabled: mode === 'real',
              command: selected ?? '',
            }
            if (hasCustomApiInput) {
              delete nextReal.anyRouter
              if (nextCustomApi.enabled || nextCustomApi.profiles.length > 0) {
                nextReal.customApi = {
                  enabled: nextCustomApi.enabled,
                  activeId: nextCustomApi.activeId,
                  profiles: nextCustomApi.profiles.map(item => ({
                    id: item.id,
                    name: item.name,
                    baseUrl: item.baseUrl,
                    apiKey: item.apiKey,
                    ...(item.model ? { model: item.model } : {}),
                    ...(item.gateway === true ? {
                      gateway: true,
                      ...(item.flashLite ? { flashLite: item.flashLite } : {}),
                    } : {}),
                  })),
                }
              } else {
                delete nextReal.customApi
              }
            } else if (nextAnyRouter || real.anyRouter) {
              nextReal.anyRouter = nextAnyRouter
            }
            if (hasAutoCompactInput) {
              const currentEnv = real.env && typeof real.env === 'object' && !Array.isArray(real.env) ? real.env : null
              if (nextAutoCompact !== null) {
                nextReal.env = { ...(currentEnv ?? {}), [AUTO_COMPACT_ENV_KEY]: nextAutoCompact }
              } else if (currentEnv !== null && Object.hasOwn(currentEnv, AUTO_COMPACT_ENV_KEY)) {
                const nextEnv = { ...currentEnv }
                delete nextEnv[AUTO_COMPACT_ENV_KEY]
                if (Object.keys(nextEnv).length > 0) nextReal.env = nextEnv
                else delete nextReal.env
              }
            }
            // The offline bundle starts with an empty args list; fill it
            // only when enabling real mode, unless it was set up already.
            if (mode === 'real' && !(Array.isArray(real.args) && (real.args.length > 0 || (current.mode === 'real' && real.enabled === true)))) {
              nextReal.args = ['acp']
            }
            next = {
              ...current, mode, defaultMode: nextDefaultMode, idleTimeoutMs, maxAttachmentBytes,
              real: nextReal,
            }
            return next
          })
        } catch (error) {
          return fail('settings-save-failed', redact(error instanceof Error ? error.message : 'Could not save plugin settings.'))
        }
        const previous = effective.real
        const methodId = selectedKeyMethod(previous)
        effective = normalizeConfig(next)
        if (before.mode === 'real' && methodId !== null && methodId !== selectedKeyMethod(effective.real)) {
          retireKeyMethod?.(effective.real, { methodId })
        }
        return read()
      })
    },
  }
}
