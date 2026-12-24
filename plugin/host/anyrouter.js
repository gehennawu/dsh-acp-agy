import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// No request-controlled paths, URLs or fallback to an inherited Google key.
export function anyRouterKey(home = homedir()) {
  if (process.platform !== 'linux') return null
  let fd
  try {
    fd = openSync(join(home, '.config', 'dsh-acp-agy', 'anyrouter.key'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 4096) return null
    const bytes = Buffer.alloc(4097)
    const length = readSync(fd, bytes)
    if (length !== stat.size) return null
    return /^GEMINI_API_KEY=([!-~]+)\n?$/.exec(bytes.toString('utf8', 0, length))?.[1] ?? null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
