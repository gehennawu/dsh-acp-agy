import { PLUGIN_VERSION } from './config.js'
import { compareSemver } from './cli-update.js'

const NAME = 'dsh-acp-agy'
const stable = version => typeof version === 'string' && /^(0|[1-9]\d{0,14})(\.(0|[1-9]\d{0,14})){2}$/.test(version)

// DSH only lists versions for registry dependencies. Other installations get
// a read-only comparison, never an install spec derived from a network reply.
async function publicLatest(signal) {
  const response = await fetch(`https://registry.npmjs.org/${NAME}/latest`, { signal, redirect: 'error' })
  if (!response.ok) throw new Error('Registry unavailable')
  const manifest = await response.json()
  return manifest.name === NAME ? manifest.version : null
}

export function createPluginUpdate(getManager, chat, readLatest = publicLatest) {
  let state = { currentVersion: PLUGIN_VERSION, latestVersion: null, checkedAt: null, status: 'idle' }
  let checking = null
  let installing = false
  let checkedRegistry
  const lifetime = new AbortController()
  const lookupSignal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(15000)])
  const read = () => ({ ok: true, value: state })
  const reply = status => ({ ok: true, value: { ...state, status } })
  const save = (status, latestVersion = null) => {
    state = { ...state, latestVersion, checkedAt: Date.now(), status }
    return read()
  }

  async function lookup(manager, signal) {
    const bundles = await manager?.listBundles?.({ names: [NAME] })
    const bundle = bundles?.find(item => item.name === NAME)
    if (bundle?.version && bundle.version !== PLUGIN_VERSION) return { status: 'stale' }
    if (bundle?.update !== 'registry') {
      const version = await readLatest(signal)
      if (!stable(version)) return { status: 'checking-failed' }
      return { status: compareSemver(version, PLUGIN_VERSION) === 1 ? 'manual' : 'current', version }
    }
    if (!manager.listVersions || !bundle.installed || !bundle.enabled || bundle.error) return { status: 'unavailable' }
    const list = await manager.listVersions(NAME, {}, signal)
    if (list.status !== 'listed') return { status: 'checking-failed' }
    if (list.installed !== PLUGIN_VERSION) return { status: 'stale' }
    // listVersions only contains newer releases. Never promote beta/next.
    const latest = list.versions.find(item => item.tags.includes('latest'))
    if (!latest) return { status: list.omitted ? 'checking-failed' : 'current' }
    const { version } = latest
    if (!stable(version) || compareSemver(version, PLUGIN_VERSION) !== 1) return { status: 'checking-failed' }
    if (!latest.bundle || latest.incompatible || latest.deprecated != null || latest.prerelease) {
      return { status: 'incompatible', version }
    }
    return { status: manager.updateBundle ? 'available' : 'manual', version, registry: list.registry }
  }

  function check() {
    if (installing) return reply('busy')
    if (!checking) {
      checking = Promise.resolve().then(() => lookup(getManager(), lookupSignal()))
        .then(({ status, version, registry }) => {
          checkedRegistry = registry
          return save(status, version)
        }, () => save('checking-failed'))
        .finally(() => { checking = null })
    }
    return checking
  }

  async function install(version) {
    if (checking || installing) return reply('busy')
    if (state.status !== 'available' || version !== state.latestVersion) return reply('stale')
    installing = true
    try {
      // This fence excludes router starts, CLI installs and profile writes. It
      // also permits the manager to dispose this instance during its own HMR.
      const outcome = await chat.withPluginUpdate(async () => {
        const manager = getManager()
        const target = await lookup(manager, lookupSignal())
        if (lifetime.signal.aborted) return reply('stale')
        if (target.status !== 'available') return save(target.status, target.version)
        if (target.version !== version || target.registry !== checkedRegistry) return save('stale', target.version)
        const change = await manager.updateBundle(NAME, version, { registry: target.registry })
        if (change?.step === 'install' && change?.to === version) {
          if (change.result?.application === 'applied') {
            state = { ...state, currentVersion: version }
            return save('applied', version)
          }
          if (change.result?.application === 'restart-required') return save('restart-required', version)
        }
        return save(change?.restore?.application === 'applied' ? 'restored' : 'failed', version)
      })
      return outcome.ok ? outcome : reply('busy')
    } catch {
      return lifetime.signal.aborted ? reply('stale') : save('failed', version)
    } finally {
      installing = false
    }
  }

  return { read, check, install, dispose: () => lifetime.abort() }
}
