import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { hostAgentProcessGate } from './process-gate.js'

// This exception is for the method selector only, never an OAuth store. Match
// the entire record (JSON.parse alone would accept duplicate methodId keys).
const marker = /^\uFEFF?[ \r\n\t]*\{[ \r\n\t]*"methodId"[ \r\n\t]*:[ \r\n\t]*"(gemini-api-key|gateway)"[ \r\n\t]*\}[ \r\n\t]*$/u
const limit = 4096

/** Only consider methods explicitly selected by the plugin, never an OAuth selection. */
export function selectedKeyMethod(real) {
  if (real.enabled === false) return null
  if (!real.customApi?.enabled) return real.anyRouter ? 'gemini-api-key' : null
  const active = real.customApi.profiles.find(profile => profile.id === real.customApi.activeId)
  if (!active || active.gatewayInvalid) return null
  return active.gateway ? 'gateway' : 'gemini-api-key'
}

/** Called synchronously after committing a switch, never on connect or list. */
export function retireKeyMethod(real, { methodId = 'gemini-api-key', home = homedir(), env = process.env, gate = hostAgentProcessGate() } = {}) {
  if (!isAbsolute(home) || selectedKeyMethod(real) === methodId) return
  if (real.args.length && (real.args[0] !== 'acp' || real.args.slice(1).some(arg => !/^--process-per-session(?:=true)?$/.test(arg)))) return
  const child = { ...env, ...real.env }
  if (Object.keys(child).some(k => child[k] && /^(?:GEMINI_HOME|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL|AGY_ADC_AUTH|AGY_ACP_ENABLE_GATEWAY_AUTH|AGY_LLM_GATEWAY_.*)$/i.test(k))) return
  if (Object.keys(real.env).some(k => /^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH)$/i.test(k))) return
  const path = join(home, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json')
  const lease = gate.tryAcquire()
  if (!lease.release) return
  try {
    const realHome = realpathSync.native(home)
    const expected = join(realHome, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json')
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit || realpathSync.native(path) !== expected) return
    if (process.getuid && stat.uid !== BigInt(process.getuid())) return
    const same = s => s.dev === stat.dev && s.ino === stat.ino && s.ctimeNs === stat.ctimeNs && s.size === stat.size
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const fd = openSync(path, flags)
    try {
      if (!same(fstatSync(fd, { bigint: true }))) return
      const bytes = Buffer.alloc(limit + 1)
      const n = readSync(fd, bytes)
      if (BigInt(n) !== stat.size || marker.exec(bytes.toString('utf8', 0, n))?.[1] !== methodId) return
    } finally { closeSync(fd) }
    const backup = `${path}.dsh-${randomUUID()}.bak`
    if (!same(lstatSync(path, { bigint: true }))) return
    renameSync(path, backup)
    return backup
  } catch (error) {
    // The settings write already succeeded. Never retry against another home.
    if (error?.code !== 'ENOENT') console.warn('Antigravity: could not retire the ACP key method marker.')
  } finally { lease.release() }
}
