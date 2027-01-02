/**
 * Host half of the Antigravity chat bundle.
 *
 * It owns one ACP router and independent in-memory session views; the
 * browser half renders the sidebar page and drives the routes declared in
 * `host/routes.js`. DSH-side transcript history is optional: when the profile
 * mounts `storageDomain`, the records live in the `antigravity-chat` domain;
 * otherwise (or if opening fails) the plugin keeps the same feature over an
 * in-memory table and logs one warning. Nothing here registers a model
 * provider, a DSH tool, a session or a scheduler entry.
 */
import { MultiChat } from './host/multi-chat.js'
import { normalizeConfig, PACKAGE_ROOT } from './host/config.js'
import { ConversationStore, MemoryKvTable, openHistoryDomain } from './host/history-store.js'
import { redact } from './host/redact.js'
import { registerChatRoutes } from './host/routes.js'
import { createSettings } from './host/settings.js'
import { retireKeyMethod } from './host/acp-auth-state.js'
import { installPageRefresh } from './host/dev-reload.js'

/** The Web server is the only Host service this bundle needs. */
export const inject = ['webServer']

/**
 * Read registered DSH workspaces across both legacy records (which carried
 * `path` directly) and v3 records (which store the main directory on
 * `registry.environments` keyed by `defaultEnvironmentId`).
 * @param {unknown} registry - optional `workspaceRegistry` Host service.
 * @returns {Array<{path: string, title?: string}>} normalized workspace entries.
 */
export function listRegisteredWorkspaces(registry) {
  if (typeof registry?.list !== 'function') return []
  let entries
  try {
    entries = registry.list()
  } catch {
    return []
  }
  if (!Array.isArray(entries)) return []
  const environments = registry.environments
  const workspaces = []
  for (const workspace of entries) {
    if (workspace === null || typeof workspace !== 'object') continue
    let path = typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : null
    if (path === null && typeof workspace.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId !== '') {
      try {
        if (typeof environments?.mainDirectory === 'function') {
          path = environments.mainDirectory(workspace.defaultEnvironmentId)
        } else if (typeof environments?.get === 'function') {
          const environment = environments.get(workspace.defaultEnvironmentId)
          path = environment?.resources?.find(resource => resource !== null && typeof resource === 'object' && typeof resource.path === 'string')?.path ?? null
        }
      } catch {
        path = null
      }
    }
    if (typeof path !== 'string' || path === '') continue
    workspaces.push(typeof workspace.title === 'string' && workspace.title !== ''
      ? { path, title: workspace.title }
      : { path })
  }
  return workspaces
}

/**
 * Mount the chat routes for this plugin instance.
 *
 * Domain opening is deliberately fire-and-soft: `apply` returns before the
 * asynchronous open settles, chat works from the in-memory table in the
 * meantime, and a missing or rejecting storage service only downgrades history
 * to process-local persistence.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning plugin context.
 * @param {unknown} rawConfig - loader row config.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const history = new ConversationStore({ logger: ctx.logger ?? null, table: new MemoryKvTable() })
  const chat = new MultiChat(
    config,
    () => listRegisteredWorkspaces(typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined),
    history,
    null,
    { logger: ctx.logger ?? null },
  )
  const settings = createSettings({ config, chat, retireKeyMethod, entry: ctx.fiber?.entry, getEditor: () => ctx.get?.('configEditor') })
  let domain = null
  const persistenceReady = (async () => {
    const facility = typeof ctx.get === 'function' ? ctx.get('storageDomain') : undefined
    if (facility === undefined || facility === null || typeof facility.open !== 'function') {
      warn(ctx, 'antigravity chat: storageDomain is unavailable; conversation history stays in memory')
      return
    }
    try {
      domain = await openHistoryDomain(facility)
      history.attach(domain.table('conversations'))
    } catch (error) {
      warn(ctx, `antigravity chat: could not open the history domain; conversation history stays in memory: ${describeError(error)}`)
    }
  })()
  history.bind(persistenceReady)
  ctx.effect(() => {
    const disposeRoutes = registerChatRoutes(ctx, chat, config, settings)
    const stopDev = installPageRefresh(ctx, chat, PACKAGE_ROOT)
    return async () => {
      disposeRoutes()
      stopDev()
      await chat.dispose()
      await persistenceReady
      if (domain !== null) {
        try {
          await domain.close()
        } catch (error) {
          warn(ctx, `antigravity chat: closing the history domain failed: ${describeError(error)}`)
        }
      }
    }
  }, `antigravity chat (${PACKAGE_ROOT})`)
}

/**
 * Emit one warning through the Host logger when it offers one.
 * @param {{logger?: {warn?: (message: string) => void}}} ctx - owning context.
 * @param {string} message - diagnostic text.
 * @returns {void}
 */
function warn(ctx, message) {
  try {
    ctx.logger?.warn?.(message)
  } catch {
    // Logging must never prevent the plugin from loading.
  }
}

/**
 * Render one error for a warning line.
 * @param {unknown} error - caught failure.
 * @returns {string} short diagnostic.
 */
function describeError(error) {
  return redact(error instanceof Error ? error.message : String(error))
}
