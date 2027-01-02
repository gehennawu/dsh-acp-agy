import { createReadStream, createWriteStream } from 'node:fs'
import { createGunzip } from 'node:zlib'

const MAX_TAR_METADATA_BYTES = 64 * 1024

/** Hard cap for an extracted CLI binary. */
export const MAX_BINARY_BYTES = 1024 * 1024 * 1024

/**
 * Create a typed update error whose `code` reaches the UI cleanly.
 * @param {string} code - stable machine error code.
 * @param {string} message - concise diagnostic detail.
 * @returns {Error & {code: string}} typed error.
 */
export function updateError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Parse a null-terminated ASCII/UTF-8 string from a tar header slice.
 * @param {Buffer} header - 512-byte tar header block.
 * @param {number} start - start byte offset.
 * @param {number} end - exclusive end byte offset.
 * @returns {string} extracted string.
 */
function readTarString(header, start, end) {
  const zero = header.indexOf(0, start)
  const limit = zero >= 0 && zero < end ? zero : end
  return header.subarray(start, limit).toString('utf8')
}

/**
 * Parse an octal size field from a tar header block.
 * @param {Buffer} header - 512-byte tar header block.
 * @returns {number} non-negative integer size.
 */
function readTarSize(header) {
  const raw = readTarString(header, 124, 136).trim()
  if (raw === '') return 0
  if (!/^[0-7]+$/.test(raw)) {
    throw updateError('update-archive-invalid', 'tar header contains an invalid file size')
  }
  const size = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(size) || size < 0) {
    throw updateError('update-archive-invalid', 'tar header size is out of range')
  }
  return size
}

/**
 * Parse a PAX extended header payload for an overriding `path` attribute.
 * @param {Buffer} data - PAX record bytes.
 * @returns {string | null} path override when present.
 */
function parsePaxPath(data) {
  const text = data.toString('utf8')
  let offset = 0
  while (offset < text.length) {
    const space = text.indexOf(' ', offset)
    if (space <= offset) break
    const length = Number(text.slice(offset, space))
    if (!Number.isInteger(length) || length <= 0 || offset + length > text.length) break
    const record = text.slice(space + 1, offset + length).replace(/\n$/, '')
    if (record.startsWith('path=')) return record.slice(5)
    offset += length
  }
  return null
}

/**
 * Whether a tar entry path names the Antigravity CLI binary.
 * @param {string} entryName - normalized tar entry path.
 * @returns {boolean} true for `antigravity` or `bin/antigravity`.
 */
function isTarBinaryEntry(entryName) {
  return entryName === 'antigravity' || entryName === 'bin/antigravity'
}

const writeStreamGuards = new WeakMap()

/**
 * Attach a persistent error listener to a writable stream for its full lifetime
 * so asynchronous open/write failures (such as ENOENT, EEXIST, or delayed
 * ENOSPC) never escape as uncaught EventEmitter errors.
 * @param {import('node:stream').Writable} writer - writable stream to guard.
 * @returns {{hasError: boolean, error: unknown, wait: (fn: (error: unknown) => void) => () => void}} guard handle.
 */
export function guardWriteStream(writer) {
  let state = writeStreamGuards.get(writer)
  if (state !== undefined) return state
  const waiters = new Set()
  state = {
    hasError: false,
    error: null,
    wait(fn) {
      if (state.hasError) {
        fn(state.error)
        return () => {}
      }
      waiters.add(fn)
      return () => { waiters.delete(fn) }
    },
  }
  const handleError = error => {
    if (!state.hasError) {
      state.hasError = true
      state.error = error
    }
    if (waiters.size === 0) return
    const pending = [...waiters]
    waiters.clear()
    for (const fn of pending) fn(state.error)
  }
  writer.on('error', handleError)
  if (writer.errored !== null && writer.errored !== undefined) {
    handleError(writer.errored)
  }
  writeStreamGuards.set(writer, state)
  return state
}

