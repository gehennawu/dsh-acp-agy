import { readdirSync, readFileSync } from 'node:fs'

/** Unlike diagnostics, launch admission requires a fresh, complete check. */
export function nativeAgyOccupancy({
  platform = process.platform,
  list = () => readdirSync('/proc'),
  read = pid => readFileSync(`/proc/${pid}/stat`, 'utf8'),
} = {}) {
  if (platform !== 'linux') return 'unavailable'
  try {
    let uncertain = false
    for (const pid of list()) {
      if (!/^\d+$/.test(pid)) continue
      let stat
      try {
        stat = read(pid)
      } catch (error) {
        // A process exiting during the scan does not make the result unknown.
        if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') uncertain = true
        continue
      }
      const end = stat.lastIndexOf(')')
      const commStart = stat.indexOf('(')
      const state = stat[end + 2]
      if (commStart < 0 || end <= commStart || !/^[A-Za-z]$/.test(state ?? '')) {
        uncertain = true
        continue
      }
      const command = stat.slice(commStart + 1, end)
      if ((command === 'agy' || command === 'antigravity') && state !== 'Z' && state !== 'X' && state !== 'x') return 'busy'
    }
    return uncertain ? 'unavailable' : 'clear'
  } catch {
    return 'unavailable'
  }
}

/** One synchronous slot, held by the caller until the OS observes child exit. */
export class AgentProcessGate {
  #check
  #held = null

  constructor(check = () => 'clear') {
    this.#check = check
  }

  get held() { return this.#held !== null }

  tryAcquire() {
    if (this.#held !== null) return { code: 'busy', message: 'An Antigravity process is still active in this Host.' }
    const occupancy = this.#check()
    if (occupancy === 'busy') return { code: 'busy', message: 'Antigravity is still active in another client. Exit that client first.' }
    if (occupancy !== 'clear') return { code: 'process-check-unavailable', message: 'Cannot verify that no other Antigravity process is running on this Host.' }
    const holder = Symbol()
    this.#held = holder
    return { release: () => { if (this.#held === holder) this.#held = null } }
  }
}

// The loader can evaluate a newer module while an older plugin is retiring.
// Keep the lease at Host process scope rather than in either module instance.
const HOST_GATE = Symbol.for('dsh-acp-agy.host-process-gate')
export function hostAgentProcessGate() {
  return globalThis[HOST_GATE] ??= new AgentProcessGate(nativeAgyOccupancy)
}