export function writeStreamChunk(writer, chunk) {
  const guard = guardWriteStream(writer)
  if (guard.hasError) return Promise.reject(guard.error)
  if (writer.errored !== null && writer.errored !== undefined) return Promise.reject(writer.errored)
  if (writer.destroyed || writer.writableEnded) {
    return Promise.reject(new Error('write stream is already closed'))
  }
  let ok
  try {
    ok = writer.write(chunk)
  } catch (error) {
    return Promise.reject(error)
  }
  if (guard.hasError) return Promise.reject(guard.error)
  if (ok) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let settled = false
    let unwait = () => {}
    const cleanup = () => {
      writer.off('drain', onDrain)
      writer.off('close', onClose)
      unwait()
    }
    const onDrain = () => {
      if (settled) return
      settled = true
      cleanup()
      if (guard.hasError) reject(guard.error)
      else if (writer.errored !== null && writer.errored !== undefined) reject(writer.errored)
      else resolve()
    }
    const onError = error => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
      if (guard.hasError) reject(guard.error)
      else if (writer.errored !== null && writer.errored !== undefined) reject(writer.errored)
      else reject(new Error('write stream closed before draining'))
    }
    unwait = guard.wait(onError)
    if (settled) return
    writer.once('drain', onDrain)
    writer.once('close', onClose)
  })
}

export function closeWriteStream(writer) {
  const guard = guardWriteStream(writer)
  if (guard.hasError) return Promise.reject(guard.error)
  if (writer.errored !== null && writer.errored !== undefined) return Promise.reject(writer.errored)
  return new Promise((resolve, reject) => {
    let settled = false
    let unwait = () => {}
    const cleanup = () => {
      writer.off('close', onClose)
      unwait()
    }
    const onError = error => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
      if (guard.hasError) reject(guard.error)
      else if (writer.errored !== null && writer.errored !== undefined) reject(writer.errored)
      else resolve()
    }
    unwait = guard.wait(onError)
    if (settled) return
    if (writer.closed === true) {
      onClose()
      return
    }
    // Wait for 'close', not 'finish': on Linux, executing a renamed binary
    // while its writable fd is still closing triggers ETXTBSY.
    writer.once('close', onClose)
    try {
      writer.end()
    } catch (error) {
      onError(error)
    }
  })
}

/**
 * Extract the `antigravity` binary from a `.tar.gz` archive without buffering it in memory.
 * @param {string} archivePath - path to the verified `.tar.gz` file.
 * @param {string} outputPath - staging file path for the extracted binary.
 * @param {{signal?: AbortSignal | null, maxBinaryBytes?: number}} [options] - extraction controls.
 * @returns {Promise<void>} resolution once the binary is written and flushed.
 */
export async function extractBinaryFromTarGz(archivePath, outputPath, options = {}) {
  const signal = options.signal ?? null
  const maxBinaryBytes = options.maxBinaryBytes ?? MAX_BINARY_BYTES
  const source = createReadStream(archivePath)
  const gunzip = createGunzip()
  let readError = null
  let cleaningUp = false
  const onSourceError = error => {
    if (cleaningUp) return
    if (readError === null) readError = error
    try {
      if (!gunzip.destroyed) gunzip.destroy(error)
    } catch {}
  }
  const onGunzipError = error => {
    if (cleaningUp) return
    if (readError === null) readError = error
  }
  source.on('error', onSourceError)
  gunzip.on('error', onGunzipError)
  const stream = source.pipe(gunzip)
  const cleanupStreams = () => {
    cleaningUp = true
    try { source.unpipe(gunzip) } catch {}
    try { source.destroy() } catch {}
    try { gunzip.destroy() } catch {}
  }
  const onAbort = () => cleanupStreams()
  if (signal !== null) {
    if (signal.aborted) {
      cleanupStreams()
      throw updateError('update-aborted', 'update installation was cancelled')
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }

  let buffer = Buffer.alloc(0)
  let state = 'header'
  let remaining = 0
  let padding = 0
  let pendingPath = null
  let collectChunks = []
  let paxMode = null
  let writer = null
  let found = false

  const closeWriter = async () => {
    if (writer === null) return
    const target = writer
    writer = null
    await closeWriteStream(target)
  }

  const writeChunk = chunk => {
    if (writer === null) return Promise.reject(new Error('missing tar output stream'))
    return writeStreamChunk(writer, chunk)
  }

  try {
    for await (const rawChunk of stream) {
      if (signal?.aborted) throw updateError('update-aborted', 'update installation was cancelled')
      buffer = buffer.length === 0 ? rawChunk : Buffer.concat([buffer, rawChunk])
      while (buffer.length > 0 && !found) {
        if (state === 'header') {
          if (buffer.length < 512) break
          const header = buffer.subarray(0, 512)
          buffer = buffer.subarray(512)
          if (header.every(byte => byte === 0)) {
            state = 'eof'
            break
          }
          const size = readTarSize(header)
          const typeflag = String.fromCharCode(header[156])
          const magic = readTarString(header, 257, 263)
          const prefix = magic.startsWith('ustar') ? readTarString(header, 345, 500) : ''
          const rawName = readTarString(header, 0, 100)
          const defaultName = prefix !== '' ? `${prefix}/${rawName}` : rawName
          const entryName = (pendingPath ?? defaultName).replace(/^\.\//, '')
          pendingPath = null
          padding = (512 - (size % 512)) % 512

          if (typeflag === 'x' || typeflag === 'L') {
            if (size > MAX_TAR_METADATA_BYTES) {
              throw updateError('update-archive-invalid', 'tar metadata entry exceeds limit')
            }
            paxMode = typeflag
            collectChunks = []
            remaining = size
            state = size === 0 ? 'skip' : 'collect'
          } else if ((typeflag === '0' || typeflag === '\0') && isTarBinaryEntry(entryName)) {
            if (size <= 0 || size > maxBinaryBytes) {
              throw updateError('update-archive-invalid', 'extracted binary size is outside allowed bounds')
            }
            writer = createWriteStream(outputPath, { flags: 'wx', mode: 0o600 })
            guardWriteStream(writer)
            remaining = size
            state = 'extract'
          } else {
            remaining = size
            state = size === 0 ? 'skip' : 'skip-data'
          }
          continue
        }

        if (state === 'collect') {
          const take = Math.min(remaining, buffer.length)
          collectChunks.push(buffer.subarray(0, take))
          buffer = buffer.subarray(take)
          remaining -= take
          if (remaining === 0) {
            const payload = Buffer.concat(collectChunks)
            collectChunks = []
            if (paxMode === 'x') pendingPath = parsePaxPath(payload)
            else if (paxMode === 'L') pendingPath = payload.toString('utf8').replace(/\0+$/, '')
            paxMode = null
            state = 'skip'
          }
          continue
        }

        if (state === 'extract') {
          const take = Math.min(remaining, buffer.length)
          const slice = buffer.subarray(0, take)
          buffer = buffer.subarray(take)
          remaining -= take
          if (slice.length > 0) await writeChunk(slice)
          if (remaining === 0) {
            await closeWriter()
            found = true
          }
          continue
        }

        if (state === 'skip-data') {
          const take = Math.min(remaining, buffer.length)
          buffer = buffer.subarray(take)
          remaining -= take
          if (remaining === 0) state = 'skip'
          continue
        }

        if (state === 'skip') {
          const take = Math.min(padding, buffer.length)
          buffer = buffer.subarray(take)
          padding -= take
          if (padding === 0) state = 'header'
          continue
        }

        if (state === 'eof') break
      }
      if (found || state === 'eof') break
    }
    if (!found && readError !== null) {
      throw readError
    }
    if (!found) {
      throw updateError('update-archive-invalid', 'release archive did not contain the antigravity binary')
    }
  } finally {
    if (signal !== null) signal.removeEventListener('abort', onAbort)
    if (writer !== null) {
      try { writer.destroy() } catch {}
    }
    cleanupStreams()
  }
}
